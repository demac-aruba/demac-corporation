'use strict';

const { createHash } = require('node:crypto');
const { registerSupplierBill, planInternalStockItem, planStockReplacementCost } = require('./commercialSupplierBills');
const accounting = require('./commercialAccounting');
const { adjustmentBalance, verifyPostedAdjustments } = require('./commercialAdjustments');
const { readBankReconciliation } = require('./commercialBankReconciliation');
const { readOpeningReview, readCustomerBalance } = require('./commercialOpeningReview');
const { planCommercialDocument, isServicePreset, standaloneInvoice } = require('./commercialDocuments');
const {
  readAppointmentForInvoice,
  readInvoiceStock,
  processInvoiceStock,
  receiveExpenseStock, bindExpenseStock,
} = require('./commercialOperations');
const { validateState, receiptBlocker, paymentRecords } = require('./appointmentCharges');
const { reserveInvoiceProducts, pendingStockReview } = require('./commercialInvoiceReservations');
const { bookedInvoiceAppointment } = require('./bookingInvoice');
const { readAccountantReport } = require('./commercialAccountantReport');
const { readAddonHistory } = require('./commercialAddonHistory');
const { readReplenishment, writeReplenishment } = require('./commercialReplenishment');
const { readCashDistributionReport } = require('./commercialCashReport');
const { allocationPolicyRead, planAllocationSetting } = require('./commercialAllocationSettings');

const PRIVILEGED = ['admin', 'owner', 'super_admin', 'superadmin'];
const FINANCE = [...PRIVILEGED, 'finance', 'accounting', 'accountant'];
const OFFICE = [...FINANCE, 'office', 'office_operator', 'operator', 'supervisor', 'operations'];
const READERS = [...OFFICE, 'auditor'];
const STOCK = [...PRIVILEGED, 'office', 'supervisor'];
const ACCESS = {
  list_accounts: READERS,
  list_documents: READERS,
  get_addon_history: OFFICE,
  get_document: READERS,
  get_customer_balance: READERS,
  list_open_invoices: OFFICE,
  record_customer_payment: OFFICE,
  get_customer_payment: FINANCE,
  void_customer_payment: FINANCE,
  review_payment: FINANCE,
  get_payment_history: FINANCE,
  get_appointment_source: READERS,
  quote_document: OFFICE,
  update_estimate: OFFICE,
  update_invoice: OFFICE,
  create_estimate: OFFICE,
  approve_estimate: OFFICE,
  convert_estimate: OFFICE,
  create_invoice: OFFICE,
  create_appointment_invoice: OFFICE,
  update_invoice_stock: STOCK,
  reserve_invoice_products: STOCK,
  save_account: FINANCE,
  archive_account: FINANCE,
  list_expenses: READERS,
  get_expense: READERS,
  save_expense: OFFICE,
  save_supplier_bill: ['admin'],
  void_expense: FINANCE,
  get_report: [...FINANCE, 'auditor'],
  get_bank_reconciliation: [...FINANCE, 'auditor'],
  get_opening_review: [...FINANCE, 'auditor'],
  issue_credit_note: FINANCE,
  record_invoice_refund: FINANCE,
  get_cash_distribution: [...FINANCE, 'auditor'],
  get_stock_replenishment: [...FINANCE, 'auditor'],
  save_replenishment_opening: FINANCE,
  save_replenishment_transfer: FINANCE,
  void_replenishment_transfer: FINANCE,
  get_invoice_allocation: [...FINANCE, 'auditor'],
  get_allocation_policy: [...FINANCE, 'auditor'],
  freeze_invoice_allocation: FINANCE,
  save_allocation_policy: FINANCE,
  get_item_accounts: READERS,
  save_item_account: FINANCE,
  create_internal_stock_item: FINANCE,
  list_internal_stock_items: FINANCE,
  set_initial_internal_cost: FINANCE,
  record_invoice_payment: OFFICE,
  record_estimate_payment: OFFICE,
  list_invoice_payments: READERS,
  receive_expense_stock: STOCK,
};
const READ_ONLY = new Set([
  'list_internal_stock_items',
  'list_accounts',
  'list_documents',
  'get_addon_history',
  'get_document',
  'get_customer_balance',
  'list_open_invoices',
  'get_customer_payment',
  'get_payment_history',
  'get_appointment_source',
  'quote_document',
  'list_expenses',
  'get_expense',
  'get_report',
  'get_bank_reconciliation',
  'get_opening_review',
  'get_cash_distribution',
  'get_stock_replenishment',
  'get_invoice_allocation',
  'get_allocation_policy',
  'get_item_accounts',
  'list_invoice_payments',
]);
const DOCUMENT_ACTIONS = new Set([
  'create_estimate',
  'approve_estimate',
  'convert_estimate',
  'create_invoice',
  'create_appointment_invoice',
  'quote_document',
  'record_invoice_payment',
  'record_estimate_payment',
  'issue_credit_note',
  'record_invoice_refund',
  'update_estimate',
  'update_invoice',
]);
const NUMBERED_ACTIONS = new Set([
  'create_estimate',
  'create_invoice',
  'create_appointment_invoice',
  'convert_estimate',
]);

