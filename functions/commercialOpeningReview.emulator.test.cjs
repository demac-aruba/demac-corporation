'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Firestore } = require('@google-cloud/firestore');
const { createCommercialWorkspace } = require('./commercialWorkspace');

test('opening review rechecks finance permissions and reconciles current balances on a fixed snapshot', async t => {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/);
  const db = new Firestore({projectId:'demo-opening-' + randomUUID().slice(0,8)});
  t.after(() => db.terminate());
  const service = createCommercialWorkspace({db, getConfig:() => ({enabled:true, startDate:'2026-12-01'}),
    clock:() => new Date('2026-12-14T16:00:00Z')});
  const run = (action,data,uid='finance') => service.execute(uid,{action, data, requestId:randomUUID()});
  const review = (scope,cursor=null,uid='audit') =>
    service.execute(uid,{action:'get_opening_review', data:{scope,cursor,limit:1}});
  const seed = {
    'users/finance':{role:'finance', active:true}, 'users/office':{role:'office', active:true},
    'users/audit':{role:'auditor', active:true}, 'clients/demo':{name:'Demo'},
    'services/ac':{name:'Demo', itemType:'Producto', inventoryUse:'equipment', basePrice:1000, active:true},
    'commercialProductStock/ac':{productId:'ac', balances:{'VAN-1':{onHand:2,reserved:1}}, onHand:2},
    'warehouseInventory/tape':{unit:'unit', stockByLocation:{'WH-MAIN':{onHand:10}}, quantity:10},
    'inventoryTransfers/Test':{status:'in_transit'},
  };
  await Promise.all(Object.entries(seed).map(([path,value]) => db.doc(path).set(value)));
  await run('save_item_account', { catalogItemId: 'ac', accountId: 'residential-split', expectedVersion: 0 });
  const input = {customerId:'demo', date:'2026-12-14', lines:[{catalogItemId:'ac', quantity:1}]};
  const {quote} = await run('quote_document', input);
  const {document} = await run('create_invoice', {...input, quoteToken:quote.quoteToken});
  await run('record_invoice_payment', {invoiceId:document.id, expectedVersion:1, receivedDate:input.date, method:'cash', amount:'800'});
  const {rows} = await review('invoices');
  assert.deepEqual(rows,[{kind:'factura',id:document.id,owner:'demo',unit:'AWG',amount:20000}]);
  await run('issue_credit_note',{invoiceId:document.id,expectedVersion:2,amountCents:30000,reason:'Demo',
    reference:'TEST-CREDIT', lines:[{lineId:'line-1',amountCents:30000}]});
  assert.equal((await review('invoices')).rows[0].amount,-10000);
  await run('record_invoice_refund',{invoiceId:document.id,expectedVersion:3,amountCents:10000,reason:'Demo',
    reference:'TEST-REFUND',method:'transfer',executed:true});
  assert.equal((await review('invoices')).rows.length,0);
  await assert.rejects(review('stock', null, 'office'), {code:'permission-denied'});
  const stock = await review('stock');
  assert.deepEqual(stock.rows,[{kind:'producto', id:'ac', owner:'VAN-1', unit:'unit', amount:2000}]);
  assert.ok(stock.nextCursor);
  await assert.rejects(review('invoices',stock.nextCursor), {code:'invalid-argument'});
  await db.doc('warehouseInventory/tape').set({unit:'unit',quantity:40});
  await db.doc('users/audit').update({active:false});
  await assert.rejects(review('stock',stock.nextCursor), {code:'permission-denied'});
  const goods = await review('stock',stock.nextCursor,'finance');
  assert.equal(goods.asOf,stock.asOf);
  assert.equal(goods.rows[0].amount,10000);
  const transit = await review('stock',goods.nextCursor,'finance');
  assert.equal(transit.warnings.length,1);
  assert.equal(transit.nextCursor,null);
  assert.equal((await db.doc('warehouseInventory/tape').get()).data().quantity,40);
});
