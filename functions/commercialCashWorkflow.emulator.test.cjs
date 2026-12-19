'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Firestore } = require('@google-cloud/firestore');
const { createCommercialWorkspace } = require('./commercialWorkspace');

const weekOne = { from: '2026-11-30', to: '2026-12-05' };
const weekTwo = { from: '2026-12-14', to: '2026-12-19' };
const invoiceDate = '2026-12-02';
const settlement = { tax: 35000, profit: 85000, marketing: 42500, equipment: 200000,
  materials: 50000, consumables: 0, operations: 87500 };

function defaultPolicy(catalogItemId, labor, equipment = 0, materials = 0) {
  return {
    catalogItemId, expectedVersion: 0, reason: 'Costo documentado de demostración',
    taxBps: 700, profitBps: labor ? 2200 : 1200, marketingBps: labor ? 1200 : 500,
    unitEquipmentCostCents: equipment, unitMaterialsCostCents: materials, unitConsumablesCostCents: 0,
  };
}

function verifyBuckets(row, before, period, pending) {
  assert.equal(row.status, 'complete');
  for (const [destination, half] of Object.entries(settlement)) {
    const bucket = row.buckets[destination];
    assert.equal(bucket.plannedCents, half * 2, destination + ' forecast');
    assert.equal(bucket.accrualInPeriodCents, row.accrualInPeriodCents ? half * 2 : 0, destination + ' Accrued');
    assert.equal(bucket.beforeCents, before * half, destination + ' prior');
    assert.equal(bucket.periodCents, period * half, destination + ' selected');
    assert.equal(bucket.throughCents, (before + period) * half, destination + ' cumulative');
    assert.equal(bucket.pendingCents, pending * half, destination + ' pending');
  }
}

function noPrivateTerms(value) {
  assert.doesNotMatch(JSON.stringify(value), /equipmentCostCents|unitEquipmentCostCents|materialsCostCents|profitBps|marketingBps|capturedBy/,
    'Office-facing documents cannot contain historical costing or policies');
}

