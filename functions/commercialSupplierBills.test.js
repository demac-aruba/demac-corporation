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
