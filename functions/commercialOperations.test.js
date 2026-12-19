'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TransactionalFirestore } = require('./test-support/transactionalFirestore');
const { RESERVATION_POLICY_ID } = require('./commercialSalesAuthority');
const { createCommercialWorkspace } = require('./commercialWorkspace');
const { readAppointmentForInvoice, readInvoiceStock, processInvoiceStock, receiveExpenseStock } = require('./commercialOperations');

const now = '2026-12-07T17:00:00.000Z';
const physical = {
  id: 'invoice-123', type: 'invoice', status: 'issued', customerId: 'c1',
  lines: [{ id: 'line-1', catalogItemId: 'p1', kind: 'product', quantity: 2 }],
};
function fixture() {
  const final = { currency: 'AWG', totalCents: 12500,
    lines: [{ id: 'L1', serviceId: 'svc', quantityMillis: 1000, unitCents: 12500, totalCents: 12500, label: 'Mantenimiento' }] };
  const db = new TransactionalFirestore({
    ['businessSettings/' + RESERVATION_POLICY_ID]: { active: true, mode: 'manual_release' },
    'commercialProductStock/p1': {
      productId: 'p1', verifiedAt: now, balances: { 'WH-MAIN': { onHand: 4, reserved: 0 }, 'OFFICE-MAIN': { onHand: 2, reserved: 0 } },
    },
    'services/p1': { name: 'Equipo', itemType: 'Producto', basePrice: 100 },
    'services/svc': { name: 'Mantenimiento', itemType: 'Servicio', basePrice: 175 },
    'clients/c1': { active: true },
    'appointments/a1': { customerId: 'c1', propertyId: 'prop1', status: 'confirmed', workOrderIds: [],
      jobCharges: { version: 7, schemaVersion: 1, paymentCount: 1, receivedCents: 5000, final } },
    'payments/pay1': { customerId: 'c1', propertyId: 'prop1', appointmentId: 'a1', method: 'cash', status: 'recorded',
      source: 'appointment-operational', verificationStatus: 'office_recorded', currency: 'AWG', amount: { currency: 'AWG', amount: 50 },
      amountCents: 5000, receivedAt: '2026-12-07T00:05:00Z' },
  });
  const actor = { uid: 'office', name: 'Oficina' };
  const source = (expectedChargeVersion) => db.runTransaction(tx => readAppointmentForInvoice({ db, tx, appointmentId: 'a1', expectedChargeVersion }));
  const update = (input, invoice = physical) => db.runTransaction(tx => processInvoiceStock({ db, tx, input: { lineId: 'line-1', ...input }, invoice, actor, now }));
  const read = () => db.runTransaction(tx => readInvoiceStock({ db, tx, invoice: physical }));
  return { db, source, update, read };
}

test('invoice source reuses confirmed prices and original receipt IDs and Aruba dates without writing', async () => {
  const { source, db } = fixture();
  const revision = db.revision;
  const result = await source(7);
  assert.equal(result.lines[0].unitCents, 12500);
  assert.equal(result.receipts[0].id, 'pay1');
  assert.equal(result.receipts[0].date, '2026-12-06');
  assert.equal(result.receivedCents, 5000);
  assert.equal(db.revision, revision);
});

test('stale versions, mismatched field evidence and already allocated receipts block issuance', async () => {
  const { source, db } = fixture();
  await assert.rejects(source(6), { code: 'charge_conflict' });
  db.write('payment_allocations/one', { paymentId: 'pay1' });
  await assert.rejects(source(7), { code: 'receipt_already_linked' });
  const { source: read2, db: db2 } = fixture();
  const record = db2.read('appointments/a1');
  record.jobCharges.final.candidateEvidence = { records: [{ id: 'changed' }], fingerprint: 'old' };
  db2.write('appointments/a1', record);
  await assert.rejects(read2(), { code: 'field_revision_changed' });
});

test('cross-customer receipts, inconsistent line totals and a financial legacy link fail closed', async () => {
  const cases = [
    ['payments/pay1', row => { row.customerId = 'other'; }, 'receipt_mismatch'],
    ['appointments/a1', row => { row.jobCharges.final.lines[0].totalCents++; }, 'unreconciled_charge'],
    ['appointments/a1', row => { row.invoiceId = 'previous-official'; }, 'appointment_review_required'],
  ];
  for (const [path, mutate, code] of cases) {
    const { db, source } = fixture();
    const record = db.read(path);
    mutate(record);
    db.write(path, record);
    await assert.rejects(source(), { code });
  }
});

