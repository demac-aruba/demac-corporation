'use strict';

const { createHash } = require('node:crypto');
const { paymentInput } = require('./appointmentCharges');
const { planCommercialDocument } = require('./commercialDocuments');
const { adjustmentBalance } = require('./commercialAdjustments');
const { receivable } = require('./commercialOpeningReview');
const { billingName } = require('./commercialTerms');

const maxInvoices = 20;
function reject(code, message, status = 409) {
  throw Object.assign(new Error(message), { code, status });
}
function input(ok) {
  if (!ok) reject('invalid-argument', 'Review the customer, payment and invoice allocations.', 400);
}
function only(row, fields) {
  input(row && typeof row === 'object' && !Array.isArray(row) &&
    Object.keys(row).every(key => fields.includes(key)));
}
function id(value) {
  input(typeof value === 'string' && value && value.trim() === value && value.length <= 180 &&
    !/[/\\\x00-\x1f\x7f]/.test(value) && !/^\.{1,2}$|^__.*__$/.test(value));
  return value;
}
const hash = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');

// Page by immutable document ID. Empty pages can occur for settled invoices.
// Verify live appointment balances but leave those collections to Booking.
async function openInvoices({ db, tx, root, data, invoicePayments }) {
  only(data, ['customerId', 'cursor']);
  const { customerId, cursor } = data;
  let query = root.collection('documents').where('customerId', '==', customerId)
    .where('type', '==', 'invoice').orderBy('__name__', 'asc').limit(26);
  if (cursor != null) query = query.startAfter(id(cursor));
  const { docs } = await tx.get(query);
  const rows = await Promise.all(docs.slice(0, 25).map(async doc => {
    const sale = doc.data();
    if (sale.customerId !== customerId || !Number.isSafeInteger(sale.version) || sale.version < 1)
      reject('failed-precondition', 'Review the invoice customer and version.');
    const [row] = await receivable(db, tx, root, doc, invoicePayments);
    if (!row || row.amount <= 0) return null;
    return { invoiceId: doc.id, date: sale.date, dueDate: sale.dueDate || '', property: sale.propertyName || '',
      appointmentId: sale.sourceAppointmentId || '', version: sale.version, balanceCents: row.amount };
  }));
  return { customerId, invoices: rows.filter(Boolean), nextCursor: docs.length > 25 ? docs[24].id : null };
}

// Reuse the single-invoice payment planner, but stage the annual PAY counter in
// memory. Each child claims one number. The outer transaction and retry record
// commit exactly once and never create an extra, double-counted payment.
async function record({ db, tx, root, data, actor, at, read, key, reconcileReceipts, checkCutover, config, refAt }, customer) {
  only(data, ['customerId', 'amount', 'receivedDate', 'method', 'reference', 'allocations']);
  const { customerId, amount, receivedDate, method, reference = '', allocations } = data;
  input(Array.isArray(allocations) && allocations.length >= 2 && allocations.length <= maxInvoices &&
    typeof receivedDate === 'string' && typeof reference === 'string' && reference.length <= 180 &&
    !/[\x00-\x1f\x7f]/.test(reference));
  const payment = paymentInput({ amount, receivedDate, method, reference }, new Date(at));
  checkCutover(receivedDate, config.startDate);
  const invoices = new Set();
  let total = 0;
  for (const line of allocations) {
    only(line, ['invoiceId', 'expectedVersion', 'amount']);
    const invoiceId = id(line.invoiceId);
    input(!invoices.has(invoiceId) && Number.isSafeInteger(line.expectedVersion) && line.expectedVersion > 0);
    invoices.add(invoiceId);
    total += paymentInput({ amount: line.amount, receivedDate, method, reference }, new Date(at)).amountCents;
  }
  if (total !== payment.amountCents)
    reject('payment_total', 'Apply the entire payment exactly once across the selected invoices.');
  const counter = root.path + '/counters/PAY-' + receivedDate.slice(0, 4);
  const staged = new Map();
  const group = { id: key, customerId, customerName: billingName(customer).slice(0, 400) || customerId,
    amountCents: total, receivedDate, method, reference: payment.reference, allocations: [] };
  for (const line of allocations) {
    const documentPath = root.path + '/documents/' + line.invoiceId;
    const original = await read(documentPath);
    if (!original || original.id !== line.invoiceId || original.customerId !== customerId)
      reject('payment_customer', 'Every invoice must belong to the selected customer.');
    if (original.sourceAppointmentId)
      reject('use_appointment_receipts', 'Record appointment payments from the appointment.');
    if (original.type !== 'invoice' || original.status !== 'issued' || original.currency !== 'AWG' ||
        original.number !== line.invoiceId || !Number.isSafeInteger(original.version + 1) ||
        typeof original.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(original.date) || original.date > receivedDate)
      reject('payment_invoice', 'Select issued invoices dated on or before this payment.');
    adjustmentBalance(original);
    const plan = await planCommercialDocument({
      action: 'record_invoice_payment', actorId: actor.uid, now: at,
      data: { ...line, method, receivedDate, reference, requestId: hash(['customer-payment', key, line.invoiceId]) },
      read: path => path === documentPath ? original : staged.has(path) ? staged.get(path) : read(path),
    });
    const { receipt, document } = plan.result;
    const index = group.allocations.length;
    // The customer, method and reference are identical for all allocations.
    // Revalidate on the first receipt of every transaction attempt.
    await reconcileReceipts(db, tx, original, receipt, undefined, index > 0);
    group.allocations.push({ invoiceId: original.id, receiptId: receipt.id, number: receipt.number,
      amountCents: receipt.amountCents, balanceCents: document.balanceCents, version: document.version });
    for (const item of plan.writes) {
      const isReceipt = item.path === 'payments/' + receipt.id;
      if ((!isReceipt && ![counter, documentPath, root.path + '/paymentNumbers/' + receipt.number].includes(item.path))
          || (item.path !== counter && staged.has(item.path))) throw Error('Invalid customer payment plan.');
      staged.set(item.path, isReceipt ? { ...item.value, paymentGroupId: key, groupTotalCents: total,
        groupSize: allocations.length, groupIndex: index }
        : item.value);
    }
  }
  for (const [path, value] of staged) tx.set(refAt(db, path), value);
  return { paymentGroup: group };
}

