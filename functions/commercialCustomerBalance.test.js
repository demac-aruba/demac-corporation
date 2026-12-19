'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { TransactionalFirestore } = require('./test-support/transactionalFirestore');
const { createCommercialWorkspace } = require('./commercialWorkspace');
const { practiceSeed } = require('./commercialPracticeSeed');

const root = 'commercialWorkspaces/DEMAC/';
const date = '2026-12-18';
function fixture() {
  const db = new TransactionalFirestore({
    ...practiceSeed(date),
    'users/office': { role:'office', active:true },
    'users/finance': { role:'finance', active:true },
    'users/sales': { role:'sales', active:true },
    'clients/a': { name:'Example A', balance:0 },
    'clients/b': { name:'Example B', balance:400 },
    'services/unit': { itemType:'Servicio', name:'Split service', active:true, basePrice:125 },
    [root+'itemAccounts/unit']: { catalogItemId:'unit', accountId:'labor-split', version:1 },
  });
  const api = createCommercialWorkspace({ db, clock:() => new Date(date+'T18:00:00Z'),
    getConfig:() => ({ enabled:true, startDate:date }) });
  const call = (action, data) => api.execute('finance', { action, data, requestId:randomUUID() });
  const read = (customerId = 'a', uid = 'office') => api.execute(uid, { action:'get_customer_balance', data:{ customerId } });
  const issue = async (customerId = 'a', action = 'create_invoice') => {
    const input = { customerId, date, lines:[{ catalogItemId:'unit', quantity:1 }] };
    const { quote } = await call('quote_document', input);
    return (await call(action, { ...input, quoteToken:quote.quoteToken })).document.id;
  };
  const pay = (invoiceId, amount) => call('record_invoice_payment',
    { invoiceId, amount, expectedVersion:1, method:'cash', receivedDate:date });
  return { db, read, issue, pay, call };
}

test('CRM derives 125 less 25 from issued invoices only and leaves the stored balance unchanged', async () => {
  const { db, read, issue, pay } = fixture();
  assert.deepEqual(await read('b'), { customerId:'b', invoiceCount:0, amountDueCents:0, refundDueCents:0 });
  await issue('b');
  await issue('a', 'create_estimate');
  await pay(await issue(), '25');
  const revision = db.revision;
  assert.deepEqual(await read(), { customerId:'a', invoiceCount:1, amountDueCents:10000, refundDueCents:0 });
  assert.equal(db.revision, revision);
  assert.equal(db.read('clients/a').balance, 0);
});

test('a credit owed on one invoice never conceals a balance on another', async () => {
  const { read, issue, pay, call } = fixture();
  await issue();
  const invoiceId = await issue();
  await pay(invoiceId, '125');
  await call('issue_credit_note', { invoiceId, expectedVersion:2, amountCents:2500, reference:'CN-demo',
    reason:'Price adjustment', lines:[{ lineId:'line-1', amountCents:2500 }] });
  assert.deepEqual(await read(), { customerId:'a', invoiceCount:2, amountDueCents:12500, refundDueCents:2500 });
  await call('record_invoice_refund', { invoiceId, expectedVersion:3, amountCents:2500, reason:'Settlement',
    reference:'REF-demo', method:'transfer', executed:true });
  assert.equal((await read()).refundDueCents, 0);
});

test('denies unauthorized, unknown or mismatched customers and inconsistent payments without returning partials', async () => {
  const { db, read, issue, pay } = fixture();
  await assert.rejects(read('a', 'sales'), { code:'permission-denied' });
  await assert.rejects(read('unknown'), { code:'not-found' });
  db.write('clients/b', { id:'a' });
  await assert.rejects(read('b'), { code:'report_reconciliation' });
  await issue();
  const { receipt } = await pay(await issue(), '25');
  db.write('payments/'+receipt.id, { ...receipt, customerId:'b' });
  await assert.rejects(read(), { code:'failed-precondition' });
});

test('full pages and long histories are exact up to the safety budget, never silently truncated', async () => {
  const { db, read, issue } = fixture();
  const source = db.read(root + 'documents/' + await issue());
  for (let i = 1; i <= 250; i++) {
    const id = 'DEMAC-INV-2026-' + (500000 + i);
    db.write(root+'documents/'+id, { ...source, id, number:id });
    if ([19, 50, 249].includes(i)) assert.deepEqual(await read(), {
      customerId:'a', invoiceCount:i+1, amountDueCents:(i+1)*12500, refundDueCents:0,
    });
  }
  await assert.rejects(read(), { code:'resource-exhausted' });
});

