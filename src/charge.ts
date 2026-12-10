import type { Transaction } from "@gr4vy/sdk/models/components/index.js";
import { config } from "./config.ts";
import { gr4vy } from "./clients.ts";

const SUCCEEDED = new Set(["capture_succeeded", "authorization_succeeded"]);
const PENDING = new Set(["processing", "capture_pending"]);

export type Outcome = "succeeded" | "failed" | "buyer_approval_pending";

export function outcomeOf(transaction: Transaction): Outcome | "pending" {
  if (SUCCEEDED.has(transaction.status)) return "succeeded";
  if (PENDING.has(transaction.status)) return "pending";
  if (transaction.status === "buyer_approval_pending") return "buyer_approval_pending";
  return "failed";
}

// A production service waits for the Gr4vy transaction webhook instead of polling.
export async function waitForFinalStatus(transaction: Transaction, timeoutMs = 60_000): Promise<Transaction> {
  const deadline = Date.now() + timeoutMs;
  let current = transaction;
  while (outcomeOf(current) === "pending" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    current = await gr4vy.transactions.get(current.id);
  }
  return current;
}

// Charge a stored Gr4vy payment method as a merchant-initiated recurring payment.
export async function chargeStoredCard(args: {
  invoiceId: string;
  // The ID of the invoice.payment_attempt_required event. Stripe keeps attempt_count at 0
  // for custom payment methods, so the event ID is what tells one retry from the next.
  attemptKey: string;
  customerId: string;
  gr4vyPaymentMethodId: string;
  amount: number;
  currency: string;
}): Promise<Transaction> {
  const transaction = await gr4vy.transactions.create(
    {
      amount: args.amount,
      currency: args.currency.toUpperCase(),
      intent: "capture",
      paymentServiceId: config.gr4vy.paymentServiceId,
      buyerExternalIdentifier: args.customerId,
      paymentMethod: { method: "id", id: args.gr4vyPaymentMethodId },
      paymentSource: "recurring",
      merchantInitiated: true,
      isSubsequentPayment: true,
      externalIdentifier: args.invoiceId,
      metadata: { stripe_invoice_id: args.invoiceId, stripe_event_id: args.attemptKey },
    },
    undefined,
    // A redelivered webhook reuses the key and gets the first transaction back for 24 hours.
    // A new retry gets a new key.
    args.attemptKey,
  );
  return waitForFinalStatus(transaction);
}
