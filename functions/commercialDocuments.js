'use strict';

const { createHash } = require('node:crypto');
const { inputLines, paymentInput, catalogCapacity } = require('./appointmentCharges');
const { resolveServicePriceSnapshot } = require('./servicePricingAuthority');
const { defaultAccounts, snapshotAccount } = require('./commercialAccounting');
const { captureOnIssue, reviseAllocation, validateDiscounts, captureDiscountApproval } = require('./commercialAllocationSettings');
const { arubaDate } = require('./commercialSalesTax');
const { adjustmentBalance, planInvoiceAdjustment, verifyPostedAdjustments } = require('./commercialAdjustments');
const { isPieceUnit } = require('./inventoryUnits');
const { invoiceDueDate, billingName } = require('./commercialTerms');
const { guidedItems } = require('./commercialGuidedItems');

const ROOT = 'commercialWorkspaces/DEMAC';
const MAX_LINE_CENTS = 100_000_000;
const NATIVE_SERVICE_PRESETS = new Set(['standard_service', 'deep_cleaning', 'standard_installation']);
const isServicePreset = id => NATIVE_SERVICE_PRESETS.has(id);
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
  const customerName = text(billingName(client), 400);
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

// Resolve each distinct item once, in the sale transaction. Older clients
// can echo the saved ID but cannot override Finance's assignment.
function saleAccounts(read, accounts) {
  const mappings = new Map();
  return async ({ catalogItemId, presetId, label, supplied }) => {
    const preset = !catalogItemId;
    const id = preset ? presetId : catalogItemId;
    if (preset && !isServicePreset(id)) fail('invalid_closure', 'Review the appointment service.', 409);
    const path = ROOT + (preset ? '/presetAccounts/' : '/itemAccounts/') + identity(id);
    if (!mappings.has(path)) mappings.set(path, read(path));
    const saved = await mappings.get(path);
    const invalid = () => fail('item_account_required',
      'Ask Finance to set an active income account for “' + (label || id).slice(0, 120) +
      '” in Services & Products before continuing.', 409);
    if (!saved || saved[preset ? 'presetId' : 'catalogItemId'] !== id ||
        !Number.isSafeInteger(saved.version) || saved.version < 1 || !saved.accountId) invalid();
    let account;
    try {
      account = snapshotAccount(accounts, saved.accountId, 'income');
    } catch (error) {
      if (['failed-precondition', 'invalid-argument'].includes(error.code)) invalid();
      throw error;
    }
    if (supplied !== undefined && supplied !== account.id) {
      fail('item_account_conflict', 'The income account is managed in Services & Products. Refresh and review the sale.', 409);
    }
    return { accountId: account.id, account, incomeMappingVersion: saved.version };
  };
}

