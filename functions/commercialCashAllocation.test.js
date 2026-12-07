'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildAllocationSnapshot, invoiceCashAllocation } = require('./commercialCashAllocation');

function policy(saleCents, options = {}) {
  return { saleCents, taxBps: 700, profitBps: 1200, marketingBps: 500,
    equipmentCostCents: 0, materialsCostCents: 0, consumablesCostCents: 0, ...options };
}
function payment(id, date, amountCents, status = 'recorded') {
  return { id, date, amountCents, status };
}

const invoiceDate = '2026-12-02';
const period = { invoiceDate, from: '2026-11-30', to: '2026-12-05' };
const first = payment('office-1', '2026-12-05', 500000);
const second = payment('office-2', '2026-12-15', 500000);
const samplePolicy = buildAllocationSnapshot([
  policy(400000, { lineId: 'split', equipmentCostCents: 400000 }),
  policy(100000, { lineId: 'materials', materialsCostCents: 100000 }),
  policy(500000, { lineId: 'installation', profitBps: 2200, marketingBps: 1200 }),
]);
function report(overrides = {}) {
  return invoiceCashAllocation({ ...period, totalCents: 1000000, snapshot: samplePolicy, receipts: [first, second], ...overrides });
}
function destinations(report, column) {
  return Object.fromEntries(Object.entries(report.buckets).map(([name, bucket]) => [name, bucket[column]]));
}

test('Afl 10,000 invoice recovers equipment and materials only as the two payments arrive', () => {
  const expected = { tax: 35000, profit: 85000, marketing: 42500, equipment: 200000, materials: 50000, consumables: 0, operations: 87500 };
  const week = report();
  assert.equal(week.status, 'complete');
  assert.deepEqual([week.accrualInPeriodCents,week.cashInPeriodCents,week.outstandingCents], [1000000,500000,500000]);
  assert.deepEqual(destinations(week, 'periodCents'), expected);
  assert.deepEqual(destinations(week, 'pendingCents'), expected);
  const idle = report({ from: '2026-12-06', to: '2026-12-12' });
  assert.equal(idle.accrualInPeriodCents, 0);
  assert.equal(idle.cashInPeriodCents, 0);
  assert.equal(idle.cashBeforeCents, 500000);
  assert.deepEqual(destinations(idle, 'pendingCents'), expected);
  const later = report({ from: '2026-12-13', to: '2026-12-19' });
  assert.equal(later.accrualInPeriodCents, 0);
  assert.equal(later.outstandingCents, 0);
  assert.deepEqual(destinations(later, 'periodCents'), expected);
  assert.deepEqual(destinations(later, 'throughCents'), destinations(later, 'plannedCents'));
  assert.deepEqual(report(), week); // Previewing an earlier period neither mutates nor reassigns cash.
});

test('the frozen line policy copies current inputs and never substitutes selling price for missing cost', () => {
  const line = policy(10000, { lineId: 'equipment', equipmentCostCents: 4000 });
  const snapshot = buildAllocationSnapshot([line]);
  line.equipmentCostCents = 8500;
  line.profitBps = 2500;
  assert.equal(snapshot.lines[0].equipmentCostCents, 4000);
  assert.equal(snapshot.lines[0].profitBps, 1200);
  assert.ok(Object.isFrozen(snapshot.lines[0]) && Object.isFrozen(snapshot.lines));
  const absent = policy(1000);
  delete absent.equipmentCostCents;
  assert.throws(() => buildAllocationSnapshot([absent]), { code: 'allocation_policy' });
  for (const fault of [null, { version: 8 }, { ...samplePolicy, totalCents: 6 },
    { ...samplePolicy, lines: [absent] }, { ...samplePolicy, lines: [line] }]) {
    const missing = report({ snapshot: fault });
    assert.ok(missing.policyIssue);
    assert.equal(missing.status, 'missing_policy');
    assert.equal(missing.buckets, null);
    assert.equal(missing.unallocatedCashInPeriodCents, 500000);
    assert.equal(missing.allocatedCashInPeriodCents, 0);
    assert.equal(missing.cashInPeriodCents, 500000);
  }
});

test('recorded receipts are counted once, cancellations are excluded, and inconsistent duplicates require review', () => {
  const voided = payment('wrong', first.date, 100000, 'voided');
  const r = report({ receipts: [second, first, { ...first }, voided] });
  assert.deepEqual(r, report());
  assert.throws(() => report({ receipts: [first, { ...first, amountCents: 10000 }] }), { code: 'allocation_receipts' });
  assert.throws(() => report({ receipts: [payment('invalid', first.date, -1)] }), { code: 'allocation_receipts' });
  assert.throws(() => report({ receipts: [{ ...first, status: 'pending' }] }), { code: 'allocation_receipts' });
  const unused = report({ receipts: [voided] });
  assert.equal(unused.cashThroughCents, 0);
  assert.deepEqual(destinations(unused, 'pendingCents'), destinations(unused, 'plannedCents'));
});

