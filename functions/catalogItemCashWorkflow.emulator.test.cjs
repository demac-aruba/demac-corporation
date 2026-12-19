'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Firestore } = require('@google-cloud/firestore');
const { createServiceCatalogEditing } = require('./serviceCatalogEditing');
const { createCommercialWorkspace } = require('./commercialWorkspace');

const root = 'commercialWorkspaces/DEMAC';
const firstWeek = { from: '2026-11-30', to: '2026-12-05' };
const secondWeek = { from: '2026-12-14', to: '2026-12-19' };

function policy(profitBps, marketingBps, operationsBps, equipment, materials) {
  return {
    expectedVersion: 0, reason: 'Costo y tasas de prueba documentados',
    taxBps: 700, profitBps, marketingBps, operationsBps,
    unitEquipmentCostCents: equipment, unitMaterialsCostCents: materials, unitConsumablesCostCents: 0,
  };
}

function product(id, name, basePrice, allocationPolicy) {
  return { id, expectedToken: null,
    patch: { name, itemType: 'Producto', basePrice, active: true, durationMinutes: 0 },
    allocationPolicy };
}

function assertPrivateTermsAbsent(record) {
  const keys = /(?:equipment|materials|consumables)costcents|(?:operations|profit|marketing|tax)bps|operationsbreakdown|allocationpolicy|capturedby/i;
  assert.doesNotMatch(JSON.stringify(record), keys, 'internal costs and rates must stay off customer and operational data');
}

test('two split models and two services use one tax and four independent commercial rules across two collections', async () => {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/);
  const db = new Firestore({ projectId: 'demo-global-tax-' + randomUUID().slice(0, 8) });
  let date = '2026-12-02';
  const clock = () => new Date(date + 'T16:00:00Z');
  const catalog = createServiceCatalogEditing({ db, clock, commercialEnabled: () => true });
  const service = createCommercialWorkspace({ db, clock, getConfig: () => ({ enabled: true, startDate: '2026-11-01' }) });
  const save = data => catalog.execute({ uid: 'admin', action: 'save_catalog_item_with_policy', data });
  const read = (uid, action, data) => service.execute(uid, { action, data });
  const change = (action, data) => service.execute('admin', { action, data, requestId: randomUUID() });
  const cartLines = [];
  async function issue(lines) {
    const cart = { customerId: 'demo', date, lines };
    const { quote } = await read('admin', 'quote_document', cart);
    return (await change('create_invoice', { ...cart, quoteToken: quote.quoteToken })).document;
  }
  try {
    await Promise.all([db.doc('users/admin').set({ role: 'admin', active: true }),
      db.doc('users/audit').set({ role: 'auditor', active: true }), db.doc('clients/demo').set({ name: 'Prueba local', active: true })]);
    const articles = [
      product('compact', 'Split 12K de prueba', 1000, policy(2000, 500, 800, 60000, 0)),
      product('large', 'Split 24K de prueba', 2000, policy(1500, 1000, 1800, 100000, 0)),
      product('standard', 'Servicio estándar de prueba', 300, policy(2500, 800, 6000, 0, 0)),
      product('deep', 'Servicio profundo de prueba', 700, policy(3200, 1200, 4900, 0, 0)),
    ];
    for (const item of articles) {
      const isService = item.id === 'standard' || item.id === 'deep';
      if (isService) Object.assign(item.patch, { itemType: 'Servicio', durationMinutes: 60 });
      delete item.allocationPolicy.taxBps; // A new client sends only the percentages owned by the article.
      await save(item);
      await change('save_item_account', { catalogItemId: item.id, accountId: isService ? 'labor-split' : 'residential-split', expectedVersion: 0 });
      cartLines.push({ catalogItemId: item.id, quantity: 1 });
    }
    // Seed an old per-item override as it could have been persisted by the previous release.
    const largePolicy = db.doc(`${root}/allocationPolicies/item-large`);
    await largePolicy.update({ taxBps: 900 });
    const invoice = await issue(cartLines);
    assert.equal(invoice.totalCents, 400000);
    const expectedRules = [[700, 500, 2000, 800], [700, 1000, 1500, 1800],
      [700, 800, 2500, 6000], [700, 1200, 3200, 4900]];
    const expectedHalf = { tax: 14000, profit: 39950, marketing: 17900, equipment: 80000, materials: 0,
      consumables: 0, operations: 48150 };
    assert.equal((await largePolicy.get()).data().taxBps, 900); // Issuing does not migrate catalog history.

    const priorInvoice = await issue([cartLines[1]]);
    const historicRef = db.doc(`${root}/allocationSnapshots/${priorInvoice.id}`);
    const historicLines = (await historicRef.get()).data().lines.map(line => ({ ...line, taxBps: 900 }));
    await historicRef.update({ lines: historicLines }); // Simulate a snapshot frozen under the previous version.

    let version = invoice.version;
    for (const [receiptNumber, period] of [firstWeek, secondWeek].entries()) {
      date = period.to;
      const paid = await change('record_invoice_payment', { invoiceId: invoice.id, expectedVersion: version,
        method: 'transfer', reference: 'DEMO-' + receiptNumber, amount: '2000', receivedDate: date });
      version = paid.document.version;
      const row = await invoiceRow(read, period, invoice.id);
      assert.equal(row.cashInPeriodCents, 200000);
      assert.equal(row.outstandingCents, receiptNumber === 0 ? 200000 : 0);
      assert.deepEqual(row.lineRules.map(rule => [rule.taxBps, rule.marketingBps, rule.profitBps, rule.operationsBps]), expectedRules);
      assert.deepEqual(Object.fromEntries(Object.entries(row.buckets).map(([name, value]) => [name, value.periodCents])), expectedHalf);
      assert.equal(row.operationsBreakdown.target.periodCents, 48150);
      if (receiptNumber === 0) {
        const revised = { ...articles[1].allocationPolicy, catalogItemId: 'large', expectedVersion: 1, marketingBps: 1300 };
        await assert.rejects(change('save_allocation_policy', { ...revised, taxBps: 950 }), { code: 'invalid-argument' });
        await change('save_allocation_policy', revised);
        assert.equal((await largePolicy.get()).data().marketingBps, 1300);
      }
    }
    const historic = await invoiceRow(read, firstWeek, priorInvoice.id);
    assert.equal(historic.buckets.tax.plannedCents, 18000);
    assert.deepEqual((await historicRef.get()).data().lines, historicLines);
  } finally {
    await db.terminate();
  }
});

