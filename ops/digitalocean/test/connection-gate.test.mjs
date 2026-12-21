import assert from 'node:assert/strict';
import test from 'node:test';
import { ReferenceDb } from '../../../functions/test-support/referenceDb.cjs';
import { gateway } from '../../../functions/test-support/wacliGateway.cjs';
import { createReconnectControl } from '../../../functions/whatsappReconnectControlService.js';
import { BEFORE_RECONNECTION, reconnectDispatchRef } from '../../../functions/whatsappReconnectDispatch.js';
import { ReconnectSession } from '../deploy/reconnect-session.mjs';

test('an idle control timeout preserves sync but only fresh proof and a new cutoff let new work through', async t => {
  const account = '15550100001';
  let time = Date.parse('2026-12-21T18:00:00Z');
  const db = new ReferenceDb({
    'workOrders/test': { status: 'Confirmada', appointmentId: 'test', date: '2099-01-01', time: '08:00' },
  });
  const control = createReconnectControl({
    db, expectedAccount: account, now: () => time, serverTimestamp: () => new Date(time),
  });
  const gate = () => db.records.get(reconnectDispatchRef(db).path);
  const { call, ack } = gateway(db);
  const bridge = { dispatchProtocol: 1, bridgeId: 'test-bridge' };
  const poll = async () => (await call('wacliOutboundPoll', bridge)).body.command;
  const authorize = async ({ queueId, claimToken, dispatchGeneration }) =>
    (await call('wacliOutboundPoll', { ...bridge, action: 'authorizeSend', queueId, claimToken, dispatchGeneration })).body;
  const row = id => db.records.get('whatsappOutboundQueue/' + id);
  function enqueue(id, sourceOccurredAtMs = time) {
    const path = 'whatsappOutboundQueue/' + id;
    db.createTimes.set(path, new Date(time));
    db.records.set(path, {
      provider: 'wacli', status: 'queued', type: 'text', to: '15550100002', text: id,
      notificationType: 'appointment-confirmation', workOrderId: 'test', appointmentId: 'test',
      appointmentDate: '2099-01-01', appointmentTime: '08:00', sourceOccurredAtMs, createdAt: new Date(time),
    });
  }

  let child, timeout = false, permitAtTimeout, reads = 0, sockets = 0;
  const starts = [], stops = [], submissions = [];
  const session = new ReconnectSession({
    expectedAccount: account, now: () => time,
    readStatus: async () => { reads++; return { authenticated: true, phone: account }; },
    checkSocket: async () => { sockets++; return child?.mode === 'sync'; },
    launch: (mode, event, exit) => {
      starts.push(mode);
      child = { mode, event };
      return hard => { stops.push(hard); child = null; exit(); };
    },
    post: async report => {
      if (timeout) {
        permitAtTimeout = session.permit();
        throw new DOMException('timeout', 'TimeoutError');
      }
      return control.bridge(report);
    },
  });
  t.after(() => session.close());
  async function waitForPermit() {
    for (let i = 0; i < 32 && !session.permit(); i++) {
      time += 750;
      await session.tick();
    }
    assert.ok(session.permit(), 'the verified connection becomes ready without another provider event');
    return session.permit();
  }
  const submit = (permit, command) => session.dispatch(permit, command.dispatchGeneration,
    () => authorize(command), async () => { submissions.push(command.queueId); return { sent: true }; });

  await session.tick();
  const sync = child;
  sync.event({ event: 'connected' });
  const first = await waitForPermit();
  const before = gate(), initialReads = reads, initialSockets = sockets;
  time++;
  enqueue('a-claimed');
  const claimed = await poll();
  assert.equal(claimed.dispatchGeneration, before.generation);

  timeout = true;
  for (let i = 0; i < 32 && permitAtTimeout === undefined; i++) {
    time += 750;
    await session.tick();
  }
  assert.equal(permitAtTimeout, first, 'the local permit was still valid before the timeout');
  assert.equal(session.permit(), null);
  assert.equal(first.abort.signal.aborted, true);
  assert.equal(child, sync);
  assert.equal(await submit(first, claimed), null);
  assert.equal(row('a-claimed').sendAuthorizedClaimToken, null);
  const duringPause = ++time;
  enqueue('b-paused');

  timeout = false;
  const next = await waitForPermit();
  assert.deepEqual(starts, ['sync']);
  assert.deepEqual(stops, []);
  assert.equal(child, sync);
  assert.ok(reads > initialReads && sockets > initialSockets, 'both account and socket must be checked again');
  assert.notEqual(next, first);
  assert.notEqual(next.id, first.id);
  assert.equal(next.id, gate().connectionId);
  assert.notEqual(gate().generation, before.generation);
  assert.ok(gate().effectiveFrom.getTime() > duringPause);
  assert.equal(await submit(first, claimed), null);
  assert.equal((await authorize(claimed)).authorized, false);

  time++;
  enqueue('c-delayed', duringPause);
  enqueue('d-new');
  const fresh = await poll();
  assert.equal(fresh.queueId, 'd-new');
  assert.equal(fresh.dispatchGeneration, gate().generation);
  for (const id of ['a-claimed', 'b-paused', 'c-delayed']) {
    assert.equal(row(id).status, 'cancelled');
    assert.equal(row(id).cancellationReason, BEFORE_RECONNECTION);
  }
  assert.deepEqual(await submit(next, fresh), { sent: true });
  assert.equal(await submit(next, fresh), null, 'the send grant is single use');
  assert.equal((await ack(fresh)).body.sent, true);
  assert.equal((await ack(fresh)).body.alreadyAcknowledged, true);
  assert.equal(row('d-new').status, 'sent');
  assert.equal(await poll(), null);
  assert.deepEqual(submissions, ['d-new']);
});
