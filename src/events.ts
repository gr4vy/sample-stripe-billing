import type Stripe from "stripe";
import { handlePaymentAttemptRequired } from "./renewals.ts";

// One entry point for Stripe events, whether they arrive by webhook or by polling.
export async function handleStripeEvent(event: Stripe.Event): Promise<string> {
  switch (event.type) {
    case "invoice.payment_attempt_required":
      return handlePaymentAttemptRequired((event.data.object as Stripe.Invoice).id!, event.id);
    case "invoice.payment_failed":
    case "invoice.paid":
    case "invoice.marked_uncollectible":
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const object = event.data.object as { id: string; status?: string };
      return `${event.type} ${object.id} ${object.status ?? ""}`.trim();
    }
    default:
      return `ignored ${event.type}`;
  }
}

export const HANDLED_EVENTS = [
  "invoice.payment_attempt_required",
  "invoice.payment_failed",
  "invoice.paid",
  "invoice.marked_uncollectible",
  "customer.subscription.updated",
  "customer.subscription.deleted",
] as const;
