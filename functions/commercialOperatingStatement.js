'use strict';

const { isDeepStrictEqual } = require('node:util');
const { arubaDate } = require('./commercialSalesTax');
const { adjustmentBalance, verifyPostedAdjustments } = require('./commercialAdjustments');

function verify(valid) {
  if (!valid) throw Object.assign(new Error('Los documentos, movimientos o importes del período requieren conciliación.'), {
    code: 'report_reconciliation', status: 409,
  });
}
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,180}$/.test(value);
const positive = cents => Number.isSafeInteger(cents) && cents > 0;
const unclassified = { accountId: '', accountCode: '', accountName: '', accountPath: '', accountHierarchy: [] };

async function lookup(reader, root, collection, keys) {
  const ids = [...new Set(keys)];
  if (!ids.length) return new Map();
  verify(ids.every(identifier));
  const docs = await reader.getAll(...ids.map(id => root.collection(collection).doc(id)));
  return new Map(docs.map(doc => [doc.id, doc.data()]));
}

async function verifyReportAdjustments(reader, db, docs) {
  for (const doc of docs) {
    const invoice = doc.data();
    if (invoice.type !== 'invoice' || !Object.hasOwn(invoice, 'adjustments')) continue;
    verify(invoice.id === doc.id && Array.isArray(invoice.adjustments) && invoice.adjustments.every(a => identifier(a?.id)));
    adjustmentBalance(invoice);
    await verifyPostedAdjustments(invoice, async path => (await reader.get(db.doc(path))).data());
  }
}

// A credit corrects the original revenue classification. A refund reduces
// receipts only. Both retain their own issue date, even for an older invoice.
async function adjustmentRows(reader, root, docs) {
  const invoices = await lookup(reader, root, 'documents', docs.map(d => d.data().invoiceId));
  for (const invoice of invoices.values()) {
    verify(invoice);
    adjustmentBalance(invoice);
  }
  return docs.flatMap(doc => {
    const event = doc.data();
    const invoice = invoices.get(event.invoiceId);
    verify(event.id === doc.id && event.number === doc.id && event.currency === 'AWG' &&
      positive(event.amountCents) && invoice?.type === 'invoice' && invoice.status === 'issued' &&
      invoice.id === event.invoiceId && invoice.currency === event.currency && invoice.customerId === event.customerId &&
      invoice.date <= event.date && Number.isFinite(Date.parse(event.createdAt)) &&
      arubaDate(new Date(event.createdAt)) === event.date &&
      Array.isArray(invoice.adjustments) && invoice.adjustments.some(item => isDeepStrictEqual(item, event)));
    const base = {
      date: event.date, documentId: doc.id, number: event.number, invoiceId: event.invoiceId,
      description: event.reason, reference: event.reference || '', method: event.method || '',
      party: invoice.customerName || invoice.customerId, currency: 'AWG',
    };
    if (event.type === 'refund') {
      verify(event.method && event.reference);
      return [{ ...base, ...unclassified, kind: 'refund', lineId: doc.id, amountCents: -event.amountCents }];
    }
    verify(event.type === 'credit_note' && Array.isArray(event.lines) && event.lines.length > 0 &&
      new Set(event.lines.map(line => line.lineId)).size === event.lines.length);
    let sum = 0;
    const rows = event.lines.map(line => {
      const original = invoice.lines.find(item => item.id === line.lineId);
      const account = line.account;
      verify(original && positive(line.amountCents) && line.amountCents <= original.totalCents &&
        account?.type === 'income' && account.id === original.accountId && isDeepStrictEqual(original.account, account) &&
        Array.isArray(account.path) && account.path.at(-1)?.id === account.id);
      sum += line.amountCents;
      return { ...base, kind: 'credit_note', lineId: line.lineId, amountCents: -line.amountCents,
        ...(line.returnMovementId ? { returnMovementId: line.returnMovementId, quantity: line.returnedQuantity,
          unit: original.inventoryUnit || '' } : {}),
        accountId: account.id, accountCode: account.code, accountName: account.name,
        accountHierarchy: account.path.map(({id,code,name}) => ({id,code,name})),
        accountPath: account.path.map(p => p.name).join(' / '),
        itemKind: original.kind, catalogItemId: original.catalogItemId || '', sku: original.sku || '' };
    });
    verify(sum === event.amountCents);
    return rows;
  });
}

