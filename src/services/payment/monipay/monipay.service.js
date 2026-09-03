import crypto from 'crypto';
import { logError, logInfo, logWarn } from '../../../utils/logger.js';
import { MONIPAY_ENDPOINTS, ERROR_MESSAGES, PAYMENT_LIMITS } from '../../../constants/payment.constants.js';

const MONIPAY_BASE_URL = 'https://api.monipay.ng';

export class MonipayError extends Error {
  constructor(message, statusCode = 500, code = null, data = null) {
    super(message);
    this.name = 'MonipayError';
    this.statusCode = statusCode;
    this.code = code;
    this.data = data;
  }
}

function getSecretKey() {
  const key = process.env.MONIPAY_SECRET_KEY;
  if (!key) {
    throw new MonipayError('MONIPAY_SECRET_KEY not configured', 500, 'CONFIG_ERROR');
  }
  return key;
}

// Confirmed against the real API (not just the spec, which said "public or
// private key" for initialize and turned out to be wrong): initialize
// rejects the private key outright ("Use public key for this endpoint. Do
// not use private key.") and requires the public key; verify requires the
// private/secret key. `keyType` lets each call site pick correctly.
async function monipayRequest(endpoint, options = {}, keyType = 'secret') {
  const key = keyType === 'public' ? getPublicKey() : getSecretKey();
  const url = `${MONIPAY_BASE_URL}${endpoint}`;
  const headers = {
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    ...options.headers,
  };

  try {
    const response = await fetch(url, { ...options, headers });
    const data = await response.json();

    // Monipay's spec hedges on the exact success envelope ("names may nest
    // under data") — treat any non-2xx, or an explicit status:false, as a
    // failure rather than assuming a specific shape.
    if (!response.ok || data?.status === false) {
      logError('Monipay API Error', { endpoint, status: response.status, message: data?.message, data });
      throw new MonipayError(
        data?.message || ERROR_MESSAGES.MONIPAY_API_ERROR,
        response.status,
        'API_ERROR',
        data
      );
    }

    return data;
  } catch (error) {
    if (error instanceof MonipayError) throw error;
    logError('Monipay Request Failed', { endpoint, error: error.message });
    throw new MonipayError(ERROR_MESSAGES.MONIPAY_API_ERROR, 500, 'REQUEST_FAILED', { originalError: error.message });
  }
}

export async function initializeTransaction({ email, amount, reference, callback_url, metadata = {}, channels }) {
  if (!email || !amount || !reference) {
    throw new MonipayError('Email, amount, and reference are required', 400, 'VALIDATION_ERROR');
  }
  if (amount < PAYMENT_LIMITS.MIN_AMOUNT) {
    throw new MonipayError(ERROR_MESSAGES.AMOUNT_TOO_LOW, 400, 'VALIDATION_ERROR');
  }

  const payload = { email, amount, reference, currency: PAYMENT_LIMITS.DEFAULT_CURRENCY, metadata };
  if (callback_url) payload.callback_url = callback_url;
  if (channels && channels.length > 0) payload.channels = channels;

  const response = await monipayRequest(MONIPAY_ENDPOINTS.INITIALIZE, {
    method: 'POST',
    body: JSON.stringify(payload),
  }, 'public');

  // Field names per spec may or may not nest under `data` — accept both so a
  // minor response-shape difference doesn't silently drop the auth URL.
  const body = response.data || response;

  logInfo('[Monipay] Transaction initialized', { reference });

  return {
    authorization_url: body.authorization_url,
    access_code: body.access_code,
    reference: body.reference || body.order_id || body.trans_id || reference,
  };
}

export async function verifyTransaction(reference) {
  if (!reference) {
    throw new MonipayError('Reference is required', 400, 'VALIDATION_ERROR');
  }

  const response = await monipayRequest(`${MONIPAY_ENDPOINTS.VERIFY}/${encodeURIComponent(reference)}`, {
    method: 'GET',
  });

  const data = response.data || response;
  // Spec: "treat paid if status indicates success" — Monipay may return either
  // a Paystack-style lowercase 'success' or an uppercase 'APPROVED'.
  const rawStatus = String(data.status || '').toLowerCase();
  const isSuccess = rawStatus === 'success' || rawStatus === 'approved';

  logInfo('[Monipay] Transaction verified', { reference, status: data.status, amount: data.amount });

  return {
    id: data.id,
    reference: data.reference || reference,
    status: isSuccess ? 'success' : rawStatus || 'failed',
    amount: data.amount,
    currency: data.currency || PAYMENT_LIMITS.DEFAULT_CURRENCY,
    channel: data.channel || null,
    paid_at: data.paid_at || null,
    customer: {
      id: data.customer?.id,
      email: data.customer?.email,
    },
    authorization: data.authorization || null,
    metadata: data.metadata || {},
  };
}

// x-monipay-signature: HMAC-SHA512 of the raw request body using the secret
// key (or a separate MONIPAY_WEBHOOK_SECRET if the dashboard issues one).
export function verifyWebhookSignature(payload, signature) {
  if (!signature) {
    logWarn('[Monipay] Missing webhook signature');
    return false;
  }

  const secret = process.env.MONIPAY_WEBHOOK_SECRET || getSecretKey();
  const payloadString = typeof payload === 'string' ? payload : payload.toString('utf8');
  const hash = crypto.createHmac('sha512', secret).update(payloadString).digest('hex');

  const expected = Buffer.from(hash, 'hex');
  const received = Buffer.from(signature, 'hex');
  if (expected.length !== received.length) {
    logWarn('[Monipay] Invalid webhook signature length');
    return false;
  }

  const isValid = crypto.timingSafeEqual(expected, received);
  if (!isValid) logWarn('[Monipay] Invalid webhook signature');
  return isValid;
}

export function parseWebhookEvent(payload) {
  const body = Buffer.isBuffer(payload) ? JSON.parse(payload.toString('utf8')) : payload;
  if (!body || !body.event || !body.data) {
    throw new MonipayError('Invalid webhook payload', 400, 'INVALID_PAYLOAD');
  }

  let eventId = body.id;
  if (!eventId && body.data?.reference) {
    const eventData = `${body.data.reference}-${body.event}`;
    eventId = `evt_${crypto.createHash('sha256').update(eventData).digest('hex').substring(0, 16)}`;
  }

  return { event: body.event, data: body.data, eventId };
}

export function isConfigured() {
  return !!(process.env.MONIPAY_SECRET_KEY && process.env.MONIPAY_PUBLIC_KEY);
}

export function getPublicKey() {
  const key = process.env.MONIPAY_PUBLIC_KEY;
  if (!key) {
    throw new MonipayError('MONIPAY_PUBLIC_KEY not configured', 500, 'CONFIG_ERROR');
  }
  return key;
}
