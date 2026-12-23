# AgentUX Sonar Billing Bridge

Zero-dependency Node.js 22+ Stripe Checkout + Ed25519 (`EdDSA`) unlock token issuer for `agentux-command`.

## Environment Variables

| Variable | Description |
| --- | --- |
| `SONAR_UNLOCK_SIGNING_KEY` | PKCS#8 Ed25519 private key PEM (or `SONAR_UNLOCK_SIGNING_KEY_FILE`) |
| `STRIPE_SECRET_KEY` | Stripe secret API key (`sk_live_...` or `sk_test_...`) |
| `STRIPE_WEBHOOK_SECRET` | Stripe webhook signing secret (`whsec_...`) |
| `STRIPE_PRICE_ID` | Optional Stripe Price ID (falls back to `SONAR_REPORT_PRICE_CENTS` + `SONAR_REPORT_CURRENCY`) |
| `STRIPE_SUBSCRIPTION_PRICE_ID` | Optional recurring Stripe Price ID for Pro/Enterprise org subscriptions |
| `SUBSCRIPTION_API_TOKEN` | Bearer token protecting `POST /v1/subscriptions/unlock` |
| `SUBSCRIPTION_STORE_FILE` | JSON file that keeps the subscriptions. Set it when you sell them: without it they are forgotten when the service stops |
| `TOKEN_STORE_FILE` | Optional JSON file that keeps unlock tokens not yet claimed. It holds secrets |
| `SONAR_REPORT_PRICE_CENTS` | Default price in cents when `STRIPE_PRICE_ID` is unset (default `4900`) |
| `COMMAND_URL` | Optional `agentux-command` base URL for automatic unlock push on payment |
| `COMMAND_TOKEN` | Bearer token with `organization.publish` for `COMMAND_URL` |
| `CORS_ORIGIN` | Allowed Console origin for CORS (unset disables cross-origin access) |
| `ALLOWED_REDIRECT_ORIGINS` | Comma-separated origins allowed for `successUrl`/`cancelUrl` (prevents open redirects) |
| `EXPOSE_UNLOCK_TOKENS` | Set `false` to disable `GET /v1/unlock-tokens/:sessionId` when using server-to-server unlock only |
| `RESEND_API_KEY` | Optional Resend API key to email the Ed25519 unlock token to `customer_details.email` |
| `EMAIL_FROM` | Sender address for unlock emails (default `AgentUX Sonar <sonar@agentux.dev>`) |
| `EMAIL_WEBHOOK_URL` | Optional generic email webhook fallback if `RESEND_API_KEY` is unset |
| `CONSOLE_URL` | Optional Console URL included in unlock emails |
| `PORT` / `HOST` | Listen port (default `8787`) and host (default `127.0.0.1`) |

## Endpoints

- `GET /healthz` — Returns `{ ok: true, publicKey }` where `publicKey` is the base64url Ed25519 key for `AGENTUX_COMMAND_SONAR_UNLOCK_KEYS`.
- `GET /v1/pay?org=...&run=...&digest=...&email=...` — Creates a Stripe Checkout Session bound to `digest` and redirects (`303`) to Stripe (used by `report-teaser.html`).
- `POST /v1/checkout` — Creates a Stripe Checkout Session for `{ org, run, digest }`.
- `POST /v1/subscriptions/checkout` — Creates a recurring Stripe Subscription Checkout Session for `{ org, email? }`.
- `POST /v1/subscriptions/unlock` — Issues an Ed25519 unlock JWT for `{ org, run, digest }` if the organization has an active subscription (requires `Authorization: Bearer $SUBSCRIPTION_API_TOKEN`).
- `POST /v1/webhooks/stripe` — Verifies `Stripe-Signature`, mints the Ed25519 unlock JWT, and optionally unlocks the report in `agentux-command`.
- `GET /v1/unlock-tokens/:sessionId` — Returns the issued unlock token for a paid Checkout Session.

## Stored state

Both files are read at start and replaced whole on every change, so their directory must exist, be writable by the service's user (`node` in the image) and, in a container, be on a volume. A file that can't be read stops the service from starting instead of being overwritten. Run one instance per file.

An organization has access while any of its subscriptions is active. Files from earlier versions, with one subscription per organization, are read as they are. A subscription that an earlier version lost is not recovered until Stripe sends its next event, such as a renewal; a recent one can be resent from the Stripe dashboard.

## Run

```sh
node packages/sonar-billing/server.mjs
```