const movementKinds = {
  commercial_reservation_committed: 'delivery',
  issue_to_work_order: 'work_order',
  customer_return: 'return',
  stock_damage: 'loss',
  stock_loss: 'loss',
  stock_waste: 'loss',
  stock_internal_use: 'internal_use',
  transfer_variance: 'review',
  stock_count_adjustment: 'review',
};

function movementRow(doc, event, sale, original) {
  const move = doc.data();
  const kind = movementKinds[move.type];
  verify(move.id === doc.id && move.itemId && Number.isFinite(move.quantity) && move.quantity > 0 &&
    Number.isFinite(Date.parse(move.occurredAt)));
  const date = arubaDate(new Date(move.occurredAt));
  const base = {
    ...unclassified, kind, date, documentId: doc.id, lineId: doc.id, movementType: move.type,
    number: move.saleId || move.workOrderId || move.originalSaleId || move.transferId || doc.id,
    invoiceId: move.saleId || move.originalSaleId || '', movementId: doc.id,
    description: move.itemName || move.itemId, party: '', itemKind: move.itemKind,
    catalogItemId: move.itemId, quantity: move.quantity, unit: move.unit || '', rollId: move.rollId || '',
    locationId: move.sourceLocationId || move.destinationLocationId || '',
    reference: move.originalMovementId || move.workOrderId || move.transferId || '',
    sourceExpenseId: event?.costEvidence?.sourceExpenseId || '', sourceLineId: event?.costEvidence?.sourceLineId || '',
    currency: 'AWG',
  };
  const review = reviewReason => ({ ...base, kind: 'review', amountCents: null, reviewReason });
  if (kind === 'review') return review('Diferencia de inventario pendiente de clasificación.');
  if (!event) return review('Falta la valoración del movimiento.');
  verify(event.movementId === doc.id && event.itemId === move.itemId && event.itemKind === move.itemKind &&
    event.quantity === move.quantity && event.type === move.type && event.date === date &&
    (event.rollId || '') === (move.rollId || '') && (event.sourceLocationId || '') === (move.sourceLocationId || ''));
  // Replenishment may be zero for a funded van. It must never replace the
  // amount linked to the actual sale, or be counted a second time on dispatch.
  let amountCents = event.costCents;
  if (kind === 'delivery') {
    const { invoice, delivery } = sale || {};
    if (!invoice || !delivery) return review('Falta el vínculo entre entrega y línea facturada.');
    const line = invoice.lines.find(item => item.id === delivery.lineId);
    verify(invoice.type === 'invoice' && invoice.status === 'issued' && invoice.id === move.saleId &&
      invoice.customerId === move.customerId && invoice.date <= date && invoice.currency === 'AWG' &&
      delivery.status === 'delivered' && delivery.invoiceId === invoice.id && delivery.movementId === doc.id &&
      delivery.productId === move.itemId && delivery.quantity === move.quantity &&
      delivery.reservationId === move.reservationId && delivery.locationId === move.sourceLocationId &&
      line?.kind === 'product' && line.catalogItemId === move.itemId && line.quantity === move.quantity &&
      event.saleId === move.saleId && event.reservationId === move.reservationId);
    Object.assign(base, { lineId: line.id, sku: line.sku || '', party: invoice.customerName || invoice.customerId });
    amountCents = event.matchedPhysicalCents;
  } else if (kind === 'work_order') {
    verify(move.workOrderId && event.workOrderId === move.workOrderId);
    // Before the separate cost field, hub and measured-roll issues were valued
    // on consumption. An undocumented van issue cannot infer a cost of zero.
    if (!Object.hasOwn(event, 'costCents') &&
        (move.rollId || ['WH-MAIN', 'OFFICE-MAIN'].includes(move.sourceLocationId))) amountCents = event.amountCents;
  } else if (kind === 'return') {
    verify(move.inspected === true && identifier(event.originalMovementId) && identifier(event.originalSaleId) &&
      move.originalMovementId === event.originalMovementId && move.originalSaleId === event.originalSaleId &&
      event.destinationLocationId === move.destinationLocationId && event.costCents === event.amountCents);
    if (!original || original.matchedPhysicalCents == null) return review('Falta el costo de la entrega original.');
    const total = Math.round(original.quantity * 1000), units = Math.round(move.quantity * 1000);
    const cost = original.matchedPhysicalCents;
    verify(original.type === 'commercial_reservation_committed' && original.movementId === event.originalMovementId &&
      original.saleId === event.originalSaleId && original.itemId === event.itemId && original.itemKind === event.itemKind &&
      original.bucket === event.bucket && original.date <= date && Number.isSafeInteger(total) && total / 1000 === original.quantity &&
      Number.isSafeInteger(units) && units / 1000 === move.quantity && units > 0 && total >= units &&
      Number.isSafeInteger(cost) && cost >= 0);
    if (amountCents != null) {
      // A difference of two cumulatively rounded cuts can be either integer
      // neighbour of the exact pro-rata value, never outside those bounds.
      const numerator = BigInt(cost) * BigInt(units);
      verify(Number.isSafeInteger(amountCents) &&
        BigInt(-amountCents) >= numerator / BigInt(total) &&
        BigInt(-amountCents) <= (numerator + BigInt(total - 1)) / BigInt(total));
    }
  }
  if (amountCents == null) return review('Falta el costo de salida documentado.');
  verify(Number.isSafeInteger(amountCents) && (kind === 'return' ? amountCents <= 0 : amountCents >= 0));
  return { ...base, amountCents };
}

