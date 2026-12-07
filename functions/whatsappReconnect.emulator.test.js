'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { whatsappReconnectOperator } = require('./whatsappReconnectControl');
const { response } = require('./test-support/referenceDb.cjs');
const firestore = require('firebase-admin/firestore');
const { createReconnectControl } = require('./whatsappReconnectControlService');
const { gateway } = require('./test-support/wacliGateway.cjs');
const { BEFORE_RECONNECTION } = require('./whatsappReconnectDispatch');

const projectId = 'demo-demac-health';
test('operator pairing and dispatch share a real Firestore boundary, with one send permit', { timeout: 90000 }, async t => {
  assert.equal(process.env.GCLOUD_PROJECT, projectId);
  for (const key of ['FIRESTORE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST']) {
    assert.match(process.env[key] || '', /^(localhost|127\.0\.0\.1):\d+$/, key);
  }
  const app = initializeApp({ projectId });
  t.after(() => deleteApp(app));
  const db = firestore.getFirestore(app);
  const account = '12025550112';
  const key = randomBytes(32).toString('base64');
  const environment = { WHATSAPP_RECONNECT_ENABLED: 'true', WHATSAPP_RECONNECT_QR_KEY: key, WACLI_EXPECTED_ACCOUNT: account };
  for (const [name, value] of Object.entries(environment)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const timestamp = () => firestore.FieldValue.serverTimestamp();
  const ctrl = createReconnectControl({ db, serverTimestamp: timestamp, expectedAccount: account, qrKey: () => key });
  const { call } = gateway(db, { firestore });
  const bridge = { bridgeId: 'integration-test', dispatchProtocol: 1 };
  const controlRef = db.doc('whatsappReconnectControl/dispatch');
  const queue = db.collection('whatsappOutboundQueue');
  const pulseRef = db.doc('whatsappReconnectControl/bridge');
  const audit = db.collection('whatsappReconnectAudit');
  async function assertPreflightReadOnly() {
    const before = await db.getAll(controlRef, pulseRef);
    assert.deepEqual(await ctrl.bridge({ action: 'preflight', account }), { ok: true, protocol: 1 });
    await assert.rejects(ctrl.bridge({ action: 'preflight', account: '19999999999' }), { status: 409 });
    const after = await db.getAll(controlRef, pulseRef);
    assert.deepEqual(after.map(s => s.updateTime), before.map(s => s.updateTime));
  }
  await assertPreflightReadOnly();

  const registered = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      email: 'operator-' + randomUUID() + '@example.test', password: randomUUID(), returnSecureToken: true,
    }),
  });
  assert.equal(registered.status, 200);
  const { localId: uid, idToken } = await registered.json();
  async function operatorHttp(body, token = idToken) {
    const res = response();
    await whatsappReconnectOperator({
      method: 'POST', headers: { origin: 'https://demac-aruba.com', authorization: 'Bearer ' + token },
      body, is: type => type === 'application/json',
    }, res);
    assert.match(res.headers['Cache-Control'], /no-store/);
    return res;
  }
  const profile = db.collection('users').doc(uid);
  await profile.set({ active: true, role: 'office', canReconnectWhatsapp: false });
  const proof = { action: 'poll', account, connectionId: randomUUID(), live: true, revision: null };
  const initial = await ctrl.bridge(proof);
  const offline = await ctrl.bridge({ action: 'poll', live: false, revision: initial.revision });
  assert.equal(offline.paused, true);
  const request = { uid, action: 'start', requestId: randomUUID() };
  assert.equal((await operatorHttp({ action: 'status' })).body.canReconnect, false);
  assert.equal((await operatorHttp({ action: 'start', requestId: request.requestId })).statusCode, 403);
  assert.equal((await operatorHttp({ action: 'status' }, 'synthetic-invalid')).statusCode, 401);
  await profile.update({ canReconnectWhatsapp: true });
  const starts = await Promise.all([request, request, { ...request, requestId: randomUUID() }].map(r => ctrl.operator(r)));
  const { attemptId } = starts[0];
  assert.ok(attemptId);
  assert.ok(starts.every(s => s.status === 'connecting' && s.attemptId === attemptId));
  assert.equal((await audit.where('event', '==', 'requested').get()).size, 1);
  const job = await ctrl.bridge({ action: 'poll', revision: offline.revision });
  assert.equal(job.attemptId, attemptId);
  const secret = 'synthetic-pairing-material';
  await ctrl.bridge({ action: 'qr', attemptId, revision: job.revision, seq: 1, qr: secret });
  const privateResponse = await operatorHttp({ action: 'qr', attemptId });
  assert.equal(privateResponse.statusCode, 200);
  assert.equal(privateResponse.body.qr, secret);
  assert.equal(privateResponse.body.ownAttempt, true);
  assert.equal(Object.hasOwn((await operatorHttp({ action: 'status' })).body, 'qr'), false);
  await profile.update({ canReconnectWhatsapp: false });
  assert.equal((await operatorHttp({ action: 'qr', attemptId })).statusCode, 403);
  await profile.update({ canReconnectWhatsapp: true });
  const qr = await db.doc('whatsappReconnectEphemeral/current').get();
  assert.ok(qr.exists);
  assert.equal(JSON.stringify(qr.data()).includes(secret), false);
  for (const path of [controlRef.path, qr.ref.path]) {
    const direct = await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/projects/${projectId}/databases/(default)/documents/${path}`, {
      headers: { Authorization: `Bearer ${idToken}` },
    });
    assert.equal(direct.status, 403, path);
  }

  const createMessage = (id, occurredAt) => queue.doc(id).set({
    type: 'text', status: 'queued', provider: 'wacli', to: account, text: 'synthetic',
    createdAt: timestamp(), sourceOccurredAtMs: occurredAt,
  });
  const during = Date.now() - 60000;
  await createMessage('outage-record', during);
  assert.equal((await call('wacliOutboundPoll', bridge)).body.command, null);
  const confirmation = { action: 'connected', attemptId, account, connectionId: randomUUID(), revision: job.revision };
  const finishes = await Promise.all(Array.from({ length: 3 }, () => ctrl.bridge(confirmation)));
  assert.equal(finishes.filter(result => !result.paused).length, 1);
  assert.equal((await audit.where('event', '==', 'reconnected').get()).size, 1);
  const committed = await controlRef.get();
  assert.equal(committed.get('paused'), false);
  assert.equal(committed.get('generation'), attemptId);
  await assertPreflightReadOnly();
  assert.equal((await qr.ref.get()).exists, false);
  const cutoff = (await controlRef.get()).get('effectiveFrom').toMillis();
  assert.ok(cutoff > during);
  await createMessage('late-record', during);
  // Use the server's read time for a genuinely new operator action, independent of local clock skew.
  const newTime = (await controlRef.get()).readTime.toMillis();
  assert.ok(newTime >= cutoff);
  await createMessage('new-record', newTime);
  assert.equal((await call('wacliOutboundPoll', { bridgeId: 'old-protocol' })).body.command, null);
  const claim = (await call('wacliOutboundPoll', bridge)).body.command;
  assert.equal(claim?.queueId, 'new-record');
  const permit = { ...bridge, action: 'authorizeSend', queueId: claim.queueId, claimToken: claim.claimToken, dispatchGeneration: claim.dispatchGeneration };
  const concurrent = await Promise.all(Array.from({ length: 8 }, () => call('wacliOutboundPoll', permit)));
  assert.equal(concurrent.filter(x => x.body.authorized === true).length, 1);
  const ack = { queueId: claim.queueId, claimToken: claim.claimToken, messageId: 'synthetic-recovery-id', sent: true };
  assert.equal((await call('wacliOutboundAck', ack)).statusCode, 200);
  assert.equal((await call('wacliOutboundAck', ack)).body.alreadyAcknowledged, true);
  assert.equal((await call('wacliOutboundPoll', bridge)).body.command, null);
  for (const id of ['outage-record', 'late-record']) {
    assert.equal((await queue.doc(id).get()).get('cancellationReason'), BEFORE_RECONNECTION);
  }
  assert.equal((await queue.doc('new-record').get()).get('status'), 'sent');
  await getAuth(app).updateUser(uid, { disabled: true });
  assert.equal((await operatorHttp({ action: 'status' })).statusCode, 401, 'a disabled account loses access even with the previously valid token');
});
