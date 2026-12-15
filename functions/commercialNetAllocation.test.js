'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {buildAllocationSnapshot} = require('./commercialCashAllocation');
const {netAllocation} = require('./commercialNetAllocation');
const dates = ['2026-12-01','2026-12-08','2026-12-13'];
const [invoiceDate, noteDay, refundDay] = dates;
const policy = buildAllocationSnapshot([
  {lineId:'unit', saleCents:80000, taxBps:700, profitBps:1200, marketingBps:400, operationsBps:2000,
    equipmentCostCents:40000, materialsCostCents:0, consumablesCostCents:0},
  {lineId:'labor', saleCents:20000, taxBps:700, profitBps:2200, marketingBps:1200, operationsBps:5900,
    equipmentCostCents:0, materialsCostCents:0, consumablesCostCents:0},
]);
const note = amountCents => ({ type:'credit_note', date:noteDay, number:'CN-1', amountCents,
  lines:[{lineId:'unit', amountCents}] });
const refund = { type:'refund', date:refundDay, amountCents:10000, number:'REF-1' };
function run(from, to, events=[note(10000),refund], paid=100000, snapshot=policy) {
  return netAllocation({from,to,invoiceDate,totalCents:100000,receipts:[{id:'p',date:invoiceDate,
    amountCents:paid,status:'recorded'}],snapshot},events).allocation;
}
test('a later credit reduces accrued sales only on issue, the refund reduces Cash only on payment',()=>{
  const [issue, credit, reimbursement] = dates.map(d=>run(d,d));
  assert.deepEqual(issue,run(invoiceDate,invoiceDate,[]));
  assert.deepEqual([credit.accrualInPeriodCents,credit.cashInPeriodCents,credit.overpaymentCents],[-10000,0,10000]);
  assert.deepEqual([reimbursement.accrualInPeriodCents,reimbursement.cashInPeriodCents,reimbursement.overpaymentCents],[0,-10000,0]);
  assert.equal(credit.buckets.tax.periodCents,-700);
  assert.equal(credit.buckets.equipment.periodCents,0);
  assert.equal(reimbursement.buckets.tax.periodCents,0);
  const all=run(invoiceDate,refundDay);
  for(const [key,bucket] of Object.entries(all.buckets)) {
    for(const field of ['periodCents','accrualInPeriodCents'])
      assert.equal([issue,credit,reimbursement].reduce((s,r)=>s+r.buckets[key][field],0),bucket[field]);
  }
  assert.equal(all.buckets.equipment.periodCents,40000);
  assert.equal(all.buckets.tax.periodCents,6300);
  assert.equal(all.cashInPeriodCents,90000);
  assert.equal(all.accrualInPeriodCents,90000);
});
test('an unpaid credit changes receivables and rebalances partial allocations without manufacturing cash',()=>{
  const r=run(noteDay,noteDay,[note(10000)],45000);
  assert.equal(r.outstandingCents,45000);
  assert.equal(r.allocatedCashInPeriodCents,0);
  assert.equal(r.buckets.equipment.throughCents,20000);
  assert.equal(Object.values(r.buckets).reduce((s,b)=>s+b.periodCents,0),0);
});
test('a full line reversal leaves unrelated lines intact and inadequate price coverage needs review',()=>{
  const r=run(noteDay,noteDay,[note(80000)]);
  assert.equal(r.buckets.equipment.throughCents,0);
  assert.equal(r.buckets.equipment.periodCents,-40000);
  assert.equal(r.buckets.tax.throughCents,1400);
  assert.equal(r.buckets.profit.throughCents,4400);
  const under=run(noteDay,noteDay,[note(50000)]);
  assert.equal(under.policyIssue,'credit_margin');
  assert.equal(under.buckets,null);
  assert.equal(under.overpaymentCents,50000);
  const missing=run(invoiceDate,refundDay,undefined,100000,null);
  assert.equal(missing.cashThroughCents,90000);
  assert.equal(missing.buckets,null);
  assert.throws(()=>run(invoiceDate,refundDay,[refund]),{code:'report_reconciliation'});
  assert.throws(()=>run(invoiceDate,refundDay,[note(80001)]),{code:'report_reconciliation'});
});

test('a verified physical return reduces only the returned share of the frozen cost',()=>{
  const credit = note(40000);
  const metrics = { from:invoiceDate,to:refundDay,invoiceDate,totalCents:100000,
    invoiceLines:[{id:'unit',quantity:2}],receipts:[{id:'p',date:invoiceDate,amountCents:100000,status:'recorded'}],
    snapshot:policy };
  assert.equal(netAllocation(metrics,[credit]).allocation.policyIssue,'credit_margin');
  Object.assign(credit.lines[0],{returnMovementId:'M1',returnedQuantity:1});
  const result=netAllocation(metrics,[credit]).allocation;
  assert.equal(result.buckets.equipment.throughCents,20000);
  assert.equal(result.buckets.tax.throughCents,4200);
  assert.equal(result.buckets.profit.throughCents,9200);
  assert.equal(result.overpaymentCents,40000);
  credit.lines[0].returnedQuantity=3;
  assert.throws(()=>netAllocation(metrics,[credit]),{code:'report_reconciliation'});
});
