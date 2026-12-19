'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createCommercialWorkspace } = require('./commercialWorkspace');
const { TransactionalFirestore } = require('./test-support/transactionalFirestore');
const { catalogToken } = require('./serviceCatalogEditing');

const ROOT = 'commercialWorkspaces/DEMAC';
const at = '2026-12-08T16:00:00Z';
function product(id, overrides = {}) {
  return {
    itemId:id, isNew:true, name:'Equipo ' + id, sku:'SKU-' + id, use:'equipment', unit:'unidad',
    quantity:'2', unitCost:'150', accountId:'inventory-equipment', importOverride:null,
    marketing:'10', profit:'20', operations:'15', finalPrice:'', expectedToken:null, expectedPolicyVersion:0,
    ...overrides,
  };
}
function fixture() {
  const db = new TransactionalFirestore({ 'users/admin':{role:'admin',active:true}, 'users/office':{role:'office',active:true} });
  const commerce = createCommercialWorkspace({ db,clock:()=>new Date(at),getConfig:()=>({enabled:true}) });
  const call = (action,data,uid = 'admin') => commerce.execute(uid,{action,data,requestId:randomUUID()});
  const save = (reference,lines) => call('save_supplier_bill', {
    date:'2026-12-07',supplier:'Proveedor',reference,currency:'USD',wire:'2',generalImport:'50',lines,
  });
  return {db,call,save};
}

test('supplier bill pricing is private, per SKU, versioned and separate from supplier amount and physical units', async () => {
  const {db,save,call} = fixture();
  const {expense} = await save('A-100',[
    product('a'),product('b',{ marketing:'5',profit:'25',operations:'20' }),
    product('c',{ use:'internal', unit:'litro', quantity:'0.5', accountId:'inventory-materials' }),
  ]);
  assert.equal(expense.supplierTotalMinor,67500);
  assert.equal(expense.totalCents,121500); // USD 675 actually billed, converted at 1.80.
  assert.equal(expense.landedTotalCents,185895);
  assert.equal(db.read('services/a').basePrice,860.63);
  assert.deepEqual(['a','b'].map(id=>db.read(ROOT + '/allocationPolicies/item-' + id).marketingBps),[1000,500]);
  assert.equal(db.read(ROOT + '/allocationPolicies/item-b').supplierExpenseId,expense.id);
  assert.equal(db.read(ROOT + '/allocationPolicies/item-c'),undefined);
  assert.equal(db.read('commercialProductStock/a'),undefined);
  assert.equal(db.read('warehouseInventory/c').quantity,undefined);
  assert.equal(db.read(ROOT + '/stockReplacementCosts/product-a'),undefined);
  const report = await call('list_expenses',{supplierBillsOnly:true},'office');
  assert.equal(report.expenses[0].id, expense.id);
  assert.deepEqual(expense.landedBasis,{exchangeRate:1.8, wireBps:200, generalImportBps:5000, method:'estimated_import'});
  assert.doesNotMatch(JSON.stringify(report),/basePrice|profit|marketing|operations|unitConsumablesCostCents/i);
  await assert.rejects(call('save_expense',{...expense,expectedVersion:1,reason:'Corrección',lines:[{accountId:'inventory-equipment',description:'Otro',amountCents:100}]}));
  await assert.rejects(save('A-100',[product('x')]),{code:'already-exists'});
  assert.equal(db.read('services/x'),undefined);
});

test('changes and new SKUs commit only together with every policy approved at its current version', async () => {
  const {db,save} = fixture();
  await save('A-101',[product('a')]);
  const before = db.read('services/a');
  const existing = product('a',{isNew:false,expectedToken:catalogToken(before),expectedPolicyVersion:0,profit:'30'});
  await assert.rejects(save('A-102',[product('new'),existing]),{code:'aborted'});
  assert.deepEqual(db.read('services/a'),before);
  assert.equal(db.read('services/new'),undefined);
  assert.equal(db.read(ROOT + '/allocationPolicies/item-new'),undefined);
  await save('A-102',[product('new'),{ ...existing,expectedPolicyVersion:1 }]);
  assert.equal(db.read(ROOT + '/allocationPolicies/item-a/revisions/2').profitBps,3000);
  assert.equal(db.read(ROOT + '/allocationPolicies/item-a/revisions/1').profitBps,2000);
});

