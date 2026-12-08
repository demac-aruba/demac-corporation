'use strict';

const { buildAllocationSnapshot } = require('./commercialCashAllocation');
const { inputLines } = require('./appointmentCharges');
const { salesTaxBpsOn, arubaDate } = require('./commercialSalesTax');

const ROOT = 'commercialWorkspaces/DEMAC';
const PRESETS = new Set(['standard_service', 'deep_cleaning', 'standard_installation']);
const ITEM_RATES = ['profitBps', 'marketingBps'];
const COSTS = ['equipmentCostCents', 'materialsCostCents', 'consumablesCostCents'];
const UNIT_COSTS = ['unitEquipmentCostCents', 'unitMaterialsCostCents', 'unitConsumablesCostCents'];
const snapshotPath = id => ROOT + '/allocationSnapshots/' + id;
const pendingPath = id => ROOT + '/allocationPending/' + id;

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function id(value) {
  if (typeof value !== 'string' || !value || value !== value.trim() || value.length > 180 ||
      /[/\\\u0000-\u001f\u007f]/.test(value) || /^\.{1,2}$|^__.*__$/.test(value)) {
    fail('invalid-argument', 'Selecciona un identificador válido.');
  }
  return value;
}

function reasonText(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 500 || /[\u0000-\u001f\u007f]/.test(value)) {
    fail('invalid-argument', 'Indica el origen de los costos y porcentajes históricos (máximo 500 caracteres).');
  }
  return value.trim();
}

function target(row) {
  const { catalogItemId, presetId } = row;
  if (Boolean(catalogItemId) === Boolean(presetId)) fail('invalid-argument', 'Selecciona un único artículo o servicio.');
  if (catalogItemId) {
    const key = id(catalogItemId);
    return { catalogItemId: key, presetId: '', path: ROOT + '/allocationPolicies/item-' + key };
  }
  if (!PRESETS.has(presetId)) fail('invalid-argument', 'Selecciona un servicio de cita válido.');
  return { catalogItemId: '', presetId, path: ROOT + '/allocationPolicies/preset-' + presetId };
}

function amount(value, max) {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    fail('invalid-argument', 'Los costos en centavos y las tasas en puntos básicos requieren valores enteros explícitos.');
  }
  return value;
}

function itemRates(data, allowResidualSelection = false) {
  const result = Object.fromEntries(ITEM_RATES.map(key => [key, amount(data[key], 10000)]));
  // Null is an explicit catalog command to choose the residual method; persisted
  // policies encode residual by absence and keep an explicit numeric zero distinct.
  if (Object.hasOwn(data, 'operationsBps') && !(allowResidualSelection && data.operationsBps === null))
    result.operationsBps = amount(data.operationsBps, 10000);
  return result;
}

function exceedsRateLimit(rates, taxBps) {
  return taxBps + rates.profitBps + rates.marketingBps + (rates.operationsBps ?? 0) > 10000;
}

function verifyRateLimit(rates, taxBps) {
  if (exceedsRateLimit(rates, taxBps)) {
    fail('invalid-argument', 'Los porcentajes de impuesto, ganancia, marketing y operaciones superan el 100 %.');
  }
}

function verifySubmittedTax(input, taxBps, code = 'invalid-argument') {
  if (Object.hasOwn(input, 'taxBps') && input.taxBps !== taxBps)
    fail(code, 'El impuesto sobre ventas lo determina la tasa general vigente en la fecha de la operación.');
}

function policyValues(data, allowResidualSelection = false) {
  return { ...itemRates(data, allowResidualSelection), ...Object.fromEntries(UNIT_COSTS.map(key => [key, amount(data[key], 100_000_000)])) };
}

function approvedPolicy(stored, ref, taxBps) {
  if (!stored) return null;
  if (stored.catalogItemId !== ref.catalogItemId || stored.presetId !== ref.presetId ||
      !Number.isSafeInteger(stored.version) || stored.version < 1 || !Number.isFinite(Date.parse(stored.approvedAt))) {
    fail('failed-precondition', 'La política de distribución requiere conciliación.');
  }
  // Legacy per-item taxes are never an authority for new sales or catalog quotes.
  const values = policyValues(stored);
  return { ...values, taxBps, version: stored.version, catalogItemId: ref.catalogItemId, presetId: ref.presetId,
    approvedAt: stored.approvedAt, approvedBy: id(stored.approvedBy), reason: reasonText(stored.reason) };
}

function extendPolicy(line, policy) {
  const quantityMillis = inputLines([{ id: line.id, quantity: line.quantity }])[0].quantityMillis;
  const result = { lineId: id(line.id), saleCents: line.totalCents, taxBps: policy.taxBps, ...itemRates(policy) };
  for (let index = 0; index < COSTS.length; index++) {
    // Cost × quantity is bounded by 10^15, below Number.MAX_SAFE_INTEGER.
    result[COSTS[index]] = Math.round(policy[UNIT_COSTS[index]] * quantityMillis / 1000);
  }
  return result;
}