test('periods, receipts, private policies and stable pagination agree on the same Firestore snapshot', async () => {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/, 'A local Firestore emulator is required');
  const db = new Firestore({ projectId: 'demo-cash-' + randomUUID().slice(0, 8) });
  let businessDay = invoiceDate;
  const service = createCommercialWorkspace({
    db, clock: () => new Date(businessDay + 'T12:00:00Z'),
    getConfig: () => ({ enabled: true, startDate: '2026-11-01' }),
  });
  function request(uid, action, data, requestId) {
    return service.execute(uid, { action, data, ...(requestId ? { requestId } : {}) });
  }
  const write = (uid, action, data) => request(uid, action, data, randomUUID());
  const baseInvoice = { customerId: 'demo', date: invoiceDate, lines: [
    { catalogItemId: 'split', quantity: 1 },
    { catalogItemId: 'copper', quantity: 1 },
    { catalogItemId: 'install', quantity: 1 },
  ] };
  async function issue(input = baseInvoice) {
    const { quote } = await request('office', 'quote_document', input);
    const result = await write('office', 'create_invoice', { ...input, quoteToken: quote.quoteToken });
    noPrivateTerms(result);
    return result.document;
  }
  async function report(period, firstPage) {
    const results = [], seenTokens = new Set();
    let page = firstPage || await request('audit', 'get_cash_distribution', { ...period, limit: 1 });
    const stamp = page.asOf;
    assert.ok(stamp);
    for (;;) {
      assert.equal(page.asOf, stamp);
      results.push(...page.rows);
      if (!page.nextCursor) break;
      assert.ok(!seenTokens.has(page.nextCursor), 'cursor must advance');
      seenTokens.add(page.nextCursor);
      page = await request('audit', 'get_cash_distribution', { ...period, limit: 1, cursor: page.nextCursor });
    }
    assert.equal(new Set(results.map(r => r.id)).size, results.length, 'invoice appears once in a report');
    return results;
  }
  const find = (rows, id) => {
    const row = rows.find(r => r.id === id);
    assert.ok(row, 'the report must include ' + id);
    return row;
  };
  const finance = 'finance';
  const seed = {
    'users/finance': { role: 'finance', active: true }, 'users/office': { role: 'office', active: true },
    'users/audit': { role: 'auditor', active: true },
    'clients/demo': { name: 'Cliente de demostración', active: true },
    'services/split': { name: 'Equipo de prueba', itemType: 'Producto', basePrice: 4000, active: true },
    'services/copper': { name: 'Materiales de prueba', itemType: 'Producto', basePrice: 1000, active: true },
    'services/install': { name: 'Instalación de prueba', itemType: 'Servicio', basePrice: 5000, active: true },
  };
  try {
    await Promise.all(Object.entries(seed).map(([path, value]) => db.doc(path).set(value)));
    for (const [catalogItemId, accountId] of [['split','residential-split'],['copper','parts-sales'],['install','labor-installation']]) {
      await write(finance, 'save_item_account', { catalogItemId, accountId, expectedVersion: 0 });
    }
    const policies = [defaultPolicy('split', false, 400000), defaultPolicy('copper', false, 0, 100000), defaultPolicy('install', true)];
    for (const policy of policies) {
      await assert.rejects(write('audit', 'save_allocation_policy', policy), { code: 'permission-denied' });
    }
    await assert.rejects(request('office', 'get_allocation_policy', { catalogItemId: 'split' }), { code: 'permission-denied' });
    await assert.rejects(request('office', 'get_cash_distribution', weekOne), { code: 'permission-denied' });

    const unclassified = await issue();
    let row = find(await report(weekOne), unclassified.id);
    assert.equal(row.status, 'missing_policy');
    assert.equal(row.grossCents, 1000000);
    assert.equal(row.buckets, null);

    for (const policy of policies) await write(finance, 'save_allocation_policy', policy);
    const invoice = await issue();
    assert.equal(invoice.totalCents, 1000000);
    const splitSnapshot = await db.doc('commercialWorkspaces/DEMAC/allocationSnapshots/' + invoice.id).get();
    assert.ok(splitSnapshot.exists);
    businessDay = '2026-12-05';
    const key = randomUUID();
    const first = { invoiceId: invoice.id, expectedVersion: invoice.version, method: 'transfer', reference: 'DEMO-A',
      amount: '5000', receivedDate: '2026-12-05' };
    const [p1, retry] = await Promise.all([request('office', 'record_invoice_payment', first, key),
      request('office', 'record_invoice_payment', first, key)]);
    assert.deepEqual(p1.receipt, retry.receipt);
    noPrivateTerms(p1);

    // Editing today's catalog policy cannot revalue an issued invoice or fill a historical gap.
    await write(finance, 'save_allocation_policy', { ...policies[0], expectedVersion: 1, unitEquipmentCostCents: 100000 });
    const firstResults = await report(weekOne);
    assert.equal(find(firstResults, unclassified.id).status, 'missing_policy');
    row = find(firstResults, invoice.id);
    assert.equal(row.accrualInPeriodCents, 1000000);
    assert.equal(row.cashInPeriodCents, 500000);
    assert.equal(row.cashBeforeCents, 0);
    assert.equal(row.outstandingCents, 500000);
    verifyBuckets(row, 0, 1, 1);

    businessDay = '2026-12-16';
    const second = { ...first, expectedVersion: p1.document.version, reference: 'DEMO-B', receivedDate: '2026-12-16' };
    await write('office', 'record_invoice_payment', second);
    row = find(await report(weekTwo), invoice.id);
    assert.equal(row.accrualInPeriodCents, 0);
    assert.equal(row.cashBeforeCents, 500000);
    assert.equal(row.cashInPeriodCents, 500000);
    assert.equal(row.outstandingCents, 0);
    verifyBuckets(row, 1, 1, 0);
    verifyBuckets(find(await report(weekOne), invoice.id), 0, 1, 1);
    const publicDetail = await request('office', 'get_document', { id: invoice.id });
    assert.equal(publicDetail.paymentSummary.balanceCents, 0);
    noPrivateTerms(publicDetail);
    noPrivateTerms(await request('office', 'list_documents', { type: 'invoice' }));
    await assert.rejects(request('office', 'get_invoice_allocation', { invoiceId: invoice.id }), { code: 'permission-denied' });

    const historical = unclassified.lines.map((item, index) => {
      const policy = policies[index];
      return { lineId: item.id, taxBps: policy.taxBps, profitBps: policy.profitBps, marketingBps: policy.marketingBps,
        equipmentCostCents: policy.unitEquipmentCostCents, materialsCostCents: policy.unitMaterialsCostCents, consumablesCostCents: 0 };
    });
    const freeze = { invoiceId: unclassified.id, reason: 'Costo histórico confirmado con documento de prueba', lines: historical };
    await assert.rejects(write('office', 'freeze_invoice_allocation', freeze), { code: 'permission-denied' });
    const attempts = await Promise.allSettled([write(finance, 'freeze_invoice_allocation', freeze), write(finance, 'freeze_invoice_allocation', freeze)]);
    assert.equal(attempts.filter(p => p.status === 'fulfilled').length, 1, 'only one classification wins');
    verifyBuckets(find(await report(weekOne), unclassified.id), 0, 0, 2);

    const head = await request('audit', 'get_cash_distribution', { ...weekOne, limit: 1 });
    assert.ok(head.nextCursor);
    await assert.rejects(request('audit', 'get_cash_distribution', { ...weekTwo, limit: 1, cursor: head.nextCursor }));
    await db.doc('users/audit').update({ active: false });
    await assert.rejects(request('audit', 'get_cash_distribution', { ...weekOne, limit: 1, cursor: head.nextCursor }), { code: 'permission-denied' });
    await db.doc('users/audit').update({ active: true });
    const late = await issue();
    const fixed = await report(weekOne, head);
    assert.ok(!fixed.some(r => r.id === late.id), 'a later backdated invoice must not enter the in-progress report');
    assert.ok(find(await report(weekOne), late.id));

    // One week may contain collections on an old sale and a new unpaid invoice
    // for the same amount. The totals match, but the destination mix differs.
    businessDay = weekTwo.to;
    const labor = await issue({ customerId: 'demo', date: businessDay, lines: [baseInvoice.lines[2]] });
    const mixed = await report(weekTwo);
    const unpaid = find(mixed, labor.id);
    assert.deepEqual([unpaid.cashInPeriodCents, unpaid.accrualInPeriodCents], [0, 500000]);
    assert.deepEqual([find(mixed, invoice.id).cashInPeriodCents, find(mixed, invoice.id).accrualInPeriodCents], [500000, 0]);
    const laborPlan = { tax: 35000, profit: 110000, marketing: 60000, equipment: 0, materials: 0,
      consumables: 0, operations: 295000 };
    for (const [destination, half] of Object.entries(settlement)) {
      const cash = mixed.reduce((sum, item) => sum + (item.buckets?.[destination].periodCents ?? 0), 0);
      const accrued = mixed.reduce((sum, item) => sum + (item.buckets?.[destination].accrualInPeriodCents ?? 0), 0);
      assert.deepEqual([cash, accrued], [half, laborPlan[destination]], destination);
    }
  } finally {
    await db.terminate();
  }
});
