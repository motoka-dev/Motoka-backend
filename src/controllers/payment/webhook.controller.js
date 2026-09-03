import { logError, logDebug, logInfo, logWarn } from '../../utils/logger.js';
import paymentMetrics from '../../services/payment/metrics.service.js';
import {
  getTransactionByReference,
  getTransactionByPaystackReference,
  getTransactionByMonipayReference,
  getTransactionByWebhookEventId,
  updateTransactionStatus,
  updateTransactionWebhookEventId,
  processPaymentSuccess,
  TransactionError
} from '../../services/payment/transaction.service.js';
import {
  getOrderById,
  getOrderByTransactionId,
  findRecentActiveOrder
} from '../../services/payment/order.service.js';
import {
  PAYMENT_STATUS,
  PAYMENT_TYPE,
  ORDER_TYPE,
  PAYSTACK_EVENTS,
  PAYMENT_LIMITS,
  ERROR_MESSAGES
} from '../../constants/payment.constants.js';
import { PaymentSuccessService } from '../../services/payment/payment-success.service.js';
import { handleWalletFundingSuccess } from '../../services/wallet/wallet.service.js';
import { getSupabaseAdmin } from '../../config/supabase.js';
import { sendPaymentFailedEmail } from '../../services/email/paymentEmail.service.js';
import { createInAppNotification } from '../../services/notification.service.js';
import { formatAmount } from '../../utils/paymentHelpers.js';
import { parseWebhookEvent, verifyTransaction as paystackVerifyTransaction, createRefund } from '../../services/payment/paystack.service.js';
import { parseWebhookEvent as monipayParseWebhookEvent, verifyTransaction as monipayVerifyTransaction } from '../../services/payment/monipay/monipay.service.js';
import { activateSubscription } from '../../services/payment/subscription.service.js';
import { logPaymentAudit } from '../../services/payment/audit.service.js';
import { markGuestOrderPaid, markGuestOrderFailed } from '../../services/guest/guestRenewal.service.js';
import {
  verifyAndFulfillOrder as fulfillLadipoOrder,
} from '../../services/ladipo/ladipo.service.js';

// POST /api/webhooks/paystack
export const handlePaystackWebhook = async (req, res) => {
  try {
    // Signature verified by middleware
    const { event, data, eventId } = parseWebhookEvent(req.body);
    
    logDebug('[Paystack Webhook] Received event', { event, eventId, reference: data?.reference });
    
    switch (event) {
      case PAYSTACK_EVENTS.CHARGE_SUCCESS:
        await handleChargeSuccess(data, eventId);
        break;
      case PAYSTACK_EVENTS.CHARGE_FAILED:
        await handleChargeFailed(data, eventId);
        break;
      default:
        logInfo('[Webhook] Unhandled event:', event);
    }
    
    return res.status(200).json({ received: true });
    
  } catch (error) {
    logError('Webhook processing error', error);
    // Always 200 — prevent Paystack from retrying on our internal errors
    const isProduction = process.env.NODE_ENV === 'production';
    return res.status(200).json({
      received: true,
      ...(isProduction ? {} : { error: error.message })
    });
  }
};

// POST /api/webhooks/monipay
// Monipay's own spec models its webhook on Paystack's: { event: 'charge.success', data }
// signed via x-monipay-signature — so this mirrors handlePaystackWebhook rather than
// the old Monicredit handler's more defensive flat-payload parsing.
export const handleMonipayWebhook = async (req, res) => {
  try {
    // Signature verified by middleware
    const { event, data, eventId } = monipayParseWebhookEvent(req.body);

    logDebug('[Monipay Webhook] Received event', { event, eventId, reference: data?.reference });

    switch (event) {
      case PAYSTACK_EVENTS.CHARGE_SUCCESS:
        await handleChargeSuccess(data, eventId, 'monipay');
        break;
      case PAYSTACK_EVENTS.CHARGE_FAILED:
        await handleChargeFailed(data, eventId, 'monipay');
        break;
      default:
        logInfo('[Monipay Webhook] Unhandled event:', event);
    }

    return res.status(200).json({ received: true });
  } catch (error) {
    logError('Monipay webhook processing error', error);
    // Always 200 — prevent Monipay from retrying on our internal errors
    const isProduction = process.env.NODE_ENV === 'production';
    return res.status(200).json({
      received: true,
      ...(isProduction ? {} : { error: error.message })
    });
  }
};