function extractInputLine(line, input, taxBps, locked = false) {
  if (!input || input.lineId !== line.id || (Object.hasOwn(input, 'saleCents') && input.saleCents !== line.totalCents)) {
    fail('invalid-argument', 'Las líneas y los importes de venta deben coincidir con la factura.');
  }
  verifySubmittedTax(input, taxBps, locked ? 'failed-precondition' : 'invalid-argument');
  const rates = itemRates(input);
  verifyRateLimit(rates, taxBps);
  return { lineId: line.id, saleCents: line.totalCents, taxBps, ...rates,
    ...Object.fromEntries(COSTS.map(key => [key, amount(input[key], 1_000_000_000_000)])) };
}

function verifiedInvoice(invoice, invoiceId) {
  if (!invoice || invoice.id !== invoiceId || invoice.type !== 'invoice' || invoice.status !== 'issued' ||
      invoice.currency !== 'AWG') fail('not-found', 'Selecciona una factura emitida de DEMAC.');
  if (!Array.isArray(invoice.lines) || invoice.lines.length < 1 || invoice.lines.length > 60 ||
      !Number.isSafeInteger(invoice.totalCents) || invoice.lines.some(line => !line || !Number.isSafeInteger(line.totalCents) || line.totalCents < 0) ||
      new Set(invoice.lines.map(line => id(line.id))).size !== invoice.lines.length ||
      invoice.lines.reduce((sum, line) => sum + line.totalCents, 0) !== invoice.totalCents) {
    fail('failed-precondition', 'Las líneas y el total de la factura necesitan conciliación.');
  }
  return invoice;
}

function freeze(invoice, lines, source, actorId, now, reason, versions) {
  const snapshot = buildAllocationSnapshot(lines);
  if (snapshot.totalCents !== invoice.totalCents) fail('failed-precondition', 'La distribución y la venta bruta deben conciliar.');
  return { ...snapshot, invoiceId: invoice.id, capturedBy: id(actorId), capturedAt: now, source, reason, policyVersions: versions };
}

async function linePolicies(invoice, read, taxBps) {
  const reads = new Map();
  return Promise.all(invoice.lines.map(async line => {
    const ref = target(line);
    if (!reads.has(ref.path)) reads.set(ref.path, read(ref.path));
    return approvedPolicy(await reads.get(ref.path), ref, taxBps);
  }));
}

// Called at invoice creation inside the same transaction. Sales and estimates never
// expose a finance policy. A partial private capture preserves the known line costs
// until Finance supplies evidence for the remaining lines.
async function captureOnIssue({ invoice, read, actorId, now }) {
  verifiedInvoice(invoice, invoice.id);
  const taxBps = salesTaxBpsOn(invoice.date);
  const [existingSnapshot, existingPending, policies] = await Promise.all([
    read(snapshotPath(invoice.id)), read(pendingPath(invoice.id)), linePolicies(invoice, read, taxBps),
  ]);
  if (existingSnapshot || existingPending) fail('failed-precondition', 'Ya existe una distribución vinculada al número que se intenta emitir.');
  const lines = [], versions = [];
  for (const [i, line] of invoice.lines.entries()) {
    const policy = policies[i];
    // Leave impossible commercial targets, or terms approved after a backdated issuance, for Finance.
    if (!policy || arubaDate(new Date(policy.approvedAt)) > invoice.date || exceedsRateLimit(policy, taxBps)) continue;
    lines.push(extendPolicy(line, policy));
    versions.push({ lineId: line.id, catalogItemId: policy.catalogItemId, presetId: policy.presetId, version: policy.version });
  }
  const freeWithCosts = invoice.totalCents === 0 && lines.some(line => COSTS.some(key => line[key] > 0));
  if (lines.length === invoice.lines.length && !freeWithCosts) {
    return { path: snapshotPath(invoice.id), value: freeze(invoice, lines, 'issue', actorId, now, 'Políticas de reposición y tasas aprobadas al emitir.', versions) };
  }
  return { path: pendingPath(invoice.id), value: { invoiceId: invoice.id, capturedAt: now, taxBps, lines, policyVersions: versions,
    reason: freeWithCosts ? 'no_cash_base' : 'incomplete' } };
}

function invoiceTaxBps(invoice, pending) {
  // Before this field existed a partial capture only recorded the tax on known
  // lines. Their tax remains locked; new lines use the invoice business date.
  return pending?.taxBps === undefined ? salesTaxBpsOn(invoice.date) : amount(pending.taxBps, 10000);
}

function lockedLines(invoice, source) {
  if (!source) return new Map();
  if (source.invoiceId !== invoice.id || !Array.isArray(source.lines) ||
      !Array.isArray(source.policyVersions)) fail('failed-precondition', 'La clasificación guardada requiere conciliación.');
  const result = new Map();
  const byId = new Map(invoice.lines.map(row => [row.id, row]));
  for (const saved of source.lines) {
    const row = byId.get(saved?.lineId);
    if (!row || result.has(saved.lineId) || row.totalCents !== saved.saleCents) {
      fail('failed-precondition', 'Las líneas de la distribución histórica requieren conciliación.');
    }
    result.set(saved.lineId, extractInputLine(row, saved, amount(saved.taxBps, 10000), true));
  }
  return result;
}

