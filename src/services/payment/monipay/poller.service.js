import { getSupabaseAdmin } from '../../../config/supabase.js';
import { logInfo, logWarn, logError, logDebug } from '../../../utils/logger.js';
import {
  PAYMENT_STATUS,
  PAYMENT_GATEWAY,
  PAYMENT_TYPE,
  ORDER_TYPE
} from '../../../constants/payment.constants.js';
import {
  processPaymentSuccess,
  updateTransactionStatus,
  getTransactionByReference
} from '../transaction.service.js';
import {
  getOrderById,
  findRecentActiveOrder
} from '../order.service.js';
import { validatePaymentAmount, AmountValidationError } from '../validation/amount.validator.js';
import { PaymentSuccessService } from '../payment-success.service.js';
import { logPaymentAudit } from '../audit.service.js';
import { MonipayAdapter } from './index.js';

/**
 * Monipay Pending Transaction Poller
 *
 * Ported from the Monicredit poller — this account's experience was that
 * Monicredit's webhook never reliably delivered, and every successful
 * payment had to be admin-fulfilled manually until this poller filled the
 * gap. Carrying the same safety net forward for Monipay rather than trusting
 * webhooks alone on day one: it polls Monipay's verify-transaction endpoint
 * for any txn we initialised but haven't heard back on, and routes the
 * approved ones through the same fulfilment path the webhook would.
 *
 * Once Monipay's webhook is confirmed reliable in production, the webhook
 * becomes the fast path and this poller stays the safety net — both write
 * through the same `processPaymentSuccess` RPC, which is idempotent.
 *
 * Design notes:
 *   - Polls only `pending` Monipay transactions younger than `maxAgeHours`.
 *     Stale rows beyond that are swept to `abandoned` so the poll set stays small.
 *   - Uses the adapter's standard verifyPayment() shape ({success, status,
 *     amount}) rather than a bespoke one, so this stays consistent with the
 *     gateway interface every other adapter conforms to.
 *   - Amount tolerance is configurable via MONIPAY_AMOUNT_TOLERANCE_BPS,
 *     same envelope the webhook handler uses.
 *   - Disabled by default in production; opt in by setting
 *     MONIPAY_POLLER_ENABLED=true.
 */
class MonipayPoller {
  constructor() {
    this.intervalMs = parseInt(process.env.MONIPAY_POLLER_INTERVAL_MS || '60000', 10);
    this.maxAgeHours = parseInt(process.env.MONIPAY_POLLER_MAX_AGE_HOURS || '24', 10);
    this.batchSize = parseInt(process.env.MONIPAY_POLLER_BATCH_SIZE || '20', 10);
    this.tickInterval = null;
    this.isRunning = false;
    this.isTicking = false;
    this.lastTickAt = null;
    this.stats = { ticks: 0, approved: 0, failed: 0, swept: 0, errors: 0 };
  }

  start() {
    if (this.isRunning) {
      logWarn('[Monipay Poller] Already running');
      return;
    }

    const enabled = process.env.MONIPAY_POLLER_ENABLED !== 'false';
    if (!enabled) {
      logInfo('[Monipay Poller] Disabled via MONIPAY_POLLER_ENABLED=false');
      return;
    }

    logInfo('[Monipay Poller] Starting', {
      intervalMs: this.intervalMs,
      maxAgeHours: this.maxAgeHours,
      batchSize: this.batchSize
    });

    this.isRunning = true;
    this.tick().catch(err => logError('[Monipay Poller] Initial tick failed', { error: err.message }));
    this.tickInterval = setInterval(() => {
      this.tick().catch(err => logError('[Monipay Poller] Tick failed', { error: err.message }));
    }, this.intervalMs);
  }

  stop() {
    if (!this.isRunning) return;
    logInfo('[Monipay Poller] Stopping');
    if (this.tickInterval) {
      clearInterval(this.tickInterval);
      this.tickInterval = null;
    }
    this.isRunning = false;
  }

  getStats() {
    return {
      ...this.stats,
      isRunning: this.isRunning,
      lastTickAt: this.lastTickAt
    };
  }

