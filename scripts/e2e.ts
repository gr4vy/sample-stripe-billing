// End-to-end run against the Gr4vy sandbox (Card Simulator) and Stripe test mode, using
// a Stripe test clock to move subscriptions through renewals and retries.
// Card Simulator amounts: 200011 = insufficient_funds (soft), 200001 = canceled_payment_method (hard).
import { randomUUID } from "node:crypto";
import type Stripe from "stripe";
import { gr4vy, stripe } from "../src/clients.ts";
import { ensurePrice } from "../src/prices.ts";
import { startSignup, completeSignup } from "../src/signup.ts";
import { handleStripeEvent } from "../src/events.ts";
import { updateCardAndPay } from "../src/card-update.ts";
import { refundInvoice } from "../src/refunds.ts";

// Raw card numbers work only in a sandbox. The sign-up page uses a checkout session and Secure Fields instead.
const card = (number = "4111111111111111") =>
  ({ method: "card", number, expirationDate: "12/30", securityCode: "123" }) as const;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...args);
const checks: Array<[string, boolean, string]> = [];
const check = (name: string, ok: boolean, detail = "") => {
  checks.push([name, ok, detail]);
  log(ok ? "PASS" : "FAIL", name, detail);
};

async function advance(clock: Stripe.TestHelpers.TestClock, to: number) {
  log(`advance clock to ${new Date(to * 1000).toISOString()}`);
  // Stripe can hold back the event for a time the clock jumped past; a second small step releases it.
  for (const target of [to, to + 60]) {
    await stripe.testHelpers.testClocks.advance(clock.id, { frozen_time: target });
    for (;;) {
      const current = await stripe.testHelpers.testClocks.retrieve(clock.id);
      if (current.status === "ready") break;
      if (current.status === "internal_failure") throw new Error("test clock failed");
      await sleep(2_000);
    }
  }
}

// Stripe updates invoices and subscriptions a few seconds after a report: wait for the state.
async function waitFor<T>(read: () => Promise<T>, ok: (value: T) => boolean, timeoutMs = 45_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!ok(value) && Date.now() < deadline) {
    await sleep(2_000);
    value = await read();
  }
  return value;
}

const handled = new Set<string>();
const lastEvent = new Map<string, string>();
// Process payment_attempt_required events for one customer, like the poller does.
async function processAttempts(customerId: string, expected: number, since: number): Promise<string[]> {
  const results: string[] = [];
  const deadline = Date.now() + 90_000;
  while (results.length < expected && Date.now() < deadline) {
    const events = await stripe.events.list({ type: "invoice.payment_attempt_required", created: { gte: since }, limit: 100 });
    for (const event of events.data.reverse()) {
      const invoice = event.data.object as Stripe.Invoice;
      if (invoice.customer !== customerId || handled.has(event.id)) continue;
      handled.add(event.id);
      log("event", event.id, "invoice", invoice.id, "attempt_count", invoice.attempt_count, "billing_reason", invoice.billing_reason);
      const result = await handleStripeEvent(event);
      lastEvent.set(customerId, event.id);
      log("  ->", result);
      if (!result.startsWith("skip")) results.push(result);
    }
    if (results.length < expected) await sleep(3_000);
  }
  return results;
}

async function signUp(clock: Stripe.TestHelpers.TestClock, email: string, priceId: string) {
  const started = await startSignup({ email, priceId, testClock: clock.id });
  const done = await completeSignup({ subscriptionId: started.subscriptionId, paymentMethod: card(), attemptId: randomUUID() });
  log("signup", started.subscriptionId, "->", done.status, done.transaction.id, done.transaction.status);
  return { ...started, ...done };
}

const periodEnd = async (subscriptionId: string) =>
  (await stripe.subscriptions.retrieve(subscriptionId)).items.data[0].current_period_end;

async function setPrice(subscriptionId: string, priceId: string) {
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  await stripe.subscriptions.update(subscriptionId, {
    items: [{ id: subscription.items.data[0].id, price: priceId }],
    proration_behavior: "none",
  });
}

async function scenario(name: string, run: () => Promise<void>) {
  try {
    await run();
  } catch (error) {
    check(`${name} finished without an error`, false, (error as Error).message);
  }
}

