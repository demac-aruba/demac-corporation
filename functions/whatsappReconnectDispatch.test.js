'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveBookingChangeAudience } = require('./bookingChangeRecipients');
const { ReferenceDb } = require('./test-support/referenceDb.cjs');
const { gateway } = require('./test-support/wacliGateway.cjs');
const { BEFORE_RECONNECTION, UNCERTAIN_DELIVERY, SUPERSEDED_APPOINTMENT } = require('./whatsappReconnectDispatch');

const CUTOFF = Date.parse('2026-12-07T09:00:00-04:00');
const queue = 'whatsappOutboundQueue/';
const gate = 'whatsappReconnectControl/dispatch';
const bridge = { bridgeId: 'synthetic-bridge', dispatchProtocol: 1 };
function setup() {
  const db = new ReferenceDb();
  const { call } = gateway(db);
  const policy = { paused: false, effectiveFrom: new Date(CUTOFF), generation: 'synthetic-session-2' };
  db.records.set(gate, policy);
  function enqueue(id, created, overrides = {}, stored = created) {
    db.records.set(queue + id, {
      provider: 'wacli', status: 'queued', type: 'text', to: 'synthetic@g.us', text: id,
      createdAt: new Date(created).toISOString(), ...overrides,
    });
    db.createTimes.set(queue + id, new Date(stored));
  }
  return {
    db, policy, enqueue, get: id => db.records.get(queue + id), call,
    poll: async (request = bridge) => (await call('wacliOutboundPoll', request)).body.command,
    authorize: async (command, extra = {}) => (await call('wacliOutboundPoll', {
      ...bridge, action: 'authorizeSend', queueId: command.queueId, claimToken: command.claimToken,
      dispatchGeneration: command.dispatchGeneration, ...extra,
    })).body.authorized,
    ack: async (command, sent = true, extra = {}) => call('wacliOutboundAck', {
      queueId: command.queueId, claimToken: command.claimToken, sent, messageId: 'synthetic-' + command.queueId, ...extra,
    }),
  };
}

const revision = new Date(CUTOFF + 2000).toISOString();
const currentOrder = { appointmentId: 'demo-appointment', clientId: 'customer', status: 'Confirmada',
  propertyId: 'site', appointmentAssignmentRole: 'primary', date: '2098-12-19', time: '10:30', vanId: 'VAN-3',
  lastOfficeTimeChangedAtIso: revision, lastOfficeTimeChangeId: 'move-1' };
const notice = { notificationType: 'appointment-schedule-change', appointmentId: 'demo-appointment',
  clientId: 'customer', workOrderId: 'order', recipientId: 'client-customer', to: '12025550101',
  appointmentDate: '2098-12-19', appointmentTime: '10:30', appointmentStatus: 'confirmed',
  lastOfficeTimeChangedAtIso: revision, scheduleChangeId: 'move-1', sourceOccurredAtMs: CUTOFF + 2100 };

async function selectedNotice(db, status = 'confirmed', order = currentOrder) {
  const appointment = { appointmentId: order.appointmentId, date: order.date, startTime: order.time,
    customerId: order.clientId, propertyId: order.propertyId, status, workOrderIds: ['order'] };
  db.records.set('appointments/demo-appointment', appointment);
  db.records.set('clients/customer', { name: 'Synthetic', phone: notice.to });
  db.records.set('properties/site', { clientId: 'customer' });
  const { recipients } = await db.runTransaction(transaction => resolveBookingChangeAudience({
    db, transaction, appointment, order: { ...order, id: 'order' },
  }));
  return { ...notice, appointmentStatus: status, appointmentDate: order.date, recipientRevision: recipients[0].recipientKey };
}

