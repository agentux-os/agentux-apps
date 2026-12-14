import http from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createCheckoutSession, extractUnlockIntent, verifyStripeSignature } from './stripe.mjs';
import { derivePublicKeyBase64Url, signUnlockToken } from './tokens.mjs';

function sendJson(res, status, body, corsHeaders = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function persistTokens(filePath, tokensMap) {
  if (!filePath) return;
  const data = Object.fromEntries(tokensMap.entries());
  await writeFile(filePath, JSON.stringify(data, null, 2));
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
    amountCents = Number(process.env.SONAR_REPORT_PRICE_CENTS || 4900),
    currency = process.env.SONAR_REPORT_CURRENCY || 'usd',
    commandUrl = process.env.COMMAND_URL || '',
    commandToken = process.env.COMMAND_TOKEN || '',
    defaultSuccessUrl = process.env.CHECKOUT_SUCCESS_URL || 'https://command.example.invalid/console/?session_id={CHECKOUT_SESSION_ID}',
    defaultCancelUrl = process.env.CHECKOUT_CANCEL_URL || 'https://command.example.invalid/console/',
    tokenStoreFile = process.env.TOKEN_STORE_FILE || '',
    corsOrigin = process.env.CORS_ORIGIN || '*',
    fetchImpl = fetch
  } = config;

  if (!signingKeyPem) {
    throw new Error('SONAR_UNLOCK_SIGNING_KEY is required');
  }
  const publicKey = derivePublicKeyBase64Url(signingKeyPem);
  const tokens = new Map();
  const corsHeaders = {
    'Access-Control-Allow-Origin': corsOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization'
  };
  const reply = (res, status, body) => sendJson(res, status, body, corsHeaders);

  return async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const path = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    try {
      if (req.method === 'GET' && path === '/healthz') {
        return reply(res, 200, { ok: true, publicKey });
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
        if (!org || !run || !digest) {
          return reply(res, 400, { error: 'org, run, and digest are required' });
        }
        const session = await createCheckoutSession({
          apiKey: stripeSecretKey,
          priceId: stripePriceId,
          amountCents,
          currency,
          org,
          run,
          digest,
          successUrl: successUrl || defaultSuccessUrl,
          cancelUrl: cancelUrl || defaultCancelUrl,
          fetchImpl
        });
        return reply(res, 201, session);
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
        const record = {
          sessionId: intent.sessionId,
          unlockToken,
          org: intent.org,
          run: intent.run,
          digest: intent.digest,
          ref: intent.ref
        };
        tokens.set(intent.sessionId, record);
        await persistTokens(tokenStoreFile, tokens);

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

        return reply(res, 200, {
          received: true,
          unlocked: true,
          commandUnlocked,
          sessionId: intent.sessionId
        });
      }

      if (req.method === 'GET' && path.startsWith('/v1/unlock-tokens/')) {
        const sessionId = decodeURIComponent(path.slice('/v1/unlock-tokens/'.length));
        const record = tokens.get(sessionId);
        if (!record) {
          return reply(res, 404, { error: 'unlock token not found for session' });
        }
        return reply(res, 200, record);
      }

      return reply(res, 404, { error: 'not found' });
    } catch (err) {
      return reply(res, 500, { error: err.message });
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
