'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Firestore } = require('@google-cloud/firestore');
const { createCommercialWorkspace } = require('./commercialWorkspace');

// Run only against a local, explicitly selected emulator. A unique demo project keeps runs independent.
test('estimate, invoice, collection, mixed purchase, physical stock and monthly report agree', async () => {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/, 'Local emulator required');
  const db = new Firestore({ projectId: 'demo-commerce-' + randomUUID().slice(0,8) });
  const day = '2026-12-07', at = day + 'T17:00:00.000Z';
  const seed = {
    'users/owner': {active:true,role:'admin'}, 'users/field': {active:true,role:'technician'},
    'clients/customer': {name:'Cliente de prueba',active:true}, 'properties/site': {clientId:'customer',name:'Propiedad de prueba'},
    'services/product': {name:'Split de prueba',sku:'TEST-12K',itemType:'Producto',basePrice:1000,active:true},
    'services/install': {name:'Labor de instalación',itemType:'Servicio',basePrice:250,active:true},
    'commercialProductStock/product': {productId:'product',verifiedAt:at,balances:{'WH-MAIN':{onHand:2,reserved:0}}},
  };
  for (const [path,value] of Object.entries(seed)) await db.doc(path).set(value);
  const service=createCommercialWorkspace({db,clock:()=>new Date(at),getConfig:()=>({enabled:true,startDate:day,documentStarts:{INV:'693594',EST:'485446'}})});
  const call=(action,data,requestId)=>service.execute('owner',{action,data,...(requestId?{requestId}:{})});
  const write=(action,data)=>call(action,data,randomUUID());
  try {
    await assert.rejects(service.execute('field',{action:'get_report',data:{from:day,to:day}}),{code:'permission-denied'});
    await write('save_item_account', { catalogItemId: 'product', accountId: 'residential-split', expectedVersion: 0 });
    await write('save_item_account', { catalogItemId: 'install', accountId: 'labor-installation', expectedVersion: 0 });
    const input={customerId:'customer',propertyId:'site',date:day,lines:[
      {catalogItemId:'product',quantity:1},{catalogItemId:'install',quantity:1}]};
    const {quote}=await call('quote_document',input);
    const {document:est}=await write('create_estimate',{...input,quoteToken:quote.quoteToken});
    assert.equal(est.number,'EST-485446');
    const {document:approved}=await write('approve_estimate',{estimateId:est.id,expectedVersion:est.version,approvalReference:'FIRMA-PRUEBA'});
    const convert={date:day,estimateId:est.id,expectedVersion:approved.version};
    const id=randomUUID();
    const converted=await Promise.all([call('convert_estimate',convert,id),call('convert_estimate',convert,id)]);
    assert.equal(converted[0].document.id,converted[1].document.id);
    const invoice=converted[0].document;
    assert.equal(invoice.number,'INV-2027');
    assert.equal(invoice.totalCents,125000);
    const receipt={invoiceId:invoice.id,expectedVersion:invoice.version,method:'transfer',reference:'TEST-BANK',amount:'500',receivedDate:day};
    const payId=randomUUID();
    const paid=await call('record_invoice_payment',receipt,payId);
    const repeated=await call('record_invoice_payment',receipt,payId);
    assert.deepEqual(repeated.receipt,paid.receipt);assert.equal(paid.document.balanceCents,75000);
    const customer = { customerId: 'customer' };
    await assert.rejects(service.execute('field', { action: 'get_customer_balance', data: customer }), { code: 'permission-denied' });
    assert.deepEqual(await call('get_customer_balance', customer),
      { ...customer, invoiceCount: 1, amountDueCents: 75000, refundDueCents: 0 });
    const physical={invoiceId:invoice.id,lineId:invoice.lines[0].id,locationId:'WH-MAIN',operation:'reserve',expectedStockVersion:0};
    assert.equal(converted[0].stock.length, 1);
    assert.deepEqual(converted[0].stock, converted[1].stock);
    assert.equal((await db.doc('commercialProductStock/product').get()).data().balances['WH-MAIN'].reserved, 1);
    await assert.rejects(write('update_invoice_stock',physical), { code: 'stock_version' });
    await write('update_invoice_stock',{...physical,operation:'deliver',expectedStockVersion:1,recipient:'Recepción de prueba'});
    await assert.rejects(write('update_invoice_stock',{...physical,lineId:invoice.lines[1].id}),{code:'product_line_required'});
    const {expense}=await write('save_expense',{expectedVersion:0,currency:'AWG',date:day,supplier:'Proveedor de prueba',reference:'BILL-1',lines:[
      {accountId:'fuel',description:'Gasolina',amountCents:4000},{accountId:'inventory-equipment',description:'Compra de un split',amountCents:60000,stockOrder:{itemId:'product',itemKind:'product',quantity:1,locationId:'WH-MAIN'}}]});
    const purchase={expenseId:expense.id,lineId:expense.lines[1].lineId,itemKind:'product',itemId:'product',locationId:'WH-MAIN',quantity:1,expectedExpenseVersion:expense.version};
    const purchaseId=randomUUID();
    await call('receive_expense_stock',purchase,purchaseId);await call('receive_expense_stock',purchase,purchaseId);
    const stock=(await db.doc('commercialProductStock/product').get()).data();
    assert.equal((await db.collection('commercialProductReservations').get()).empty,true);
    assert.equal((await db.collection('commercialWorkspaces/DEMAC/invoiceStockReservations').get()).size,1);
    assert.equal((await db.doc('businessSettings/commercial-sales-reservation-policy').get()).exists,false);
    assert.equal(stock.balances['WH-MAIN'].onHand,2);
    let cursor, stamp;
    const rows=[];
    do {
      const p=await call('get_report',{from:day,to:day,limit:1,...(cursor?{cursor}:{})});
      if (!stamp) {
        // A new posting for the same business date cannot enter an export already in progress.
        await write('save_expense',{expectedVersion:0,currency:'AWG',date:day,supplier:'Otro proveedor',reference:'BILL-LATE',lines:[
          {accountId:'fuel',description:'Compra posterior al corte del reporte',amountCents:1500}]});
      }
      stamp ||= p.asOf;
      assert.equal(p.asOf,stamp);
      rows.push(...p.rows);cursor=p.nextCursor;
    } while(cursor);
    const totals=Object.fromEntries(['invoice','receipt','expense','inventory_purchase'].map(kind=>[
      kind,rows.filter(r=>r.kind===kind).reduce((n,r)=>n+r.amountCents,0)]));
    assert.deepEqual(totals,{invoice:125000,receipt:50000,expense:4000,inventory_purchase:60000});
    assert.equal(rows.find(r=>r.kind==='receipt').number,invoice.number);
    assert.deepEqual(rows.filter(r=>r.kind==='invoice').map(r=>r.accountCode),['4211','4160']);
    const sale = { ...input, quoteToken:quote.quoteToken };
    const issued = await Promise.all([write('create_invoice',sale),write('create_invoice',sale)]);
    assert.deepEqual(issued.map(r=>r.document.number).sort(),['INV-2028','INV-2029']);
    assert.equal((await db.doc('commercialProductStock/product').get()).data().balances['WH-MAIN'].reserved, 2);
    const repeatedSale = { ...input, lines: [input.lines[0], input.lines[0]] };
    const repeatedSaleQuote = await call('quote_document', repeatedSale);
    const partial = await write('create_invoice', { ...repeatedSale, quoteToken: repeatedSaleQuote.quote.quoteToken });
    assert.deepEqual(partial.stockReview.map(r => r.reason), ['insufficient_stock', 'insufficient_stock']);
    for (const sale of issued) await write('update_invoice_stock', { invoiceId: sale.document.id,
      lineId: sale.stock[0].lineId, expectedStockVersion: 1, operation: 'release', reason: 'Warehouse change' });
    const batch = { invoiceId: partial.document.id, expectedVersion: 1 };
    const recovered = await Promise.all([write('reserve_invoice_products', batch), write('reserve_invoice_products', batch)]);
    assert.deepEqual(recovered[0].stock, recovered[1].stock);
    assert.equal(new Set(recovered[0].stock.map(line => line.reservationId)).size, 2);
    assert.equal((await db.doc('commercialProductStock/product').get()).data().balances['WH-MAIN'].reserved, 2);
  } finally { await db.terminate(); }
});

