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
  exp.lines[1].stockOrder={itemId:'part',itemKind:'product',sku:'P-1',quantity:3,unit:'each',locationId:'WH-MAIN'};
  const [,stock]=documentRows('expenses','x',exp);
  assert.deepEqual([stock.catalogItemId,stock.itemKind,stock.sku,stock.quantity,stock.unit,stock.locationId],
    ['part','product','P-1',3,'each','WH-MAIN']);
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

test('extended accountant cursors cannot add stages to legacy cash or replenishment readers', () => {
  const range = { from:'2026-12-01', to:'2026-12-02' };
  const now = Timestamp.fromMillis(Date.now());
  const cursor = encodeCursor(range, 4, now, ['2026-12-01T04:00:00.000Z','IM-1'], 5);
  assert.equal(readParams({...range, cursor}, Date.now(), 5).stage, 4);
  assert.throws(() => readParams({...range,cursor}), {code:'report_cursor'});
  assert.equal(encodeCursor(range, 5, now, null, 5), null);
  assert.equal(encodeCursor(range, 3, now), null);
});

test('funded van dispatch is excluded, actual work-order issues and shrinkage keep their own costs', async () => {
  const { movementRows } = require('./commercialOperatingStatement');
  const doc = (id, type, extra = {}) => ({ id, data: () => ({
    id, type, itemKind:'product', itemId:'cable', quantity:2, sourceLocationId:'VAN-1',
    occurredAt:'2026-12-02T03:59:59.000Z', ...extra,
  }) });
  const docs = [
    doc('transfer','transfer_out'), doc('receive','transfer_in'), doc('reserve','commercial_reservation_reserved'),
    doc('count','stock_count_adjustment',{previousOnHand:0,resultingOnHand:10}),
    doc('countDown','stock_count_adjustment',{previousOnHand:10,resultingOnHand:9}),
    doc('wo','issue_to_work_order',{workOrderId:'wo-1'}), doc('waste','stock_waste'),
    doc('missing','issue_to_work_order',{ workOrderId:'wo-2' }), doc('internal','stock_internal_use'),
  ];
  const root = {collection: name => ({ doc: id => name + '/' + id })};
  const funded = (index, costCents) => ({
    ...docs[index].data(), movementId:docs[index].id, date:'2026-12-01', amountCents:0, costCents,
  });
  const evidence = {
    'stockTransferValues/wo':funded(5,1000),
    'stockReplenishmentEvents/waste':funded(6,1500),
    'stockReplenishmentEvents/internal':funded(8,500),
  };
  const reader = { getAll: async (...paths) => paths.map(path => ({id:path.split('/')[1], data:()=>evidence[path]})) };
  const rows = await movementRows(reader,root,docs);
  assert.deepEqual(rows.map(rec => [rec.kind,rec.amountCents]), [
    ['review',null],['work_order',1000],['loss',1500],['review',null],['internal_use',500],
  ]);
  assert.ok(rows.every(rec => rec.date === '2026-12-01'));
  evidence['stockTransferValues/wo'].workOrderId = 'changed';
  await assert.rejects(movementRows(reader,root,docs), {code:'report_reconciliation'});
});

test('discounted export discloses the discount once and rejects a mismatched net amount', () => {
  const discounted = {...invoice, lines:[{...invoice.lines[0], discountCents:2000, unitCents:12000}]};
  const [row] = documentRows('documents','I1',discounted);
  assert.equal(row.discountCents,2000);
  assert.equal(row.amountCents,10000);
  discounted.lines[0].discountCents++;
  assert.throws(() => documentRows('documents','I1',discounted), {code:'report_reconciliation'});
});

test('direct receipts reject orphan, appointment-owned, wrong customer and excessive collections before reconciliation', async () => {
  const { verifyDirectReceipts } = require('./commercialAccountantReport');
  const payment = { source:'demac-commercial', status:'recorded', invoiceId:'I', customerId:'c', amountCents:2000 };
  const docs = [1,2].map(id => ({ id:'P'+id, data:()=>payment }));
  const root = {collection: () => ({ doc: id => id })};
  const verify = rec => verifyDirectReceipts({getAll: async () => [{id:'I',data:()=>rec}]}, root, docs);
  const valid = { id:'I', type:'invoice',status:'issued',currency:'AWG',customerId:'c',receivedCents:4000 };
  await verify(valid);
  for (const rec of [null,{...valid, sourceAppointmentId:'A'},{...valid,customerId:'x'},
    {...valid,propertyId:'other'},{...valid,receivedCents:3999}]) {
    await assert.rejects(verify(rec), {code:'report_reconciliation'});
  }
});

test('sales returns require an original issue and cannot reverse more than the recovered stock cost', async () => {
  const { movementRows } = require('./commercialOperatingStatement');
  const doc = { id:'IM-R', data:()=>({ id:'IM-R', type:'customer_return', quantity:1, itemKind:'product', itemId:'ac',
    inspected:true, originalMovementId:'IM-D', originalSaleId:'INV', destinationLocationId:'WH-MAIN',
    occurredAt:'2026-12-02T12:00:00.000Z' }) };
  const returned = {...doc.data(), date:'2026-12-02', movementId:'IM-R', amountCents:-1251, costCents:-1251, bucket:'equipment'};
  const delivery = { type:'commercial_reservation_committed', movementId:'IM-D', saleId:'INV', quantity:2,
    itemKind:'product', itemId:'ac', bucket:'equipment', date:'2026-11-01', matchedPhysicalCents:2501 };
  const read = original => movementRows({
    getAll:async (...ids)=>ids.map(id=>({id,data:()=>id==='IM-R'?returned:original})),
  }, {collection:()=>({doc:id=>id})}, [doc]);
  assert.equal((await read(null))[0].kind, 'review');
  assert.equal((await read(delivery))[0].amountCents, -1251);
  for (const invalid of [{saleId:'other'},{itemId:'wrong'},{matchedPhysicalCents:2499},{quantity:0.999}])
    await assert.rejects(read({...delivery,...invalid}),{code:'report_reconciliation'});
});