test('explicit governed historical service presets preserve identity and prices; unknown catalog-free lines block', async () => {
  const { db, source } = fixture();
  const appointment = db.read('appointments/a1');
  Object.assign(appointment.jobCharges.final.lines[0], { serviceId: '', presetId: 'deep_cleaning' });
  db.write('appointments/a1', appointment);
  const result = await source();
  assert.equal(result.lines[0].kind, 'service');
  assert.equal(result.lines[0].presetId, 'deep_cleaning');
  appointment.jobCharges.final.lines[0].presetId = 'unknown';
  db.write('appointments/a1', appointment);
  await assert.rejects(source(), { code: 'unidentified_line' });
});

test('reserving and delivering affects only the chosen stock balance and is bound to one invoice line', async () => {
  const { db, update, read } = fixture();
  const reserve = { operation: 'reserve', expectedStockVersion: 0, locationId: 'WH-MAIN' };
  const concurrent = await Promise.allSettled([update(reserve), update(reserve)]);
  assert.equal(concurrent.filter(row => row.status === 'fulfilled').length, 1);
  assert.equal(db.read('commercialProductStock/p1').balances['WH-MAIN'].reserved, 2);
  assert.equal(db.read('commercialProductStock/p1').balances['WH-MAIN'].onHand, 4);
  await assert.rejects(update({ operation: 'deliver', expectedStockVersion: 1 }), { code: 'invalid_argument' });
  assert.equal((await read())[0].status, 'reserved');
  await update({ operation: 'deliver', expectedStockVersion: 1, recipient: 'Comprador' });
  await assert.rejects(update({ operation: 'deliver', expectedStockVersion: 1, recipient: 'Comprador' }), { code: 'stock_version' });
  const stock = db.read('commercialProductStock/p1');
  assert.equal(stock.balances['WH-MAIN'].onHand, 2);
  assert.equal(stock.balances['OFFICE-MAIN'].onHand, 2);
  assert.equal(stock.balances['WH-MAIN'].reserved, 0);
  const [row] = await read();
  assert.equal(row.status, 'delivered');
  assert.equal(db.read('inventoryMovements/' + row.movementId).saleId, physical.id);
  assert.equal([...db.store.keys()].filter(x => x.startsWith('inventoryMovements/')).length, 2);
});

test('release permits re-reserving the exact line at another location and cannot replay an old release', async () => {
  const { db, update } = fixture();
  const { stock: first } = await update({ operation: 'reserve', expectedStockVersion: 0, locationId: 'WH-MAIN' });
  await update({ operation: 'release', expectedStockVersion: 1, reason: 'Cambio de almacén' });
  const { stock: second } = await update({ operation: 'reserve', expectedStockVersion: 2, locationId: 'OFFICE-MAIN' });
  assert.notEqual(first.reservationId, second.reservationId);
  await assert.rejects(update({ operation: 'release', expectedStockVersion: 1, reason: 'reintento' }), { code: 'stock_version' });
  const current = db.read('commercialProductStock/p1');
  assert.equal(current.balances['WH-MAIN'].reserved, 0);
  assert.equal(current.balances['OFFICE-MAIN'].reserved, 2);
});

test('service, work order and unverified stock cannot produce a counter sale movement', async () => {
  const { db, update } = fixture();
  const command = { operation: 'reserve', expectedStockVersion: 0, locationId: 'WH-MAIN' };
  await assert.rejects(update(command, { ...physical, sourceAppointmentId: 'a1' }), { code: 'work_order_stock' });
  await assert.rejects(update(command, { ...physical, lines: [{ ...physical.lines[0], kind: 'service' }] }), { code: 'product_line_required' });
  db.write('commercialProductStock/p1', { ...db.read('commercialProductStock/p1'), verifiedAt: '' });
  await assert.rejects(update(command), { code: 'product_stock_not_verified' });
  assert.equal([...db.store.keys()].filter(x => x.startsWith('inventoryMovements/')).length, 0);
});

