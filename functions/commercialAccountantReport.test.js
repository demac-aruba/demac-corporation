'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Timestamp } = require('firebase-admin/firestore');
const { defaultAccounts, snapshotAccount, buildExpense } = require('./commercialAccounting');
const { documentRows, receiptRows, readParams, encodeCursor } = require('./commercialAccountantReport');

const accounts = defaultAccounts(), cash = 10000;
const account = snapshotAccount(accounts,'labor-split','income');
const invoice = { type:'invoice',status:'issued',number:'INV-1',currency:'AWG',date:'2026-12-01',customerId:'customer',totalCents:cash,
  lines:[{id:'one',accountId:account.id,account,description:'Servicio',kind:'service',quantity:1,totalCents:cash}] };

test('classifies invoiced amounts at their original full hierarchy, excluding estimates', () => {
  const [row] = documentRows('documents','I1',invoice);
  assert.deepEqual(row.accountHierarchy.map(a=>a.code), ['4000','4100','4110']);
  assert.equal(row.amountCents,10000); assert.equal(row.itemKind,'service');
  assert.deepEqual(documentRows('documents','E1',{type:'estimate'}),[]);
  assert.throws(()=>documentRows('documents','I1',{...invoice,totalCents:5500}),{code:'report_reconciliation'});
  assert.throws(()=>documentRows('documents','I1',{...invoice,status:'void'}),{code:'report_reconciliation'});
});
test('splits one supplier bill into operating and inventory rows, preserves line evidence and checks each subtotal', () => {
  const exp = buildExpense(accounts,{date:'2026-12-01',supplier:'Proveedor ficticio',reference:'R-1',currency:'AWG',expectedVersion:0,
    lines:[{description:'Combustible',amountCents:1000,accountId:'fuel'},{description:'Repuesto',amountCents:9000,accountId:'inventory-parts'}]},
    {id:'x',actorId:'synthetic',at:'2026-12-01T15:00:00Z'});
  const rows = documentRows('expenses','x',exp);
  assert.deepEqual(rows.map(r=>[r.kind,r.amountCents,r.lineId]),[['expense',1000,'line-1-1'],['inventory_purchase',9000,'line-1-2']]);
  assert.throws(()=>documentRows('expenses','x',{...exp,inventoryCents:0}),{code:'report_reconciliation'});
  assert.deepEqual(documentRows('expenses','x',{...exp,status:'void'}),[]);
});
test('live direct and appointment receipts use Aruba date independently of the invoice month; voids never post', async () => {
  const pay={status:'recorded',currency:'AWG',amountCents:3500,method:'cash',receivedAt:'2026-12-02T03:30:00.000Z',customerId:'c'};
  const snap=(id,data)=>({id,data:()=>data});
  const reader={getAll: async()=>[{id:'apt',exists:true,data:()=>({invoiceId:'DEM-1'})}]};
  const root={collection:()=>({doc:id=>id})};
  const rows=await receiptRows(reader,root,[snap('p1',{...pay,source:'appointment-operational',appointmentId:'apt'}),snap('p2',{...pay,source:'demac-commercial',invoiceId:'DEM-2'}),
    snap('p3',{...pay,source:'demac-commercial',status:'voided'}),snap('external',{...pay,source:'external'})]);
  assert.deepEqual(rows.map(x=>[x.kind,x.date,x.number]),[['receipt','2026-12-01','DEM-1'],['receipt','2026-12-01','DEM-2']]);
  await assert.rejects(receiptRows(reader,root,[snap('bad',{...pay,receivedDate:'2026-12-02',source:'demac-commercial'})]),{code:'report_reconciliation'});
});
test('pagination binds the precise read time, date range, source and tie breaker', () => {
  const period={from:'2026-11-01',to:'2026-11-30'};
  const time=Timestamp.fromMillis(Date.now());
  const cursor=encodeCursor(period,2,time,['2026-11-05T04:00:00.000Z','pay-1']);
  const result=readParams({...period,cursor});
  assert.equal(result.stage,2); assert.ok(result.readTime.isEqual(time));
  assert.throws(()=>readParams({...period,to:'2026-11-29',cursor}),{code:'report_cursor'});
  assert.throws(()=>readParams({...period,cursor},time.toMillis()+7200000),{code:'report_expired'});
  assert.throws(()=>readParams({...period,to:'2026-11-31'}),{code:'report_period'});
  assert.equal(encodeCursor(period,3,time),null);
});