// The immutable command result is the allocation manifest. It is not another
// cash movement. A correction must void all original applications in one commit.
function verify(ok) {
  if (!ok) reject('failed-precondition', 'Reconcile this customer payment and all of its receipts before continuing.');
}
async function reviewGroup(context) {
  const { action, data, read } = context;
  const voiding = action === 'void_customer_payment';
  only(data, voiding ? ['groupId', 'versions', 'reason'] : ['groupId']);
  input(typeof data.groupId === 'string' && /^[a-f0-9]{64}$/.test(data.groupId));
  const command = await read(context.root.path + '/commands/' + data.groupId);
  const group = command?.result?.paymentGroup;
  verify(command?.action === 'record_customer_payment' && group?.id === data.groupId &&
    Number.isSafeInteger(group.amountCents) && group.amountCents > 0 && Array.isArray(group.allocations) &&
    group.allocations.length >= 2 && group.allocations.length <= maxInvoices &&
    new Set(group.allocations.map(a => a.invoiceId)).size === group.allocations.length &&
    group.allocations.reduce((sum, a) => sum + a.amountCents, 0) === group.amountCents);
  const allocations = await Promise.all(group.allocations.map(async (allocation, index) => {
    const [invoice, receipt, claim] = await Promise.all([
      read(context.root.path + '/documents/' + id(allocation.invoiceId)),
      read('payments/' + id(allocation.receiptId)),
      read(context.root.path + '/paymentNumbers/' + id(allocation.number)),
    ]);
    verify(invoice?.id === allocation.invoiceId && invoice.type === 'invoice' && invoice.status === 'issued' &&
      invoice.customerId === group.customerId && !invoice.sourceAppointmentId &&
      receipt?.invoiceId === invoice.id && receipt.id === allocation.receiptId && receipt.status === 'recorded' &&
      receipt.customerId === group.customerId && receipt.number === allocation.number && receipt.createdBy === command.actorId &&
      receipt.reference === group.reference && receipt.method === group.method && receipt.receivedDate === group.receivedDate &&
      receipt.amountCents === allocation.amountCents && receipt.paymentGroupId === group.id &&
      receipt.groupTotalCents === group.amountCents && receipt.groupIndex === index &&
      receipt.groupSize === group.allocations.length && claim?.receiptId === receipt.id);
    adjustmentBalance(invoice);
    if (invoice.adjustments?.length) reject('failed-precondition', 'Ask Finance to reconcile this adjusted invoice before voiding the payment.');
    return { ...allocation, version: invoice.version, balanceCents: invoice.balanceCents };
  }));
  if (!voiding) return { paymentGroup: { ...group, allocations } };
  input(Array.isArray(data.versions) && data.versions.length === allocations.length &&
    typeof data.reason === 'string' && data.reason.trim().length >= 4 && data.reason.length <= 500);
  const { planCorrection } = require('./commercialPaymentReview');
  const writes = [];
  for (const [index, item] of allocations.entries()) {
    if (item.version !== data.versions[index])
      reject('version_conflict', 'An invoice changed. Review this payment again.');
    const plan = await planCorrection({ ...context, groupId: group.id, data: {
      documentId: item.invoiceId, receiptId: item.receiptId, expectedVersion: item.version,
      reason: data.reason, operation: 'void',
    } });
    writes.push(...plan.writes);
    item.balanceCents = plan.document.balanceCents;
    item.version = plan.document.version;
  }
  verify(new Set(writes.map(item => item.ref.path)).size === writes.length);
  for (const item of writes) context.tx.set(item.ref, item.value);
  return { paymentGroup: { ...group, allocations, voided: true } };
}

async function customerPayment(context) {
  const { data, read, action } = context;
  if (action === 'get_customer_payment' || action === 'void_customer_payment') return reviewGroup(context);
  const customer = await read('clients/' + id(data.customerId));
  if (!customer || customer.active === false || (customer.id !== undefined && customer.id !== data.customerId))
    reject('payment_customer', 'Select an active customer.');
  if (action === 'list_open_invoices') return openInvoices(context);
  input(action === 'record_customer_payment' && typeof context.key === 'string' && context.key.length === 64);
  return record(context, customer);
}

module.exports = { customerPayment };