const regular = await ensurePrice(1999);
const soft = await ensurePrice(200011);
const hard = await ensurePrice(200001);
const runStart = Math.floor(Date.now() / 1000);

// A. Sign-up, renewal, duplicate delivery, refund
await scenario("A", async () => {
  const clock = await stripe.testHelpers.testClocks.create({ frozen_time: runStart, name: "gr4vy-example A" });
  const a = await signUp(clock, "a@example.com", regular);
  check("A sign-up turns the subscription active", a.status === "active", a.status);
  const firstInvoice = await stripe.invoices.retrieve(a.invoiceId);
  check("A first invoice is paid", firstInvoice.status === "paid", firstInvoice.status ?? "");

  const since = Math.floor(Date.now() / 1000) - 5;
  await advance(clock, (await periodEnd(a.subscriptionId)) + 2 * 3600);
  const results = await processAttempts(a.customerId, 1, since);
  const renewalId = (await stripe.invoices.list({ subscription: a.subscriptionId, limit: 1 })).data[0].id!;
  const renewal = await waitFor(() => stripe.invoices.retrieve(renewalId), (i) => i.status === "paid");
  check("A renewal invoice is paid", renewal.status === "paid", `${renewal.id} ${renewal.status} ${results.join(" | ")}`);

  // Replay the same event: the idempotency key (the event ID) must stop a second charge.
  const before = (await gr4vy.transactions.list({ externalIdentifier: renewal.id, limit: 10 })).result.items.length;
  const { chargeStoredCard } = await import("../src/charge.ts");
  const pm = (await stripe.subscriptions.retrieve(a.subscriptionId, { expand: ["default_payment_method"] }))
    .default_payment_method as Stripe.PaymentMethod;
  const replay = await chargeStoredCard({
    invoiceId: renewal.id!, attemptKey: lastEvent.get(a.customerId)!, customerId: a.customerId,
    gr4vyPaymentMethodId: pm.metadata!.gr4vy_payment_method_id, amount: renewal.amount_paid, currency: renewal.currency,
  }).catch((error) => ({ id: "error", status: (error as Error).message }));
  const after = (await gr4vy.transactions.list({ externalIdentifier: renewal.id, limit: 10 })).result.items.length;
  check("A duplicate delivery creates no second transaction", before === after, `before ${before} after ${after}, replay ${replay.status}`);

  const refund = await refundInvoice(renewal.id!, randomUUID(), 500);
  const record = await stripe.paymentRecords.retrieve(refund.paymentRecordId);
  check("A partial refund reaches Stripe", record.amount_refunded.value === 500, JSON.stringify(refund));
});

