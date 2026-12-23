import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { derivePublicKeyBase64Url, signUnlockToken, verifyUnlockToken } from './tokens.mjs';
import { extractUnlockIntent, verifyStripeSignature } from './stripe.mjs';
import { createBillingHandler } from './server.mjs';

const { privateKey } = crypto.generateKeyPairSync('ed25519');
const PRIVATE_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
const PUBLIC_B64 = derivePublicKeyBase64Url(PRIVATE_PEM);

function signStripeHeader(rawBody, secret, ts = Math.floor(Date.now() / 1000)) {
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

test('Ed25519 unlock tokens sign and verify, and reject tamper/expiry/wrong-org', () => {
  const now = 1_796_800_000;
  const digest = 'a'.repeat(64);
  const token = signUnlockToken({
    privateKeyPem: PRIVATE_PEM,
    org: 'acme',
    run: 'run-42',
    digest,
    ref: 'pi_stripe_123',
    minutes: 60,
    nowSec: now
  });

  const verified = verifyUnlockToken({
    publicKeyBase64Url: PUBLIC_B64,
    token,
    org: 'acme',
    run: 'run-42',
    digest,
    nowSec: now + 30
  });
  assert.equal(verified.ref, 'pi_stripe_123');

  assert.throws(
    () => verifyUnlockToken({ publicKeyBase64Url: PUBLIC_B64, token, org: 'other', run: 'run-42', digest, nowSec: now }),
    /organization/
  );
  assert.throws(
    () => verifyUnlockToken({ publicKeyBase64Url: PUBLIC_B64, token, org: 'acme', run: 'run-42', digest, nowSec: now + 4000 }),
    /expired/
  );
  const tampered = `${token.slice(0, -4)}AAAA`;
  assert.throws(
    () => verifyUnlockToken({ publicKeyBase64Url: PUBLIC_B64, token: tampered, org: 'acme', run: 'run-42', digest, nowSec: now }),
    /signature/
  );
});

test('Stripe webhook signature verification rejects invalid signature and stale timestamp', () => {
  const secret = 'whsec_test_123';
  const body = JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed' });
  const now = 1_796_800_000;
  const header = signStripeHeader(body, secret, now);
  assert.equal(verifyStripeSignature(body, header, secret, { nowSec: now }), true);

  assert.throws(() => verifyStripeSignature(body, signStripeHeader(body, 'wrong', now), secret, { nowSec: now }), /Invalid/);
  assert.throws(() => verifyStripeSignature(body, signStripeHeader(body, secret, now - 600), secret, { nowSec: now }), /tolerance/);
});

test('Billing HTTP handler creates checkout, processes paid webhook, and unlocks Command', async () => {
  const secret = 'whsec_billing_test';
  const digest = 'b'.repeat(64);
  const unlockedCalls = [];

  const mockFetch = async (url, init) => {
    if (url === 'https://api.stripe.com/v1/checkout/sessions') {
      return new Response(JSON.stringify({ id: 'cs_test_999', url: 'https://checkout.stripe.com/pay/cs_test_999' }), { status: 200 });
    }
    if (url === 'https://cmd.local/v1/organizations/acme/runs/run-99/sonar-report/unlock') {
      unlockedCalls.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization });
      return new Response(JSON.stringify({ unlocked: true }), { status: 200 });
    }
    return new Response('unexpected', { status: 500 });
  };

  const server = http.createServer(createBillingHandler({
    stripeSecretKey: 'sk_test_123',
    stripeWebhookSecret: secret,
    signingKeyPem: PRIVATE_PEM,
    commandUrl: 'https://cmd.local',
    commandToken: 'cmd_tok_abc',
    corsOrigin: 'https://command.example.invalid',
    fetchImpl: mockFetch
  }));

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const healthRes = await fetch(`${baseUrl}/healthz`);
    assert.equal(healthRes.headers.get('access-control-allow-origin'), 'https://command.example.invalid');
    assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(healthRes.headers.get('cache-control'), 'no-store');
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.publicKey, PUBLIC_B64);

    const preflight = await fetch(`${baseUrl}/v1/checkout`, { method: 'OPTIONS' });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://command.example.invalid');
    assert.match(preflight.headers.get('access-control-allow-methods'), /POST/);

    const checkoutRes = await fetch(`${baseUrl}/v1/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ org: 'acme', run: 'run-99', digest })
    });
    assert.equal(checkoutRes.status, 201);
    const checkout = await checkoutRes.json();
    assert.equal(checkout.sessionId, 'cs_test_999');

    const event = {
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_999',
          payment_status: 'paid',
          payment_intent: 'pi_test_999',
          metadata: { org: 'acme', run: 'run-99', digest }
        }
      }
    };
    assert.equal(extractUnlockIntent(event).ref, 'pi_test_999');

    const rawEvent = JSON.stringify(event);
    const hookRes = await fetch(`${baseUrl}/v1/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Stripe-Signature': signStripeHeader(rawEvent, secret)
      },
      body: rawEvent
    });
    assert.equal(hookRes.status, 200);
    const hookBody = await hookRes.json();
    assert.equal(hookBody.unlocked, true);
    assert.equal(hookBody.commandUnlocked, true);

    assert.equal(unlockedCalls.length, 1);
    assert.equal(unlockedCalls[0].auth, 'Bearer cmd_tok_abc');
    const tokenRes = await fetch(`${baseUrl}/v1/unlock-tokens/cs_test_999`).then((r) => r.json());
    assert.equal(tokenRes.unlockToken, unlockedCalls[0].body.unlockToken);
    assert.equal(verifyUnlockToken({
      publicKeyBase64Url: PUBLIC_B64,
      token: tokenRes.unlockToken,
      org: 'acme',
      run: 'run-99',
      digest
    }).ref, 'pi_test_999');

    // Single-use claim: second fetch must return 404.
    const secondClaim = await fetch(`${baseUrl}/v1/unlock-tokens/cs_test_999`);
    assert.equal(secondClaim.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Billing HTTP handler enforces redirect allowlist, input validation, body size limit, and server-only unlock mode', async () => {
  const secret = 'whsec_sec_test';
  const digest = 'c'.repeat(64);
  const server = http.createServer(createBillingHandler({
    stripeSecretKey: 'sk_test_123',
    stripeWebhookSecret: secret,
    signingKeyPem: PRIVATE_PEM,
    allowedRedirectOrigins: ['https://command.example.invalid'],
    exposeUnlockTokens: false,
    commandUrl: 'https://cmd.local',
    fetchImpl: async () => new Response(JSON.stringify({ unlocked: true }), { status: 200 })
  }));

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const openRedirect = await fetch(`${baseUrl}/v1/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ org: 'acme', run: 'run-1', digest, successUrl: 'https://evil.invalid/steal' })
    });
    assert.equal(openRedirect.status, 400);

    const badDigest = await fetch(`${baseUrl}/v1/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ org: 'acme', run: 'run-1', digest: 'not-sha256' })
    });
    assert.equal(badDigest.status, 400);

    const oversized = await fetch(`${baseUrl}/v1/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ org: 'acme', run: 'run-1', digest, pad: 'x'.repeat(70 * 1024) })
    });
    assert.equal(oversized.status, 413);

    const event = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_server_only',
          payment_status: 'paid',
          payment_intent: 'pi_server_only',
          metadata: { org: 'acme', run: 'run-1', digest }
        }
      }
    });
    const hook = await fetch(`${baseUrl}/v1/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signStripeHeader(event, secret) },
      body: event
    });
    assert.equal(hook.status, 200);
    const claimDisabled = await fetch(`${baseUrl}/v1/unlock-tokens/cs_server_only`);
    assert.equal(claimDisabled.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Billing HTTP handler supports /v1/pay redirect and sends unlock email via Resend on paid webhook', async () => {
  const secret = 'whsec_mail_test';
  const digest = 'd'.repeat(64);
  const sentEmails = [];
  let stripeForm = '';

  const mockFetch = async (url, init) => {
    if (url === 'https://api.stripe.com/v1/checkout/sessions') {
      stripeForm = init.body;
      return new Response(JSON.stringify({ id: 'cs_mail_1', url: 'https://checkout.stripe.com/pay/cs_mail_1' }), { status: 200 });
    }
    if (url === 'https://api.resend.com/emails') {
      sentEmails.push({ auth: init.headers.Authorization, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ id: 'email_123' }), { status: 200 });
    }
    return new Response('unexpected', { status: 500 });
  };

  const server = http.createServer(createBillingHandler({
    stripeSecretKey: 'sk_test_123',
    stripeWebhookSecret: secret,
    signingKeyPem: PRIVATE_PEM,
    resendApiKey: 're_test_123',
    consoleUrl: 'https://command.example.invalid/console/',
    fetchImpl: mockFetch
  }));

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const payRes = await fetch(`${baseUrl}/v1/pay?org=acme&run=run-7&digest=${digest}&email=ciso@acme.test`, {
      redirect: 'manual'
    });
    assert.equal(payRes.status, 303);
    assert.equal(payRes.headers.get('location'), 'https://checkout.stripe.com/pay/cs_mail_1');
    assert.match(stripeForm, /customer_email=ciso%40acme\.test/);

    const badPay = await fetch(`${baseUrl}/v1/pay?org=acme&run=run-7&digest=bad`);
    assert.equal(badPay.status, 400);

    const event = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_mail_1',
          payment_status: 'paid',
          payment_intent: 'pi_mail_1',
          customer_details: { email: 'ciso@acme.test' },
          metadata: { org: 'acme', run: 'run-7', digest }
        }
      }
    });
    const hookRes = await fetch(`${baseUrl}/v1/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signStripeHeader(event, secret) },
      body: event
    });
    assert.equal(hookRes.status, 200);
    const hookBody = await hookRes.json();
    assert.equal(hookBody.emailSent, true);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].auth, 'Bearer re_test_123');
    assert.deepEqual(sentEmails[0].body.to, ['ciso@acme.test']);
    assert.match(sentEmails[0].body.text, new RegExp(digest));
    assert.match(sentEmails[0].body.html, /eyJ/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Billing HTTP handler supports recurring Stripe subscriptions and /v1/subscriptions/unlock', async () => {
  const secret = 'whsec_sub_test';
  const digest = 'e'.repeat(64);
  let stripeForm = '';

  const mockFetch = async (url, init) => {
    if (url === 'https://api.stripe.com/v1/checkout/sessions') {
      stripeForm = init.body;
      return new Response(JSON.stringify({ id: 'cs_sub_1', url: 'https://checkout.stripe.com/pay/cs_sub_1' }), { status: 200 });
    }
    return new Response('unexpected', { status: 500 });
  };

  const server = http.createServer(createBillingHandler({
    stripeSecretKey: 'sk_test_123',
    stripeWebhookSecret: secret,
    signingKeyPem: PRIVATE_PEM,
    stripeSubscriptionPriceId: 'price_pro_monthly',
    subscriptionApiToken: 'sub_api_secret',
    fetchImpl: mockFetch
  }));

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const subCheckout = await fetch(`${baseUrl}/v1/subscriptions/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ org: 'acme', email: 'fin@acme.test' })
    });
    assert.equal(subCheckout.status, 201);
    assert.match(stripeForm, /mode=subscription/);
    assert.match(stripeForm, /line_items%5B0%5D%5Bprice%5D=price_pro_monthly/);

    // Before activation: 401 without token, 402 without active subscription
    const unauth = await fetch(`${baseUrl}/v1/subscriptions/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong' },
      body: JSON.stringify({ org: 'acme', run: 'r-1', digest })
    });
    assert.equal(unauth.status, 401);

    const unpaid = await fetch(`${baseUrl}/v1/subscriptions/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sub_api_secret' },
      body: JSON.stringify({ org: 'acme', run: 'r-1', digest })
    });
    assert.equal(unpaid.status, 402);

    // Activate via Stripe webhook
    const activeEvent = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_sub_1',
          mode: 'subscription',
          payment_status: 'paid',
          subscription: 'sub_123',
          customer: 'cus_123',
          metadata: { org: 'acme' }
        }
      }
    });
    const hookActive = await fetch(`${baseUrl}/v1/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signStripeHeader(activeEvent, secret) },
      body: activeEvent
    });
    assert.equal(hookActive.status, 200);

    const unlocked = await fetch(`${baseUrl}/v1/subscriptions/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sub_api_secret' },
      body: JSON.stringify({ org: 'acme', run: 'r-1', digest })
    });
    assert.equal(unlocked.status, 200);
    const unlockedBody = await unlocked.json();
    assert.equal(unlockedBody.ref, 'sub:sub_123');
    assert.equal(verifyUnlockToken({
      publicKeyBase64Url: PUBLIC_B64,
      token: unlockedBody.unlockToken,
      org: 'acme',
      run: 'r-1',
      digest
    }).ref, 'sub:sub_123');

    // Cancel via webhook -> 402 again
    const cancelEvent = JSON.stringify({
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_123', customer: 'cus_123', metadata: { org: 'acme' } } }
    });
    const hookCancel = await fetch(`${baseUrl}/v1/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signStripeHeader(cancelEvent, secret) },
      body: cancelEvent
    });
    assert.equal(hookCancel.status, 200);

    const afterCancel = await fetch(`${baseUrl}/v1/subscriptions/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sub_api_secret' },
      body: JSON.stringify({ org: 'acme', run: 'r-2', digest })
    });
    assert.equal(afterCancel.status, 402);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

