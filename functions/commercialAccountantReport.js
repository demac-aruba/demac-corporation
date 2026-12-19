'use strict';

const { FieldPath, Timestamp } = require('firebase-admin/firestore');
const { advanceResolver } = require('./commercialAdvanceLink');

const { adjustmentRows, movementRows, verifyReportAdjustments, attachWorkOrderIssues } = require('./commercialOperatingStatement');
const SOURCES = ['documents', 'expenses', 'payments', 'adjustments', 'inventoryMovements'];
const DAY = 86_400_000;

function fail(code, message, status = 400) {
  throw Object.assign(new Error(message), { code, status });
}

function businessDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

// Other commercial reports reuse the three-stage cursor. Their allowed stage
// count remains independent of the accountant export.
function readParams(data, now = Date.now(), stages = 3) {
  if (!businessDate(data.from) || !businessDate(data.to) || data.to < data.from ||
      Date.parse(data.to) - Date.parse(data.from) > 365 * DAY) {
    fail('report_period', 'Elige un período válido de hasta 366 días.');
  }
  const limit = data.limit ?? 40;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('report_limit', 'El tamaño de página no es válido.');
  if (data.cursor == null) return { stage: 0, limit };
  let cursor;
  try {
    if (typeof data.cursor !== 'string' || data.cursor.length > 2000) throw Error();
    cursor = JSON.parse(Buffer.from(data.cursor, 'base64url').toString('utf8'));
    if (!cursor || cursor.from !== data.from || cursor.to !== data.to ||
        !Number.isInteger(cursor.stage) || cursor.stage < 0 || cursor.stage >= stages ||
        !Number.isSafeInteger(cursor.seconds) || cursor.seconds < 0 || cursor.seconds > 253402300799 || !Number.isInteger(cursor.nanos) ||
        cursor.nanos < 0 || cursor.nanos >= 1e9 || cursor.nanos % 1000 !== 0) throw Error();
    if (cursor.after != null && (!Array.isArray(cursor.after) || cursor.after.length !== 2 ||
        !cursor.after.every(value => typeof value === 'string' && value.length > 0 && value.length <= 200) ||
        /[/\\]/.test(cursor.after[1]))) throw Error();
  } catch {
    fail('report_cursor', 'La página del reporte no corresponde al período solicitado.');
  }
  const readTime = new Timestamp(cursor.seconds, cursor.nanos);
  if (readTime.toMillis() > now + 5000 || now - readTime.toMillis() > 60 * 60 * 1000) {
    fail('report_expired', 'La lectura del reporte venció. Vuelve a generar el período.', 409);
  }
  return { stage: cursor.stage, after: cursor.after, limit, readTime };
}

function encodeCursor(period, stage, readTime, after = null, stages = 3) {
  if (stage >= stages) return null;
  return Buffer.from(JSON.stringify({ from: period.from, to: period.to, stage, after,
    seconds: readTime.seconds, nanos: readTime.nanoseconds })).toString('base64url');
}

function requireRecord(valid) {
  if (!valid) fail('report_reconciliation', 'Un registro del período requiere revisión. El reporte no está completo.', 409);
}

