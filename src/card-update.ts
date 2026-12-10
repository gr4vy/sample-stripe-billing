import type Stripe from "stripe";
import type { TransactionCreate } from "@gr4vy/sdk/models/components/index.js";
import { config } from "./config.ts";
import { gr4vy, stripe } from "./clients.ts";
import { outcomeOf, waitForFinalStatus } from "./charge.ts";
import { linkStoredCard } from "./signup.ts";
import { reportOutcome } from "./report.ts";

// The customer enters a new card while an invoice is open (dunning). Charge the open
// invoice with it now, store it, and make it the subscription's default for renewals.
export async function updateCardAndPay(args: {
  subscriptionId: string;
  paymentMethod: TransactionCreate["paymentMethod"]; // a checkout session in the browser flow
  attemptId: string; // one ID for each card the customer submits, as in completeSignup
}) {
  const subscription = await stripe.subscriptions.retrieve(args.subscriptionId, { expand: ["latest_invoice"] });
  const invoice = subscription.latest_invoice as Stripe.Invoice;
  if (invoice.status !== "open") throw new Error(`Latest invoice ${invoice.id} is ${invoice.status}, nothing to pay`);
  const customerId = subscription.customer as string;

  let transaction = await gr4vy.transactions.create(
    {
      amount: invoice.amount_remaining,
      currency: invoice.currency.toUpperCase(),
      intent: "capture",
      paymentServiceId: config.gr4vy.paymentServiceId,
      buyerExternalIdentifier: customerId,
      paymentMethod: args.paymentMethod,
      store: true,
      paymentSource: "recurring",
      merchantInitiated: false,
      isSubsequentPayment: false,
      externalIdentifier: invoice.id!,
      metadata: { stripe_invoice_id: invoice.id!, stripe_card_update: "true" },
    },
    undefined,
    `${invoice.id}-card-update-${args.attemptId}`,
  );
  transaction = await waitForFinalStatus(transaction);

  // As at sign-up: send the customer to approve the payment, wait for a pending one, and
  // report nothing for a decline, so Stripe keeps retrying the old card.
  const outcome = outcomeOf(transaction);
  if (outcome === "buyer_approval_pending") {
    return { transaction, invoice, status: outcome, approvalUrl: transaction.paymentMethod?.approvalUrl ?? undefined };
  }
  if (outcome === "pending") return { transaction, invoice, status: outcome };
  if (outcome !== "succeeded") return { transaction, invoice, status: "declined" };
  if (!transaction.paymentMethod?.id) throw new Error(`Transaction ${transaction.id} succeeded but stored no payment method`);
  const paymentMethod = await linkStoredCard({
    customerId,
    subscriptionId: subscription.id,
    gr4vyPaymentMethodId: transaction.paymentMethod.id,
  });
  await reportOutcome({ invoice, transaction, stripePaymentMethodId: paymentMethod.id, customerPresence: "on_session" });
  return { transaction, invoice: await stripe.invoices.retrieve(invoice.id!), status: "succeeded" };
}
