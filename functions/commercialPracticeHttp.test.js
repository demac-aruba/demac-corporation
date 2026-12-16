'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { gunzipSync, gzipSync } = require('node:zlib');
const { TransactionalFirestore } = require('./test-support/transactionalFirestore');
const { arubaDate } = require('./commercialSalesTax');
const { createPracticeHandler } = require('./commercialPracticeHttp');

const origin = 'https://demac-aruba.com';
const open = { channel: 'open' };
const reset = generation => ({ channel: 'reset', generation, payload: { confirm: 'REINICIAR' } });
const expense = generation => ({ channel: 'commercial', generation, payload: {
  action: 'save_expense', requestId: 'practice-expense-001', data: {
    date: arubaDate(), supplier: 'PRUEBA', currency: 'AWG', reference: 'PRUEBA-445', expectedVersion: 0,
    lines: [{ accountId: 'fuel', description: 'PRUEBA', amountCents: 5550 }],
  },
} });
const digest = text => createHash('sha256').update(text).digest('hex');
const session = uid => 'commercialPracticeSessionsV1/' + digest(uid);
const unpack = snapshot => JSON.parse(gunzipSync(Buffer.from(snapshot.content, 'base64')));

function fixture() {
  const db = new TransactionalFirestore({
    'users/a': { active: true, role: 'Owner' }, 'users/b': { active: true, role: ' Super-Admin ' },
    'users/office': { active: true, role: 'office' }, 'users/disabled': { active: false, role: 'admin' },
    'clients/sentinel': { name: 'Never in practice' },
  });
  const verified = [];
  // Expose only the two primitives needed by the gateway. Record all actual reads and writes.
  const reads = new Set(), writes = new Set();
  const dependencies = {
    db: {
      collection: name => db.collection(name),
      runTransaction: fn => db.runTransaction(tx => fn({
        get: ref => { reads.add(ref.path); return tx.get(ref); },
        set: (ref, value) => { writes.add(ref.path); tx.set(ref, value); },
      })),
    },
    verifyIdToken: async (id, revoked) => {
      verified.push({ id, revoked });
      if (id === 'revoked') throw new Error('never disclose');
      return { uid: id, role: 'owner' }; // Ignore all incoming role claims.
    },
  };
  async function request(body, expected = 200, uid = 'a', headers = {}, method = 'POST') {
    const input = { 'content-type': 'application/json', origin, authorization: uid ? 'Bearer ' + uid : '', ...headers };
    const response = {
      http: 200, headers: {},
      set(name, value) { this.headers[name] = value; },
      status(status) { this.http = status; return this; },
      json(body) { this.body = JSON.parse(JSON.stringify(body)); },
      send(body) { this.body = body; },
    };
    await createPracticeHandler(dependencies)({ body, method, get: key => input[key] }, response);
    assert.equal(response.http, expected, JSON.stringify(response.body)?.slice(0, 200));
    assert.equal(response.headers['Cache-Control'], 'private, no-store');
    if (expected >= 400) {
      assert.equal(response.body.ok, false);
      assert.deepEqual(Object.keys(response.body), ['ok', 'error']);
      assert.doesNotMatch(JSON.stringify(response.body), /never disclose/);
    }
    if (expected === 204) assert.equal(response.headers['Access-Control-Allow-Origin'], input.origin);
    return response.body;
  }
  return { db, dependencies, reads, writes, request, verified };
}

test('trusted preflight only, mandatory revoked-token validation and a freshly active admin', async () => {
  const { request, verified, writes } = fixture();
  await request(null, 204, '', { origin: 'https://www.demac-aruba.com' }, 'OPTIONS');
  for (const origin of [undefined, 'null', 'https://demac-aruba.com.invalid']) {
    await request(null, 403, '', { origin }, 'OPTIONS');
    await request(open, 403, 'a', { origin });
  }
  await request(null, 405, '', {}, 'GET');
  await request(open, 401, '');
  assert.equal(verified.length, 0);
  for (const id of ['revoked', 'a/client/b', '.', '..', '__hidden__']) await request(open, 401, id);
  for (const id of ['missing', 'office', 'disabled']) await request(open, 403, id);
  assert.ok(verified.length && verified.every(call => call.revoked === true));
  assert.equal(writes.size, 0);
});

