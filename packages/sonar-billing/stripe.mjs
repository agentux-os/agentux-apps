import crypto from 'node:crypto';

/**
 * Verifies Stripe's `Stripe-Signature` header (`t=<ts>,v1=<hex>,...`) using HMAC-SHA256
 * and constant-time comparison.
 */
export function verifyStripeSignature(
  rawBody,
  signatureHeader,
  webhookSecret,
  { nowSec = Math.floor(Date.now() / 1000), toleranceSec = 300 } = {}
) {
  if (!webhookSecret) throw new Error('Stripe webhook secret is not configured');
  if (!signatureHeader) throw new Error('Missing Stripe-Signature header');

  let timestamp = null;
  const signatures = [];
  for (const part of String(signatureHeader).split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key === 't') timestamp = Number(val);
    else if (key === 'v1' && val) signatures.push(val);
  }

  if (!Number.isFinite(timestamp) || !signatures.length) {
    throw new Error('Malformed Stripe-Signature header');
  }
  if (Math.abs(nowSec - timestamp) > toleranceSec) {
    throw new Error('Stripe webhook timestamp outside tolerance');
  }

  const payload = typeof rawBody === 'string' ? rawBody : Buffer.from(rawBody).toString('utf8');
  const expectedHex = crypto
    .createHmac('sha256', webhookSecret)
    .update(`${timestamp}.${payload}`)
    .digest('hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  for (const sig of signatures) {
    if (sig.length !== expectedHex.length) continue;
    const sigBuf = Buffer.from(sig, 'hex');
    if (sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return true;
    }
  }
  throw new Error('Invalid Stripe webhook signature');
}

/**
 * Creates a Stripe Checkout Session for unlocking a Sonar report.
 */
export async function createCheckoutSession({
  apiKey,
  priceId = '',
  amountCents = 4900,
  currency = 'usd',
  productName = 'AgentUX Sonar Full PQC & Security Report',
  org,
  run,
  digest,
  customerEmail = '',
  successUrl,
  cancelUrl,
  fetchImpl = fetch
}) {
  if (!apiKey) throw new Error('STRIPE_SECRET_KEY is required');
  if (!org || !run || !digest) throw new Error('org, run, and digest are required');
  if (!successUrl || !cancelUrl) throw new Error('successUrl and cancelUrl are required');

  const params = new URLSearchParams();
  params.set('mode', 'payment');
  params.set('success_url', successUrl);
  params.set('cancel_url', cancelUrl);
  params.set('client_reference_id', `${org}:${run}`);
  params.set('metadata[org]', org);
  params.set('metadata[run]', run);
  params.set('metadata[digest]', digest);
  if (customerEmail && String(customerEmail).trim()) {
    params.set('customer_email', String(customerEmail).trim());
  }

  if (priceId) {
    params.set('line_items[0][price]', priceId);
    params.set('line_items[0][quantity]', '1');
  } else {
    params.set('line_items[0][price_data][currency]', currency);
    params.set('line_items[0][price_data][unit_amount]', String(amountCents));
    params.set('line_items[0][price_data][product_data][name]', productName);
    params.set('line_items[0][quantity]', '1');
  }

  const response = await fetchImpl('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: params.toString()
  });

  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(body?.error?.message || `Stripe Checkout failed with HTTP ${response.status}`);
  }
  return {
    sessionId: body.id,
    checkoutUrl: body.url
  };
}

/**
 * Extracts unlock intent from a verified `checkout.session.completed` Stripe event.
 * Returns null for unrelated or unpaid events.
 */
export function extractUnlockIntent(event) {
  if (!event || event.type !== 'checkout.session.completed') return null;
  const session = event.data?.object;
  if (!session || session.payment_status !== 'paid') return null;

  const org = session.metadata?.org;
  const run = session.metadata?.run;
  const digest = session.metadata?.digest;
  if (!org || !run || !digest) {
    throw new Error('checkout.session.completed is missing metadata (org, run, digest)');
  }

  return {
    sessionId: session.id,
    org,
    run,
    digest,
    ref: session.payment_intent || session.id,
    customerEmail: session.customer_details?.email || session.customer_email || ''
  };
}

/**
 * Creates a Stripe Checkout Session in `subscription` mode for an organization.
 */
export async function createSubscriptionCheckoutSession({
  apiKey,
  priceId,
  org,
  customerEmail = '',
  successUrl,
  cancelUrl,
  fetchImpl = fetch
}) {
  if (!apiKey) throw new Error('STRIPE_SECRET_KEY is required');
  if (!priceId) throw new Error('STRIPE_SUBSCRIPTION_PRICE_ID is required');
  if (!org) throw new Error('org is required');
  if (!successUrl || !cancelUrl) throw new Error('successUrl and cancelUrl are required');

  const params = new URLSearchParams();
  params.set('mode', 'subscription');
  params.set('success_url', successUrl);
  params.set('cancel_url', cancelUrl);
  params.set('client_reference_id', org);
  params.set('metadata[org]', org);
  params.set('subscription_data[metadata][org]', org);
  params.set('line_items[0][price]', priceId);
  params.set('line_items[0][quantity]', '1');
  if (customerEmail && String(customerEmail).trim()) {
    params.set('customer_email', String(customerEmail).trim());
  }

  const response = await fetchImpl('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: params.toString()
  });

  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(body?.error?.message || `Stripe Subscription Checkout failed with HTTP ${response.status}`);
  }
  return {
    sessionId: body.id,
    checkoutUrl: body.url
  };
}

/**
 * Extracts organization subscription state updates from Stripe webhook events.
 */
export function extractSubscriptionUpdate(event) {
  if (!event || !event.data?.object) return null;
  const obj = event.data.object;

  if (event.type === 'checkout.session.completed' && obj.mode === 'subscription') {
    if (obj.payment_status !== 'paid') return null;
    const org = obj.metadata?.org || obj.client_reference_id;
    if (!org) return null;
    return {
      org,
      subscriptionId: obj.subscription || obj.id,
      customerId: obj.customer || '',
      status: 'active',
      active: true
    };
  }

  if (
    event.type === 'customer.subscription.created' ||
    event.type === 'customer.subscription.updated' ||
    event.type === 'customer.subscription.deleted'
  ) {
    const org = obj.metadata?.org;
    if (!org) return null;
    const status = event.type === 'customer.subscription.deleted' ? 'canceled' : String(obj.status || 'incomplete');
    return {
      org,
      subscriptionId: obj.id,
      customerId: obj.customer || '',
      status,
      active: status === 'active' || status === 'trialing'
    };
  }

  return null;
}
