'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { isPieceUnit } = require('./inventoryUnits');
const { arubaDate } = require('./commercialSalesTax');

const ROOT = 'commercialWorkspaces/DEMAC';
const methods = new Set(['cash', 'transfer', 'pos', 'suave']);
const cents = n => Number.isSafeInteger(n) && n > 0;
const refKey = value => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

function fail(code, message, status = 409) {
  throw Object.assign(new Error(message), { code, status });
}
function reconcile(valid) {
  if (!valid) fail('failed-precondition', 'El historial de ajustes y el saldo de la factura requieren conciliación.');
}

// A note lowers the sale and never changes receipts. A refund spends an existing
// customer credit. Positive receivables and amounts owed to the customer are disjoint.
function balances(total, received, creditedCents, refundedCents) {
  const net = (total - creditedCents) - (received - refundedCents);
  return { creditedCents, refundedCents, balanceCents: Math.max(net, 0), refundDueCents: Math.max(-net, 0) };
}

function validReturn(line, quantity) {
  if (typeof quantity !== 'number') return false;
  const units = Math.round(quantity * 1000);
  const fractional = ['material', 'consumable'].includes(line.inventoryUse) && !isPieceUnit(line.inventoryUnit);
  return line.kind === 'product' && Number.isSafeInteger(units) && units > 0 && units / 1000 === quantity &&
    (fractional || Number.isInteger(quantity)) && quantity <= line.quantity;
}

function review(invoice) {
  const { totalCents, receivedCents, adjustments = [] } = invoice;
  reconcile(invoice.type === 'invoice' && !invoice.sourceAppointmentId && invoice.currency === 'AWG' &&
    invoice.status === 'issued' && invoice.number === invoice.id && Array.isArray(adjustments) &&
    Number.isSafeInteger(totalCents) && totalCents >= 0 && Number.isSafeInteger(receivedCents) &&
    receivedCents >= 0 && receivedCents <= totalCents && Array.isArray(invoice.lines) && invoice.lines.length);
  const byId = new Map(invoice.lines.map(line => [line.id, line]));
  const remaining = new Map(invoice.lines.map(line => [line.id, line.totalCents]));
  reconcile(byId.size === invoice.lines.length && invoice.lines.every(line =>
    Number.isSafeInteger(line.totalCents) && line.totalCents >= 0 && line.account?.type === 'income' &&
    line.account.id === line.accountId) && invoice.lines.reduce((n, line) => n + line.totalCents, 0) === totalCents);
  let credited = 0, refunded = 0, lastReceived = 0, lastDate = invoice.date;
  const ids = new Set(), references = new Set(), returnIds = new Set(), returned = new Map();
  for (const event of adjustments) {
    reconcile(event && event.invoiceId === invoice.id && event.customerId === invoice.customerId &&
      event.currency === 'AWG' && event.id === event.number && typeof event.id === 'string' &&
      /^DEMAC-(CN|REF)-[0-9]{4}-[0-9]{6}$/.test(event.id) &&
      typeof event.date === 'string' && event.id.startsWith('DEMAC-' + (event.type === 'credit_note' ? 'CN-' : 'REF-') + event.date?.slice(0, 4) + '-') &&
      !ids.has(event.id) && cents(event.amountCents) && event.createdBy && event.reason &&
      typeof event.reference === 'string' && !!event.reference.trim() && Number.isFinite(Date.parse(event.createdAt)) &&
      event.date === arubaDate(new Date(event.createdAt)) && event.date >= lastDate &&
      Number.isSafeInteger(event.receivedCentsAtPosting) && event.receivedCentsAtPosting >= lastReceived &&
      event.receivedCentsAtPosting <= receivedCents && event.receivedCentsAtPosting <= Math.max(lastReceived, totalCents - credited));
    const key = event.type + '/' + refKey(event.reference);
    reconcile(!references.has(key));
    references.add(key);
    ids.add(event.id);
    lastReceived = event.receivedCentsAtPosting;
    lastDate = event.date;
    if (event.type === 'credit_note') {
      reconcile(Array.isArray(event.lines) && event.lines.length && event.lines.length <= byId.size);
      const seen = new Set();
      let sum = 0;
      for (const item of event.lines) {
        reconcile(item && byId.has(item.lineId) && !seen.has(item.lineId) && cents(item.amountCents) &&
          item.amountCents <= remaining.get(item.lineId) && isDeepStrictEqual(item.account, byId.get(item.lineId).account));
        if (item.returnMovementId !== undefined || item.returnedQuantity !== undefined) {
          const line = byId.get(item.lineId);
          reconcile(typeof item.returnMovementId === 'string' && /^[A-Za-z0-9_-]{1,180}$/.test(item.returnMovementId) &&
            !returnIds.has(item.returnMovementId) &&
            validReturn(line, item.returnedQuantity));
          const total = (returned.get(item.lineId) || 0) + Math.round(item.returnedQuantity * 1000);
          reconcile(total <= Math.round(line.quantity * 1000));
          returned.set(item.lineId, total);
          returnIds.add(item.returnMovementId);
        }
        remaining.set(item.lineId, remaining.get(item.lineId) - item.amountCents);
        seen.add(item.lineId);
        sum += item.amountCents;
      }
      reconcile(sum === event.amountCents);
      credited += sum;
    } else {
      reconcile(event.type === 'refund' && methods.has(event.method) && !event.lines &&
        event.amountCents <= balances(totalCents, lastReceived, credited, refunded).refundDueCents);
      refunded += event.amountCents;
    }
  }
  const summary = balances(totalCents, receivedCents, credited, refunded);
  reconcile(receivedCents <= Math.max(lastReceived, totalCents - credited) &&
    Object.entries(summary).every(([field, amount]) =>
      invoice[field] === amount || (!adjustments.length && field !== 'balanceCents' && invoice[field] === undefined)));
  return { remaining, summary, references, returnIds, returned };
}