test('a reassigned phone between claim and transport and an expired appointment both prevent delivery', async () => {
  const { db, enqueue, get, poll, authorize } = setup();
  const expired = { ...currentOrder, date: '2020-12-01' };
  db.records.set('workOrders/order', expired);
  enqueue('expired', CUTOFF + 2100, await selectedNotice(db, 'confirmed', expired));
  assert.equal(await poll(), null);
  assert.equal(get('expired').cancellationReason, SUPERSEDED_APPOINTMENT);
  db.records.set('workOrders/order', currentOrder);
  enqueue('current', CUTOFF + 2200, await selectedNotice(db));
  const pending = await poll();
  assert.equal(pending.queueId, 'current');
  db.records.set('clients/customer', { name: 'Synthetic', phone: '12025550109' });
  assert.equal(await authorize(pending), false);
  assert.equal(get('current').cancellationReason, SUPERSEDED_APPOINTMENT);
});

test('a schedule notice survives a van-only change, but obsolete dates, revisions and cancellations are never claimed', async () => {
  const { db, enqueue, get, poll, authorize, ack } = setup();
  db.records.set('workOrders/order', { ...currentOrder, vanId: 'VAN-4', lastOfficeScheduleChangeId: 'move-2' });
  db.records.set('workOrders/cancelled', { ...currentOrder, status: 'Cancelada' });
  db.records.set('workOrders/support', { ...currentOrder, appointmentAssignmentRole: 'support' });
  db.records.set('workOrders/completed', { ...currentOrder, operationalOutcomeStatus: 'completed' });
  const obsolete = [
    { appointmentTime: '08:30' }, { appointmentDate: '2026-12-18' }, { scheduleChangeId: 'older' },
    { appointmentId: 'other-appointment' }, { clientId: 'other-customer' }, { workOrderId: 'missing' },
    { workOrderId: 'cancelled' }, { appointmentStatus: 'temporary_hold' }, { scheduleChangeId: null },
    { appointmentTime: null }, { appointmentStatus: 'unknown' }, { workOrderId: 'support' }, { workOrderId: 'completed' },
  ];
  const selected = await selectedNotice(db);
  obsolete.forEach((patch, index) => enqueue('old-' + index, CUTOFF + 2100, { ...selected, ...patch }));
  enqueue('current', CUTOFF + 2200, selected);
  const command = await poll();
  assert.equal(command.queueId, 'current');
  assert.equal(await authorize(command), true);
  assert.equal((await ack(command)).statusCode, 200);
  obsolete.forEach((_patch, index) => assert.equal(get('old-' + index).cancellationReason, SUPERSEDED_APPOINTMENT));
  assert.equal(await poll(), null);
});

test('a moved hold or changed appointment invalidates an unsent claim and releases the recipient immediately', async () => {
  for (const [initial, changed] of [
    ['Reserva temporal', { status: 'Confirmada' }],
    ['Confirmada', { status: 'Cancelada' }],
    ['Confirmada', { time: '09:30' }],
    ['Confirmada', { lastOfficeTimeChangeId: 'away-and-back' }],
  ]) {
    const { db, enqueue, get, poll, authorize, ack } = setup();
    db.records.set('workOrders/order', { ...currentOrder, status: initial });
    enqueue('old', CUTOFF + 2100, await selectedNotice(db, initial === 'Confirmada' ? 'confirmed' : 'temporary_hold'));
    const pending = await poll();
    assert.equal(pending.queueId, 'old');
    db.records.set('workOrders/order', { ...currentOrder, ...changed });
    assert.equal(await authorize(pending), false);
    assert.equal(get('old').cancellationReason, SUPERSEDED_APPOINTMENT);
    assert.equal((await ack(pending, false)).body.suppressed, true);
    enqueue('next', CUTOFF + 2500, { to: notice.to });
    assert.equal((await poll()).queueId, 'next');
    Object.assign(get('old'), { status: 'queued' });
    db.records.set('workOrders/order', currentOrder);
    assert.equal(await poll(), null, 'a discarded notice cannot be revived by a retry');
    assert.equal(get('old').status, 'cancelled');
  }
});