function fail(code, message, status) {
  const error = new Error(message);
  error.code = code;
  if (status) error.status = status;
  throw error;
}
function record(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function validId(value, label = 'Identificador') {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 180 ||
    /[\/\u0000-\u001f\u007f]/.test(value) ||
    value === '.' ||
    value === '..' ||
    /^__.*__$/.test(value)
  )
    fail('invalid-argument', label + ' inválido.');
  return value;
}
function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (record(value))
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((key) => JSON.stringify(key) + ':' + stableJson(value[key]))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}
function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}
function refAt(db, path) {
  const parts = path.split('/');
  if (!parts.length || parts.length % 2 || parts.some((part) => !part))
    throw new Error('Invalid document reference.');
  let ref = db;
  for (let i = 0; i < parts.length; i += 2) ref = ref.collection(parts[i]).doc(parts[i + 1]);
  return ref;
}
function authorise(profile, uid, action, data) {
  const role =
    typeof profile?.role === 'string'
      ? profile.role
          .trim()
          .toLowerCase()
          .replace(/[\s-]+/g, '_')
      : '';
  // An amendment can move existing expenditure into another account or reporting period.
  const roles = action === 'save_expense' && data.id ? FINANCE : ACCESS[action];
  if (profile?.active !== true || !roles.includes(role))
    fail('permission-denied', 'Tu cuenta no tiene acceso a esta operación.');
  return { uid, id: uid, role, name: String(profile.name || profile.displayName || '').slice(0, 160) };
}
function chartAccounts(chart) {
  if (!chart) return accounting.defaultAccounts();
  if (!Array.isArray(chart.accounts) || !Number.isSafeInteger(chart.version) || chart.version <= 0)
    fail('failed-precondition', 'El plan de cuentas requiere revisión.');
  return chart.accounts;
}
function checkCutover(date, start) {
  if (
    typeof start !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(start) ||
    !Number.isFinite(Date.parse(start + 'T12:00:00Z')) ||
    new Date(start + 'T12:00:00Z').toISOString().slice(0, 10) !== start
  )
    fail('failed-precondition', 'Falta configurar la fecha de inicio de la numeración.');
  if (typeof date !== 'string' || date < start)
    fail('failed-precondition', 'La fecha del documento precede al inicio de la numeración DEMAC.');
}
// Only the live function supplies documentStarts. Once live, a missing or
// changed setting cannot silently start another series, even in a new year.
async function documentSeries(tx, root, config, prefix) {
  const counters = root.collection('counters');
  const current = (await tx.get(counters.doc(prefix))).data();
  const starts = config.documentStarts;
  if (starts === undefined && !current) return null;
  if (!record(starts) || starts.INV === starts.EST ||
      ![starts.INV, starts.EST].every(value => typeof value === 'string' && /^[1-6][0-9]{5}$/.test(value)))
    fail('failed-precondition', 'Configure two distinct six-digit starting numbers for Invoices and Estimates.');
  const start = Number(starts[prefix]);
  const startDate = config.startDate;
  const shortStart = prefix === 'INV' ? 2027 : start;
  if (current) {
    if (current.start !== start || current.startDate !== startDate)
      fail('failed-precondition', 'The document numbering settings differ from the active series.');
    // A live short series deliberately replaces "year" with "shortYear".
    // Older writers require "year", so a rollback cannot erase the short
    // cursor or issue another long number. Existing long IDs remain valid.
    const short = current.shortYear !== undefined || current.shortLast !== undefined;
    const year = short ? current.shortYear : current.year;
    if (typeof year !== 'string' || !/^\d{4}$/.test(year) ||
        (short && (current.year !== undefined || !Number.isSafeInteger(current.shortLast) ||
          current.shortLast < shortStart || current.shortLast >= 999999)) ||
        !Number.isSafeInteger(current.last) || current.last < 1 || current.last >= 999999)
      fail('invalid_counter', 'Review the document numbering series before issuing.', 409);
    return { start, startDate, year, last: current.last, shortStart, shortLast: current.shortLast };
  }

  // Bootstrap once, in the issuance transaction. Respect existing annual
  // counters, but do not reconstruct a lost continuous series automatically.
  const history = await tx.get(counters.limit(501));
  if (history.size > 500) fail('invalid_counter', 'Review the existing numbering history.', 409);
  let last = 0;
  for (const doc of history.docs) {
    if (!doc.id.startsWith(prefix + '-')) continue;
    const prior = doc.data();
    if (!/^(INV|EST)-\d{4}$/.test(doc.id) || prior.continuous || prior.shortLast !== undefined ||
        !Number.isSafeInteger(prior.last) || prior.last < 1 || prior.last >= 999999)
      fail('invalid_counter', 'Review the existing annual document counters.', 409);
    last = Math.max(last, prior.last);
  }
  // A remaining legacy annual counter cannot recover an erased short series.
  // Even a free first number could put estimates behind the last issued one.
  const documents = root.collection('documents');
  const untracked = last
    ? documents.where('number', '>=', prefix + '-').where('number', '<=', prefix + '-\uf8ff')
    : documents.where('type', '==', prefix === 'INV' ? 'invoice' : 'estimate');
  if (!(await tx.get(untracked.limit(1))).empty)
    fail('invalid_counter', 'Existing documents have no numbering history.', 409);
  return { start, startDate, last: last || start - 1, shortStart };
}

