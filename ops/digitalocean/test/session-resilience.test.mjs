import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { ReconnectSession } from '../deploy/reconnect-session.mjs';

const account = '15550100001';
const allowed = async () => ({ ok: true, authorized: true });
const timeout = () => { throw new DOMException('private-fixture', 'TimeoutError'); };
function fixture(t) {
  let time = 50000, worker;
  const revision = randomUUID();
  const stops = [], requests = [], starts = [];
  const reply = r => ({ ok: true, revision, paused: !r.live, command: 'idle', connectionId: r.connectionId });
  const f = { reply, stops, requests, starts, socket: true, post: reply,
    advance(ms) { time += ms; },
    tick(ms = 750) { time += ms; return f.s.tick(); },
    emit(event) { worker.emit({ event }); },
    async ready() {
      await f.tick();
      f.emit('connected');
      await f.tick(3500);
      assert.ok(f.s.permit());
      return f.s.permit();
    } };
  f.s = new ReconnectSession({
    expectedAccount: account, now: () => time,
    readStatus: async () => ({ authenticated: true, phone: account }),
    checkSocket: async () => f.socket,
    launch(mode, emit, exit) {
      assert.equal(worker, undefined);
      starts.push(mode);
      worker = { emit };
      return (hard, group) => { stops.push({ hard, group }); worker = undefined; exit(); };
    },
    post: async (r, ms) => { requests.push({ r, ms }); return f.post(r); },
  });
  t.after(() => f.s.close());
  return f;
}

test('a slow valid renewal inside the existing lease does not rotate the cutoff', async t => {
  const f = fixture(t), live = await f.ready();
  f.post = r => { f.advance(6712); return f.reply(r); };
  await f.tick(5250);
  assert.equal(f.requests.at(-1).ms, 9000);
  assert.equal(f.s.permit(), live);
  assert.equal(f.s.diagnostics().slowPolls, 1);
  assert.equal(f.stops.length, 0);
});

for (const event of ['stale', 'reconnecting', 'disconnected', 'stream_replaced', 'logged_out', 'connected']) {
  test(event + ' fences old approvals before another physical handoff', async t => {
    const f = fixture(t), live = await f.ready();
    let writes = 0;
    const p = f.s.dispatch(live, 'epoch', async () => { f.emit(event); return allowed(); }, () => writes++);
    assert.equal(await p, null);
    assert.equal(live.abort.signal.aborted, true);
    assert.equal(f.s.permit(), null);
    assert.equal(writes, 0);
    assert.ok(f.stops.every(x => !x.hard));
    if (event === 'connected') assert.notEqual(f.s.connection.id, live.id);
  });
}

for (const backgroundTick of [true, false]) {
  test('an expired lease cannot be revived by an old response, extra tick ' + backgroundTick, async t => {
    const f = fixture(t), live = await f.ready();
    const arrived = Promise.withResolvers(), finish = Promise.withResolvers();
    f.post = async r => { arrived.resolve(); await finish.promise; return f.reply(r); };
    const waiting = f.tick(13000);
    await arrived.promise;
    f.advance(2001);
    if (backgroundTick) await f.tick(0);
    assert.equal(f.s.permit(), null);
    finish.resolve();
    await waiting;
    assert.equal(f.s.permit(), null);
    assert.equal(live.abort.signal.aborted, true);
    assert.equal(f.s.diagnostics().expiredPermits, 1);
  });
}

test('a control failure during a delegated write fences the delegate and cannot retry', async t => {
  const f = fixture(t), live = await f.ready();
  const started = Promise.withResolvers();
  let sends = 0;
  const sending = f.s.dispatch(live, 'epoch', allowed, signal => new Promise((_, reject) => {
    sends++; started.resolve(); signal.addEventListener('abort', () => reject(new Error('unknown')));
  }));
  const failed = assert.rejects(sending, /unknown/);
  await started.promise;
  f.post = timeout;
  await f.tick(5250);
  await failed;
  assert.equal(f.stops[0].hard, true);
  assert.equal(f.s.permit(), null);
  assert.equal(await f.s.dispatch(live, 'epoch', allowed, () => sends++), null);
  assert.equal(sends, 1);
  assert.equal(f.s.diagnostics().ambiguous, 1);
  assert.ok(!JSON.stringify(f.s.diagnostics()).includes('private-fixture'));
});

