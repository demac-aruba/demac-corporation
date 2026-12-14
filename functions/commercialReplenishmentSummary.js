'use strict';

const { arubaDate } = require('./commercialSalesTax');
const stockFunds = ['equipment', 'materials', 'consumables'];

// Close a full Aruba calendar week so a Sunday dispatch is never skipped.
// Cash/Accrued has a separate, user-selectable reporting period.
function lastCompletedStockWeek(reference = new Date()) {
  const today = new Date(arubaDate(reference) + 'T00:00:00Z');
  const daysSinceMonday = (today.getUTCDay() + 6) % 7;
  today.setUTCDate(today.getUTCDate() - daysSinceMonday - 1);
  const to = today.toISOString().slice(0, 10);
  today.setUTCDate(today.getUTCDate() - 6);
  return { from: today.toISOString().slice(0, 10), to };
}

function add(a, b) {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || !Number.isSafeInteger(a + b))
    throw Error('Los importes de reposición requieren conciliación.');
  return a + b;
}

// A physical breakdown of a subset of the existing ledger. These amounts must
// never be added again to the fund target or inferred from the number of jobs.
function internalDispatches(entries, warnings, from, to) {
  const rows = entries.filter(e => e.kind === 'physical' && e.bucket === 'consumables' &&
    e.itemKind === 'material' && e.date >= from && e.date <= to);
  const incomplete = warnings.some(w => w.reason === 'movement_cost' &&
    (!w.date || (w.date >= from && w.date <= to)) &&
    (!w.bucket || w.bucket === 'consumables') && w.itemKind !== 'product');
  const seen = new Set();
  let vanCents = 0, directCents = 0, returnCents = 0;
  for (const e of rows) {
    if (!e.movementId || seen.has(e.movementId)) throw Error('Revisa la identidad del despacho.');
    seen.add(e.movementId);
    if (e.type === 'transfer_out' && e.amountCents >= 0) vanCents = add(vanCents, e.amountCents);
    else if (e.type === 'transfer_in' && e.amountCents <= 0) returnCents = add(returnCents, -e.amountCents);
    else if (['issue_to_work_order','stock_damage','stock_loss','stock_waste','stock_internal_use'].includes(e.type) && e.amountCents >= 0)
      directCents = add(directCents, e.amountCents);
    else throw Error('Revisa el tipo y el importe del movimiento de insumos.');
  }
  const netCents = add(add(vanCents, directCents), -returnCents);
  return incomplete
    ? { rows, vanCents: null, directCents: null, returnCents: null, netCents: null }
    : { rows, vanCents, directCents, returnCents, netCents };
}

