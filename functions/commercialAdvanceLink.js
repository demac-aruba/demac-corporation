'use strict';

// Receipts stay attached to the approved estimate. Conversion changes only the
// document link. Resolve both ends at the report's own Firestore read time.
function advanceResolver(reader, root) {
  const reads = new Map();
  function verify(ok) {
    if (!ok) throw Object.assign(new Error('El anticipo, la cotización y su factura requieren conciliación.'), {
      code: 'report_reconciliation', status: 409,
    });
  }
  function get(id) {
    verify(typeof id === 'string' && /^[A-Za-z0-9_-]{1,180}$/.test(id));
    if (!reads.has(id)) reads.set(id, reader.get(root.collection('documents').doc(id)));
    return reads.get(id);
  }
  return async receipt => {
    verify(receipt.source === 'demac-commercial' && !receipt.invoiceId && !receipt.appointmentId);
    const estimate = (await get(receipt.estimateId)).data();
    const matches = sale => sale && sale.currency === 'AWG' && sale.customerId === receipt.customerId &&
      (sale.propertyId || '') === (receipt.propertyId || '');
    verify(matches(estimate) && estimate.type === 'estimate' && estimate.id === receipt.estimateId &&
      Number.isSafeInteger(estimate.receivedCents) && estimate.receivedCents >= receipt.amountCents &&
      estimate.receivedCents <= estimate.totalCents && estimate.balanceCents === estimate.totalCents - estimate.receivedCents);
    if (!estimate.invoiceId) {
      verify(estimate.status === 'approved');
      return null;
    }
    verify(estimate.status === 'converted');
    const invoice = (await get(estimate.invoiceId)).data();
    verify(matches(invoice) && invoice.type === 'invoice' && invoice.status === 'issued' &&
      invoice.id === estimate.invoiceId && invoice.sourceEstimateId === estimate.id && !invoice.sourceAppointmentId &&
      invoice.totalCents === estimate.totalCents && invoice.receivedCents >= estimate.receivedCents &&
      typeof invoice.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(invoice.date));
    return invoice;
  };
}

module.exports = { advanceResolver };