test('invalid channels, oversized inputs and client-selected identity fail without opening a session', async () => {
  const { request, reads } = fixture();
  await request(open, 400, 'a', { 'content-type': 'text/plain' });
  for (const body of [[], null, { channel: 'live' }, { ...open, uid: 'b' }, { ...open, payload: [] },
    { channel: 'commercial' }, { channel: 'reset' }]) await request(body, 400);
  await request({ ...open, payload: { notes: 'a'.repeat(128 * 1024) } }, 413);
  await request({ ...open, payload: JSON.parse('{"__proto__":{"admin":true}}') }, 413);
  assert.equal(reads.size, 0);
});

test('concurrent creation and replay commit once, preserving all real business collections', async () => {
  const { request, db, reads, writes } = fixture();
  const [first, again] = await Promise.all([request(open), request(open)]);
  assert.deepEqual(again, first);
  const { generation } = first;
  const list = await request({ channel: 'directory', generation, payload: { collection: 'clients' } });
  assert.ok(list.data.some(row => row.id === 'demo-client'));
  assert.equal(list.data.some(row => row.id === 'sentinel'), false);
  const duplicates = await Promise.all([request(expense(generation)), request(expense(generation))]);
  assert.ok(duplicates[0].data.expense.id);
  assert.deepEqual(duplicates[0], duplicates[1]);
  const rows = unpack(db.read(session('a')));
  const expensePath = 'commercialWorkspaces/DEMAC/expenses/' + duplicates[0].data.expense.id;
  assert.deepEqual(Object.keys(rows).filter(path => path.includes('/expenses/')).sort(),
    [expensePath, expensePath + '/revisions/1']);
  assert.deepEqual(reads, new Set(['users/a', session('a')]));
  assert.deepEqual(writes, new Set([session('a')]));
  assert.deepEqual(db.read('clients/sentinel'), { name: 'Never in practice' });
  const conflict = expense(generation);
  conflict.payload.data.reference = 'changed';
  assert.equal((await request(conflict, 409)).error.code, 'already-exists');
  db.write('users/a', { active: false, role: 'admin' });
  await request(expense(generation), 403);
  await request(reset(generation), 403);
  assert.deepEqual(unpack(db.read(session('a'))), rows);
});

test('profile change during a transaction prevents the attempted write after retry', async () => {
  const { request, db, dependencies } = fixture();
  const { generation } = await request(open);
  const before = db.read(session('a'));
  const prior = dependencies.db.runTransaction;
  dependencies.db.runTransaction = fn => prior(async tx => {
    const result = await fn(tx);
    db.write('users/a', { active: true, role: 'finance' });
    return result;
  });
  await request(expense(generation), 403);
  assert.equal(db.retries, 1);
  assert.deepEqual(db.read(session('a')), before);
});

test('users are isolated, reset requires confirmation and stale browser commands cannot reappear', async () => {
  const { request, db } = fixture();
  const a = await request(open);
  const b = await request(open, 200, 'b');
  assert.notEqual(a.generation, b.generation);
  await request(expense(a.generation));
  await request(expense(b.generation), 409);
  await request({ ...reset(a.generation), payload: { confirm: 'no' } }, 400);
  await request(reset(a.generation), 409, 'b');
  assert.equal(Object.keys(unpack(db.read(session('b')))).some(path => path.includes('/expenses/')), false);
  const next = await request(reset(a.generation));
  assert.notEqual(next.generation, a.generation);
  assert.equal((await request(expense(a.generation), 409)).error.code, 'stale-generation');
  await request(reset(a.generation), 409);
  assert.equal(Object.keys(unpack(db.read(session('a')))).some(path => path.includes('/expenses/')), false);
  assert.deepEqual(await request(open, 200, 'b'), b);
});

test('a mismatched snapshot or storage exception never yields records or silently reseeds', async () => {
  const { request, db, dependencies } = fixture();
  await request(open);
  db.write(session('b'), db.read(session('a')));
  const before = db.revision;
  assert.equal((await request(open, 409, 'b')).error.code, 'practice-invalid');
  assert.equal(db.revision, before);
  dependencies.db.runTransaction = async () => { throw Object.assign(new Error('never disclose'), { code: 'permission-denied' }); };
  await request(open, 500);
});

test('a full workspace rejects oversized commits atomically and can still reset', async () => {
  const { request, db } = fixture();
  const { generation } = await request(open);
  const state = db.read(session('a'));
  const rows = unpack(state);
  rows['scratch/size'] = '';
  rows['scratch/size'] = 'x'.repeat(4 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(rows)) - 32);
  state.content = gzipSync(JSON.stringify(rows)).toString('base64');
  state.checksum = digest(digest('a') + generation + state.content);
  db.write(session('a'), state);
  assert.equal((await request(expense(generation), 429)).error.code, 'practice-full');
  assert.deepEqual(db.read(session('a')), state);
  await request(reset(generation));
});
