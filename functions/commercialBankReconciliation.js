'use strict';

const { FieldPath } = require('firebase-admin/firestore');
const { readParams, encodeCursor, receiptRows, documentRows, verifyDirectReceipts } = require('./commercialAccountantReport');
const { adjustmentRows } = require('./commercialOperatingStatement');
const { stockFunds } = require('./commercialReplenishmentSummary');

const sources = ['payments', 'adjustments', 'stockFundTransfers', 'expenses'];
const prefix = 'bank-check-v1:';

function verify(valid) {
  if (!valid) throw Object.assign(Error('Revisa el origen de los movimientos antes de conciliar.'), {
    code: 'report_reconciliation', status: 409,
  });
}

// The principal account is the payer of stock fund transfers. Purchases have
// no proof of settlement. They may be matched manually but never auto-cleared.
async function bankCandidates(reader, root, source, docs, period) {
  const entries = [];
  function add(kind, id, date, amountCents, reference, method, number) {
    verify(typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date))
      && new Date(date).toISOString().slice(0,10) === date && date >= period.from && date <= period.to
      && Number.isSafeInteger(amountCents) && amountCents !== 0 && typeof reference === 'string'
      && typeof method === 'string' && typeof number === 'string');
    entries.push({ id: source + '/' + id, kind, date, amountCents, reference, method, number });
  }
  if (source === 'payments') {
    const numbers = new Map(), grouped = new Map();
    for (const doc of docs) {
      const r = doc.data();
      if (r.status !== 'recorded' || !['demac-commercial', 'appointment-operational'].includes(r.source)) continue;
      verify((!r.id || r.id === doc.id) && (r.source === 'demac-commercial'
        ? !r.appointmentId && !(r.invoiceId && r.estimateId)
        : !r.estimateId));
      verify(r.number == null || typeof r.number === 'string');
      numbers.set(doc.id, r.number || '');
      if (r.paymentGroupId !== undefined) {
        verify(r.source === 'demac-commercial' && r.invoiceId && /^[a-f0-9]{64}$/.test(r.paymentGroupId));
        grouped.set(doc.id, r);
      }
    }
    // Keep allocations distinct until all snapshot pages have been read. A
    // transfer can be split across pages, but must be matched as one deposit.
    if (grouped.size) {
      const ids = new Set(Array.from(grouped.values(), r => r.paymentGroupId));
      const commands = await reader.getAll(...Array.from(ids, id => root.collection('commands').doc(id)));
      const groups = new Map(commands.map(doc => [doc.id, doc.data()]));
      for (const [id, r] of grouped) {
        const command = groups.get(r.paymentGroupId);
        const group = command?.result?.paymentGroup;
        const part = group?.allocations?.[r.groupIndex];
        verify(command?.action === 'record_customer_payment' && command.actorId === r.createdBy &&
          group?.id === r.paymentGroupId && group.customerId === r.customerId &&
          group.receivedDate === r.receivedDate && group.method === r.method && group.reference === r.reference &&
          group.amountCents === r.groupTotalCents && Array.isArray(group.allocations) && group.allocations.length === r.groupSize &&
          part?.receiptId === id && part.number === r.number && part.invoiceId === r.invoiceId &&
          part.amountCents === r.amountCents);
      }
    }
    for (const row of await receiptRows(reader, root, docs, period.to)) {
      const number = [numbers.get(row.documentId), row.number || row.appointmentId].filter(Boolean).join(' / ');
      add(row.kind === 'refund' ? 'refund' : 'receipt', row.documentId, row.date, row.amountCents, row.reference, row.method, number);
      const payment = grouped.get(row.documentId);
      if (payment) entries.at(-1).group = { id: payment.paymentGroupId, index: payment.groupIndex,
        totalCents: payment.groupTotalCents, size: payment.groupSize };
    }
    return entries;
  }
  if (source === 'adjustments') {
    for (const row of await adjustmentRows(reader, root, docs)) {
      if (row.kind === 'refund') add('refund', row.documentId, row.date, row.amountCents, row.reference, row.method, row.number);
    }
    return entries;
  }
  for (const doc of docs) {
    const r = doc.data();
    verify(r.id === doc.id);
    if (source === 'stockFundTransfers') {
      if (r.status === 'void') continue;
      verify(r.status === 'confirmed' && stockFunds.includes(r.bucket) && Number.isSafeInteger(r.amountCents) && r.amountCents > 0);
      add('transfer', doc.id, r.bankDate, -r.amountCents, r.reference, 'transfer', r.bucket);
    } else {
      verify(source === 'expenses');
      if (documentRows('expenses', doc.id, r).length) {
        add('expense', doc.id, r.date, -r.totalCents, r.reference || '', '', r.supplier);
      }
    }
  }
  return entries;
}

async function readBankReconciliation({ db, root, data }) {
  if (Object.keys(data).some(key => !['from', 'to', 'limit', 'cursor'].includes(key)) ||
      (data.cursor != null && (typeof data.cursor !== 'string' || !data.cursor.startsWith(prefix)))) {
    throw Object.assign(Error('Envía solo el período y la página de la conciliación.'), {code: 'invalid-argument'});
  }
  const {stage, limit: requested, after, readTime} = readParams({
    ...data, cursor: data.cursor?.slice(prefix.length),
  }, Date.now(), sources.length);
  const source = sources[stage];
  const payments = source === 'payments';
  const limit = Math.min(requested, source === 'adjustments' || source === 'expenses' ? 20 : 100);
  const field = payments ? 'receivedAt' : source === 'stockFundTransfers' ? 'bankDate' : 'date';
  const start = payments ? new Date(data.from + 'T00:00:00-04:00').toISOString() : data.from;
  const end = payments ? new Date(Date.parse(data.to + 'T00:00:00-04:00') + 86400000).toISOString() : data.to;
  let query = (payments ? db : root).collection(source)
    .where(field, '>=', start).where(field, payments ? '<' : '<=', end)
    .orderBy(field).orderBy(FieldPath.documentId());
  if (after) query = query.startAfter(...after);
  try {
    return await db.runTransaction(async reader => {
      const page = await reader.get(query.limit(limit + 1));
      const docs = page.docs.slice(0, limit);
      const time = readTime || page.readTime;
      if (payments) await verifyDirectReceipts(reader, root, docs);
      const entries = await bankCandidates(reader, root, source, docs, data);
      const last = docs.at(-1);
      const more = page.size > limit;
      const cursor = encodeCursor(data, more ? stage : stage + 1, time,
        more ? [last.data()[field], last.id] : null, sources.length);
      return {entries, asOf:time.toDate().toISOString(), nextCursor:cursor ? prefix + cursor : null};
    }, readTime ? {readOnly:true, readTime} : {readOnly:true});
  } catch (e) {
    if (readTime && [9, 11].includes(e.code)) {
      throw Object.assign(Error('El corte venció. Genera la conciliación de nuevo.'), {code:'report_expired', status:409});
    }
    throw e;
  }
}

module.exports = {readBankReconciliation, bankCandidates};
