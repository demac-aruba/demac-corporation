'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Firestore } = require('@google-cloud/firestore');
const { createInventoryApi } = require('./inventoryAuthority');
const { createCommercialSalesAuthority, RESERVATION_POLICY_ID } = require('./commercialSalesAuthority');

test('a real 8 m committed delivery and a concurrent 2 m offcut consume only 10 m, followed by an inspected return to loose stock',
  { timeout: 60000 }, async t => {
    assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/);
    const db = new Firestore({ projectId:'demo-loss-' + randomUUID().slice(0,8) });
    t.after(() => db.terminate());
    const source = 'VAN-1';
    const operator = { uid:'demo', name:'Test User', role:'office' };
    const actor = { id:'demo', name:'Test User', source:'demac-erp' };
    const product = { itemKind:'product', itemId:'cable' };
    const root = 'commercialWorkspaces/DEMAC/';
    const seed = {
      'users/demo': {active:true, role:operator.role}, 'vans/VAN-1': {active:true}, 'clients/demo': {active:true,name:'Demo'},
      ['businessSettings/' + RESERVATION_POLICY_ID]: {active:true,mode:'manual_release',version:1},
      'services/cable': { itemType:'Producto', name:'Cable', sku:'TEST-CABLE', inventoryUse:'material', inventoryUnit:'m', basePrice:10, active:true },
      [root + 'stockReplacementCosts/product-cable']: { unitCostCents:500, bucket:'materials',unit:'m' },
    };
    await Promise.all(Object.entries(seed).map(([path, value])=>db.doc(path).set(value)));
    const sales = createCommercialSalesAuthority({db});
    const inventory = createInventoryApi({db, commercialEnabled:true, verifyIdToken:async()=>({uid:operator.uid})});
    const send = data => inventory.execute({action:'record_inventory_incident',data,actor:operator});
    const readStock = async () => (await db.doc('commercialProductStock/cable').get()).data();
    await inventory.setStockLevel({...product, locationId:source, requestId:randomUUID(), onHand:50, rollCounts:[50]},operator);
    const rollId = (await readStock()).rolls[0].id;
    const {reservationId} = await sales.createReservation({ productId:'cable', sourceLocationId:source, customerId:'demo',
      actor, idempotencyKey:randomUUID(), quantity:8, rollId });
    const delivery = await sales.commitReservation({reservationId,saleId:'INV-TEST',actor});
    const waste = { type:'stock_waste', ...product, rollId, requestId:randomUUID(), locationId:source,
      expectedOnHand:42,quantity:2,originalMovementId:delivery.movement.id,reason:'Recorte de instalación' };
    const competing = await Promise.allSettled([send(waste),send({...waste,requestId:randomUUID()})]);
    assert.equal(competing.filter(r=>r.status==='fulfilled').length,1);
    assert.equal(competing.find(r=>r.status==='rejected').reason.code,'stock_changed');
    assert.equal((await readStock()).rolls[0].remaining,40);
    const entry = { type:'customer_return', ...product, requestId:randomUUID(), locationId:'WH-MAIN', expectedOnHand:0,
      quantity:1.5, originalMovementId:delivery.movement.id, inspected:true, reason:'Material recuperado sin usar' };
    const duplicate = await Promise.all([send(entry),send(entry)]);
    assert.equal(duplicate.filter(result=>result.replayed).length,1);
    const stock = await readStock();
    assert.equal(stock.rolls[0].remaining,40);
    assert.equal(stock.balances['WH-MAIN'].onHand,1.5);
    assert.equal(stock.onHand,41.5);
    const events=(await db.collection(root+'stockReplenishmentEvents').get()).docs.map(d=>d.data());
    assert.equal(events.length,3);
    assert.deepEqual(events.map(e=>e.amountCents).sort((a,b)=>a-b),[-750,1000,4000]);
    const snapshot = await inventory.getSnapshot();
    assert.doesNotMatch(JSON.stringify(snapshot),/amountCents|costCents|matchedPhysicalCents/);
  });
