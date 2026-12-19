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
    if (Object.hasOwn(line, 'discountCents')) {
      copy.discountCents = unsigned(line.discountCents, 'allocation_policy');
      if (!copy.discountCents || !Number.isSafeInteger(copy.saleCents + copy.discountCents))
        fail('allocation_policy', 'El descuento de la línea requiere revisión.');
    }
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
    if (Object.hasOwn(line, 'operationsBps')) copy.operationsBps = unsigned(line.operationsBps, 'allocation_policy');
    if (copy.taxBps + copy.profitBps + copy.marketingBps + (copy.operationsBps ?? 0) > 10000) {
      fail('allocation_policy', 'La suma de los porcentajes supera el 100 %.');
    }
    for (const field of Object.values(COST_FIELDS)) copy[field] = unsigned(line[field], 'allocation_policy');
    gross += BigInt(copy.saleCents);
    return Object.freeze(copy);
  });
  const version = copies.some(line => line.discountCents) ? 3 :
    copies.some(line => Object.hasOwn(line, 'operationsBps')) ? 2 : 1;
  return Object.freeze({ version, totalCents: safeNumber(gross, 'allocation_policy'), lines: Object.freeze(copies) });
}

function buildAllocationSnapshot(lines) {
  const plan = normalizeSnapshot(lines);
  plannedBuckets(plan); // Validate combined costs, including free invoices, before persisting.
  return plan;
}

function rateTotal(lines, field) {
  return roundedRatio(lines.reduce((sum, line) => sum + BigInt(line.saleCents) * BigInt(line[field]), 0n), 10000n);
}

function replacement(line) {
  return Object.values(COST_FIELDS).reduce((sum, key) => sum + BigInt(line[key]), 0n);
}

// Discounted prices preserve replacement in cents and reserve tax on the net sale.
// The original item terms are weights, never invoice-wide percentages. Keep the
// invoice tax rounded once. Use largest remainders for the discounted lines so
// rounding a mixed sale does not push the regular lines below their own reserves.
function discountedLineAmounts(lines) {
  const funds = new Map();
  if (!lines.some(line => line.discountCents)) return funds;
  const regular = lines.filter(line => !line.discountCents);
  let taxCents = rateTotal(lines, 'taxBps') - rateTotal(regular, 'taxBps');
  const rows = lines.filter(line => line.discountCents).map(line => {
    const cost = replacement(line);
    const net = BigInt(line.saleCents);
    const levy = net * BigInt(line.taxBps);
    const floor = levy / 10000n;
    taxCents -= floor;
    if (net - cost < roundedRatio(levy, 10000n))
      fail('allocation_policy', 'El descuento deja la línea sin cobertura de reposición e impuestos.');
    return { line, cost, floor, free: net - cost - floor, remainder: levy % 10000n };
  });
  rows.sort((a, b) => Number(b.remainder - a.remainder));
  for (const { line, cost, floor, free, remainder } of rows) {
    const extra = taxCents && remainder && free ? 1n : 0n;
    taxCents -= extra;
    const available = free - extra;
    const gross = BigInt(line.saleCents) + BigInt(line.discountCents);
    const profit = gross * BigInt(line.profitBps);
    const marketing = gross * BigInt(line.marketingBps);
    // Without an explicit target the weight is the original operating remainder.
    // A shortfall at list price must never become a negative allocation weight.
    const operating = line.operationsBps == null
      ? gross * BigInt(10000 - line.taxBps) - profit - marketing - cost * 10000n
      : gross * BigInt(line.operationsBps);
    const split = profit || marketing
      ? apportion(available, { profit, marketing, operations: operating > 0n ? operating : 0n },
        ['profit', 'marketing', 'operations'])
      : { profit: 0, marketing: 0, operations: Number(available) };
    funds.set(line.lineId ?? line, { tax: Number(floor + extra), ...split });
  }
  if (taxCents) {
    // The final mixed-sale rounding cent can fall on a regular line only if
    // it is funded. A shortfall cannot be hidden in another item's reserve.
    const available = regular.reduce((sum, line) => sum + BigInt(line.saleCents) - replacement(line), 0n)
      - rateTotal(regular, 'taxBps') - rateTotal(regular, 'profitBps') - rateTotal(regular, 'marketingBps');
    if (taxCents > 1n || available < taxCents)
      fail('allocation_policy', 'El descuento deja un faltante al redondear el impuesto.');
  }
  return funds;
}

