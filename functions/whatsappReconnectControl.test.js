'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID, randomBytes } = require('node:crypto');
const { ReferenceDb, response } = require('./test-support/referenceDb.cjs');
const { createReconnectControl, SESSION_MS, QR_MS, FRESH_MS } = require('./whatsappReconnectControlService');

const GATE_PATH = 'whatsappReconnectControl/dispatch';

function fixture() {
  const key = randomBytes(32).toString('base64');
  const db = new ReferenceDb({
    'users/a': { active: true, role: 'admin' },
    'users/o': { active: true, role: 'office', canReconnectWhatsapp: true },
    'users/v': { active: true, role: 'office' },
  });
  let at = Date.parse('2026-12-07T12:00:00Z');
  const service = createReconnectControl({ db, now: () => at, serverTimestamp: () => new Date(at),
    qrKey: () => key, expectedAccount: '12345678901' });
  const bridge = data => service.bridge({ revision: db.records.get(GATE_PATH)?.revision ?? null, ...data });
  const connected = (connectionId = randomUUID()) => bridge({ action: 'poll', live: true, account: '12345678901', connectionId });
  const offline = () => bridge({ action: 'poll', live: false });
  const operator = (action, uid, fields) => service.operator({ uid, action, ...fields });
  const open = async () => (await operator('start','o',{requestId:randomUUID()})).attemptId;
  return { db, service, bridge, connected, offline, operator, open, advance:ms=>{at+=ms;}, now:()=>at };
}

test('installer preflight verifies account and secret without enrolling a healthy bridge or changing its fence', async () => {
  const f = fixture();
  const preflight = account => f.service.bridge({ action: 'preflight', account });
  for (const enrolled of [false, true]) {
    if (enrolled) await f.connected();
    const snapshot = structuredClone([...f.db.records]);
    assert.deepEqual(await preflight('12345678901'), { ok: true, protocol: 1 });
    await assert.rejects(preflight('98765432109'), { status: 409 });
    assert.deepEqual([...f.db.records], snapshot);
  }
});

test('an unobserved bridge handshake pauses sends and supplies a revision for its first observation', async () => {
  const f = fixture();
  const state = await f.service.bridge({ action: 'poll' });
  assert.ok(state.revision);
  assert.equal(state.paused, true);
  await assert.rejects(f.open(), { status: 409 });
  assert.equal((await f.service.bridge({ action: 'poll', revision: state.revision, live: false })).paused, true);
  assert.ok(await f.open());
});

test('single flight, owner-only, encrypted QR rotation and automatic 09:00 cutoff from verified login', async () => {
  const f = fixture(), state = () => f.db.records.get(GATE_PATH);
  await f.offline(); // 08:00 Aruba
  assert.equal(state().paused, true);
  f.advance(59*60_000); await f.offline();
  const requestId = randomUUID();
  const { attemptId } = await f.operator('start','o',{requestId});
  assert.equal((await f.operator('start','o',{requestId})).attemptId, attemptId);
  await assert.rejects(f.operator('start','a',{requestId:randomUUID()}), { status:409 });
  await assert.rejects(f.operator('qr','a',{attemptId}), { status:403 });

  const qr = 'TEST-only-pair-code-1';
  await f.bridge({ action:'qr',attemptId,seq:1,qr });
  const visible = await f.operator('qr','o',{attemptId});
  assert.equal(visible.qr, qr);
  assert.equal(visible.qrExpiresAtMs, f.now()+QR_MS);
  assert.ok(!JSON.stringify([...f.db.records]).includes(qr));
  assert.ok(!Object.hasOwn(await f.operator('status','o'), 'qr'));
  f.advance(QR_MS);
  await f.bridge({ action:'qr',attemptId,seq:1,qr });
  assert.equal((await f.operator('qr','o',{attemptId})).qr, null);
  await f.bridge({ action:'qr',attemptId,seq:2,qr:'TEST-only-pair-code-2' });
  assert.equal((await f.operator('qr','o',{attemptId})).qr,'TEST-only-pair-code-2');
  const link = randomUUID();
  assert.equal((await f.connected(link)).paused,true);
  f.advance(60_000-QR_MS);
  const confirmation = { action:'connected',attemptId,account:'12345678901@s.whatsapp.net',connectionId:link };
  await f.bridge(confirmation);
  assert.equal(state().generation, attemptId);
  assert.equal(state().effectiveFrom.getTime(), Date.parse('2026-12-07T13:00:00Z'));
  assert.equal(state().paused, false);
  assert.equal(f.db.records.has('whatsappReconnectEphemeral/current'), false);
  const firstRevision = state().revision;
  f.advance(1500);
  await f.bridge(confirmation);
  assert.equal(state().revision, firstRevision);
  assert.ok([...f.db.records.values()].some(v=>v.event==='reconnected' && v.actorUid==='o'));
  assert.equal((await f.operator('start','o',{requestId})).status, 'connected');
  await f.offline();
  await f.connected();
  const automaticVerification = [...f.db.records.values()].find(row => row.event === 'connection_verified');
  assert.equal(automaticVerification.actorUid, null);
  assert.equal(automaticVerification.attemptId, null);
});

test('only active authorized staff may control or retrieve a QR; fresh bridge and a real disconnect required', async()=>{
  const f=fixture();
  await assert.rejects(f.operator('start','a',{requestId:randomUUID()}),{status:409});
  await f.connected();
  await assert.rejects(f.operator('start','o',{requestId:randomUUID()}),{status:409});
  await f.offline();
  assert.equal((await f.operator('status','v')).canReconnect, false);
  await assert.rejects(f.operator('start','v',{requestId:randomUUID()}),{status:403});
  f.db.records.set('users/v',{role:'technician',active:true,canReconnectWhatsapp:true});
  await assert.rejects(f.operator('status','v'),{status:403});
  const attemptId = await f.open();
  await f.bridge({action:'qr',attemptId,seq:2,qr:'TEST-ACTIVE'});
  f.db.records.set('users/o',{role:'office',active:false,canReconnectWhatsapp:true});
  await assert.rejects(f.operator('qr','o',{attemptId}),{status:403});
  f.advance(FRESH_MS);
  assert.equal((await f.operator('status','a')).status,'unknown');
  await assert.rejects(f.operator('start','a',{requestId:randomUUID()}),{status:409});
});