test('revising an unpaid invoice retains one number and cannot race a receipt on Firestore', async () => {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/, 'Local emulator required');
  const db = new Firestore({ projectId:'demo-revision-' + randomUUID().slice(0,8) });
  const day = '2026-12-22', at = day + 'T17:00:00.000Z';
  const root = 'commercialWorkspaces/DEMAC';
  try {
    await db.doc('users/owner').set({active:true,role:'admin'});
    await db.doc('clients/customer').set({name:'Test customer',active:true});
    await db.doc('services/service').set({name:'Service',itemType:'Servicio',basePrice:125,active:true});
    const workspace = createCommercialWorkspace({ db, clock:()=>new Date(at), getConfig:()=>({enabled:true,startDate:day}) });
    const call = (action, data, requestId) => workspace.execute('owner',{action,data,...(requestId ? {requestId} : {})});
    await call('save_item_account',{catalogItemId:'service', accountId:'labor-split', expectedVersion:0},randomUUID());
    async function sale(quantity) {
      const input = {customerId:'customer',date:day,lines:[{catalogItemId:'service',quantity}]};
      const { quote } = await call('quote_document',input);
      return {...input,quoteToken:quote.quoteToken};
    }
    const { document } = await call('create_invoice',await sale(1),randomUUID());
    const id = document.id;
    const change = { ...await sale(2), invoiceId:id, expectedVersion:1 };
    const key = randomUUID();
    const results = await Promise.all([call('update_invoice',change,key),call('update_invoice',change,key)]);
    assert.deepEqual(results[0],results[1]);
    assert.equal(results[0].document.number, document.number);
    assert.equal(results[0].document.balanceCents,25000);
    assert.deepEqual((await db.doc(root + '/documents/' + id + '/revisions/1').get()).data(),document);
    const edit = { ...await sale(3), invoiceId:id, expectedVersion:2 };
    const payment = { invoiceId:id, expectedVersion:2, method:'cash', amount:'25', receivedDate:day };
    const race = await Promise.allSettled([call('update_invoice',edit,randomUUID()),call('record_invoice_payment',payment,randomUUID())]);
    assert.equal(race.filter(r=>r.status === 'fulfilled').length,1);
    assert.equal(race.find(r=>r.status === 'rejected').reason.code,'version_conflict');
    const fresh = await call('get_document',{id});
    assert.equal(fresh.document.version,3);
    assert.equal(fresh.paymentSummary.balanceCents,fresh.receipts.length ? 22500 : 37500);
    assert.equal((await db.collection(root + '/documents').get()).size,1);
  } finally { await db.terminate(); }
});