test('receipt rejects substituting SKU, location, overreceipt and fractional pieces before changing any stock', async () => {
  const {db,save,call} = fixture();
  const {expense} = await save('A-103',[product('a')]);
  const data = { expenseId:expense.id,expectedExpenseVersion:1,lineId:expense.lines[0].lineId,itemId:'a',
    itemKind:'product',locationId:'WH-MAIN',quantity:1 };
  for (const patch of [{itemId:'b'}, {locationId:'OFFICE-MAIN'}, {quantity:3}, {quantity:0.5}])
    await assert.rejects(call('receive_expense_stock',{...data,...patch}));
  assert.equal(db.read('commercialProductStock/a'),undefined);
  const first = await call('receive_expense_stock',data);
  assert.equal(first.expense.receiptStatus,'partial');
  await assert.rejects(call('void_expense',{id:expense.id,expectedVersion:2,reason:'Anular compra'}));
  const second = await call('receive_expense_stock',{...data,expectedExpenseVersion:2});
  assert.equal(second.expense.receiptStatus,'received');
  assert.equal(second.expense.stockReceipts[0].quantity,2);
  assert.notEqual(first.stockReceipt.movementId,second.stockReceipt.movementId);
  assert.equal(db.read(ROOT+'/stockReplacementCosts/product-a').unitCostCents,41310);
  assert.equal([...db.store.keys()].filter(path=>path.startsWith('inventoryMovements/')).length,2);
});

test('a reorder preserves other approved replacement costs when calculating the SKU sale price', async () => {
  const {db,save,call} = fixture();
  await save('A-104',[product('a')]);
  const path = ROOT + '/allocationPolicies/item-a';
  const prior = db.read(path);
  await call('save_allocation_policy',{...prior, expectedVersion:1,unitConsumablesCostCents:6890,reason:'Insumos adicionales por unidad'});
  const before = db.read('services/a');
  await save('A-105',[product('a',{isNew:false,expectedPolicyVersion:2,expectedToken:catalogToken(before)})]);
  assert.equal(db.read(path).unitConsumablesCostCents,6890);
  assert.equal(db.read(path).unitEquipmentCostCents,41310);
  assert.equal(db.read('services/a').basePrice,1004.17);
});

test('ten air-conditioner models share one SKU lookup and stay pending until physical receipt', async () => {
  const { db, save } = fixture();
  let catalogScans = 0;
  const run = db.runTransaction.bind(db);
  db.runTransaction = work => run(tx => work({
    ...tx,
    get(ref) {
      if (ref.path === 'services') catalogScans++;
      return tx.get(ref);
    },
  }));
  const models = Array.from({ length:10 }, (_, index) => product('split-' + (index + 1)));
  const { expense } = await save('A-110', models);
  assert.equal(catalogScans, 1);
  assert.equal(expense.receiptStatus, 'pending');
  assert.deepEqual(expense.stockReceipts, []);
  assert.equal(new Set(expense.lines.map(line => line.lineId)).size, 10);
  assert.deepEqual(expense.lines.map(line => line.purchase.itemId), models.map(model => model.itemId));
  for (const model of models) {
    assert.equal(db.read('services/' + model.itemId).sku, model.sku);
    assert.equal(db.read('commercialProductStock/' + model.itemId), undefined);
  }
  assert.equal([...db.store.keys()].some(path => path.startsWith('inventoryMovements/')), false);
});

