import type Stripe from "stripe";
import type { Transaction } from "@gr4vy/sdk/models/components/index.js";
import { stripe } from "./clients.ts";
import { classifyDecline } from "./declines.ts";
import { outcomeOf } from "./charge.ts";

const seconds = (date: Date) => Math.floor(date.getTime() / 1000);

// Find a payment record on this invoice that a new attempt can be added to. An attempt
// carries no amount, so a record is reused only while the amount due is unchanged.
async function reusablePaymentRecord(invoice: Stripe.Invoice): Promise<Stripe.PaymentRecord | undefined> {
  const payments = await stripe.invoicePayments.list({ invoice: invoice.id!, limit: 10 });
  for (const payment of payments.data) {
    const ref = payment.payment.payment_record;
    if (!ref || payment.status === "paid") continue;
    const record = typeof ref === "string" ? await stripe.paymentRecords.retrieve(ref) : ref;
    if (record.amount_requested.value === invoice.amount_remaining) return record;
  }
  return undefined;
}

// Report one Gr4vy transaction outcome to Stripe against the invoice's single payment record.
export async function reportOutcome(args: {
  invoice: Stripe.Invoice;
  transaction: Transaction;
  stripePaymentMethodId: string;
  customerPresence: "on_session" | "off_session";
}): Promise<Stripe.PaymentRecord | null> {
  const { invoice, transaction } = args;
  // Still processing (for example capture_pending): report when the transaction webhook says it is final.
  if (outcomeOf(transaction) === "pending") return null;
  const succeeded = outcomeOf(transaction) === "succeeded";
  // Times come from the transaction, so a replayed report sends exactly the same request.
  const initiatedAt = seconds(transaction.createdAt);
  const settledAt = seconds(transaction.updatedAt);
  const outcome = succeeded
    ? ({ outcome: "guaranteed", guaranteed: { guaranteed_at: settledAt } } as const)
    : ({ outcome: "failed", failed: { failed_at: settledAt } } as const);
  const metadata = {
    gr4vy_transaction_id: transaction.id,
    gr4vy_status: transaction.status,
    ...(transaction.errorCode ? { gr4vy_error_code: transaction.errorCode } : {}),
  };

  // A redelivered event must not report the same Gr4vy transaction twice.
  const idempotent = (step: string) => ({ idempotencyKey: `${step}-${transaction.id}` });
  const existing = await reusablePaymentRecord(invoice);
  let record: Stripe.PaymentRecord;
  if (existing?.processor_details?.custom?.payment_reference === transaction.id) {
    // A replay of the report that created this record: it is already on the invoice.
    record = existing;
  } else if (existing) {
    record = await stripe.paymentRecords.reportPaymentAttempt(existing.id, {
      initiated_at: initiatedAt,
      payment_method_details: { payment_method: args.stripePaymentMethodId },
      metadata,
      ...outcome,
    }, idempotent("report-attempt"));
  } else {
    record = await stripe.paymentRecords.reportPayment({
      amount_requested: { value: invoice.amount_remaining, currency: invoice.currency },
      initiated_at: initiatedAt,
      customer_details: { customer: invoice.customer as string },
      customer_presence: args.customerPresence,
      payment_method_details: { payment_method: args.stripePaymentMethodId },
      processor_details: { type: "custom", custom: { payment_reference: transaction.id } },
      metadata,
      ...outcome,
    }, idempotent("report-payment"));
    await stripe.invoices.attachPayment(invoice.id!, { payment_record: record.id }, idempotent("attach-payment"));
  }

  if (!succeeded) {
    const declineClass = classifyDecline(transaction);
    await stripe.invoices.update(invoice.id!, {
      // A hard decline stops Stripe's retries: with auto_advance off, Stripe sends no
      // further invoice.payment_attempt_required for this invoice.
      ...(declineClass === "hard" ? { auto_advance: false } : {}),
      // Leave the reason on the invoice for support staff and customer emails.
      metadata: {
        gr4vy_error_code: transaction.errorCode ?? "",
        gr4vy_raw_response_code: transaction.rawResponseCode ?? "",
        gr4vy_decline_class: declineClass,
      },
    });
  }
  return record;
}
