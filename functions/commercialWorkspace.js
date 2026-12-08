'use strict';

const { createHash } = require('node:crypto');
const { registerSupplierBill, planInternalStockItem, planStockReplacementCost } = require('./commercialSupplierBills');
const accounting = require('./commercialAccounting');
const { planCommercialDocument } = require('./commercialDocuments');
const {
  readAppointmentForInvoice,
  readInvoiceStock,
  processInvoiceStock,
  receiveExpenseStock,
} = require('./commercialOperations');
const { validateState, receiptBlocker, paymentRecords } = require('./appointmentCharges');
const { readAccountantReport } = require('./commercialAccountantReport');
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
  get_document: READERS,
  get_appointment_source: READERS,
  quote_document: OFFICE,
  update_estimate: OFFICE,
  create_estimate: OFFICE,
  approve_estimate: OFFICE,
  convert_estimate: OFFICE,
  create_invoice: OFFICE,
  create_appointment_invoice: OFFICE,
  update_invoice_stock: STOCK,
  save_account: FINANCE,
  archive_account: FINANCE,
  list_expenses: READERS,
  get_expense: READERS,
  save_expense: OFFICE,
  save_supplier_bill: ['admin'],
  void_expense: FINANCE,
  get_report: [...FINANCE, 'auditor'],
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
  list_invoice_payments: READERS,
  receive_expense_stock: STOCK,
};
const READ_ONLY = new Set([
  'list_internal_stock_items',
  'list_accounts',
  'list_documents',
  'get_document',
  'get_appointment_source',
  'quote_document',
  'list_expenses',
  'get_expense',
  'get_report',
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
  'update_estimate',
]);
const NUMBERED_ACTIONS = new Set([
  'create_estimate',
  'create_invoice',
  'create_appointment_invoice',
  'convert_estimate',
]);

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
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
async function invoicePayments(db, tx, invoice, input) {
  if (invoice.type !== 'invoice') fail('invalid-argument', 'Selecciona una factura emitida.');
  const { limit, cursor } = listPage(input);
  const linked = !!invoice.sourceAppointmentId;
  const source = linked ? 'appointment-operational' : 'demac-commercial';
  let docs, hasMore, receivedCents;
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
    let query = db
      .collection('payments')
      .where('invoiceId', '==', invoice.id)
      .orderBy('__name__', 'asc')
      .limit(limit + 1);
    if (cursor) query = query.startAfter(cursor);
    const page = await tx.get(query);
    hasMore = page.size > limit;
    docs = page.docs.slice(0, limit).map((d) => ({ ...d.data(), id: d.id }));
    receivedCents = invoice.receivedCents;
  }
  if (!Number.isSafeInteger(receivedCents) || receivedCents < 0 || !Number.isSafeInteger(invoice.totalCents))
    fail('failed-precondition', 'El total de recibos necesita conciliación.');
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
      date,
      amountCents: r.amountCents,
      method: r.method,
      reference: r.reference || '',
      status: r.status,
      ...(input.includeAuditDates ? { createdAt: r.createdAt || null, updatedAt: r.updatedAt || null, voidedAt: r.voidedAt || null } : {}),
    };
  });
  return {
    receipts,
    nextCursor: hasMore ? docs.at(-1).id : null,
    paymentSummary: { receivedCents, balanceCents: invoice.totalCents - receivedCents },
  };
}