  async tick() {
    if (this.isTicking) {
      logDebug('[Monipay Poller] Skipping tick — previous tick still running');
      return;
    }
    this.isTicking = true;
    this.stats.ticks++;
    this.lastTickAt = new Date().toISOString();

    try {
      const supabaseAdmin = getSupabaseAdmin();
      const cutoff = new Date(Date.now() - this.maxAgeHours * 3600 * 1000).toISOString();

      const { data: swept } = await supabaseAdmin
        .from('payment_transactions')
        .update({
          status: PAYMENT_STATUS.ABANDONED,
          cancellation_reason: 'user_abandoned',
          updated_at: new Date().toISOString()
        })
        .eq('payment_gateway', PAYMENT_GATEWAY.MONIPAY)
        .eq('status', PAYMENT_STATUS.PENDING)
        .lt('created_at', cutoff)
        .select('id, reference');
      if (swept?.length) {
        this.stats.swept += swept.length;
        logInfo('[Monipay Poller] Swept stale pending txns to abandoned', { count: swept.length, cutoff });
      }

      const { data: pendings, error } = await supabaseAdmin
        .from('payment_transactions')
        .select('id, reference, monipay_reference, amount, user_id, car_id, payment_type, metadata, created_at')
        .eq('payment_gateway', PAYMENT_GATEWAY.MONIPAY)
        .eq('status', PAYMENT_STATUS.PENDING)
        .gte('created_at', cutoff)
        .order('created_at', { ascending: true })
        .limit(this.batchSize);

      if (error) {
        this.stats.errors++;
        logError('[Monipay Poller] Failed to query pending txns', { error: error.message });
        return;
      }

      if (!pendings || pendings.length === 0) {
        logDebug('[Monipay Poller] No pending Monipay txns to verify');
        return;
      }

      logDebug('[Monipay Poller] Verifying batch', { count: pendings.length });

      for (const txn of pendings) {
        await this.processTxn(txn).catch(err => {
          this.stats.errors++;
          logError('[Monipay Poller] processTxn failed', { reference: txn.reference, error: err.message });
        });
      }
    } finally {
      this.isTicking = false;
    }
  }

  async processTxn(txn) {
    const lookupId = txn.monipay_reference || txn.reference;

    let verifyResult;
    try {
      verifyResult = await MonipayAdapter.verifyPayment(lookupId);
    } catch (error) {
      logDebug('[Monipay Poller] Verify transport error — will retry', { reference: txn.reference, error: error.message });
      return;
    }

    if (verifyResult.success) {
      await this.fulfil(txn, verifyResult);
      return;
    }

    if (verifyResult.status === 'pending') {
      logDebug('[Monipay Poller] Still pending', { reference: txn.reference });
      return;
    }

    // Anything else (failed, abandoned, unknown status string) — mark failed.
    await updateTransactionStatus(txn.reference, { status: PAYMENT_STATUS.FAILED });
    this.stats.failed++;
    await logPaymentAudit({
      eventType: 'poller_failed',
      transactionId: txn.id,
      reference: txn.reference,
      userId: txn.user_id,
      paymentGateway: 'monipay',
      amountKobo: txn.amount,
      statusBefore: PAYMENT_STATUS.PENDING,
      statusAfter: PAYMENT_STATUS.FAILED,
      metadata: { status: verifyResult.status }
    }).catch(err => logError('[Monipay Poller] Audit log failed', { error: err.message }));
    logInfo('[Monipay Poller] Marked failed', { reference: txn.reference, status: verifyResult.status });
  }

