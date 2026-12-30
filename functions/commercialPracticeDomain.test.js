'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { getApps } = require('firebase-admin/app');
const { createPracticeDomain } = require('./commercialPracticeDomain');
const { PracticeStore } = require('./commercialPracticeStore');
const { arubaDate } = require('./commercialSalesTax');
const { RESERVATION_POLICY_ID } = require('./commercialSalesAuthority');

const day = arubaDate();
const dates = { from: day, to: day, limit: 1 };
const locationId = 'WH-MAIN';
const seed = {
  'users/demo-office': { role: 'admin', active: true, name: 'Prueba' },
  'clients/example': { name: 'Prueba', active: true },
  'commercialWorkspaces/DEMAC/itemAccounts/unit': { catalogItemId: 'unit', accountId: 'residential-split', version: 1 },
  'services/unit': { name: 'Unidad', itemType: 'Producto', basePrice: 1000, active: true },
  'commercialProductStock/unit': {
    productId: 'unit', verifiedAt: new Date(),
    balances: { [locationId]: { onHand: 4, reserved: 0 } },
  },
  ['businessSettings/' + RESERVATION_POLICY_ID]: { active: true, mode: 'manual_release' },
};
const policy = {
  expectedVersion: 0, reason: 'Prueba', unitEquipmentCostCents: 60000, unitMaterialsCostCents: 0,
  unitConsumablesCostCents: 0, profitBps: 2000, marketingBps: 500, operationsBps: 800,
};
const snapshot = db => JSON.parse(JSON.stringify(Object.fromEntries(db.store)));
const reload = db => new PracticeStore(snapshot(db));

function practice(db = new PracticeStore(seed)) {
  const run = createPracticeDomain({ db, day });
  const call = (action, data, requestId = randomUUID()) => run('commercial', { action, data, requestId });
  const sale = async (requestId = randomUUID()) => {
    const input = {
      customerId: 'example', date: day,
      lines: [{ catalogItemId: 'unit', quantity: 1 }],
    };
    const { quote } = await call('quote_document', input);
    return (await call('create_invoice', { ...input, quoteToken: quote.quoteToken }, requestId)).document;
  };
  return { run, call, db, sale };
}

async function pages(db, action, data = dates, field = 'rows') {
  const rows = [];
  let cursor = null, stamp;
  const cursors = new Set();
  do {
    const current = reload(db);
    const page = await practice(current).call(action, { ...data, cursor });
    stamp ??= page.asOf;
    assert.equal(page.asOf, stamp);
    assert.equal(current.revision, 0);
    rows.push(...page[field]);
    cursor = page.nextCursor;
    assert.ok(!cursors.has(cursor) && cursors.size < 20);
    cursors.add(cursor);
  } while (cursor);
  return rows;
}

test('practice rejects a live adapter, unlisted operations, directory escapes and invalid profiles', async () => {
  assert.throws(() => createPracticeDomain({ db: { collection() { assert.fail('should not run'); } } }), /PracticeStore/);
  const { db, run } = practice();
  const before = snapshot(db);
  for (const [channel, payload] of [
    ['office', { action: 'delete_catalog_item' }],
    ['office', { action: 'create_appointment' }],
    ['office', { action: 'retry_van_schedule_delivery' }],
    ['inventory', { action: 'unlisted' }],
    ['commercial', { action: 'toString' }],
    ['directory', { collection: 'users' }],
    ['directory', { collection: 'clients', id: '../users/demo-office' }],
    ['directory', { collection: 'commercialWorkspaces/DEMAC/documents' }],
    ['other', { action: 'get_snapshot' }],
  ]) await assert.rejects(run(channel, payload));
  assert.deepEqual(await run('directory', { collection: 'clients' }), [{ ...seed['clients/example'], id: 'example' }]);
  assert.equal(await run('directory', { collection: 'clients', id: 'missing' }), null);
  assert.deepEqual(snapshot(db), before);
  db.write('users/demo-office', { role: 'admin', active: false });
  await assert.rejects(run('inventory', { action: 'get_snapshot', actor: { role: 'admin' } }), { code: 'permission-denied' });
  assert.equal(getApps().length, 0);
});