test('confirming supplier receipt moves units once into a selected location without recording another amount', async () => {
  const { db } = fixture();
  const path = 'commercialWorkspaces/DEMAC/expenses/exp1';
  db.write(path, { id: 'exp1', currency: 'AWG', status: 'active', version: 1, supplier: 'Mayorista',
    totalCents: 60000, inventoryCents: 55000, expenseCents: 5000, lines: [
      { lineId: 'compra', account: { type: 'inventory_asset' }, amountCents: 54900,
        stockOrder: { itemId:'p1', itemKind:'product', locationId:'OFFICE-MAIN', quantity:3, sku:'', unit:'unit', use:'equipment' } },
      { lineId: 'bolts', account: { type: 'inventory_asset' }, amountCents: 100,
        stockOrder: { itemId:'bolts', itemKind:'material', locationId:'OFFICE-MAIN', quantity:1, sku:'', unit:'unidad', use:'internal' } },
      { lineId: 'gasolina', account: { type: 'expense' }, amountCents: 5000 },
    ] });
  const receive = (options = {}) => db.runTransaction(async tx => {
    const expense = (await tx.get(db.collection('commercialWorkspaces/DEMAC/expenses').doc('exp1'))).data();
    return receiveExpenseStock({ db, tx, expense, actor: { uid: 'office' }, now, input: {
      expenseId: 'exp1', lineId: 'compra', expectedExpenseVersion: 1, itemKind: 'product', itemId: 'p1',
      locationId: 'OFFICE-MAIN', quantity: 3, ...options,
    }});
  });
  await assert.rejects(receive({ lineId: 'gasolina' }), { code: 'inventory_asset_required' });
  await assert.rejects(receive({ quantity: 0.5 }), { code: 'invalid_stock_quantity' });
  db.write('warehouseInventory/bolts', { id: 'bolts', name: 'Pernos', unit: 'unidad', quantity: 0, active: true });
  await assert.rejects(receive({ itemKind: 'material', itemId: 'bolts', quantity: 0.5 }), { code: 'purchase_identity' });
  await assert.rejects(receive({ lineId:'bolts', itemKind:'material', itemId:'bolts', quantity:0.5 }), {code:'invalid_stock_quantity'});
  const attempts = await Promise.allSettled([receive(), receive()]);
  assert.equal(attempts.filter(attempt => attempt.status === 'fulfilled').length, 1);
  const revised = db.read(path);
  assert.equal(revised.totalCents, 60000);
  assert.equal(revised.inventoryCents, 55000);
  assert.equal(revised.expenseCents, 5000);
  assert.equal(revised.version, 2);
  assert.deepEqual(db.read(path + '/revisions/2'), revised);
  assert.equal(db.read('commercialProductStock/p1').balances['OFFICE-MAIN'].onHand, 5);
  assert.equal(db.read('commercialProductStock/p1').balances['WH-MAIN'].onHand, 4);
  const movement = db.read('inventoryMovements/' + revised.stockReceipts[0].movementId);
  assert.equal(movement.expenseLineId, 'compra');
  await assert.rejects(receive({ expectedExpenseVersion: 2 }), { code: 'expense_already_received' });
});

test('receiving a fractional material preserves warehouse balances when selected location is a van', async () => {
  const { db } = fixture();
  db.write('vans/v1', { name: 'VAN-1', active: true });
  db.write('warehouseInventory/material1', { id: 'material1', name: 'Cobre', unit:'kg', quantity: 10.5, minimum: 0 });
  const expense = { id: 'exp2', currency: 'AWG', status: 'active', version: 1,
    lines: [{lineId: 'cobre', account: {type: 'inventory_asset'}, amountCents: 10000,
      stockOrder: {itemId:'material1', itemKind:'material', locationId:'v1', quantity:3.375, sku:'', unit:'kg', use:'internal'} }], inventoryCents: 10000 };
  await db.runTransaction(tx => receiveExpenseStock({ db, tx, expense, actor: {uid: 'office'}, now, input: {
    expenseId: 'exp2', lineId: 'cobre', expectedExpenseVersion: 1, itemKind: 'material', itemId: 'material1',
    locationId: 'v1', quantity: 3.375,
  } }));
  const result = db.read('warehouseInventory/material1');
  assert.equal(result.quantity, 10.5);
  assert.equal(result.stockByLocation['WH-MAIN'].onHand, 10.5);
  assert.equal(result.stockByLocation.v1.onHand, 3.375);
});