test('roll purchases retain invoice and freight cents while pricing and stocking metres under the same SKU', async () => {
  const {db,save,call} = fixture();
  const wire = product('wire', { name:'Cable de señal', use:'material', unit:'m', quantity:'2',
    rollLength:50, unitCost:'150', accountId:'inventory-materials', finalPrice:'10' });
  const {expense} = await save('W-50',[wire]);
  const purchase = expense.lines[0].purchase;
  assert.equal(purchase.rollCount,2);
  assert.equal(purchase.rollLength,50);
  assert.equal(purchase.quantity,100);
  assert.equal(purchase.rollSupplierMinor,15000);
  assert.equal(purchase.rollConvertedCents,27000);
  assert.equal(purchase.rollWireCents,540);
  assert.equal(purchase.rollFreightCents,13770);
  assert.equal(purchase.rollLandedCostCents,41310);
  assert.equal(purchase.unitLandedCostCents,826);
  assert.equal(purchase.unitSupplierMinor,300);
  assert.equal(purchase.unitConvertedCents + purchase.unitWireCents + purchase.unitFreightCents,826);
  assert.equal(expense.landedTotalCents,82620);
  assert.equal(expense.supplierTotalMinor,30000);
  assert.equal(expense.totalCents,54000);
  assert.equal(db.read('services/wire').inventoryUnit,'m');
  assert.equal(db.read('services/wire').basePrice,10);
  assert.equal(db.read(ROOT + '/allocationPolicies/item-wire').unitMaterialsCostCents,826);
  assert.equal(db.read('commercialProductStock/wire'),undefined);
  const existing = { ...wire, isNew:false, expectedPolicyVersion:1,
    expectedToken:catalogToken(db.read('services/wire')), rollLength:100, quantity:'1', unitCost:'400' };
  const second = await call('save_supplier_bill',{
    supplier:'Proveedor local', reference:'W-100', date:'2026-12-08', currency:'AWG', lines:[existing] });
  assert.equal(second.expense.lines[0].purchase.quantity,100);
  assert.equal(second.expense.lines[0].purchase.rollCount,1);
  assert.equal(second.expense.lines[0].purchase.rollLandedCostCents,40000);
  assert.equal(db.read(ROOT + '/allocationPolicies/item-wire').unitMaterialsCostCents,400);
  assert.equal(db.read(ROOT + '/allocationPolicies/item-wire/revisions/1').unitMaterialsCostCents,826);
  assert.equal(db.read('services/wire').basePrice,10);
  assert.equal(db.read('commercialProductStock/wire'),undefined);
  const receive = (bill, version, quantity) => call('receive_expense_stock',{
    expenseId:bill.id,expectedExpenseVersion:version,lineId:bill.lines[0].lineId,itemId:'wire',
    itemKind:'product',locationId:'WH-MAIN',quantity,
  });
  await assert.rejects(receive(expense,1,25),{code:'roll_receipt'});
  assert.equal(db.read('commercialProductStock/wire'),undefined);
  const short = await receive(expense,1,50);
  assert.equal(short.expense.receiptStatus,'partial');
  assert.equal(short.stockReceipt.rollIds.length,1);
  assert.equal(db.read('commercialProductStock/wire').onHand,50);
  const long = await receive(second.expense,1,100);
  assert.equal(long.expense.receiptStatus,'received');
  const remaining = await receive(expense,2,50);
  assert.equal(remaining.expense.receiptStatus,'received');
  const stock = db.read('commercialProductStock/wire');
  assert.equal(stock.onHand,200);
  assert.deepEqual(stock.rolls.map(r=>r.remaining).sort((a,b)=>a-b),[50,50,100]);
  assert.equal(new Set(stock.rolls.map(r=>r.id)).size,3);
  assert.doesNotMatch(JSON.stringify(stock.rolls), /cost|supplier|price/i);
  const values = [...db.store].filter(([key]) => key.startsWith(ROOT+'/stockTransferValues/roll-'));
  assert.deepEqual(values.map(([,v])=>v.rollLandedCostCents).sort((a,b)=>a-b),[40000,41310,41310]);
});

test('invalid roll combinations and fractional pieces fail without updating inventory or catalog', async () => {
  const {db,save} = fixture();
  const cable = product('cable',{ use:'material',unit:'metro',rollLength:50,accountId:'inventory-materials' });
  for (const patch of [
    {unit:'pie'}, {unit:'pieza'}, {use:'equipment'}, {use:'internal'}, {use:'consumable'},
    {rollLength:0},{rollLength:-5},{rollLength:50.5},{rollLength:'50'},{rollLength:100001},
    {quantity:'1,5'},{quantity:'0'},{unitCost:'0.01'},
  ]) await assert.rejects(save('BAD',[product('other'),{...cable,...patch}]),{code:'invalid-argument'});
  await assert.rejects(save('HALF',[product('bracket',{use:'material',unit:'unidad',quantity:'0.50'})]),
    {code:'invalid-argument'});
  await assert.rejects(save('DUP',[cable,{...cable,rollLength:100}]),{code:'invalid-argument'});
  assert.equal(db.read('services/cable'),undefined);
  assert.equal(db.read('services/other'),undefined);
  assert.equal(db.read('services/bracket'),undefined);
  assert.equal(db.read('commercialProductStock/cable'),undefined);
  const {expense} = await save('VALID',[product('bracket',{use:'material',unit:'unidad',quantity:'2'})]);
  assert.equal(expense.lines[0].purchase.quantity,2);
  assert.equal(expense.lines[0].purchase.rollLength,undefined);
});

