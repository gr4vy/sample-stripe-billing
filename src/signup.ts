import type Stripe from "stripe";
import type { Transaction, TransactionCreate } from "@gr4vy/sdk/models/components/index.js";
import { gr4vy, stripe } from "./clients.ts";
import { config } from "./config.ts";
import { outcomeOf, waitForFinalStatus } from "./charge.ts";
import { reportOutcome } from "./report.ts";

// Find the Gr4vy buyer for a Stripe customer, or create it.
export async function ensureBuyer(customer: Stripe.Customer): Promise<string> {
  const page = await gr4vy.buyers.list({ externalIdentifier: customer.id, limit: 1 });
  const existing = page.result.items[0];
  if (existing) return existing.id!;
  const buyer = await gr4vy.buyers.create({
    externalIdentifier: customer.id,
    displayName: customer.name ?? customer.email ?? customer.id,
  });
  return buyer.id!;
}

// Step 1: create the Stripe customer and an incomplete subscription, then a Gr4vy
// checkout session for the front end to collect the card into.
export async function startSignup(args: { email: string; priceId: string; testClock?: string }) {
  const customer = await stripe.customers.create({ email: args.email, test_clock: args.testClock });
  await ensureBuyer(customer);
  const subscription = await stripe.subscriptions.create({
    customer: customer.id,
    items: [{ price: args.priceId }],
    payment_behavior: "default_incomplete",
    expand: ["latest_invoice"],
  });
  const invoice = subscription.latest_invoice as Stripe.Invoice;
  const checkoutSession = await gr4vy.checkoutSessions.create({});
  return {
    customerId: customer.id,
    subscriptionId: subscription.id,
    invoiceId: invoice.id!,
    amount: invoice.amount_remaining,
    currency: invoice.currency,
    checkoutSessionId: checkoutSession.id,
  };
}

// Make the Gr4vy stored card the subscription's default payment method in Stripe.
export async function linkStoredCard(args: {
  customerId: string;
  subscriptionId: string;
  gr4vyPaymentMethodId: string;
}): Promise<Stripe.PaymentMethod> {
  const paymentMethod = await stripe.paymentMethods.create({
    type: "custom",
    custom: { type: config.stripe.customPaymentMethodType },
    metadata: { gr4vy_payment_method_id: args.gr4vyPaymentMethodId },
  });
  await stripe.paymentMethods.attach(paymentMethod.id, { customer: args.customerId });
  await stripe.subscriptions.update(args.subscriptionId, { default_payment_method: paymentMethod.id });
  return paymentMethod;
}

type FirstPaymentMethod = TransactionCreate["paymentMethod"];

// Step 2: charge the first invoice with the card the customer entered, store the card,
// and report the payment to Stripe so the subscription turns active.
export async function completeSignup(args: {
  subscriptionId: string;
  paymentMethod: FirstPaymentMethod; // a checkout session in the browser flow
  // One ID for each card the customer submits. A repeated request with the same ID
  // charges once, and a new card after a decline gets a new ID and a new charge.
  attemptId: string;
}): Promise<{ transaction: Transaction; status: string; approvalUrl?: string }> {
  const subscription = await stripe.subscriptions.retrieve(args.subscriptionId, { expand: ["latest_invoice"] });
  const invoice = subscription.latest_invoice as Stripe.Invoice;
  if (invoice.status === "paid") {
    // A repeated request after the first one paid the invoice: return that payment.
    const page = await gr4vy.transactions.list({ externalIdentifier: invoice.id!, status: ["capture_succeeded"], limit: 1 });
    const paid = page.result.items[0];
    if (paid) return { transaction: await gr4vy.transactions.get(paid.id), status: subscription.status };
  }
  if (subscription.status !== "incomplete" || invoice.status !== "open") {
    throw new Error(`Subscription ${subscription.id} is ${subscription.status}, nothing to pay`);
  }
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
      metadata: { stripe_invoice_id: invoice.id!, stripe_subscription_id: subscription.id },
    },
    undefined,
    `${invoice.id}-${args.attemptId}`,
  );
  transaction = await waitForFinalStatus(transaction);

  const outcome = outcomeOf(transaction);
  if (outcome === "buyer_approval_pending") {
    return { transaction, status: "buyer_approval_pending", approvalUrl: transaction.paymentMethod?.approvalUrl ?? undefined };
  }
  if (outcome === "pending") {
    // Still processing: report it when the transaction is final, and don't ask for another card.
    return { transaction, status: "pending" };
  }
  if (outcome !== "succeeded") {
    // Nothing is reported: the customer retries with another card on the same invoice.
    return { transaction, status: "declined" };
  }

  const gr4vyPaymentMethodId = transaction.paymentMethod?.id;
  if (!gr4vyPaymentMethodId) throw new Error(`Transaction ${transaction.id} succeeded but stored no payment method`);
  const paymentMethod = await linkStoredCard({ customerId, subscriptionId: subscription.id, gr4vyPaymentMethodId });
  await reportOutcome({
    invoice,
    transaction,
    stripePaymentMethodId: paymentMethod.id,
    customerPresence: "on_session",
  });
  const updated = await stripe.subscriptions.retrieve(subscription.id);
  return { transaction, status: updated.status };
}