function adjustmentBalance(invoice) {
  return review(invoice).summary;
}

// The physical movement proves receipt and inspection. Its private valuation
// identifies the corresponding reversal. Neither document alone is sufficient.
async function returnQuantity(read, invoice, line, delivery, id, postedAt) {
  const [event, movement] = await Promise.all([
    read(ROOT + '/stockReplenishmentEvents/' + id), read('inventoryMovements/' + id),
  ]);
  const fields = ['type', 'itemKind', 'itemId', 'quantity', 'destinationLocationId', 'occurredAt',
    'originalSaleId', 'originalMovementId'];
  if (delivery?.status !== 'delivered' || !delivery.movementId || delivery.productId !== line.catalogItemId ||
      delivery.lineId !== line.id || delivery.invoiceId !== invoice.id ||
      delivery.customerId !== invoice.customerId || delivery.quantity !== line.quantity ||
      event?.movementId !== id || event.type !== 'customer_return' || movement?.id !== id ||
      movement.inspected !== true || fields.some(key => event[key] !== movement[key]) ||
      event.itemKind !== 'product' || event.itemId !== line.catalogItemId ||
      event.originalMovementId !== delivery.movementId || event.originalSaleId !== invoice.id ||
      !Number.isFinite(Date.parse(event.occurredAt)) || event.date !== arubaDate(new Date(event.occurredAt)) ||
      event.date < invoice.date || Date.parse(event.occurredAt) > Date.parse(postedAt) ||
      event.destinationLocationId !== 'WH-MAIN' || !validReturn(line, event.quantity)) return null;
  return event.quantity;
}

// A subsequent mutation must not compound a mismatch between the numbered
// event used by Accounting and the invoice projection used for collections.
async function verifyPostedAdjustments(invoice, read) {
  const events = invoice.adjustments || [];
  for (let i = 0; i < events.length; i += 20) {
    await Promise.all(events.slice(i, i + 20).map(async event => {
      const saved = await read(ROOT + '/adjustments/' + event.id);
      reconcile(isDeepStrictEqual(saved, event));
      for (const item of event.lines || []) {
        if (!item.returnMovementId) continue;
        reconcile(/^[a-zA-Z0-9_-]{1,180}$/.test(item.lineId));
        const line = invoice.lines.find(l => l.id === item.lineId);
        const delivery = await read(ROOT + '/documents/' + invoice.id + '/fulfillments/' + item.lineId);
        const quantity = await returnQuantity(read, invoice, line, delivery, item.returnMovementId, event.createdAt);
        reconcile(quantity === item.returnedQuantity);
      }
    }));
  }
}

function fullyCredited(invoice, line) {
  return !!invoice.adjustments && line.totalCents > 0 && review(invoice).remaining.get(line.id) === 0;
}

