'use strict';

const { createHash } = require('node:crypto');
const { inputLines, paymentInput, catalogCapacity } = require('./appointmentCharges');
const { resolveServicePriceSnapshot } = require('./servicePricingAuthority');
const { defaultAccounts, snapshotAccount } = require('./commercialAccounting');
const { captureOnIssue } = require('./commercialAllocationSettings');
const { arubaDate } = require('./commercialSalesTax');

const ROOT = 'commercialWorkspaces/DEMAC';
const MAX_LINE_CENTS = 100_000_000;
const NATIVE_SERVICE_PRESETS = new Set(['standard_service', 'deep_cleaning', 'standard_installation']);
const documentPath = id => ROOT + '/documents/' + id;

function fail(code, message, status = 400) {
  throw Object.assign(new Error(message), { code, status });
}

function identity(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 180 ||
      value !== value.trim() || /[/\\\x00-\x1f\x7f]/.test(value) || /^\.{1,2}$|^__.*__$/.test(value)) {
    fail('invalid_identity', 'Selecciona un registro válido.');
  }
  return value;
}

function text(value, max = 1500) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) {
    fail('invalid_text', 'Revisa la longitud y los caracteres del texto.');
  }
  return value.trim();
}

function businessDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail('invalid_date', 'Selecciona una fecha válida.');
  const timestamp = Date.parse(value + 'T00:00:00Z');
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== value) {
    fail('invalid_date', 'Selecciona una fecha válida.');
  }
  return value;
}

function documentDates(data, today) {
  const date = businessDate(data.date);
  const dueDate = data.dueDate ? businessDate(data.dueDate) : '';
  if (date > today || (dueDate && dueDate < date)) fail('invalid_date', 'Revisa las fechas de emisión y vencimiento.');
  return { date, dueDate };
}

async function partySnapshot(read, customer, property) {
  const customerId = identity(customer);
  const propertyId = property ? identity(property) : '';
  const [client, site] = await Promise.all([
    read('clients/' + customerId),
    propertyId ? read('properties/' + propertyId) : null,
  ]);
  if (!client || client.active === false) fail('invalid_customer', 'El cliente está inactivo o no existe.');
  if (propertyId && (!site || site.active === false || site.clientId !== customerId)) {
    fail('invalid_property', 'La propiedad no está activa para ese cliente.');
  }
  const customerName = text(client.name || client.legalName || client.company || client.displayName || client.companyName, 400);
  if (!customerName) fail('invalid_customer', 'El cliente requiere un nombre de facturación.');
  return { customerId, customerName, propertyId, propertyName: text(site?.name || site?.address || '', 600) };
}

async function readAccounts(read) {
  const chart = await read(ROOT + '/config/chart');
  if (!chart) return defaultAccounts();
  if (!Array.isArray(chart.accounts)) fail('invalid_chart', 'Revisa el plan de cuentas.', 409);
  return chart.accounts;
}

function catalogKind(item) {
  const kind = typeof item.itemType === 'string' ? item.itemType.trim().toLowerCase() : item.itemType == null ? 'servicio' : '';
  if (['producto', 'product'].includes(kind)) return 'product';
  if (['servicio', 'service', 'labor'].includes(kind)) return 'service';
  fail('invalid_catalog_item', 'Revisa el tipo del artículo en el catálogo.');
}

function lineMoney(unitCents, quantityMillis) {
  // Quantity validation caps this product well below the integer precision limit.
  if (!Number.isSafeInteger(unitCents) || unitCents < 0 || unitCents > MAX_LINE_CENTS) {
    fail('invalid_line_price', 'El precio supera el límite permitido.');
  }
  return Math.round(unitCents * quantityMillis / 1000);
}