async function ledgerMutation({ action, data, tx, root, actor, at, key }) {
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
// Each catalog item has one editable default; issued documents retain their account snapshot.
async function catalogMapping({ action, data, root, tx, db, uid, at }) {
  const mappings = root.collection('itemAccounts');
  if (action === 'get_item_accounts') {
    const ids = data.catalogItemIds;
    if (!Array.isArray(ids) || ids.length > 100)
      fail('invalid-argument', 'Selecciona hasta 100 artículos por consulta.');
    const reads = [...new Set(ids.map((id) => validId(id)))].map(async (id) => {
      const mapping = (await tx.get(mappings.doc(id))).data();
      return mapping ? { catalogItemId: id, accountId: mapping.accountId, version: mapping.version } : null;
    });
    return { items: (await Promise.all(reads)).filter(Boolean) };
  }
  const id = validId(data.catalogItemId);
  const ref = mappings.doc(id);
  const [stored, catalog, chart] = await Promise.all([
    tx.get(ref),
    tx.get(db.collection('services').doc(id)),
    tx.get(root.collection('config').doc('chart')),
  ]);
  const previous = stored.data();
  if (!catalog.exists || catalog.data().active === false)
    fail('failed-precondition', 'El artículo no existe o está inactivo.');
  if (!Number.isSafeInteger(data.expectedVersion) || data.expectedVersion < 0)
    fail('invalid-argument', 'Indica la versión de la clasificación.');
  if (data.expectedVersion !== (previous?.version ?? 0))
    fail('aborted', 'La clasificación cambió. Actualiza antes de guardar.');
  const account = accounting.snapshotAccount(chartAccounts(chart.data()), data.accountId, 'income');
  const item = {
    catalogItemId: id,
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
      if (['get_report', 'get_cash_distribution', 'get_stock_replenishment'].includes(action)) return null;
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
      if (action === 'list_accounts')
        output = {
          accounts: chartAccounts(await read(root.path + '/config/chart')),
          permissions: {
            canClassify: FINANCE.includes(actor.role),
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
      } else if (
        action === 'get_document' ||
        action === 'get_expense' ||
        action === 'update_invoice_stock' ||
        action === 'receive_expense_stock' ||
        action === 'list_invoice_payments'
      ) {
        const kind = action === 'get_expense' || action === 'receive_expense_stock' ? 'expenses' : 'documents';
        const id =
          action === 'receive_expense_stock'
            ? data.expenseId
            : ['update_invoice_stock', 'list_invoice_payments'].includes(action)
              ? data.invoiceId
              : data.id;
        const doc = await read(root.path + '/' + kind + '/' + validId(id));
        if (!doc) fail('not-found', 'No se encontró el registro solicitado.');
        if (action === 'update_invoice_stock')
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
        else if (doc.type === 'invoice') {
          output = { document: doc, stock: await readInvoiceStock({ db, tx, invoice: doc }) };
          try {
            const { receipts, nextCursor, paymentSummary } = await invoicePayments(db, tx, doc, { limit: 50 });
            Object.assign(output, { receipts, nextReceiptCursor: nextCursor, paymentSummary });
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
          data: { ...data, ...(write ? { requestId } : {}) },
          actorId: uid,
          now: at,
          read,
          readAppointmentForInvoice: (appointmentId, expectedChargeVersion) =>
            readAppointmentForInvoice({ db, tx, appointmentId, expectedChargeVersion }),
        });
        if (NUMBERED_ACTIONS.has(action)) checkCutover(plan.result.document.date, config.startDate);
        if (!write && plan.writes.length) throw new Error('Read-only command produced writes.');
        for (const item of plan.writes) {
          if (
            !item.path.startsWith(root.path + '/') &&
            !(action === 'record_invoice_payment' && /^payments\/[^/]+$/.test(item.path))
          )
            throw new Error('Unexpected commercial write scope.');
          tx.set(refAt(db, item.path), item.value);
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
      } else output = await ledgerMutation({ action, data, tx, root, actor, at, key });
      if (requestRef) tx.set(requestRef, { action, actorId: uid, at, signature, result: output });
      return output;
    });
    if (action === 'get_report') return readAccountantReport({ db, root, data });
    if (action === 'get_stock_replenishment') return readReplenishment({db,root,data,invoicePayments});
    if (action === 'get_cash_distribution') return readCashDistributionReport({ db, root, data, invoicePayments });
    return result;
  }
  return { execute };
}
module.exports = { createCommercialWorkspace };