async function handleChargeSuccess(data, eventId, gateway = 'paystack') {
  const reference = data.reference;
  
  logDebug('[Webhook] Processing charge.success', { reference, eventId });
  
  if (eventId) {
    const existingTransaction = await getTransactionByWebhookEventId(eventId);
    if (existingTransaction) {
      logDebug('[Webhook] Duplicate event, already processed', { eventId });
      return;
    }
  }
  
  let transaction = gateway === 'monipay'
    ? await getTransactionByMonipayReference(reference)
    : await getTransactionByPaystackReference(reference);
  if (!transaction) transaction = await getTransactionByReference(reference);
  
  if (!transaction) {
    // Check if this is a guest renewal order before giving up
    const guestOrder = await markGuestOrderPaid(reference);
    if (guestOrder) {
      logInfo('[Paystack Webhook] Guest order marked as paid', { reference, orderId: guestOrder.id });
      return;
    }

    // Check if this is a Ladipo marketplace order
    try {
      const ladipoOrder = await fulfillLadipoOrder(reference);
      if (ladipoOrder) {
        logInfo('[Paystack Webhook] Ladipo order fulfilled via webhook', { reference, order_number: ladipoOrder.order_number });
        return;
      }
    } catch (ladipoErr) {
      logError('[Paystack Webhook] Ladipo fulfillment error (non-fatal)', { reference, error: ladipoErr.message });
    }

    logError('Transaction not found for webhook', { reference });
    return;
  }
  
  if (transaction.status === PAYMENT_STATUS.SUCCESSFUL) {
    logDebug('[Webhook] Transaction already processed', { reference });
    return;
  }

  // If the transaction was abandoned (user re-initiated payment) but the user still
  // completed payment on the original link, recover it so the RPC can create the order
  if (transaction.status === PAYMENT_STATUS.ABANDONED) {
    logWarn('[Webhook] Payment received for abandoned transaction — recovering', { reference });
    await updateTransactionStatus(transaction.reference, { status: PAYMENT_STATUS.PENDING });
    transaction = await getTransactionByReference(reference);
  }

  // Store event ID before processing — prevents race conditions where two
  // concurrent webhooks both pass the duplicate check above
  if (eventId) {
    try {
      await updateTransactionWebhookEventId(reference, eventId);
    } catch (error) {
      if (error.code === '23505') {
        logDebug('[Webhook] Duplicate event (unique constraint)', { eventId });
        return;
      }
      logError('Failed to store webhook event ID', { error, reference, eventId });
    }
  }
  
  // Industry standard: verify with the gateway's API before crediting (defense in
  // depth) — the webhook signature proves origin, but API verify confirms state.
  try {
    const verifyRef = (gateway === 'monipay' ? transaction.monipay_reference : transaction.paystack_reference) || reference;
    const verifyResult = gateway === 'monipay'
      ? await monipayVerifyTransaction(verifyRef)
      : await paystackVerifyTransaction(verifyRef);
    if (verifyResult.status !== 'success') {
      logError(`[${gateway} Webhook] Verify returned non-success`, { reference, status: verifyResult.status });
      await updateTransactionStatus(transaction.reference, { status: PAYMENT_STATUS.FAILED });
      return;
    }
    if (typeof verifyResult.amount === 'number' && verifyResult.amount !== transaction.amount) {
      logError(`[${gateway} Webhook] Verify amount mismatch`, {
        reference,
        expected: transaction.amount,
        actual: verifyResult.amount
      });
      await updateTransactionStatus(transaction.reference, { status: PAYMENT_STATUS.FAILED });
      return;
    }
  } catch (verifyErr) {
    logError(`[${gateway} Webhook] Verify failed`, { reference, error: verifyErr.message });
    return; // Don't process if we can't verify - the gateway will retry the webhook
  }

  if (typeof data.amount === 'number') {
    if (data.amount < PAYMENT_LIMITS.MIN_AMOUNT || data.amount > PAYMENT_LIMITS.MAX_AMOUNT) {
      logError('Webhook amount out of bounds', { reference, amount: data.amount });
      await updateTransactionStatus(transaction.reference, { status: PAYMENT_STATUS.FAILED });
      return;
    }
    
    if (data.amount !== transaction.amount) {
      logError('Webhook amount mismatch', {
        reference,
        expectedAmount: transaction.amount,
        actualAmount: data.amount
      });
      await updateTransactionStatus(transaction.reference, { status: PAYMENT_STATUS.FAILED });
      return;
    }
  }
  
  let metadata = {};
  try {
    metadata = typeof transaction.metadata === 'string' 
      ? JSON.parse(transaction.metadata) 
      : (transaction.metadata || {});
  } catch (e) {
    logError('Failed to parse metadata in webhook', { error: e.message, reference });
    await updateTransactionStatus(transaction.reference, { status: PAYMENT_STATUS.FAILED });
    return;
  }
  
  // Tokenization flow: ₦50 charge used only to capture a reusable card auth code.
  // Activate the subscription, refund immediately, and skip order creation.
  if (metadata.is_tokenization === true) {
    await handleTokenizationSuccess(transaction, data, metadata);
    return;
  }

  // Wallet funding: credit the ledger instead of creating a renewal order. This
  // deliberately does NOT touch process_payment_success.
  if (metadata.payment_type === PAYMENT_TYPE.WALLET_FUNDING) {
    await handleWalletFundingSuccess(transaction, data, metadata);
    return;
  }

  const isSubscription = metadata.subscription_id || metadata.is_subscription;
  const isPlateNumber = metadata.payment_type === 'plate_number';
  const isDriverLicense = metadata.payment_type === 'driver_license';
  const orderType = isDriverLicense
    ? ORDER_TYPE.DRIVER_LICENSE
    : isPlateNumber
      ? ORDER_TYPE.PLATE_NUMBER
      : (isSubscription ? ORDER_TYPE.RENEWAL_AUTO : ORDER_TYPE.RENEWAL_MANUAL);
  const paymentScheduleIds = metadata.paymentScheduleId || metadata.payment_schedule_id || metadata.selected_items || [];

  const duplicateOrder = await findRecentActiveOrder({
    carId: transaction.car_id,
    userId: transaction.user_id,
    paymentType: orderType
  });
  if (duplicateOrder) {
    logError('[Paystack Webhook] Recent active order exists — refusing duplicate credit', {
      reference,
      car_id: transaction.car_id,
      existing_order: duplicateOrder.order_number,
      existing_order_status: duplicateOrder.status,
      existing_order_age_minutes: Math.round((Date.now() - new Date(duplicateOrder.created_at).getTime()) / 60000)
    });
    return;
  }

  const processResult = await processPaymentSuccess({
    reference: transaction.reference,
    status: PAYMENT_STATUS.SUCCESSFUL,
    channel: data.channel,
    authorization_code: data.authorization?.authorization_code,
    paid_at: data.paid_at,
    orderType,
    renewalMonths: metadata.renewal_months || 12,
    selectedItems: paymentScheduleIds,
    renewalAmount: metadata.renewal_amount || transaction.amount,
    deliveryFee: metadata.delivery_fee || 0,
    deliveryAddress: metadata.delivery_details?.address || null,
    deliveryState: metadata.delivery_details?.state || null,
    deliveryLGA: metadata.delivery_details?.lga || null,
    deliveryContact: metadata.delivery_details?.contact || null,
    metadata,
    renewalState: metadata.renewal_state || null
  });
  
  if (processResult.alreadyProcessed) {
    logDebug('[Webhook] Transaction already finalized', { reference });
    return;
  }
  
  let order = null;
  if (processResult.orderId) {
    try {
      order = await getOrderById(processResult.orderId);
    } catch (orderError) {
      logError('Failed to get order by ID', { error: orderError, orderId: processResult.orderId });
      try {
        order = await getOrderByTransactionId(transaction.id);
      } catch (txOrderError) {
        logError('Failed to get order by transaction ID', { error: txOrderError });
      }
    }
  }

  // Link the new order back to the driver_license_application so admin can see it
  if (isDriverLicense && order?.id && transaction?.user_id) {
    try {
      const licenseType = metadata.licenseType || metadata.license_type || 'new';
      await getSupabaseAdmin()
        .from('driver_license_applications')
        .update({ order_id: order.id, updated_at: new Date().toISOString() })
        .eq('user_id', transaction.user_id)
        .eq('application_type', licenseType);
      logInfo('[Webhook] Linked order to driver_license_application', {
        orderId: order.id, userId: transaction.user_id, licenseType
      });
    } catch (linkErr) {
      logError('[Webhook] Failed to link order to driver_license_application (non-fatal)', {
        error: linkErr.message, orderId: order?.id
      });
    }
  }

  const updatedTransaction = await getTransactionByReference(reference);

  if (!processResult.alreadyProcessed) {
    try {
      await PaymentSuccessService.processPaymentSuccessSideEffects({
        transaction: updatedTransaction,
        gatewayData: data,
        order
      });
    } catch (notifyError) {
      logError('Failed to send notifications after payment success', { error: notifyError, reference });
    }
  }
  
  await logPaymentAudit({
    eventType: 'webhook_success',
    transactionId: updatedTransaction.id,
    reference,
    userId: updatedTransaction.user_id,
    paymentGateway: gateway,
    amountKobo: updatedTransaction.amount,
    statusBefore: PAYMENT_STATUS.PENDING,
    statusAfter: PAYMENT_STATUS.SUCCESSFUL,
    metadata: { orderId: processResult.orderId },
  });

  logInfo('[Webhook] Charge success processed', {
    reference,
    transactionId: updatedTransaction.id,
    orderId: processResult.orderId
  });
}