async function catalogLines(read, data, accounts, now, originalLines) {
  const inputs = data.lines;
  if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 60 || inputs.some(row => !row || typeof row !== 'object')) {
    fail('invalid_lines', 'Selecciona de 1 a 60 conceptos.');
  }
  const normal = inputLines(inputs.map((row, index) => ({
    id: 'line-' + (index + 1), serviceId: identity(row.catalogItemId), quantity: row.quantity,
    btu: row.btu, description: row.description,
  })));
  const guidance = guidedItems(data, normal, originalLines);
  const [pricingSettings, ...items] = await Promise.all([
    read('businessSettings/company-service-pricing-rules'), ...normal.map(line => read('services/' + line.serviceId)),
  ]);
  const classify = saleAccounts(read, accounts);
  return Promise.all(normal.map(async (line, index) => {
    const item = items[index];
    if (!item || item.active === false) fail('invalid_catalog_item', 'Selecciona un artículo activo del catálogo.');
    const kind = catalogKind(item);
    if (kind === 'product' && line.quantityMillis % 1000 &&
        (isPieceUnit(item.inventoryUnit) || !['material','consumable'].includes(item.inventoryUse)))
      fail('invalid_quantity', 'Este artículo se entrega por unidades enteras.');
    const capacity = catalogCapacity(item);
    if (capacity && line.btu && capacity !== line.btu) fail('invalid_capacity', 'La capacidad debe coincidir con el artículo seleccionado.');
    const btu = capacity || line.btu;
    const price = resolveServicePriceSnapshot({ service: { ...item, id: line.serviceId }, pricingSettings, btu, capturedAt: now });
    const unitCents = Math.round(price.unitPrice * 100);
    const listCents = lineMoney(unitCents, line.quantityMillis);
    const discountCents = Object.hasOwn(inputs[index], 'discountCents') ? inputs[index].discountCents : 0;
    if (!Number.isSafeInteger(discountCents) || discountCents < 0 || discountCents > listCents) {
      fail('invalid_discount', 'El descuento debe estar entre cero y el importe del renglón.');
    }
    const label = text(item.name || item.label, 400) || line.serviceId;
    const classification = await classify({ catalogItemId: line.serviceId, label, supplied: inputs[index].accountId });
    return {
      id: line.id, catalogItemId: line.serviceId, sku: text(item.sku, 220), kind, ...(kind === 'product' && item.inventoryUse ? {inventoryUse:item.inventoryUse} : {}), btu, label,
      ...(kind === 'product' && item.inventoryUnit ? { inventoryUnit:text(item.inventoryUnit,80) } : {}),
      description: line.description ?? (typeof item.description === 'string' ? item.description.trim().slice(0, 1000) : ''), quantity: line.quantityMillis / 1000,
      ...classification, unitCents, ...(discountCents ? { discountCents } : {}),
      totalCents: listCents - discountCents, pricingVersion: price.pricingVersion,
      ...(guidance[index] ? { guided: guidance[index] } : {}),
    };
  }));
}

function sumLines(lines) {
  const totalCents = lines.reduce((sum, line) => sum + line.totalCents, 0);
  if (!Number.isSafeInteger(totalCents) || totalCents < 0) fail('invalid_total', 'Revisa el total del documento.');
  return totalCents;
}

async function quoteFor({ data, read, now, today, canDiscount = false, originalLines = [] }) {
  // Replacing all lines must not let an unauthorized revision silently strip a discount.
  const discounted = line => Boolean(line?.discountCents);
  if (!canDiscount && (originalLines.some(discounted) || (Array.isArray(data.lines) && data.lines.some(discounted)))) {
    fail('permission-denied', 'Solo Finanzas o Dirección pueden crear o editar documentos con descuentos.', 403);
  }
  const [party, accounts] = await Promise.all([partySnapshot(read, data.customerId, data.propertyId), readAccounts(read)]);
  const lines = await catalogLines(read, data, accounts, now, originalLines);
  const quote = { ...party, ...documentDates(data, today), terms: text(data.terms), currency: 'AWG', lines, totalCents: sumLines(lines) };
  if (lines.some(discounted)) await validateDiscounts({ lines, date: quote.date, read });
  return { ...quote, quoteToken: createHash('sha256').update(JSON.stringify(quote)).digest('hex') };
}

// The quote and accounting use cents. Save the display mode for future edits
// only when it reproduces the exact confirmed amount, rounded once on the line.
function preserveDiscountMode(quote, data) {
  quote.lines = quote.lines.map((line, i) => {
    const bps = data.lines[i].discountBps;
    if (bps === undefined) return line;
    if (!Number.isSafeInteger(bps) || bps < 1 || bps > 10000 || !line.discountCents ||
        (BigInt(line.totalCents + line.discountCents) * BigInt(bps) + 5000n) / 10000n !== BigInt(line.discountCents))
      fail('invalid_discount', 'Review the percentage and line discount before saving.');
    return { ...line, discountBps: bps };
  });
}