test('old confirmations and reminders never deliver a previous time, including delayed legacy producers', async () => {
  for (const notificationType of ['appointment-confirmation', 'appointment-reminder']) {
    const { db, enqueue, get, poll, authorize } = setup();
    db.records.set('workOrders/order', currentOrder);
    enqueue('late', CUTOFF + 2100, { notificationType, workOrderId: 'order', sourceOccurredAtMs: CUTOFF + 100 });
    enqueue('previous', CUTOFF + 2200, { ...notice, notificationType, appointmentTime: '08:30' });
    enqueue('fresh', CUTOFF + 2300, { ...notice, notificationType });
    const command = await poll();
    assert.equal(command.queueId, 'fresh');
    for (const id of ['late', 'previous']) assert.equal(get(id).cancellationReason, SUPERSEDED_APPOINTMENT);
    assert.equal(await authorize(command), true);
  }
});

test('only work created at or after the confirmed watermark reaches the bridge, including late sources', async () => {
  const { db, enqueue, get, poll, authorize, ack } = setup();
  enqueue('A', CUTOFF - 3600001); // Before the outage.
  enqueue('B', CUTOFF - 1); // During the outage.
  enqueue('C', CUTOFF + 1, {}, CUTOFF - 1); // A retry rewrote createdAt.
  enqueue('D', CUTOFF + 1, { sourceOccurredAtMs: CUTOFF - 1 });
  enqueue('E', CUTOFF + 1, { sourceInboundMessageId: 'historical-id' }); // Unknown incoming age.
  enqueue('F', CUTOFF + 1, { notificationType: 'van-same-day-schedule-change', monitoringSourceVersionMs: CUTOFF - 1 });
  enqueue('G', CUTOFF + 1, { source: 'task-tracker-automation', scheduledFor: new Date(CUTOFF - 1).toISOString() });
  enqueue('H', CUTOFF + 1, { sourceOccurredAtMs: 'unknown' });
  enqueue('I', CUTOFF + 1);
  db.createTimes.delete(queue + 'I');
  enqueue('J', CUTOFF + 1, { createdAt: 'not a timestamp' });
  enqueue('G-old-reminder', CUTOFF + 1, { notificationType: 'appointment-reminder' });
  enqueue('G-old-farewell', CUTOFF + 1, { notificationType: 'van-daily-end-of-day' });
  enqueue('wa-old-live-tab', CUTOFF + 1, { conversationId: 'synthetic', createdByUserId: 'office-1' });
  enqueue('K', CUTOFF, { sourceOccurredAtMs: CUTOFF });
  enqueue('L', CUTOFF + 1, { dependsOnQueueId: 'D' });
  const first = await poll();
  assert.equal(first.queueId, 'K');
  assert.equal(await authorize(first), true);
  assert.equal((await ack(first)).statusCode, 200);
  const second = await poll();
  assert.equal(second.queueId, 'L');
  assert.equal(await authorize(second), true);
  assert.equal((await ack(second)).statusCode, 200);
  assert.equal(await poll(), null);
  for (const id of [...'ABCDEFGHIJ', 'G-old-reminder', 'G-old-farewell', 'wa-old-live-tab']) {
    assert.equal(get(id).status, 'cancelled', id);
    assert.equal(get(id).cancellationReason, BEFORE_RECONNECTION, id);
  }
});

test('a queue write in the same millisecond as reconnection still respects Firestore commit order', async () => {
  const { Timestamp } = require('firebase-admin/firestore');
  const { db, policy, enqueue, get, poll } = setup();
  const ts = micros => new Timestamp(CUTOFF / 1000, micros * 1000);
  db.records.set(gate, { ...policy, effectiveFrom: ts(500) });
  enqueue('before', CUTOFF, { createdAt: ts(900), sourceOccurredAtMs: CUTOFF + 0.9 });
  db.createTimes.set(queue + 'before', ts(499));
  enqueue('new', CUTOFF, { createdAt: ts(501), sourceOccurredAtMs: CUTOFF + 0.501 });
  db.createTimes.set(queue + 'new', ts(501));
  assert.equal((await poll()).queueId, 'new');
  assert.equal(get('before').cancellationReason, BEFORE_RECONNECTION);
});

test('bounded suppression progresses through more than a page of historical commands', async () => {
  const { enqueue, get, poll } = setup();
  for (let i = 0; i < 65; ++i) enqueue('OLD-' + i.toString().padStart(3, '0'), CUTOFF - i - 1);
  enqueue('ZZ-NEW', CUTOFF + 1);
  let command;
  for (let count = 0; !command && count < 5; ++count) command = await poll();
  assert.equal(command?.queueId, 'ZZ-NEW');
  for (let i = 0; i < 65; ++i) assert.equal(get('OLD-' + i.toString().padStart(3, '0')).status, 'cancelled');
});

