import test from 'node:test';
import assert from 'node:assert/strict';
import { cashCoverage, summarizeDistribution } from '../components/commercial/cash-distribution-model.ts';
const totals = summarizeDistribution([],[]);
totals.buckets.tax.periodCents = 7000;
totals.buckets.equipment.periodCents = 40000;
totals.buckets.profit.periodCents = 12000;
totals.buckets.marketing.periodCents = 3000;
totals.priorAdvances.byDestination.tax=1000;
const paid = {tax:2000,profit:1000,marketing:0};
const funds = [
  {bucket:'equipment',netDueCents:45000,advanceNeededCents:5000},
  {bucket:'materials',netDueCents:3000,advanceNeededCents:0},
  {bucket:'consumables',netDueCents:2000,advanceNeededCents:2000},
];

test('physical funds replace the cash stock amounts, preserving prior advances and prior transfers once',()=>{
  const r=cashCoverage(totals,funds,45000,paid);
  assert.deepEqual([r.stock,r.advance,r.required,r.total,r.gap,r.protectedGap,r.remainder],
    [50000,7000,56000,70000,25000,11000,0]);
  assert.equal(cashCoverage(totals,funds,56000,paid).protectedGap,0);
  assert.equal(cashCoverage(totals,funds,56000,paid).gap,14000);
  assert.equal(cashCoverage(totals,funds,71000,paid).remainder,1000);
});
test('no implicit overdraft, release of surplus or recommendation on unresolved evidence',()=>{
  const r = cashCoverage(totals,funds,0,{...paid,tax:9000});
  assert.equal(r.rows[0].excess,1000);
  assert.equal(r.protectedGap,50000);
  assert.equal(r.total,64000);
  for (const bad of [
    [{...totals,unappliedCash:1000},funds,0,paid],
    [{...totals,missing:1},funds,0,paid],
    [totals,[funds[1],funds[1],funds[2]],0,paid],
    [totals,[{...funds[0],netDueCents:null},...funds.slice(1)],0,paid],
    [totals,[{...funds[0],advanceNeededCents:null},...funds.slice(1)],0,paid],
    [totals,funds,0,{...paid,tax:-1}],
    [totals,funds,-1,paid],
    [totals,funds,0.1,paid],
  ]) assert.throws(()=>cashCoverage(...bad));
});
