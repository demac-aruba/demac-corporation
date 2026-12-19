'use strict';

const { FieldPath } = require('firebase-admin/firestore');
const { netAllocation } = require('./commercialNetAllocation');
const { apportion, discountedLineAmounts } = require('./commercialCashAllocation');
const { advanceResolver } = require('./commercialAdvanceLink');
const { readParams, encodeCursor } = require('./commercialAccountantReport');

const CURSOR_PREFIX = 'cash-v1:';
const DAY = 86_400_000;

function reconcile(message) {
  throw Object.assign(new Error(message), { code: 'report_reconciliation', status: 409 });
}
function validate(valid, message) {
  if (!valid) reconcile(message);
}
function identifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 180 &&
    !/[/\\\u0000-\u001f\u007f]/.test(value) && value !== '.' && value !== '..';
}
function arubaDate(timestamp) {
  const ms = Date.parse(timestamp);
  return Number.isFinite(ms) ? new Date(ms - 4 * 3600000).toISOString().slice(0, 10) : '';
}
function validDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const ms = Date.parse(date + 'T00:00:00Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date;
}

function pageParameters(data) {
  if (data.cursor != null && (typeof data.cursor !== 'string' || !data.cursor.startsWith(CURSOR_PREFIX))) {
    throw Object.assign(new Error('La página no corresponde al reporte de distribución.'), { code: 'report_cursor', status: 400 });
  }
  const parsed = readParams({ ...data, cursor: data.cursor?.slice(CURSOR_PREFIX.length) });
  if (parsed.stage === 1 || (parsed.stage === 0 && parsed.after && parsed.after[0] !== parsed.after[1])) {
    throw Object.assign(new Error('La página de distribución es inválida.'), { code: 'report_cursor', status: 400 });
  }
  // A financial page may read supporting receipts for each invoice.
  return { ...parsed, limit: Math.min(parsed.limit, 20) };
}

// Receipts are operative by their effective Aruba date, restated at the snapshot time.
// Flag postings that may change an administrator's previously prepared transfer batch.
function restatementWarnings(receipts, period) {
  const warnings = new Set();
  for (const receipt of receipts) {
    if (receipt.updatedAt && (!arubaDate(receipt.updatedAt) || arubaDate(receipt.updatedAt) >= period.from)) {
      warnings.add('Hay cobros corregidos. Concilia las correcciones con las transferencias ya realizadas.');
    }
    if (receipt.status === 'voided' && (!arubaDate(receipt.voidedAt) || arubaDate(receipt.voidedAt) >= period.from)) {
      warnings.add('Hay cobros anulados. Revisa su historial y los apartados anteriores.');
    }
    if (receipt.date <= period.to && receipt.createdAt && arubaDate(receipt.createdAt) > period.to) {
      warnings.add('Un cobro se registró después del cierre con fecha anterior. Revisa los apartados ya ejecutados.');
    }
  }
  return [...warnings];
}

