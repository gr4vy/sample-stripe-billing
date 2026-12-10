import { randomUUID } from "node:crypto";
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
    // One key per checkout session, so a double-clicked submit charges once.
    `${invoice.id}-card-update-${args.paymentMethod && "id" in args.paymentMethod ? args.paymentMethod.id : randomUUID()}`,
  );
  transaction = await waitForFinalStatus(transaction);

  let stripePaymentMethodId = (subscription.default_payment_method as string | null) ?? undefined;
  if (outcomeOf(transaction) === "succeeded" && transaction.paymentMethod?.id) {
    const paymentMethod = await linkStoredCard({
      customerId,
      subscriptionId: subscription.id,
      gr4vyPaymentMethodId: transaction.paymentMethod.id,
    });
    stripePaymentMethodId = paymentMethod.id;
  }
  if (!stripePaymentMethodId) throw new Error("No Stripe payment method to report against");
  await reportOutcome({ invoice, transaction, stripePaymentMethodId, customerPresence: "on_session" });
  return { transaction, invoice: await stripe.invoices.retrieve(invoice.id!) };
}
