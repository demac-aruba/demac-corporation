'use strict';

const { FieldPath } = require('firebase-admin/firestore');
const { readParams, encodeCursor } = require('./commercialAccountantReport');
const { arubaDate } = require('./commercialSalesTax');
const { productBalanceMap, materialBalanceMap, LEGACY_UNASSIGNED_LOCATION_ID } = require('./inventoryAuthority');
const { validPhysicalQuantity } = require('./inventoryReplenishmentValuation');
const { isPieceUnit, isMeterUnit } = require('./inventoryUnits');
const { countRolls } = require('./inventoryRolls');

const sources = {
  invoices: ['documents'],
  stock: ['commercialProductStock', 'warehouseInventory', 'inventoryTransfers'],
};
function verify(valid, message) {
  if (!valid) throw Object.assign(Error(message || 'Una identidad o un saldo de apertura requiere revisión.'),
    { code:'report_reconciliation', status:409 });
}
function key(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 180 && id.trim() === id &&
    !/[\/\\\u0000-\u001f\u007f]/.test(id) && id !== '.' && id !== '..';
}

// Use posted balances and independently reconcile all receipt pages. The appointment
// charge authority owns later payments on invoices issued from an appointment.
async function receivable(db, tx, root, doc, invoicePayments) {
  const invoice = doc.data();
  verify(key(doc.id) && invoice.number === doc.id && invoice.id === doc.id && key(invoice.customerId) &&
    invoice.currency === 'AWG' && invoice.type === 'invoice' && invoice.status === 'issued' &&
    Number.isSafeInteger(invoice.totalCents) && invoice.totalCents >= 0 &&
    Array.isArray(invoice.lines) && invoice.lines.length && invoice.lines.every(line =>
      Number.isSafeInteger(line.totalCents) && line.totalCents >= 0) &&
    invoice.lines.reduce((sum, line) => sum + line.totalCents, 0) === invoice.totalCents);
  if (invoice.sourceAppointmentId) {
    verify(key(invoice.sourceAppointmentId));
    const claim = await tx.get(root.collection('appointmentInvoices').doc(invoice.sourceAppointmentId));
    verify(claim.data()?.invoiceId === invoice.id, 'Revisa el vínculo entre la cita y su factura.');
  }
  const seen = new Set();
  let cursor = null, summary, received = 0;
  do {
    const page = await invoicePayments(db, tx, invoice, { cursor, limit:50 });
    summary = page.paymentSummary;
    for (const payment of page.receipts) {
      verify(key(payment.id) && !seen.has(payment.id));
      seen.add(payment.id);
      if (payment.status === 'recorded') received += payment.amountCents;
    }
    cursor = page.nextCursor;
    verify(!cursor || (page.receipts.length && seen.size < 1000), 'Revisa el historial extenso de esta factura antes del corte.');
  } while (cursor);
  const amount = summary.balanceCents - (summary.refundDueCents ?? 0);
  verify(Number.isSafeInteger(received) && summary.receivedCents === received &&
    Number.isSafeInteger(amount) &&
    amount === (invoice.totalCents - (summary.creditedCents ?? 0)) - (received - (summary.refundedCents ?? 0)),
    'Los pagos registrados y el saldo de la factura requieren conciliación.');
  return amount ? [{ kind:'factura', id:doc.id, owner:invoice.customerId, unit:'AWG', amount }] : [];
}