async function handleTokenizationSuccess(transaction, data, metadata) {
  const subscriptionId = metadata.subscription_id;
  const authorization = data.authorization;
  const authCode = authorization?.authorization_code;

  if (!authCode) {
    logError('[Tokenization] No authorization_code in webhook data', {
      reference: transaction.reference,
      subscriptionId
    });
    await updateTransactionStatus(transaction.reference, { status: PAYMENT_STATUS.FAILED });
    return;
  }

  if (!authorization.reusable) {
    logWarn('[Tokenization] Card is not reusable — cannot set up auto-renewal', {
      reference: transaction.reference,
      subscriptionId
    });
    await updateTransactionStatus(transaction.reference, { status: PAYMENT_STATUS.FAILED });
    return;
  }

  // Activate the subscription with the card details
  await activateSubscription(subscriptionId, authCode, {
    card_type: authorization.card_type,
    last4: authorization.last4,
    exp_month: authorization.exp_month,
    exp_year: authorization.exp_year,
    bank: authorization.bank
  });

  // Mark the ₦50 transaction as successful
  await updateTransactionStatus(transaction.reference, {
    status: PAYMENT_STATUS.SUCCESSFUL,
    authorization_code: authCode,
    paid_at: data.paid_at,
    channel: data.channel
  });

  // Immediately refund the ₦50 — it was only for tokenization
  try {
    await createRefund({
      transaction: data.reference,
      reason: 'Card tokenization fee — auto-refund'
    });
    logInfo('[Tokenization] ₦50 refund issued', { reference: transaction.reference });
  } catch (refundError) {
    // Non-fatal: subscription is activated, refund can be retried manually
    logError('[Tokenization] Refund failed (subscription still activated)', {
      reference: transaction.reference,
      error: refundError.message
    });
  }

  logInfo('[Tokenization] Subscription activated successfully', {
    reference: transaction.reference,
    subscriptionId
  });
}

