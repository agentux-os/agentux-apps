import crypto from 'node:crypto';

export const AGENTUX_BILLING_KEYS = 'E23fwNgtLjHVBYScM6zIK5uKWG282ubPqEA0s8waZzM';
export const UNLOCK_AUDIENCE = 'agentux-command:sonar-unlock';
const UNLOCK_TOKEN_MAX_LIFETIME_SECONDS = 24 * 60 * 60;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/**
 * Computes the canonical SHA-256 hex digest over `{ findings, cbom }`.
 */
export function computeReportDigest(findings = [], cbom = null) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ findings, cbom }))
    .digest('hex');
}

/**
 * Verifies an Ed25519 (`EdDSA`) unlock token offline for local CLI report unlocking.
 */
export function verifyLocalUnlockToken({
  token,
  org,
  run,
  digest,
  publicKeys = AGENTUX_BILLING_KEYS,
  nowSec = Math.floor(Date.now() / 1000),
  leewaySec = 60
}) {
  const parts = String(token ?? '').split('.');
  if (parts.length !== 3) {
    throw new Error('invalid unlock token format');
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
  if (header.alg !== 'EdDSA') {
    throw new Error(`unexpected unlock token algorithm: ${header.alg}`);
  }

  const keys = String(publicKeys || AGENTUX_BILLING_KEYS)
    .split(',')
    .map((k) => k.trim().replace(/=+$/, ''))
    .filter(Boolean);
  if (!keys.length) {
    throw new Error('no unlock public keys configured');
  }

  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`);
  const sigBytes = Buffer.from(sigB64, 'base64url');
  let verified = false;
  for (const keyB64 of keys) {
    const raw = Buffer.from(keyB64, 'base64url');
    if (raw.length !== 32) {
      throw new Error('unlock public key must be 32 raw Ed25519 bytes');
    }
    const pubKey = crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
      format: 'der',
      type: 'spki'
    });
    if (crypto.verify(null, signingInput, pubKey, sigBytes)) {
      verified = true;
      break;
    }
  }
  if (!verified) {
    throw new Error('invalid unlock token signature');
  }

  const claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  if (claims.aud !== UNLOCK_AUDIENCE) {
    throw new Error('invalid unlock token audience');
  }
  if (typeof claims.exp !== 'number' || claims.exp + leewaySec < nowSec) {
    throw new Error('unlock token expired');
  }
  const issued = typeof claims.iat === 'number' ? claims.iat : nowSec;
  if (claims.exp - Math.min(issued, nowSec) > UNLOCK_TOKEN_MAX_LIFETIME_SECONDS) {
    throw new Error('unlock token valid for more than a day');
  }
  if (claims.org !== org) {
    throw new Error('unlock token is not for this organization');
  }
  if (claims.run !== run) {
    throw new Error('unlock token is not for this run');
  }
  if (claims.digest !== digest) {
    throw new Error('unlock token is not for this document digest');
  }
  const ref = String(claims.ref ?? '').trim();
  if (!ref || Buffer.byteLength(ref, 'utf8') > 256) {
    throw new Error('unlock token ref is required, at most 256 bytes');
  }
  return { ref, claims };
}