async function catalogLines(read, data, accounts, now) {
  const inputs = data.lines;
  if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 60 || inputs.some(row => !row || typeof row !== 'object')) {
    fail('invalid_lines', 'Selecciona de 1 a 60 conceptos.');
  }
  const normal = inputLines(inputs.map((row, index) => ({
    id: 'line-' + (index + 1), serviceId: identity(row.catalogItemId), quantity: row.quantity,
    btu: row.btu, description: row.description,
  })));
  const [pricingSettings, ...items] = await Promise.all([
    read('businessSettings/company-service-pricing-rules'), ...normal.map(line => read('services/' + line.serviceId)),
  ]);
  return normal.map((line, index) => {
    const item = items[index];
    if (!item || item.active === false) fail('invalid_catalog_item', 'Selecciona un artículo activo del catálogo.');
    const kind = catalogKind(item);
    if (kind === 'product' && line.quantityMillis % 1000 && !['material','consumable'].includes(item.inventoryUse)) fail('invalid_quantity', 'Este equipo se entrega por unidades enteras.');
    const capacity = catalogCapacity(item);
    if (capacity && line.btu && capacity !== line.btu) fail('invalid_capacity', 'La capacidad debe coincidir con el artículo seleccionado.');
    const btu = capacity || line.btu;
    const price = resolveServicePriceSnapshot({ service: { ...item, id: line.serviceId }, pricingSettings, btu, capturedAt: now });
    const unitCents = Math.round(price.unitPrice * 100);
    const account = snapshotAccount(accounts, identity(inputs[index].accountId), 'income');
    return {
      id: line.id, catalogItemId: line.serviceId, sku: text(item.sku, 220), kind, ...(kind === 'product' && item.inventoryUse ? {inventoryUse:item.inventoryUse} : {}), btu, label: text(item.name || item.label, 400) || line.serviceId,
      description: line.description ?? (typeof item.description === 'string' ? item.description.trim().slice(0, 1000) : ''), quantity: line.quantityMillis / 1000,
      accountId: account.id, account, unitCents, totalCents: lineMoney(unitCents, line.quantityMillis), pricingVersion: price.pricingVersion,
    };
  });
}

function sumLines(lines) {
  const totalCents = lines.reduce((sum, line) => sum + line.totalCents, 0);
  if (!Number.isSafeInteger(totalCents) || totalCents < 0) fail('invalid_total', 'Revisa el total del documento.');
  return totalCents;
}

async function quoteFor({ data, read, now, today }) {
  const [party, accounts] = await Promise.all([partySnapshot(read, data.customerId, data.propertyId), readAccounts(read)]);
  const lines = await catalogLines(read, data, accounts, now);
  const quote = { ...party, ...documentDates(data, today), terms: text(data.terms), currency: 'AWG', lines, totalCents: sumLines(lines) };
  return { ...quote, quoteToken: createHash('sha256').update(JSON.stringify(quote)).digest('hex') };
}

async function issue({ read, type, fields, actorId, now }) {
  const prefix = type === 'invoice' ? 'INV' : 'EST';
  const year = fields.date.slice(0, 4);
  // A dedicated series avoids colliding with numbers already issued outside DEMAC ERP.
  const counterPath = ROOT + '/counters/' + prefix + '-' + year;
  const previous = await read(counterPath);
  if (previous && (!Number.isSafeInteger(previous.last) || previous.last < 1 || previous.last >= 999999)) {
    fail('invalid_counter', 'La serie necesita revisión antes de emitir.', 409);
  }
  const next = (previous?.last || 0) + 1;
  const number = ['DEMAC', prefix, year, String(next).padStart(6, '0')].join('-');
  const path = documentPath(number);
  if (await read(path)) fail('number_conflict', 'El número de documento ya está asignado.', 409);
  const paymentState = type === 'invoice' && !fields.sourceAppointmentId ? { receivedCents: 0, balanceCents: fields.totalCents } : {};
  const document = { ...fields, ...paymentState, id: number, number, type, status: 'issued', version: 1, createdBy: actorId, createdAt: now };
  const writes = [{ path: counterPath, value: { last: next } }, { path, value: document }];
  if (type === 'invoice') writes.push(await captureOnIssue({ invoice: document, read, actorId, now }));
  return { writes, result: { document } };
}