  async fulfil(txn, verifyResult) {
    const monipayAmount = verifyResult.amount || 0;
    if (monipayAmount > 0) {
      const toleranceBps = parseInt(process.env.MONIPAY_AMOUNT_TOLERANCE_BPS || '200', 10);
      const toleranceKobo = Math.max(1, Math.round((txn.amount * toleranceBps) / 10000));
      try {
        validatePaymentAmount(txn.amount, monipayAmount, toleranceKobo);
      } catch (error) {
        if (error instanceof AmountValidationError) {
          logError('[Monipay Poller] Amount mismatch beyond tolerance — refusing to credit', {
            reference: txn.reference,
            expected_kobo: txn.amount,
            actual_kobo: monipayAmount,
            difference_kobo: error.difference,
            tolerance_kobo: toleranceKobo,
            tolerance_bps: toleranceBps
          });
          this.stats.errors++;
          return;
        }
        throw error;
      }
    }

    let metadata = {};
    try {
      metadata = typeof txn.metadata === 'string' ? JSON.parse(txn.metadata) : (txn.metadata || {});
    } catch {
      logError('[Monipay Poller] Bad metadata JSON — refusing to credit', { reference: txn.reference });
      return;
    }

    const isSubscription = metadata.subscription_id || metadata.is_subscription;
    const isPlateNumber = metadata.payment_type === 'plate_number' || txn.payment_type === PAYMENT_TYPE.PLATE_NUMBER;
    const isDriverLicense = metadata.payment_type === 'driver_license' || txn.payment_type === PAYMENT_TYPE.DRIVER_LICENSE;
    const orderType = isDriverLicense
      ? ORDER_TYPE.DRIVER_LICENSE
      : isPlateNumber
        ? ORDER_TYPE.PLATE_NUMBER
        : (isSubscription ? ORDER_TYPE.RENEWAL_AUTO : ORDER_TYPE.RENEWAL_MANUAL);

    const duplicateOrder = await findRecentActiveOrder({
      carId: txn.car_id,
      userId: txn.user_id,
      paymentType: orderType
    });
    if (duplicateOrder) {
      logError('[Monipay Poller] Recent active order exists — refusing duplicate credit', {
        reference: txn.reference,
        car_id: txn.car_id,
        existing_order: duplicateOrder.order_number,
        existing_order_status: duplicateOrder.status,
        existing_order_age_minutes: Math.round((Date.now() - new Date(duplicateOrder.created_at).getTime()) / 60000)
      });
      await updateTransactionStatus(txn.reference, { status: PAYMENT_STATUS.FAILED });
      return;
    }

    const paymentScheduleIds =
      metadata.paymentScheduleId || metadata.payment_schedule_id || metadata.selected_items || [];

    await updateTransactionStatus(txn.reference, {
      status: PAYMENT_STATUS.SUCCESSFUL,
      channel: verifyResult.channel || 'bank_transfer',
      authorization_code: null,
      paid_at: verifyResult.paid_at || new Date().toISOString()
    });

    const processResult = await processPaymentSuccess({
      reference: txn.reference,
      status: PAYMENT_STATUS.SUCCESSFUL,
      channel: verifyResult.channel || 'bank_transfer',
      authorization_code: null,
      paid_at: verifyResult.paid_at || new Date().toISOString(),
      orderType,
      renewalMonths: metadata.renewal_months || 12,
      selectedItems: paymentScheduleIds,
      renewalAmount: metadata.renewal_amount || txn.amount,
      deliveryFee: metadata.delivery_fee || 0,
      deliveryAddress: metadata.delivery_details?.address || metadata.delivery_address,
      deliveryState: metadata.delivery_details?.state || metadata.delivery_state,
      deliveryLGA: metadata.delivery_details?.lga || metadata.delivery_lga,
      deliveryContact: metadata.delivery_details?.contact || metadata.delivery_contact,
      metadata,
      renewalState: metadata.renewal_state || null
    });

    const updatedTxn = await getTransactionByReference(txn.reference);
    const createdOrder = processResult.orderId
      ? await getOrderById(processResult.orderId).catch(() => null)
      : null;

    if (!processResult.alreadyProcessed) {
      try {
        await PaymentSuccessService.processPaymentSuccessSideEffects({
          transaction: updatedTxn,
          gatewayData: verifyResult,
          order: createdOrder
        });
      } catch (notifyError) {
        logError('[Monipay Poller] Side-effects failed (non-fatal)', {
          reference: txn.reference,
          error: notifyError.message
        });
      }
    }

    await logPaymentAudit({
      eventType: 'poller_success',
      transactionId: updatedTxn.id,
      reference: txn.reference,
      userId: updatedTxn.user_id,
      paymentGateway: 'monipay',
      amountKobo: updatedTxn.amount,
      statusBefore: PAYMENT_STATUS.PENDING,
      statusAfter: PAYMENT_STATUS.SUCCESSFUL,
      metadata: { orderId: processResult.orderId, source: 'poller' }
    }).catch(err => logError('[Monipay Poller] Audit log failed', { error: err.message }));

    this.stats.approved++;
    logInfo('[Monipay Poller] Credited', {
      reference: txn.reference,
      orderId: processResult.orderId,
      amount_kobo: updatedTxn.amount
    });
  }
}

export const monipayPoller = new MonipayPoller();
