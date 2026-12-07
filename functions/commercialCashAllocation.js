'use strict';

const RATE_FIELDS = { tax: 'taxBps', profit: 'profitBps', marketing: 'marketingBps' };
const COST_FIELDS = { equipment: 'equipmentCostCents', materials: 'materialsCostCents', consumables: 'consumablesCostCents' };
const RESERVES = [...Object.keys(RATE_FIELDS), ...Object.keys(COST_FIELDS)];
const BUCKETS = [...RESERVES, 'operations'];
const MAX_INTEGER = BigInt(Number.MAX_SAFE_INTEGER);

function fail(code, message) {
  throw Object.assign(new Error(message), { code, status: 409 });
}

function unsigned(value, code) {
  if (!Number.isSafeInteger(value) || value < 0) fail(code, 'Se requiere un importe entero y no negativo en centavos.');
  return value;
}

function safeNumber(amount, code) {
  if (amount > MAX_INTEGER || amount < -MAX_INTEGER) fail(code, 'El importe supera la precisión permitida.');
  return Number(amount);
}

function validDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const time = Date.parse(date + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date;
}

function roundedRatio(numerator, denominator) {
  return (2n * numerator + denominator) / (2n * denominator);
}

function normalizeSnapshot(lines) {
  if (!Array.isArray(lines) || !lines.length || lines.length > 100) {
    fail('allocation_policy', 'Indica las reglas y los costos de cada línea.');
  }
  const ids = new Set();
  let gross = 0n;
  const copies = lines.map(line => {
    if (!line || typeof line !== 'object') fail('allocation_policy', 'Falta una línea del plan.');
    const copy = { saleCents: unsigned(line.saleCents, 'allocation_policy') };
    if (line.lineId !== undefined) {
      if (typeof line.lineId !== 'string' || !line.lineId.trim() || line.lineId.length > 180 || ids.has(line.lineId)) {
        fail('allocation_policy', 'Las líneas del plan deben tener identificadores distintos.');
      }
      ids.add(line.lineId);
      copy.lineId = line.lineId;
    }
    for (const field of Object.values(RATE_FIELDS)) {
      const rate = unsigned(line[field], 'allocation_policy');
      if (rate > 10000) fail('allocation_policy', 'Cada porcentaje debe estar entre 0 y 100 %.');
      copy[field] = rate;
    }
    if (copy.taxBps + copy.profitBps + copy.marketingBps > 10000) {
      fail('allocation_policy', 'La suma de los porcentajes supera el 100 %.');
    }
    for (const field of Object.values(COST_FIELDS)) copy[field] = unsigned(line[field], 'allocation_policy');
    gross += BigInt(copy.saleCents);
    return Object.freeze(copy);
  });
  return Object.freeze({ version: 1, totalCents: safeNumber(gross, 'allocation_policy'), lines: Object.freeze(copies) });
}

function buildAllocationSnapshot(lines) {
  const plan = normalizeSnapshot(lines);
  plannedBuckets(plan); // Validate combined costs, including free invoices, before persisting.
  return plan;
}

function plannedBuckets(plan) {
  const buckets = {};
  for (const [key, field] of Object.entries(RATE_FIELDS)) {
    // Round each destination after combining its sales bases. Tiny invoice lines cannot multiply rounding.
    const weightedSales = plan.lines.reduce((sum, line) => sum + BigInt(line.saleCents) * BigInt(line[field]), 0n);
    buckets[key] = safeNumber(roundedRatio(weightedSales, 10000n), 'allocation_policy');
  }
  for (const [key, field] of Object.entries(COST_FIELDS)) {
    const cost = plan.lines.reduce((sum, line) => sum + BigInt(line[field]), 0n);
    buckets[key] = safeNumber(cost, 'allocation_policy');
  }
  const reserves = RESERVES.reduce((sum, key) => sum + BigInt(buckets[key]), 0n);
  safeNumber(reserves, 'allocation_policy');
  if (plan.totalCents === 0 && reserves > 0n) fail('allocation_policy', 'Una factura gratuita con costos requiere revisión.');
  buckets.operations = safeNumber(BigInt(plan.totalCents) - reserves, 'allocation_policy');
  return buckets;
}

// A highest-averages allocation distributes indivisible cents monotonically. The lower quotas
// already belong to the first "cash" cents; fewer than one extra cent per destination remains.
// Integer cross-products and fixed destination order resolve equal quotients deterministically.
function apportion(cash, weights, keys) {
  const weightSum = keys.reduce((sum, key) => sum + BigInt(weights[key]), 0n);
  const paid = {};
  let remaining = BigInt(cash);
  for (const key of keys) {
    const floor = weightSum ? BigInt(cash) * BigInt(weights[key]) / weightSum : 0n;
    paid[key] = Number(floor);
    remaining -= floor;
  }
  while (remaining > 0n) {
    let winner = keys[0];
    for (const key of keys.slice(1)) {
      if (BigInt(weights[key]) * (BigInt(paid[winner]) + 1n) >
          BigInt(weights[winner]) * (BigInt(paid[key]) + 1n)) winner = key;
    }
    paid[winner] += 1;
    remaining -= 1n;
  }
  return paid;
}