test('appointment invoice locks only charge lines; its canonical receipt flow remains available', async () => {
  const { db } = fixture();
  const { createAppointmentCharges } = require('./appointmentCharges');
  const api = createAppointmentCharges({ db, clock: () => new Date(now) });
  db.write('users/office', {active: true, role: 'office', name: 'Operadora'});
  db.write('appointments/a1/chargeEditing/current', {ownerId: 'office', sessionId: 'commercial-stock-test-session',
    token: 'commercial-stock-test-edit', expiresAtMs: new Date(now).getTime() + 80000});
  db.write('commercialWorkspaces/DEMAC/appointmentInvoices/a1', {invoiceId: 'DEMAC-INV-001', sourceChargeVersion: 7});
  const data = {appointmentId: 'a1', editSessionId: 'commercial-stock-test-session',
    editToken: 'commercial-stock-test-edit', expectedVersion: 7};
  await assert.rejects(api.execute({ uid: 'office', action: 'finalize_appointment_charges',
    data: { ...data, requestId: 'try-changing-issued-document', scopeReviewed: true, lines: [{ id: 'L1', serviceId: 'svc', quantity: 1 }] } }),
  { code: 'appointment_already_invoiced' });
  const read = await api.execute({uid: 'office', action: 'get_appointment_charges', data: {appointmentId: 'a1'}});
  assert.equal(read.nativeInvoiceId, 'DEMAC-INV-001');
  await api.execute({ uid: 'office', action: 'record_appointment_payment', data: {
    ...data, requestId: 'record-remaining-amount', payment: {method: 'cash', amount: '75.00'} } });
  const charges = db.read('appointments/a1').jobCharges;
  assert.equal(charges.final.totalCents, 12500);
  assert.equal(charges.receivedCents, 12500);
});

