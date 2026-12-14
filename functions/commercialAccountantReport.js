'use strict';

const { FieldPath, Timestamp } = require('firebase-admin/firestore');
const { advanceResolver } = require('./commercialAdvanceLink');

const SOURCES = ['documents', 'expenses', 'payments'];
const DAY = 86_400_000;

function fail(code, message, status = 400) {
  throw Object.assign(new Error(message), { code, status });
}

function businessDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

function readParams(data, now = Date.now()) {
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
        !Number.isInteger(cursor.stage) || !SOURCES[cursor.stage] ||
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

function encodeCursor(period, stage, readTime, after = null) {
  if (stage >= SOURCES.length) return null;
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
    sum += cents;
    if (account.type === 'inventory_asset') inventoryCents += cents;
    return { kind: sale ? 'invoice' : account.type === 'inventory_asset' ? 'inventory_purchase' : 'expense',
      date: rec.date, documentId: id, number: sale ? rec.number : rec.reference || id,
      accountId: account.id, accountCode: account.code, accountName: account.name,
      accountHierarchy: account.path.map(({id,code,name}) => ({id,code,name})),
      accountPath: account.path.map(parent => parent.name).join(' / '),
      description: line.description || line.label || '', amountCents: cents,
      party: sale ? rec.customerName || rec.customerId : rec.supplier || '',
      itemKind: sale ? line.kind : '', quantity: sale ? line.quantity : null, sku: line.sku || '',
      catalogItemId: line.catalogItemId || '', reference: rec.reference || '', method: '',
      lineId: line.lineId || line.id || String(index + 1), currency: 'AWG' };
  });
  requireRecord(Number.isSafeInteger(sum) && sum === rec.totalCents);
  if (!sale) requireRecord(rec.inventoryCents === inventoryCents && rec.expenseCents === sum - inventoryCents);
  return rows;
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
    const invoice = advance && await resolveAdvance(r);
    if (native && !advance) requireRecord(typeof r.invoiceId === 'string' && r.invoiceId.length > 0);
    const number = advance ? (invoice && (!cutoff || invoice.date <= cutoff) ? invoice.id : r.estimateId)
      : native ? r.invoiceId : invoiceNumbers.get(r.appointmentId);
    const description = advance ? 'Anticipo de ' + r.estimateId :
      number ? 'Cobro registrado' : 'Cobro de cita pendiente de vincular a factura';
    return [{ kind: 'receipt', date, documentId: doc.id, number: number || '', accountId: '', accountCode: '',
      accountName: '', accountPath: '', accountHierarchy: [], description: r.number ? description + ' · ' + r.number : description,
      amountCents: r.amountCents, party: r.customerName || r.customerId || '', itemKind: '', quantity: null,
      sku: '', catalogItemId: '', reference: r.reference || '', method: r.method, lineId: doc.id,
      currency: 'AWG', appointmentId: r.appointmentId || '' }];
  }));
  return rows.flat();
}

async function readAccountantReport({ db, root, data }) {
  const { stage, limit, readTime, after } = readParams(data);
  const source = SOURCES[stage];
  const cash = source === 'payments';
  const dateField = cash ? 'receivedAt' : 'date';
  const start = cash ? new Date(data.from + 'T00:00:00-04:00').toISOString() : data.from;
  const end = cash ? new Date(Date.parse(data.to + 'T00:00:00-04:00') + DAY).toISOString() : data.to;
  const collection = cash ? db.collection(source) : root.collection(source);
  let query = collection.where(dateField, '>=', start).where(dateField, cash ? '<' : '<=', end)
    .orderBy(dateField).orderBy(FieldPath.documentId());
  if (after) query = query.startAfter(...after);
  try {
    return await db.runTransaction(async reader => {
      const snap = await reader.get(query.limit(limit + 1));
      const docs = snap.docs.slice(0, limit);
      const snapshotTime = readTime || snap.readTime;
      const rows = cash ? await receiptRows(reader, root, docs, data.to) :
        docs.flatMap(doc => documentRows(source, doc.id, doc.data()));
      const last = docs.at(-1);
      const nextCursor = snap.size > limit ? encodeCursor(data, stage, snapshotTime, [last.data()[dateField], last.id])
        : encodeCursor(data, stage + 1, snapshotTime);
      return { rows, asOf: snapshotTime.toDate().toISOString(), nextCursor };
    }, readTime ? { readOnly: true, readTime } : { readOnly: true });
  } catch (err) {
    if (readTime && (err.code === 9 || err.code === 11)) fail('report_expired', 'El corte del reporte venció. Genera de nuevo el período.', 409);
    throw err;
  }
}

module.exports = { readAccountantReport, documentRows, receiptRows, readParams, encodeCursor };