test('an appointment invoice consults later canonical receipts and rejects an incorrect appointment link', async () => {
  const { db, call, read } = fixture();
  const customerId = 'demo-client';
  const { document } = await call('create_appointment_invoice', { appointmentId:'visit', date, expectedChargeVersion:3 });
  assert.equal((await read(customerId)).amountDueCents, 20000);
  const visit = db.read('appointments/visit');
  db.write('payments/final', { ...db.read('payments/deposit'), amountCents:20000, amount:{ currency:'AWG', amount:200 } });
  db.write('appointments/visit', { ...visit, jobCharges:{ ...visit.jobCharges, version:4, paymentCount:2, receivedCents:25000 } });
  assert.equal((await read(customerId)).amountDueCents, 0);
  db.write(root+'appointmentInvoices/visit', { invoiceId:document.id + '-changed' });
  await assert.rejects(read(customerId), { code:'report_reconciliation' });
});

test('estimates become receivable exactly once after conversion, net of the advance', async () => {
  const { call, read, issue } = fixture();
  const estimateId = await issue('a', 'create_estimate');
  await call('approve_estimate', { estimateId, expectedVersion:1, approvalReference:'Approved' });
  await call('record_estimate_payment', { estimateId, expectedVersion:2, method:'cash', amount:'50', receivedDate:date });
  assert.equal((await read()).invoiceCount, 0);
  await call('convert_estimate', { estimateId, expectedVersion:3, date });
  assert.deepEqual(await read(), { customerId:'a', invoiceCount:1, amountDueCents:7500, refundDueCents:0 });
});

test('invoice balances follow an audited payment edit and void, never adding a second payment', async () => {
  const { call, issue, pay, read } = fixture();
  const documentId = await issue();
  const { receipt } = await pay(documentId, '25');
  const details = { documentId, receiptId:receipt.id, reason:'Entered against wrong receipt' };
  await call('review_payment', { ...details, operation:'edit', expectedVersion:2, amount:'30', method:'cash', receivedDate:date });
  assert.equal((await read()).amountDueCents, 9500);
  await call('review_payment', { ...details, operation:'void', expectedVersion:3, confirmed:true });
  assert.equal((await read()).amountDueCents, 12500);
});

test('a partial deposit refund remains a signed outflow after conversion', async () => {
  const { call, read, issue } = fixture();
  const estimateId = await issue('a', 'create_estimate');
  await call('approve_estimate', { estimateId, expectedVersion:1, approvalReference:'Approved' });
  const { receipt } = await call('record_estimate_payment', { estimateId, expectedVersion:2, method:'cash', amount:'50', receivedDate:date });
  await call('review_payment', { operation:'refund', expectedVersion:3, receiptId:receipt.id, documentId:estimateId,
    amount:'10', method:'cash', reference:'REF-01', executed:true, reason:'Customer changed scope' });
  assert.equal((await read()).invoiceCount, 0);
  await call('convert_estimate', { estimateId, expectedVersion:4, date });
  assert.deepEqual(await read(), { customerId:'a', invoiceCount:1, amountDueCents:8500, refundDueCents:0 });
});

test('one customer payment applied to several invoices counts once and its grouped void restores the full amount', async () => {
  const { call, read, issue } = fixture();
  const allocations = [
    { invoiceId:await issue(), amount:'125', expectedVersion:1 },
    { invoiceId:await issue(), amount:'50', expectedVersion:1 },
  ];
  const { paymentGroup } = await call('record_customer_payment', { customerId:'a', amount:'175', method:'transfer',
    reference:'BANK-01', receivedDate:date, allocations });
  assert.deepEqual(await read(), { customerId:'a', invoiceCount:2, amountDueCents:7500, refundDueCents:0 });
  await call('void_customer_payment', { groupId:paymentGroup.id, versions:[2,2], reason:'Incorrect reference' });
  assert.deepEqual(await read(), { customerId:'a', invoiceCount:2, amountDueCents:25000, refundDueCents:0 });
});
