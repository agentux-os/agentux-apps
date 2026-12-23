import crypto from 'node:crypto';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import {
  createCheckoutSession,
  createSubscriptionCheckoutSession,
  extractSubscriptionUpdate,
  extractUnlockIntent,
  verifyStripeSignature
} from './stripe.mjs';
import { derivePublicKeyBase64Url, signUnlockToken } from './tokens.mjs';
import { sendUnlockEmail } from './email.mjs';
import { openStore } from './store.mjs';

const MAX_BODY_BYTES = 64 * 1024;
const ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      const err = new Error('request body too large');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseAllowedOrigins(raw, fallbackUrls = []) {
  const set = new Set();
  const list = Array.isArray(raw) ? raw : String(raw || '').split(',');
  for (const item of list) {
    const trimmed = String(item || '').trim();
    if (!trimmed) continue;
    try {
      set.add(new URL(trimmed).origin);
    } catch { /* ignore invalid origin */ }
  }
  if (!set.size) {
    for (const u of fallbackUrls) {
      try {
        set.add(new URL(u).origin);
      } catch { /* ignore */ }
    }
  }
  return set;
}

function validateRedirectUrl(rawUrl, allowedOrigins) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('invalid redirect URL');
  }
  const isLocalHttp = parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw new Error('redirect URL must use https');
  }
  if (!allowedOrigins.has(parsed.origin)) {
    throw new Error(`redirect origin not allowed: ${parsed.origin}`);
  }
  return parsed.toString();
}

