import crypto from 'node:crypto';

export const UNLOCK_AUDIENCE = 'agentux-command:sonar-unlock';
export const UNLOCK_TOKEN_MAX_LIFETIME_SECONDS = 24 * 60 * 60;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function assertNonEmpty(value, name) {
  const s = String(value ?? '').trim();
  if (!s) throw new Error(`${name} is required`);
  return s;
}

function spkiFromRawEd25519(raw) {
  if (raw.length !== 32) {
    throw new Error('sonar unlock key must be 32 raw Ed25519 bytes');
  }
  return crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki'
  });
}

/**
 * Extracts the raw 32-byte Ed25519 public key encoded as base64url without padding,
 * matching `AGENTUX_COMMAND_SONAR_UNLOCK_KEYS` in agentux-command.
 */
export function derivePublicKeyBase64Url(privateKeyPem) {
  const keyObj = crypto.createPrivateKey(privateKeyPem);
  const pubDer = crypto.createPublicKey(keyObj).export({ type: 'spki', format: 'der' });
  return Buffer.from(pubDer).subarray(-32).toString('base64url');
}

/**
 * Signs an Ed25519 (`EdDSA`) unlock JWT matching `agentux-command`'s `UnlockKeys::verify`.
 */
export function signUnlockToken({
  privateKeyPem,
  org,
  run,
  digest,
  ref,
  minutes = 60,
  nowSec = Math.floor(Date.now() / 1000)
}) {
  const cleanOrg = assertNonEmpty(org, 'org');
  const cleanRun = assertNonEmpty(run, 'run');
  const cleanDigest = assertNonEmpty(digest, 'digest');
  const cleanRef = assertNonEmpty(ref, 'ref');
  if (Buffer.byteLength(cleanRef, 'utf8') > 256) {
    throw new Error('ref must be at most 256 bytes');
  }
  const mins = Number(minutes);
  if (!Number.isInteger(mins) || mins < 1 || mins > 1440) {
    throw new Error('minutes must be an integer between 1 and 1440');
  }

  const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    aud: UNLOCK_AUDIENCE,
    org: cleanOrg,
    run: cleanRun,
    digest: cleanDigest,
    ref: cleanRef,
    iat: nowSec,
    exp: nowSec + mins * 60
  })).toString('base64url');

  const signingInput = `${header}.${payload}`;
  const signature = crypto.sign(null, Buffer.from(signingInput), privateKeyPem).toString('base64url');
  return `${signingInput}.${signature}`;
}

/**
 * Verifies an Ed25519 unlock JWT against a base64url raw public key (or comma-separated list).
 */
export function verifyUnlockToken({
  publicKeyBase64Url,
  token,
  org,
  run,
  digest,
  nowSec = Math.floor(Date.now() / 1000),
  leewaySec = 60
}) {
  const parts = String(token ?? '').split('.');
  if (parts.length !== 3) {
    throw new Error('invalid JWT format');
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
  if (header.alg !== 'EdDSA') {
    throw new Error(`unexpected JWT algorithm: ${header.alg}`);
  }

  const keys = String(publicKeyBase64Url ?? '')
    .split(',')
    .map((k) => k.trim().replace(/=+$/, ''))
    .filter(Boolean);
  if (!keys.length) {
    throw new Error('no public keys configured');
  }

  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`);
  const sigBytes = Buffer.from(sigB64, 'base64url');
  let verified = false;
  for (const keyB64 of keys) {
    const raw = Buffer.from(keyB64, 'base64url');
    const pubKey = spkiFromRawEd25519(raw);
    if (crypto.verify(null, signingInput, pubKey, sigBytes)) {
      verified = true;
      break;
    }
  }
  if (!verified) {
    throw new Error('invalid JWT signature');
  }

  const claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  if (claims.aud !== UNLOCK_AUDIENCE) {
    throw new Error('invalid JWT audience');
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
    throw new Error('unlock token is not for this content');
  }
  const ref = String(claims.ref ?? '').trim();
  if (!ref || Buffer.byteLength(ref, 'utf8') > 256) {
    throw new Error('ref is required, at most 256 bytes');
  }
  return { ref, claims };
}
