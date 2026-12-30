import crypto from 'crypto';

const MAX_CLOCK_SKEW_MS = 60 * 1000;

/**
 * Create HMAC-SHA256 signed headers for service-to-service communication
 * between the Railway WhatsApp Worker and the main Next.js app.
 */
export function signWorkerRequest(secret, rawBody = '') {
  const cleanSecret = String(secret || '').trim();
  if (!cleanSecret) {
    throw new Error('WORKER_SHARED_SECRET is not configured.');
  }
  const timestamp = String(Date.now());
  const payload = `${timestamp}.${rawBody}`;
  const signature = crypto
    .createHmac('sha256', cleanSecret)
    .update(payload)
    .digest('hex');

  return {
    'x-worker-timestamp': timestamp,
    'x-worker-signature': signature,
  };
}

/**
 * Verify incoming HMAC-SHA256 signed request with constant-time comparison
 * and a 60-second anti-replay window.
 */
export function verifyWorkerRequest(secret, headers, rawBody = '') {
  const cleanSecret = String(secret || '').trim();
  if (!cleanSecret || cleanSecret.length < 16) {
    return { valid: false, status: 503, error: 'Worker shared secret is missing or too short.' };
  }

  const tsRaw = String(headers['x-worker-timestamp'] || '').trim();
  const sigRaw = String(headers['x-worker-signature'] || '').trim();
  if (!tsRaw || !sigRaw) {
    return { valid: false, status: 401, error: 'Missing HMAC authentication headers.' };
  }

  const tsNum = Number(tsRaw);
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() - tsNum) > MAX_CLOCK_SKEW_MS) {
    return { valid: false, status: 401, error: 'Request timestamp expired or invalid.' };
  }

  const expected = crypto
    .createHmac('sha256', cleanSecret)
    .update(`${tsRaw}.${rawBody}`)
    .digest('hex');

  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(sigRaw, 'utf8');
  if (expectedBuf.length !== actualBuf.length) {
    return { valid: false, status: 401, error: 'Invalid request signature.' };
  }

  if (!crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    return { valid: false, status: 401, error: 'Invalid request signature.' };
  }

  return { valid: true };
}
