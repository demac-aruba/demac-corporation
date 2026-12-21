import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { ReconnectSession } from '../deploy/reconnect-session.mjs';

const synthetic = '15550100001';
const valid = { authenticated: true, phone: synthetic };
const sensitive = 'PRIVATE-SYNTHETIC-DATA';
function setup(readStatus, options = {}) {
  let time = 100000, worker;
  const reports = [], modes = [], operations = [];
  const request = { command: 'reconnect', attemptId: randomUUID(), expiresAtMs: time + 120000 };
  const session = new ReconnectSession({
    expectedAccount: synthetic, now: () => time, readStatus,
    async inspectStore(mode) { operations.push(mode); return 'unavailable'; },
    async checkSocket() { return true; },
    launch(mode, emit, exit) {
      assert.equal(worker, undefined);
      modes.push(mode);
      worker = { emit, exit: () => { worker = undefined; exit(); } };
      return () => worker.exit();
    },
    async post(payload) {
      reports.push(payload);
      return { ok: true, paused: true, revision: request.attemptId, ...request };
    },
    ...options,
  });
  return { session, reports, modes, operations, request, worker: () => worker,
    async tick(ms = 3500) { time += ms; await session.tick(); } };
}

test('failed session reads do not mean logout or request a QR and never leak CLI data', async () => {
  const f = setup(async () => { throw new Error('attempt to write a readonly database ' + sensitive); });
  for (let i = 0; i < 9; i++) await f.tick();
  assert.deepEqual(f.operations, ['diagnose']);
  assert.equal(f.session.diagnostics().issue, 'database_readonly');
  assert.deepEqual(f.modes, []);
  assert.equal(f.session.permit(), null);
  assert.ok(f.reports.some(r => r.action === 'failed' && r.attemptId === f.request.attemptId));
  assert.ok(!JSON.stringify([f.reports, f.session.diagnostics()]).includes(sensitive));
  f.session.close();
});

test('a fresh account read and provider proof are still required after local recovery', async () => {
  let readable = false;
  const f = setup(async () => { if (!readable) throw new Error('locked'); return valid; }, {
    async inspectStore(mode) { readable = mode === 'recover'; return readable ? 'recovered_linked' : 'readonly_rollback'; },
  });
  await f.tick(); await f.tick(); await f.tick();
  assert.equal(readable, true);
  assert.equal(f.worker(), undefined);
  assert.equal(f.session.permit(), null);
  await f.tick();
  assert.deepEqual(f.modes, ['sync']);
  assert.equal(f.session.permit(), null);
  f.worker().emit({ event: 'connected' });
  await f.tick();
  assert.equal(f.session.diagnostics().verified, true);
  assert.equal(f.reports.at(-1).action, 'connected');
  assert.equal(f.session.permit(), null, 'Firebase must also approve this connection');
  f.session.close();
});

test('without an operator, with an expired request or a live worker there is no repair', async () => {
  const f = setup(async () => { throw new Error('unavailable'); });
  f.request.command = 'idle';
  for (let i = 0; i < 7; i++) await f.tick();
  assert.deepEqual(f.operations, ['diagnose']);
  f.request.command = 'reconnect';
  await f.tick(); await f.tick(121000); await f.tick();
  assert.deepEqual(f.operations, ['diagnose']);
  assert.equal(f.worker(), undefined);
  const live = setup(async () => valid);
  live.request.command = 'idle';
  await live.tick();
  live.worker().emit({ event: 'connected' });
  live.session.readStatus = async () => { throw new Error('busy'); };
  await live.tick(); await live.tick();
  assert.deepEqual(live.operations, []);
  f.session.close(); live.session.close();
});

test('a failed private pairing directory closes this attempt without sending or exposing the path', async () => {
  const f = setup(async () => ({authenticated: false}), {
    pairing: { async prepare() { throw Object.assign(new Error(sensitive),{code:'EACCES'}); } },
  });
  await f.tick(); await f.tick();
  assert.equal(f.reports.at(-1).action, 'failed');
  assert.deepEqual(f.modes, []);
  assert.equal(f.session.diagnostics().issue, 'permission');
  assert.ok(!JSON.stringify(f.session.diagnostics()).includes(sensitive));
  f.session.close();
});

