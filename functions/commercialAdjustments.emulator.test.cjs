'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Firestore } = require('@google-cloud/firestore');
const { createCommercialWorkspace } = require('./commercialWorkspace');

test('separate credit and refund periods, permission denials, retries and competing requests preserve one customer balance', async t => {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/);
  const db = new Firestore({ projectId: 'demo-adjust-' + randomUUID().slice(0, 8) });
  t.after(() => db.terminate());
  const first = '2026-12-01', second = '2026-12-08', third = '2026-12-10';
  let date = first;
  const service = createCommercialWorkspace({ db, clock: () => new Date(date + 'T12:00:00Z'),
    getConfig: () => ({ enabled: true, startDate: '2026-11-30' }) });
  const run = (action, data, uid = 'finance', requestId = randomUUID()) =>
    service.execute(uid, { action, data, requestId });
  const seed = {
    'users/finance': { role: 'finance', active: true }, 'users/office': { role: 'office', active: true },
    'users/audit': { role: 'auditor', active: true },
    'clients/demo': { name:'Demo', active:true },
    'services/ac': { name:'Demo', itemType:'Producto', inventoryUse:'equipment', basePrice:1000, active:true },
  };
  await Promise.all(Object.entries(seed).map(([path, value]) => db.doc(path).set(value)));
  await run('save_allocation_policy', { catalogItemId:'ac', expectedVersion:0, reason:'Demo',
    unitEquipmentCostCents:60000, unitMaterialsCostCents:0, unitConsumablesCostCents:0,
    profitBps:2000, marketingBps:500, operationsBps:800 });
  await run('save_item_account', { catalogItemId: 'ac', accountId: 'residential-split', expectedVersion: 0 });
  const input = { customerId:'demo', date, lines:[{ catalogItemId:'ac', quantity:1 }] };
  const { quote } = await run('quote_document', input);
  const { document: estimate } = await run('create_estimate', { ...input, quoteToken: quote.quoteToken });
  const estimateId = estimate.id;
  await run('approve_estimate', { estimateId, expectedVersion: 1, approvalReference: 'demo' });
  await run('record_estimate_payment', { estimateId, expectedVersion: 2, receivedDate:date, method:'cash', amount:'800' });
  const { document } = await run('convert_estimate', { estimateId, expectedVersion:3, date });
  const invoiceId = document.id;
  const credit = { invoiceId, expectedVersion: 1, amountCents: 30000, reason: 'Demo', reference: 'CN-A',
    lines: [{ lineId: 'line-1', amountCents: 30000 }] };
  date = second;
  for (const uid of ['office', 'audit'])
    await assert.rejects(run('issue_credit_note', credit, uid), { code: 'permission-denied' });
  const key = randomUUID();
  const [issue, retry] = await Promise.all([0,1].map(() => run('issue_credit_note', credit, 'finance', key)));
  assert.deepEqual(issue, retry);
  assert.equal(issue.document.balanceCents, 0);
  assert.equal(issue.document.refundDueCents, 10000);
  await assert.rejects(run('issue_credit_note', { ...credit, reason: 'Changed' }, 'finance', key), { code: 'already-exists' });
  await assert.rejects(run('record_invoice_payment', { invoiceId, expectedVersion: 2, receivedDate:date, method:'cash', amount:'1' }),
    { code: 'payment_balance' });
  date = third;
  const refund = { invoiceId, expectedVersion: 2, amountCents: 8000, reason: 'Demo', reference: 'R-A',
    method: 'transfer', executed: true };
  await assert.rejects(run('record_invoice_refund', refund, 'office'), { code: 'permission-denied' });
  const requests = ['R-A','R-B'].map(reference => ({ ...refund, reference }));
  const results = await Promise.allSettled(requests.map(req => run('record_invoice_refund', req)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'version_conflict');
  const previous = requests[results.findIndex(r => r.status === 'fulfilled')];
  await assert.rejects(run('record_invoice_refund', { ...previous, expectedVersion: 3, amountCents: 2000 }),
    { code: 'adjustment_duplicate' });
  const { document: final, paymentSummary, receipts } = await run('get_document', { id: invoiceId });
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].estimateId, estimateId);
  assert.equal(paymentSummary.receivedCents, 80000);
  assert.equal(paymentSummary.balanceCents, 0);
  assert.equal(final.refundDueCents, 2000);
  assert.equal(final.creditedCents, 30000);
  assert.equal(final.refundedCents, 8000);
  assert.equal((await db.collection('payments').get()).size, 1);
  assert.equal((await db.collection('commercialWorkspaces/DEMAC/adjustments').get()).size, 2);
  for (const event of final.adjustments)
    assert.deepEqual((await db.doc('commercialWorkspaces/DEMAC/adjustments/' + event.id).get()).data(), event);
  for (const [from, to, cash, accrued, outstanding] of [
    [first, first, 80000, 100000, 20000], [second, second, 0, -30000, 0],
    [third, third, -8000, 0, 0], [first, third, 72000, 70000, 0],
  ]) {
    const report = await run('get_cash_distribution', { from, to });
    assert.equal(report.rows.length, 1);
    const row = report.rows[0];
    assert.equal(row.cashInPeriodCents, cash, 'Cash ' + from);
    assert.equal(row.accrualInPeriodCents, accrued, 'Accrual ' + from);
    assert.equal(row.outstandingCents, outstanding, 'Receivable ' + from);
    const accounting = [];
    let cursor = null;
    do {
      const page = await run('get_report', { from, to, cursor, limit: 1 });
      accounting.push(...page.rows);
      cursor = page.nextCursor;
    } while (cursor);
    const sum = kinds => accounting.filter(item => kinds.includes(item.kind)).reduce((n, item) => n + item.amountCents, 0);
    assert.equal(sum(['credit_note', 'invoice']), accrued, 'Accounting sales ' + from);
    assert.equal(sum(['refund', 'receipt']), cash, 'Accounting collections ' + from);
    assert.ok(accounting.filter(item => item.kind === 'credit_note').every(item =>
      item.accountId === 'residential-split' && item.invoiceId === invoiceId && item.date === second));
  }
});