test('a returned rejection closes the worker gracefully and withholds the ambiguous command', async t => {
  const f = fixture(t), live = await f.ready();
  await assert.rejects(f.s.dispatch(live, 'epoch', allowed, async () => { throw Error('uncertain'); }), /uncertain/);
  assert.equal(f.stops[0].hard, false);
  assert.equal(f.s.permit(), null);
  assert.equal(f.s.diagnostics().ambiguous, 1);
});

test('a long control outage requires a new worker, with no send authority', async t => {
  const f = fixture(t);
  await f.ready();
  f.post = timeout;
  for (let i=0; i<85; i++) await f.tick();
  assert.equal(f.s.permit(), null);
  assert.equal(f.stops.length, 1);
  assert.equal(f.stops[0].hard, false);
  assert.ok(f.requests.length < 12);
});

test('repeated physical disconnects back off and always have at most one worker', async t => {
  const f = fixture(t);
  for (let i = 0; i < 100; i++) {
    await f.tick();
    if (f.s.child) f.emit('disconnected');
  }
  assert.ok(f.starts.length >= 4 && f.starts.length <= 6);
  assert.equal(f.s.permit(), null);
});

for (const connected of [true, false]) {
  test('the startup watchdog stops a stalled ' + (connected ? 'socket' : 'login') + ' without pairing', async t => {
    const f = fixture(t);
    f.socket = false;
    await f.tick();
    if (connected) f.emit('connected');
    await f.tick(91000);
    assert.equal(f.s.diagnostics().proofTimeouts, 1);
    assert.equal(f.stops[0].hard, false);
    await f.tick(4000);
    assert.deepEqual(f.starts, ['sync', 'sync']);
    assert.equal(f.s.permit(), null);
  });
}

test('a previously verified worker losing its socket cannot keep sending', async t => {
  const f = fixture(t), live = await f.ready();
  f.socket = false;
  for (let i = 0; i < 6; i++) await f.tick(5100);
  assert.equal(live.abort.signal.aborted, true);
  assert.equal(f.s.permit(), null);
  assert.equal(f.s.diagnostics().lastLoss, 'socket_lost');
});

test('systemd group signal does not trigger a second graceful signal', async t => {
  const f = fixture(t);
  await f.ready();
  f.s.close(true);
  f.s.close(true);
  assert.deepEqual(f.stops, [{ hard: false, group: true }]);
});

test('health requires two recent successful polls under the current permit and a readable empty ACK store', async () => {
  const source = readFileSync(new URL('../deploy/server-v2.mjs', import.meta.url), 'utf8');
  const setup = ['pollOutboundCommand','processOutboundCycle','handleHealth'].map(name => {
    const start = source.indexOf('async function ' + name + '(');
    return source.slice(start, source.indexOf('\n}',start)+2);
  }).join('\n');
  const stub = async () => 0;
  let live = {}, status, ack = 0, valid = true;
  const context = { session: { permit: () => live, diagnostics: () => ({}) }, flushOutboundAcks: stub,
    pendingWebhookCount: stub, pendingDeadLetterCount: stub, pendingOutboundAckCount: async () => ack,
    json: (_, code, body) => { status = body; }, os: {hostname: () => 'test'}, compactError: () => 'error',
    postFirebaseJson: async () => ({ ok: valid, command: null }), identityCache: new Map(),
    shuttingDown: false, outboundPolling: false, verifiedPolls: 0, lastPollPermit: null, lastOutboundPollAt: null,
    lastOutboundError: null, lastForwardSuccessAt: null, lastForwardError: null, lastDeadLetterAt: null, lastDeadLetterError: null,
    lastSendSuccessAt: null, lastSendError: null, lastMediaSuccessAt: null, lastMediaError: null, lastOutboundAckAt: null,
    OUTBOUND_POLL_URL: '', ERP_WEBHOOK_URL: '', MEDIA_INGEST_URL: '', WACLI_STORE_DIR: '', startedAt: '' };
  runInNewContext(setup, context);
  const check = async expected => { await context.handleHealth(); assert.equal(status.outboundReady, expected); };
  await context.processOutboundCycle(); await check(false);
  valid = false; await context.processOutboundCycle(); await check(false);
  valid = true; await context.processOutboundCycle(); await check(false);
  await context.processOutboundCycle(); await check(true);
  ack = null; await check(false);
  ack = 1; await check(false);
  ack = 0; await check(true);
  live = {}; await check(false);
  await context.processOutboundCycle(); await check(false);
  await context.processOutboundCycle(); await check(true);
  context.lastOutboundPollAt = new Date(Date.now() - 61000).toISOString(); await check(false);
});