function timingSafeEqualString(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function pruneExpired(tokensMap, nowMs = Date.now()) {
  for (const [key, value] of tokensMap.entries()) {
    if (value.expiresAt <= nowMs) tokensMap.delete(key);
  }
}

/**
 * Records a subscription's new state, unless what is known is newer: Stripe
 * retries events and doesn't deliver them in order. Returns whether it did.
 */
function applySubscriptionUpdate(subscriptions, update, eventSeconds) {
  const known = subscriptions.get(update.subscriptionId);
  const at = Number.isFinite(eventSeconds) ? eventSeconds : Math.floor(Date.now() / 1000);
  if (known) {
    // A canceled subscription never comes back; Stripe makes a new one.
    if (known.status === 'canceled') return false;
    const knownAt = known.updatedAt ?? 0;
    if (at < knownAt && update.status !== 'canceled') return false;
    // `created` (incomplete) and `updated` (active) often share a second.
    if (at === knownAt && update.status === 'incomplete') return false;
  }
  subscriptions.set(update.subscriptionId, { ...update, updatedAt: at });
  return true;
}

function activeSubscription(subscriptions, org) {
  for (const sub of subscriptions.values()) {
    if (sub.org === org && sub.active) return sub;
  }
  return null;
}

/**
 * Creates the HTTP request handler for the Sonar Stripe Billing Bridge.
 */
export function createBillingHandler(config = {}) {
  const {
    stripeSecretKey = process.env.STRIPE_SECRET_KEY || '',
    stripeWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET || '',
    signingKeyPem = process.env.SONAR_UNLOCK_SIGNING_KEY || '',
    stripePriceId = process.env.STRIPE_PRICE_ID || '',
    stripeSubscriptionPriceId = process.env.STRIPE_SUBSCRIPTION_PRICE_ID || '',
    subscriptionApiToken = process.env.SUBSCRIPTION_API_TOKEN || '',
    subscriptionStoreFile = process.env.SUBSCRIPTION_STORE_FILE || '',
    amountCents = Number(process.env.SONAR_REPORT_PRICE_CENTS || 4900),
    currency = process.env.SONAR_REPORT_CURRENCY || 'usd',
    commandUrl = process.env.COMMAND_URL || '',
    commandToken = process.env.COMMAND_TOKEN || '',
    defaultSuccessUrl = process.env.CHECKOUT_SUCCESS_URL || 'https://command.example.invalid/console/?session_id={CHECKOUT_SESSION_ID}',
    defaultCancelUrl = process.env.CHECKOUT_CANCEL_URL || 'https://command.example.invalid/console/',
    tokenStoreFile = process.env.TOKEN_STORE_FILE || '',
    corsOrigin = process.env.CORS_ORIGIN || '',
    allowedRedirectOrigins: allowedRedirectConfig = process.env.ALLOWED_REDIRECT_ORIGINS || '',
    tokenTtlMs = Number(process.env.TOKEN_TTL_MS || 3600_000),
    singleUseClaim = config.singleUseClaim ?? true,
    exposeUnlockTokens = config.exposeUnlockTokens ?? ((process.env.EXPOSE_UNLOCK_TOKENS ?? 'true') !== 'false'),
    emailProvider = process.env.EMAIL_PROVIDER || '',
    resendApiKey = process.env.RESEND_API_KEY || '',
    emailWebhookUrl = process.env.EMAIL_WEBHOOK_URL || '',
    emailWebhookToken = process.env.EMAIL_WEBHOOK_TOKEN || '',
    emailFrom = process.env.EMAIL_FROM || 'AgentUX Sonar <sonar@agentux.dev>',
    consoleUrl = process.env.CONSOLE_URL || '',
    fetchImpl = fetch
  } = config;

  if (!signingKeyPem) {
    throw new Error('SONAR_UNLOCK_SIGNING_KEY is required');
  }
  const publicKey = derivePublicKeyBase64Url(signingKeyPem);
  const tokenStore = openStore(tokenStoreFile, {
    key: (record) => record.sessionId,
    valid: (record) => Boolean(record.sessionId && record.unlockToken) && Number.isFinite(record.expiresAt)
  });
  const tokens = tokenStore.entries;
  pruneExpired(tokens);
  const subscriptionStore = openStore(subscriptionStoreFile, {
    key: (sub) => sub.subscriptionId,
    valid: (sub) => Boolean(sub.org && sub.subscriptionId) && typeof sub.active === 'boolean'
  });
  const subscriptions = subscriptionStore.entries;
  const allowedOrigins = parseAllowedOrigins(allowedRedirectConfig, [defaultSuccessUrl, defaultCancelUrl]);
  const baseHeaders = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
    ...(corsOrigin ? {
      'Access-Control-Allow-Origin': corsOrigin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    } : {})
  };
  const reply = (res, status, body) => sendJson(res, status, body, baseHeaders);

  return async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const path = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, baseHeaders);
      res.end();
      return;
    }

    try {
      if (req.method === 'GET' && path === '/healthz') {
        return reply(res, 200, { ok: true, publicKey });
      }

      if (req.method === 'GET' && path === '/v1/pay') {
        const org = url.searchParams.get('org') || '';
        const run = url.searchParams.get('run') || '';
        const digest = url.searchParams.get('digest') || '';
        const email = (url.searchParams.get('email') || '').trim();
        if (!ID_PATTERN.test(org) || !ID_PATTERN.test(run)) {
          return reply(res, 400, { error: 'org and run must be 1..128 characters of [A-Za-z0-9._-]' });
        }
        if (!SHA256_PATTERN.test(digest)) {
          return reply(res, 400, { error: 'digest must be a 64-character SHA-256 hex string' });
        }
        if (email && !EMAIL_PATTERN.test(email)) {
          return reply(res, 400, { error: 'invalid email address' });
        }
        const session = await createCheckoutSession({
          apiKey: stripeSecretKey,
          priceId: stripePriceId,
          amountCents,
          currency,
          org,
          run,
          digest,
          customerEmail: email,
          successUrl: defaultSuccessUrl,
          cancelUrl: defaultCancelUrl,
          fetchImpl
        });
        res.writeHead(303, { ...baseHeaders, Location: session.checkoutUrl });
        res.end();
        return;
      }

      if (req.method === 'POST' && path === '/v1/checkout') {
        const raw = await readBody(req);
        let input;
        try {
          input = JSON.parse(raw || '{}');
        } catch {
          return reply(res, 400, { error: 'invalid JSON body' });
        }
        const { org, run, digest, successUrl, cancelUrl } = input;
        if (!ID_PATTERN.test(String(org ?? '')) || !ID_PATTERN.test(String(run ?? ''))) {
          return reply(res, 400, { error: 'org and run must be 1..128 characters of [A-Za-z0-9._-]' });
        }
        if (!SHA256_PATTERN.test(String(digest ?? ''))) {
          return reply(res, 400, { error: 'digest must be a 64-character SHA-256 hex string' });
        }
        let validatedSuccessUrl;
        let validatedCancelUrl;
        try {
          validatedSuccessUrl = validateRedirectUrl(successUrl || defaultSuccessUrl, allowedOrigins);
          validatedCancelUrl = validateRedirectUrl(cancelUrl || defaultCancelUrl, allowedOrigins);
        } catch (err) {
          return reply(res, 400, { error: err.message });
        }
        const session = await createCheckoutSession({
          apiKey: stripeSecretKey,
          priceId: stripePriceId,
          amountCents,
          currency,
          org,
          run,
          digest,
          successUrl: validatedSuccessUrl,
          cancelUrl: validatedCancelUrl,
          fetchImpl
        });
        return reply(res, 201, session);
      }

      if (req.method === 'POST' && path === '/v1/subscriptions/checkout') {
        if (!stripeSubscriptionPriceId) {
          return reply(res, 503, { error: 'recurring subscriptions are not configured' });
        }
        const raw = await readBody(req);
        let input;
        try {
          input = JSON.parse(raw || '{}');
        } catch {
          return reply(res, 400, { error: 'invalid JSON body' });
        }
        const { org, email = '', successUrl, cancelUrl } = input;
        if (!ID_PATTERN.test(String(org ?? ''))) {
          return reply(res, 400, { error: 'org must be 1..128 characters of [A-Za-z0-9._-]' });
        }
        const cleanEmail = String(email).trim();
        if (cleanEmail && !EMAIL_PATTERN.test(cleanEmail)) {
          return reply(res, 400, { error: 'invalid email address' });
        }
        let validatedSuccessUrl;
        let validatedCancelUrl;
        try {
          validatedSuccessUrl = validateRedirectUrl(successUrl || defaultSuccessUrl, allowedOrigins);
          validatedCancelUrl = validateRedirectUrl(cancelUrl || defaultCancelUrl, allowedOrigins);
        } catch (err) {
          return reply(res, 400, { error: err.message });
        }
        const session = await createSubscriptionCheckoutSession({
          apiKey: stripeSecretKey,
          priceId: stripeSubscriptionPriceId,
          org,
          customerEmail: cleanEmail,
          successUrl: validatedSuccessUrl,
          cancelUrl: validatedCancelUrl,
          fetchImpl
        });
        return reply(res, 201, session);
      }

      if (req.method === 'POST' && path === '/v1/subscriptions/unlock') {
        if (!subscriptionApiToken) {
          return reply(res, 503, { error: 'subscription unlock API is not configured' });
        }
        const auth = String(req.headers.authorization || '');
        const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
        if (!timingSafeEqualString(bearer, subscriptionApiToken)) {
          return reply(res, 401, { error: 'unauthorized' });
        }
        const raw = await readBody(req);
        let input;
        try {
          input = JSON.parse(raw || '{}');
        } catch {
          return reply(res, 400, { error: 'invalid JSON body' });
        }
        const { org, run, digest } = input;
        if (!ID_PATTERN.test(String(org ?? '')) || !ID_PATTERN.test(String(run ?? ''))) {
          return reply(res, 400, { error: 'org and run must be 1..128 characters of [A-Za-z0-9._-]' });
        }
        if (!SHA256_PATTERN.test(String(digest ?? ''))) {
          return reply(res, 400, { error: 'digest must be a 64-character SHA-256 hex string' });
        }
        const sub = activeSubscription(subscriptions, org);
        if (!sub) {
          return reply(res, 402, { error: 'organization has no active Sonar subscription' });
        }
        const ref = `sub:${sub.subscriptionId}`;
        const unlockToken = signUnlockToken({
          privateKeyPem: signingKeyPem,
          org,
          run,
          digest,
          ref
        });
        return reply(res, 200, { unlockToken, org, run, digest, ref });
      }

      if (req.method === 'POST' && path === '/v1/webhooks/stripe') {
        const raw = await readBody(req);
        const sig = req.headers['stripe-signature'];
        try {
          verifyStripeSignature(raw, sig, stripeWebhookSecret);
        } catch (err) {
          return reply(res, 400, { error: err.message });
        }

        const event = JSON.parse(raw);
        const subUpdate = extractSubscriptionUpdate(event);
        if (subUpdate) {
          applySubscriptionUpdate(subscriptions, subUpdate, event.created);
          // Also when nothing changed: Stripe retries after a failed write.
          await subscriptionStore.save();
          return reply(res, 200, { received: true, subscription: subUpdate });
        }
        const intent = extractUnlockIntent(event);
        if (!intent) {
          return reply(res, 200, { received: true, unlocked: false });
        }

        const unlockToken = signUnlockToken({
          privateKeyPem: signingKeyPem,
          org: intent.org,
          run: intent.run,
          digest: intent.digest,
          ref: intent.ref
        });
        pruneExpired(tokens);
        const record = {
          sessionId: intent.sessionId,
          unlockToken,
          org: intent.org,
          run: intent.run,
          digest: intent.digest,
          ref: intent.ref,
          expiresAt: Date.now() + tokenTtlMs
        };
        tokens.set(intent.sessionId, record);
        await tokenStore.save();

        let commandUnlocked = false;
        if (commandUrl) {
          const unlockEndpoint = `${commandUrl.replace(/\/+$/, '')}/v1/organizations/${encodeURIComponent(intent.org)}/runs/${encodeURIComponent(intent.run)}/sonar-report/unlock`;
          const headers = { 'Content-Type': 'application/json' };
          if (commandToken) headers.Authorization = `Bearer ${commandToken}`;
          const cmdRes = await fetchImpl(unlockEndpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify({ unlockToken })
          });
          if (!cmdRes.ok) {
            const errText = await cmdRes.text().catch(() => '');
            return reply(res, 502, { error: `Command unlock failed (${cmdRes.status}): ${errText}` });
          }
          commandUnlocked = true;
        }

        let emailSent = false;
        if (intent.customerEmail && (resendApiKey || emailWebhookUrl)) {
          const mailRes = await sendUnlockEmail({
            provider: emailProvider,
            resendApiKey,
            emailWebhookUrl,
            emailWebhookToken,
            from: emailFrom,
            to: intent.customerEmail,
            org: intent.org,
            run: intent.run,
            digest: intent.digest,
            unlockToken,
            ref: intent.ref,
            consoleUrl,
            fetchImpl
          });
          emailSent = Boolean(mailRes.sent);
        }

        return reply(res, 200, {
          received: true,
          unlocked: true,
          commandUnlocked,
          emailSent,
          sessionId: intent.sessionId
        });
      }

      if (req.method === 'GET' && path.startsWith('/v1/unlock-tokens/')) {
        if (!exposeUnlockTokens) {
          return reply(res, 404, { error: 'unlock token endpoint is disabled' });
        }
        const sessionId = decodeURIComponent(path.slice('/v1/unlock-tokens/'.length));
        pruneExpired(tokens);
        const record = tokens.get(sessionId);
        if (!record) {
          return reply(res, 404, { error: 'unlock token not found for session' });
        }
        if (singleUseClaim) {
          tokens.delete(sessionId);
          await tokenStore.save();
        }
        const { expiresAt: _expiresAt, ...publicRecord } = record;
        return reply(res, 200, publicRecord);
      }

      return reply(res, 404, { error: 'not found' });
    } catch (err) {
      return reply(res, err.status || 500, { error: err.message });
    }
  };
}

/**
 * Starts the HTTP billing server.
 */
export async function startBillingServer(config = {}) {
  let signingKeyPem = config.signingKeyPem || process.env.SONAR_UNLOCK_SIGNING_KEY || '';
  if (!signingKeyPem && process.env.SONAR_UNLOCK_SIGNING_KEY_FILE) {
    signingKeyPem = await readFile(process.env.SONAR_UNLOCK_SIGNING_KEY_FILE, 'utf8');
  }
  const handler = createBillingHandler({ ...config, signingKeyPem });
  const subscriptionPrice = config.stripeSubscriptionPriceId ?? process.env.STRIPE_SUBSCRIPTION_PRICE_ID;
  if (subscriptionPrice && !(config.subscriptionStoreFile ?? process.env.SUBSCRIPTION_STORE_FILE)) {
    console.warn('SUBSCRIPTION_STORE_FILE is not set: subscriptions are forgotten when this service stops');
  }
  const port = Number(config.port ?? process.env.PORT ?? 8787);
  const host = config.host ?? process.env.HOST ?? '127.0.0.1';
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(port, host, resolve));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await startBillingServer();
  const addr = server.address();
  console.log(`AgentUX Sonar Billing Bridge listening on http://${addr.address}:${addr.port}`);
}