test('guided decisions round trip through Firestore, remain private to the document and survive conversion', async () => {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/, 'Local emulator required');
  const db = new Firestore({ projectId: 'demo-guided-' + randomUUID().slice(0, 8) });
  const day = '2026-12-28';
  const root = 'commercialWorkspaces/DEMAC';
  try {
    await db.doc('users/office').set({ active: true, role: 'office' });
    await db.doc('clients/test').set({ name: 'Test customer' });
    await db.doc('services/unit').set({ name: 'Test split', itemType: 'Producto', basePrice: 600, active: true });
    await db.doc('services/coating').set({ name: 'Workshop coating', itemType: 'Servicio', basePrice: 100, active: true });
    for (const [catalogItemId, accountId] of [['unit', 'residential-split'], ['coating', 'labor-split']]) {
      await db.doc(root + '/itemAccounts/' + catalogItemId).set({ catalogItemId, accountId, version: 1 });
    }
    const workspace = createCommercialWorkspace({
      db, clock: () => new Date(day + 'T17:00:00Z'), getConfig: () => ({ enabled: true, startDate: day }),
    });
    const call = (action, data, requestId = randomUUID()) => workspace.execute('office', { action, data, requestId });
    const group = randomUUID();
    const input = { customerId: 'test', date: day, guidedVersion: 1, lines: [
      { catalogItemId: 'unit', quantity: 1, guided: { group, role: 'main', coating: 'budget', support: 'none' } },
    ] };
    const { quote } = await call('quote_document', input);
    const { document } = await call('create_estimate', { ...input, quoteToken: quote.quoteToken });
    const estimateId = document.id;
    const read = (await call('get_document', { id: estimateId })).document;
    assert.deepEqual(read.lines[0].guided, input.lines[0].guided);
    const change = { ...input, estimateId, expectedVersion: 1, lines: [
      { ...input.lines[0], guided: { ...read.lines[0].guided, coating: 'accepted' } },
      { catalogItemId: 'coating', quantity: 1, guided: { group, role: 'coating' } },
    ] };
    const { quote: revised } = await call('quote_document', change);
    const key = randomUUID();
    const edit = () => call('update_estimate', { ...change, quoteToken: revised.quoteToken }, key);
    const [first, retry] = await Promise.all([edit(), edit()]);
    assert.deepEqual(first, retry);
    assert.deepEqual((await db.doc(root + '/documents/' + estimateId + '/revisions/1').get()).data(), read);
    await call('approve_estimate', { estimateId, expectedVersion: 2, approvalReference: 'Test' });
    const { document: invoice } = await call('convert_estimate', { estimateId, expectedVersion: 3, date: day });
    assert.equal(invoice.totalCents, 70000);
    assert.equal(invoice.sourceEstimateId, estimateId);
    assert.deepEqual(invoice.lines.map(line => line.guided), change.lines.map(line => line.guided));
    assert.deepEqual((await call('list_documents', { type: 'invoice' })).documents[0].lines, invoice.lines);
    assert.equal((await db.collection('inventoryMovements').get()).empty, true);
  } finally { await db.terminate(); }
});