test('control and ownership are checked again after claim, immediately before transport', async () => {
  const { db, enqueue, poll, authorize, ack, get, policy } = setup();
  enqueue('A', CUTOFF + 100);
  assert.equal(await poll({ bridgeId: bridge.bridgeId }), null);
  db.records.set(gate, { paused: false });
  assert.equal(await poll(), null);
  db.records.set(gate, policy);
  const first = await poll();
  assert.equal(await authorize(first, { bridgeId: 'different-bridge' }), false);
  assert.equal(await authorize(first, { dispatchGeneration: 'old' }), false);
  assert.equal((await ack(first)).statusCode, 409, 'No success ACK before the send permit');
  db.records.set(gate, { ...policy, paused: true });
  assert.equal(await authorize(first), false);
  assert.equal(await poll(), null);
  db.records.set(gate, { ...policy, generation: 'new', effectiveFrom: new Date(CUTOFF + 101) });
  assert.equal(await authorize(first), false);
  assert.equal(await poll(), null, 'An existing active lease is discarded after a reconnection');
  assert.equal(get('A').status, 'cancelled');
  assert.equal(get('A').suppressedClaimToken, first.claimToken);
});

test('a consumed permit is one-use and a crash or ambiguous result cannot resubmit the same delivery', async () => {
  for (const scenario of ['expired', 'requeued', 'unknownAck', 'negativeAck']) {
    const { enqueue, poll, authorize, ack, get } = setup();
    enqueue('A', CUTOFF + 1);
    const command = await poll();
    assert.equal(await authorize(command), true);
    assert.equal(await authorize(command), false);
    if (scenario === 'expired') get('A').leaseUntil = new Date(0);
    else if (scenario === 'requeued') Object.assign(get('A'), { status: 'queued', claimToken: null, leaseUntil: null });
    else assert.equal((await ack(command, false, { outcomeUnknown: scenario === 'unknownAck' })).statusCode, 200);
    assert.equal(await poll(), null);
    assert.equal(get('A').status, 'cancelled');
    assert.equal(get('A').cancellationReason, UNCERTAIN_DELIVERY);
    get('A').status = 'queued'; // Legacy/manual retry of a tombstone cannot revive it.
    assert.equal(await poll(), null);
    assert.equal((await ack(command)).statusCode, 200);
    assert.equal((await ack(command)).body.alreadyAcknowledged, true);
    assert.equal(get('A').lateTransportAck.sent, true);
    assert.equal(get('A').status, 'cancelled');
  }
});

test('a late ACK for a discarded partially delivered bundle never advances remaining parts', async () => {
  const { db, enqueue, policy, poll, get, authorize, ack } = setup();
  enqueue('A', CUTOFF + 1, { type: 'booking-reference-bundle', messages: [{ text: 'P1' }, { text: 'P2' }, { text: 'P3' }], messageIndex: 0 });
  const first = await poll();
  assert.equal(await authorize(first), true);
  assert.equal((await ack(first)).statusCode, 200);
  assert.equal(get('A').messageIndex, 1);
  const next = await poll();
  assert.equal(await authorize(next), true);
  db.records.set(gate, { ...policy, generation: 'new', effectiveFrom: new Date(CUTOFF + 2) });
  enqueue('B', CUTOFF + 3, { dependsOnQueueId: 'A' });
  const fresh = await poll();
  assert.equal(fresh.queueId, 'B', 'Released reservation and predecessor allow fresh work');
  assert.equal((await ack(next)).body.suppressed, true);
  assert.equal((await ack(next)).body.alreadyAcknowledged, true);
  assert.equal(get('A').status, 'cancelled');
  assert.equal(get('A').messageIndex, 1);
  assert.equal(await authorize(fresh), true);
  assert.equal((await ack(fresh)).statusCode, 200);
  assert.equal(await poll(), null);
});