function plannedBuckets(plan) {
  const buckets = {};
  const discounted = [...discountedLineAmounts(plan.lines).values()];
  const regular = plan.lines.filter(line => !line.discountCents);
  for (const [key, field] of Object.entries(RATE_FIELDS)) {
    // Round each destination after combining its sales bases. Tiny invoice lines cannot multiply rounding.
    const total = key === 'tax' ? rateTotal(plan.lines, field) :
      rateTotal(regular, field) + discounted.reduce((sum, line) => sum + BigInt(line[key]), 0n);
    buckets[key] = safeNumber(total, 'allocation_policy');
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

function allocatedThrough(gross, planned, cash, version) {
  if (version === 3 && planned.operations >= 0) {
    // Split the cumulative receipt, never the individual payment. Each split gives a
    // new cent to exactly one branch. Protect fixed amounts from the highest-averages
    // rounding bias of a single split over all seven destinations.
    const portion = (received, amount, total) => total === 0 ? 0 :
      safeNumber(roundedRatio(BigInt(received) * BigInt(amount), BigInt(total)), 'allocation_policy');
    const tax = portion(cash, planned.tax, gross);
    const stock = planned.equipment + planned.materials + planned.consumables;
    const recovery = portion(cash - tax, stock, gross - planned.tax);
    return {
      tax,
      ...apportion(recovery, planned, ['equipment', 'materials', 'consumables']),
      ...apportion(cash - tax - recovery, planned, ['profit', 'marketing', 'operations']),
    };
  }
  if (planned.operations >= 0) return apportion(cash, planned, BUCKETS);
  // An underpriced sale can have greater reserve requirements than the cash received. Keep
  // the real shortfall explicit in operations, including when only part of the invoice is paid.
  const reserveTotal = BigInt(gross) - BigInt(planned.operations);
  const reserveDue = safeNumber(roundedRatio(BigInt(cash) * reserveTotal, BigInt(gross)), 'allocation_policy');
  return { ...apportion(reserveDue, planned, RESERVES), operations: cash - reserveDue };
}

function amounts(plan, before, through, issuedInPeriod) {
  return { plannedCents: plan, accrualInPeriodCents: issuedInPeriod ? plan : 0, beforeCents: before, periodCents: through - before,
    throughCents: through, pendingCents: plan - through };
}

// Operations is one signed cash destination. Its target and variance explain that
// destination rather than adding two more instructions for the administrator.
function operationsBreakdown(plan, actual, coveredBefore, coveredThrough, issuedInPeriod) {
  const explicit = plan.lines.filter(line => Object.hasOwn(line, 'operationsBps'));
  if (!explicit.length) return null;
  const weighted = explicit.reduce((sum, line) => sum + BigInt(line.saleCents) * BigInt(line.operationsBps), 0n);
  const target = safeNumber(roundedRatio(weighted, 10000n), 'allocation_policy');
  const variance = safeNumber(BigInt(actual.plannedCents) - BigInt(target), 'allocation_policy');
  function targetThrough(cash, available) {
    if (variance >= 0) return apportion(available, { target, variance }, ['target', 'variance']).target;
    if (actual.plannedCents >= 0) {
      // Preserve the real operating assignment even when the chosen price misses its goal.
      const shortfall = roundedRatio(BigInt(cash) * BigInt(-variance), BigInt(plan.totalCents));
      return safeNumber(BigInt(available) + shortfall, 'allocation_policy');
    }
    return safeNumber(roundedRatio(BigInt(cash) * BigInt(target), BigInt(plan.totalCents)), 'allocation_policy');
  }
  const before = targetThrough(coveredBefore, actual.beforeCents);
  const through = targetThrough(coveredThrough, actual.throughCents);
  return {
    target: amounts(target, before, through, issuedInPeriod),
    variance: amounts(variance, actual.beforeCents - before, actual.throughCents - through, issuedInPeriod),
    targetLineCount: explicit.length, legacyLineCount: plan.lines.length - explicit.length,
  };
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
    if (receipt.kind === 'deposit_refund') {
      if (!Number.isSafeInteger(receipt.amountCents) || receipt.amountCents >= 0 || !receipt.originalReceiptId ||
          receipt.status !== 'recorded') fail('allocation_receipts', 'Review the deposit refund.');
    } else unsigned(receipt.amountCents, 'allocation_receipts');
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
  // Signed outflows must correspond to a real earlier deposit, even after conversion.
  const returned = new Map();
  for (const entry of seen.values()) {
    if (entry.kind !== 'deposit_refund') continue;
    const origin = seen.get(entry.originalReceiptId);
    const total = (returned.get(entry.originalReceiptId) || 0) - entry.amountCents;
    if (!origin || origin.status !== 'recorded' || origin.date > entry.date ||
        !Number.isSafeInteger(total) || total > origin.amountCents)
      fail('allocation_receipts', 'Review this deposit and its refunds.');
    returned.set(entry.originalReceiptId,total);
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
  const issuedInPeriod = invoiceDate >= from;
  const result = {
    grossCents: totalCents, accrualInPeriodCents: issuedInPeriod ? totalCents : 0, ...cash,
    outstandingCents: totalCents - coveredThrough, overpaymentCents: cash.cashThroughCents - coveredThrough,
    overpaymentInPeriodCents: cash.cashInPeriodCents - coveredInPeriod,
    allocatedCashInPeriodCents: 0, unallocatedCashInPeriodCents: cash.cashInPeriodCents,
    buckets: null, operationsBreakdown: null, status: 'missing_policy', policyIssue: null,
  };
  if (!snapshot) return { ...result, policyIssue: 'missing' };
  if (![1, 2, 3].includes(snapshot.version)) return { ...result, policyIssue: 'unsupported_version' };
  if (snapshot.totalCents !== totalCents) return { ...result, policyIssue: 'total_mismatch' };
  let plan, planned;
  try {
    plan = normalizeSnapshot(snapshot.lines);
    if (plan.version !== snapshot.version) return { ...result, policyIssue: 'invalid' };
    if (plan.totalCents !== totalCents) return { ...result, policyIssue: 'total_mismatch' };
    planned = plannedBuckets(plan);
  } catch (err) {
    if (err.code !== 'allocation_policy') throw err;
    return { ...result, policyIssue: 'invalid' };
  }
  const before = allocatedThrough(totalCents, planned, coveredBefore, plan.version);
  const through = allocatedThrough(totalCents, planned, coveredThrough, plan.version);
  const buckets = {};
  for (const key of BUCKETS) {
    buckets[key] = amounts(planned[key], before[key], through[key], issuedInPeriod);
  }
  return { ...result, buckets, operationsBreakdown: operationsBreakdown(plan, buckets.operations, coveredBefore, coveredThrough, issuedInPeriod),
    status: 'complete', allocatedCashInPeriodCents: coveredInPeriod,
    unallocatedCashInPeriodCents: cash.cashInPeriodCents - coveredInPeriod };
}

module.exports = { buildAllocationSnapshot, discountedLineAmounts, invoiceCashAllocation, apportion };