const HOOK_SECRET = 'whsec_state_test';
const DIGEST = 'f'.repeat(64);

/** A billing server with its state in `dir`; `stop` and call again to restart it. */
async function startWithState(dir, config = {}) {
  const server = http.createServer(createBillingHandler({
    stripeWebhookSecret: HOOK_SECRET,
    signingKeyPem: PRIVATE_PEM,
    subscriptionApiToken: 'sub_api_secret',
    subscriptionStoreFile: join(dir, 'subscriptions.json'),
    tokenStoreFile: join(dir, 'tokens.json'),
    ...config
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    stop: () => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    }),
    async hook(event) {
      const raw = JSON.stringify(event);
      const res = await fetch(`${baseUrl}/v1/webhooks/stripe`, {
        method: 'POST',
        headers: { 'Stripe-Signature': signStripeHeader(raw, HOOK_SECRET) },
        body: raw
      });
      return res.status;
    },
    async unlock(org) {
      const res = await fetch(`${baseUrl}/v1/subscriptions/unlock`, {
        method: 'POST',
        headers: { Authorization: 'Bearer sub_api_secret' },
        body: JSON.stringify({ org, run: 'r-1', digest: DIGEST })
      });
      return { status: res.status, ref: (await res.json()).ref };
    }
  };
}