async function nextNumber(read, prefix, date, series) {
  const year = date.slice(0, 4);
  // A dedicated series avoids colliding with numbers already issued outside DEMAC ERP.
  const counterPath = ROOT + '/counters/' + prefix + '-' + year;
  const previous = await read(counterPath);
  if (previous && (!Number.isSafeInteger(previous.last) || previous.last < 1 || previous.last >= 999999)) {
    fail('invalid_counter', 'La serie necesita revisión antes de emitir.', 409);
  }
  if ((!series && previous?.continuous) || (series && previous?.last > series.last) ||
      (previous?.shortLast !== undefined && (series?.shortLast === undefined || previous.continuous !== true ||
        !Number.isSafeInteger(previous.shortLast) || previous.shortLast < series.shortStart ||
        previous.shortLast !== series.shortLast - (series.last - previous.last))))
    fail('invalid_counter', 'The annual counter does not match the document series.', 409);
  if (series?.year) {
    const prior = series.year === year ? previous : await read(ROOT + '/counters/' + prefix + '-' + series.year);
    if (prior?.continuous !== true || prior.last !== series.last || prior.shortLast !== series.shortLast)
      fail('invalid_counter', 'The active document series needs review.', 409);
    if (series.shortLast !== undefined) {
      const id = prefix + '-' + series.shortLast;
      const issued = await read(documentPath(id));
      if (issued?.id !== id || issued.number !== id || issued.type !== (prefix === 'INV' ? 'invoice' : 'estimate') ||
          typeof issued.date !== 'string' || issued.date.slice(0, 4) !== series.year)
        fail('invalid_counter', 'The last issued document does not match the short series.', 409);
    }
  }
  const next = (series?.last ?? previous?.last ?? 0) + 1;
  if (series) {
    // Only live invoices and estimates have a continuous series. Keep advancing
    // its original guard in lockstep with the shorter customer-facing sequence.
    const shortLast = series.shortLast !== undefined ? series.shortLast + 1 :
      prefix === 'INV' ? series.shortStart : Math.max(series.shortStart, next);
    return { number: prefix + '-' + shortLast,
      counter: { path: counterPath, value: { last: next, continuous: true, shortLast } } };
  }
  const number = ['DEMAC', prefix, year, String(next).padStart(6, '0')].join('-');
  return { number, counter: { path: counterPath, value: { last: next } } };
}

async function issue({ read, readSeries, type, fields, actorId, now, sourceEstimate }) {
  if (type === 'invoice' && !fields.dueDate) {
    fields = { ...fields, dueDate: invoiceDueDate(fields.date, fields.terms) };
  }
  const prefix = type === 'invoice' ? 'INV' : 'EST';
  const series = await readSeries?.(prefix);
  const { number, counter } = await nextNumber(read, prefix, fields.date, series);
  const path = documentPath(number);
  if (await read(path)) fail('number_conflict', 'El número de documento ya está asignado.', 409);
  const receivedCents = fields.receivedCentsAtIssue ?? 0;
  const paymentState = type === 'invoice' && !fields.sourceAppointmentId
    ? { receivedCents, balanceCents: fields.totalCents - receivedCents } : {};
  const document = { ...fields, ...paymentState, id: number, number, type, status: 'issued', version: 1, createdBy: actorId, createdAt: now };
  const writes = [counter, { path, value: document }];
  if (series) writes.push({
    path: ROOT + '/counters/' + prefix,
    value: { start: series.start, startDate: series.startDate, shortYear: fields.date.slice(0, 4),
      last: counter.value.last, shortLast: counter.value.shortLast },
  });
  if (type === 'invoice') writes.push(await captureOnIssue({ invoice: document, read, actorId, now, sourceEstimate }));
  return { writes, result: { document } };
}

// Older approved estimates predate advances and have neither field.
function commercialBalance(document) {
  const { totalCents } = document;
  let { receivedCents, balanceCents } = document;
  if (document.type === 'estimate' && receivedCents === undefined && balanceCents === undefined) {
    receivedCents = 0;
    balanceCents = totalCents;
  }
  if (document.adjustments) return { receivedCents, balanceCents: adjustmentBalance(document).balanceCents };
  if (!Number.isSafeInteger(totalCents) || !Number.isSafeInteger(receivedCents) || receivedCents < 0 ||
      !Number.isSafeInteger(balanceCents) || balanceCents < 0 || balanceCents !== totalCents - receivedCents) {
    fail('payment_balance', 'Revisa los cobros y el saldo pendiente del documento.', 409);
  }
  return { receivedCents, balanceCents };
}