test('catalog policy, directory, stock and commercial sales share only their own practice store', async () => {
  const { db, run } = practice();
  const data = {
    id: 'new', expectedToken: null, allocationPolicy: policy,
    patch: { name: 'Prueba', active: true, itemType: 'Producto', basePrice: 1000, durationMinutes: 0 },
  };
  const command = { action: 'save_catalog_item_with_policy', data, uid: 'other' };
  const first = await run('office', command);
  assert.equal(first.success, true);
  assert.equal(first.item.createdById, 'demo-office');
  assert.equal((await run('office', command)).replayed, true);
  assert.equal((await run('office', { action: 'list_managed_catalog' })).items.length, 2);
  const item = await run('directory', { collection: 'services', id: 'new' });
  assert.equal(item.name, 'Prueba');
  assert.equal(item.allocationPolicy, undefined);
  assert.equal(db.read('commercialWorkspaces/DEMAC/allocationPolicies/item-new').approvedBy, 'demo-office');
  const version = db.revision;
  const count = { action: 'set_stock_level', data: {
    requestId: randomUUID(), itemKind: 'product', itemId: 'new', locationId, onHand: 3, reason: 'Prueba',
  } };
  assert.equal((await run('inventory', count)).success, true);
  assert.ok(db.revision > version);
  const restored = practice(reload(db));
  const stock = await restored.run('inventory', { action: 'get_snapshot' });
  assert.equal(stock.items.find(row => row.id === 'new').companyOnHand, 3);
  assert.equal(await practice().run('directory', { collection: 'services', id: 'new' }), null);
  assert.equal(getApps().length, 0);
});

test('real invoice, stock, payments, credit and refund reconcile across persisted pages', async () => {
  const { db, call, sale } = practice();
  await call('save_allocation_policy', { catalogItemId: 'unit', ...policy });
  const first = await sale();
  const invoiceId = first.id, lineId = first.lines[0].id;
  assert.equal((await call('get_document', { id: invoiceId })).stock[0].status, 'reserved');
  await assert.rejects(call('update_invoice_stock', { invoiceId, lineId, operation: 'reserve', locationId,
    expectedStockVersion: 0 }), { code: 'stock_version' });
  const restored = practice(reload(db));
  await restored.call('update_invoice_stock', {
    invoiceId, lineId, operation: 'deliver', recipient: 'Prueba', expectedStockVersion: 1,
  });
  await restored.call('record_invoice_payment', {
    invoiceId, expectedVersion: 1, receivedDate: day, method: 'transfer', amount: '1000', reference: 'TEST-PAY',
  });
  await restored.call('issue_credit_note', {
    invoiceId, expectedVersion: 2, amountCents: 10000, reason: 'Prueba', reference: 'TEST-CN',
    lines: [{ lineId, amountCents: 10000 }],
  });
  await restored.call('record_invoice_refund', {
    invoiceId, expectedVersion: 3, amountCents: 10000, method: 'transfer',
    reason: 'Prueba', reference: 'TEST-REF', executed: true,
  });
  const second = await restored.sale();
  const copy = reload(restored.db);
  assert.deepEqual(Object.fromEntries(restored.db.store), Object.fromEntries(copy.store));
  const ledger = await pages(copy, 'get_report');
  assert.deepEqual(ledger.map(r => [r.kind, r.amountCents]).sort(), [
    ['invoice', 100000], ['invoice', 100000], ['receipt', 100000], ['credit_note', -10000],
    ['refund', -10000], ['delivery', 60000],
  ].sort());
  const bank = await pages(copy, 'get_bank_reconciliation', dates, 'entries');
  assert.deepEqual(bank.map(r => r.amountCents), [100000, -10000]);
  const opening = await pages(copy, 'get_opening_review', { scope: 'invoices', limit: 1 });
  assert.equal(opening[0].id, second.id);
  assert.equal(opening[0].amount, 100000);
  const cash = await pages(copy, 'get_cash_distribution');
  assert.equal(cash.find(row => row.id === invoiceId).cashInPeriodCents, 90000);
  const stock = await pages(copy, 'get_stock_replenishment', dates, 'entries');
  assert.ok(stock.some(row => row.kind === 'physical' && row.saleId === invoiceId));
  assert.equal(getApps().length, 0);
});

test('concurrent replay commits once and an intervening write invalidates the report cursor', async () => {
  const { db, sale, call } = practice();
  const id = randomUUID();
  const [a, b] = await Promise.all([sale(id), sale(id)]);
  assert.equal(a.id, b.id);
  assert.equal(db.revision, 1);
  const page = await call('get_report', dates);
  assert.ok(page.nextCursor);
  await sale();
  await assert.rejects(practice(reload(db)).call('get_report', { ...dates, cursor: page.nextCursor }), { code: 'report_expired' });
  const latest = await pages(db, 'get_report');
  assert.equal(new Set(latest.map(row => row.number)).size, 2);
});

