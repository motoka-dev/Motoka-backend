import {
  initializeTransaction as monipayInitialize,
  verifyTransaction as monipayVerify,
  verifyWebhookSignature as monipayVerifySignature,
  parseWebhookEvent as monipayParseEvent,
  MonipayError,
} from './monipay.service.js';
import { validateInitResponse, validateVerifyResponse, validateWebhookPayload } from '../validation/response.validator.js';
import { logError } from '../../../utils/logger.js';

/**
 * Monipay Gateway Adapter — mirrors PaystackAdapter's shape 1:1 since
 * Monipay's own spec models its API on Paystack's (transaction/initialize,
 * transaction/verify/{reference}, access_code + authorization_url, and a
 * charge.success webhook).
 */
export class MonipayAdapter {
  static async initializePayment({
    userId,
    userEmail,
    transaction,
    car,
    renewalAmount,
    deliveryFee,
    deliveryData,
    hasDeliveryDetails,
    plateType,
    subType,
    licenseType,
  }) {
    const amount = renewalAmount + (deliveryFee || 0);
    const callbackUrl = process.env.PAYMENT_CALLBACK_URL || `${process.env.FRONTEND_URL}/payment/monipay/callback`;

    const metadata = {
      transaction_id: transaction.id,
      car_id: car?.id ?? null,
      car_slug: car?.slug ?? null,
      user_id: userId,
      delivery_details: hasDeliveryDetails ? deliveryData : null,
      ...(licenseType ? { license_type: licenseType } : {}),
      ...(plateType ? { plate_type: plateType } : {}),
      ...(subType ? { sub_type: subType } : {}),
    };

    try {
      const result = await monipayInitialize({
        email: userEmail,
        amount,
        reference: transaction.reference,
        callback_url: callbackUrl,
        metadata,
      });

      const normalizedResponse = {
        reference: transaction.reference,
        gateway_reference: result.reference,
        amount,
        currency: 'NGN',
        authorization_url: result.authorization_url,
        access_code: result.access_code,
        account_number: null,
        bank_name: null,
        account_name: null,
        expires_at: null,
      };

      validateInitResponse(normalizedResponse);
      return normalizedResponse;
    } catch (error) {
      logError('Monipay initialization error', { error, reference: transaction.reference, userId });
      throw error;
    }
  }

  static async verifyPayment(transactionId) {
    try {
      const result = await monipayVerify(transactionId);
      const isSuccess = result.status === 'success';

      const normalizedResponse = {
        success: isSuccess,
        status: isSuccess ? 'success' : result.status,
        amount: result.amount,
        currency: result.currency || 'NGN',
        channel: result.channel || null,
        paid_at: result.paid_at || null,
        authorization: result.authorization || null,
        raw_response: result,
      };

      validateVerifyResponse(normalizedResponse);
      return normalizedResponse;
    } catch (error) {
      logError('Monipay verification error', { error, transactionId });
      throw error;
    }
  }

  static async processWebhook(webhookPayload) {
    try {
      validateWebhookPayload(webhookPayload, 'monipay');
      const parsed = monipayParseEvent(webhookPayload);
      return { event: parsed.event, eventId: parsed.eventId, data: parsed.data, gateway: 'monipay' };
    } catch (error) {
      logError('Monipay webhook processing error', { error, payload: webhookPayload });
      throw error;
    }
  }

  static async verifyWebhookSignature(payload, signature) {
    return monipayVerifySignature(payload, signature);
  }
}

export { MonipayError };