// A balance is a read of one authorized snapshot. Never merge customers by
// address or phone or use a stale CRM balance as a substitute for invoices.
// Bound each query and concurrency even when a customer has many visits.
async function readCustomerBalance({ db, tx, root, data, invoicePayments }) {
  const customerId = data?.customerId;
  if (!key(customerId) || Object.keys(data).some(k => k !== 'customerId'))
    throw Object.assign(Error('Select one customer.'), { code:'invalid-argument' });
  const customer = (await tx.get(db.collection('clients').doc(customerId))).data();
  if (!customer) throw Object.assign(Error('Customer not found.'), { code:'not-found' });
  verify(customer.id === undefined || customer.id === customerId, 'Check the customer record.');

  const maxInvoices = 250;
  let remainingReceipts = 2500;
  const tooLarge = () => { throw Object.assign(Error('This history exceeds the CRM review limit.'), { code:'resource-exhausted' }); };
  const readPayments = async (...args) => {
    const result = await invoicePayments(...args);
    remainingReceipts -= result.receipts.length;
    if (remainingReceipts < 0) tooLarge();
    return result;
  };
  let amountDueCents = 0, refundDueCents = 0;
  let cursor;
  const seen = new Set();
  const query = root.collection('documents').where('customerId', '==', customerId)
    .where('type', '==', 'invoice').orderBy('__name__', 'asc');
  do {
    const count = Math.min(20, maxInvoices - seen.size);
    const next = query.limit(count + 1);
    const page = await tx.get(cursor ? next.startAfter(cursor) : next);
    if (seen.size + page.docs.length > maxInvoices) tooLarge();
    const batch = page.docs.slice(0, count);
    for (const doc of batch) {
      verify(!seen.has(doc.id) && doc.data()?.customerId === customerId, 'Check the invoice customer.');
      seen.add(doc.id);
    }
    for (let i = 0; i < batch.length; i += 8) {
      const results = await Promise.all(batch.slice(i, i + 8).map(doc => receivable(db, tx, root, doc, readPayments)));
      for (const row of results.flat()) {
        if (row.amount > 0) amountDueCents += row.amount;
        else refundDueCents -= row.amount;
        verify(Number.isSafeInteger(amountDueCents) && Number.isSafeInteger(refundDueCents));
      }
    }
    cursor = page.docs.length > count ? batch.at(-1).id : null;
  } while (cursor);
  return { customerId, invoiceCount:seen.size, amountDueCents, refundDueCents };
}

function stockPositions(id, product, record, catalog) {
  verify(key(id) && (!product || (catalog?.itemType === 'Producto' &&
    (!record.productId || record.productId === id) &&
    (!record.inventoryUse || record.inventoryUse === (catalog.inventoryUse || 'equipment')))),
    'Revisa el vínculo del producto con el catálogo antes del corte.');
  const unit = (product ? catalog.inventoryUnit : record.unit) || 'unit';
  verify(typeof unit === 'string' && unit.length <= 80 && !!unit.trim() && !/[\u0000-\u001f]/.test(unit));
  const use = product ? catalog.inventoryUse || 'equipment' : 'consumable';
  function scaled(value) {
    verify(typeof value === 'number' && validPhysicalQuantity(value, use) &&
      (!isPieceUnit(unit) || Number.isInteger(value)), 'Revisa las cantidades y unidades del inventario.');
    return Math.round(value * 1000);
  }
  const raw = product ? record.balances || record.stockByLocation : record.stockByLocation || record.balances;
  const balances = product ? productBalanceMap(record, use) : materialBalanceMap(record);
  if (raw != null) {
    verify(typeof raw === 'object' && !Array.isArray(raw));
    for (const [location, balance] of Object.entries(raw)) {
      verify(key(location) && Object.hasOwn(balances, location) && balance &&
        scaled(balance.onHand) === scaled(balances[location].onHand) &&
        scaled(balance.reserved ?? 0) <= scaled(balance.onHand));
    }
  }
  if (record.rolls !== undefined || record.inTransitRollCount) {
    const rolls = record.rolls === undefined ? [] : record.rolls;
    verify(product && use === 'material' && isMeterUnit(unit) && Array.isArray(rolls) &&
      rolls.length <= 1000 && rolls.every(r => r && key(r.locationId) && Object.hasOwn(balances, r.locationId)));
    const stock = { ...record, balances, rolls };
    for (const locationId of new Set(rolls.map(r => r.locationId))) {
      try {
        countRolls({ stock, locationId, onHand:balances[locationId].onHand });
      } catch {
        verify(false, 'Revisa los rollos identificados y sus reservas antes del corte.');
      }
    }
    verify(Number.isSafeInteger(record.inTransitRollCount ?? 0) && (record.inTransitRollCount ?? 0) >= 0 &&
      rolls.length + (record.inTransitRollCount ?? 0) <= 1000);
  }
  let total = 0, reserved = 0;
  const rows = [];
  for (const [owner, balance] of Object.entries(balances)) {
    const amount = scaled(balance.onHand);
    total += amount;
    reserved += scaled(balance.reserved);
    if (amount) rows.push({ kind: product ? 'producto' : 'insumo', id, owner, unit:unit.trim(), amount });
  }
  // These fields are rollups of the locations. Do not import them as extra units.
  verify(Number.isSafeInteger(total) && Number.isSafeInteger(reserved));
  if (product) {
    if (record.onHand != null) verify(scaled(record.onHand) === total);
    if (record.reserved != null) verify(scaled(record.reserved) === reserved);
  } else if (record.quantity != null) {
    verify(scaled(record.quantity) === scaled(balances['WH-MAIN']?.onHand ?? 0));
  }
  return rows;
}

