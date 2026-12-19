'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { PracticeStore } = require('./commercialPracticeStore');
const { createCommercialWorkspace } = require('./commercialWorkspace');

const day = '2026-12-19', root = 'commercialWorkspaces/DEMAC/';
async function fixture(count = 2) {
  const db = new PracticeStore({
    'clients/a': { name: 'Customer A' }, 'clients/b': { name: 'Customer B' },
    'users/office': { role: 'office', active: true }, 'users/finance': { role: 'finance', active: true },
    'users/field': { role: 'technician', active: true }, 'users/auditor': { role: 'auditor', active: true },
    'services/s': { name: 'Maintenance', itemType: 'Servicio', basePrice: 125 },
    [root + 'itemAccounts/s']: { catalogItemId: 's', accountId: 'labor-split', version: 1 },
  });
  const config = { enabled: true, startDate: day };
  const api = createCommercialWorkspace({ db, clock: () => new Date(day + 'T18:00:00Z'), getConfig: () => config });
  const run = (action, data, uid = 'office', requestId = randomUUID()) => api.execute(uid, { action, data, requestId });
  const issue = async (customerId, action = 'create_invoice') => {
    const input = { customerId, date: day, lines: [{ catalogItemId: 's', quantity: 1 }] };
    const { quote } = await run('quote_document', input);
    return (await run(action, { ...input, quoteToken: quote.quoteToken })).document.id;
  };
  const ids = [];
  for (let i = 0; i < count; i++) ids.push(await issue('a'));
  const data = { customerId: 'a', amount: '150.01', receivedDate: day, method: 'transfer', reference: 'Bank-100',
    allocations: ids.slice(0, 2).map((invoiceId, i) => ({ invoiceId, expectedVersion: 1, amount: i ? '25.01' : '125' })) };
  const post = (patch = {}, requestId, uid) => run('record_customer_payment', { ...data, ...patch }, uid, requestId);
  const list = (patch = {}) => run('list_open_invoices', { customerId: 'a', ...patch });
  async function pages(action, key) {
    let cursor; const results = [];
    do {
      const page = await run(action, { from: day, to: day, limit: 1, cursor }, 'finance');
      results.push(...page[key]);
      cursor = page.nextCursor;
    } while (cursor);
    return results;
  }
  return { db, config, ids, run, issue, data, post, list, pages };
}

test('one linked payment updates every balance atomically, preserves PAY claims and reconciles across report pages', async () => {
  const { db, ids, run, issue, post, list, pages } = await fixture();
  await issue('b');
  await issue('a', 'create_estimate');
  assert.deepEqual((await list()).invoices.map(row => row.invoiceId), ids);
  const key = randomUUID();
  const [a, retry] = await Promise.all([post({}, key), post({}, key)]);
  assert.deepEqual(a, retry);
  const group = a.paymentGroup;
  assert.equal(group.amountCents, 15001);
  assert.deepEqual(group.allocations.map(r => r.balanceCents), [0, 9999]);
  assert.equal(db.read(root + 'counters/PAY-2026').last, 2);
  assert.equal([...db.store.keys()].filter(k => k.startsWith('payments/')).length, 2);
  for (const [i, part] of group.allocations.entries()) {
    assert.equal(part.number, 'DEMAC-PAY-2026-00000' + (i + 1));
    assert.equal(db.read(root + 'paymentNumbers/' + part.number).receiptId, part.receiptId);
    const { receipts } = await run('get_document', { id: part.invoiceId });
    assert.equal(receipts[0].paymentGroupId, group.id);
    assert.equal(receipts[0].groupTotalCents, 15001);
    assert.equal(receipts[0].groupSize, 2);
  }
  assert.deepEqual((await list()).invoices.map(row => [row.invoiceId, row.balanceCents]), [[ids[1], 9999]]);
  assert.equal((await run('get_customer_balance', { customerId: 'a' })).amountDueCents, 9999);
  const bank = await pages('get_bank_reconciliation', 'entries');
  assert.deepEqual(bank.map(r => r.group.index).sort(), [0, 1]);
  assert.ok(bank.every(r => r.group.id === group.id && r.group.totalCents === 15001));
  const payments = (await pages('get_report', 'rows')).filter(row => row.kind === 'receipt');
  assert.equal(payments.length, 2);
  assert.equal(payments.reduce((sum, r) => sum + r.amountCents, 0), 15001);
  await assert.rejects(post({ amount: '151' }, key), { code: 'already-exists' });
  db.write('users/office', { active: false, role: 'office' });
  await assert.rejects(post({}, key), { code: 'permission-denied' });
});