// Only standalone invoices without later business events are eligible. An original
// starts at version 1. Payments and corrections advance version independently.
function standaloneInvoice(invoice) {
  return invoice?.type === 'invoice' && invoice.status === 'issued' && invoice.number === invoice.id &&
    Number.isSafeInteger(invoice.version) && invoice.version > 0 &&
    invoice.version === (invoice.revisionCount ?? 0) + 1 &&
    !invoice.sourceEstimateId && !invoice.sourceAppointmentId && !invoice.appointmentId && !invoice.source &&
    !invoice.adjustments && !invoice.creditedCents && !invoice.refundedCents && !invoice.refundDueCents &&
    !invoice.receivedCentsAtIssue && !invoice.receiptsAtIssue && !invoice.paymentWarning &&
    invoice.receivedCents === 0 && invoice.balanceCents === invoice.totalCents;
}

async function reviseInvoice({ data, actorId, now, today, read, canDiscount, hasInvoiceActivity }) {
  const invoiceId = identity(data.invoiceId);
  const path = documentPath(invoiceId);
  const original = await read(path);
  if (!original || original.id !== invoiceId || original.type !== 'invoice')
    fail('invoice_missing', 'Choose an issued invoice.', 404);
  if (!Number.isSafeInteger(data.expectedVersion) || original.version !== data.expectedVersion)
    fail('version_conflict', 'This invoice changed. Refresh it before editing.', 409);
  if (!standaloneInvoice(original) || !hasInvoiceActivity || await hasInvoiceActivity(original))
    fail('invalid_transition', 'This invoice is linked or has later activity. Review the original transaction with Finance.', 409);
  if (data.date !== original.date || data.customerId !== original.customerId || (data.propertyId || '') !== original.propertyId)
    fail('invoice_identity', 'Keep the original customer, property and issue date.');
  const { quoteToken, ...quote } = await quoteFor({ data, read, now, today, canDiscount, originalLines: original.lines });
  if (data.quoteToken !== quoteToken) fail('quote_changed', 'Review the updated amounts before saving.', 409);
  preserveDiscountMode(quote, data);
  if (quote.customerName !== original.customerName || quote.propertyName !== original.propertyName)
    fail('invoice_identity', 'The billing details have changed. Check the original invoice with Finance.', 409);
  const revisionPath = path + '/revisions/' + original.version;
  if (await read(revisionPath)) fail('revision_conflict', 'Review the invoice history.', 409);
  const version = original.version + 1;
  // Old reservations and Finance forms reference line IDs, not just the document
  // number. Never let a stale command act on the replacement at that position.
  const lines = quote.lines.map(line => {
    const previous = original.lines.find(row => row.catalogItemId === line.catalogItemId);
    if (previous && (previous.accountId !== line.accountId || previous.kind !== line.kind ||
        previous.inventoryUnit !== line.inventoryUnit))
      fail('item_account_conflict', 'The item classification changed. Check the original invoice with Finance.', 409);
    return { ...line, id: 'v' + version + '-' + line.id };
  });
  const document = { ...original, ...quote, lines, version, revisionCount: version - 1,
    dueDate: quote.dueDate || invoiceDueDate(quote.date, quote.terms), balanceCents: quote.totalCents,
    updatedAt: now, updatedBy: actorId };
  const allocation = await reviseAllocation({ original, invoice: document, read, actorId, now });
  return { writes: [{ path: revisionPath, value: original }, { path, value: document }, ...allocation], result: { document } };
}

