'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PracticeStore } = require('./commercialPracticeStore');
const { createCommercialWorkspace } = require('./commercialWorkspace');

const root = 'commercialWorkspaces/DEMAC/documents/';
const line = { quantity: 3, guided: { role: 'main', coating: 'accepted', upgrade: 'unwanted' } };
const doc = (number, patch = {}) => ({
  id: number, number, type: number.startsWith('INV-') ? 'invoice' : 'estimate',
  date: '2026-12-01', createdBy: 'former', lines: [line], ...patch,
});

function fixture(rows = []) {
  const db = new PracticeStore({
    'users/requester': { active: true, role: 'office' },
    'users/owner': { active: true, role: 'owner' },
    'users/finance': { active: true, role: 'finance' },
    'users/driver': { active: true, role: 'technician' },
    'users/auditor': { active: true, role: 'auditor' },
    'users/former': { active: false, role: 'office', name: ' Former  Operator ', email: 'former@example.invalid' },
    ...Object.fromEntries(rows.map(d => [root + d.id, d])),
  });
  const config = { enabled: true };
  const service = createCommercialWorkspace({ db, getConfig: () => config });
  const read = (data = {}, uid = 'requester') => service.execute(uid, { action: 'get_addon_history', data });
  return { db, read, config };
}

test('reports the original dated sale and direct invoice once, with no customer or payment data', async () => {
  const original = doc('EST-200', {
    status: 'converted', invoiceId: 'INV-300', updatedBy: 'owner', customerName: 'Private',
    lines: [
      { ...line, description: 'Private', totalCents: 100, guided: { ...line.guided, group: 'private', support: 'standard' } },
      { quantity: 3, guided: { role: 'coating' } }, { quantity: 1 },
    ],
  });
  const rows = [original, doc('INV-300', { sourceEstimateId: 'EST-200', createdBy: 'requester' }),
    doc('INV-301', { date: '2027-02-01', lines: [{ quantity: 1, guided: { role: 'main', upgrade: 'pending' } }] }),
    doc('INV-302', { lines: [{ quantity: 1, description: 'Bracket, no recorded decision' }] })];
  const { db, read } = fixture(rows);
  db.write(root + 'EST-200/revisions/1', doc('EST-200'));
  const before = structuredClone(db.store);
  const result = await read();
  assert.equal(result.scanned, 4);
  assert.equal(result.nextCursor, null);
  assert.deepEqual(result.documents, [
    { ...doc('EST-200'), operatorName: 'Former Operator' },
    { ...rows[2], operatorName: 'Former Operator' },
  ]);
  assert.deepEqual(db.store, before);
});

test('no historical cap or early stop on pages with no decisions, even across years', async () => {
  const rows = Array.from({ length: 121 }, (_, i) => doc('EST-' + (100 + i), {
    date: i < 90 ? '2020-01-01' : '2026-12-02', lines: i < 50 ? [] : [line],
  }));
  const { read } = fixture(rows);
  const first = await read();
  assert.equal(first.scanned, 50);
  assert.deepEqual(first.documents, []);
  assert.ok(first.nextCursor);
  const second = await read({ cursor: first.nextCursor });
  assert.deepEqual(await read({ cursor: first.nextCursor }), second);
  const last = await read({ cursor: second.nextCursor });
  assert.equal(last.nextCursor, null);
  assert.deepEqual([second.scanned, last.scanned], [50, 21]);
  assert.equal(second.asOf, first.asOf);
  assert.equal(last.asOf, first.asOf);
  assert.deepEqual([...second.documents, ...last.documents].map(d => d.id), rows.slice(50).map(r => r.id));
});

test('keeps unnamed groups and recorded answers without using emails or allowing a caller-selected profile', async () => {
  const { db, read } = fixture(['missing', 'old', 'new', '', '../other', 'mail@example.invalid'].map(
    (createdBy, i) => doc('EST-' + i, { createdBy })));
  db.write('users/old', { name: 'private@example.invalid', displayName: 'Operator One' });
  db.write('users/new', { name: 'new', displayName: 'private@example.invalid' });
  const { documents } = await read();
  assert.deepEqual(documents.map(d => [d.createdBy, d.operatorName]), [
    ['missing', null], ['old', 'Operator One'], ['new', null], [undefined, null], [undefined, null], [undefined, null],
  ]);
  assert.doesNotMatch(JSON.stringify(documents), /@|\.\.\//);
  await assert.rejects(read({ uid: 'owner' }), { code: 'invalid-argument' });
  await assert.rejects(read({ limit: 9999 }), { code: 'invalid-argument' });
});

test('requires current commercial sales access and enabled configuration on every page', async () => {
  const { read, db, config } = fixture(Array.from({ length: 51 }, (_, i) => doc('EST-' + (100 + i))));
  for (const uid of ['driver', 'auditor', 'former', 'absent']) {
    await assert.rejects(read({}, uid), { code: 'permission-denied' });
  }
  for (const uid of ['owner', 'finance']) assert.equal((await read({}, uid)).scanned, 50);
  const { nextCursor: cursor } = await read();
  config.enabled = false;
  await assert.rejects(read({ cursor }), { code: 'module-disabled' });
  config.enabled = true;
  db.write('users/requester', { role: 'office', active: false });
  await assert.rejects(read({ cursor }), { code: 'permission-denied' });
});

test('rejects invalid, cross-report and expired cursors and never starts a new cut on snapshot failure', async () => {
  const { db, read } = fixture(Array.from({ length: 51 }, (_, i) => doc('INV-' + (100 + i))));
  const { nextCursor: cursor } = await read();
  const payload = JSON.parse(Buffer.from(cursor, 'base64url'));
  const change = patch => Buffer.from(JSON.stringify({ ...payload, ...patch })).toString('base64url');
  for (const invalid of ['', 12, cursor + '%', change({ report: 'other' }), change({ after: 'x/y' }), change({ nanos: 1 })]) {
    await assert.rejects(read({ cursor: invalid }), { code: 'report_cursor' });
  }
  await assert.rejects(read({ cursor: change({ seconds: 0 }) }), { code: 'report_expired' });
  db.write(root + 'INV-151', doc('INV-151'));
  await assert.rejects(read({ cursor }), { code: 'report_expired' });
});

test('does not present partial or fabricated totals when a saved decision is invalid', async () => {
  for (const patch of [{ date: '2025-02-29' }, { lines: [{ ...line, quantity: 0 }] },
    { lines: [{ quantity: 2, guided: { role: 'main', coating: 'unknown' } }] }]) {
    const { read } = fixture([doc('EST-1'), doc('EST-2', patch)]);
    await assert.rejects(read(), { code: 'report_reconciliation' });
  }
});
