import crypto from 'node:crypto';
import type { StepName } from './types.ts';

export interface SignatureVerifyResult {
  ok: boolean;
  reason?: string;
  timestamp?: number;
}

/**
 * Generates a real Stripe-style `Stripe-Signature` header (`t=<ts>,v1=<hmac>`).
 * Useful for local tests, sandbox demos, and contract tests.
 */
export function signStripePayload(
  rawBody: string,
  secret: string,
  unixTimestampSeconds = Math.floor(Date.now() / 1000)
): string {
  const signedPayload = `${unixTimestampSeconds}.${rawBody}`;
  const signature = crypto
    .createHmac('sha256', secret)
    .update(signedPayload, 'utf8')
    .digest('hex');
  return `t=${unixTimestampSeconds},v1=${signature}`;
}

/**
 * Verifies a `Stripe-Signature` header using HMAC-SHA256, constant-time comparison,
 * and a replay protection window (default 300 seconds / 5 minutes).
 */
export function verifyStripeSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
  options: { nowSeconds?: number; toleranceSeconds?: number } = {}
): SignatureVerifyResult {
  if (!signatureHeader || signatureHeader.trim().length === 0) {
    return { ok: false, reason: 'missing_signature_header' };
  }
  if (!secret || secret.trim().length === 0) {
    return { ok: false, reason: 'missing_webhook_secret' };
  }

  const parts = signatureHeader.split(',').map((part) => part.trim());
  const timestampPart = parts.find((p) => p.startsWith('t='));
  const v1Parts = parts
    .filter((p) => p.startsWith('v1='))
    .map((p) => p.slice(3))
    .filter((hex) => /^[0-9a-f]+$/i.test(hex));

  if (!timestampPart || v1Parts.length === 0) {
    return { ok: false, reason: 'malformed_signature_header' };
  }

  const timestamp = Number(timestampPart.slice(2));
  if (!Number.isInteger(timestamp) || timestamp <= 0) {
    return { ok: false, reason: 'invalid_timestamp' };
  }

  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const toleranceSeconds = options.toleranceSeconds ?? 300;
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return { ok: false, reason: 'timestamp_outside_tolerance', timestamp };
  }

  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  for (const candidateHex of v1Parts) {
    if (candidateHex.length !== expectedHex.length) {
      continue;
    }
    const candidateBuf = Buffer.from(candidateHex, 'hex');
    if (crypto.timingSafeEqual(candidateBuf, expectedBuf)) {
      return { ok: true, timestamp };
    }
  }

  return { ok: false, reason: 'signature_mismatch', timestamp };
}

/**
 * Deterministic step-level idempotency key: scopes strictly to (tenant, deal, step)
 * so replays never collide across tenants or duplicate finished steps.
 */
export function buildIdempotencyKey(
  tenantId: string,
  dealId: string,
  stepName: StepName
): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${tenantId}:${dealId}:${stepName}`, 'utf8')
    .digest('hex')
    .slice(0, 20);
  return `idem_${hash}`;
}

export function hashActionToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

/**
 * Creates a signed, single-purpose HITL action token (Slack button / webhook resume URL).
 */
export function createSignedActionToken(
  secret: string,
  context: { tenant_id: string; run_id: string; purpose: 'assets_received' | 'dlq_replay'; nonce?: string }
): { rawToken: string; tokenHash: string } {
  const nonce = context.nonce ?? crypto.randomBytes(12).toString('hex');
  const payload = `${context.tenant_id}.${context.run_id}.${context.purpose}.${nonce}`;
  const mac = crypto
    .createHmac('sha256', secret)
    .update(payload, 'utf8')
    .digest('hex')
    .slice(0, 24);
  const rawToken = `${payload}.${mac}`;
  return { rawToken, tokenHash: hashActionToken(rawToken) };
}

export function verifySignedActionToken(secret: string, rawToken: string): boolean {
  const pieces = rawToken.split('.');
  if (pieces.length !== 5) {
    return false;
  }
  const [tenantId, runId, purpose, nonce, providedMac] = pieces;
  if (!tenantId || !runId || !purpose || !nonce || !/^[0-9a-f]{24}$/i.test(providedMac)) {
    return false;
  }
  const expectedMac = crypto
    .createHmac('sha256', secret)
    .update(`${tenantId}.${runId}.${purpose}.${nonce}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
  return crypto.timingSafeEqual(Buffer.from(providedMac, 'hex'), Buffer.from(expectedMac, 'hex'));
}
