# Stripe Billing with Gr4vy

A sample service that lets Stripe Billing run subscriptions while Gr4vy stores the cards and makes every charge and refund. It is the code behind the Gr4vy [Stripe Billing guide](https://docs.gr4vy.com/guides/features/recurring-payments/stripe-billing).

- Stripe Billing keeps plans, subscriptions, invoices, tax and the retry schedule.
- Gr4vy stores the card and routes each charge to your processors.
- This service joins the two. It keeps no database: the IDs that link the two systems live in Stripe metadata and in Gr4vy external identifiers.

> [!IMPORTANT]
> This is sample code, not a production service. It runs on one machine, its routes don't authenticate the caller, and it leaves out the parts listed in [Not covered](#not-covered). Use it to learn the flow and to test against a sandbox.

## How it works

| Moment | Stripe | This service | Gr4vy |
| --- | --- | --- | --- |
| Sign-up | Creates the customer and an `incomplete` subscription | Creates a checkout session; the page collects the card with Secure Fields | |
| First payment | | Charges the first invoice (`store: true`, customer-initiated) | Stores the card |
| | Marks the invoice `paid` and the subscription `active` | Creates a `custom` payment method, reports a payment record, attaches it to the invoice | |
| Renewal or retry | Sends `invoice.payment_attempt_required` | Charges the stored card (merchant-initiated) and reports the outcome | Routes the charge |
| Decline | Keeps the invoice `open`, the subscription `past_due`, and schedules a retry | Writes the decline code and a hard or soft class to the invoice metadata | |
| New card | | Charges the open invoice with the new card and makes it the default | Stores the new card |
| Refund | Records the refund and a credit note | Refunds in Gr4vy, then reports the refund | Refunds through the processor |

## Requirements

- Node.js 24 or later.
- Stripe API version `2026-11-18.endive`, which `src/clients.ts` pins.
- A Gr4vy sandbox instance and an API private key.
- A Stripe account in test mode, with:
  - a custom payment method type, created in the Dashboard at **Settings > Payments > Custom payment methods**. Stripe has no API for this step, and the type needs a logo: you can use `public/logo.png`;
  - a fixed retry schedule at **Revenue recovery > Retries > Card payments > Custom retries**. Smart Retries don't work with custom payment methods.

## Configure

1. Run `npm install`.
2. Copy `.env.example` to `.env`, and set:

| Variable | Value |
| --- | --- |
| `GR4VY_ID` | Your Gr4vy instance ID. |
| `GR4VY_SERVER` | `sandbox` (default) or `production`. |
| `GR4VY_MERCHANT_ACCOUNT_ID` | Your merchant account ID, `default` if you have one. |
| `GR4VY_PRIVATE_KEY_PATH` | The path to your API private key. |
| `GR4VY_PAYMENT_SERVICE_ID` | Optional, sandbox only: a connection to use instead of your Flow rules, such as the card simulator. |
| `STRIPE_SECRET_KEY` | Your Stripe test secret key, `sk_test_...`. |
| `STRIPE_CUSTOM_PAYMENT_METHOD_TYPE` | The `cpmt_...` ID of your custom payment method type. |
| `STRIPE_WEBHOOK_SECRET` | The `whsec_...` signing secret of your webhook endpoint. Only `npm start` needs it. |
| `PORT` | Optional, default `4242`. |

## Run

| Command | What it does |
| --- | --- |
| `npm run e2e` | Runs sign-up, a renewal, a refund, a soft decline with a retry, a new card and a hard decline, with Stripe test clocks, and checks both systems after each step. |
| `npm start` | Serves the sign-up page on `http://localhost:4242` and the webhook endpoint `/webhooks/stripe`. |
| `npm run poll` | Reads Stripe events from the API and handles them, for local development without webhooks. |
| `npm run typecheck` | Checks the TypeScript. |

The end-to-end test charges raw test card numbers, which only a sandbox accepts. For the decline scenarios, set `GR4VY_PAYMENT_SERVICE_ID` to your card simulator connection: it declines by amount, `200011` with `insufficient_funds` and `200001` with `canceled_payment_method`. The test leaves its test clocks and test customers in your Stripe account.

### Receive Stripe webhooks

To send Stripe's events to `npm start` on your machine, use the [Stripe CLI](https://docs.stripe.com/stripe-cli):

```bash
stripe listen --forward-to localhost:4242/webhooks/stripe \
  --events invoice.payment_attempt_required,invoice.payment_failed,invoice.paid,invoice.marked_uncollectible,customer.subscription.updated,customer.subscription.deleted
```

Put the `whsec_...` secret it prints in `STRIPE_WEBHOOK_SECRET`. Or run `npm run poll` in a second terminal instead.

## Files

| File | Purpose |
| --- | --- |
| `src/server.ts` | HTTP server: the sign-up page, its API routes and the Stripe webhook endpoint |
| `src/signup.ts` | Sign-up, first payment and linking the stored card to Stripe |
| `src/renewals.ts` | Handler for `invoice.payment_attempt_required` |
| `src/charge.ts` | Merchant-initiated charge with an idempotency key for each attempt |
| `src/report.ts` | Reports each outcome to Stripe's Payment Records API |
| `src/declines.ts` | Hard and soft decline classes |
| `src/card-update.ts` | Pays an open invoice with a new card |
| `src/refunds.ts` | Refund in Gr4vy, then report the refund and a credit note to Stripe |
| `src/events.ts` | Routes each Stripe event to its handler |
| `src/prices.ts` | Finds or creates the test price |
| `src/clients.ts`, `src/config.ts` | Gr4vy and Stripe clients, and settings from `.env` |
| `scripts/e2e.ts` | The end-to-end test |
| `scripts/poll-events.ts` | Reads Stripe events without webhooks |
| `public/index.html` | Sign-up page with Secure Fields |
| `public/logo.png` | A logo for the Stripe custom payment method type |

## Not covered

A production service adds these:

- Authentication on its API routes, and a check that the subscription belongs to the caller.
- A durable queue for Stripe events. The sample responds to Stripe and then charges in memory, so a crash in between loses the charge.
- A handler for Gr4vy transaction webhooks, to report a payment that is still processing after the sample stops waiting, such as one in `capture_pending`.
- The return from a 3-D Secure or other approval redirect at sign-up.
- Its own list of hard declines, agreed with its payments team. `src/declines.ts` is an example.

## Questions

For questions about Gr4vy, contact your Gr4vy account team or see the [Gr4vy docs](https://docs.gr4vy.com). To report a problem with this sample, open an issue.

## License

[MIT](LICENSE)
