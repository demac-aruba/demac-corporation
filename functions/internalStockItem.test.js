'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TransactionalFirestore } = require('./test-support/transactionalFirestore');
const { createCommercialWorkspace } = require('./commercialWorkspace');
const { createInventoryApi } = require('./inventoryAuthority');

const base = 'commercialWorkspaces/DEMAC';
const input = { sku: 'INS-ROLL', name: 'Rollo aislante', unit: 'rollo', unitCostCents: 10000 };

function fixture() {
  const db = new TransactionalFirestore({
    'users/fin': { role: 'finance', active: true }, 'users/wh': { role: 'warehouse', active: true },
    'workOrders/test-job': { status: 'open' },
  });
  const commercial = createCommercialWorkspace({ db, getConfig: () => ({ enabled: true }) });
  function register(requestId = 'example-000000001', data = input, uid = 'fin') {
    return commercial.execute(uid, { action: 'create_internal_stock_item', data, requestId });
  }
  return { db, register };
}

test('internal supply starts empty, physical count and usage value the actual units separately', async () => {
  const { db, register } = fixture();
  const [{ itemId }, retry] = await Promise.all([register(), register()]);
  assert.equal(itemId, retry.itemId);
  const ref = 'warehouseInventory/' + itemId;
  assert.equal(db.read(ref).quantity, undefined);
  assert.equal(db.read(ref).inventoryVersion, 2);
  assert.deepEqual(db.read(ref).stockByLocation, {});
  assert.equal(db.read(ref).cost, undefined);
  assert.equal(db.read(base + '/stockReplacementCosts/material-' + itemId).unitCostCents, 10000);
  const inventory = createInventoryApi({ db, verifyIdToken: async () => ({ uid: 'wh' }) });
  const run = (action, data) => inventory.execute({ action, data, actor: { uid: 'wh', name: 'Almacén' } });
  const stock = { itemKind: 'material', itemId, locationId: 'WH-MAIN' };
  await run('update_location_inventory_state', { ...stock, requestId: 'sample-opening-count',
    onHand: 50, expectedOnHand: 0, minimum: 0, target: 0 });
  assert.equal(db.read(ref).quantity, 50);
  const publicStock = (await run('get_snapshot', {})).items.find(item => item.id === itemId);
  assert.equal(publicStock.cost, null);
  assert.equal(publicStock.companyOnHand, 50);
  const events = () => [...db.store.keys()].filter((path) => path.startsWith(base + '/stockReplenishmentEvents/'));
  assert.deepEqual(events(), []);
  const use = { ...stock, requestId: 'sample-internal-usage', workOrderId: 'test-job', quantity: 1.25 };
  const movement = await run('issue_to_work_order', use);
  assert.equal((await run('issue_to_work_order', use)).movement.id, movement.movement.id);
  assert.equal(db.read(ref).quantity, 48.75);
  assert.equal(events().length, 1);
  const valued = db.read(events()[0]);
  assert.equal(valued.amountCents, 12500);
  assert.equal(valued.bucket, 'consumables');
});

test('standalone supply creation enforces finance, unique SKU and an explicit landed cost', async () => {
  const { db, register } = fixture();
  const rejected = (promise, code) => assert.rejects(promise, (error) => error.code === code);
  await rejected(register(undefined, input, 'wh'), 'permission-denied');
  await rejected(register(undefined, { ...input, unitCostCents: -1 }), 'invalid-argument');
  await rejected(register(undefined, { ...input, onHand: 50 }), 'invalid-argument');
  await register();
  await rejected(register('example-000000002', { ...input, sku: 'ins-roll' }), 'already-exists');
  assert.equal([...db.store.keys()].filter(path => path.startsWith('warehouseInventory/')).length, 1);
});

test('documented opening cost on a legacy supply is unique under concurrent writes and preserves movement history', async () => {
  const { db } = fixture();
  db.write('warehouseInventory/legacy', { name: 'Legado', sku: 'LG', unit: 'metro', quantity: 25 });
  const oldEvent = { itemId: 'legacy', amountCents: null };
  db.write(base + '/stockReplenishmentEvents/historical', oldEvent);
  const workspace = createCommercialWorkspace({ db, getConfig: () => ({ enabled: true }) });
  const command = (action, data, requestId, uid = 'fin') => workspace.execute(uid, { action, data, requestId });
  const list = () => command('list_internal_stock_items', { limit: 50 });
  assert.equal((await list()).items[0].hasCost, false);
  const cost = { itemId: 'legacy', unit: 'metro', unitCostCents: 233, sourceReference: 'Compra 752' };
  const set = (requestId, data = cost, uid) => command('set_initial_internal_cost', data, requestId, uid);
  await assert.rejects(set('opening-short-example', { ...cost, sourceReference: '' }), { code: 'invalid-argument' });
  await assert.rejects(set('opening-role-example', cost, 'wh'), { code: 'permission-denied' });
  const ids = ['opening-concurrent-a', 'opening-concurrent-b'];
  const result = await Promise.allSettled(ids.map(id => set(id)));
  const index = result.findIndex(entry => entry.status === 'fulfilled');
  assert.ok(index >= 0);
  assert.equal(result[1 - index].reason.code, 'failed-precondition');
  assert.deepEqual(await set(ids[index]), result[index].value);
  const privateCost = db.read(base + '/stockReplacementCosts/material-legacy');
  assert.equal(privateCost.reference, 'Compra 752');
  assert.equal(privateCost.unitCostCents, 233);
  assert.equal(db.read('warehouseInventory/legacy').quantity, 25);
  assert.deepEqual(db.read(base + '/stockReplenishmentEvents/historical'), oldEvent);
  assert.equal((await list()).items[0].hasCost, true);
  await assert.rejects(set('opening-existing-cost', { ...cost, unitCostCents: 971 }), { code: 'failed-precondition' });
});