function listPage(input) {
  const limit = input.limit ?? 25;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50)
    fail('invalid-argument', 'El tamaño de página debe estar entre 1 y 50.');
  return { limit, cursor: input.cursor == null ? null : validId(input.cursor, 'Cursor') };
}
async function listRecords(tx, root, kind, input) {
  const { limit, cursor } = listPage(input);
  let q = root.collection(kind);
  if (kind === 'documents') {
    if (!['estimate', 'invoice'].includes(input.type))
      fail('invalid-argument', 'Selecciona el tipo de documento.');
    q = q.where('type', '==', input.type);
  }
  if (kind === 'expenses' && input.supplierBillsOnly === true) q = q.where('type', '==', 'supplier_bill');
  q = q.orderBy('__name__', 'asc').limit(limit + 1);
  if (cursor) q = q.startAfter(cursor);
  const { docs } = await tx.get(q);
  const page = docs.slice(0, limit);
  return { [kind]: page.map((d) => d.data()), nextCursor: docs.length > limit ? page.at(-1).id : null };
}
// Both queries use the existing single-field indexes. Merge by the same document
// key as Firestore so a single cursor resumes either stream without skipping a receipt.
async function commercialReceipts(db, tx, document, limit, cursor) {
  const estimate = document.type === 'estimate';
  const estimateId = estimate ? document.id : document.sourceEstimateId;
  const streams = [];
  function collect(field, id) {
    let query = db.collection('payments').where(field, '==', id).orderBy('__name__', 'asc').limit(limit + 1);
    if (cursor) query = query.startAfter(cursor);
    streams.push(tx.get(query));
  }
  if (document.sourceEstimateId) {
    const ref = db.collection('commercialWorkspaces').doc('DEMAC').collection('documents').doc(validId(estimateId));
    const origin = (await tx.get(ref)).data();
    if (estimate || origin?.type !== 'estimate' || origin.status !== 'converted' || origin.id !== estimateId ||
        origin.invoiceId !== document.id || origin.customerId !== document.customerId ||
        (origin.propertyId || '') !== (document.propertyId || '') || origin.totalCents !== document.totalCents ||
        (origin.receivedCents ?? 0) !== (document.receivedCentsAtIssue ?? 0)) {
      fail('failed-precondition', 'El vínculo entre la factura y el estimate requiere conciliación.');
    }
  }
  if (!estimate) collect('invoiceId', document.id);
  if (estimateId) collect('estimateId', estimateId);
  const payments = (await Promise.all(streams)).flatMap(page => page.docs)
    .sort((a, b) => Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));
  const docs = payments.slice(0, limit).map(snapshot => {
    const payment = snapshot.data();
    if ((payment.estimateId && payment.invoiceId) || payment.appointmentId ||
        (payment.id && payment.id !== snapshot.id)) {
      fail('failed-precondition', 'El recibo tiene una vinculación incompatible.');
    }
    return { ...payment, id: snapshot.id };
  });
  return { docs, hasMore: payments.length > limit };
}