// Net cash against physical cost only when a saved fulfillment identifies its sale movement.
// Fungible stock in one van carries the historical dispatch valuation for the same SKU.
function summarizeReplenishment(opening, entries, warnings) {
  const funds = new Map(stockFunds.map(bucket => {
    const start = opening?.buckets[bucket];
    return [bucket, {bucket, periodPhysicalCents:0, periodCashCents:0, periodTransferredCents:0,
      physicalCents:start?.physicalCents ?? 0, cashCents:start?.cashCents ?? 0,
      transferredCents:start?.transferredCents ?? 0,
      knownCashTransfers:start?.transferredFromCashCents ?? 0,
      unclassifiedTransfers:start?.transferredFromCashCents == null ? (start?.transferredCents ?? 0) : 0, positions:new Map(), issues:[],
      complete:Boolean(opening) && !warnings.some(w => !w.bucket || w.bucket === bucket)}];
  }));
  function position(fund, itemKind, itemId) {
    const key = JSON.stringify([itemKind,itemId]);
    if (!fund.positions.has(key)) fund.positions.set(key, {itemKind,itemId,physicalCents:0,cashCents:0,receipts:[],returns:[],deliveries:new Map()});
    return fund.positions.get(key);
  }
  for (const fund of funds.values()) {
    let physical = 0, cash = 0;
    for (const row of (opening?.positions || []).filter(r => r.bucket === fund.bucket)) {
      const p = position(fund,row.itemKind,row.itemId);
      physical = add(physical,row.physicalCents);
      cash = add(cash,row.cashCents);
      p.physicalCents = add(p.physicalCents,row.physicalCents);
      p.cashCents = add(p.cashCents,row.cashCents);
      if (row.deliveryId) {
        p.deliveries.set(row.deliveryId,{saleId:row.invoiceId,matchedPhysicalCents:row.physicalCents,movementId:row.deliveryId});
        p.receipts.push({invoiceId:row.invoiceId,deliveryId:row.deliveryId,amountCents:row.cashCents});
      }
    }
    if (physical !== fund.physicalCents || cash !== fund.cashCents) {
      fund.complete = false;
      fund.issues.push('El saldo inicial requiere desglose por artículo.');
    }
  }
  const seen = new Set();
  for (const entry of entries) {
    if (seen.has(entry.key) || !funds.has(entry.bucket)) throw Error('Partida duplicada o fondo incorrecto.');
    seen.add(entry.key);
    const fund = funds.get(entry.bucket);
    if (entry.kind === 'bank') {
      fund.transferredCents = add(fund.transferredCents,entry.amountCents);
      fund.periodTransferredCents = add(fund.periodTransferredCents,entry.periodCents);
      if (entry.fromCashCents == null) fund.unclassifiedTransfers = add(fund.unclassifiedTransfers,entry.amountCents);
      else fund.knownCashTransfers = add(fund.knownCashTransfers,entry.fromCashCents);
      continue;
    }
    const cash = entry.kind === 'cash';
    if (!cash && entry.kind !== 'physical') throw Error('Movimiento de reposición desconocido.');
    const totalField = cash ? 'cashCents' : 'physicalCents';
    const periodField = cash ? 'periodCashCents' : 'periodPhysicalCents';
    fund[totalField] = add(fund[totalField],entry.amountCents);
    fund[periodField] = add(fund[periodField],entry.periodCents);
    if (!entry.itemId || !['product','material'].includes(entry.itemKind)) fund.complete = false;
    else {
      const p = position(fund,entry.itemKind,entry.itemId);
      p[totalField] = add(p[totalField],entry.amountCents);
      if (cash) p.receipts.push(entry);
      else if (entry.type === 'customer_return') p.returns.push(entry);
      else if (entry.saleId) {
        if (!Number.isSafeInteger(entry.matchedPhysicalCents) || entry.matchedPhysicalCents < 0) {
          fund.complete = false;
          fund.issues.push('Falta el costo entregado en ' + entry.movementId + '.');
        } else p.deliveries.set(entry.movementId,entry);
      }
    }
  }
  return [...funds.values()].map(({positions,complete,knownCashTransfers,unclassifiedTransfers,...fund}) => {
    let target = 0, covered = 0;
    for (const p of positions.values()) {
      // Read all pages before matching returns. Their posting date may be in a different period.
      for (const row of p.returns) {
        const delivery = p.deliveries.get(row.originalMovementId);
        if (!delivery || !row.originalSaleId || delivery.saleId !== row.originalSaleId || row.amountCents > 0 ||
            -row.amountCents > delivery.matchedPhysicalCents) {
          complete = false;
          fund.issues.push('Revisa el costo y la entrega original de la devolución ' + row.movementId + '.');
        } else p.deliveries.set(row.originalMovementId, { ...delivery,
          matchedPhysicalCents:add(delivery.matchedPhysicalCents,row.amountCents) });
      }
      let assignedPhysical = 0, assignedCash = 0, matched = 0;
      for (const delivery of p.deliveries.values()) assignedPhysical = add(assignedPhysical,delivery.matchedPhysicalCents);
      const cashByDelivery = new Map();
      for (const cash of p.receipts) {
        if (!cash.deliveryId) continue;
        const d = p.deliveries.get(cash.deliveryId);
        if (!d || d.saleId !== cash.invoiceId) {
          complete = false;
          fund.issues.push('Revisa la entrega ' + cash.deliveryId + ' de ' + cash.invoiceId + '.');
          continue;
        }
        assignedCash = add(assignedCash,cash.amountCents);
        cashByDelivery.set(d.movementId,add(cashByDelivery.get(d.movementId) || 0,cash.amountCents));
      }
      for (const [id,cash] of cashByDelivery) matched = add(matched,Math.min(cash,p.deliveries.get(id).matchedPhysicalCents));
      if (p.physicalCents < assignedPhysical || p.cashCents < assignedCash ||
          (p.physicalCents > assignedPhysical && p.cashCents > assignedCash)) {
        complete = false;
        fund.issues.push('Conciliar los despachos y cobros de ' + p.itemId + ' con sus entregas.');
      }
      covered = add(covered,matched);
      target = add(target,add(add(p.physicalCents,p.cashCents),-matched));
    }
    const due = Math.max(0,add(target,-fund.transferredCents));
    const cashAvailable = Math.max(0,add(fund.cashCents,-knownCashTransfers));
    const upperCash = Math.min(due,cashAvailable);
    const lowerCash = Math.min(due,Math.max(0,add(cashAvailable,-unclassifiedTransfers)));
    const sourcesKnown = complete && upperCash === lowerCash;
    if (complete && !sourcesKnown) fund.issues.push('Indica el origen de las transferencias para separar Cash y adelantos.');
    return {...fund, targetCents:complete?target:null, coveredByCashCents:complete?covered:null,
      netDueCents:complete?due:null, dueFromCashCents:sourcesKnown?upperCash:null,
      advanceNeededCents:sourcesKnown?add(due,-upperCash):null,
      excessTransferredCents:complete?Math.max(0,add(fund.transferredCents,-target)):null};
  });
}

module.exports = { stockFunds, summarizeReplenishment, lastCompletedStockWeek, internalDispatches };