async function invoiceRow(read, period, invoiceId) {
  let cursor;
  const matches = [];
  do {
    const page = await read('audit', 'get_cash_distribution', { ...period, ...(cursor ? { cursor } : {}) });
    matches.push(...page.rows.filter(row => row.id === invoiceId));
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(matches.length, 1);
  return matches[0];
}

function verifyHalf(row, second = false) {
  assert.equal(row.status, 'complete');
  assert.equal(row.accrualInPeriodCents, second ? 0 : 120000);
  assert.equal(row.cashBeforeCents, second ? 60000 : 0);
  assert.equal(row.cashInPeriodCents, 60000);
  assert.equal(row.outstandingCents, second ? 0 : 60000);
  const expected = { tax: 4200, profit: 13000, marketing: 3500, equipment: 30000,
    materials: 3800, consumables: 0, operations: 5500 };
  for (const [name, half] of Object.entries(expected)) {
    assert.equal(row.buckets[name].periodCents, half, name + ' in period');
    assert.equal(row.buckets[name].plannedCents, 2 * half, name + ' on invoice');
    assert.equal(row.buckets[name].pendingCents, second ? 0 : half, name + ' awaiting collection');
  }
  assert.equal(Object.values(row.buckets).reduce((sum, part) => sum + part.periodCents, 0), 60000);
  assert.deepEqual(row.lineRules.map(r => [r.saleCents, r.marketingBps, r.profitBps, r.operationsBps,
    r.equipmentCostCents, r.materialsCostCents]), [
    [100000, 500, 2000, 800, 60000, 0], [20000, 1000, 3000, 1500, 0, 7600],
  ]);
  assert.equal(row.operationsBreakdown.target.periodCents, 5500);
  assert.equal(row.operationsBreakdown.variance.periodCents, 0);
}

async function verifyOperationsModes({ read, change, save, ref, date }) {
  // A catalog service can define rates without an operating minimum or a supplier cost.
  const serviceDraft = {
    id: 'labor', expectedToken: null,
    patch: { name: 'Servicio sintético', itemType: 'Servicio', durationMinutes: 60, basePrice: 100, active: true },
    allocationPolicy: policy(2000, 500, null, 0, 0),
  };
  const serviceCreated = await save(serviceDraft);
  assert.equal(serviceCreated.item.basePrice, 100);
  await change('finance', 'save_item_account', { catalogItemId: 'labor', accountId: 'labor-installation', expectedVersion: 0 });
  const labor = { customerId: 'demo', date, lines: [{ catalogItemId: 'labor', quantity: 1 }] };
  const laborQuote = await read('office', 'quote_document', labor);
  const { document: laborInvoice } = await change('office', 'create_invoice', { ...labor, quoteToken: laborQuote.quote.quoteToken });
  const laborRow = await invoiceRow(read, firstWeek, laborInvoice.id);
  assert.equal(laborRow.buckets.operations.plannedCents, 6800);
  assert.equal(laborRow.buckets.equipment.plannedCents, 0);
  assert.equal(laborRow.buckets.operations.periodCents, 0);
  assert.equal(laborRow.operationsBreakdown, null);
  assert.equal(Object.hasOwn((await ref('labor').get()).data(), 'operationsBps'), false);

  const zero = await save({ ...serviceDraft, patch: {}, expectedToken: serviceCreated.item.catalogToken,
    allocationPolicy: { ...serviceDraft.allocationPolicy, expectedVersion: 1, operationsBps: 0 } });
  assert.equal((await ref('labor').get()).data().operationsBps, 0);
  const { quote: newQuote } = await read('office', 'quote_document', labor);
  const { document: zeroTarget } = await change('office', 'create_invoice', { ...labor, quoteToken: newQuote.quoteToken });
  const zeroRow = await invoiceRow(read, firstWeek, zeroTarget.id);
  assert.equal(zeroRow.operationsBreakdown.target.plannedCents, 0);
  assert.equal(zeroRow.operationsBreakdown.variance.plannedCents, 6800);
  const oldClient = { ...serviceDraft.allocationPolicy, expectedVersion: 2 };
  delete oldClient.operationsBps;
  await assert.rejects(save({ ...serviceDraft, expectedToken: zero.item.catalogToken, allocationPolicy: oldClient }));
  assert.equal((await ref('labor').get()).data().operationsBps, 0);
  await save({ ...serviceDraft, patch: {}, expectedToken: zero.item.catalogToken,
    allocationPolicy: { ...serviceDraft.allocationPolicy, expectedVersion: 2, operationsBps: null } });
  assert.equal(Object.hasOwn((await ref('labor').get()).data(), 'operationsBps'), false);
  assert.equal((await invoiceRow(read, firstWeek, zeroTarget.id)).operationsBreakdown.target.plannedCents, 0);
}

test('catalog registration atomically prices a mixed sale and preserves private per-item terms across payments and edits', async () => {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/, 'A local emulator is required');
  const db = new Firestore({ projectId: 'demo-item-cash-' + randomUUID().slice(0, 8) });
  let date = '2026-12-02';
  const clock = () => new Date(date + 'T16:00:00Z');
  const catalog = createServiceCatalogEditing({ db, clock, commercialEnabled: () => true });
  const service = createCommercialWorkspace({ db, clock, getConfig: () => ({ enabled: true, startDate: '2026-11-01' }) });
  const save = (data, uid = 'admin') => catalog.execute({ uid, action: 'save_catalog_item_with_policy', data });
  const read = (uid, action, data) => service.execute(uid, { action, data });
  const change = (uid, action, data) => service.execute(uid, { action, data, requestId: randomUUID() });
  const ref = (id) => db.doc(`${root}/allocationPolicies/item-${id}`);
  const ac = product('ac', 'Aire sintético', 1000, policy(2000, 500, 800, 60000, 0));
  const material = product('material', 'Material sintético', 200, policy(3000, 1000, 1500, 0, 7600));
  try {
    await Promise.all(Object.entries({
      'users/admin': { role: 'admin', active: true }, 'users/office': { role: 'office', active: true },
      'users/finance': { role: 'finance', active: true }, 'users/audit': { role: 'auditor', active: true },
      'clients/demo': { name: 'Cliente sintético', active: true },
    }).map(([path, value]) => db.doc(path).set(value)));

    for (const uid of ['office', 'finance', 'audit']) {
      await assert.rejects(save(ac, uid));
    }
    const disabled = createServiceCatalogEditing({ db, clock, commercialEnabled: () => false });
    await assert.rejects(disabled.execute({ uid: 'admin', action: 'save_catalog_item_with_policy', data: ac }));
    await assert.rejects(save({ ...ac, allocationPolicy: { ...ac.allocationPolicy, profitBps: -1 } }));
    assert.equal((await db.doc('services/ac').get()).exists, false);
    assert.equal((await ref('ac').get()).exists, false);
    assert.equal((await db.collection('services/ac/catalogEvents').get()).size, 0);

    await verifyOperationsModes({ read, change, save, ref, date });

    const [a, m] = await Promise.all([save(ac), save(material)]);
    assert.equal(a.item.basePrice, 1000); assert.equal(m.item.basePrice, 200);
    assertPrivateTermsAbsent(a.item);
    assertPrivateTermsAbsent((await catalog.execute({ uid: 'office', action: 'list_managed_catalog' })).items);
    const copy = await save(ac);
    assert.equal(copy.replayed, true);
    assert.equal((await db.collection('services/ac/catalogEvents').get()).size, 1);
    assert.equal((await ref('ac').collection('revisions').get()).size, 1);
    await assert.rejects(read('office', 'get_allocation_policy', { catalogItemId: 'ac' }), { code: 'permission-denied' });
    const materialPolicy = await read('finance', 'get_allocation_policy', { catalogItemId: 'material' });
    assert.equal(materialPolicy.policy.operationsBps, 1500);
    const acMapping = { catalogItemId: 'ac', accountId: 'residential-split', expectedVersion: 0 };
    await assert.rejects(change('office', 'save_item_account', acMapping), { code: 'permission-denied' });
    await change('finance', 'save_item_account', acMapping);
    await change('finance', 'save_item_account', { catalogItemId: 'material', accountId: 'parts-sales', expectedVersion: 0 });
    const cart = { customerId: 'demo', date, lines: [
      { catalogItemId: 'ac', quantity: 1 },
      { catalogItemId: 'material', quantity: 1 },
    ] };
    const { quote } = await read('office', 'quote_document', cart);
    assertPrivateTermsAbsent(quote);
    const { document: invoice } = await change('office', 'create_invoice', { ...cart, quoteToken: quote.quoteToken });
    assert.equal(invoice.totalCents, 120000);
    assertPrivateTermsAbsent(invoice);
    const original = await read('finance', 'get_invoice_allocation', { invoiceId: invoice.id });
    assert.equal(original.snapshot.version, 2);
    assert.deepEqual(original.snapshot.lines.map(line => line.operationsBps), [800, 1500]);

    date = '2026-12-05';
    const payment = { invoiceId: invoice.id, expectedVersion: invoice.version, method: 'transfer',
      reference: 'DEMO-1', amount: '600', receivedDate: date };
    const first = await change('office', 'record_invoice_payment', payment);
    verifyHalf(await invoiceRow(read, firstWeek, invoice.id));

    // If finance has changed the policy, a stale edit cannot silently change the public sale price.
    const attempted = { ...ac, expectedToken: a.item.catalogToken, patch: { basePrice: 1200 },
      allocationPolicy: { ...ac.allocationPolicy, expectedVersion: 0, marketingBps: 700 } };
    await assert.rejects(save(attempted));
    assert.equal((await db.doc('services/ac').get()).data().basePrice, 1000);
    assert.equal((await ref('ac').get()).data().marketingBps, 500);
    const revised = { ...attempted, allocationPolicy: { ...attempted.allocationPolicy, expectedVersion: 1 } };
    await save(revised);
    assert.equal((await db.doc('services/ac').get()).data().basePrice, 1200);
    assert.equal((await ref('ac').get()).data().marketingBps, 700);
    assert.equal((await ref('ac').collection('revisions').get()).size, 2);

    date = '2026-12-16';
    await change('office', 'record_invoice_payment', { ...payment, reference: 'DEMO-2', receivedDate: date,
      expectedVersion: first.document.version });
    verifyHalf(await invoiceRow(read, secondWeek, invoice.id), true);
    verifyHalf(await invoiceRow(read, firstWeek, invoice.id));
    const detail = await read('office', 'get_document', { id: invoice.id });
    assert.equal(detail.document.lines[0].totalCents, 100000);
    assert.equal(detail.paymentSummary.balanceCents, 0);
    assertPrivateTermsAbsent(detail);
  } finally {
    await db.terminate();
  }
});
