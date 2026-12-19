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
    assert.equal(est.number,'DEMAC-EST-2026-485446');
    const {document:approved}=await write('approve_estimate',{estimateId:est.id,expectedVersion:est.version,approvalReference:'FIRMA-PRUEBA'});
    const convert={date:day,estimateId:est.id,expectedVersion:approved.version};
    const id=randomUUID();
    const converted=await Promise.all([call('convert_estimate',convert,id),call('convert_estimate',convert,id)]);
    assert.equal(converted[0].document.id,converted[1].document.id);
    const invoice=converted[0].document;
    assert.equal(invoice.number,'DEMAC-INV-2026-693594');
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
    await write('update_invoice_stock',physical);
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
  } finally { await db.terminate(); }
});