function subscriptionEvent(type, id, org, status, created) {
  return { type: `customer.subscription.${type}`, created, data: { object: { id, status, metadata: { org } } } };
}

async function withDir(run) {
  const dir = await mkdtemp(join(tmpdir(), 'sonar-billing-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('Subscriptions and unclaimed unlock tokens survive a restart', () => withDir(async (dir) => {
  let billing = await startWithState(dir);
  assert.equal(await billing.hook(subscriptionEvent('updated', 'sub_A', 'acme', 'active', 100)), 200);
  assert.equal(await billing.hook({
    type: 'checkout.session.completed',
    data: { object: { id: 'cs_1', payment_status: 'paid', payment_intent: 'pi_1', metadata: { org: 'acme', run: 'r-1', digest: DIGEST } } }
  }), 200);
  await billing.stop();

  billing = await startWithState(dir);
  try {
    assert.deepEqual(await billing.unlock('acme'), { status: 200, ref: 'sub:sub_A' });
    assert.equal((await billing.unlock('other')).status, 402);
    assert.equal((await fetch(`${billing.baseUrl}/v1/unlock-tokens/cs_1`)).status, 200);
  } finally {
    await billing.stop();
  }

  // A claimed token stays claimed.
  billing = await startWithState(dir);
  try {
    assert.equal((await fetch(`${billing.baseUrl}/v1/unlock-tokens/cs_1`)).status, 404);
  } finally {
    await billing.stop();
  }
  assert.equal((await stat(join(dir, 'tokens.json'))).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(dir)).sort(), ['subscriptions.json', 'tokens.json']);
}));