// Keep monetary events separate: invoicing, purchasing stock and receiving cash never offset
// one another here. Totals use the frozen lines, including the hierarchy at the time of issue.
function documentRows(source, id, rec) {
  const sale = source === 'documents';
  if (sale && rec.type === 'estimate') return [];
  if (!sale && rec.status === 'void') return [];
  requireRecord(sale ? rec.type === 'invoice' && rec.status === 'issued' : rec.status === 'active');
  requireRecord(rec.currency === 'AWG' && businessDate(rec.date) && Array.isArray(rec.lines) && rec.lines.length > 0);
  let sum = 0;
  let inventoryCents = 0;
  const rows = rec.lines.map((line, index) => {
    const account = line.account;
    const cents = sale ? line.totalCents : line.amountCents;
    requireRecord(Number.isSafeInteger(cents) && cents >= 0 &&
      account && typeof account.id === 'string' && typeof account.code === 'string' && typeof account.name === 'string' && line.accountId === account.id &&
      Array.isArray(account.path) && account.path.length && account.path.every(a => a && typeof a.id === 'string' && typeof a.code === 'string' && typeof a.name === 'string') && account.path.at(-1).id === account.id &&
      (sale ? account.type === 'income' : ['expense','inventory_asset'].includes(account.type)));
    if (sale) requireRecord(['product','service'].includes(line.kind) && Number(line.quantity) > 0);
    if (sale && Object.hasOwn(line, 'discountCents')) {
      requireRecord(Number.isSafeInteger(line.discountCents) && line.discountCents >= 0 &&
        Number.isSafeInteger(cents + line.discountCents) && Number.isSafeInteger(line.unitCents) &&
        Math.round(line.unitCents * Math.round(line.quantity * 1000) / 1000) === cents + line.discountCents);
    }
    sum += cents;
    if (account.type === 'inventory_asset') inventoryCents += cents;
    const stock = account.type === 'inventory_asset' ? line.purchase || line.stockOrder : null;
    return { kind: sale ? 'invoice' : account.type === 'inventory_asset' ? 'inventory_purchase' : 'expense',
      date: rec.date, documentId: id, number: sale ? rec.number : rec.reference || id,
      accountId: account.id, accountCode: account.code, accountName: account.name,
      accountHierarchy: account.path.map(({id,code,name}) => ({id,code,name})),
      accountPath: account.path.map(parent => parent.name).join(' / '),
      description: line.description || line.label || '', amountCents: cents,
      party: sale ? rec.customerName || rec.customerId : rec.supplier || '',
      itemKind: sale ? line.kind : stock?.itemKind || '', quantity: sale ? line.quantity : stock?.quantity ?? null,
      unit: line.inventoryUnit || stock?.unit || '', sku: line.sku || stock?.sku || '',
      ...(stock?.locationId ? { locationId: stock.locationId } : {}),
      ...(sale ? { invoiceId: id, discountCents: line.discountCents || 0, appointmentId: rec.sourceAppointmentId || '' } : {}),
      catalogItemId: line.catalogItemId || stock?.itemId || '', reference: rec.reference || '', method: '',
      lineId: line.lineId || line.id || String(index + 1), currency: 'AWG' };
  });
  requireRecord(Number.isSafeInteger(sum) && sum === rec.totalCents);
  if (!sale) requireRecord(rec.inventoryCents === inventoryCents && rec.expenseCents === sum - inventoryCents);
  return rows;
}

// A receipt linked directly to an issued invoice must belong to the same
// customer and property. An unbilled appointment or estimate has its own path.
async function verifyDirectReceipts(reader, root, docs) {
  const direct = docs.filter(doc => {
    const r = doc.data();
    return r.source === 'demac-commercial' && r.status === 'recorded' && !Object.hasOwn(r, 'estimateId');
  });
  if (!direct.length) return;
  const ids = [...new Set(direct.map(doc => doc.data().invoiceId))];
  requireRecord(ids.every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,180}$/.test(id)));
  const saved = await reader.getAll(...ids.map(id => root.collection('documents').doc(id)), {
    fieldMask: ['id', 'type', 'status', 'currency', 'customerId', 'propertyId', 'sourceAppointmentId', 'receivedCents'],
  });
  const invoices = new Map(saved.map(doc => [doc.id, doc.data()]));
  const paid = new Map();
  for (const doc of direct) {
    const r = doc.data(), invoice = invoices.get(r.invoiceId);
    const amount = (paid.get(r.invoiceId) || 0) + r.amountCents;
    requireRecord((!r.id || r.id === doc.id) && !r.appointmentId && invoice?.type === 'invoice' &&
      invoice.id === r.invoiceId && invoice.status === 'issued' && invoice.currency === 'AWG' &&
      !invoice.sourceAppointmentId && r.customerId && invoice.customerId === r.customerId &&
      (invoice.propertyId || '') === (r.propertyId || '') && Number.isSafeInteger(invoice.receivedCents) &&
      Number.isSafeInteger(amount) && invoice.receivedCents >= amount);
    paid.set(r.invoiceId, amount);
  }
}