function allocatedThrough(gross, planned, cash) {
  if (planned.operations >= 0) return apportion(cash, planned, BUCKETS);
  // An underpriced sale can have greater reserve requirements than the cash received. Keep
  // the real shortfall explicit in operations, including when only part of the invoice is paid.
  const reserveTotal = BigInt(gross) - BigInt(planned.operations);
  const reserveDue = safeNumber(roundedRatio(BigInt(cash) * reserveTotal, BigInt(gross)), 'allocation_policy');
  return { ...apportion(reserveDue, planned, RESERVES), operations: cash - reserveDue };
}

function paymentTotals(receipts, from, to) {
  if (!Array.isArray(receipts)) fail('allocation_receipts', 'Falta el historial de cobros.');
  const seen = new Map();
  let before = 0n;
  let inPeriod = 0n;
  for (const receipt of receipts) {
    if (!receipt || typeof receipt.id !== 'string' || !receipt.id.trim() || !validDate(receipt.date) ||
        !['recorded', 'voided'].includes(receipt.status)) {
      fail('allocation_receipts', 'Revisa la identidad, fecha y estado de los cobros.');
    }
    unsigned(receipt.amountCents, 'allocation_receipts');
    if (receipt.amountCents === 0) fail('allocation_receipts', 'El recibo debe indicar un importe positivo.');
    const previous = seen.get(receipt.id);
    if (previous) {
      if (previous.date !== receipt.date || previous.amountCents !== receipt.amountCents || previous.status !== receipt.status) {
        fail('allocation_receipts', 'Existen versiones contradictorias del mismo cobro.');
      }
      continue;
    }
    seen.set(receipt.id, receipt);
    if (receipt.status === 'voided' || receipt.date > to) continue;
    if (receipt.date < from) before += BigInt(receipt.amountCents);
    else inPeriod += BigInt(receipt.amountCents);
  }
  return {
    cashBeforeCents: safeNumber(before, 'allocation_receipts'),
    cashInPeriodCents: safeNumber(inPeriod, 'allocation_receipts'),
    cashThroughCents: safeNumber(before + inPeriod, 'allocation_receipts'),
  };
}

function invoiceCashAllocation({ invoiceDate, totalCents, snapshot, receipts, from, to }) {
  if (!validDate(from) || !validDate(to) || from > to || !validDate(invoiceDate) || invoiceDate > to) {
    fail('allocation_period', 'Selecciona un intervalo válido y una factura emitida antes del cierre.');
  }
  unsigned(totalCents, 'allocation_invoice');
  const cash = paymentTotals(receipts, from, to);
  const coveredBefore = Math.min(totalCents, cash.cashBeforeCents);
  const coveredThrough = Math.min(totalCents, cash.cashThroughCents);
  const coveredInPeriod = coveredThrough - coveredBefore;
  const result = {
    grossCents: totalCents, accrualInPeriodCents: invoiceDate >= from ? totalCents : 0, ...cash,
    outstandingCents: totalCents - coveredThrough, overpaymentCents: cash.cashThroughCents - coveredThrough,
    overpaymentInPeriodCents: cash.cashInPeriodCents - coveredInPeriod,
    allocatedCashInPeriodCents: 0, unallocatedCashInPeriodCents: cash.cashInPeriodCents,
    buckets: null, status: 'missing_policy', policyIssue: null,
  };
  if (!snapshot) return { ...result, policyIssue: 'missing' };
  if (snapshot.version !== 1) return { ...result, policyIssue: 'unsupported_version' };
  if (snapshot.totalCents !== totalCents) return { ...result, policyIssue: 'total_mismatch' };
  let planned;
  try {
    const plan = normalizeSnapshot(snapshot.lines);
    if (plan.totalCents !== totalCents) return { ...result, policyIssue: 'total_mismatch' };
    planned = plannedBuckets(plan);
  } catch (err) {
    if (err.code !== 'allocation_policy') throw err;
    return { ...result, policyIssue: 'invalid' };
  }
  const before = allocatedThrough(totalCents, planned, coveredBefore);
  const through = allocatedThrough(totalCents, planned, coveredThrough);
  const buckets = {};
  for (const key of BUCKETS) {
    buckets[key] = { plannedCents: planned[key], beforeCents: before[key], periodCents: through[key] - before[key],
      throughCents: through[key], pendingCents: planned[key] - through[key] };
  }
  return { ...result, buckets, status: 'complete', allocatedCashInPeriodCents: coveredInPeriod,
    unallocatedCashInPeriodCents: cash.cashInPeriodCents - coveredInPeriod };
}

module.exports = { buildAllocationSnapshot, invoiceCashAllocation };
