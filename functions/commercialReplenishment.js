'use strict';

const { createHash } = require('node:crypto');
const { FieldPath } = require('firebase-admin/firestore');
const { readParams, encodeCursor } = require('./commercialAccountantReport');
const { invoiceRow } = require('./commercialCashReport');
const { arubaDate } = require('./commercialSalesTax');
const { stockFunds } = require('./commercialReplenishmentSummary');
const prefix = 'stock-funds-v1:';

function requireThat(valid, code, message) {
  if (!valid) throw Object.assign(new Error(message), { code });
}
function dateValid(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}
function cents(n) { return Number.isSafeInteger(n) && n >= 0; }
function memo(v, max) {
  requireThat(typeof v === 'string' && v.trim() && v.trim().length <= max
    && !/[\u0000-\u001f\u007f]/.test(v), 'invalid-argument', 'Indica una referencia o motivo válido.');
  return v.trim();
}
function fundingSource(value, total) {
  if (value == null) return total === 0 ? 0 : null;
  requireThat(cents(value) && value <= total, 'invalid-argument', 'El importe que proviene de cobros debe estar entre cero y el total transferido.');
  return value;
}
function checkOpening(input) {
  requireThat(input && stockFunds.every(k => ['physicalCents','cashCents','transferredCents']
    .every(field => cents(input[k]?.[field]))), 'invalid-argument', 'Completa los tres saldos de apertura de cada fondo en centavos.');
  return Object.fromEntries(stockFunds.map(k => [k, {
    physicalCents: input[k].physicalCents, cashCents: input[k].cashCents,
    transferredCents: input[k].transferredCents,
    transferredFromCashCents: fundingSource(input[k].transferredFromCashCents,input[k].transferredCents),
  }]));
}
function identifier(value) {
  return typeof value === 'string' && value.trim() === value && value !== '.' && value !== '..'
    && value.length > 0 && value.length <= 180 && !/[/\\\u0000-\u001f\u007f]/.test(value);
}
async function openingPositions(input, buckets, root, tx, date) {
  const rows = input ?? [];
  requireThat(Array.isArray(rows) && rows.length <= 120, 'invalid-argument', 'Revisa los SKU en la apertura.');
  const seen = new Set(), movements = new Set();
  const sums = Object.fromEntries(stockFunds.map(k => [k,{physicalCents:0,cashCents:0}]));
  const positions = [];
  for (const row of rows) {
    const hasDelivery = row && Boolean(row.invoiceId || row.lineId || row.deliveryId);
    const key = JSON.stringify([row?.bucket,row?.itemKind,row?.itemId,row?.deliveryId || '']);
    requireThat(row && stockFunds.includes(row.bucket) && ['product','material'].includes(row.itemKind)
      && identifier(row.itemId) && !seen.has(key) && cents(row.physicalCents) && cents(row.cashCents),
      'invalid-argument', 'Indica un artículo e importes válidos sin duplicar la misma posición inicial.');
    seen.add(key);
    for (const field of ['physicalCents','cashCents']) {
      sums[row.bucket][field] += row[field];
      requireThat(cents(sums[row.bucket][field]) && sums[row.bucket][field] <= buckets[row.bucket][field], 'invalid-argument',
        'El detalle por artículo supera el saldo de apertura del fondo.');
    }
    const position = {bucket:row.bucket,itemKind:row.itemKind,itemId:row.itemId,physicalCents:row.physicalCents,cashCents:row.cashCents};
    if (hasDelivery) {
      requireThat(row.itemKind === 'product' && [row.invoiceId,row.lineId,row.deliveryId].every(identifier)
        && !movements.has(row.deliveryId), 'invalid-argument', 'Indica una factura, línea y movimiento de entrega únicos.');
      const sale = root.collection('documents').doc(row.invoiceId);
      const [invoice, fulfillment, movement] = await Promise.all([tx.get(sale),
        tx.get(sale.collection('fulfillments').doc(row.lineId)), tx.get(root.collection('stockReplenishmentEvents').doc(row.deliveryId))]);
      const d = fulfillment.data(), event = movement.data();
      requireThat(invoice.data()?.type === 'invoice' && d?.status === 'delivered' && d.invoiceId === row.invoiceId
        && d.lineId === row.lineId && d.movementId === row.deliveryId && d.productId === row.itemId
        && Number.isFinite(Date.parse(d.updatedAt)) && arubaDate(new Date(d.updatedAt)) < date,
        'failed-precondition', 'La entrega inicial debe existir y ser anterior a la fecha de apertura.');
      requireThat(!event || (event.bucket === row.bucket && event.itemId === row.itemId && event.saleId === row.invoiceId
        && (event.matchedPhysicalCents == null || event.matchedPhysicalCents === row.physicalCents)),
        'failed-precondition', 'La valuación inicial difiere de la entrega registrada.');
      movements.add(row.deliveryId);
      Object.assign(position,{invoiceId:row.invoiceId,lineId:row.lineId,deliveryId:row.deliveryId});
    }
    positions.push(position);
  }
  return positions;
}
function version(input, current) {
  requireThat(Number.isSafeInteger(input.expectedVersion) && input.expectedVersion === (current?.version ?? 0),
    'aborted', 'El registro cambió o la referencia bancaria ya fue registrada. Actualiza el reporte.');
}
async function writeReplenishment({ root, tx, data, action, actor, at }) {
  const today = arubaDate(new Date(at));
  const refOpening = root.collection('config').doc('stockReplenishmentOpening');
  const opening = (await tx.get(refOpening)).data();
  const reason = memo(data.reason, 500);
  if (action === 'save_replenishment_opening') {
    requireThat(dateValid(data.date) && data.date <= today, 'invalid-argument', 'La apertura requiere una fecha válida hasta hoy.');
    version(data, opening);
    requireThat(!opening || opening.date === data.date, 'failed-precondition', 'La fecha de apertura queda fija para conservar el alcance del cierre.');
    const buckets = checkOpening(data.buckets);
    const updated = { date: data.date, buckets, positions:await openingPositions(data.positions,buckets,root,tx,data.date), reason, version: (opening?.version ?? 0) + 1,
      updatedBy: actor.uid, updatedAt: at };
    tx.set(refOpening, updated);
    tx.set(refOpening.collection('revisions').doc(String(updated.version)), updated);
    return { opening: updated };
  }
  requireThat(opening, 'failed-precondition', 'Confirma la apertura de los fondos antes de registrar una transferencia.');
  const bucket = data.bucket;
  requireThat(stockFunds.includes(bucket), 'invalid-argument', 'Selecciona la cuenta de reposición.');
  const reference = memo(data.reference, 140);
  const id = createHash('sha256').update(JSON.stringify([bucket, reference.normalize('NFKC').toUpperCase().replace(/\s+/g, ' ')])).digest('hex');
  const ref = root.collection('stockFundTransfers').doc(id);
  const prev = (await tx.get(ref)).data();
  version(data, prev);
  requireThat(!prev || prev.status === 'confirmed', 'failed-precondition', 'La transferencia ya se anuló.');
  let fields;
  if (action === 'void_replenishment_transfer') {
    requireThat(prev, 'not-found', 'No se encontró la transferencia.');
    fields = { ...prev, status:'void' };
  } else {
    requireThat(dateValid(data.bankDate) && dateValid(data.coverageDate) && data.bankDate <= today &&
      data.coverageDate >= opening.date && data.coverageDate <= data.bankDate,
      'invalid-argument', 'Revisa la fecha del banco y el cierre al que corresponde.');
    requireThat(cents(data.amountCents) && data.amountCents > 0, 'invalid-argument', 'Indica un importe positivo en centavos.');
    fields = { id, bucket, reference, amountCents:data.amountCents, bankDate:data.bankDate,
      coverageDate:data.coverageDate, fromCashCents:fundingSource(data.fromCashCents,data.amountCents), status:'confirmed' };
  }
  const record = { ...fields, version: (prev?.version ?? 0) + 1, reason, updatedBy:actor.uid, updatedAt:at };
  tx.set(ref, record);
  tx.set(ref.collection('revisions').doc(String(record.version)), record);
  return { transfer: record };
}