test('concurrent refinalization and invoice issuance cannot commit different official and operational totals', async () => {
  const { db } = fixture();
  const { createAppointmentCharges } = require('./appointmentCharges');
  const api = createAppointmentCharges({ db, clock: () => new Date(now) });
  db.write('users/office', {active: true, role: 'office', name: 'Operadora'});
  db.write('appointments/a1/chargeEditing/current', {ownerId: 'office', sessionId: 'commercial-stock-test-session',
    token: 'commercial-stock-test-edit', expiresAtMs: new Date(now).getTime() + 80000});
  const claimRef = db.collection('commercialWorkspaces/DEMAC/appointmentInvoices').doc('a1');
  const issue = db.runTransaction(async tx => {
    await tx.get(claimRef);
    const closure = await readAppointmentForInvoice({db, tx, appointmentId: 'a1', expectedChargeVersion: 7});
    tx.set(claimRef, {invoiceId: 'DEMAC-INV-001', sourceChargeVersion: 7, issuedCents: closure.totalCents});
  });
  const change = api.execute({ uid: 'office', action: 'finalize_appointment_charges', data: {
    appointmentId: 'a1', editSessionId: 'commercial-stock-test-session', editToken: 'commercial-stock-test-edit',
    expectedVersion: 7, requestId: 'try-changing-issued-document', scopeReviewed: true,
    lines: [{ id: 'L1', serviceId: 'svc', quantity: 2 }] } });
  const results = await Promise.allSettled([issue, change]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const claim = db.read('commercialWorkspaces/DEMAC/appointmentInvoices/a1');
  if (claim) assert.equal(claim.issuedCents, db.read('appointments/a1').jobCharges.final.totalCents);
  else assert.equal(db.read('appointments/a1').jobCharges.final.totalCents, 25000);
});

function expenseWorkspace() {
  const { db } = fixture();
  db.write('users/office', { role:'office', active:true });
  db.write('users/finance', { role:'finance', active:true });
  db.write('warehouseInventory/wire', {name:'Cable', sku:'W-01', unit:'m', quantity:0});
  const service = createCommercialWorkspace({ db, clock:() => new Date(now), getConfig:() => ({ enabled:true }) });
  const call = (action, data, uid='office', requestId=require('node:crypto').randomUUID()) =>
    service.execute(uid, {action, data, requestId});
  const stockOrder = {itemKind:'material', itemId:'wire', locationId:'WH-MAIN', quantity:3.375};
  const line = {accountId:'inventory-materials', description:'Cable', amountCents:1000};
  const data = {expectedVersion:0, supplier:'Local', reference:'A1', date:'2026-12-07', currency:'AWG', lines:[line]};
  return { db, call, stockOrder, line, data };
}

test('a mixed expense binds exact stock evidence before the receipt and ignores invented SKU labels', async () => {
  const {db, call, stockOrder, line, data} = expenseWorkspace();
  const save = order => call('save_expense', {...data, lines:[{...line, stockOrder:order}]});
  const revision = db.revision;
  await assert.rejects(save(), {code:'stock_order_required'});
  await assert.rejects(save({...stockOrder, sku:'Unknown'}), {code:'purchase_identity'});
  await assert.rejects(save({...stockOrder, unit:'roll'}), {code:'purchase_identity'});
  await assert.rejects(save({...stockOrder, itemKind:'product', itemId:'svc'}));
  await assert.rejects(save({...stockOrder, locationId:'v-absent'}));
  await assert.rejects(save({...stockOrder, quantity:0}), {code:'invalid_stock_quantity'});
  assert.equal(db.revision, revision);
  const {expense} = await save({...stockOrder, itemName:'AC unit'});
  assert.equal(expense.lines[0].stockOrder.sku, 'W-01');
  assert.equal(expense.lines[0].stockOrder.itemName, 'Cable');
  const input = {expenseId:expense.id, expectedExpenseVersion:1, lineId:expense.lines[0].lineId, ...stockOrder};
  const before = db.revision;
  for (const override of [{itemId:'p1', itemKind:'product', quantity:20}, {locationId:'OFFICE-MAIN'},
    {quantity:4}, {quantity:3}, {itemKind:'product'}])
    await assert.rejects(call('receive_expense_stock',{...input, ...override}), error =>
      ['purchase_identity','purchase_quantity'].includes(error.code));
  assert.equal(db.revision, before);
  assert.equal(db.read('commercialProductStock/p1').balances['WH-MAIN'].onHand, 4);
  const wire = db.read('warehouseInventory/wire');
  db.write('warehouseInventory/wire',{...wire, unit:'kg'});
  await assert.rejects(call('receive_expense_stock',input), {code:'purchase_identity'});
  db.write('warehouseInventory/wire',wire);
  const receive = () => call('receive_expense_stock',input,'office','req-mixed-receipt-1');
  assert.deepEqual(await receive(), await receive());
  assert.equal(db.read('warehouseInventory/wire').quantity,3.375);
});

test('only Finance can identify outstanding legacy lines and must preserve previous receipts and totals', async () => {
  const {db, call, stockOrder, line, data} = expenseWorkspace();
  const id = 'old-stock', path = 'commercialWorkspaces/DEMAC/expenses/' + id;
  const old = {id, ...data, status:'active', version:2, totalCents:2000, inventoryCents:2000, expenseCents:0,
    lines:['old', 'pending'].map(lineId => ({...line, lineId, account:{id:'inventory-materials', type:'inventory_asset'}})),
    stockReceipts:[{lineId:'old', itemKind:'material', itemId:'wire', quantity:2, locationId:'WH-MAIN', movementId:'old-stock'}]};
  db.write(path,old);
  db.write('commercialWorkspaces/DEMAC/expenseReferences/' +
    require('./commercialAccounting').expenseReferenceKey(old.supplier,old.reference),{expenseId:id});
  const receipt = {expenseId:id, expectedExpenseVersion:2, lineId:'pending', ...stockOrder};
  const command = {id, expectedVersion:2, reason:'Checked against original bill', stockReview:{lineId:'pending',stockOrder}};
  const before = db.revision;
  await assert.rejects(call('receive_expense_stock',receipt), {code:'stock_order_required'});
  await assert.rejects(call('save_expense',command), {code:'permission-denied'});
  for (const override of [{reason:''},{lines:[]},{totalCents:1},{stockReview:{lineId:'old',stockOrder}}])
    await assert.rejects(call('save_expense',{...command,...override},'finance'));
  assert.equal(db.revision,before);
  const result = (await call('save_expense',command,'finance')).expense;
  assert.deepEqual(result.stockReceipts,old.stockReceipts);
  assert.deepEqual(result.lines[0],old.lines[0]);
  assert.equal(result.inventoryCents,2000);
  assert.equal(result.lines[1].stockOrder.sku,'W-01');
  assert.equal(result.updatedBy,'finance');
  assert.equal(result.reason, command.reason);
  await assert.rejects(call('receive_expense_stock',receipt), {code:'expense_version'});
  const confirmed = await call('receive_expense_stock',{...receipt,expectedExpenseVersion:3});
  assert.equal(confirmed.expense.stockReceipts.length,2);
  assert.equal(confirmed.expense.totalCents,2000);
});