async function handleChargeFailed(data, eventId, gateway = 'paystack') {
  const reference = data.reference;

  logDebug('[Webhook] Processing charge.failed', { reference, eventId });

  if (eventId) {
    const existingTransaction = await getTransactionByWebhookEventId(eventId);
    if (existingTransaction) {
      logDebug('[Webhook] Duplicate event', { eventId });
      return;
    }
  }

  const transaction = gateway === 'monipay'
    ? await getTransactionByMonipayReference(reference)
    : await getTransactionByPaystackReference(reference);

  if (!transaction) {
    // Check if this is a guest renewal order before giving up
    await markGuestOrderFailed(reference);
    logError('Transaction not found for webhook (charge failed)', { reference });
    return;
  }

  await updateTransactionStatus(transaction.reference, { status: PAYMENT_STATUS.FAILED });

  await logPaymentAudit({
    eventType: 'webhook_failed',
    transactionId: transaction.id,
    reference,
    userId: transaction.user_id,
    paymentGateway: gateway,
    amountKobo: transaction.amount,
    statusBefore: transaction.status,
    statusAfter: PAYMENT_STATUS.FAILED,
    metadata: { eventId },
  });
  
  if (eventId) {
    try {
      await updateTransactionWebhookEventId(reference, eventId);
    } catch (error) {
      logError('Failed to store webhook event ID', { error, reference, eventId });
    }
  }
  
  try {
    const supabaseAdmin = getSupabaseAdmin();
    const { data: profile } = await supabaseAdmin
      .from('profiles')
      .select('email, first_name, user_id')
      .eq('id', transaction.user_id)
      .single();
    
    if (profile?.email) {
      const { data: car } = await supabaseAdmin
        .from('cars')
        .select('vehicle_make, vehicle_model, registration_no')
        .eq('id', transaction.car_id)
        .single();
      
      await sendPaymentFailedEmail({
        to: profile.email,
        firstName: profile.first_name,
        amount: transaction.amount,
        reference: transaction.reference,
        carDetails: car
      });
      
      await createInAppNotification(
        transaction.user_id,
        'payment',
        'payment_failed',
        `Payment of ${formatAmount(transaction.amount)} failed. Please try again.`
      );
    }
  } catch (notifyError) {
    logError('Failed to send payment failure notification', notifyError);
  }
  
  logInfo('[Webhook] Charge failed processed', { reference });
}