test('payment must match active customer, date, native invoices, permissions, current versions and exact cents', async () => {
  const { db, config, ids, run, issue, data, post, list } = await fixture();
  const foreign = await issue('b');
  const estimate = await issue('a', 'create_estimate');
  const [first, last] = data.allocations;
  const wrong = (changes, extra = {}) => post({ allocations: [first, { ...last, ...changes }], ...extra });
  for (const uid of ['field', 'auditor']) {
    await assert.rejects(post({}, undefined, uid), { code: 'permission-denied' });
    await assert.rejects(run('list_open_invoices', { customerId: 'a' }, uid), { code: 'permission-denied' });
  }
  for (const patch of [{ amount: '150.02' }, { method: 'x' }, { reference: '' }, { receivedDate: '2026-12-20' },
    { receivedDate: '2026-12-18' }, { allocations: [first] }, { customerId: 'b' }, { customerId: 'a/b' }])
    await assert.rejects(post(patch));
  config.startDate = '2026-12-01';
  await assert.rejects(post({ receivedDate: '2026-12-18' }), { code: 'payment_invoice' });
  await assert.rejects(wrong({ invoiceId: foreign }), { code: 'payment_customer' });
  await assert.rejects(wrong({ invoiceId: estimate }), { code: 'payment_invoice' });
  await assert.rejects(wrong({ invoiceId: first.invoiceId }), { code: 'invalid-argument' });
  await assert.rejects(wrong({ expectedVersion: 9 }), { code: 'version_conflict' });
  await assert.rejects(wrong({ amount: '125.01' }, { amount: '250.01' }), { code: 'payment_balance' });
  const path = root + 'documents/' + last.invoiceId;
  db.write(path, { ...db.read(path), sourceAppointmentId: 'demo' });
  await assert.rejects(post(), { code: 'use_appointment_receipts' });
  await assert.rejects(list(), { code: 'report_reconciliation' });
  db.write('clients/a', { active: false });
  await assert.rejects(post(), { code: 'payment_customer' });
  assert.equal(db.read(root + 'counters/PAY-2026'), undefined);
  assert.equal(db.read(root + 'documents/' + ids[0]).receivedCents, 0);
  assert.equal([...db.store.keys()].filter(k => k.startsWith('payments/')).length, 0);
});

test('two concurrent submissions and reuse of the same reference on other invoices cannot charge twice', async () => {
  const { data, ids, post, db } = await fixture(4);
  const second = { reference: '  bank-100  ', allocations: data.allocations.map((r,i) => ({ ...r, invoiceId: ids[i + 2] })) };
  const attempts = await Promise.allSettled([post(), post(second)]);
  assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(r => r.status === 'rejected').reason.code, 'payment_duplicate');
  assert.equal(db.read(root + 'counters/PAY-2026').last, 2);
  assert.equal(ids.reduce((s,id) => s + db.read(root + 'documents/' + id).receivedCents, 0), 15001);
});

test('lost sequence claims and inconsistent earlier receipts leave the entire payment unapplied', async () => {
  const { db, data, post, run } = await fixture();
  const [a, b] = data.allocations;
  const paid = await run('record_invoice_payment', { ...b, amount: '5', method: 'cash', receivedDate: day });
  const path = 'payments/' + paid.receipt.id;
  db.write(path, { ...db.read(path), customerId: 'b' });
  const next = { allocations: [a, { ...b, expectedVersion: 2 }] };
  await assert.rejects(post(next), { code: 'failed-precondition' });
  db.write(path, paid.receipt);
  db.write(root + 'paymentNumbers/DEMAC-PAY-2026-000003', { receiptId: 'previous' });
  await assert.rejects(post(next), { code: 'number_conflict' });
  assert.equal(db.read(root + 'counters/PAY-2026').last, 1);
  assert.equal(db.read(root + 'documents/' + a.invoiceId).receivedCents, 0);
});

test('open invoice pages omit settled items without losing later invoices', async () => {
  const { post, list, ids } = await fixture(26);
  await post();
  const page = await list();
  assert.equal(page.invoices.length, 24);
  assert.equal(page.nextCursor, ids[24]);
  const last = await list({ cursor: page.nextCursor });
  assert.deepEqual(last.invoices.map(r => r.invoiceId), ids.slice(25));
  assert.equal(last.nextCursor, null);
});