async function movementRows(reader, root, docs) {
  const selected = docs.filter(doc => {
    const m = doc.data();
    return Object.hasOwn(movementKinds, m.type) && ['product','material'].includes(m.itemKind) &&
      (m.type !== 'stock_count_adjustment' || m.resultingOnHand < m.previousOnHand);
  });
  if (!selected.length) return [];
  const originals = selected.filter(doc => doc.data().type === 'customer_return').map(doc => doc.data().originalMovementId);
  const values = await lookup(reader, root, 'stockReplenishmentEvents', [...selected.map(doc => doc.id), ...originals]);
  const funded = selected.filter(doc => !values.get(doc.id) && doc.data().type === 'issue_to_work_order');
  for (const [id, rec] of await lookup(reader, root, 'stockTransferValues', funded.map(doc => doc.id))) values.set(id, rec);
  const deliveries = selected.filter(doc => doc.data().type === 'commercial_reservation_committed' && identifier(doc.data().saleId));
  const invoices = await lookup(reader, root, 'documents', deliveries.map(d => d.data().saleId));
  const sales = new Map();
  for (let i = 0; i < deliveries.length; i += 6) {
    await Promise.all(deliveries.slice(i, i + 6).map(async doc => {
      const invoice = invoices.get(doc.data().saleId);
      if (!invoice) return;
      const saved = await reader.get(root.collection('documents').doc(doc.data().saleId)
        .collection('fulfillments').where('movementId', '==', doc.id).limit(2));
      verify(saved.size <= 1);
      const delivery = saved.docs[0]?.data();
      if (delivery) verify(delivery.lineId === saved.docs[0].id);
      sales.set(doc.id, { invoice, delivery });
    }));
  }
  return selected.map(doc => movementRow(doc, values.get(doc.id), sales.get(doc.id), values.get(doc.data().originalMovementId)));
}

module.exports = { adjustmentRows, movementRows, verifyReportAdjustments };
