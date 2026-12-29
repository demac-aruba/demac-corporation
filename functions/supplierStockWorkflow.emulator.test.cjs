'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Firestore } = require('@google-cloud/firestore');
const { createCommercialWorkspace } = require('./commercialWorkspace');
const { createServiceCatalogEditing, catalogToken } = require('./serviceCatalogEditing');
const { createInventoryApi } = require('./inventoryAuthority');
const { RESERVATION_POLICY_ID } = require('./commercialSalesAuthority');
const { arubaDate } = require('./commercialSalesTax');
const { summarizeReplenishment } = require('./commercialReplenishmentSummary');

const ROOT = 'commercialWorkspaces/DEMAC';
const WH = 'WH-MAIN';
const VAN = 'VAN-1';

function line(id, use, quantity, cost, price, unit) {
  return {
    itemId: id, isNew: true, name: 'Muestra ' + id, sku: 'TEST-' + id.toUpperCase(),
    unit, use, quantity, unitCost: cost, finalPrice: price, expectedToken: null,
    importOverride: null, expectedPolicyVersion: 0,
    accountId: use === 'equipment' ? 'inventory-equipment' : 'inventory-materials',
    marketing: '10', profit: '20', operations: '13',
  };
}

test('supplier bill, receipts, mixed warehouse transfer and final consumption reconcile by item', { timeout: 90000 }, async () => {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/, 'Explicit local emulator required');
  const db = new Firestore({ projectId: 'demo-supplier-' + randomUUID().slice(0, 8) });
  const day = arubaDate(), clock = () => new Date(day + 'T16:00:00Z');
  const admin = { uid: 'owner', name: 'Owner demo', role: 'admin' };
  const commerce = createCommercialWorkspace({ db, clock, getConfig: () => ({ enabled: true, startDate: day }) });
  const inventory = createInventoryApi({ db, verifyIdToken: async () => ({ uid: admin.uid }) });
  const call = (action, data, requestId, uid = admin.uid) => commerce.execute(uid, { action, data, ...(requestId ? { requestId } : {}) });
  const write = (action, data) => call(action, data, randomUUID());
  const inv = (action, data, requestId = randomUUID()) => inventory.execute({ action, actor: admin, data: { ...data, requestId } });
  const getDoc = async path => (await db.doc(path).get()).data();
  const counts = async (id, kind) => {
    const doc = await getDoc((kind === 'material' ? 'warehouseInventory/' : 'commercialProductStock/') + id);
    return (doc?.balances ?? doc?.stockByLocation) || {};
  };
  try {
    const seed = {
      'users/owner': { active: true, role: 'admin' }, 'users/field': { active: true, role: 'technician' },
      'users/office': { active: true, role: 'office' }, 'clients/sample': { active: true, name: 'Cliente de prueba' },
      ['businessSettings/' + RESERVATION_POLICY_ID]: { active: true, mode: 'manual_release' },
      ['vans/' + VAN]: { name: 'Van de prueba', active: true }, 'workOrders/job': { status: 'Confirmada', vanId: VAN },
    };
    await Promise.all(Object.entries(seed).map(([p, d]) => db.doc(p).set(d)));
    const dateBefore = new Date(Date.parse(day + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10);
    const zeros = { physicalCents: 0, cashCents: 0, transferredCents: 0 };
    await write('save_replenishment_opening', {
      date: dateBefore, reason: 'Apertura de prueba', expectedVersion: 0,
      buckets: { equipment: zeros, materials: zeros, consumables: zeros }
    });
    const bill = {
      date: day, supplier: 'Proveedor de prueba', reference: 'DEMO-1', currency: 'AWG', wire: '0', generalImport: '0',
      lines: [
        line('split', 'equipment', '2', '500', '1000', 'unidad'),
        line('cobre', 'material', '1.25', '4', '8', 'm'),
        line('limpiador', 'internal', '250', '20', '', 'litro'),
      ],
    };
    await assert.rejects(call('save_supplier_bill', bill, randomUUID(), 'field'), { code: 'permission-denied' });
    const saveKey = randomUUID();
    const [saved, savedAgain] = await Promise.all([call('save_supplier_bill', bill, saveKey), call('save_supplier_bill', bill, saveKey)]);
    let expense = saved.expense;
    assert.equal(expense.id, savedAgain.expense.id);
    assert.equal(expense.receiptStatus, 'pending');
    assert.equal(expense.totalCents, 600500);
    await assert.rejects(write('save_supplier_bill', { ...bill, reference: ' demo-1 ' }));
    const [air, copper, liquid] = expense.lines;
    assert.equal(liquid.purchase.unitLandedCostCents, 2000);
    assert.equal((await counts('split', 'product'))[WH]?.onHand || 0, 0);
    assert.equal((await counts('limpiador', 'material'))[WH]?.onHand || 0, 0);
    assert.equal((await getDoc('services/split')).basePrice, 1000);
    assert.equal((await getDoc('services/cobre')).inventoryUse, 'material');
    assert.equal(await getDoc('services/limpiador'), undefined);

    async function receive(row, quantity, verifyReplay = false) {
      const { itemId, itemKind } = row.purchase;
      const data = { expenseId: expense.id, lineId: row.lineId, expectedExpenseVersion: expense.version, itemId, itemKind, locationId: WH, quantity };
      const receiptKey = randomUUID();
      const posted = await call('receive_expense_stock', data, receiptKey);
      if (verifyReplay) {
        const retry = await call('receive_expense_stock', data, receiptKey);
        assert.equal(retry.expense.version, posted.expense.version);
        await assert.rejects(write('receive_expense_stock', data));
      }
      expense = posted.expense;
    }
    await receive(copper, 0.75, true);
    assert.equal(expense.receiptStatus, 'partial');
    assert.equal((await counts('cobre', 'product'))[WH].onHand, 0.75);
    await receive(copper, 0.5);
    await receive(air, 2);
    await receive(liquid, 250);
    assert.equal(expense.receiptStatus, 'received');
    assert.equal((await counts('split', 'product'))[WH].onHand, 2);
    assert.equal((await counts('limpiador', 'material'))[WH].onHand, 250);
    assert.equal((await counts('cobre', 'product'))[WH].onHand, 1.25);

    const dispatchLines = [
      { itemKind: 'product', itemId: 'split', quantity: 1 },
      { itemKind: 'product', itemId: 'cobre', quantity: 0.5 },
      { itemKind: 'material', itemId: 'limpiador', quantity: 4 },
    ];
    const { transfer } = await inv('create_transfer', { sourceLocationId: WH, destinationLocationId: VAN, lines: dispatchLines });
    const transferId = transfer.id, pickupKey = randomUUID();
    await inv('pickup_transfer', { transferId }, pickupKey);
    await inv('pickup_transfer', { transferId }, pickupKey);
    const enRoute = (await inventory.getSnapshot()).items.find(item => item.id === 'limpiador');
    assert.equal(enRoute.inTransit, 4);
    assert.equal(enRoute.companyOnHand, 250);
    await inv('receive_transfer', { transferId });
    const inventoryLocations = await counts('limpiador', 'material');
    assert.equal(inventoryLocations[WH].onHand, 246);
    assert.equal(inventoryLocations[VAN].onHand, 4);
    assert.equal((await counts('cobre', 'product'))[VAN].onHand, 0.5);
    const useKey = randomUUID();
    const consumption = { itemKind: 'material', itemId: 'limpiador', workOrderId: 'job', locationId: VAN, quantity: 1 };
    await inv('issue_to_work_order', consumption, useKey);
    await inv('issue_to_work_order', consumption, useKey);
    assert.equal((await counts('limpiador', 'material'))[VAN].onHand, 3);

    const cart = {
      customerId: 'sample', date: day, lines: [{ catalogItemId: 'split', quantity: 1 },
      { catalogItemId: 'cobre', quantity: 0.5 }]
    };
    await assert.rejects(call('quote_document', cart), { code: 'item_account_required' });
    await write('save_item_account', { catalogItemId: 'split', accountId: 'residential-split', expectedVersion: 0 });
    await write('save_item_account', { catalogItemId: 'cobre', accountId: 'parts-sales', expectedVersion: 0 });
    const { quote } = await call('quote_document', cart);
    const { document: invoice } = await write('create_invoice', { ...cart, quoteToken: quote.quoteToken });
    assert.equal(invoice.totalCents, 100400);
    for (const saleLine of invoice.lines) {
      const inputs = { invoiceId: invoice.id, lineId: saleLine.id, locationId: VAN };
      const warehouseHeld = saleLine.catalogItemId === 'split';
      if (warehouseHeld) {
        assert.equal((await counts('split', 'product'))[WH].reserved, 1);
        await write('update_invoice_stock', { ...inputs, operation: 'release', expectedStockVersion: 1, reason: 'Use van stock' });
      }
      await write('update_invoice_stock', { ...inputs, operation: 'reserve', expectedStockVersion: warehouseHeld ? 2 : 0 });
      await write('update_invoice_stock', { ...inputs, operation: 'deliver', expectedStockVersion: warehouseHeld ? 3 : 1, recipient: 'Destinatario demo' });
    }
    await write('record_invoice_payment', {
      invoiceId: invoice.id, expectedVersion: invoice.version,
      method: 'transfer', receivedDate: day, amount: '502.00', reference: 'DEMO-PAY'
    });
    assert.equal((await counts('split', 'product'))[VAN].onHand, 0);
    assert.equal((await counts('cobre', 'product'))[VAN].onHand, 0);
    assert.equal((await counts('split', 'product'))[WH].onHand, 1);
    const events = (await db.collection(ROOT + '/stockReplenishmentEvents').get()).docs.map(s => s.data());
    const valued = bucket => events.filter(e => e.bucket === bucket).reduce((sum, e) => sum + e.amountCents, 0);
    assert.equal(valued('equipment'), 50000);
    assert.equal(valued('materials'), 200);
    assert.equal(valued('consumables'), 8000);

    async function weeklyFunds() {
      let opening, cursor, asOf;
      const entries = [], warnings = [];
      do {
        const page = await call('get_stock_replenishment', { from: day, to: day, limit: 2, ...(cursor ? { cursor } : {}) });
        asOf ??= page.asOf;
        assert.equal(page.asOf, asOf);
        opening = page.opening;
        entries.push(...page.entries);
        warnings.push(...page.warnings);
        cursor = page.nextCursor;
      } while (cursor);
      return Object.fromEntries(summarizeReplenishment(opening, entries, warnings).map(f => [f.bucket, f]));
    }
    await assert.rejects(call('get_stock_replenishment', { from: day, to: day }, undefined, 'office'), { code: 'permission-denied' });
    const funds = await weeklyFunds();
    assert.equal(funds.equipment.periodCashCents, 25000);
    assert.equal(funds.equipment.netDueCents, 50000);
    assert.equal(funds.materials.periodCashCents, 100);
    assert.equal(funds.materials.netDueCents, 200);
    assert.equal(funds.consumables.netDueCents, 8000);

    const sent = {
      bucket: 'equipment', reference: 'Demo-Banco-1', bankDate: day, coverageDate: day,
      expectedVersion: 0, amountCents: 50000, reason: 'Transferencia efectuada en el banco de prueba'
    };
    const bankKey = randomUUID();
    await call('save_replenishment_transfer', sent, bankKey);
    await call('save_replenishment_transfer', sent, bankKey);
    assert.equal((await weeklyFunds()).equipment.netDueCents, 0);

    // Bank coverage for a model already dispatched cannot absorb payments for a different model.
    const secondBill = {
      ...bill, reference: 'DEMO-2', currency: 'USD', wire: '2', generalImport: '50',
      lines: [line('cassette', 'equipment', '1', '100', '600', 'unidad')]
    };
    expense = (await write('save_supplier_bill', secondBill)).expense;
    assert.equal(expense.totalCents, 18000);
    assert.equal(expense.landedTotalCents, 27540);
    await receive(expense.lines[0], 1);
    await write('save_item_account', { catalogItemId: 'cassette', accountId: 'commercial-cassette', expectedVersion: 0 });
    async function billAndCollect(catalogItemId, accountId, amount, reference) {
      const cart = { customerId: 'sample', date: day, lines: [{ catalogItemId, quantity: 1 }] };
      const { quote } = await call('quote_document', cart);
      assert.equal(quote.lines[0].accountId, accountId);
      const { document } = await write('create_invoice', { ...cart, quoteToken: quote.quoteToken });
      await write('record_invoice_payment', {
        invoiceId: document.id, expectedVersion: document.version,
        method: 'transfer', receivedDate: day, amount, reference
      });
      return document;
    }
    const secondInvoice = await billAndCollect('cassette', 'commercial-cassette', '600', 'DEMO-CASSETTE');
    assert.equal((await counts('cassette', 'product'))[WH].onHand, 1);
    assert.equal((await weeklyFunds()).equipment.netDueCents, 27540);

    const warehouseSale = { invoiceId: secondInvoice.id, lineId: secondInvoice.lines[0].id, locationId: WH };
    assert.equal((await counts('cassette', 'product'))[WH].reserved, 1);
    await assert.rejects(write('update_invoice_stock', { ...warehouseSale, operation: 'reserve', expectedStockVersion: 0 }),
      { code: 'stock_version' });
    await write('update_invoice_stock', { ...warehouseSale, operation: 'deliver', expectedStockVersion: 1, recipient: 'Cliente demo' });
    assert.equal((await counts('cassette', 'product'))[WH].onHand, 0);
    assert.equal((await weeklyFunds()).equipment.netDueCents, 27540);

    const { transfer: back } = await inv('create_transfer', {
      sourceLocationId: VAN, destinationLocationId: WH,
      lines: [{ itemKind: 'material', itemId: 'limpiador', quantity: 1 }]
    });
    await inv('pickup_transfer', { transferId: back.id });
    await inv('receive_transfer', { transferId: back.id });
    assert.equal((await counts('limpiador', 'material'))[WH].onHand, 247);
    assert.equal((await counts('limpiador', 'material'))[VAN].onHand, 2);
    assert.equal((await weeklyFunds()).consumables.netDueCents, 6000);

    // A new service cannot duplicate unmetered supplies already reserved on dispatch.
    const serviceEditing = createServiceCatalogEditing({ db, clock, commercialEnabled: () => true });
    const saveCleaning = unitConsumablesCostCents => serviceEditing.execute({
      uid: 'owner', action: 'save_catalog_item_with_policy', data: {
        id: 'cleaning', expectedToken: null, patch: {
          name: 'Servicio de limpieza', itemType: 'Servicio', basePrice: 100,
          durationMinutes: 60, active: true
        },
        allocationPolicy: {
          expectedVersion: 0, reason: 'Costo de insumos de limpieza', profitBps: 1000, marketingBps: 1000,
          operationsBps: null, unitEquipmentCostCents: 0, unitMaterialsCostCents: 0, unitConsumablesCostCents
        }
      }
    });
    await assert.rejects(saveCleaning(1000), { code: 'invalid-argument' });
    assert.equal(await getDoc('services/cleaning'), undefined);
    assert.equal(await getDoc(ROOT + '/allocationPolicies/item-cleaning'), undefined);
    await saveCleaning(0);
    await write('save_item_account', { catalogItemId: 'cleaning', accountId: 'labor-split', expectedVersion: 0 });
    const cleaning = await billAndCollect('cleaning', 'labor-split', '100', 'DEMO-LIMPIEZA');
    const currentSnapshot = ROOT + '/allocationSnapshots/' + cleaning.id;
    assert.equal((await getDoc(currentSnapshot)).lines[0].consumablesCostCents, 0);
    const currentFunds = await weeklyFunds();
    assert.equal(currentFunds.consumables.periodCashCents, 0);
    assert.equal(currentFunds.consumables.netDueCents, 6000);

    // Seed a pre-change service invoice with its original private reserve. The
    // ambiguous amount must still require reconciliation on a historical report.
    const legacy = await billAndCollect('cleaning', 'labor-split', '100', 'DEMO-LEGACY');
    const legacyPath = ROOT + '/allocationSnapshots/' + legacy.id;
    const priorLines = (await getDoc(legacyPath)).lines;
    await db.doc(legacyPath).update({ lines: [{ ...priorLines[0], consumablesCostCents: 1000 }] });
    const afterService = await weeklyFunds();
    assert.equal(afterService.consumables.periodCashCents, 1000);
    assert.equal(afterService.consumables.netDueCents, null);
    assert.equal(afterService.equipment.netDueCents, 27540);

    // A later supplier price changes future sales. Its cost goes into physical valuation upon receipt.
    const firstSnapshot = await getDoc(ROOT + '/allocationSnapshots/' + invoice.id);
    const priorModel = await getDoc('services/split');
    const newTerms = {
      ...line('split', 'equipment', '1', '600', '1500', 'unidad'), isNew: false,
      marketing: '8', profit: '25', operations: '15', expectedToken: catalogToken(priorModel), expectedPolicyVersion: 1
    };
    expense = (await write('save_supplier_bill', { ...bill, reference: 'DEMO-3', lines: [newTerms] })).expense;
    assert.deepEqual(await getDoc(ROOT + '/allocationSnapshots/' + invoice.id), firstSnapshot);
    assert.equal((await getDoc(ROOT + '/stockReplacementCosts/product-split')).unitCostCents, 50000);
    await receive(expense.lines[0], 1);
    assert.equal((await getDoc(ROOT + '/stockReplacementCosts/product-split')).unitCostCents, 60000);

    // Cash for a second split and an unassigned dispatch for that same SKU require a confirmed link.
    const extraTransfer = await inv('create_transfer', {
      sourceLocationId: WH, destinationLocationId: VAN,
      lines: [{ itemKind: 'product', itemId: 'split', quantity: 1 }]
    });
    await inv('pickup_transfer', { transferId: extraTransfer.transfer.id });
    await inv('receive_transfer', { transferId: extraTransfer.transfer.id });
    const nextSale = await billAndCollect('split', 'residential-split', '1500', 'DEMO-SPLIT-2');
    assert.equal((await weeklyFunds()).equipment.netDueCents, null);
    const delivery = { invoiceId: nextSale.id, lineId: nextSale.lines[0].id, locationId: VAN };
    assert.equal((await counts('split', 'product'))[WH].reserved, 1);
    await write('update_invoice_stock', { ...delivery, operation: 'release', expectedStockVersion: 1, reason: 'Use van stock' });
    await write('update_invoice_stock', { ...delivery, operation: 'reserve', expectedStockVersion: 2 });
    await write('update_invoice_stock', { ...delivery, operation: 'deliver', expectedStockVersion: 3, recipient: 'Cliente demo' });
    assert.equal((await weeklyFunds()).equipment.netDueCents, 87540);
  } finally { await db.terminate(); }
});