async function planInvoiceAdjustment({ data, read, actorId, now, today, action, canDiscount, nextNumber, identity, text }) {
  if (!canDiscount) fail('permission-denied', 'Solo Finanzas o Dirección pueden registrar ajustes.', 403);
  const credit = action === 'issue_credit_note';
  const type = credit ? 'credit_note' : 'refund';
  const allowed = ['requestId', 'invoiceId', 'expectedVersion', 'reason', 'reference', 'amountCents',
    ...(credit ? ['lines'] : ['method', 'executed'])];
  if (Object.keys(data).some(field => !allowed.includes(field)) || !cents(data.amountCents))
    fail('adjustment_input', 'Revisa el importe y los datos del ajuste.', 400);
  const invoiceId = identity(data.invoiceId);
  const path = ROOT + '/documents/' + invoiceId;
  const invoice = await read(path);
  if (!invoice || invoice.type !== 'invoice' || invoice.status !== 'issued' || invoice.id !== invoiceId)
    fail('invoice_missing', 'Selecciona una factura emitida.', 404);
  if (invoice.sourceAppointmentId)
    fail('use_appointment_receipts', 'El saldo pertenece al cierre de la cita y requiere revisión por Finanzas.');
  if (!Number.isSafeInteger(data.expectedVersion) || data.expectedVersion !== invoice.version)
    fail('version_conflict', 'La factura cambió. Actualízala y revisa los importes antes de confirmar.');
  const reason = text(data.reason, 500), reference = text(data.reference, 180);
  if (!reason || !reference || /[\x00-\x1f\x7f]/.test(reference))
    fail('adjustment_evidence', 'Indica el motivo y una referencia única del comprobante.', 400);
  const { remaining, summary, references, returnIds, returned } = review(invoice);
  if (references.has(type + '/' + refKey(reference)))
    fail('adjustment_duplicate', 'Esta referencia ya figura en el historial de ajustes.');
  const details = {};
  let claim;
  if (credit) {
    if (!Array.isArray(data.lines) || !data.lines.length || data.lines.length > remaining.size)
      fail('credit_lines', 'Selecciona las líneas que se acreditarán.', 400);
    const seen = new Set();
    details.lines = data.lines.map(item => {
      const line = invoice.lines.find(row => row.id === item?.lineId);
      if (!line || seen.has(line.id) || !cents(item.amountCents) || item.amountCents > remaining.get(line.id))
        fail('credit_lines', 'Revisa las líneas y sus importes pendientes de acreditar.', 400);
      if (Object.keys(item).some(key => !['lineId', 'amountCents', 'returnMovementId'].includes(key)))
        fail('credit_lines', 'El importe y el movimiento son los únicos datos editables de la línea.', 400);
      const returnMovementId = item.returnMovementId !== undefined ? identity(item.returnMovementId) : '';
      if (returnMovementId && (line.kind !== 'product' || returnIds.has(returnMovementId)))
        fail('credit_return', 'La devolución ya está vinculada o no corresponde a un producto.');
      if (returnMovementId) returnIds.add(returnMovementId);
      seen.add(line.id);
      return { lineId: line.id, amountCents: item.amountCents, account: line.account,
        ...(returnMovementId ? { returnMovementId } : {}) };
    });
    if (details.lines.reduce((sum, line) => sum + line.amountCents, 0) !== data.amountCents)
      fail('credit_total', 'Revisa el total de la nota de crédito.', 400);
    // Reading these records in the same transaction serializes issuance against
    // reserve/deliver. The credit itself never releases stock or reverses a delivery.
    await Promise.all(invoice.lines.filter(line => seen.has(line.id) && line.kind === 'product').map(async line => {
      const delivery = await read(path + '/fulfillments/' + identity(line.id));
      if (delivery && (delivery.invoiceId !== invoice.id || delivery.lineId !== line.id ||
          !['released', 'delivered'].includes(delivery.status)))
        fail('credit_reservation', 'Resuelve la reserva pendiente de la línea antes de acreditarla.');
      const detail = details.lines.find(item => item.lineId === line.id);
      if (!detail.returnMovementId) return;
      const quantity = await returnQuantity(read, invoice, line, delivery, detail.returnMovementId, now);
      if (!quantity || (returned.get(line.id) || 0) + Math.round(quantity * 1000) > Math.round(line.quantity * 1000))
        fail('credit_return', 'Revisa la devolución física, su cantidad y la entrega original de esta línea.');
      // Expose only the confirmed quantity. The movement value stays in Finance.
      detail.returnedQuantity = quantity;
    }));
  } else {
    if (!methods.has(data.method) || data.executed !== true)
      fail('refund_evidence', 'Confirma un reembolso ya efectuado e indica el método.', 400);
    if (data.amountCents > summary.refundDueCents)
      fail('refund_balance', 'El importe supera el crédito disponible para reembolsar.');
    details.method = data.method;
    const hash = createHash('sha256').update(JSON.stringify([data.method, refKey(reference)])).digest('hex');
    claim = ROOT + '/refundReferences/' + hash;
    if (await read(claim)) fail('adjustment_duplicate', 'Este comprobante de reembolso ya fue registrado.');
  }
  await verifyPostedAdjustments(invoice, read);
  const { number, counter } = await nextNumber(read, credit ? 'CN' : 'REF', today);
  const eventPath = ROOT + '/adjustments/' + number;
  if (await read(eventPath)) fail('number_conflict', 'El número del ajuste ya está asignado.');
  const adjustment = { id: number, number, type, invoiceId, customerId: invoice.customerId,
    customerName: invoice.customerName, currency: 'AWG', date: today, createdBy: actorId, createdAt: now,
    amountCents: data.amountCents, receivedCentsAtPosting: invoice.receivedCents, reference, reason, ...details };
  const document = { ...invoice, adjustments: [...(invoice.adjustments || []), adjustment], version: invoice.version + 1,
    ...balances(invoice.totalCents, invoice.receivedCents, summary.creditedCents + (credit ? data.amountCents : 0),
      summary.refundedCents + (credit ? 0 : data.amountCents)) };
  adjustmentBalance(document);
  const result = { document, adjustment };
  // Leave room for Firestore field names and the existing command receipt.
  if (Buffer.byteLength(JSON.stringify(result)) > 750_000)
    fail('adjustment_limit', 'El historial supera el tamaño admitido. Solicita revisión a Finanzas.');
  const writes = [counter, { path: eventPath, value: adjustment }, { path, value: document }];
  if (claim) writes.push({ path: claim, value: { invoiceId, adjustmentId: number } });
  return { writes, result };
}

module.exports = { adjustmentBalance, fullyCredited, planInvoiceAdjustment, verifyPostedAdjustments };
