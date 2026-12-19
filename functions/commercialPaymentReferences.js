'use strict';

const normalize = reference => String(reference ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

// Older receipts have no normalized key. Query only the customer's active
// payments with this method, paginate by stable ID and project just the three
// fields needed for the check. A split payment shares one transaction snapshot
// across all allocations. Never cache results across transaction retries.
async function assertUniquePaymentReference(db, tx, customerId, payment, replacingId) {
  const reference = normalize(payment?.reference);
  if (!reference) return;
  let query = db.collection('payments').where('customerId', '==', customerId)
    .where('method', '==', payment.method).where('status', '==', 'recorded')
    .orderBy('__name__', 'asc').limit(250);
  // The in-memory practice store returns complete records for the same query.
  if (typeof query.select === 'function') query = query.select('reference', 'source', 'kind');
  let cursor = null;
  for (;;) {
    const { docs } = await tx.get(cursor ? query.startAfter(cursor) : query);
    for (const doc of docs) {
      if (doc.id === replacingId) continue;
      const row = doc.data();
      if (row.kind !== 'deposit_refund' && ['demac-commercial','appointment-operational'].includes(row.source) &&
          normalize(row.reference) === reference) {
        throw Object.assign(Error('This customer already has a payment with that method and reference. Check the receipts.'),
          { code:'payment_duplicate', status:409 });
      }
    }
    if (docs.length < 250) break;
    if (cursor === docs.at(-1).id) throw Error('The customer payment reference check could not finish.');
    cursor = docs.at(-1).id;
  }
}
// A receipt already used by another ledger or bank reconciliation cannot be
// edited in place. Its native invoice ID is expected only for a direct payment.
async function assertUnreconciled(db, tx, receipt, nativeInvoiceId) {
  const external = ['qboInvoiceId','qboPaymentId','externalId','externalAccountingId','bankTransactionId',
    'reconciledAt','reconciliationId','allocationId'].some(field => Boolean(receipt[field]));
  const linked = ['invoiceIds','allocationIds'].some(field => receipt[field] != null && receipt[field] !== '' &&
    (!Array.isArray(receipt[field]) || receipt[field].length > 0));
  if (external || linked || (receipt.invoiceId && receipt.invoiceId !== nativeInvoiceId) ||
      !(await tx.get(db.collection('payment_allocations').where('paymentId','==',receipt.id).limit(1))).empty)
    throw Object.assign(Error('This receipt is already linked. Reconcile it with Finance before changing it.'),
      {code:'payment_reconciled',status:409});
}
module.exports = { assertUniquePaymentReference, assertUnreconciled };