test('expired/failed pairing, wrong identity and stale event revisions never reopen dispatch',async()=>{
  const f=fixture();
  await f.offline();
  const first=await f.open();
  f.advance(SESSION_MS);
  await f.bridge({action:'poll'});
  assert.equal((await f.operator('status','o')).status,'expired');
  await f.bridge({action:'connected',attemptId:first,connectionId:randomUUID(),account:'12345678901'});
  assert.equal((await f.connected()).paused,true);
  const second=await f.open();
  const stale=await f.bridge({action:'connected',attemptId:first,connectionId:randomUUID(),account:'12345678901'});
  assert.equal(stale.paused,true);
  await f.bridge({action:'connected',attemptId:second,connectionId:randomUUID(),account:'98765432109'});
  assert.equal((await f.operator('status','o')).status,'failed');
  const third=await f.open();
  await f.bridge({action:'qr',attemptId:third,seq:7,qr:'TEST-valid'});
  await f.bridge({action:'failed',attemptId:second});
  assert.equal((await f.operator('status','o')).status,'qr_ready');
  const before=f.db.records.get(GATE_PATH).revision;
  await f.bridge({action:'connected',attemptId:third,connectionId:randomUUID(),account:'12345678901'});
  assert.equal((await f.bridge({action:'disconnected',revision:before})).paused,true);
  assert.equal(f.db.records.get(GATE_PATH).paused,false);
});

test('new verified connections and verified recovery after heartbeat gap advance once, routine polls preserve cutoff',async()=>{
  const f=fixture(), id=randomUUID();
  const enroll=await f.connected(id);
  assert.equal(enroll.paused,false);
  f.advance(10_000);
  assert.equal((await f.connected(id)).revision,enroll.revision);
  f.advance(FRESH_MS);
  assert.equal((await f.operator('status','a')).status,'unknown');
  const recovered=await f.connected(id);
  assert.notEqual(recovered.revision,enroll.revision);
  assert.equal((await f.connected(id)).revision,recovered.revision);
  await f.offline();
  assert.equal((await f.connected(id)).paused,true);
  assert.equal((await f.connected(randomUUID())).paused,false);
  await assert.rejects(f.operator('start','a',{requestId:randomUUID(),cutoffAtMs:0}),{status:400});
});

test('HTTPS boundaries reject untrusted origin, bridge secret mismatch and forged user without exposing credentials', async () => {
  const { getApps, initializeApp } = require('firebase-admin/app');
  if (!getApps().length) initializeApp({projectId:'demo-demac-reconnect'});
  const { whatsappReconnectOperator, wacliReconnectBridge } = require('./whatsappReconnectControl');
  const snapshot = { enabled: process.env.WHATSAPP_RECONNECT_ENABLED, token: process.env.WACLI_BRIDGE_TOKEN };
  process.env.WHATSAPP_RECONNECT_ENABLED='true';
  process.env.WACLI_BRIDGE_TOKEN='fixture-bridge-token';
  const req = { method:'POST',headers:{},body:{action:'poll'},is:t=>t==='application/json' };
  try {
    const blocked=response();
    await whatsappReconnectOperator({...req,headers:{origin:'https://other.example'}},blocked);
    assert.equal(blocked.statusCode,403);
    assert.match(blocked.headers['Cache-Control'],/no-store/);
    const denied=response();
    await wacliReconnectBridge({...req,headers:{authorization:'Bearer wrong'}},denied);
    assert.equal(denied.statusCode,401);
    assert.ok(!JSON.stringify(denied.body).includes('wrong'));
    const forged=response();
    await whatsappReconnectOperator({...req,body:{action:'status',uid:'a'}},forged);
    assert.equal(forged.statusCode,400);
  } finally {
    for (const [name, val] of Object.entries({WHATSAPP_RECONNECT_ENABLED:snapshot.enabled,WACLI_BRIDGE_TOKEN:snapshot.token})) {
      if (val===undefined) delete process.env[name]; else process.env[name]=val;
    }
  }
});

test('live heartbeats read both dispatch documents in one atomic batch without moving the cutoff', async () => {
  const f = fixture();
  const id = randomUUID();
  await f.connected(id);
  const baseline = structuredClone(f.db.records.get(GATE_PATH));
  const batches = [];
  const transaction = f.db.runTransaction.bind(f.db);
  f.db.runTransaction = callback => transaction(tx => callback({
    ...tx,
    get() { assert.fail('Control must not issue separate single-document reads.'); },
    getAll(...refs) {
      batches.push(refs.map(ref => ref.path));
      return tx.getAll(...refs);
    },
  }));
  for (const elapsed of [3000, 12000]) {
    f.advance(elapsed);
    const reply = await f.connected(id);
    assert.equal(reply.paused, false);
    assert.equal(reply.revision, baseline.revision);
    assert.equal(reply.connectionId, id);
    assert.deepEqual(f.db.records.get(GATE_PATH), baseline);
  }
  assert.deepEqual(batches, [[GATE_PATH, 'whatsappReconnectControl/bridge'], [GATE_PATH, 'whatsappReconnectControl/bridge']]);
  assert.equal(f.db.records.get('whatsappReconnectControl/bridge').lastLiveAtMs, f.now());
});
