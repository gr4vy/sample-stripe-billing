# Stripe Billing with Gr4vy: example middleware

This service lets Stripe Billing run subscriptions while Gr4vy stores the card and processes every charge.

- Stripe Billing keeps plans, subscriptions, invoices, tax and the retry schedule.
- Gr4vy stores the card and routes each charge to your processors.
- This service connects the two. It keeps no database: the IDs that link the two platforms live in Stripe metadata and in Gr4vy external identifiers.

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
- A Gr4vy sandbox instance and a private key.
- A Stripe account in test mode, with a custom payment method type. Create the type in the Dashboard at **Settings > Payments > Custom payment methods**. Stripe has no API for this step, and the type needs a logo.
- A fixed retry schedule in Stripe at **Revenue recovery > Retries > Card payments > Custom retries**. Smart Retries do not work with custom payment methods.

## Configure

1. Copy `.env.example` to `.env`.
2. Fill in the Gr4vy instance ID, the path to your private key, your Stripe secret key and the `cpmt_...` ID.
3. Run `npm install`.

## Run

| Command | What it does |
| --- | --- |
| `npm start` | Serves the sign-up page on `http://localhost:4242` and the webhook endpoint `/webhooks/stripe`. |
| `npm run poll` | Reads Stripe events from the API and handles them. Use it in local development when Stripe cannot reach your machine. |
| `npm run e2e` | Runs sign-up, renewal, soft decline, retry, card update, hard decline and refund with Stripe test clocks. |
| `npm run typecheck` | Checks the TypeScript. |

For the decline tests, set `GR4VY_PAYMENT_SERVICE_ID` to your sandbox Card Simulator connection. The simulator declines by amount: `200011` gives `insufficient_funds` and `200001` gives `canceled_payment_method`.

## Files

| File | Purpose |
| --- | --- |
| `src/signup.ts` | Sign-up, first payment and linking the stored card to Stripe |
| `src/renewals.ts` | Handler for `invoice.payment_attempt_required` |
| `src/charge.ts` | Merchant-initiated charge with an idempotency key for each attempt |
| `src/report.ts` | Reports each outcome to one Stripe payment record for each invoice |
| `src/declines.ts` | Hard and soft decline classes |
| `src/card-update.ts` | Pays an open invoice with a new card |
| `src/refunds.ts` | Refund in Gr4vy, then report the refund and a credit note to Stripe |
| `public/index.html` | Sign-up page with Secure Fields |
