import type { Transaction } from "@gr4vy/sdk/models/components/index.js";

// Hard declines do not succeed on a retry with the same card: stop retries and ask the
// customer for a new card. Everything else is soft and follows Stripe's retry schedule.
// Agree this list with your payments team.
const HARD_ERROR_CODES = new Set([
  "canceled_payment_method",
  "expired_payment_method",
  "invalid_payment_method",
  "unknown_payment_method",
  "unsupported_payment_method",
  "suspected_fraud",
  "refused_transaction",
]);
// The card holder asked their bank to stop payments to you (Visa R0, R1, R3; Mastercard
// merchant advice code 21). Card schemes charge for, or forbid, retries after these.
const STOP_ISO_CODES = new Set(["R0", "R1", "R3"]);
const STOP_ADVICE_CODES = new Set(["21"]);

export type DeclineClass = "hard" | "soft";

export function classifyDecline(transaction: Transaction): DeclineClass {
  if (transaction.errorCode && HARD_ERROR_CODES.has(transaction.errorCode)) return "hard";
  if (transaction.isoResponseCode && STOP_ISO_CODES.has(transaction.isoResponseCode)) return "hard";
  if (transaction.merchantAdviceCode && STOP_ADVICE_CODES.has(transaction.merchantAdviceCode)) return "hard";
  return "soft";
}
