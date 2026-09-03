import crypto from 'crypto';
import { logError, logWarn, logInfo } from '../utils/logger.js';

// Timing-safe comparison prevents attackers from measuring how many bytes match
function timingSafeHexCompare(a, b) {
  try {
    const bufA = Buffer.from(a, 'hex');
    const bufB = Buffer.from(b, 'hex');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

// Set SKIP_WEBHOOK_VERIFY=true in .env for local testing only.
// Never set this in staging or production — it disables all signature checks.
export const verifyMonipayWebhook = (req, res, next) => {
  try {
    const signature = req.headers['x-monipay-signature'];
    // Spec: sign with the secret/private key, or a separate dashboard webhook
    // secret if Monipay issues one — MONIPAY_WEBHOOK_SECRET wins if set.
    const webhookSecret = process.env.MONIPAY_WEBHOOK_SECRET || process.env.MONIPAY_SECRET_KEY;
    const skipVerify = process.env.SKIP_WEBHOOK_VERIFY === 'true';

    logInfo('[Monipay Webhook] Received', { hasSignature: !!signature, hasSecret: !!webhookSecret });

    if (!webhookSecret) {
      logError('MONIPAY_SECRET_KEY / MONIPAY_WEBHOOK_SECRET not configured');
      if (skipVerify) {
        logWarn('[Monipay Webhook] SKIP_WEBHOOK_VERIFY=true — bypassing (local only)');
        return next();
      }
      return res.status(500).json({ status: false, message: 'Webhook verification configuration error' });
    }

    if (!signature) {
      logWarn('[Monipay Webhook] Missing x-monipay-signature header');
      if (skipVerify) {
        logWarn('[Monipay Webhook] SKIP_WEBHOOK_VERIFY=true — bypassing (local only)');
        return next();
      }
      return res.status(401).json({ status: false, message: 'Missing signature header' });
    }

    const rawBody = Buffer.isBuffer(req.body) ? req.body : req.rawBody;
    if (!rawBody) {
      logWarn('[Monipay Webhook] Missing raw body for signature verification');
      return res.status(400).json({ status: false, message: 'Invalid webhook payload' });
    }

    const payload = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
    const expected = crypto.createHmac('sha512', webhookSecret).update(payload).digest('hex');
    const isValid = timingSafeHexCompare(signature, expected);

    if (!isValid) {
      logError('Monipay webhook — invalid signature', { signatureLength: signature.length });
      if (skipVerify) {
        logWarn('[Monipay Webhook] SKIP_WEBHOOK_VERIFY=true — bypassing (local only)');
        return next();
      }
      return res.status(401).json({ status: false, message: 'Invalid signature' });
    }

    logInfo('[Monipay Webhook] Signature verified');
    next();
  } catch (error) {
    logError('Monipay webhook verification error', { message: error.message });
    const skipVerify = process.env.SKIP_WEBHOOK_VERIFY === 'true';
    if (skipVerify) {
      logWarn('[Monipay Webhook] SKIP_WEBHOOK_VERIFY=true — bypassing error (local only)');
      return next();
    }
    return res.status(500).json({ status: false, message: 'Signature verification failed' });
  }
};

export default verifyMonipayWebhook;
