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
  assert.equal(result.document.id, 'INV-2027');
});

test('parallel issues and replays serialize independently for Estimates and Invoices', async () => {
  const { db, call, sale } = fixture();
  const data = await sale();
  for (const [action, prefix, first] of [['create_invoice', 'INV', 2027], ['create_estimate', 'EST', 485446]]) {
    const requestId = randomUUID();
    const [a, replay, b] = await Promise.all([call(action, data, requestId), call(action, data, requestId), call(action, data)]);
    assert.deepEqual(a, replay);
    assert.deepEqual([a.document.number, b.document.number].sort(),
      [prefix + '-' + first, prefix + '-' + (first + 1)]);
    const current = db.read(root + 'counters/' + prefix);
    const annual = db.read(root + 'counters/' + prefix + '-2026');
    assert.equal(current.last, Number(starts[prefix]) + 1);
    assert.equal(annual.last, current.last);
    assert.equal(current.shortLast, first + 1);
    assert.equal(annual.shortLast, current.shortLast);
    assert.equal(current.shortYear, '2026');
    assert.equal(current.year, undefined, 'older writers require year and must fail closed after this cutover');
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
  assert.equal((await call('create_appointment_invoice', visit)).document.id, 'INV-2027');
  await assert.rejects(call('create_appointment_invoice', visit), { code: 'appointment_already_invoiced' });
  const { document: estimate } = await call('create_estimate', await sale(date));
  const estimateId = estimate.id;
  assert.equal(estimateId, 'EST-485446');
  await call('approve_estimate', { estimateId, expectedVersion: 1, approvalReference: 'Signed test approval' });
  setTime('2027-01-01T04:00:00Z');
  const january = '2027-01-01';
  const conversion = { estimateId, expectedVersion: 2, date: january };
  const id = randomUUID();
  const converted = await call('convert_estimate', conversion, id);
  assert.equal(converted.document.id, 'INV-2028');
  assert.deepEqual(await call('convert_estimate', conversion, id), converted);
  assert.equal((await call('create_estimate', await sale(january))).document.id, 'EST-485447');
  assert.equal((await call('create_invoice', await sale(date))).document.id, 'INV-2029');
  assert.equal((await call('create_invoice', await sale(january))).document.id, 'INV-2030');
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
  assert.equal((await call('create_invoice', input)).document.id, 'INV-2027');
  const protectedPath = root + 'documents/INV-2028';
  db.write(protectedPath, { type: 'invoice' });
  await assert.rejects(call('create_invoice', input), { code: 'number_conflict' });
  assert.deepEqual(db.read(protectedPath), { type: 'invoice' });
  assert.equal(db.read(root + 'counters/INV').last, 21);
  assert.equal(db.read(root + 'counters/INV-2026').last, 21);
});

test('legacy documents keep their full identity on replay and edit after the short series starts', async () => {
  for (const [type, prefix, first] of [['invoice', 'INV', 2027], ['estimate', 'EST', 485446]]) {
    const { db, call, config, sale } = fixture();
    const input = await sale();
    const action = 'create_' + type;
    const key = randomUUID();
    config.documentStarts = undefined;
    const original = await call(action, input, key);
    const oldId = 'DEMAC-' + prefix + '-2026-000001';
    assert.equal(original.document.number, oldId);
    config.documentStarts = starts;
    const issued = await call(action, input);
    assert.equal(issued.document.id, prefix + '-' + first);
    assert.deepEqual(await call(action, input, key), original);
    assert.deepEqual(db.read(root + 'documents/' + oldId), original.document);
    for (const id of [oldId, issued.document.id]) {
      const { document } = await call('update_' + type, { ...input, [type + 'Id']: id, expectedVersion: 1 });
      assert.equal(document.id, id);
      assert.equal(document.number, id);
      assert.equal(document.version, 2);
    }
    assert.equal((await call(action, input)).document.number, prefix + '-' + (first + 1));
  }
});

test('transition checks the active long series before switching, including across years', async () => {
  const { db, call, sale, setTime } = fixture();
  setTime('2027-01-01T04:00:00Z');
  const input = await sale('2027-01-01');
  for (const [action, prefix, first] of [['create_invoice', 'INV', 2027], ['create_estimate', 'EST', 485448]]) {
    const head = root + 'counters/' + prefix;
    const start = Number(starts[prefix]), last = start + 1;
    db.write(head, { start, startDate, year: '2026', last });
    db.write(head + '-2026', { last: last - 1, continuous: true });
    const before = db.revision;
    await assert.rejects(call(action, input), { code: 'invalid_counter' });
    assert.equal(db.revision, before);
    db.write(head + '-2026', { last, continuous: true });
    const path = root + 'documents/' + prefix + '-' + first;
    db.write(path, { id: 'already occupied' });
    const occupied = db.revision;
    await assert.rejects(call(action, input), { code: 'number_conflict' });
    assert.equal(db.revision, occupied);
    db.store.delete(path);
    assert.equal((await call(action, input)).document.id, prefix + '-' + first);
    assert.deepEqual(db.read(head + '-2026'), { last, continuous: true });
    assert.deepEqual(db.read(head + '-2027'), { last: last + 1, continuous: true, shortLast: first });
  }
});

test('missing, mixed or mismatched short positions block writes but allow replay', async () => {
  const { db, call, sale } = fixture();
  const head = root + 'counters/INV', annual = head + '-2026';
  const input = await sale(), key = randomUUID();
  const issued = await call('create_invoice', input, key);
  const original = db.read(head), mirror = db.read(annual);
  for (const [change, annualChange] of [
    [{ shortLast: undefined }], [{ shortLast: '2027' }], [{ shortYear: undefined }], [{ year: '2026' }],
    [{ shortLast: 2026 }], [{ shortLast: 999999 }], [{}, { shortLast: undefined }], [{}, { shortLast: 2028 }],
    [{ shortLast: 2028 }, { shortLast: 2028 }], // both ahead of the last issued document
  ]) {
    db.write(head, { ...original, ...change });
    db.write(annual, { ...mirror, ...annualChange });
    const before = db.revision;
    await assert.rejects(call('create_invoice', input), { code: 'invalid_counter' });
    assert.deepEqual(await call('create_invoice', input, key), issued);
    assert.equal(db.revision, before);
  }
});

test('a full guard or visible sequence cannot roll over, even at New Year', async () => {
  const { db, call, sale, setTime } = fixture();
  for (const [action, prefix, final] of [['create_invoice', 'INV', 'INV-2027'], ['create_estimate', 'EST', 'EST-999999']]) {
    const head = root + 'counters/' + prefix;
    db.write(head, { start: Number(starts[prefix]), startDate, year: '2026', last: 999998 });
    db.write(head + '-2026', { last: 999998, continuous: true });
    assert.equal((await call(action, await sale())).document.id, final);
    const before = db.revision;
    setTime('2027-01-01T04:00:00Z');
    await assert.rejects(call(action, await sale('2027-01-01')), { code: 'invalid_counter' });
    assert.equal(db.revision, before);
  }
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

test('an unrelated annual balance cannot reseed a lost short estimate sequence', async () => {
  const { db, call, sale } = fixture();
  const head = root + 'counters/EST';
  db.write(head + '-2025', { last: 3 });
  db.write(head, { start: 485446, startDate, year: '2026', last: 485447 });
  db.write(head + '-2026', { last: 485447, continuous: true });
  const input = await sale();
  assert.equal((await call('create_estimate', input)).document.id, 'EST-485448');
  db.store.delete(head);
  db.store.delete(head + '-2026');
  const before = db.revision;
  await assert.rejects(call('create_estimate', input), { code: 'invalid_counter' });
  assert.equal(db.revision, before);
  assert.equal(db.read(root + 'documents/EST-485446'), undefined);
});
