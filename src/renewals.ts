import type Stripe from "stripe";
import { stripe } from "./clients.ts";
import { chargeStoredCard } from "./charge.ts";
import { classifyDecline } from "./declines.ts";
import { reportOutcome } from "./report.ts";

// Handle `invoice.payment_attempt_required`: Stripe asks for a charge now, on a renewal or a retry.
export async function handlePaymentAttemptRequired(invoiceId: string, eventId: string): Promise<string> {
  const invoice = await stripe.invoices.retrieve(invoiceId);
  if (invoice.status !== "open") return `skip ${invoiceId}: status ${invoice.status}`;
  if (invoice.billing_reason === "subscription_create") return `skip ${invoiceId}: first invoice is paid by the sign-up flow`;

  const subscriptionId = invoice.parent?.subscription_details?.subscription;
  if (!subscriptionId) return `skip ${invoiceId}: not a subscription invoice`;
  const subscription = await stripe.subscriptions.retrieve(
    typeof subscriptionId === "string" ? subscriptionId : subscriptionId.id,
    { expand: ["default_payment_method"] },
  );
  const paymentMethod = subscription.default_payment_method as Stripe.PaymentMethod | null;
  const gr4vyPaymentMethodId = paymentMethod?.metadata?.gr4vy_payment_method_id;
  if (!paymentMethod || paymentMethod.type !== "custom" || !gr4vyPaymentMethodId) {
    return `skip ${invoiceId}: default payment method is not a Gr4vy card`;
  }

  const transaction = await chargeStoredCard({
    invoiceId: invoice.id!,
    attemptKey: eventId,
    customerId: invoice.customer as string,
    gr4vyPaymentMethodId,
    amount: invoice.amount_remaining,
    currency: invoice.currency,
  });
  await reportOutcome({
    invoice,
    transaction,
    stripePaymentMethodId: paymentMethod.id,
    customerPresence: "off_session",
  });
  const detail = transaction.errorCode ? ` ${transaction.errorCode} (${classifyDecline(transaction)})` : "";
  return `${invoiceId} (${eventId}): ${transaction.status}${detail}`;
}