test('same bill can price two roll sizes and two pack sizes under one policy per SKU, received independently', async () => {
  const { db, call } = fixture();
  const cable = product('coil',{use:'material', unit:'m', rollLength:50, quantity:'2', unitCost:'195.03',
    finalPrice:'12', accountId:'inventory-materials'});
  const brackets = product('brackets',{use:'material', unit:'unidad', packSize:10, quantity:'2', unitCost:'100',
    finalPrice:'30',accountId:'inventory-materials'});
  const data = {date:'2026-12-08',supplier:'Proveedor ficticio',reference:'COMBO',currency:'AWG',
    lines:[cable,brackets,{...cable,presentationOf:1,rollLength:100,quantity:'1',unitCost:'359.99'},
      {...brackets,presentationOf:2,packSize:5,quantity:'1',unitCost:'52.50'}]};
  await assert.rejects(call('save_supplier_bill',data,'office'),{code:'permission-denied'});
  const { expense } = await call('save_supplier_bill', data);
  assert.equal(expense.totalCents,100255);
  assert.equal(expense.landedTotalCents,100255);
  assert.deepEqual(expense.lines.map(l=>l.purchase.quantity),[100,20,100,5]);
  assert.deepEqual(expense.lines.map(l=>l.purchase.unitLandedCostCents),[390,1000,360,1050]);
  assert.equal(db.read(ROOT+'/allocationPolicies/item-coil').unitMaterialsCostCents,390);
  assert.equal(db.read(ROOT+'/allocationPolicies/item-brackets').unitMaterialsCostCents,1000);
  assert.equal(db.read(ROOT+'/allocationPolicies/item-brackets').version,1);
  assert.equal(db.read('commercialProductStock/coil'),undefined);
  const receive = (index,quantity,version) => {
    const {lineId,purchase} = expense.lines[index];
    return call('receive_expense_stock',{expenseId:expense.id,expectedExpenseVersion:version,lineId,
      itemId:purchase.itemId,itemKind:'product',locationId:'WH-MAIN',quantity});
  };
  await assert.rejects(receive(1,5,1),{code:'pack_receipt'});
  await assert.rejects(receive(2,50,1),{code:'roll_receipt'});
  await receive(1,10,1);
  await receive(2,100,2);
  await assert.rejects(receive(2,100,3),{code:'purchase_quantity'});
  await receive(0,50,3);
  await receive(3,5,4);
  const partial = await receive(0,50,5);
  assert.equal(partial.expense.receiptStatus,'partial');
  const final = await receive(1,10,6);
  assert.equal(final.expense.receiptStatus,'received');
  assert.deepEqual(db.read('commercialProductStock/coil').rolls.map(r=>r.capacity),[100,50,50]);
  assert.equal(db.read('commercialProductStock/brackets').onHand,25);
  assert.equal(db.read(ROOT+'/allocationPolicies/item-coil').unitMaterialsCostCents,390);
});

test('presentation companions cannot override policy, invent a product, duplicate a size or purchase fractional packages', async () => {
  const {db,save} = fixture();
  const base = product('kit', {packSize:10});
  const other = {...base,packSize:5,presentationOf:1};
  for (const patch of [{presentationOf:2},{presentationOf:'1'},{packSize:10},{itemId:'kit2'},{profit:'25'},
    {expectedPolicyVersion:3},{name:'Otra pieza'},{unit:'m'},{finalPrice:'5'},{sku:'other'},
    {packSize:1},{packSize:2.5},{packSize:100001},{quantity:'0.1'},{rollLength:5}]) {
    await assert.rejects(save('bad',[base,{...other,...patch}]),{code:'invalid-argument'});
  }
  assert.equal(db.read('services/kit'),undefined);
  assert.equal(db.read('services/kit2'),undefined);
  await save('bad',[base, other]);
  assert.equal(db.read(ROOT+'/allocationPolicies/item-kit').version,1);
});