async function invoicePayments(db, tx, invoice, input, alreadyVerified = false) {
  const estimate = invoice.type === 'estimate' && ['approved', 'converted'].includes(invoice.status);
  if (invoice.type !== 'invoice' && !estimate) fail('invalid-argument', 'Selecciona una factura o un estimate aprobado.');
  const { limit, cursor } = listPage(input);
  const linked = !!invoice.sourceAppointmentId;
  if (linked && (estimate || invoice.sourceEstimateId)) fail('failed-precondition', 'Revisa el origen del documento.');
  const source = linked ? 'appointment-operational' : 'demac-commercial';
  let docs, hasMore, receivedCents, adjusted;
  if (linked) {
    const [appt, payments] = await Promise.all([
      tx.get(db.collection('appointments').doc(invoice.sourceAppointmentId)),
      paymentRecords(db, (ref) => tx.get(ref), invoice.sourceAppointmentId),
    ]);
    const appointment = appt.data();
    if (
      !appointment?.jobCharges ||
      appointment.customerId !== invoice.customerId ||
      (appointment.propertyId || '') !== (invoice.propertyId || '')
    ) {
      fail('failed-precondition', 'La factura y el registro de la cita necesitan conciliación.');
    }
    const state = validateState(appointment.jobCharges);
    const blocker = receiptBlocker(payments, state);
    if (blocker || state.paymentCount !== payments.length || state.final?.totalCents !== invoice.totalCents)
      fail('failed-precondition', blocker || 'El cierre de la cita requiere conciliación.');
    receivedCents = state.receivedCents;
    const ordered = payments.sort((a, b) => Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));
    const remaining = cursor
      ? ordered.filter((r) => Buffer.compare(Buffer.from(r.id), Buffer.from(cursor)) > 0)
      : ordered;
    hasMore = remaining.length > limit;
    docs = remaining.slice(0, limit);
  } else {
    ({ docs, hasMore } = await commercialReceipts(db, tx, invoice, limit, cursor));
    const legacyEstimate = estimate && invoice.receivedCents === undefined && invoice.balanceCents === undefined;
    receivedCents = legacyEstimate ? 0 : invoice.receivedCents;
    if (!estimate && ['adjustments','creditedCents','refundedCents','refundDueCents'].some(key => Object.hasOwn(invoice, key))) {
      adjusted = adjustmentBalance(invoice);
      if (!cursor && !alreadyVerified)
        await verifyPostedAdjustments(invoice, async path => (await tx.get(refAt(db, path))).data());
    }
    if (!legacyEstimate && (invoice.balanceCents !== (adjusted?.balanceCents ?? invoice.totalCents - receivedCents) || invoice.balanceCents < 0))
      fail('failed-precondition', 'El saldo pendiente requiere conciliación.');
  }
  if (!Number.isSafeInteger(receivedCents) || receivedCents < 0 || !Number.isSafeInteger(invoice.totalCents))
    fail('failed-precondition', 'El total de recibos necesita conciliación.');
  const refunds = docs.filter(r => r.kind === 'deposit_refund');
  if (refunds.length) {
    const { verifyRefundSource } = require('./commercialPaymentReview');
    const id = estimate ? invoice.id : invoice.sourceEstimateId;
    if (!id || linked) fail('failed-precondition', 'Review the deposit refund.');
    const owner = estimate ? invoice : (await tx.get(db.collection('commercialWorkspaces').doc('DEMAC')
      .collection('documents').doc(validId(id)))).data();
    for (const refund of refunds) await verifyRefundSource(db,tx,refund,owner);
  }
  const receipts = docs.map((r) => {
    const timestamp = Date.parse(r.receivedAt);
    const date = Number.isFinite(timestamp) ? new Date(timestamp - 4 * 3600000).toISOString().slice(0, 10) : null;
    if (
      r.source !== source ||
      r.customerId !== invoice.customerId ||
      !['recorded', 'voided'].includes(r.status) ||
      !date ||
      (r.receivedDate && r.receivedDate !== date) ||
      !Number.isSafeInteger(r.amountCents) ||
      r.amountCents <= 0 ||
      r.currency !== 'AWG' ||
      r.amount?.currency !== 'AWG' ||
      Math.round(Number(r.amount?.amount) * 100) !== r.amountCents ||
      (r.propertyId || '') !== (invoice.propertyId || '') ||
      r.verificationStatus !== 'office_recorded'
    )
      fail('failed-precondition', 'Los recibos de esta factura necesitan conciliación.');
    return {
      id: r.id,
      ...(!linked && r.number ? { number: r.number } : {}),
      ...(!linked && r.estimateId ? { estimateId: r.estimateId } : {}),
      date,
      amountCents: r.kind === 'deposit_refund' ? -r.amountCents : r.amountCents,
      ...(r.kind === 'deposit_refund' ? { kind: 'deposit_refund', originalReceiptId: r.originalReceiptId } : {}),
      ...(r.reviewCount ? { reviewCount: r.reviewCount } : {}),
      method: r.method,
      reference: r.reference || '',
      status: r.status,
      ...(r.paymentGroupId ? { paymentGroupId:r.paymentGroupId, groupTotalCents:r.groupTotalCents, groupSize:r.groupSize } : {}),
      ...(input.includeAuditDates ? { createdAt: r.createdAt || null, updatedAt: r.updatedAt || null, voidedAt: r.voidedAt || null } : {}),
    };
  });
  if (!linked && !cursor && !hasMore &&
      receipts.reduce((sum, r) => sum + (r.status === 'recorded' ? r.amountCents : 0), 0) !== receivedCents) {
    fail('failed-precondition', 'La suma de los cobros requiere conciliación.');
  }
  return {
    receipts,
    nextCursor: hasMore ? docs.at(-1).id : null,
    paymentSummary: { receivedCents, balanceCents: invoice.totalCents - receivedCents, ...adjusted },
  };
}

// Check canonical payments, including advances and older unnumbered receipts.
// A fresh command key cannot reuse a transaction reference after conversion.
async function reconcileReceipts(db, tx, sale, payment, replacingId, groupReferenceChecked = false) {
  const { assertUniquePaymentReference } = require('./commercialPaymentReferences');
  if (!groupReferenceChecked) await assertUniquePaymentReference(db, tx, sale.customerId, payment, replacingId);
  let cursor = null;
  let total = 0;
  const reference = payment?.reference?.trim().toLowerCase();
  do {
    // The document planner matched each adjustment to its numbered copy in this transaction.
    const page = await invoicePayments(db, tx, sale, { cursor, limit: 50 }, true);
    for (const receipt of page.receipts) {
      if (receipt.status !== 'recorded') continue;
      if (receipt.id !== replacingId && reference && receipt.method === payment.method && String(receipt.reference).trim().toLowerCase() === reference)
        fail('payment_duplicate', 'Ya existe un cobro con este método y referencia. Revisa el historial.', 409);
      total += receipt.amountCents;
    }
    cursor = page.nextCursor;
  } while (cursor);
  if (total !== (sale.receivedCents ?? 0))
    fail('failed-precondition', 'Los cobros del documento requieren conciliación.');
}