async function estimateTransition({ action, data, actorId, now, today, read, readSeries, canDiscount }) {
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
    const { quoteToken, ...quote } = await quoteFor({ data, read, now, today, canDiscount, originalLines: estimate.lines });
    if (data.quoteToken !== quoteToken) fail('quote_changed', 'Revisa los importes y las cuentas antes de guardar la revisión.', 409);
    preserveDiscountMode(quote, data);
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
    const document = { ...estimate, version: estimate.version + 1, status: 'approved', approvalReference, approvedAt: now, approvedBy: actorId,
      receivedCents: 0, balanceCents: estimate.totalCents };
    const writes = [{ path, value: document }];
    if (document.lines.some(line => line.discountCents)) {
      writes.push(await captureDiscountApproval({ estimate: document, read, actorId, now }));
    }
    return { writes, result: { document } };
  }
  if (estimate.status !== 'approved' || estimate.invoiceId || !estimate.approvalReference) fail('invalid_transition', 'Solo se puede convertir una vez un estimate aprobado.', 409);
  const dates = documentDates(data, today);
  if (dates.date < estimate.date) fail('invalid_date', 'La factura debe tener fecha igual o posterior al estimate.');
  const { customerId, customerName, propertyId, propertyName, currency, terms, totalCents } = estimate;
  // Recheck active parties, retaining the agreed names, prices and quantities.
  await partySnapshot(read, customerId, propertyId);
  // Earlier proposals allowed manual classification. Only the new invoice
  // receives Finance's current classification for those unversioned lines.
  let lines = estimate.lines;
  if (!Array.isArray(lines) || !lines.length || lines.length > 60) fail('invalid_lines', 'Review the approved estimate.', 409);
  const legacy = line => line.incomeMappingVersion === undefined;
  for (const line of lines) {
    if (!line || typeof line !== 'object' || (!legacy(line) && (
        !Number.isSafeInteger(line.incomeMappingVersion) || line.incomeMappingVersion < 1 ||
        line.account?.type !== 'income' || !line.accountId || line.account.id !== line.accountId))) {
      fail('invalid_lines', 'Review the saved income account on the approved estimate.', 409);
    }
  }
  if (lines.some(legacy)) {
    const classify = saleAccounts(read, await readAccounts(read));
    lines = await Promise.all(lines.map(async line => !legacy(line) ? line : {
      ...line, ...await classify({ catalogItemId: identity(line.catalogItemId), label: text(line.label, 1000) }),
    }));
  }
  // One bidirectional link applies all earlier advances. The original receipts keep
  // their business dates, numbers, estimate IDs and methods, including on retries.
  const { receivedCents } = commercialBalance(estimate);
  const planned = await issue({ read, readSeries, type: 'invoice', actorId, now, sourceEstimate: estimate, fields: {
    ...dates, customerId, customerName, propertyId, propertyName, currency, terms, lines, totalCents,
    receivedCentsAtIssue: receivedCents,
    sourceEstimateId: estimate.id, sourceEstimateVersion: estimate.version, approvalReference: estimate.approvalReference,
  } });
  planned.writes.push({ path, value: { ...estimate, status: 'converted', version: estimate.version + 1, invoiceId: planned.result.document.id, convertedAt: now, convertedBy: actorId } });
  return planned;
}