test('invalid writes never commit and practice documents remain plain JSON', async () => {
  const { db } = practice();
  const before = snapshot(db);
  const ref = db.doc('services/unit');
  assert.equal(db.read('commercialProductStock/unit').verifiedAt, seed['commercialProductStock/unit'].verifiedAt.toISOString());
  for (const value of [NaN, Infinity, 100n, new Map()]) {
    await assert.rejects(db.runTransaction(async tx => {
      tx.set(ref, { ok: true });
      tx.set(ref, { invalid: value });
    }), /Non-serializable/);
  }
  await assert.rejects(db.runTransaction(async tx => tx.delete(ref), { readOnly: true }));
  assert.equal(db.revision, 0);
  assert.deepEqual(snapshot(db), before);
});

test('supplier receipts, whole-roll transfers, estimate advances and metered delivery survive separate requests', async () => {
  let db = new PracticeStore({ ...seed, 'vans/VAN-1': { active: true, name: 'PRUEBA' } });
  const request = async (channel, action, data) => {
    const result = await practice(db).run(channel, {
      action, data: channel === 'inventory' ? { ...data, requestId: randomUUID() } : data, requestId: randomUUID(),
    });
    db = reload(db);
    return result;
  };
  const call = (action, data) => request('commercial', action, data);
  const move = (action, data) => request('inventory', action, data);
  const itemId = 'test-cable', itemKind = 'product';
  const { expense } = await call('save_supplier_bill', {
    date: day, supplier: 'Prueba', reference: 'TEST-BILL', currency: 'AWG', generalImport: '0', wire: '0',
    lines: [{
      itemId, sku: 'TEST-ROLL', name: 'Cable', isNew: true, use: 'material', unit: 'm',
      quantity: '1', unitCost: '250', finalPrice: '10', rollLength: 50, expectedToken: null,
      expectedPolicyVersion: 0, accountId: 'inventory-materials', importOverride: null,
      marketing: '10', profit: '20', operations: '13',
    }],
  });
  await call('receive_expense_stock', {
    expenseId: expense.id, expectedExpenseVersion: expense.version, lineId: expense.lines[0].lineId,
    itemId, itemKind, locationId, quantity: 50,
  });
  const rollId = db.read('commercialProductStock/' + itemId).rolls[0].id;
  const { transfer } = await move('create_transfer', {
    sourceLocationId: locationId, destinationLocationId: 'VAN-1', lines: [{ itemId, itemKind, quantity: 50, rollId }],
  });
  await move('pickup_transfer', { transferId: transfer.id });
  await move('receive_transfer', { transferId: transfer.id });
  const input = { customerId: 'example', date: day, lines: [{ catalogItemId: itemId, quantity: 8 }] };
  await assert.rejects(call('quote_document', input), { code: 'item_account_required' });
  await call('save_item_account', { catalogItemId: itemId, accountId: 'parts-sales', expectedVersion: 0 });
  const { quote } = await call('quote_document', input);
  const { document: estimate } = await call('create_estimate', { ...input, quoteToken: quote.quoteToken });
  const estimateId = estimate.id;
  await call('approve_estimate', { estimateId, expectedVersion: 1, approvalReference: 'PRUEBA' });
  await call('record_estimate_payment', { estimateId, expectedVersion: 2, receivedDate: day, method: 'cash', amount: '25' });
  const { document } = await call('convert_estimate', { estimateId, expectedVersion: 3, date: day });
  assert.equal(document.balanceCents, 5500);
  const line = { invoiceId: document.id, lineId: document.lines[0].id };
  await call('update_invoice_stock', { ...line, operation: 'reserve', rollId, locationId: 'VAN-1', expectedStockVersion: 0 });
  await call('update_invoice_stock', { ...line, operation: 'deliver', recipient: 'Prueba', expectedStockVersion: 1 });
  const stock = db.read('commercialProductStock/' + itemId);
  assert.equal(stock.balances['VAN-1'].onHand, 42);
  assert.equal(stock.rolls[0].remaining, 42);
  const ledger = await pages(db, 'get_report');
  assert.equal(ledger.filter(r => r.kind === 'receipt').length, 1);
  assert.equal(ledger.find(r => r.kind === 'delivery').amountCents, 4000);
  assert.equal(getApps().length, 0);
});