test('the unassigned excess of a legacy booking does not generate new income or extra reserves', () => {
  const excess = payment('third', '2026-12-16', 10000);
  const paid = report({ receipts: [first, second, excess], from: second.date, to: excess.date });
  assert.equal(paid.cashInPeriodCents, 510000);
  assert.equal(paid.allocatedCashInPeriodCents, 500000);
  assert.equal(paid.unallocatedCashInPeriodCents, 10000);
  assert.equal(paid.overpaymentCents, 10000);
  assert.equal(paid.overpaymentInPeriodCents, 10000);
  assert.equal(paid.outstandingCents, 0);
  assert.deepEqual(destinations(paid, 'plannedCents'), destinations(paid, 'throughCents'));
  const overpaidBefore = report({ receipts: [first, second, excess], from: '2026-12-17', to: '2026-12-20' });
  assert.equal(overpaidBefore.overpaymentCents, 10000);
  assert.equal(overpaidBefore.overpaymentInPeriodCents, 0);
});

test('additional cents never take back money from a destination and each cut reconciles, even below cost', () => {
  for (const equipment of [0, 13, 97, 133]) {
    const gross = 97;
    const plan = buildAllocationSnapshot([policy(gross, { equipmentCostCents: equipment,
      materialsCostCents: 5, consumablesCostCents: 3, profitBps: 1855, marketingBps: 695 })]);
    let prev = {};
    for (let i = 0; i <= gross; i++) {
      const result = report({ snapshot: plan, totalCents: gross, receipts: i ? [payment('cash', first.date, i)] : [] });
      assert.equal(result.allocatedCashInPeriodCents, i);
      assert.equal(Object.values(result.buckets).reduce((n, b) => n + b.periodCents, 0), i);
      for (const [key, b] of Object.entries(result.buckets)) {
        if (i) {
          if (b.plannedCents < 0) assert.ok(b.throughCents <= prev[key]);
          else assert.ok(b.throughCents >= prev[key]);
        }
        assert.equal(b.throughCents + b.pendingCents, b.plannedCents);
        if (i === gross) assert.equal(b.pendingCents, 0);
      }
      prev = destinations(result, 'throughCents');
    }
  }
});

test('free invoices, capped figures and early appointment deposits have explicit outcomes', () => {
  const free = report({ totalCents: 0, snapshot: buildAllocationSnapshot([policy(0)]), receipts: [first] });
  assert.equal(free.overpaymentCents, first.amountCents);
  assert.equal(free.buckets.operations.periodCents, 0);
  assert.throws(() => buildAllocationSnapshot([policy(0, { consumablesCostCents: 1 })]), { code: 'allocation_policy' });
  const deposit = report({ receipts: [payment('advance','2026-11-29',500000),first] });
  assert.equal(deposit.cashBeforeCents,500000);
  assert.equal(deposit.buckets.equipment.periodCents,200000);
  assert.throws(() => buildAllocationSnapshot([policy(1, { profitBps: 10001 })]), { code: 'allocation_policy' });
  assert.throws(() => buildAllocationSnapshot([policy(1, { profitBps: 9000 })]), { code: 'allocation_policy' });
  assert.throws(() => buildAllocationSnapshot([policy(1, { materialsCostCents: -1 })]), { code: 'allocation_policy' });
  assert.throws(() => buildAllocationSnapshot([policy(5, {lineId: 'same'}),policy(12, {lineId: 'same'})]), { code: 'allocation_policy' });
  assert.throws(() => buildAllocationSnapshot([policy(Number.MAX_SAFE_INTEGER), policy(1)]), { code: 'allocation_policy' });
  assert.throws(() => report({ from: '2026-11-31' }), { code: 'allocation_period' });
  assert.throws(() => report({ to: '2026-12-01' }), { code: 'allocation_period' });
  const big = Number.MAX_SAFE_INTEGER - 1;
  const exact = report({ totalCents: big, snapshot: buildAllocationSnapshot([policy(big)]), receipts: [payment('big',first.date,big)] });
  assert.equal(exact.outstandingCents, 0);
  assert.deepEqual(destinations(exact,'throughCents'), destinations(exact,'plannedCents'));
});