async function issueAppointment({ data, actorId, now, today, read, readSeries, readAppointmentForInvoice }) {
  const appointmentId = identity(data.appointmentId);
  const claimPath = ROOT + '/appointmentInvoices/' + appointmentId;
  if (await read(claimPath)) fail('appointment_already_invoiced', 'Esta cita ya tiene una factura.', 409);
  if (!Number.isSafeInteger(data.expectedChargeVersion) || data.expectedChargeVersion <= 0) fail('invalid_version', 'Actualiza el cierre de la cita.');
  const [closure, accounts] = await Promise.all([readAppointmentForInvoice(appointmentId, data.expectedChargeVersion), readAccounts(read)]);
  if (closure.appointmentId !== appointmentId || closure.chargeVersion !== data.expectedChargeVersion || !Array.isArray(closure.lines) ||
      !closure.lines.length || closure.lines.length > 60) fail('invalid_closure', 'El cierre de la cita requiere revisión.', 409);
  const classify = saleAccounts(read, accounts);
  const classifications = data.lineAccounts;
  const byLine = new Map();
  if (classifications !== undefined) {
    if (!Array.isArray(classifications) || classifications.length !== closure.lines.length)
      fail('invalid_lines', 'Review the appointment lines.');
    for (const row of classifications) byLine.set(identity(row?.lineId), identity(row?.accountId));
    if (byLine.size !== classifications.length) fail('invalid_lines', 'Duplicate appointment line.');
  }
  const party = await partySnapshot(read, closure.customerId, closure.propertyId);
  const lines = await Promise.all(closure.lines.map(async source => {
    const catalogItemId = source.catalogItemId ? identity(source.catalogItemId) : '';
    const lineId = identity(source.id);
    const item = catalogItemId ? await read('services/' + catalogItemId) : null;
    const nativeService = !catalogItemId && source.kind === 'service' && isServicePreset(source.presetId);
    if ((!item && !nativeService) || (byLine.size && !byLine.has(lineId))) fail('invalid_closure', 'Review the appointment line and its catalog item.', 409);
    const [line] = inputLines([{ id: lineId, quantity: source.quantity }]);
    const kind = nativeService ? 'service' : catalogKind(item);
    if ((kind === 'product' && line.quantityMillis % 1000 && (isPieceUnit(item?.inventoryUnit) ||
        !['material','consumable'].includes(item?.inventoryUse))) || source.totalCents !== lineMoney(source.unitCents, line.quantityMillis)) {
      fail('invalid_closure', 'Las cantidades o importes de la cita requieren revisión.', 409);
    }
    const label = text(source.label || item?.name || source.presetId, 1000);
    const classification = await classify({ catalogItemId, presetId: source.presetId, label, supplied: byLine.get(lineId) });
    return {
      id: lineId, catalogItemId, sku: text(item?.sku, 220), kind, ...(kind === 'product' && item?.inventoryUse ? {inventoryUse:item.inventoryUse} : {}), presetId: nativeService ? source.presetId : '', label,
      ...(kind === 'product' && item?.inventoryUnit ? {inventoryUnit:text(item.inventoryUnit,80)} : {}),
      description: text(source.description, 1000), quantity: line.quantityMillis / 1000, ...classification,
      unitCents: source.unitCents, totalCents: source.totalCents, pricingVersion: source.pricingVersion || 'appointment-closing',
    };
  }));
  if (sumLines(lines) !== closure.totalCents || !Array.isArray(closure.receipts) || !Number.isSafeInteger(closure.receivedCents) ||
      closure.receivedCents < 0 || new Set(lines.map(row => row.id)).size !== lines.length) fail('invalid_closure', 'El cierre de la cita no coincide con la factura.', 409);
  const planned = await issue({ read, readSeries, type: 'invoice', actorId, now, fields: {
    ...party, ...documentDates(data, today), terms: text(data.terms), currency: 'AWG', lines, totalCents: closure.totalCents,
    sourceAppointmentId: appointmentId, sourceChargeVersion: closure.chargeVersion, receiptsAtIssue: closure.receipts, receivedCentsAtIssue: closure.receivedCents,
  } });
  planned.writes.push({ path: claimPath, value: { invoiceId: planned.result.document.id, sourceChargeVersion: closure.chargeVersion } });
  return planned;
}