// B. Soft decline, Stripe retry, then a new card pays the open invoice
await scenario("B", async () => {
  const clock = await stripe.testHelpers.testClocks.create({ frozen_time: runStart, name: "gr4vy-example B" });
  const b = await signUp(clock, "b@example.com", regular);
  await setPrice(b.subscriptionId, soft);
  let since = Math.floor(Date.now() / 1000) - 5;
  await advance(clock, (await periodEnd(b.subscriptionId)) + 2 * 3600);
  await processAttempts(b.customerId, 1, since);
  const invoiceId = (await stripe.invoices.list({ subscription: b.subscriptionId, limit: 1 })).data[0].id!;
  let invoice = await waitFor(() => stripe.invoices.retrieve(invoiceId), (i) => !!i.next_payment_attempt);
  let subscription = await waitFor(() => stripe.subscriptions.retrieve(b.subscriptionId), (s) => s.status === "past_due");
  check("B soft decline leaves the invoice open", invoice.status === "open", `${invoice.id} ${invoice.status}`);
  check("B subscription is past_due", subscription.status === "past_due", subscription.status);
  check("B decline class stamped soft", invoice.metadata?.gr4vy_decline_class === "soft", JSON.stringify(invoice.metadata));
  check("B Stripe schedules a retry", !!invoice.next_payment_attempt, String(invoice.next_payment_attempt));
  // Deliver the decline event a second time: the record that report created isn't given a second attempt.
  await handleStripeEvent(await stripe.events.retrieve(lastEvent.get(b.customerId)!));
  const declineRecord = (await stripe.invoicePayments.list({ invoice: invoice.id!, limit: 10 })).data
    .find((p) => p.payment.type === "payment_record")?.payment.payment_record as string;
  const declineAttempts = await stripe.paymentAttemptRecords.list({ payment_record: declineRecord });
  check("B a redelivered decline is reported once", declineAttempts.data.length === 1, `${declineAttempts.data.length} attempt(s) on the record`);

  if (invoice.next_payment_attempt) {
    since = Math.floor(Date.now() / 1000) - 5;
    await advance(clock, invoice.next_payment_attempt + 60);
    const retry = await processAttempts(b.customerId, 1, since);
    // Deliver the retry event a second time: no new charge and no second report.
    const retryEvent = await stripe.events.retrieve(lastEvent.get(b.customerId)!);
    await handleStripeEvent(retryEvent);
    check("B Stripe sends a new event for the retry", retry.length === 1, retry.join(" | "));
    const transactions = (await gr4vy.transactions.list({ externalIdentifier: invoice.id!, limit: 10 })).result.items;
    check("B the retry creates a second transaction", transactions.length === 2, `${transactions.length} transaction(s)`);
    const payments = await stripe.invoicePayments.list({ invoice: invoice.id!, limit: 10 });
    const records = payments.data.filter((p) => p.payment.type === "payment_record");
    check("B the retry is an attempt on the same payment record", records.length === 1, `${records.length} payment record(s)`);
    const recordId = records[0]?.payment.payment_record as string;
    const attempts = await stripe.paymentAttemptRecords.list({ payment_record: recordId });
    check("B a redelivered retry is reported once", attempts.data.length === 2, `${attempts.data.length} attempt(s) on the record`);
    invoice = await stripe.invoices.retrieve(invoice.id!);
    log("after retry: attempt_count", invoice.attempt_count, "next_payment_attempt", invoice.next_payment_attempt);
  }

  // Bring the amount back to one the simulator approves, then pay with a new card.
  invoice = await stripe.invoices.retrieve(invoice.id!);
  await stripe.creditNotes.create({ invoice: invoice.id!, amount: invoice.amount_remaining - 1999, reason: "order_change" });
  const update = await updateCardAndPay({ subscriptionId: b.subscriptionId, paymentMethod: card("5555555555554444"), attemptId: randomUUID() });
  const paid = await waitFor(() => stripe.invoices.retrieve(invoice.id!), (i) => i.status === "paid");
  subscription = await waitFor(() => stripe.subscriptions.retrieve(b.subscriptionId), (s) => s.status === "active");
  check("B new card pays the open invoice", paid.status === "paid", `${update.transaction.status} ${paid.status} amount_paid ${paid.amount_paid}`);
  check("B subscription is active again", subscription.status === "active", subscription.status);
});

// C. Hard decline
await scenario("C", async () => {
  const clock = await stripe.testHelpers.testClocks.create({ frozen_time: runStart, name: "gr4vy-example C" });
  const c = await signUp(clock, "c@example.com", regular);
  await setPrice(c.subscriptionId, hard);
  const since = Math.floor(Date.now() / 1000) - 5;
  await advance(clock, (await periodEnd(c.subscriptionId)) + 2 * 3600);
  await processAttempts(c.customerId, 1, since);
  const cInvoiceId = (await stripe.invoices.list({ subscription: c.subscriptionId, limit: 1 })).data[0].id!;
  const invoice = await waitFor(() => stripe.invoices.retrieve(cInvoiceId), (i) => !!i.metadata?.gr4vy_decline_class);
  check("C decline class stamped hard", invoice.metadata?.gr4vy_decline_class === "hard", JSON.stringify(invoice.metadata));
  check("C a hard decline stops retries", invoice.auto_advance === false && invoice.next_payment_attempt === null, `auto_advance ${invoice.auto_advance} next ${invoice.next_payment_attempt}`);
});

console.log("\nSummary");
for (const [name, ok, detail] of checks) console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? ` (${detail})` : ""}`);
console.log(`\n${checks.filter(([, ok]) => ok).length} of ${checks.length} checks passed`);
process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