async function allocationPolicyRead({ action, data, read, now }) {
  if (action === 'get_allocation_policy') {
    const ref = target(data);
    const taxBps = salesTaxBpsOn(arubaDate(now ? new Date(now) : new Date()));
    return { policy: approvedPolicy(await read(ref.path), ref, taxBps) };
  }
  if (action !== 'get_invoice_allocation') fail('invalid-argument', 'Lectura de distribución desconocida.');
  const invoiceId = id(data.invoiceId);
  const [document, snapshot, pending] = await Promise.all([
    read(ROOT + '/documents/' + invoiceId), read(snapshotPath(invoiceId)), read(pendingPath(invoiceId)),
  ]);
  const invoice = verifiedInvoice(document, invoiceId);
  const locked = lockedLines(invoice, snapshot || pending);
  const taxBps = invoiceTaxBps(invoice, pending);
  const policies = await linePolicies(invoice, read, taxBps);
  const lines = invoice.lines.map((line, i) => ({
    id: line.id, label: line.label, catalogItemId: line.catalogItemId || '', presetId: line.presetId || '', kind: line.kind,
    quantity: line.quantity, totalCents: line.totalCents, frozenLine: locked.get(line.id) || null,
    policy: policies[i], policyVersion: policies[i]?.version || 0,
  }));
  return { invoice: { id: invoice.id, number: invoice.number, date: invoice.date, taxBps, totalCents: invoice.totalCents, lines }, snapshot: snapshot || null, pendingReason: snapshot ? null : pending?.reason || 'incomplete' };
}

async function planAllocationSetting({ action, data, actorId, now, read }) {
  const actor = id(actorId), reason = reasonText(data.reason);
  if (action === 'save_allocation_policy') {
    const ref = target(data);
    const [stored, item] = await Promise.all([read(ref.path), ref.catalogItemId ? read('services/' + ref.catalogItemId) : null]);
    if (ref.catalogItemId && (!item || item.active === false)) fail('failed-precondition', 'El artículo no está activo en el catálogo.');
    const taxBps = salesTaxBpsOn(arubaDate(new Date(now)));
    const previous = approvedPolicy(stored, ref, taxBps);
    if (!Number.isSafeInteger(data.expectedVersion) || data.expectedVersion !== (previous?.version || 0)) {
      fail('aborted', 'La política cambió. Actualiza la pantalla antes de guardar.');
    }
    if (previous && Object.hasOwn(previous, 'operationsBps') && !Object.hasOwn(data, 'operationsBps'))
      fail('failed-precondition', 'Esta regla ya tiene un objetivo de operaciones. Consérvalo o introduce otro porcentaje.');
    verifySubmittedTax(data, taxBps);
    const values = policyValues(data, true);
    verifyRateLimit(values, taxBps);
    const policy = { ...values, catalogItemId: ref.catalogItemId, presetId: ref.presetId,
      version: data.expectedVersion + 1, approvedBy: actor, approvedAt: now, reason };
    const revisionPath = ref.path + '/revisions/' + policy.version;
    if (await read(revisionPath)) fail('failed-precondition', 'La revisión de la política ya existe. Requiere conciliación.');
    return { writes: [{ path: ref.path, value: policy }, { path: revisionPath, value: policy }], result: { policy: { ...policy, taxBps } } };
  }
  if (action !== 'freeze_invoice_allocation') fail('invalid-argument', 'Operación de distribución desconocida.');
  const invoiceId = id(data.invoiceId);
  const [document, existing, pending] = await Promise.all([
    read(ROOT + '/documents/' + invoiceId), read(snapshotPath(invoiceId)), read(pendingPath(invoiceId)),
  ]);
  const invoice = verifiedInvoice(document, invoiceId);
  if (existing) fail('already-exists', 'La distribución de esta factura ya está fijada.');
  if (!Array.isArray(data.lines) || data.lines.length !== invoice.lines.length) fail('invalid-argument', 'Clasifica todas las líneas de esta factura.');
  const inputs = new Map(data.lines.map(line => [id(line?.lineId), line]));
  const previous = lockedLines(invoice, pending);
  const taxBps = invoiceTaxBps(invoice, pending);
  const lines = invoice.lines.map(line => {
    const unchanged = previous.get(line.id);
    const verified = extractInputLine(line, inputs.get(line.id), unchanged?.taxBps ?? taxBps, Boolean(unchanged));
    if (unchanged && [...ITEM_RATES, 'operationsBps', ...COSTS].some(key => unchanged[key] !== verified[key])) {
      fail('failed-precondition', 'Una línea ya tiene costos y porcentajes fijados al emitir. Conserva su clasificación.');
    }
    return verified;
  });
  const snapshot = freeze(invoice, lines, 'finance_confirmation', actor, now, reason, pending?.policyVersions || []);
  return { writes: [{ path: snapshotPath(invoiceId), value: snapshot }], result: { snapshot } };
}

module.exports = { allocationPolicyRead, planAllocationSetting, captureOnIssue };
