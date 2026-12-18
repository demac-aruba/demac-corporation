'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { TransactionalFirestore } = require('./test-support/transactionalFirestore');
const { createCommercialWorkspace } = require('./commercialWorkspace');
const { practiceSeed } = require('./commercialPracticeSeed');

const root = 'commercialWorkspaces/DEMAC/';
const startDate = '2026-12-18';
const starts = { INV: '693594', EST: '485446' };
function fixture() {
  const db = new TransactionalFirestore(practiceSeed(startDate));
  const config = { enabled: true, startDate, documentStarts: { ...starts } };
  let now = '2026-12-18T04:00:00Z';
  const workspace = createCommercialWorkspace({ db, getConfig: () => config, clock: () => new Date(now) });
  const call = (action, data, requestId = randomUUID()) =>
    workspace.execute('demo-office', { action, data, requestId });
  async function sale(date = startDate) {
    const data = { customerId: 'demo-client', propertyId: 'site', date,
      lines: [{ catalogItemId: 'service', quantity: 1, accountId: 'labor-installation' }] };
    const { quote } = await call('quote_document', data);
    return { ...data, quoteToken: quote.quoteToken };
  }
  return { db, call, config, sale, setTime: value => { now = value; } };
}

test('the cutover date is inclusive in Aruba and only successful issues consume numbers', async () => {
  const { db, call, config, sale, setTime } = fixture();
  const before = await sale('2026-12-17');
  const first = await sale();
  for (const action of ['create_invoice', 'create_estimate']) {
    await assert.rejects(call(action, before), { code: 'failed-precondition' });
    await assert.rejects(call(action, { ...first, quoteToken: 'stale' }), { code: 'quote_changed' });
  }
  setTime('2026-12-18T03:59:59Z');
  await assert.rejects(call('create_invoice', first), { code: 'invalid_date' });
  setTime('2026-12-18T04:00:00Z');
  config.startDate = '2026-11-31';
  await assert.rejects(call('create_invoice', first), { code: 'failed-precondition' });
  assert.equal(db.revision, 0);
  config.startDate = startDate;
  const result = await call('create_invoice', { ...first, number: '1', documentStarts: { INV: '100000' } });
  assert.equal(result.document.id, 'DEMAC-INV-2026-693594');
});

test('parallel issues and replays serialize independently for Estimates and Invoices', async () => {
  const { db, call, sale } = fixture();
  const data = await sale();
  for (const [action, prefix, first] of [['create_invoice', 'INV', 693594], ['create_estimate', 'EST', 485446]]) {
    const requestId = randomUUID();
    const [a, replay, b] = await Promise.all([call(action, data, requestId), call(action, data, requestId), call(action, data)]);
    assert.deepEqual(a, replay);
    assert.deepEqual([a.document.number, b.document.number].sort(),
      ['DEMAC-' + prefix + '-2026-' + first, 'DEMAC-' + prefix + '-2026-' + (first + 1)]);
    assert.equal(db.read(root + 'counters/' + prefix).last, first + 1);
    assert.equal(db.read(root + 'counters/' + prefix + '-2026').last, first + 1);
    await assert.rejects(call(action, { ...data, terms: 'changed' }, requestId), { code: 'already-exists' });
  }
  assert.ok(db.retries > 0);
  assert.equal([...db.store.keys()].filter(path => path.startsWith(root + 'documents/')).length, 4);
});

test('appointment and converted invoices share the sequence through New Year and backdated issues', async () => {
  const { call, sale, setTime } = fixture();
  setTime('2027-01-01T03:59:59Z');
  const date = '2026-12-31';
  const { source } = await call('get_appointment_source', { appointmentId: 'visit' });
  const visit = { appointmentId: 'visit', date, expectedChargeVersion: source.chargeVersion,
    lineAccounts: [{ lineId: source.lines[0].id, accountId: 'labor-installation' }] };
  assert.equal((await call('create_appointment_invoice', visit)).document.id, 'DEMAC-INV-2026-693594');
  await assert.rejects(call('create_appointment_invoice', visit), { code: 'appointment_already_invoiced' });
  const { document: estimate } = await call('create_estimate', await sale(date));
  const estimateId = estimate.id;
  assert.equal(estimateId, 'DEMAC-EST-2026-485446');
  await call('approve_estimate', { estimateId, expectedVersion: 1, approvalReference: 'Signed test approval' });
  setTime('2027-01-01T04:00:00Z');
  const january = '2027-01-01';
  const conversion = { estimateId, expectedVersion: 2, date: january };
  const id = randomUUID();
  const converted = await call('convert_estimate', conversion, id);
  assert.equal(converted.document.id, 'DEMAC-INV-2027-693595');
  assert.deepEqual(await call('convert_estimate', conversion, id), converted);
  assert.equal((await call('create_estimate', await sale(january))).document.id, 'DEMAC-EST-2027-485447');
  assert.equal((await call('create_invoice', await sale(date))).document.id, 'DEMAC-INV-2026-693596');
  assert.equal((await call('create_invoice', await sale(january))).document.id, 'DEMAC-INV-2027-693597');
});