async function readOpeningReview({db, root, data, invoicePayments}) {
  const scope = typeof data.scope === 'string' ? data.scope : '';
  const prefix = 'opening-v1-' + scope + ':';
  if (!Object.hasOwn(sources, scope) ||
    Object.keys(data).some(k => !['scope','limit','cursor'].includes(k)) ||
    (data.cursor != null && (typeof data.cursor !== 'string' || !data.cursor.startsWith(prefix)))) {
    throw Object.assign(Error('Selecciona una revisión de cartera o de inventario.'), {code:'invalid-argument'});
  }
  const today = arubaDate();
  const params = { from:today, to:today, limit:data.limit, cursor:data.cursor?.slice(prefix.length) };
  const stages = sources[scope].length;
  const {stage, limit, after, readTime} = readParams(params, Date.now(), stages);
  const source = sources[scope][stage];
  const invoices = source === 'documents', transit = source === 'inventoryTransfers';
  let query = (invoices ? root : db).collection(source);
  if (invoices) query = query.where('type','==','invoice');
  if (transit) query = query.where('status','==','in_transit');
  query = query.orderBy(FieldPath.documentId());
  if (after) {
    verify(after[0] === source && key(after[1]));
    query = query.startAfter(after[1]);
  }
  const count = Math.min(limit, invoices ? 12 : 30);
  try {
    return await db.runTransaction(async tx => {
      const page = await tx.get(query.limit(count + 1));
      const docs = page.docs.slice(0, count), time = readTime || page.readTime;
      const rows = [], warnings = [];
      for (const doc of docs) {
        if (transit) {
          warnings.push('Despacho todavía en tránsito · ' + doc.id);
        } else if (invoices) {
          rows.push(...await receivable(db, tx, root, doc, invoicePayments));
        } else {
          const product = source === 'commercialProductStock';
          const catalog = product ? (await tx.get(db.collection('services').doc(doc.id))).data() : null;
          const records = stockPositions(doc.id, product, doc.data(), catalog);
          if (doc.data().inTransitRollCount) warnings.push('Rollos en tránsito · ' + doc.id);
          if (records.some(row => row.owner === LEGACY_UNASSIGNED_LOCATION_ID))
            warnings.push('Artículo sin ubicación confirmada · ' + doc.id);
          rows.push(...records);
        }
      }
      const more = page.size > count;
      const cursor = encodeCursor(params, more ? stage : stage + 1, time,
        more ? [source, docs.at(-1).id] : null, stages);
      return { scope, rows, warnings, asOf:time.toDate().toISOString(), nextCursor:cursor ? prefix + cursor : null };
    }, readTime ? {readOnly:true, readTime} : {readOnly:true});
  } catch (e) {
    if (readTime && [9,11].includes(e.code)) {
      throw Object.assign(Error('El corte de lectura venció. Consulta los saldos nuevamente.'), {code:'report_expired', status:409});
    }
    throw e;
  }
}

module.exports = { readOpeningReview, readCustomerBalance, receivable, stockPositions };