async function receiptRows(reader, root, docs, cutoff) {
  const relevant = docs.filter(doc => ['demac-commercial','appointment-operational'].includes(doc.data().source));
  const claims = new Map();
  for (const doc of relevant) {
    const r = doc.data();
    if (r.source === 'appointment-operational' && r.status === 'recorded') {
      requireRecord(typeof r.appointmentId === 'string' && !!r.appointmentId && !r.appointmentId.includes('/'));
      claims.set(r.appointmentId, root.collection('appointmentInvoices').doc(r.appointmentId));
    }
  }
  const invoiceNumbers = new Map();
  if (claims.size) {
    for (const claim of await reader.getAll(...claims.values())) {
      if (claim.exists) invoiceNumbers.set(claim.id, claim.data().invoiceId);
    }
  }
  const resolveAdvance = advanceResolver(reader, root);
  const rows = await Promise.all(relevant.map(async doc => {
    const r = doc.data();
    if (r.status === 'voided') return [];
    const ms = Date.parse(r.receivedAt);
    const date = Number.isFinite(ms) ? new Date(ms - 4 * 3600_000).toISOString().slice(0,10) : '';
    requireRecord(r.status === 'recorded' && r.currency === 'AWG' && Number.isSafeInteger(r.amountCents) &&
      r.amountCents > 0 && date && (!r.receivedDate || r.receivedDate === date));
    const native = r.source === 'demac-commercial';
    const advance = native && Object.hasOwn(r, 'estimateId');
    const refund = r.kind === 'deposit_refund';
    if (refund) requireRecord(advance && doc.id === r.id);
    const invoice = advance && await resolveAdvance(r);
    if (native && !advance) requireRecord(typeof r.invoiceId === 'string' && r.invoiceId.length > 0);
    const number = advance ? (invoice && (!cutoff || invoice.date <= cutoff) ? invoice.id : r.estimateId)
      : native ? r.invoiceId : invoiceNumbers.get(r.appointmentId);
    const description = refund ? 'Devolución de anticipo de ' + r.estimateId : advance ? 'Anticipo de ' + r.estimateId :
      number ? 'Cobro registrado' : 'Cobro de cita pendiente de vincular a factura';
    return [{ kind: refund ? 'refund' : 'receipt', date, documentId: doc.id, number: number || '', accountId: '', accountCode: '',
      accountName: '', accountPath: '', accountHierarchy: [], description: r.number ? description + ' · ' + r.number : description,
      amountCents: refund ? -r.amountCents : r.amountCents, party: r.customerName || r.customerId || '', itemKind: '', quantity: null,
      sku: '', catalogItemId: '', reference: r.reference || '', method: r.method, lineId: doc.id,
      currency: 'AWG', invoiceId: number && number !== r.estimateId ? number : '', appointmentId: r.appointmentId || '' }];
  }));
  return rows.flat();
}

async function readAccountantReport({ db, root, data }) {
  const { stage, limit: requested, readTime, after } = readParams(data, Date.now(), SOURCES.length);
  const source = SOURCES[stage];
  const limit = Math.min(requested, source === 'payments' ? 100 : 20);
  const dateField = { payments: 'receivedAt', inventoryMovements: 'occurredAt' }[source] || 'date';
  const timed = dateField !== 'date';
  const start = timed ? new Date(data.from + 'T00:00:00-04:00').toISOString() : data.from;
  const end = timed ? new Date(Date.parse(data.to + 'T00:00:00-04:00') + DAY).toISOString() : data.to;
  const collection = timed ? db.collection(source) : root.collection(source);
  let query = collection.where(dateField, '>=', start).where(dateField, timed ? '<' : '<=', end)
    .orderBy(dateField).orderBy(FieldPath.documentId());
  if (after) query = query.startAfter(...after);
  try {
    return await db.runTransaction(async reader => {
      const snap = await reader.get(query.limit(limit + 1));
      const docs = snap.docs.slice(0, limit);
      const snapshotTime = readTime || snap.readTime;
      if (source === 'documents') await verifyReportAdjustments(reader, db, docs);
      if (source === 'payments') await verifyDirectReceipts(reader, root, docs);
      const rows = source === 'payments' ? await receiptRows(reader, root, docs, data.to) :
        source === 'adjustments' ? await adjustmentRows(reader, root, docs) :
        source === 'inventoryMovements' ? await movementRows(reader, root, docs) :
        docs.flatMap(doc => documentRows(source, doc.id, doc.data()));
      if (source === 'documents') await attachWorkOrderIssues({ db, reader, root, docs, rows, period: data });
      requireRecord(rows.every(row => businessDate(row.date) && row.date >= data.from && row.date <= data.to));
      const last = docs.at(-1);
      const nextCursor = snap.size > limit ? encodeCursor(data, stage, snapshotTime, [last.data()[dateField], last.id], SOURCES.length)
        : encodeCursor(data, stage + 1, snapshotTime, null, SOURCES.length);
      return { schemaVersion: 2, rows, asOf: snapshotTime.toDate().toISOString(), nextCursor };
    }, readTime ? { readOnly: true, readTime } : { readOnly: true });
  } catch (err) {
    if (readTime && (err.code === 9 || err.code === 11)) fail('report_expired', 'El corte del reporte venció. Genera de nuevo el período.', 409);
    throw err;
  }
}

module.exports = { readAccountantReport, documentRows, receiptRows, verifyDirectReceipts, readParams, encodeCursor };
