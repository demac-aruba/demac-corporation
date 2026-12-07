import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { ReferenceDb } from '../../../functions/test-support/referenceDb.cjs';
import control from '../../../functions/whatsappReconnectControlService.js';
import dispatch from '../../../functions/whatsappReconnectDispatch.js';
import { ReconnectSession } from '../../../ops/digitalocean/deploy/reconnect-session.mjs';

const { createReconnectControl } = control;
const { BEFORE_RECONNECTION, reconnectDispatchRef, suppressionReason } = dispatch;

function fixture() {
  const account = '15550100001';
  const db = new ReferenceDb({ 'users/office': { active: true, role: 'office', canReconnectWhatsapp: true } });
  const key = randomBytes(32).toString('base64');
  let time = Date.parse('2026-12-07T12:00:00Z');
  let identity = null;
  let provider = null;
  const backend = createReconnectControl({
    db, now: () => time, serverTimestamp: () => new Date(time), qrKey: () => key, expectedAccount: account,
  });
  const session = new ReconnectSession({
    expectedAccount: account, now: () => time, post: data => backend.bridge(data),
    readStatus: async () => identity ? { authenticated: true, linked_jid: identity + '@s.whatsapp.net' } : { authenticated: false },
    checkSocket: async () => !!identity && provider?.mode === 'sync',
    launch: (mode, event, close) => {
      assert.equal(provider, null, 'there is one exclusive owner of the wacli store');
      provider = { mode, event };
      return () => { provider = null; close(); };
    },
  });
  return {
    session, account,
    operator: (action, input = {}) => backend.operator({ uid: 'office', action, ...input }),
    state: () => db.records.get(reconnectDispatchRef(db).path), provider: () => provider,
    setIdentity: number => { identity = number; },
    async after(ms) { time += ms; await session.tick(); },
  };
}

test('bridge and Firebase accept a cold start, isolate the outage and resume only on verified provider proof', async () => {
  const f = fixture();
  try {
    await f.after(0); // 08:00 in Aruba, no prior control document or device.
    assert.equal((await f.operator('status')).status, 'disconnected');
    assert.equal(f.session.permit(), null);

    await f.after(59 * 60_000);
    const attempt = await f.operator('start', { requestId: randomUUID() });
    assert.equal(attempt.status, 'connecting');
    await f.after(5000);
    await f.after(1000);
    assert.equal(f.provider()?.mode, 'auth');
    const seed = 'synthetic-pairing-payload-for-isolated-test';
    f.provider().event({ event: 'qr_code', data: { code: seed } });
    await f.after(0);
    assert.equal((await f.operator('qr', { attemptId: attempt.attemptId })).qr, seed);

    f.setIdentity(f.account);
    f.provider().event({ event: 'connected' });
    await f.after(1000);
    assert.equal(f.provider()?.mode, 'sync');
    assert.equal(f.state().paused, true, 'a locally saved account alone cannot resume the ERP');
    assert.equal(f.session.permit(), null);
    f.provider().event({ event: 'connected' });
    await f.after(53_000); // 09:00 in Aruba.
    const gate = f.state();
    assert.equal(gate.paused, false);
    assert.equal(gate.effectiveFrom.getTime(), Date.parse('2026-12-07T13:00:00Z'));
    assert.equal(f.session.permit()?.id, gate.connectionId);
    assert.equal((await f.operator('qr', { attemptId: attempt.attemptId })).qr, null);

    const cutoff = gate.effectiveFrom;
    const beforeCutoff = new Date(cutoff.getTime() - 1);
    const afterCutoff = new Date(cutoff.getTime() + 1);
    const row = (createdAt, origin) => ({
      createTime: createdAt, data: () => ({ createdAt, sourceOccurredAtMs: origin.getTime(), status: 'queued' }),
    });
    assert.equal(suppressionReason(row(beforeCutoff, beforeCutoff), gate), BEFORE_RECONNECTION);
    assert.equal(suppressionReason(row(afterCutoff, beforeCutoff), gate), BEFORE_RECONNECTION);
    assert.equal(suppressionReason(row(afterCutoff, afterCutoff), gate), null);
    await f.after(5000);
    assert.equal(f.state().generation, gate.generation);
    assert.equal(f.state().effectiveFrom.getTime(), cutoff.getTime());
    f.provider().event({ event: 'disconnected' });
    assert.equal(f.session.permit(), null, 'the sending permit is withdrawn synchronously on loss of provider transport');
    await f.after(0);
    assert.equal(f.state().paused, true);
  } finally { f.session.close(); }
});

test('enrollment preserves a linked corporate device and waits for live transport before issuing any permit', async () => {
  const f = fixture();
  try {
    f.setIdentity(f.account);
    await f.after(0);
    assert.equal(f.provider()?.mode, 'sync');
    assert.equal(f.session.permit(), null);
    assert.notEqual((await f.operator('status')).status, 'connected');
    f.provider().event({ event: 'connected' });
    await f.after(4000);
    // An initial read-only or fenced poll may defer confirmation to the next heartbeat.
    await f.after(1000);
    assert.equal((await f.operator('status')).status, 'connected');
    assert.equal(f.session.permit()?.id, f.state().connectionId);
    assert.equal(f.state().attemptId, null, 'already linked device never enters QR pairing');
    await assert.rejects(f.operator('start', { requestId: randomUUID() }), { status: 409 });
  } finally { f.session.close(); }
});