test('An organization keeps access while any of its subscriptions is active', () => withDir(async (dir) => {
  const billing = await startWithState(dir);
  try {
    await billing.hook(subscriptionEvent('updated', 'sub_A', 'acme', 'active', 100));
    await billing.hook(subscriptionEvent('updated', 'sub_B', 'acme', 'active', 110));
    await billing.hook(subscriptionEvent('deleted', 'sub_B', 'acme', 'canceled', 120));
    assert.deepEqual(await billing.unlock('acme'), { status: 200, ref: 'sub:sub_A' });
    await billing.hook(subscriptionEvent('deleted', 'sub_A', 'acme', 'canceled', 130));
    assert.equal((await billing.unlock('acme')).status, 402);
  } finally {
    await billing.stop();
  }
}));

test('Late and repeated Stripe events do not undo newer ones', () => withDir(async (dir) => {
  const billing = await startWithState(dir);
  try {
    await billing.hook(subscriptionEvent('updated', 'sub_A', 'acme', 'active', 100));
    await billing.hook(subscriptionEvent('created', 'sub_A', 'acme', 'incomplete', 100));
    assert.equal((await billing.unlock('acme')).status, 200);
    await billing.hook(subscriptionEvent('updated', 'sub_A', 'acme', 'past_due', 200));
    await billing.hook(subscriptionEvent('updated', 'sub_A', 'acme', 'active', 150));
    assert.equal((await billing.unlock('acme')).status, 402);
    await billing.hook(subscriptionEvent('updated', 'sub_A', 'acme', 'active', 300));
    assert.equal((await billing.unlock('acme')).status, 200);
    await billing.hook(subscriptionEvent('deleted', 'sub_A', 'acme', 'canceled', 400));
    await billing.hook(subscriptionEvent('updated', 'sub_A', 'acme', 'active', 500));
    assert.equal((await billing.unlock('acme')).status, 402);
  } finally {
    await billing.stop();
  }
}));