async function estimateTransition({ action, data, actorId, now, today, read }) {
  const estimateId = identity(data.estimateId);
  const path = documentPath(estimateId);
  const estimate = await read(path);
  if (!estimate || estimate.type !== 'estimate' || estimate.id !== estimateId) fail('estimate_missing', 'El estimate no existe.', 404);
  if (!Number.isSafeInteger(data.expectedVersion) || data.expectedVersion !== estimate.version) fail('version_conflict', 'Actualiza el estimate antes de continuar.', 409);
  if (action === 'update_estimate') {
    if (estimate.status !== 'issued') fail('invalid_transition', 'Solo se puede editar un estimate pendiente de aprobación.', 409);
    if (data.date !== estimate.date || data.customerId !== estimate.customerId || (data.propertyId || '') !== estimate.propertyId) {
      fail('estimate_identity', 'El cliente, la propiedad y la fecha de emisión pertenecen al documento original.');
    }
    const { quoteToken, ...quote } = await quoteFor({ data, read, now, today });
    if (data.quoteToken !== quoteToken) fail('quote_changed', 'Revisa los importes y las cuentas antes de guardar la revisión.', 409);
    const revisionPath = path + '/revisions/' + estimate.version;
    if (await read(revisionPath)) fail('revision_conflict', 'El historial del estimate requiere revisión.', 409);
    const document = { ...estimate, ...quote, version: estimate.version + 1, updatedAt: now, updatedBy: actorId };
    return { writes: [{ path: revisionPath, value: estimate }, { path, value: document }], result: { document } };
  }
  if (action === 'approve_estimate') {
    if (estimate.status !== 'issued') fail('invalid_transition', 'El estimate ya no está disponible para aprobación.', 409);
    if (estimate.dueDate && estimate.dueDate < today) fail('expired_estimate', 'El estimate ha vencido. Emite una propuesta vigente.', 409);
    const approvalReference = text(data.approvalReference, 400);
    if (!approvalReference) fail('approval_required', 'Indica la referencia de la aprobación del cliente.');
    const document = { ...estimate, version: estimate.version + 1, status: 'approved', approvalReference, approvedAt: now, approvedBy: actorId };
    return { writes: [{ path, value: document }], result: { document } };
  }
  if (estimate.status !== 'approved' || estimate.invoiceId || !estimate.approvalReference) fail('invalid_transition', 'Solo se puede convertir una vez un estimate aprobado.', 409);
  const dates = documentDates(data, today);
  if (dates.date < estimate.date) fail('invalid_date', 'La factura debe tener fecha igual o posterior al estimate.');
  const { customerId, customerName, propertyId, propertyName, currency, terms, lines, totalCents } = estimate;
  const planned = await issue({ read, type: 'invoice', actorId, now, fields: {
    ...dates, customerId, customerName, propertyId, propertyName, currency, terms, lines, totalCents,
    sourceEstimateId: estimate.id, sourceEstimateVersion: estimate.version, approvalReference: estimate.approvalReference,
  } });
  planned.writes.push({ path, value: { ...estimate, status: 'converted', version: estimate.version + 1, invoiceId: planned.result.document.id, convertedAt: now, convertedBy: actorId } });
  return planned;
}

async function issueAppointment({ data, actorId, now, today, read, readAppointmentForInvoice }) {
  const appointmentId = identity(data.appointmentId);
  const claimPath = ROOT + '/appointmentInvoices/' + appointmentId;
  if (await read(claimPath)) fail('appointment_already_invoiced', 'Esta cita ya tiene una factura.', 409);
  if (!Number.isSafeInteger(data.expectedChargeVersion) || data.expectedChargeVersion <= 0) fail('invalid_version', 'Actualiza el cierre de la cita.');
  const [closure, accounts] = await Promise.all([readAppointmentForInvoice(appointmentId, data.expectedChargeVersion), readAccounts(read)]);
  if (closure.appointmentId !== appointmentId || closure.chargeVersion !== data.expectedChargeVersion || !Array.isArray(closure.lines) ||
      !closure.lines.length || closure.lines.length > 60) fail('invalid_closure', 'El cierre de la cita requiere revisión.', 409);
  const classifications = data.lineAccounts;
  if (!Array.isArray(classifications) || classifications.length !== closure.lines.length) fail('invalid_lines', 'Selecciona una cuenta para cada línea del cierre.');
  const byLine = new Map(classifications.map(row => [identity(row?.lineId), identity(row?.accountId)]));
  if (byLine.size !== classifications.length) fail('invalid_lines', 'Cada línea del cierre requiere una sola cuenta.');
  const party = await partySnapshot(read, closure.customerId, closure.propertyId);
  const lines = await Promise.all(closure.lines.map(async source => {
    const catalogItemId = source.catalogItemId ? identity(source.catalogItemId) : '';
    const lineId = identity(source.id);
    const item = catalogItemId ? await read('services/' + catalogItemId) : null;
    const nativeService = !catalogItemId && source.kind === 'service' && NATIVE_SERVICE_PRESETS.has(source.presetId);
    if ((!item && !nativeService) || !byLine.has(lineId)) fail('invalid_closure', 'La línea de la cita necesita revisión de catálogo y cuenta.', 409);
    const [line] = inputLines([{ id: lineId, quantity: source.quantity }]);
    const kind = nativeService ? 'service' : catalogKind(item);
    if ((kind === 'product' && line.quantityMillis % 1000 && !['material','consumable'].includes(item?.inventoryUse)) || source.totalCents !== lineMoney(source.unitCents, line.quantityMillis)) {
      fail('invalid_closure', 'Las cantidades o importes de la cita requieren revisión.', 409);
    }
    const account = snapshotAccount(accounts, byLine.get(lineId), 'income');
    return {
      id: lineId, catalogItemId, sku: text(item?.sku, 220), kind, ...(kind === 'product' && item?.inventoryUse ? {inventoryUse:item.inventoryUse} : {}), presetId: nativeService ? source.presetId : '', label: text(source.label || item?.name || source.presetId, 1000),
      description: text(source.description, 1000), quantity: line.quantityMillis / 1000, accountId: account.id, account,
      unitCents: source.unitCents, totalCents: source.totalCents, pricingVersion: source.pricingVersion || 'appointment-closing',
    };
  }));
  if (sumLines(lines) !== closure.totalCents || !Array.isArray(closure.receipts) || !Number.isSafeInteger(closure.receivedCents) ||
      closure.receivedCents < 0 || new Set(lines.map(row => row.id)).size !== lines.length) fail('invalid_closure', 'El cierre de la cita no coincide con la factura.', 409);
  const planned = await issue({ read, type: 'invoice', actorId, now, fields: {
    ...party, ...documentDates(data, today), terms: text(data.terms), currency: 'AWG', lines, totalCents: closure.totalCents,
    sourceAppointmentId: appointmentId, sourceChargeVersion: closure.chargeVersion, receiptsAtIssue: closure.receipts, receivedCentsAtIssue: closure.receivedCents,
  } });
  planned.writes.push({ path: claimPath, value: { invoiceId: planned.result.document.id, sourceChargeVersion: closure.chargeVersion } });
  return planned;
}

