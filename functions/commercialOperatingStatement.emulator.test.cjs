'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Firestore } = require('@google-cloud/firestore');
const { createCommercialWorkspace } = require('./commercialWorkspace');
const { createInventoryApi } = require('./inventoryAuthority');
const { RESERVATION_POLICY_ID } = require('./commercialSalesAuthority');
const { arubaDate } = require('./commercialSalesTax');

test('statement matches a discounted sale, actual cost, return, damage, credit, refund and expense at one snapshot',
  { timeout: 90000 }, async t => {
    assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/, 'Local emulator required');
    const db = new Firestore({ projectId: 'demo-pnl-' + randomUUID().slice(0, 8) });
    t.after(() => db.terminate());
    const day = arubaDate(), actor = { uid: 'demo', role: 'admin' }, locationId = 'WH-MAIN';
    const workspace = createCommercialWorkspace({ db, getConfig: () => ({ enabled: true, startDate: day }) });
    const inventory = createInventoryApi({ db, verifyIdToken: async () => ({ uid: actor.uid }), commercialEnabled: true });
    const call = (action, data, uid = actor.uid) => workspace.execute(uid, { action, data, requestId: randomUUID() });
    const incident = data => inventory.execute({ action: 'record_inventory_incident', actor, data: {
      itemId: 'ac', itemKind: 'product', reason: 'Prueba de conciliación', requestId: randomUUID(),
      quantity: 1, locationId, ...data,
    } });
    const seed = {
      'users/demo': { active: true, role: 'admin' },
      'users/check': { active: true, role: 'auditor' },
      'users/office': { active: true, role: 'office' },
      'clients/demo': { active: true, name: 'Prueba' },
      'services/ac': { active: true, name: 'Split', inventoryUse: 'equipment', inventoryUnit: 'unidad', itemType: 'Producto', basePrice: 1000 },
      ['businessSettings/' + RESERVATION_POLICY_ID]: { active: true, mode: 'manual_release' },
      'commercialProductStock/ac': { productId:'ac', verifiedAt: new Date().toISOString(), balances:{ [locationId]:{ onHand:4, reserved:0 } } },
    };
    await Promise.all(Object.entries(seed).map(([path, value]) => db.doc(path).set(value)));
    await call('save_allocation_policy', { catalogItemId:'ac', expectedVersion:0, reason:'Prueba',
      unitEquipmentCostCents:60000, unitMaterialsCostCents:0, unitConsumablesCostCents:0,
      profitBps:2000, marketingBps:500, operationsBps:800 });
    await call('save_item_account', { catalogItemId: 'ac', accountId: 'residential-split', expectedVersion: 0 });
    const input = { customerId:'demo', date:day, lines:[
      { catalogItemId:'ac', quantity:2, discountCents:20000 },
    ] };
    const { quote } = await call('quote_document', input);
    const { document:invoice } = await call('create_invoice', { ...input, quoteToken:quote.quoteToken });
    const invoiceId = invoice.id, lineId = invoice.lines[0].id;
    assert.equal((await call('get_document', { id: invoiceId })).stock[0].status, 'reserved');
    await assert.rejects(call('update_invoice_stock', { invoiceId, lineId, operation:'reserve',
      expectedStockVersion:0, locationId }), { code:'stock_version' });
    const { stock } = await call('update_invoice_stock', { invoiceId, lineId, operation:'deliver',
      expectedStockVersion:1, recipient:'Demo' });
    await call('record_invoice_payment', { invoiceId, expectedVersion:1, receivedDate:day, method:'cash', amount:'1800' });
    const { movement:returned } = await incident({ type:'customer_return', originalMovementId:stock.movementId, expectedOnHand:2, inspected:true });
    await call('issue_credit_note', { invoiceId, expectedVersion:2, amountCents:90000,
      lines:[{lineId, amountCents:90000, returnMovementId:returned.id}], reason:'Prueba', reference:'CN' });
    await call('record_invoice_refund', { invoiceId, expectedVersion:3, amountCents:90000, method:'cash',
      reason:'Prueba', reference:'REF', executed:true });
    const distribution = await call('get_cash_distribution', { from:day, to:day });
    assert.equal(distribution.rows.length, 1);
    const net = distribution.rows[0];
    assert.equal(net.netSaleCents, 90000);
    assert.equal(net.accrualInPeriodCents, 90000);
    assert.equal(net.cashInPeriodCents, 90000);
    assert.equal(net.creditedInPeriodCents, 90000);
    assert.equal(net.refundedInPeriodCents, 90000);
    assert.equal(net.outstandingCents, 0);
    assert.equal(net.overpaymentCents, 0);
    assert.equal(net.buckets.equipment.throughCents, 60000);
    assert.equal(net.buckets.tax.throughCents, 6300);
    assert.equal(Object.values(net.buckets).reduce((n,b) => n + b.throughCents,0), 90000);
    await incident({ type:'stock_damage', expectedOnHand:3 });
    await call('save_expense', { expectedVersion:0, currency:'AWG', date:day, supplier:'Demo', reference:'EXP',
      lines:[{accountId:'fuel', description:'Fuel', amountCents:10000}, {accountId:'inventory-equipment',description:'Inventario',amountCents:30000,stockOrder:{itemId:'ac',itemKind:'product',quantity:1,locationId}}] });
    const params = { from:day, to:day, limit:1 };
    await assert.rejects(call('get_report', params, 'office'), {code:'permission-denied'});
    async function report(onStart) {
      let cursor = null, stamp;
      const rows = [], cursors = new Set();
      do {
        const page = await call('get_report', { ...params, cursor }, 'check');
        assert.equal(page.schemaVersion, 2);
        if (!stamp && onStart) await onStart();
        stamp ||= page.asOf;
        assert.equal(page.asOf, stamp);
        rows.push(...page.rows);
        cursor = page.nextCursor;
        assert.ok(!cursors.has(cursor) && cursors.size < 30);
        cursors.add(cursor);
      } while (cursor);
      return rows;
    }
    const rows = await report(() => incident({ type:'stock_loss', expectedOnHand:2 }));
    const amounts = rows.map(r => [r.kind, r.amountCents]).sort();
    assert.deepEqual(amounts, [['invoice',180000],['receipt',180000],['credit_note',-90000],['refund',-90000],
      ['delivery',120000],['loss',60000],['return',-60000],['expense',10000],['inventory_purchase',30000]].sort());
    assert.equal(rows.find(r => r.kind === 'invoice').discountCents, 20000);
    assert.equal(rows.find(r => r.kind === 'credit_note').accountCode, '4211');
    assert.equal(rows.find(r => r.kind === 'return').reference, stock.movementId);
    assert.equal(rows.filter(r => ['delivery','return'].includes(r.kind)).reduce((n,r) => n + r.amountCents,0),
      net.buckets.equipment.throughCents);
    assert.equal(rows.find(r => r.kind === 'credit_note').returnMovementId, returned.id);
    assert.equal(rows.find(r => r.kind === 'credit_note').quantity, 1);
    assert.equal(rows.find(r => r.kind === 'delivery').lineId, lineId);
    assert.equal((await report()).filter(r => r.kind === 'loss').length, 2);
    const ref = db.doc('commercialWorkspaces/DEMAC/stockReplenishmentEvents/' + stock.movementId);
    await ref.update({ matchedPhysicalCents:null });
    const unresolved = (await report()).find(r => r.kind === 'review');
    assert.equal(unresolved.amountCents, null);
    assert.equal(unresolved.movementId, stock.movementId);
    await ref.update({ itemId:'other' });
    await assert.rejects(report(), { code:'report_reconciliation' });
  });
