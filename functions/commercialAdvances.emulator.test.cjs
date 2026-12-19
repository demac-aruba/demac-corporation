'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Firestore } = require('@google-cloud/firestore');
const { createCommercialWorkspace } = require('./commercialWorkspace');

test('discounted estimate, two advances, single conversion and settlement reconcile across Aruba closes', async t => {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/);
  const db = new Firestore({ projectId: 'demo-advance-' + randomUUID().slice(0, 8) });
  t.after(() => db.terminate());
  const first = '2026-12-01', next = '2026-12-08';
  let date = first;
  const service = createCommercialWorkspace({ db, clock: () => new Date(date + 'T14:00:00Z'),
    getConfig: () => ({ enabled: true, startDate: '2026-11-30' }) });
  const call = (action, data, uid = 'office', requestId = randomUUID()) =>
    service.execute(uid, { action, data, requestId });
  const pages = async (action, from, to) => {
    let cursor = null;
    const rows = [], unapplied = [];
    do {
      const page = await call(action, { from, to, cursor, limit: 1 }, 'finance');
      rows.push(...page.rows);
      unapplied.push(...(page.unapplied || []));
      cursor = page.nextCursor;
    } while (cursor);
    return { rows, unapplied };
  };
  const seed = {
    'users/finance': { role: 'finance', active: true }, 'users/office': { role: 'office', active: true },
    'users/audit': { role: 'auditor', active: true },
    'clients/customer': { name:'Cliente de prueba', active:true },
    'services/ac': { name:'Demo split', itemType:'Producto', inventoryUse:'equipment', basePrice:1000, active:true },
  };
  await Promise.all(Object.entries(seed).map(([ref, value]) => db.doc(ref).set(value)));
  const policy = { catalogItemId:'ac', expectedVersion:0, reason:'Costo de prueba',
    unitEquipmentCostCents:60000, unitMaterialsCostCents:0, unitConsumablesCostCents:0,
    profitBps:2000, marketingBps:500, operationsBps:800 };
  await call('save_allocation_policy', policy, 'finance');
  await call('save_item_account', { catalogItemId: 'ac', accountId: 'residential-split', expectedVersion: 0 }, 'finance');
  const line = { catalogItemId:'ac', quantity:1, discountCents:10000 };
  const input = { customerId:'customer', date, lines:[line] };
  await assert.rejects(call('quote_document', input), { code:'permission-denied' });
  const { quote } = await call('quote_document', input, 'finance');
  assert.equal(quote.totalCents, 90000);
  assert.doesNotMatch(JSON.stringify(quote), /profitBps|equipmentCost|marketingBps/i);
  const body = { ...input, quoteToken:quote.quoteToken };
  await assert.rejects(call('create_invoice', body), { code:'permission-denied' });
  const { document: estimate } = await call('create_estimate', body, 'finance');
  const estimateId = estimate.id;
  assert.equal(estimateId, 'DEMAC-EST-2026-000001');
  const normal = { ...input, lines:[{...line,discountCents:0}] };
  const asOffice = await call('quote_document',normal);
  await assert.rejects(call('update_estimate',{...normal,estimateId,expectedVersion:1,quoteToken:asOffice.quote.quoteToken}),
    {code:'permission-denied'});
  await call('approve_estimate',{ estimateId,expectedVersion:1, approvalReference:'Demo aprobada' });
  const card = { estimateId,expectedVersion:2, receivedDate:date, amount:'540',method:'pos',reference:'POS-1' };
  await assert.rejects(call('record_estimate_payment', card,'audit'), {code:'permission-denied'});
  const key = randomUUID();
  const [advance, replay] = await Promise.all([0,1].map(() => call('record_estimate_payment',card,'office',key)));
  assert.deepEqual(advance.receipt,replay.receipt);
  assert.equal(advance.receipt.number,'DEMAC-PAY-2026-000001');
  assert.equal(advance.document.balanceCents,36000);
  const wire = await call('record_estimate_payment',{ ...card, expectedVersion:3, method:'transfer', reference:'BANK-2', amount:'90' });
  assert.equal(wire.receipt.number,'DEMAC-PAY-2026-000002');
  assert.equal(wire.document.balanceCents,27000);
  const pending = await pages('get_cash_distribution',first,first);
  assert.equal(pending.rows.length,0);
  assert.equal(pending.unapplied.reduce((s, r) => s+r.amountCents,0),63000);
  const firstExport = await pages('get_report',first,first);
  assert.equal(firstExport.rows.length,2);
  assert.ok(firstExport.rows.every(row => row.number === estimateId && row.kind === 'receipt' && row.description.includes('PAY-')));
  date = next;
  // A catalog change between the deposit and installation must not strand the money.
  await call('save_allocation_policy',{...policy,expectedVersion:1,unitEquipmentCostCents:90000},'finance');
  const { document: bill } = await call('convert_estimate',{estimateId, expectedVersion:4, date});
  assert.equal(bill.id,'DEMAC-INV-2026-000001');
  assert.equal(bill.receivedCents,63000);
  assert.equal(bill.balanceCents,27000);
  assert.deepEqual(await pages('get_report',first,first),firstExport);
  assert.deepEqual(await pages('get_cash_distribution',first,first),pending);
  const issue = await pages('get_cash_distribution',next,next);
  const row = issue.rows[0];
  assert.equal(row.accrualInPeriodCents,90000);
  assert.equal(row.cashInPeriodCents,0);
  assert.equal(row.cashBeforeCents,63000);
  assert.equal(row.outstandingCents,27000);
  assert.equal(row.buckets.equipment.throughCents,42000);
  assert.equal(row.buckets.tax.throughCents,4410);
  assert.equal(row.lineRules[0].discountCents,10000);
  assert.deepEqual(row.lineRules[0].adjusted,{ tax:6300,marketing:3591,profit:14364,operations:5745 });
  await call('save_allocation_policy',{...policy,expectedVersion:2,marketingBps:300,profitBps:1200},'finance');
  const paid = await call('record_invoice_payment',{invoiceId:bill.id,expectedVersion:1,receivedDate:date,method:'cash',amount:'270'});
  assert.equal(paid.receipt.number, 'DEMAC-PAY-2026-000003');
  assert.equal(paid.document.balanceCents,0);
  const last = await pages('get_cash_distribution',next,next);
  assert.equal(last.rows[0].cashInPeriodCents,27000);
  assert.equal(last.rows[0].buckets.equipment.periodCents,18000);
  const all = await pages('get_cash_distribution',first,next);
  assert.equal(all.rows.length,1);
  assert.equal(all.rows[0].cashInPeriodCents,90000);
  assert.equal(all.rows[0].accrualInPeriodCents,90000);
  assert.equal(all.unapplied.length,0);
  assert.equal(all.rows[0].receipts.length,3);
  assert.deepEqual(all.rows[0].lineRules,row.lineRules);
  assert.equal(all.rows[0].buckets.equipment.throughCents,60000);
  const accounting = await pages('get_report',first,next);
  assert.equal(accounting.rows.filter(r=>r.kind==='invoice').length,1);
  assert.equal(accounting.rows.filter(r=>r.kind==='receipt').reduce((n,r)=>n+r.amountCents,0),90000);
  assert.ok(accounting.rows.every(r=>r.number===bill.id));
  assert.equal((await db.collection('payments').get()).size,3);
  await db.doc('commercialWorkspaces/DEMAC/documents/'+estimateId).update({customerId:'other'});
  await assert.rejects(pages('get_cash_distribution',first,first),{code:'report_reconciliation'});
  await assert.rejects(pages('get_report',first,first),{code:'report_reconciliation'});
});