async function invoiceRow({ db, tx, root, doc, period, invoicePayments, replacementPeriodFrom }) {
  const invoice = doc.data();
  validate(invoice.type === 'invoice' && invoice.status === 'issued' && invoice.id === doc.id &&
    invoice.number === doc.id && invoice.currency === 'AWG' && validDate(invoice.date),
  'Una factura requiere conciliación de identidad, fecha o moneda.');
  if (invoice.date > period.to) return null;
  validate(Array.isArray(invoice.lines) && invoice.lines.length > 0 && invoice.lines.every(line =>
    line && identifier(line.id) && Number.isSafeInteger(line.totalCents) && line.totalCents >= 0) &&
    new Set(invoice.lines.map(line => line.id)).size === invoice.lines.length &&
    Number.isSafeInteger(invoice.totalCents) && invoice.totalCents >= 0 &&
    invoice.lines.reduce((sum, line) => sum + BigInt(line.totalCents), 0n) === BigInt(invoice.totalCents),
  'Las líneas de la factura no concilian con su importe total.');
  if (invoice.sourceAppointmentId) {
    validate(identifier(invoice.sourceAppointmentId), 'La cita de la factura requiere conciliación.');
    const claim = await tx.get(root.collection('appointmentInvoices').doc(invoice.sourceAppointmentId));
    validate(claim.exists && claim.data().invoiceId === invoice.id, 'El vínculo entre la factura y sus recibos de cita requiere revisión.');
  }

  const receipts = [];
  const cursors = new Set();
  let cursor = null;
  let totalAtSnapshot = 0;
  do {
    const page = await invoicePayments(db, tx, invoice, { cursor, limit: 50, includeAuditDates: true });
    totalAtSnapshot = page.paymentSummary.receivedCents;
    receipts.push(...page.receipts);
    cursor = page.nextCursor;
    validate(!cursor || !cursors.has(cursor), 'La paginación de los recibos requiere conciliación.');
    if (cursor) cursors.add(cursor);
  } while (cursor);
  validate(new Set(receipts.map(r => r.id)).size === receipts.length &&
    receipts.filter(r => r.status === 'recorded').reduce((sum, r) => sum + r.amountCents, 0) === totalAtSnapshot,
  'La suma de los recibos no coincide con el registro de la factura.');

  const warnings = restatementWarnings(receipts, period);
  const periodReceipts = receipts.filter(r => r.date >= period.from && r.date <= period.to)
    .sort((a,b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const metrics = { invoiceLines: invoice.lines, invoiceDate: invoice.date, totalCents: invoice.totalCents, receipts, from: period.from, to: period.to };
  const adjustments = invoice.adjustments || [];
  const allocate = (snapshot, from = period.from) => netAllocation({ ...metrics, from, snapshot }, adjustments);
  const unclassified = allocate(null).allocation;
  if (unclassified.adjustments?.length) {
    warnings.push('Hay notas de crédito o reembolsos. Concilia los apartados anteriores con el importe neto.');
  }

  if (invoice.date >= period.from && receipts.some(r => r.status === 'recorded' && r.date < period.from)) {
    warnings.push('La factura incorpora anticipos de un período anterior. Concilia sus apartados iniciales.');
  }
  const saved = await tx.get(root.collection('allocationSnapshots').doc(invoice.id));
  const policy = saved.data();
  if (saved.exists) validate(policy.invoiceId === invoice.id, 'La política de distribución no corresponde a esta factura.');
  if (policy?.source === 'finance_confirmation') {
    const confirmed = arubaDate(policy.capturedAt);
    validate(confirmed, 'La confirmación de la clasificación histórica requiere una fecha válida.');
    if (confirmed > period.to) {
      warnings.push('Finanzas confirmó la clasificación después del cierre. Concilia los apartados con el reporte preparado en esa fecha.');
    } else if (confirmed >= period.from && unclassified.cashBeforeCents > 0) {
      warnings.push('Finanzas confirmó en este período la clasificación de cobros anteriores. Revisa sus apartados pendientes.');
    }
  }
  if (invoice.date < period.from && !periodReceipts.length && !warnings.length &&
      unclassified.outstandingCents === 0 && unclassified.overpaymentCents === 0) return null;
  let allocation = unclassified;
  let lineRules = [];
  let matchingPolicy = null, boundary;
  if (saved.exists) {
    const lines = new Map(invoice.lines.map(line => [line.id, line]));
    const matches = Array.isArray(policy.lines) && policy.lines.length === lines.size &&
      policy.lines.every(line => line && lines.has(line.lineId) && lines.get(line.lineId).totalCents === line.saleCents &&
        (lines.get(line.lineId).discountCents ?? 0) === (line.discountCents ?? 0));
    if (matches) boundary = allocate(policy);
    allocation = matches ? boundary.allocation
      : { ...unclassified, policyIssue: 'invalid' };
    if (allocation.status === 'complete') {
      matchingPolicy = policy;
      const byLine = new Map(policy.lines.map(line => [line.lineId, line]));
      const discounted = policy.version === 3 ? discountedLineAmounts(policy.lines) : null;
      lineRules = invoice.lines.map(item => {
        const rule = byLine.get(item.id);
        return {
          lineId: item.id, label: item.label || item.id, sku: item.sku || '', saleCents: rule.saleCents,
          ...(rule.discountCents ? { discountCents: rule.discountCents, adjusted: discounted.get(item.id) } : {}),
          taxBps: rule.taxBps, profitBps: rule.profitBps, marketingBps: rule.marketingBps,
          ...(rule.operationsBps != null ? { operationsBps: rule.operationsBps } : {}),
          equipmentCostCents: rule.equipmentCostCents, materialsCostCents: rule.materialsCostCents,
          consumablesCostCents: rule.consumablesCostCents,
        };
      });
    }
  }
  if (replacementPeriodFrom) {
    const week = replacementPeriodFrom === period.from ? boundary : allocate(matchingPolicy, replacementPeriodFrom);
    const weekly = week?.allocation;
    if (matchingPolicy && !weekly?.buckets) {
      return { id: invoice.id, cumulative: { ...allocation, buckets: null, policyIssue:'credit_margin' }, entries: [] };
    }
    const entries = [];
    if (matchingPolicy) {
      const rules = new Map(matchingPolicy.lines.map(r => [r.lineId, r]));
      const ids = invoice.lines.map((_, i) => String(i));
      for (const [bucket, field] of Object.entries({equipment:'equipmentCostCents', materials:'materialsCostCents', consumables:'consumablesCostCents'})) {
        const totals = allocation.buckets[bucket];
        if (!totals.throughCents && !totals.beforeCents && !weekly.buckets[bucket].beforeCents) continue;
        // Split the exact bucket cents already assigned by finance. Subtract cumulative
        // apportionments so partial receipts across different closes always add back up.
        const split = (total, plan) => {
          const costs = new Map(plan.lines.map(line => [line.lineId, line[field]]));
          const weights = Object.fromEntries(ids.map(i => [i, costs.get(invoice.lines[i].id)]));
          return apportion(total, weights, ids);
        };
        const through = split(totals.throughCents, boundary.through);
        const before = split(totals.beforeCents, boundary.before);
        const beforeWeek = split(weekly.buckets[bucket].beforeCents, week.before);
        for (const [i,line] of invoice.lines.entries()) {
          // Deposits predating issuance enter the physical reconciliation
          // once on conversion, without increasing the cash statement again.
          const amountCents = through[i] - (invoice.date >= period.from ? 0 : before[i]);
          const periodCents = through[i] - beforeWeek[i];
          if (!amountCents && !periodCents) continue;
          const physicalBucket = {equipment:'equipment',material:'materials',consumable:'consumables'}[line.inventoryUse];
          const physicalItem = line.kind === 'product' && identifier(line.catalogItemId);
          const linked = physicalItem && physicalBucket === bucket;
          const lineRule = rules.get(line.id);
          const singleCost = ['equipmentCostCents','materialsCostCents','consumablesCostCents'].filter(k => lineRule[k] > 0).length === 1;
          const legacyId = physicalItem && !line.inventoryUse && singleCost ? line.catalogItemId : '';
          entries.push({key:JSON.stringify(['cash',invoice.id,line.id,bucket]), bucket,kind:'cash',amountCents,
            periodCents, legacyId, itemKind:linked?'product':'', itemId:linked?line.catalogItemId:'',
            invoiceId:invoice.id,lineId:line.id,description:line.label || line.id});
        }
      }
    }
    if (entries.some(entry => entry.itemId || entry.legacyId)) {
      const fulfillments = await tx.get(doc.ref.collection('fulfillments').limit(101));
      validate(fulfillments.size <= 100, 'Hay demasiadas entregas para conciliar la factura.');
      const byLine = new Map(fulfillments.docs.map(snap => [snap.id,snap.data()]));
      for (const entry of entries) {
        const productId = entry.itemId || entry.legacyId;
        delete entry.legacyId;
        if (!productId) continue;
        const delivery = byLine.get(entry.lineId);
        if (!delivery || delivery.status !== 'delivered' || arubaDate(delivery.updatedAt) > period.to) continue;
        validate(delivery.invoiceId === invoice.id && delivery.lineId === entry.lineId &&
          identifier(delivery.movementId) && delivery.productId === productId && validDate(arubaDate(delivery.updatedAt)),
          'La entrega física no concuerda con su línea facturada.');
        entry.itemKind = 'product';
        entry.itemId = productId;
        entry.deliveryId = delivery.movementId;
      }
    }
    return { id: invoice.id, cumulative: allocation, entries };
  }
  return { id: invoice.id, number: invoice.number, date: invoice.date, customerName: invoice.customerName || '',
    receipts: periodReceipts.map(({ id, number, date, amountCents, method, status }) =>
      ({ id, ...(number ? {number} : {}), date, amountCents, method, status })),
    reconciliationWarnings: warnings, lineRules, ...allocation };
}

function receiptDetail(doc) {
  const receipt = doc.data();
  const date = arubaDate(receipt.receivedAt);
  validate(['recorded','voided'].includes(receipt.status) && date && (!receipt.receivedDate || date === receipt.receivedDate) &&
    receipt.currency === 'AWG' && receipt.amount?.currency === 'AWG' && Number.isSafeInteger(receipt.amountCents) &&
    receipt.amountCents > 0 && Math.round(Number(receipt.amount?.amount) * 100) === receipt.amountCents &&
    receipt.verificationStatus === 'office_recorded' && identifier(receipt.customerId),
  'Un cobro del período requiere conciliación de identidad, moneda o fecha.');
  return { id: doc.id, ...(receipt.source === 'demac-commercial' && receipt.number ? { number: receipt.number } : {}),
    date, amountCents: receipt.amountCents, method: receipt.method, status: receipt.status };
}

async function unappliedReceipts({ tx, root, docs, period }) {
  const resolveAdvance = advanceResolver(tx, root);
  const nativeDocs = docs.filter(doc => ['appointment-operational', 'demac-commercial'].includes(doc.data().source));
  const lookup = new Map();
  const get = (kind, id) => {
    validate(identifier(id), 'Un cobro requiere conciliación de su factura o cita.');
    const key = kind + '/' + id;
    if (!lookup.has(key)) lookup.set(key, tx.get(root.collection(kind).doc(id)));
    return lookup.get(key);
  };

  const result = await Promise.all(nativeDocs.map(async doc => {
    const receipt = doc.data();
    if (receipt.status === 'voided') return null;
    const info = receiptDetail(doc);
    const linked = receipt.source === 'appointment-operational';
    if (!linked && Object.hasOwn(receipt, 'estimateId')) {
      const sale = await resolveAdvance(receipt);
      if (receipt.kind === 'deposit_refund') {
        validate(receipt.id === doc.id, 'Reconcile this deposit refund.');
        if (!sale || sale.date > period.to) return { ...info, amountCents: -info.amountCents,
          reason: 'Devolución de anticipo de ' + receipt.estimateId + '.' };
        return null;
      }
      if (!sale || sale.date > period.to) return {
        ...info, reason: 'Anticipo de ' + receipt.estimateId + ' pendiente de facturar al cierre.',
      };
      return null; // Its original receipt date already contributed to the invoice phase.
    }
    let invoiceId = receipt.invoiceId;
    if (linked) {
      const claim = await get('appointmentInvoices', receipt.appointmentId);
      if (!claim.exists) return { ...info, reason: 'Cobro de cita pendiente de vincular a una factura.' };
      invoiceId = claim.data().invoiceId;
    }
    const snapshot = await get('documents', invoiceId), invoice = snapshot.data();
    validate(snapshot.exists && invoice.id === invoiceId && invoice.type === 'invoice' && invoice.status === 'issued' &&
      validDate(invoice.date) && invoice.customerId === receipt.customerId &&
      (invoice.propertyId || '') === (receipt.propertyId || '') &&
      (linked ? invoice.sourceAppointmentId === receipt.appointmentId : !invoice.sourceAppointmentId),
    'Un cobro del período tiene un vínculo de factura inconsistente.');
    if (invoice.date > period.to) return { ...info, reason: 'La factura vinculada se emitió después del cierre seleccionado.' };
    return null; // This receipt was already reconciled in the invoice phase.
  }));
  return result.filter(Boolean);
}

async function readCashDistributionReport({ db, root, data, invoicePayments }) {
  const { stage, limit, readTime, after } = pageParameters(data);
  const invoices = stage === 0;
  let query;
  if (invoices) {
    // A former invoice can be unpaid at either bound or receive cash in this range.
    // Its current status and last update cannot prove its balances as of earlier dates.
    query = root.collection('documents').where('type', '==', 'invoice').orderBy(FieldPath.documentId());
    if (after) query = query.startAfter(after[1]);
  } else {
    const start = new Date(data.from + 'T00:00:00-04:00').toISOString();
    const end = new Date(Date.parse(data.to + 'T00:00:00-04:00') + DAY).toISOString();
    query = db.collection('payments').where('receivedAt', '>=', start).where('receivedAt', '<', end)
      .orderBy('receivedAt').orderBy(FieldPath.documentId());
    if (after) query = query.startAfter(...after);
  }
  try {
    return await db.runTransaction(async tx => {
      const page = await tx.get(query.limit(limit + 1));
      const docs = page.docs.slice(0, limit), time = readTime || page.readTime;
      const rows = [];
      if (invoices) {
        // Bound concurrent dependent queries to avoid bursts of reads for old settled records.
        for (let i = 0; i < docs.length; i += 4) {
          const part = await Promise.all(docs.slice(i, i + 4).map(doc => invoiceRow({ db, tx, root, doc, period: data, invoicePayments })));
          rows.push(...part.filter(Boolean));
        }
      }
      const unapplied = invoices ? [] : await unappliedReceipts({ tx, root, docs, period: data });
      const last = docs.at(-1);
      const next = page.size > limit ? encodeCursor(data, stage, time, [invoices ? last.id : last.data().receivedAt, last.id])
        : invoices ? encodeCursor(data, 2, time) : null;
      return { asOf: time.toDate().toISOString(), rows, unapplied, nextCursor: next ? CURSOR_PREFIX + next : null,
        ...(!next ? { replenishmentCursor: 'stock-funds-v1:' + encodeCursor(data, 0, time) } : {}) };
    }, readTime ? { readOnly: true, readTime } : { readOnly: true });
  } catch (err) {
    if (readTime && [9, 11].includes(err.code)) {
      throw Object.assign(new Error('El corte del reporte venció. Genera de nuevo el período.'), { code: 'report_expired', status: 409 });
    }
    throw err;
  }
}

module.exports = { readCashDistributionReport, invoiceRow };