test('repeated sync failures expose a bounded reason and cannot change the linked account', async () => {
  const f = setup(async () => valid);
  await f.tick();
  for (let i = 0; i < 3; i++) {
    await f.tick();
    f.worker().emit({ event: 'error', data: { message: 'sync storage limit reached ' + sensitive } });
    f.worker().exit();
  }
  await f.tick();
  assert.equal(f.reports.at(-1).action, 'failed');
  assert.ok(f.modes.every(m => m === 'sync'));
  assert.equal(f.session.diagnostics().issue, 'history_limit');
  assert.ok(!JSON.stringify(f.session.diagnostics()).includes(sensitive));
  assert.equal(f.session.permit(), null);
  f.session.close();
});

for (const result of ['check_failed', 'recovery_unverified', 'unavailable', sensitive]) {
  test('an uncertain repair fences even subsequent successful reads: ' + (result === sensitive ? 'bad output' : result), async () => {
    let readable = false;
    const f = setup(async () => { if (!readable) throw new Error('busy'); return valid; }, {
      async inspectStore(mode) {
        readable = mode === 'recover';
        return readable ? result : 'readonly_rollback';
      },
    });
    for (let i=0; i<9; i++) await f.tick();
    assert.equal(readable, true);
    assert.deepEqual(f.modes, []);
    assert.equal(f.session.permit(), null);
    assert.equal(f.reports.at(-1).action, 'failed');
    assert.ok(!JSON.stringify(f.session.diagnostics()).includes(sensitive));
    f.session.close();
  });
}

test('a pending recovery marker blocks new workers across restart', async (t) => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createPairingStore } = await import('../deploy/reconnect-session.mjs');
  const store = await mkdtemp(join(tmpdir(), 'whatsapp-recovery-'));
  t.after(() => rm(store, { recursive: true, force: true }));
  await writeFile(join(store, '.erp-session-recovery-pending'), '1');
  const pairing = await createPairingStore(store, synthetic);
  const f = setup(async () => valid, { pairing });
  await f.tick(); await f.tick();
  assert.deepEqual(f.modes, []);
  assert.equal(f.session.diagnostics().storage, 'recovery_unverified');
  assert.equal(f.reports.at(-1).action, 'failed');
  f.session.close();
});

test('recovery needs a current paused command for this precise attempt', async () => {
  for (const command of [{ paused: false }, { revision: randomUUID() }]) {
    const operations = [];
    const f = setup(async () => { throw new Error('unavailable'); }, {
      async inspectStore(mode) { operations.push(mode); return 'readonly_rollback'; },
    });
    Object.assign(f.request, command);
    for (let i = 0; i < 8; i++) await f.tick();
    assert.deepEqual(operations, ['diagnose']);
    assert.deepEqual(f.modes, []);
    f.session.close();
  }
});

test('withheld local status and a later signed-out read require an explicit new QR request', async () => {
  let allowRead = false;
  const f = setup(async () => {
    if (!allowRead) throw new Error('unreadable');
    return { authenticated: false };
  });
  for (let i = 0; i < 6; i++) await f.tick();
  assert.equal(f.reports.at(-1).action, 'failed');
  allowRead = true;
  await f.tick();
  assert.deepEqual(f.modes, []);
  f.request.attemptId = randomUUID();
  await f.tick(); await f.tick();
  assert.deepEqual(f.modes, ['auth']);
  assert.equal(f.session.permit(), null);
  f.session.close();
});

test('an unresolved WAL reader only permits diagnosis, not automated recovery', async () => {
  const operations = [];
  const f = setup(async () => { throw new Error('busy'); }, {
    async inspectStore(mode) { operations.push(mode); return 'readonly_recovery'; },
  });
  for (let i=0; i<8; i++) await f.tick();
  assert.deepEqual(operations, ['diagnose']);
  assert.equal(f.reports.at(-1).action, 'failed');
  assert.deepEqual(f.modes, []);
  f.session.close();
});
