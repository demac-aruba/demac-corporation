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
  assert.deepEqual(destinations(week, 'accrualInPeriodCents'), Object.fromEntries(
    Object.entries(expected).map(([key, value]) => [key, value * 2])));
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
  assert.ok(Object.values(later.buckets).every(bucket => bucket.accrualInPeriodCents === 0));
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

test('distinct SKU rates, replacement costs and operating targets survive both installments', () => {
  const split = policy(100000, { lineId:'split', profitBps:2000, marketingBps:500, operationsBps:800, equipmentCostCents:60000 });
  const material = policy(20000, { lineId:'material', profitBps:3000, marketingBps:1000, operationsBps:1500, materialsCostCents:7600 });
  function run(materialCost, dates=period) {
    const snapshot = buildAllocationSnapshot([split, {...material, materialsCostCents:materialCost}]);
    assert.equal(snapshot.version, 2);
    return report({ ...dates, totalCents:120000, snapshot,
      receipts:[payment('one', first.date, 60000), payment('two', second.date, 60000)] });
  }
  const week = run(7600);
  assert.deepEqual(destinations(week, 'periodCents'), {
    tax:4200, profit:13000, marketing:3500, equipment:30000, materials:3800, consumables:0, operations:5500,
  });
  const { target, variance } = week.operationsBreakdown;
  assert.equal(target.periodCents, 5500);
  assert.equal(variance.periodCents, 0);
  assert.equal(week.operationsBreakdown.targetLineCount, 2);
  assert.equal(week.operationsBreakdown.legacyLineCount, 0);
  for (const [cost, expectedDiff] of [[6800,400],[7600,0],[10000,-1200],[30000,-11200]]) {
    const week1 = run(cost);
    const week2 = run(cost, {from:second.date,to:second.date});
    for (const w of [week1, week2]) {
      assert.equal(w.operationsBreakdown.target.periodCents, 5500);
      assert.equal(w.operationsBreakdown.variance.periodCents, expectedDiff);
      for (const key of Object.keys(w.buckets.operations)) {
        assert.equal(w.operationsBreakdown.target[key] + w.operationsBreakdown.variance[key], w.buckets.operations[key]);
      }
      assert.equal(Object.values(w.buckets).reduce((sum,row) => sum + row.periodCents,0), 60000);
    }
    assert.equal(week2.accrualInPeriodCents,0);
    assert.equal(week2.operationsBreakdown.target.pendingCents,0);
    assert.equal(week2.operationsBreakdown.variance.pendingCents,0);
  }
});

test('mixed historical policies keep their residual; zero explicit operations stays distinct from a missing target', () => {
  const old = policy(10000), zero = policy(10000,{operationsBps:0});
  const snap = lines => buildAllocationSnapshot(lines);
  function inspect(lines, mutate) {
    const snapshot = structuredClone(snap(lines));
    if (mutate) mutate(snapshot);
    return report({totalCents:snapshot.totalCents,snapshot,receipts:[payment('all',first.date,snapshot.totalCents)]});
  }
  assert.equal(snap([old]).version,1);
  assert.equal(inspect([old]).operationsBreakdown,null);
  const mixed = inspect([old,zero]);
  assert.equal(mixed.operationsBreakdown.targetLineCount,1);
  assert.equal(mixed.operationsBreakdown.legacyLineCount,1);
  assert.equal(mixed.operationsBreakdown.target.periodCents,0);
  assert.equal(mixed.operationsBreakdown.variance.periodCents,mixed.buckets.operations.periodCents);
  assert.equal(inspect([zero], p => { p.version=1; }).status, 'missing_policy');
  assert.equal(inspect([old], p => { p.version=2; }).status, 'missing_policy');
  assert.throws(() => snap([policy(1,{operationsBps:8000})]), {code:'allocation_policy'});
  assert.throws(() => snap([policy(1,{operationsBps:null})]), {code:'allocation_policy'});
});

test('each cent of the signed operating reconciliation is preserved across small repeated payments', () => {
  const gross = 109;
  for (const cost of [0,62,88,120,241]) {
    const snapshot = buildAllocationSnapshot([policy(gross, { operationsBps:1900, equipmentCostCents:cost })]);
    let previousTarget=0, previousVariance=0;
    for (let i=0;i<=gross;i++) {
      const result = report({snapshot,totalCents:gross,receipts:i?[payment('cash',first.date,i)]:[]});
      const { target, variance } = result.operationsBreakdown;
      assert.equal(target.throughCents + variance.throughCents,result.buckets.operations.throughCents);
      assert.ok(target.throughCents >= previousTarget);
      assert.ok(variance.plannedCents < 0 ? variance.throughCents <= previousVariance : variance.throughCents >= previousVariance);
      if (i === gross) assert.equal(Math.abs(target.pendingCents) + Math.abs(variance.pendingCents),0);
      previousTarget = target.throughCents;
      previousVariance = variance.throughCents;
    }
  }
});