async function ledgerMutation({ action, data, db, tx, root, actor, at, key }) {
  const configRef = root.collection('config').doc('chart');
  const chart = (await tx.get(configRef)).data();
  const accounts = chartAccounts(chart);
  if (action === 'save_account' || action === 'archive_account') {
    const id = validId(data.id || 'acc-' + key.slice(0, 28));
    const previous = accounts.find((a) => a.id === id);
    if (action === 'archive_account' && !previous) fail('not-found', 'No se encontró la cuenta.');
    const edit =
      action === 'archive_account'
        ? { ...previous, active: false, expectedVersion: data.expectedVersion }
        : { ...data, id };
    const next = accounting.updateAccounts(accounts, edit);
    const version = (chart?.version || 0) + 1;
    const account = next.find((a) => a.id === id);
    tx.set(configRef, { accounts: next, version, updatedBy: actor.uid, updatedAt: at });
    tx.set(configRef.collection('revisions').doc(String(version)), {
      version,
      previous: previous || null,
      account,
      at,
      actorId: actor.uid,
    });
    return { account };
  }
  const id = validId(data.id || 'exp-' + key.slice(0, 28));
  const expenseRef = root.collection('expenses').doc(id);
  const previous = (await tx.get(expenseRef)).data();
  if (data.id && !previous) fail('not-found', 'No se encontró el gasto.');
  if (action === 'save_expense' && previous?.type === 'supplier_bill') fail('failed-precondition', 'Esta factura de proveedor conserva las líneas de recepción originales.');
  const context = { id, actorId: actor.uid, at, previous: previous || null };
  const expense =
    action === 'void_expense'
      ? accounting.voidExpense(previous, data, context)
      : accounting.buildExpense(accounts, data, context);
  if (action === 'save_expense') await bindExpenseStock({ db, tx, expense, data });
  // A supplier reference can only be owned by one expense. A void keeps its reference
  // so retrying with a new request ID cannot recreate a voided supplier document.
  if (action === 'save_expense' && expense.reference) {
    const refKey = accounting.expenseReferenceKey(expense.supplier, expense.reference);
    const claim = root.collection('expenseReferences').doc(refKey);
    const owner = (await tx.get(claim)).data();
    if (owner && owner.expenseId !== id)
      fail('already-exists', 'Esta referencia ya pertenece a otro gasto del proveedor.');
    let oldClaim;
    if (previous?.reference) {
      const oldKey = accounting.expenseReferenceKey(previous.supplier, previous.reference);
      if (oldKey !== refKey) {
        oldClaim = root.collection('expenseReferences').doc(oldKey);
        if ((await tx.get(oldClaim)).data()?.expenseId !== id)
          fail('failed-precondition', 'La referencia original del gasto requiere conciliación.');
      }
    }
    if (oldClaim) tx.delete(oldClaim);
    tx.set(claim, { expenseId: id });
  }
  tx.set(expenseRef, expense);
  tx.set(expenseRef.collection('revisions').doc(String(expense.version)), expense);
  return { expense };
}
// Appointment presets have separate identities even if a catalog item has the same ID.
async function catalogMapping({ action, data, root, tx, db, uid, at }) {
  const reading = action === 'get_item_accounts';
  const preset = Object.hasOwn(data, reading ? 'presetIds' : 'presetId');
  const field = preset ? 'presetId' : 'catalogItemId';
  if (preset === Object.hasOwn(data, reading ? 'catalogItemIds' : 'catalogItemId'))
    fail('invalid-argument', 'Choose catalog items or appointment services.');
  function target(value) {
    const id = validId(value);
    if (id.trim() !== id || id.includes('\\') || (preset && !isServicePreset(id)))
      fail('invalid-argument', 'Invalid service or product.');
    return id;
  }
  const mappings = root.collection(preset ? 'presetAccounts' : 'itemAccounts');
  if (reading) {
    const ids = data[field + 's'];
    if (!Array.isArray(ids) || ids.length > 100)
      fail('invalid-argument', 'Select up to 100 items.');
    const reads = [...new Set(ids.map(target))].map(async id => {
      const mapping = (await tx.get(mappings.doc(id))).data();
      if (mapping && mapping[field] !== id) fail('failed-precondition', 'The account assignment needs review.');
      return mapping ? { [field]: id, accountId: mapping.accountId, version: mapping.version } : null;
    });
    return { items: (await Promise.all(reads)).filter(Boolean) };
  }
  const id = target(data[field]);
  const ref = mappings.doc(id);
  const [stored, catalog, chart] = await Promise.all([
    tx.get(ref),
    preset ? null : tx.get(db.collection('services').doc(id)),
    tx.get(root.collection('config').doc('chart')),
  ]);
  const previous = stored.data();
  if (!preset && (!catalog.exists || catalog.data().active === false))
    fail('failed-precondition', 'El artículo no existe o está inactivo.');
  if (previous && (previous[field] !== id || !Number.isSafeInteger(previous.version) || previous.version < 1))
    fail('failed-precondition', 'The account assignment needs review.');
  if (!Number.isSafeInteger(data.expectedVersion) || data.expectedVersion < 0 || data.expectedVersion >= Number.MAX_SAFE_INTEGER)
    fail('invalid-argument', 'Indica la versión de la clasificación.');
  if (data.expectedVersion !== (previous?.version ?? 0))
    fail('aborted', 'La clasificación cambió. Actualiza antes de guardar.');
  const account = accounting.snapshotAccount(chartAccounts(chart.data()), data.accountId, 'income');
  const item = {
    [field]: id,
    accountId: account.id,
    version: data.expectedVersion + 1,
    updatedAt: at,
    updatedBy: uid,
  };
  tx.set(ref, item);
  tx.set(ref.collection('revisions').doc(String(item.version)), { item, previous: previous ?? null, account });
  return { item };
}
function createCommercialWorkspace({ db, getConfig, clock = () => new Date() }) {
  const root = db.collection('commercialWorkspaces').doc('DEMAC');
  async function execute(uid, payload) {
    if (
      !record(payload) ||
      typeof payload.action !== 'string' ||
      !Object.hasOwn(ACCESS, payload.action) ||
      (payload.data !== undefined && !record(payload.data))
    )
      fail('invalid-argument', 'Operación comercial inválida.');
    validId(uid, 'Usuario');
    const action = payload.action,
      data = payload.data ?? {};
    if (Object.hasOwn(data, 'requestId'))
      fail('invalid-argument', 'La referencia de operación debe enviarse una sola vez.');
    const write = !READ_ONLY.has(action);
    const requestId = payload.requestId;
    if (write && (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{12,128}$/.test(requestId)))
      fail('invalid-argument', 'Falta una referencia de operación válida.');
    const key = write ? digest(stableJson([uid, requestId])) : null;
    const signature = write ? digest(stableJson([action, data])) : null;
    const at = clock().toISOString();
    const result = await db.runTransaction(async (tx) => {
      const user = (await tx.get(db.collection('users').doc(uid))).data();
      const actor = authorise(user, uid, action, data);
      const config = getConfig();
      if (config?.enabled !== true)
        fail('module-disabled', 'El módulo comercial de DEMAC aún no está habilitado.');
      // Report pages read their own fixed historical snapshot; authorisation above
      // is intentionally based on the current staff profile even for later pages.
      if (['get_report', 'get_addon_history', 'get_opening_review', 'get_bank_reconciliation', 'get_cash_distribution', 'get_stock_replenishment'].includes(action)) return null;
      const requestRef = write ? root.collection('commands').doc(key) : null;
      if (requestRef) {
        const applied = (await tx.get(requestRef)).data();
        if (applied) {
          if (applied.signature !== signature)
            fail('already-exists', 'Esta referencia ya se usó para una operación diferente.');
          return applied.result;
        }
      }
      const read = async (path) => (await tx.get(refAt(db, path))).data() || null;
      let output;
      if (action === 'get_customer_balance') {
        validId(data.customerId);
        output = await readCustomerBalance({ db, tx, root, data, invoicePayments });
      } else if (action === 'review_payment' || action === 'get_payment_history') {
        const { planCorrection, paymentHistory } = require('./commercialPaymentReview');
        if (action === 'get_payment_history') {
          output = await paymentHistory({ data, root, tx, db });
        } else {
          const plan = await planCorrection({ db, tx, root, read, actor, data, at, invoicePayments, reconcileReceipts, checkCutover, config, key });
          for (const item of plan.writes) tx.set(item.ref, item.value);
          output = { document: plan.document, ...(plan.adjustment ? { adjustment: plan.adjustment } : {}) };
        }
      } else if (['list_open_invoices', 'record_customer_payment', 'get_customer_payment', 'void_customer_payment'].includes(action)) {
        const { customerPayment } = require('./commercialCustomerPayment');
        output = await customerPayment({ action, db, tx, root, actor, data, requestId, key, at, read,
          invoicePayments, reconcileReceipts, checkCutover, config, refAt });
      } else if (action === 'list_accounts')
        output = {
          accounts: chartAccounts(await read(root.path + '/config/chart')),
          permissions: {
            canClassify: FINANCE.includes(actor.role),
            canDiscount: FINANCE.includes(actor.role),
            canManageStock: STOCK.includes(actor.role),
            canRegisterSupplierBill: actor.role === 'admin',
            canSell: OFFICE.includes(actor.role),
          },
        };
      else if (action === 'get_invoice_allocation' || action === 'get_allocation_policy')
        output = await allocationPolicyRead({ action, data, read, now: at });
      else if (action === 'get_item_accounts' || action === 'save_item_account')
        output = await catalogMapping({ action, data, tx, root, db, uid, at });
      else if (action === 'save_supplier_bill')
        output = await registerSupplierBill({ db, tx, root, data, actor, now:at, expenseId:'exp-' + key.slice(0, 28),
          accounts:chartAccounts(await read(root.path + '/config/chart')) });
      else if (action === 'list_internal_stock_items') {
        const { limit, cursor } = listPage(data);
        const catalog = db.collection('warehouseInventory');
        let query = catalog.orderBy('__name__', 'asc').limit(limit + 1);
        if (cursor) query = query.startAfter(cursor);
        const docs = data.id ? [await tx.get(catalog.doc(validId(data.id)))] : (await tx.get(query)).docs;
        const page = docs.slice(0, limit);
        const items = await Promise.all(page.filter(doc => doc.exists && doc.data().active !== false).map(async doc => {
          const item = doc.data();
          const cost = await tx.get(root.collection('stockReplacementCosts').doc('material-' + doc.id));
          return { id: doc.id, name: item.name || doc.id, sku: item.sku || '', unit: item.unit || 'unit', hasCost: cost.exists };
        }));
        output = { items, nextCursor: docs.length > limit ? page.at(-1).id : null };
      }
      else if (action === 'set_initial_internal_cost') {
        const itemId = validId(data.itemId);
        const source = typeof data.sourceReference === 'string' ? data.sourceReference.trim() : '';
        if (!source || source.length > 180 || /[\x00-\x1f\x7f]/.test(source) ||
            !Number.isSafeInteger(data.unitCostCents) || data.unitCostCents < 0)
          fail('invalid-argument', 'Ingresa el costo por unidad y su comprobante o referencia de apertura.');
        const item = (await tx.get(db.collection('warehouseInventory').doc(itemId))).data();
        if (!item || item.active === false) fail('not-found', 'No se encontró el insumo activo.');
        if ((item.unit || 'unit') !== data.unit) fail('aborted', 'La unidad cambió. Vuelve a seleccionar el insumo.');
        const write = planStockReplacementCost({ db, itemKind: 'material', itemId, unitCostCents: data.unitCostCents,
          bucket: 'consumables', unit: data.unit, actor, now: at, source: { type: 'opening_inventory', reference: source } });
        if ((await tx.get(write.ref)).exists) fail('failed-precondition', 'Este insumo ya tiene un costo de reposición registrado.');
        tx.set(write.ref, write.value);
        output = { itemId, openingCost: true };
      }
      else if (action === 'create_internal_stock_item') {
        if (Object.keys(data).some((field) => !['sku', 'name', 'unit', 'unitCostCents'].includes(field)))
          fail('invalid-argument', 'La ficha admite identidad, unidad y costo de reposición.');
        if (!Number.isSafeInteger(data.unitCostCents) || data.unitCostCents < 0)
          fail('invalid-argument', 'Ingresa el costo por unidad en céntimos de florín.');
        const itemId = 'MAT-' + key.slice(0, 28);
        const writes = await planInternalStockItem({
          db, tx, itemId, sku: data.sku, name: data.name, unit: data.unit, isNew: true, actor, now: at,
        });
        writes.push(planStockReplacementCost({
          db, itemKind: 'material', itemId, unitCostCents: data.unitCostCents,
          bucket: 'consumables', unit: data.unit, actor, now: at,
          source: { type: 'internal_catalog', reference: itemId },
        }));
        for (const write of writes) tx.set(write.ref, write.value);
        output = { itemId };
      }
      else if (action === 'get_appointment_source') {
        const source = await readAppointmentForInvoice({
          db,
          tx,
          appointmentId: validId(data.appointmentId),
          expectedChargeVersion: data.expectedChargeVersion,
        });
        output = { source };
      } else if (action === 'list_documents' || action === 'list_expenses') {
        output = await listRecords(tx, root, action === 'list_documents' ? 'documents' : 'expenses', data);
        if (output.documents && data.type === 'invoice') {
          // Operational appointments may receive another payment after the invoice was issued.
          const linked = output.documents.filter(doc => doc.sourceAppointmentId);
          async function refresh(doc) {
            try {
              const { paymentSummary } = await invoicePayments(db, tx, doc, { limit: 1 });
              Object.assign(doc, paymentSummary);
            } catch (error) {
              if (!['failed-precondition', 'charge_state', 'payment_limit'].includes(error.code)) throw error;
              doc.paymentWarning = true;
            }
          }
          for (let i = 0; i < linked.length; i += 8) await Promise.all(linked.slice(i, i + 8).map(refresh));
        }
      } else if (
        action === 'get_document' ||
        action === 'get_expense' ||
        action === 'update_invoice_stock' ||
        action === 'reserve_invoice_products' ||
        action === 'receive_expense_stock' ||
        action === 'list_invoice_payments'
      ) {
        const kind = action === 'get_expense' || action === 'receive_expense_stock' ? 'expenses' : 'documents';
        const id =
          action === 'receive_expense_stock'
            ? data.expenseId
            : ['update_invoice_stock', 'reserve_invoice_products', 'list_invoice_payments'].includes(action)
              ? data.invoiceId
              : data.id;
        const doc = await read(root.path + '/' + kind + '/' + validId(id));
        if (!doc) fail('not-found', 'No se encontró el registro solicitado.');
        if (action === 'reserve_invoice_products') {
          if (Object.keys(data).some(field => !['invoiceId', 'expectedVersion'].includes(field)))
            fail('invalid-argument', 'Selecciona una factura sin modificar sus artículos.');
          if (doc.id !== id || doc.type !== 'invoice' || doc.sourceAppointmentId || doc.status !== 'issued')
            fail('failed-precondition', 'Selecciona una factura emitida sin salida por orden de trabajo.');
          if (!Number.isSafeInteger(data.expectedVersion) || doc.version !== data.expectedVersion)
            fail('version_conflict', 'Actualiza la factura antes de reservar.', 409);
          adjustmentBalance(doc);
          await verifyPostedAdjustments(doc, read);
          output = { document: doc, ...await reserveInvoiceProducts({
            db, tx, root, invoice: doc, actor, now: at, canManageStock: STOCK.includes(actor.role), retry: true,
          }) };
        } else if (action === 'update_invoice_stock')
          output = await processInvoiceStock({
            db,
            tx,
            invoice: doc,
            input: { ...data, requestId },
            actor,
            now: at,
          });
        else if (action === 'receive_expense_stock')
          output = await receiveExpenseStock({ db, tx, expense: doc, input: data, actor, now: at });
        else if (action === 'list_invoice_payments') output = await invoicePayments(db, tx, doc, data);
        else if (kind === 'expenses') output = { expense: doc };
        else if (doc.type === 'invoice' || (doc.type === 'estimate' && ['approved', 'converted'].includes(doc.status))) {
          output = { document: doc, stock: doc.type === 'invoice' ? await readInvoiceStock({ db, tx, invoice: doc }) : [] };
          if (doc.type === 'invoice' && !doc.sourceAppointmentId && doc.id === id) {
            const review = await pendingStockReview({ tx, root, invoice: doc, stock: output.stock });
            if (review.length) output.stockReview = review;
            if (OFFICE.includes(actor.role)) {
              try {
                const appointmentId = await bookedInvoiceAppointment(db, tx, doc.id);
                if (appointmentId) output.bookedAppointmentId = appointmentId;
              } catch (error) {
                if (error.details?.reason !== 'invoice-link-invalid') throw error;
                output.bookingWarning = 'Review the existing appointment link before scheduling or editing.';
              }
            }
          }
          try {
            const { receipts, nextCursor, paymentSummary } = await invoicePayments(db, tx, doc, { limit: 50 });
            Object.assign(output, { receipts, nextReceiptCursor: nextCursor, paymentSummary });
            if (!output.bookedAppointmentId && !output.bookingWarning &&
                standaloneInvoice(doc) && OFFICE.includes(actor.role) && !receipts.length && !output.stock.length &&
                !nextCursor && !paymentSummary.receivedCents && doc.id === id) {
              const snapshot = await read(root.path + '/allocationSnapshots/' + doc.id);
              output.canEditInvoice = !snapshot || snapshot.source === 'issue';
            }
          } catch (error) {
            if (!['failed-precondition', 'charge_state', 'payment_limit'].includes(error.code)) throw error;
            Object.assign(output, {
              receipts: [],
              nextReceiptCursor: null,
              paymentSummary: null,
              paymentWarning: error.message,
            });
          }
        } else output = { document: doc, stock: [] };
      } else if (DOCUMENT_ACTIONS.has(action)) {
        const plan = await planCommercialDocument({
          action,
          canDiscount: FINANCE.includes(actor.role),
          hasInvoiceActivity: async invoice => {
            const [stock, appointmentId, receipts] = await Promise.all([
              readInvoiceStock({ db, tx, invoice }),
              bookedInvoiceAppointment(db, tx, invoice.id),
              tx.get(db.collection('payments').where('invoiceId', '==', invoice.id).limit(1)),
            ]);
            return !!appointmentId || stock.length > 0 || !receipts.empty;
          },
          readSeries: (prefix) => documentSeries(tx, root, config, prefix),
          data: { ...data, ...(write ? { requestId } : {}) },
          actorId: uid,
          now: at,
          read,
          readAppointmentForInvoice: (appointmentId, expectedChargeVersion) =>
            readAppointmentForInvoice({ db, tx, appointmentId, expectedChargeVersion }),
        });
        if (NUMBERED_ACTIONS.has(action) || action === 'update_invoice') checkCutover(plan.result.document.date, config.startDate);
        const recording = action === 'record_invoice_payment' || action === 'record_estimate_payment';
        if (recording) checkCutover(plan.result.receipt.receivedDate, config.startDate);
        const adjusting = action === 'issue_credit_note' || action === 'record_invoice_refund';
        if (adjusting) checkCutover(plan.result.adjustment.date, config.startDate);
        if (recording || adjusting || action === 'convert_estimate') {
          const id = adjusting || action === 'record_invoice_payment' ? data.invoiceId : data.estimateId;
          const original = await read(root.path + '/documents/' + validId(id));
          await reconcileReceipts(db, tx, original, plan.result.receipt);
        }
        if (['create_invoice', 'convert_estimate', 'update_invoice'].includes(action) &&
            plan.result.document.lines.some(line => line.kind === 'product')) {
          Object.assign(plan.result, await reserveInvoiceProducts({
            db, tx, root, invoice: plan.result.document, actor, now: at, canManageStock: STOCK.includes(actor.role),
          }));
        }
        if (!write && plan.writes.length) throw new Error('Read-only command produced writes.');
        for (const item of plan.writes) {
          if (
            !item.path.startsWith(root.path + '/') &&
            !(recording && item.path === 'payments/' + plan.result.receipt.id)
          )
            throw new Error('Unexpected commercial write scope.');
          if (item.retireAllocation) {
            // A full ↔ partial transition moves the previous capture into history
            // in this same transaction. Only retire its superseded active pointer.
            if (action !== 'update_invoice' || !['allocationSnapshots', 'allocationPending'].some(collection =>
                item.path === root.path + '/' + collection + '/' + plan.result.document.id))
              throw new Error('Unexpected allocation path.');
            tx.delete(refAt(db, item.path));
          } else tx.set(refAt(db, item.path), item.value);
        }
        output = plan.result;
      } else if (action === 'freeze_invoice_allocation' || action === 'save_allocation_policy') {
        const plan = await planAllocationSetting({ action, data, actorId: uid, now: at, read });
        for (const item of plan.writes) {
          if (!item.path.startsWith(root.path + '/allocationPolicies/') && !item.path.startsWith(root.path + '/allocationSnapshots/'))
            throw new Error('Unexpected allocation write scope.');
          tx.set(refAt(db, item.path), item.value);
        }
        output = plan.result;
      } else if (['save_replenishment_opening','save_replenishment_transfer','void_replenishment_transfer'].includes(action)) {
        output = await writeReplenishment({root,tx,data,action,actor,at});
      } else output = await ledgerMutation({ action, data, db, tx, root, actor, at, key });
      if (requestRef) tx.set(requestRef, { action, actorId: uid, at, signature, result: output });
      return output;
    });
    if (action === 'get_opening_review') return readOpeningReview({ db, root, data, invoicePayments });
    if (action === 'get_bank_reconciliation') return readBankReconciliation({ db, root, data });
    if (action === 'get_report') return readAccountantReport({ db, root, data });
    if (action === 'get_addon_history') return readAddonHistory({ db, root, data });
    if (action === 'get_stock_replenishment') return readReplenishment({db,root,data,invoicePayments});
    if (action === 'get_cash_distribution') return readCashDistributionReport({ db, root, data, invoicePayments });
    return result;
  }
  return { execute };
}
module.exports = { createCommercialWorkspace, authorise };