async function recordCommercialPayment({ action, data, actorId, now, read }) {
  const advance = action === 'record_estimate_payment';
  const link = advance ? 'estimateId' : 'invoiceId';
  const documentId = identity(data[link]);
  const path = documentPath(documentId);
  const requestId = identity(data.requestId);
  const receiptId = 'demac-commercial-' + createHash('sha256').update(JSON.stringify([actorId, requestId])).digest('hex');
  const receiptPath = 'payments/' + receiptId;
  const [sale, priorReceipt] = await Promise.all([read(path), read(receiptPath)]);
  if (advance) {
    if (!sale || sale.id !== documentId || sale.type !== 'estimate' || sale.status !== 'approved' ||
        sale.invoiceId || !sale.approvalReference) {
      fail('invalid_transition', 'Registra anticipos solo en un estimate aprobado y sin convertir.', 409);
    }
  } else if (!sale || sale.id !== documentId || sale.type !== 'invoice' || sale.status !== 'issued') {
    fail('invoice_missing', 'Selecciona una factura emitida.', 404);
  }
  if (sale.sourceAppointmentId) fail('use_appointment_receipts', 'Registra el pago desde la cita vinculada.', 409);
  if (!Number.isSafeInteger(data.expectedVersion) || data.expectedVersion !== sale.version || priorReceipt) {
    fail('version_conflict', 'Actualiza el documento antes de continuar.', 409);
  }
  businessDate(data.receivedDate);
  const payment = paymentInput({ amount: data.amount, method: data.method, reference: data.reference, receivedDate: data.receivedDate }, new Date(now));
  const { receivedCents, balanceCents } = commercialBalance(sale);
  if (payment.amountCents > balanceCents) {
    fail('payment_balance', 'El cobro supera el saldo pendiente del documento.', 409);
  }
  if (!advance && sale.adjustments) await verifyPostedAdjustments(sale, read);
  const { number, counter } = await nextNumber(read, 'PAY', payment.receivedDate);
  // A separate uniqueness claim protects the sequence even if its counter is lost.
  // The canonical payment ID remains bound to actor and command, not to a number.
  const numberPath = ROOT + '/paymentNumbers/' + number;
  if (await read(numberPath)) fail('number_conflict', 'El número de recibo ya está asignado.', 409);
  const receipt = { id: receiptId, number, [link]: documentId, source: 'demac-commercial', currency: 'AWG',
    customerId: sale.customerId, customerName: sale.customerName, propertyId: sale.propertyId, createdBy: actorId, createdAt: now,
    ...payment, amount: { amount: payment.amountCents / 100, currency: 'AWG' }, status: 'recorded', verificationStatus: 'office_recorded' };
  const document = { ...sale, receivedCents: receivedCents + receipt.amountCents,
    balanceCents: balanceCents - receipt.amountCents, version: sale.version + 1 };
  return { writes: [counter, { path: numberPath, value: { receiptId } }, { path: receiptPath, value: receipt },
    { path, value: document }], result: { document, receipt } };
}

// Called inside the API's authenticated transaction. The caller also writes its request receipt
// and immutable actor audit in that transaction. Returns a plan, with no external side effects.
async function planCommercialDocument({ action, data, actorId, now, read, readSeries, readAppointmentForInvoice, canDiscount = false, hasInvoiceActivity }) {
  identity(actorId);
  const instant = new Date(now);
  const captured = instant.toISOString();
  const today = arubaDate(instant);
  const context = { action, data, actorId, now: captured, today, read, readSeries, readAppointmentForInvoice, canDiscount };
  if (action === 'update_invoice') return reviseInvoice({ ...context, hasInvoiceActivity });
  if (['update_estimate', 'approve_estimate', 'convert_estimate'].includes(action)) return estimateTransition(context);
  if (action === 'record_invoice_payment' || action === 'record_estimate_payment') return recordCommercialPayment(context);
  if (action === 'issue_credit_note' || action === 'record_invoice_refund')
    return planInvoiceAdjustment({ ...context, nextNumber, identity, text });
  if (action === 'create_appointment_invoice') return issueAppointment(context);
  if (!['quote_document', 'create_estimate', 'create_invoice'].includes(action)) fail('unknown_action', 'Acción comercial desconocida.');
  const { quoteToken, ...quote } = await quoteFor(context);
  if (action === 'quote_document') return { writes: [], result: { quote: { ...quote, quoteToken } } };
  if (data.quoteToken !== quoteToken) fail('quote_changed', 'Vuelve a revisar los importes y las cuentas antes de emitir.', 409);
  preserveDiscountMode(quote, data);
  return issue({ read, readSeries, type: action === 'create_estimate' ? 'estimate' : 'invoice', actorId, now: captured, fields: quote });
}

module.exports = { planCommercialDocument, isServicePreset, standaloneInvoice };
