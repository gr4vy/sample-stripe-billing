import type Stripe from "stripe";
import { gr4vy, stripe } from "./clients.ts";

async function paidTransactionFor(invoiceId: string) {
  const page = await gr4vy.transactions.list({ externalIdentifier: invoiceId, status: ["capture_succeeded"], limit: 1 });
  const transaction = page.result.items[0];
  if (!transaction) throw new Error(`No captured Gr4vy transaction for ${invoiceId}`);
  return transaction;
}

async function paymentRecordFor(invoiceId: string): Promise<string> {
  const payments = await stripe.invoicePayments.list({ invoice: invoiceId, status: "paid", limit: 1 });
  const record = payments.data[0]?.payment.payment_record;
  if (!record) throw new Error(`No paid payment record on ${invoiceId}`);
  return typeof record === "string" ? record : record.id;
}

// Refund in Gr4vy first, then mirror the refund to Stripe and issue a credit note.
// The caller sends one ID for each refund it asks for, so a repeated request refunds once
// and a second refund of the same amount is a new refund.
export async function refundInvoice(invoiceId: string, refundId: string, amount?: number) {
  const invoice = await stripe.invoices.retrieve(invoiceId);
  const transaction = await paidTransactionFor(invoiceId);
  const value = amount ?? transaction.capturedAmount - transaction.refundedAmount;

  let refund = await gr4vy.transactions.refunds.create({ amount: value }, transaction.id, undefined, `${invoiceId}-refund-${refundId}`);
  for (let i = 0; refund.status === "processing" && i < 30; i++) {
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    refund = await gr4vy.refunds.get(refund.id);
  }
  if (refund.status !== "succeeded") throw new Error(`Gr4vy refund ${refund.id} ended ${refund.status}`);

  const recordId = await paymentRecordFor(invoiceId);
  // Keyed on the Gr4vy refund, so a retried call does not refund twice in Stripe.
  await stripe.paymentRecords.reportRefund(recordId, {
    outcome: "refunded",
    amount: { value, currency: invoice.currency },
    processor_details: { type: "custom", custom: { refund_reference: refund.id } },
    refunded: { refunded_at: Math.floor(refund.updatedAt.getTime() / 1000) },
  }, { idempotencyKey: `report-refund-${refund.id}` });
  const creditNote: Stripe.CreditNote = await stripe.creditNotes.create({
    invoice: invoiceId,
    amount: value,
    refunds: [{ type: "payment_record_refund", payment_record_refund: { payment_record: recordId, refund_group: refund.id } }],
  }, { idempotencyKey: `credit-note-${refund.id}` });
  return { gr4vyRefundId: refund.id, paymentRecordId: recordId, creditNoteId: creditNote.id };
}