async function readReplenishment({ db, root, data, invoicePayments }) {
  requireThat(data.cursor == null || (typeof data.cursor === 'string' && data.cursor.startsWith(prefix)),
    'invalid-argument', 'La página no corresponde al cierre de reposición.');
  const {stage, after, readTime, limit} = readParams({ ...data, cursor:data.cursor?.slice(prefix.length) });
  requireThat(!after || (stage === 0 ? after[0] === after[1] : dateValid(after[0])), 'invalid-argument', 'Página inválida.');
  try {
    return await db.runTransaction(async tx => {
      const openingSnap = await tx.get(root.collection('config').doc('stockReplenishmentOpening'));
      const configured = openingSnap.data() || null;
      const opening = configured && configured.date <= data.from ? configured : null;
      const start = opening?.date || data.from;
      const entries = [], warnings = [], transfers = [];
      const cap = Math.min(20, limit);
      const field = stage === 1 ? 'date' : 'coverageDate';
      let query = stage === 0 ? root.collection('documents').where('type', '==','invoice').orderBy(FieldPath.documentId())
        : root.collection(stage === 1 ? 'stockReplenishmentEvents' : 'stockFundTransfers')
          .where(field, '>=', start).where(field, '<=', data.to).orderBy(field).orderBy(FieldPath.documentId());
      if (after) query = query.startAfter(...(stage === 0 ? [after[1]] : after));
      const page = await tx.get(query.limit(cap + 1));
      const docs = page.docs.slice(0,cap), time = readTime || page.readTime;
      if (stage === 0) {
        for (let i = 0; i < docs.length; i += 4) {
          const rows = await Promise.all(docs.slice(i, i+4).map(doc => invoiceRow({ db, tx, root, doc,
            period:{from:start,to:data.to}, invoicePayments, replacementPeriodFrom:data.from })));
          for (const row of rows.filter(Boolean)) {
            if (!row.cumulative.buckets) {
              if (row.cumulative.cashInPeriodCents || row.cumulative.policyIssue === 'credit_margin' ||
                  (row.cumulative.accrualInPeriodCents && row.cumulative.cashBeforeCents > 0))
                warnings.push({id:row.id,bucket:null,reason:'cash_policy'});
              continue;
            }
            for (const entry of row.entries) {
              entries.push(entry);
              if (!entry.itemId) warnings.push({id:row.id + ' / ' + entry.lineId,bucket:entry.bucket,reason:'unlinked_sku'});
            }
          }
        }
      } else {
        for (const doc of docs) {
          const r = doc.data(), date = r[field];
          requireThat(dateValid(date) && date >= start && date <= data.to, 'failed-precondition', 'Fecha de reposición inconsistente.');
          if (stage === 1) {
            if (r.movementId !== doc.id || !stockFunds.includes(r.bucket) || !Number.isSafeInteger(r.amountCents)) {
              warnings.push({id:doc.id,bucket:stockFunds.includes(r.bucket)?r.bucket:null,reason:'movement_cost',
                date, itemKind:r.itemKind || ''});
              continue;
            }
            entries.push({key:'physical/'+doc.id,bucket:r.bucket,kind:'physical',amountCents:r.amountCents,
              periodCents:date>=data.from?r.amountCents:0, itemKind:r.itemKind || '',itemId:r.itemId || '',
              ...(r.type === 'customer_return' ? { originalMovementId:r.originalMovementId, originalSaleId:r.originalSaleId } : {}),
              movementId:doc.id,date,matchedPhysicalCents:r.matchedPhysicalCents ?? null,type:r.type || '',transferId:r.transferId || '',saleId:r.saleId || '',workOrderId:r.workOrderId || '',
              sourceLocationId:r.sourceLocationId || '',destinationLocationId:r.destinationLocationId || ''});
            if (!r.itemId || !['product','material'].includes(r.itemKind)) warnings.push({id:doc.id,bucket:r.bucket,reason:'unlinked_sku'});
          } else {
            requireThat(r.id===doc.id && stockFunds.includes(r.bucket) && cents(r.amountCents)
              && ['confirmed','void'].includes(r.status), 'failed-precondition', 'La transferencia registrada requiere conciliación.');
            if (date>=data.from) transfers.push(r);
            if (r.status==='confirmed') entries.push({key:'bank/'+doc.id,bucket:r.bucket,kind:'bank',amountCents:r.amountCents,fromCashCents:r.fromCashCents ?? null,
              periodCents:date>=data.from?r.amountCents:0});
          }
        }
      }
      const last=docs.at(-1);
      const cursor = page.size > cap ? encodeCursor(data,stage,time,[stage===0?last.id:last.data()[field],last.id])
        : encodeCursor(data, stage+1,time);
      return {opening, configuredDate:configured?.date || '', entries, warnings, transfers,
        asOf:time.toDate().toISOString(),nextCursor:cursor?prefix+cursor:null};
    },readTime?{readOnly:true,readTime}:{readOnly:true});
  } catch(err) {
    if(readTime && [9,11].includes(err.code)) throw Object.assign(Error('El corte venció. Genera el reporte nuevamente.'),{code:'report_expired',status:409});
    throw err;
  }
}

module.exports = {readReplenishment,writeReplenishment};