async function recordInvoicePayment({ data, actorId, now, read }) {
  const invoiceId = identity(data.invoiceId);
  const path = documentPath(invoiceId);
  const requestId = identity(data.requestId);
  const receiptId = 'demac-commercial-' + createHash('sha256').update(JSON.stringify([actorId, requestId])).digest('hex');
  const receiptPath = 'payments/' + receiptId;
  const [invoice, priorReceipt] = await Promise.all([read(path), read(receiptPath)]);
  if (!invoice || invoice.id !== invoiceId || invoice.type !== 'invoice' || invoice.status !== 'issued') {
    fail('invoice_missing', 'Selecciona una factura emitida.', 404);
  }
  if (invoice.sourceAppointmentId) fail('use_appointment_receipts', 'Registra el pago desde la cita vinculada.', 409);
  if (!Number.isSafeInteger(data.expectedVersion) || data.expectedVersion !== invoice.version || priorReceipt) {
    fail('version_conflict', 'Actualiza la factura antes de continuar.', 409);
  }
  businessDate(data.receivedDate);
  const payment = paymentInput({ amount: data.amount, method: data.method, reference: data.reference, receivedDate: data.receivedDate }, new Date(now));
  if (!Number.isSafeInteger(invoice.receivedCents) || invoice.receivedCents < 0 || !Number.isSafeInteger(invoice.balanceCents) ||
      invoice.balanceCents !== invoice.totalCents - invoice.receivedCents || payment.amountCents > invoice.balanceCents) {
    fail('payment_balance', 'Revisa el pago y el saldo pendiente de la factura.', 409);
  }
  const receipt = { id: receiptId, invoiceId, source: 'demac-commercial', currency: 'AWG',
    customerId: invoice.customerId, customerName: invoice.customerName, propertyId: invoice.propertyId, createdBy: actorId, createdAt: now,
    ...payment, amount: { amount: payment.amountCents / 100, currency: 'AWG' }, status: 'recorded', verificationStatus: 'office_recorded' };
  const document = { ...invoice, receivedCents: invoice.receivedCents + receipt.amountCents,
    balanceCents: invoice.balanceCents - receipt.amountCents, version: invoice.version + 1 };
  return { writes: [{ path: receiptPath, value: receipt }, { path, value: document }], result: { document, receipt } };
}

// Called inside the API's authenticated transaction. The caller also writes its request receipt
// and immutable actor audit in that transaction. Returns a plan, with no external side effects.
async function planCommercialDocument({ action, data, actorId, now, read, readAppointmentForInvoice }) {
  identity(actorId);
  const instant = new Date(now);
  const captured = instant.toISOString();
  const today = arubaDate(instant);
  const context = { action, data, actorId, now: captured, today, read, readAppointmentForInvoice };
  if (['update_estimate', 'approve_estimate', 'convert_estimate'].includes(action)) return estimateTransition(context);
  if (action === 'record_invoice_payment') return recordInvoicePayment(context);
  if (action === 'create_appointment_invoice') return issueAppointment(context);
  if (!['quote_document', 'create_estimate', 'create_invoice'].includes(action)) fail('unknown_action', 'Acción comercial desconocida.');
  const { quoteToken, ...quote } = await quoteFor(context);
  if (action === 'quote_document') return { writes: [], result: { quote: { ...quote, quoteToken } } };
  if (data.quoteToken !== quoteToken) fail('quote_changed', 'Vuelve a revisar los importes y las cuentas antes de emitir.', 409);
  return issue({ read, type: action === 'create_estimate' ? 'estimate' : 'invoice', actorId, now: captured, fields: quote });
}

module.exports = { planCommercialDocument };
