'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Firestore } = require('@google-cloud/firestore');
const { createCommercialWorkspace } = require('./commercialWorkspace');

test('principal bank candidates use a single paged snapshot, fresh permissions and signed movements without writes', async t => {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/, 'Local emulator required');
  const db = new Firestore({ projectId:'demo-bank-'+randomUUID().slice(0,8) });
  t.after(() => db.terminate());
  const date = '2026-12-02';
  const dates = {from:date,to:date,limit:1};
  const api = createCommercialWorkspace({
    db, clock:() => new Date(date+'T12:00:00Z'), getConfig:() => ({enabled:true,startDate:'2026-11-01'}),
  });
  const write = (action, data) => api.execute('user',{action,data,requestId:randomUUID()});
  const read = (cursor=null,uid='audit') => api.execute(uid,{action:'get_bank_reconciliation',data:{...dates,cursor}});
  const root = db.doc('commercialWorkspaces/DEMAC');
  const seed = {
    'users/user':{role:'finance',active:true}, 'users/audit':{role:'auditor',active:true},
    'clients/demo':{name:'Prueba',active:true},
    'services/demo':{name:'Prueba',active:true,itemType:'Servicio',basePrice:100},
    'payments/APT':{id:'APT',amountCents:1500,method:'cash',appointmentId:'a',currency:'AWG',source:'appointment-operational',
      status:'recorded',receivedAt:'2026-12-03T03:59:59.000Z'},
  };
  await Promise.all(Object.entries(seed).map(([path,value]) => db.doc(path).set(value)));
  await write('save_item_account', { catalogItemId: 'demo', accountId: 'labor-split', expectedVersion: 0 });
  const sale = {date,customerId:'demo',lines:[{catalogItemId:'demo',quantity:1}]};
  const {quote} = await write('quote_document',sale);
  const {document} = await write('create_invoice',{...sale,quoteToken:quote.quoteToken});
  const invoiceId = document.id;
  await write('record_invoice_payment',{invoiceId,expectedVersion:1,method:'transfer',amount:'100',reference:'PAY-A',receivedDate:date});
  await write('issue_credit_note',{invoiceId,expectedVersion:2,amountCents:2500,reason:'Prueba',reference:'CN-A',
    lines:[{lineId:'line-1',amountCents:2500}]});
  await write('record_invoice_refund',{invoiceId,expectedVersion:3,amountCents:2500,reason:'Prueba',
    reference:'REF-A',method:'transfer',executed:true});
  const zero = {physicalCents:0,cashCents:0,transferredCents:0};
  await write('save_replenishment_opening',{date:'2026-12-01',reason:'Prueba',expectedVersion:0,
    buckets:{equipment:zero,materials:zero,consumables:zero}});
  await write('save_replenishment_transfer',{bucket:'materials',bankDate:date,coverageDate:'2026-12-01',
    expectedVersion:0,amountCents:300,fromCashCents:300,reference:'XFER-A',reason:'Prueba'});
  await write('save_expense',{date,supplier:'Prueba',reference:'BILL-A',currency:'AWG',expectedVersion:0,
    lines:[{accountId:'fuel',amountCents:200,description:'Prueba'}]});
  const before = await root.collection('commands').get();
  const first = await read();
  assert.ok(first.nextCursor);
  await db.doc('users/audit').update({active:false});
  await assert.rejects(read(first.nextCursor),{code:'permission-denied'});
  const entries = [...first.entries];
  let cursor = first.nextCursor;
  while (cursor) {
    const next = await read(cursor,'user');
    assert.equal(next.asOf,first.asOf);
    entries.push(...next.entries);
    cursor = next.nextCursor;
  }
  assert.deepEqual(entries.map(r=>[r.kind,r.amountCents]),[
    ['receipt',10000],['receipt',1500],['refund',-2500],['transfer',-300],['expense',-200],
  ]);
  assert.equal(new Set(entries.map(r=>r.id)).size,5);
  assert.equal(entries[0].number, 'DEMAC-PAY-2026-000001 / ' + invoiceId);
  assert.equal(entries[1].number, 'a');
  assert.equal((await root.collection('commands').get()).size,before.size);
  await db.doc(entries[0].id).update({invoiceId:'missing'});
  await assert.rejects(read(null,'user'), {code:'report_reconciliation'});
});