test('payments, credits and refunds retain their own annual numbering', async () => {
  const { call, sale, setTime } = fixture();
  for (const year of ['2026', '2027']) {
    const date = year === '2026' ? startDate : '2027-01-01';
    setTime(date + 'T12:00:00Z');
    const { document } = await call('create_invoice', await sale(date));
    const invoiceId = document.id;
    const payment = await call('record_invoice_payment', {
      invoiceId, expectedVersion: 1, amount: '250', method: 'cash', receivedDate: date });
    const adjustment = { invoiceId, amountCents: 2500, reason: 'Test only', reference: year };
    const credit = await call('issue_credit_note', {
      ...adjustment, expectedVersion: 2, lines: [{ lineId: document.lines[0].id, amountCents: 2500 }] });
    const refund = await call('record_invoice_refund', {
      ...adjustment, expectedVersion: 3, method: 'cash', executed: true });
    assert.equal(payment.receipt.number, 'DEMAC-PAY-' + year + '-000001');
    assert.equal(credit.adjustment.number, 'DEMAC-CN-' + year + '-000001');
    assert.equal(refund.adjustment.number, 'DEMAC-REF-' + year + '-000001');
  }
});

test('live configuration must be complete and stable, including on a later deployment', async () => {
  const { call, sale, config, db } = fixture();
  const input = await sale();
  for (const bad of [{}, { INV: '100000' }, { ...starts, EST: '000000' }, { ...starts, INV: '100000x' },
    { ...starts, EST: starts.INV }, { ...starts, EST: 485446 }]) {
    config.documentStarts = bad;
    await assert.rejects(call('create_invoice', input), { code: 'failed-precondition' });
  }
  assert.equal(db.revision, 0);
  config.documentStarts = starts;
  const id = randomUUID();
  const issued = await call('create_invoice', input, id);
  for (const invalid of [undefined, {}, { ...starts, INV: '100000' }]) {
    config.documentStarts = invalid;
    await assert.rejects(call('create_invoice', input), { code: 'failed-precondition' });
    assert.deepEqual(await call('create_invoice', input, id), issued);
  }
  config.documentStarts = starts;
  config.startDate = '2026-12-17';
  await assert.rejects(call('create_invoice', input), { code: 'failed-precondition' });
  assert.equal(db.revision, 1);
});

test('existing annual counters take precedence and collisions cannot advance either cursor', async () => {
  const { db, call, sale } = fixture();
  db.write(root + 'counters/INV-2025', { last: 20 });
  db.write(root + 'counters/INV-2026', { last: 7 });
  const input = await sale();
  assert.equal((await call('create_invoice', input)).document.id, 'DEMAC-INV-2026-000021');
  const protectedPath = root + 'documents/DEMAC-INV-2026-000022';
  db.write(protectedPath, { type: 'invoice' });
  await assert.rejects(call('create_invoice', input), { code: 'number_conflict' });
  assert.deepEqual(db.read(protectedPath), { type: 'invoice' });
  assert.equal(db.read(root + 'counters/INV').last, 21);
  assert.equal(db.read(root + 'counters/INV-2026').last, 21);
});

test('lost or corrupt counters never trigger reseeding, even after rollover', async () => {
  for (const path of ['INV', 'INV-2026', 'both']) {
    const { db, call, sale, setTime } = fixture();
    await call('create_invoice', await sale());
    for (const key of (path === 'both' ? ['INV', 'INV-2026'] : [path])) db.store.delete(root + 'counters/' + key);
    setTime('2027-01-01T04:00:00Z');
    await assert.rejects(call('create_invoice', await sale('2027-01-01')), { code: 'invalid_counter' });
    assert.equal(db.revision, 1);
  }
  for (const last of [0, '1', 999999, 1.5]) {
    const { db, call, sale } = fixture();
    db.write(root + 'counters/EST-2026', { last });
    await assert.rejects(call('create_estimate', await sale()), { code: 'invalid_counter' });
    assert.equal(db.revision, 1);
  }
});