test('physical pack valuation rounds the cumulative supplier ratio, including partial receipts and retry', async () => {
  const {db,call} = fixture();
  const inventory = require('./inventoryAuthority').createInventoryApi({db,verifyIdToken:async()=>({uid:'admin'})});
  db.write('workOrders/wo',{status:'open'});
  const small = product('small',{quantity:'2',unitCost:'10',packSize:3,finalPrice:'8'});
  const large = product('large',{quantity:'1',unitCost:'50',packSize:10000,finalPrice:'1'});
  const {expense} = await call('save_supplier_bill',{date:'2026-12-08',supplier:'Prueba',reference:'PACK',
    currency:'AWG',lines:[small,large]});
  const receive = (index,version) => call('receive_expense_stock',{
    expenseId:expense.id,expectedExpenseVersion:version,lineId:expense.lines[index].lineId,
    itemKind:'product',itemId:expense.lines[index].purchase.itemId,quantity:expense.lines[index].purchase.packSize,locationId:'WH-MAIN'});
  const issue = async(itemId,quantity,requestId=randomUUID())=>{
    const {movement}=await inventory.issueToWorkOrder({requestId,itemKind:'product',itemId,locationId:'WH-MAIN',workOrderId:'wo',quantity},
      {uid:'admin',name:'Prueba'});
    assert.doesNotMatch(JSON.stringify(movement),/costEvidence|packLandedCostCents|unitCostCents/);
    return db.read(ROOT+'/stockReplenishmentEvents/'+movement.id);
  };
  const firstReceipt = await receive(0,1);
  const key = randomUUID();
  const first = await issue('small',1,key);
  assert.deepEqual(await issue('small',1,key),first);
  const nextReceipt = await receive(0,2);
  const second = await issue('small',1);
  const third = await issue('small',1);
  assert.deepEqual([first.amountCents,second.amountCents,third.amountCents],[333,334,333]);
  assert.deepEqual([first,second,third].map(e=>e.costEvidence.offset),[0,1,2]);
  assert.equal(first.costEvidence.receiptMovementId,firstReceipt.stockReceipt.movementId);
  assert.equal(second.costEvidence.receiptMovementId,nextReceipt.stockReceipt.movementId);
  assert.equal((await issue('small',3)).amountCents,1000);
  assert.deepEqual(db.read(ROOT+'/stockReplenishmentEvents/'+first.movementId),first);
  await receive(1,3);
  const events = [await issue('large',1),await issue('large',2),await issue('large',9997)];
  assert.deepEqual(events.map(e=>e.costCents),[1,1,4998]);
  assert.equal(events.reduce((n,e)=>n+e.amountCents,0),5000);
  assert.equal(events[0].costEvidence.packSize,10000);
  assert.equal(events[0].costEvidence.packLandedCostCents,5000);
});

test('unreceived bill void requires an audited catalog decision and preserves later price changes', async () => {
  const {db, save, call} = fixture();
  const {expense} = await save('S-void',[product('a')]);
  const original = db.read('services/a');
  const command = {id:expense.id, expectedVersion:1, reason:'Supplier cancelled before shipping'};
  await assert.rejects(call('void_expense',command), {code:'failed-precondition'});
  const {expense:later} = await save('S-next',[product('a', {isNew:false, expectedToken:catalogToken(original),
    expectedPolicyVersion:1, unitCost:'450'})]);
  const current = db.read('services/a');
  assert.notEqual(current.basePrice,original.basePrice);
  const result = await call('void_expense',{...command, catalogReviewed:true});
  assert.equal(result.expense.status,'void');
  assert.equal(result.expense.catalogDisposition,'keep_current');
  assert.equal(db.read(ROOT+'/expenses/'+expense.id+'/revisions/2').catalogReviewed,true);
  assert.deepEqual(db.read('services/a'),current);
  assert.equal(db.read(ROOT+'/allocationPolicies/item-a').supplierExpenseId,later.id);
  await assert.rejects(call('receive_expense_stock',{expenseId:expense.id,lineId:expense.lines[0].lineId,
    itemId:'a',itemKind:'product',locationId:'WH-MAIN',quantity:1,expectedExpenseVersion:2}), {code:'expense_required'});
});

test('a changed SKU or inventory unit cannot be silently received against a pending bill', async () => {
  const {db,save,call}=fixture();
  const {expense}=await save('S-drift',[product('a')]);
  const original = db.read('services/a');
  for (const patch of [{sku:'different'}, {inventoryUnit:'m'}]) {
    db.write('services/a',{...original,...patch});
    await assert.rejects(call('receive_expense_stock',{expenseId:expense.id,lineId:expense.lines[0].lineId,
      itemId:'a',itemKind:'product',locationId:'WH-MAIN',quantity:1,expectedExpenseVersion:1}),{code:'purchase_identity'});
    assert.equal(db.read('commercialProductStock/a'),undefined);
  }
});
