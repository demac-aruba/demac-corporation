'use strict';

const { buildAllocationSnapshot, invoiceCashAllocation } = require('./commercialCashAllocation');

function check(ok) {
  if (!ok) throw Object.assign(Error('Revisa las notas de crédito, reembolsos y cobros de la factura.'),
    { code: 'report_reconciliation', status: 409 });
}

// Original receipts and issued terms are immutable. Rebuild the plan at each
// boundary so a future adjustment can never rewrite a previous close. The
// payment reader independently checks event references, identity and counters.
function netAllocation(metrics, events) {
  const { from, to, snapshot, invoiceDate, totalCents } = metrics;
  const original = invoiceCashAllocation(metrics);
  const active = events.filter(e => e.date <= to);
  if (!active.length) return { allocation: original, before: snapshot, through: snapshot };
  const inPeriod = active.filter(e => e.date >= from);
  function state(prior) {
    const netByLine = new Map(), returned = new Map();
    let credits = 0, refunds = 0;
    for (const e of active) {
      if (prior && e.date >= from) continue;
      check(e.date >= invoiceDate && Number.isSafeInteger(e.amountCents) && e.amountCents > 0);
      if (e.type === 'refund') refunds += e.amountCents;
      else {
        check(e.type === 'credit_note' && Array.isArray(e.lines));
        let sum = 0;
        for (const line of e.lines) {
          check(Number.isSafeInteger(line.amountCents) && line.amountCents > 0);
          sum += line.amountCents;
          if (line.returnMovementId) {
            const mills = Math.round(line.returnedQuantity * 1000);
            check(Number.isSafeInteger(mills) && mills > 0 && mills / 1000 === line.returnedQuantity);
            returned.set(line.lineId, (returned.get(line.lineId) || 0) + mills);
          }
          netByLine.set(line.lineId, (netByLine.get(line.lineId) || 0) + line.amountCents);
        }
        check(sum === e.amountCents);
        credits += sum;
      }
    }
    const sale = totalCents - credits;
    const cash = (prior ? original.cashBeforeCents : original.cashThroughCents) - refunds;
    check(sale >= 0 && cash >= 0 && refunds <= credits);
    let plan = original.buckets ? snapshot : null;
    if (plan && credits) {
      const lines = plan.lines.map(line => {
        const amount = netByLine.get(line.lineId);
        if (!amount) return line;
        check(line.saleCents >= amount);
        // A partial price correction retains fixed replacement; a fully reversed
        // sale has no sales allocation. Its physical cost persists until return.
        const saleCents = line.saleCents - amount;
        const units = returned.get(line.lineId) || 0;
        if (units) {
          // Only an explicitly linked, inspected physical return changes
          // the number of units whose replacement must be protected.
          const quantity = metrics.invoiceLines?.find(l => l.id === line.lineId)?.quantity;
          const total = Math.round(quantity * 1000);
          check(Number.isSafeInteger(total) && total / 1000 === quantity && total >= units);
          const remaining = cents => cents - Number((2n * BigInt(cents) * BigInt(units) + BigInt(total)) / (2n * BigInt(total)));
          const basis = { ...line, equipmentCostCents:remaining(line.equipmentCostCents),
            materialsCostCents:remaining(line.materialsCostCents), consumablesCostCents:remaining(line.consumablesCostCents) };
          const discount = remaining(line.saleCents + (line.discountCents || 0)) - saleCents;
          if (saleCents) {
            basis.saleCents = saleCents;
            if (discount > 0) basis.discountCents = discount;
            else delete basis.discountCents;
            return basis;
          }
        }
        if (!saleCents) {
          const copy = { ...line, saleCents, equipmentCostCents: 0, materialsCostCents: 0, consumablesCostCents: 0 };
          delete copy.discountCents;
          return copy;
        }
        return { ...line, saleCents, discountCents: (line.discountCents || 0) + amount };
      });
      try {
        plan = buildAllocationSnapshot(lines);
        check(plan.totalCents === sale);
      } catch (error) {
        if (error.code !== 'allocation_policy') throw error;
        // A valid correction may exceed the remaining margin. Keep its true
        // balance, but require review before recommending reserve movements.
        plan = null;
      }
    }
    const paid = Math.min(sale, cash);
    const result = invoiceCashAllocation({ invoiceDate, from, to, totalCents: sale, snapshot: plan,
      receipts: paid ? [{ id:'net', amountCents:paid, status:'recorded', date:to }] : [] });
    return { plan, result, sale, paid, cash, credits, refunds };
  }
  const a = state(true), b = state(false);
  const cash = b.cash - a.cash, paid = b.paid - a.paid;
  const ready = Boolean(a.result.buckets && b.result.buckets);
  const allocation = {
    ...original, status: ready ? 'complete' : 'missing_policy',
    policyIssue: ready ? null : original.policyIssue || 'credit_margin',
    cashBeforeCents: a.cash, cashInPeriodCents: cash, cashThroughCents: b.cash,
    creditedInPeriodCents: b.credits - a.credits, refundedInPeriodCents: b.refunds - a.refunds,
    netSaleCents: b.sale, accrualInPeriodCents: b.sale - (invoiceDate < from ? a.sale : 0),
    outstandingCents: b.sale - b.paid, overpaymentCents: b.cash - b.paid,
    overpaymentInPeriodCents: cash - paid,
    allocatedCashInPeriodCents: ready ? paid : 0, unallocatedCashInPeriodCents: ready ? cash - paid : cash,
    adjustments: inPeriod.map(({number, date, type, amountCents}) => ({ number, date, type, amountCents })),
    buckets: null, operationsBreakdown: null,
  };
  function delta(start, end) {
    return { ...end, accrualInPeriodCents: end.plannedCents - (invoiceDate < from ? start.plannedCents : 0),
      beforeCents: start.throughCents, periodCents: end.throughCents - start.throughCents };
  }
  if (ready) {
    allocation.buckets = Object.fromEntries(Object.entries(b.result.buckets)
      .map(([key, end]) => [key, delta(a.result.buckets[key], end)]));
    const first = a.result.operationsBreakdown, last = b.result.operationsBreakdown;
    if (first && last) allocation.operationsBreakdown = {
      ...last, target: delta(first.target, last.target), variance: delta(first.variance, last.variance),
    };
  }
  return { allocation, before:a.plan, through:b.plan };
}

module.exports = { netAllocation };