test('only Finance can void a complete allocation, with version checks and a reason retained on every leg', async () => {
  const { db, ids, post, run, pages } = await fixture();
  const { paymentGroup: group } = await post();
  const query = { groupId: group.id };
  const read = () => run('get_customer_payment', query, 'finance');
  await assert.rejects(run('get_customer_payment', query), { code: 'permission-denied' });
  assert.deepEqual((await read()).paymentGroup, group);
  const input = { ...query, versions: [2, 2], reason: 'Duplicate bank registration' };
  const cancel = key => run('void_customer_payment', input, 'finance', key);
  await assert.rejects(run('void_customer_payment', input), { code: 'permission-denied' });
  await assert.rejects(run('void_customer_payment', { ...input, reason: '' }, 'finance'), { code: 'invalid-argument' });
  await assert.rejects(run('void_customer_payment', { ...input, versions: [2, 3] }, 'finance'), { code: 'version_conflict' });
  const key = randomUUID();
  const result = await cancel(key);
  assert.deepEqual(result, await cancel(key));
  assert.equal(result.paymentGroup.voided, true);
  for (const [i, item] of group.allocations.entries()) {
    assert.equal(db.read('payments/' + item.receiptId).status, 'voided');
    assert.equal(db.read(root + 'documents/' + ids[i]).balanceCents, 12500);
  }
  assert.equal(db.read(root + 'counters/PAY-2026').last, 2);
  assert.deepEqual(await pages('get_bank_reconciliation','entries'), []);
  await assert.rejects(cancel());
});

test('one reconciled receipt protects every allocation against a partial void and retry', async () => {
  const { db, post, run, pages } = await fixture();
  const { paymentGroup: group } = await post();
  const second = 'payments/' + group.allocations[1].receiptId;
  const receipt = db.read(second);
  db.write(second, { ...receipt, bankTransactionId: 'demo-bank-link' });
  const input = { groupId: group.id, versions: [2, 2], reason: 'Duplicate bank registration' };
  const cancel = key => run('void_customer_payment', input, 'finance', key);
  await assert.rejects(cancel(), { code: 'payment_reconciled' });
  for (const item of group.allocations) {
    assert.equal(db.read('payments/' + item.receiptId).status, 'recorded');
    assert.equal(db.read(root + 'documents/' + item.invoiceId).balanceCents, item.balanceCents);
    assert.equal(db.read(root + 'paymentReviews/' + item.receiptId + '/revisions/1'), undefined);
  }
  db.write(second, receipt);
  const key = randomUUID();
  const [first, retry] = await Promise.all([cancel(key), cancel(key)]);
  assert.deepEqual(first, retry);
  for (const item of group.allocations) {
    assert.equal(db.read('payments/' + item.receiptId).reviewCount, 1);
    assert.equal(db.read(root + 'paymentReviews/' + item.receiptId + '/revisions/1').operation, 'void');
  }
  assert.deepEqual(await pages('get_bank_reconciliation', 'entries'), []);
});

test('payment references cannot be reused between disjoint single and grouped payments or edits', async () => {
  for (const singleFirst of [true, false]) {
    const { post, run, ids } = await fixture(3);
    const single = reference => run('record_invoice_payment', { invoiceId:ids[2], expectedVersion:1,
      receivedDate:day, method:'transfer', reference, amount:'5' });
    if (singleFirst) {
      await single('  BANK-100 ');
      await assert.rejects(post(), { code: 'payment_duplicate' });
    } else {
      await post();
      await assert.rejects(single('BANK-100 '), { code: 'payment_duplicate' });
      const paid = await single('different');
      const edit = reference => run('review_payment',{documentId:ids[2],receiptId:paid.receipt.id,
        expectedVersion:2,operation:'edit',receivedDate:day,method:'transfer',reason:'Correct payment',
        reference,amount:'6'},'finance');
      await assert.rejects(edit('bank-100'),{code:'payment_duplicate'});
      assert.equal((await edit('different')).document.receivedCents,600);
    }
  }
});

test('legacy references in long histories are checked once per transaction across all allocations', async () => {
  const { db, post, list, run } = await fixture();
  for (let n=0; n<1201; n++) db.write('payments/older-' + String(n).padStart(4,'0'), {
    source:'demac-commercial', status:'recorded', customerId:'a', method:'transfer',
    reference: n===1200 ? '  ＢＡＮＫ-100  ' : 'old-'+n, invoiceId:'historic-'+n,
  });
  const original = db.runTransaction.bind(db);
  let pages = 0;
  db.runTransaction = (callback, options) => original(tx => callback({ ...tx, get: ref => {
    if (ref.path === 'payments' && ref.filters?.some(([field]) => field === 'method')) pages++;
    return tx.get(ref);
  }}), options);
  await assert.rejects(post(), {code:'payment_duplicate'});
  assert.equal(pages,5);
  pages = 0;
  await post({reference:'new-reference'});
  assert.equal(pages,5);
  pages = 0;
  const [remaining] = (await list()).invoices;
  await run('record_invoice_payment',{invoiceId:remaining.invoiceId, expectedVersion:remaining.version,
    method:'cash',amount:'5',receivedDate:day});
  assert.equal(pages,0);
});