test('A file from an earlier version is read, and concurrent events are all kept', () => withDir(async (dir) => {
  const file = join(dir, 'subscriptions.json');
  await writeFile(file, JSON.stringify({
    acme: { org: 'acme', subscriptionId: 'sub_old', customerId: 'cus_1', status: 'active', active: true }
  }));
  const billing = await startWithState(dir);
  try {
    assert.deepEqual(await billing.unlock('acme'), { status: 200, ref: 'sub:sub_old' });
    const ids = Array.from({ length: 20 }, (_, i) => `sub_${i}`);
    const statuses = await Promise.all(ids.map((id) => billing.hook(subscriptionEvent('updated', id, `org-${id}`, 'active', 100))));
    assert.ok(statuses.every((status) => status === 200));
    assert.deepEqual(Object.keys(JSON.parse(await readFile(file, 'utf8'))).sort(), ['sub_old', ...ids].sort());
  } finally {
    await billing.stop();
  }
}));

test('A damaged state file stops the service and is left as it is', () => withDir(async (dir) => {
  const file = join(dir, 'subscriptions.json');
  for (const damaged of ['{"acme": {"org"', '', '[]', '{"acme": {"active": true}}']) {
    await writeFile(file, damaged);
    await assert.rejects(startWithState(dir), /subscriptions\.json/);
    assert.equal(await readFile(file, 'utf8'), damaged);
  }
}));

test('A webhook whose state cannot be written is refused, so Stripe sends it again', () => withDir(async (dir) => {
  const missing = join(dir, 'missing');
  const billing = await startWithState(missing, { tokenStoreFile: '' });
  try {
    assert.equal(await billing.hook(subscriptionEvent('updated', 'sub_A', 'acme', 'active', 100)), 500);
  } finally {
    await billing.stop();
  }
}));
