'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { BOOKING_ERROR_CODES, BookingAuthorityError } = require('./bookingAuthorityCore');
const { buildCapacityLocks, buildWorkOrders } = require('./bookingAuthoritySchedulingProvider');
const { endTimeFromDuration, endTimeFromOccupiedSlots } = require('./bookingCapacityAvailability');
const { projectHistory } = require('./bookingScheduleHistory');
const { createOperationalMoveAuthority } = require('./bookingOperationalMove');
const { TransactionalFirestore } = require('./test-support/transactionalFirestore');

const date = '2026-12-19';
const created = '2026-12-17T18:00:00.000Z';
const actor = { id: 'scheduler', name: 'Office', source: 'office-scheduling' };
const hold = 'temporary_hold';

function fixture(a = {}, b = {}, { fillVan3 = false } = {}) {
  const seed = {};
  for (const van of [3, 4, 5]) {
    const id = `VAN-${van}`;
    seed[`vans/${id}`] = { id, name: `Van ${van}`, active: true, responsibleStaffId: `driver-${id}`, regularHelperId: `helper-${id}` };
    for (const staffId of [`driver-${id}`, `helper-${id}`]) {
      seed[`staffProfiles/${staffId}`] = { id: staffId, active: true, availability: 'Disponible', canDriveVan: true };
    }
  }

  // Use the booking provider's real Work Order projection and capacity keys.
  function booking(id, { vanId = 'VAN-3', time, durationMinutes = 60, slots = Math.ceil(durationMinutes / 60), status = 'confirmed' }) {
    const customer = { id: 'customer-' + id, whatsapp: 'synthetic-' + id };
    const property = { id: 'property-' + id };
    const endTime = endTimeFromDuration(time, durationMinutes);
    const driverStaffId = 'driver-' + vanId, helperStaffId = 'helper-' + vanId;
    const assignment = { vanId, time, endTime, durationMinutes, quantity: 1, slots, role: 'primary',
      driverStaffId, helperStaffId, technicianIds: [driverStaffId, helperStaffId] };
    const option = { date, time, endTime, assignments: [assignment] };
    const locks = buildCapacityLocks(option);
    const lastSpotEnd = endTimeFromOccupiedSlots(locks.map(lock => lock.slot));
    assignment.capacityEndTime = endTime > lastSpotEnd ? endTime : lastSpotEnd;
    const appointment = {
      id, appointmentId: id, status, customerId: customer.id, propertyId: property.id, date,
      primaryVanId: vanId, startTime: time, endTime, capacityEndTime: assignment.capacityEndTime,
      assignments: [assignment], capacityLockIds: locks.map(lock => lock.id),
      createdBy: 'original-operator', updatedAtIso: created, lifecycleHistory: [{ id: 'old-' + id }],
      ...(status === hold ? { heldAtIso: created, holdPolicy: 'manual-confirm-or-cancel' } : { confirmedAtIso: created }),
    };
    const [order] = buildWorkOrders({ appointment, option, request: { workLines: [{ presetId: 'standard_service', quantity: 1 }] },
      customer, property, now: new Date(created) });
    seed['appointments/' + id] = { ...appointment, workOrderIds: [order.id] };
    seed['workOrders/' + order.id] = order;
    for (const lock of locks) seed['bookingCapacityLocks/' + lock.id] = { ...lock, appointmentId: id, active: true };
    return { appointmentId: id, vanId, time, status, slots, durationMinutes, updatedAt: order.updatedAt };
  }
  const first = booking('A', { time: '08:30', ...a });
  const second = booking('B', { time: '10:30', ...b });
  if (fillVan3) {
    for (const time of ['09:30', '13:30', '14:30', '15:30']) booking('other-' + time, { time });
  }
  const db = new TransactionalFirestore(seed);
  const authority = createOperationalMoveAuthority({ db, clock: () => new Date('2026-12-18T15:00:00Z'), serverTimestamp: () => 'server' });
  const input = { first, second, actor, confirmed: true, requestedDate: date, requestId: 'swap-test-1' };
  return { db, authority, input, seed };
}

function assertSwapped({ db, input, seed }, crews = {}) {
  assert.equal(db.revision, 1, 'both appointments, locks, orders, history and receipt commit together');
  for (const [from, to] of [[input.first, input.second], [input.second, input.first]]) {
    const id = from.appointmentId;
    const path = 'appointments/' + id;
    const before = seed[path], after = db.read(path), target = seed['appointments/' + to.appointmentId];
    for (const key of ['id', 'appointmentId', 'customerId', 'propertyId', 'status', 'date', 'createdBy',
      'workOrderIds', 'heldAtIso', 'holdPolicy', 'confirmedAtIso']) assert.deepEqual(after[key], before[key], key);
    for (const key of ['primaryVanId', 'startTime', 'endTime', 'capacityEndTime', 'capacityLockIds']) {
      assert.deepEqual(after[key], target[key], key);
    }
    for (const lockId of target.capacityLockIds) {
      const lock = db.read('bookingCapacityLocks/' + lockId);
      assert.equal(lock.active, true);
      assert.equal(lock.appointmentId, id);
    }
    const crew = crews[to.vanId] || target.assignments[0].technicianIds;
    const [assignment] = after.assignments;
    assert.deepEqual([assignment.vanId, assignment.time, assignment.endTime, assignment.technicianIds],
      [to.vanId, to.time, target.endTime, crew]);
    const orderPath = 'workOrders/' + before.workOrderIds[0];
    const order = db.read(orderPath);
    for (const key of ['id', 'appointmentId', 'clientId', 'propertyId', 'status', 'appointmentWorkItems',
      'notificationRecipients', 'whatsappNotificationsEnabled', 'confirmedAt', 'heldAt']) {
      assert.deepEqual(order[key], seed[orderPath][key], key);
    }
    assert.deepEqual([order.vanId, order.time, order.appointmentEndTime, order.appointmentCapacityEndTime, order.technicianIds],
      [to.vanId, to.time, target.endTime, target.capacityEndTime, crew]);
    assert.equal(after.lifecycleHistory.length, 2);
    assert.deepEqual(after.lifecycleHistory[0], before.lifecycleHistory[0]);
    const event = after.lifecycleHistory[1];
    assert.equal(projectHistory(id, after).events.at(-1).id, event.id);
    assert.equal(after.rescheduledAtIso, event.at);
    assert.equal(order.whatsappNotificationsEnabled, from.status === 'confirmed');
    assert.equal(event.actorId, actor.id);
    assert.equal(event.swapRequestId, input.requestId);
    assert.equal(event.swapWithAppointmentId, to.appointmentId);
    assert.deepEqual([event.from.primaryVanId, event.from.primaryStart, event.to.primaryVanId, event.to.primaryStart],
      [from.vanId, from.time, to.vanId, to.time]);
    const followUp = from.status === 'confirmed' && from.time !== to.time;
    assert.equal(event.customerNotificationRecommended, followUp);
    assert.equal(after.customerNotificationRecommended, followUp);
  }
  const added = [...db.store.keys()].filter(path => !Object.hasOwn(seed, path));
  assert.equal(added.length, 1);
  assert.match(added[0], /^bookingIdempotency\//);
}

test('Van 3 swaps 08:30 confirmed and 10:30 temporary hold in place, in either direction', async () => {
  for (const reverse of [false, true]) {
    const f = fixture({}, { status: hold }, { fillVan3: true });
    const { authority, input } = f;
    if (reverse) [input.first, input.second] = [input.second, input.first];
    const result = await authority.swapAppointments(input);
    assert.equal(result.success, true);
    assert.equal(result.replayed, false);
    assert.deepEqual([...result.appointmentIds].sort(), ['A', 'B']);
    assert.equal(result.customerNotificationRecommended, true);
    assertSwapped(f);
    assert.deepEqual(f.db.read('workOrders/WO-other-09:30-1'), f.seed['workOrders/WO-other-09:30-1']);
  }
});

test('Van 4 at 08:30 swaps with Van 3 at 09:30 using the destination daily crew including a third member', async () => {
  const f = fixture({ vanId: 'VAN-4' }, { time: '09:30' });
  const crew = ['replacement', 'helper-VAN-3', 'extra'];
  for (const id of ['replacement', 'extra']) {
    f.seed['staffProfiles/' + id] = { id, active: true, canDriveVan: true };
    f.db.store.set('staffProfiles/' + id, f.seed['staffProfiles/' + id]);
  }
  const path = 'dailyVanAssignments/override';
  f.seed[path] = { date, vanId: 'VAN-3', driverStaffId: crew[0], helperStaffId: crew[1], additionalHelperStaffId: crew[2] };
  f.db.store.set(path, f.seed[path]);
  await f.authority.swapAppointments(f.input);
  assertSwapped(f, { 'VAN-3': crew });
});

test('equal multi-slot work transfers every owned spot, including across lunch, on a dynamically added van', async () => {
  const f = fixture({ time: '10:30', durationMinutes: 120 }, { time: '13:30', vanId: 'VAN-5', durationMinutes: 120 });
  await f.authority.swapAppointments(f.input);
  assertSwapped(f);
});

test('short jobs retain their actual end time and the full reserved hour separately', async () => {
  const f = fixture({ durationMinutes: 45 }, { durationMinutes: 45, status: hold });
  await f.authority.swapAppointments(f.input);
  assertSwapped(f);
  assert.equal(f.db.read('appointments/B').endTime, '09:15');
  assert.equal(f.db.read('appointments/B').capacityEndTime, '09:30');
});

test('same-time van swaps and two temporary holds do not recommend customer follow-up', async () => {
  for (const f of [fixture({}, { time: '08:30', vanId: 'VAN-4' }), fixture({ status: hold }, { status: hold })]) {
    const result = await f.authority.swapAppointments(f.input);
    assert.equal(result.customerNotificationRecommended, false);
    assertSwapped(f);
  }
});

test('simultaneous duplicate requests and later retries never reverse a swap or duplicate audit history', async () => {
  const f = fixture({}, { status: hold });
  const { authority, db, input } = f;
  const results = await Promise.all([authority.swapAppointments(input), authority.swapAppointments(input)]);
  assert.deepEqual(results.map(result => result.replayed).sort(), [false, true]);
  assert.ok(db.retries > 0);
  assert.equal((await authority.swapAppointments(input)).replayed, true);
  await assert.rejects(authority.swapAppointments({ ...input, second: { ...input.second, time: '09:30' } }),
    { code: BOOKING_ERROR_CODES.IDEMPOTENCY_CONFLICT });
  assertSwapped(f);
});

test('failed second write leaves no half swap or receipt and permits a clean retry', async () => {
  const f = fixture({}, { status: hold });
  const { authority, db, input } = f;
  const before = structuredClone(db.store);
  const run = db.runTransaction.bind(db);
  db.runTransaction = fn => run(tx => fn({ ...tx, set(ref, ...args) {
    if (ref.path === 'appointments/B') throw new Error('Simulated failure on second appointment');
    return tx.set(ref, ...args);
  } }));
  await assert.rejects(authority.swapAppointments(input), /Simulated failure on second appointment/);
  assert.deepEqual(db.store, before);
  db.runTransaction = run;
  assert.equal((await authority.swapAppointments(input)).replayed, false);
  assertSwapped(f);
});

test('two operators acting on the same snapshots cannot exchange appointments twice', async () => {
  const f = fixture({}, { vanId: 'VAN-4' });
  const { authority, db, input } = f;
  const results = await Promise.allSettled([authority.swapAppointments(input),
    authority.swapAppointments({ ...input, requestId: 'swap-test-2', actor: { ...actor, id: 'other' } })]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.ok(results.find(result => result.status === 'rejected').reason instanceof BookingAuthorityError);
  assert.ok(db.retries > 0);
  const winner = results[0].status === 'fulfilled' ? actor.id : 'other';
  for (const id of ['A', 'B']) assert.equal(db.read('appointments/' + id).lifecycleHistory.at(-1).actorId, winner);
  assert.equal(db.revision, 1);
});

async function unchangedOnRejection(db, action) {
  const before = structuredClone(db.store);
  await assert.rejects(action, BookingAuthorityError);
  assert.equal(db.revision, 0);
  assert.deepEqual(db.store, before);
}

for (const [name, change] of Object.entries({
  'invalid document path': ({ input }) => { input.second.appointmentId = 'invalid/document/path'; },
  'missing operator': ({ input }) => { delete input.actor; },
  'non-office actor': ({ input }) => { input.actor = { ...actor, source: 'field' }; },
  'missing consent': ({ input }) => { delete input.confirmed; },
  'same appointment': ({ input }) => { input.second = input.first; },
  'different date': ({ input }) => { input.requestedDate = '2026-12-21'; },
  'stale source time': ({ input }) => { input.first.time = '09:30'; },
  'stale target van': ({ input }) => { input.second.vanId = 'VAN-4'; },
  'stale status': ({ input }) => { input.second.status = hold; },
  'omitted revision of a versioned work order': ({ input }) => { delete input.second.updatedAt; },
  'updated work order': ({ db }) => { db.store.get('workOrders/WO-B-1').updatedAt = '2026-12-18T12:00:00Z'; },
  'forged duration': ({ input }) => { input.second.durationMinutes = 30; },
  'forged slot count': ({ input }) => { input.first.slots = 2; },
  'cancelled appointment': ({ db }) => { db.store.get('appointments/A').status = 'cancelled'; },
  'Field visit': ({ db }) => { db.store.set('workVisits/visit', { workOrderId: 'WO-B-1', status: 'in_progress' }); },
  'project assignment': ({ db }) => { db.store.get('appointments/B').projectId = 'project'; },
  'prior overtime': ({ db }) => { db.store.get('workOrders/WO-B-1').operationalMoveOvertime = { accepted: true }; },
  'completed work': ({ db }) => { db.store.get('workOrders/WO-B-1').status = 'Completada'; },
  'started work': ({ db }) => { db.store.get('workOrders/WO-A-1').actualStartedAt = created; },
  'partial outcome': ({ db }) => { db.store.get('appointments/B').executionOutcome = { status: 'partial' }; },
  'stale assignment end': ({ db }) => { db.store.get('appointments/B').assignments[0].endTime = '11:00'; },
  'stale Work Order end': ({ db }) => { db.store.get('workOrders/WO-A-1').appointmentEndTime = '10:30'; },
  'stale capacity end': ({ db }) => { db.store.get('appointments/A').capacityEndTime = '10:30'; },
  'mismatched duration records': ({ db }) => { db.store.get('appointments/B').assignments[0].durationMinutes = 45; },
  'mismatched customer': ({ db }) => { db.store.get('workOrders/WO-A-1').clientId = 'another-customer'; },
  'unlinked order': ({ db }) => { db.store.get('appointments/B').workOrderIds = ['obsolete']; },
  'support role on the only order': ({ db }) => { db.store.get('workOrders/WO-A-1').appointmentAssignmentRole = 'SUPPORT'; },
  'support role on the only assignment': ({ db }) => { db.store.get('appointments/B').assignments[0].role = 'Support'; },
  'support assignment': ({ db }) => { db.store.get('appointments/B').assignments.push({ vanId: 'VAN-4', role: 'support' }); },
  'extra support order': ({ db, seed }) => { db.store.set('workOrders/support', { ...seed['workOrders/WO-A-1'], id: 'support', vanId: 'VAN-4', appointmentAssignmentRole: 'support' }); },
  'van maintenance': ({ db }) => { db.store.get('vans/VAN-3').status = 'Mantenimiento'; },
  'absent driver': ({ db }) => { db.store.set('staffAbsences/away', { staffId: 'driver-VAN-3', fromDate: date, toDate: date }); },
  'company closure': ({ db }) => { db.store.set('calendarClosures/day', { date }); },
  'changed shift': ({ db }) => { db.store.set('vanHalfDaySchedules/shift', {
    vanId: 'VAN-3', weekday: 6, active: true, workdayStart: '08:00', workdayEnd: '10:30', scheduleEffectiveFrom: date,
  }); },
  'third booking': ({ db, seed }) => { db.store.set('workOrders/third', { ...seed['workOrders/WO-B-1'], id: 'third', appointmentId: 'C' }); },
  'internal block': ({ db }) => { db.store.get('bookingCapacityLocks/' + db.read('appointments/B').capacityLockIds[0]).kind = 'internal'; },
  'missing lock': ({ db }) => { db.store.delete('bookingCapacityLocks/' + db.read('appointments/A').capacityLockIds[0]); },
  'changed lock owner': ({ db }) => { db.store.get('bookingCapacityLocks/' + db.read('appointments/B').capacityLockIds[0]).appointmentId = 'C'; },
})) {
  test('swap fails without a partial change on ' + name, async () => {
    const f = fixture();
    change(f);
    await unchangedOnRejection(f.db, () => f.authority.swapAppointments(f.input));
  });
}

test('equal slots cannot hide unequal elapsed durations, or vice versa', async () => {
  for (const f of [fixture({}, { durationMinutes: 45 }), fixture({}, { slots: 2 })]) {
    await unchangedOnRejection(f.db, () => f.authority.swapAppointments(f.input));
  }
});

test('non-overlapping lock keys cannot mask two overlapping visits on one van', async () => {
  const f = fixture({ slots: 1, durationMinutes: 90 }, { time: '09:30', slots: 1, durationMinutes: 90 });
  await unchangedOnRejection(f.db, () => f.authority.swapAppointments(f.input));
});

test('ambiguous hold labels cannot enter a move or swap outside the canonical silent status', async () => {
  for (const status of ['temporary_hold', 'temporary hold', 'reserva temporal']) {
    const f = fixture({ status: hold });
    f.db.store.get('workOrders/WO-A-1').status = status;
    await unchangedOnRejection(f.db, () => f.authority.swapAppointments(f.input));
    await unchangedOnRejection(f.db, () => f.authority.moveAppointment(holdMove(f)));
  }
});

function holdMove({ input }) {
  return { appointmentId: 'A', expectedSource: input.first, actor, requestedDate: date, requestId: 'move-hold-1',
    targetVanId: 'VAN-4', requestedTime: '09:30' };
}

test('a hold moves to a free spot without confirmation, notifications or stale capacity', async () => {
  const f = fixture({ status: hold });
  const { authority, db, seed } = f;
  const request = holdMove(f);
  const result = await authority.moveAppointment(request);
  assert.equal(result.success, true);
  assert.equal(result.customerNotificationRecommended, false);
  assert.equal((await authority.moveAppointment(request)).replayed, true);
  assert.equal(db.revision, 1);
  const appointment = db.read('appointments/A'), order = db.read('workOrders/WO-A-1');
  assert.equal(appointment.status, hold);
  assert.equal(appointment.holdPolicy, 'manual-confirm-or-cancel');
  assert.equal(appointment.heldAtIso, created);
  assert.equal(appointment.confirmedAtIso, undefined);
  assert.equal(appointment.lifecycleHistory.at(-1).customerNotificationRecommended, false);
  assert.equal(order.status, 'Reserva temporal');
  assert.equal(order.whatsappNotificationsEnabled, false);
  assert.deepEqual(order.notificationRecipients, []);
  assert.deepEqual([order.vanId, order.time, order.appointmentEndTime], ['VAN-4', '09:30', '10:30']);
  assert.equal(db.read('bookingCapacityLocks/' + seed['appointments/A'].capacityLockIds[0]).active, false);
  assert.equal(db.read('bookingCapacityLocks/' + appointment.capacityLockIds[0]).appointmentId, 'A');
  assert.deepEqual(db.read('appointments/B'), seed['appointments/B']);
  assert.ok(![...db.store.keys()].some(path => path.startsWith('whatsappOutboundQueue/')));
});

test('a former support assignment cancelled by an earlier edit is preserved but does not block the remaining hold', async () => {
  const f = fixture({ status: hold });
  const oldSupport = { ...f.seed['workOrders/WO-A-1'], id: 'WO-A-2', appointmentAssignmentRole: 'support',
    vanId: 'VAN-4', time: '09:30', status: 'Cancelada', replacedByDetailsEdit: true };
  f.db.store.set('workOrders/WO-A-2', structuredClone(oldSupport));
  await f.authority.moveAppointment(holdMove(f));
  assert.equal(f.db.read('appointments/A').primaryVanId, 'VAN-4');
  assert.deepEqual(f.db.read('workOrders/WO-A-2'), oldSupport);
});

test('a simultaneous move and swap involving the same hold cannot both commit', async () => {
  const f = fixture({ status: hold });
  const { db, authority, input, seed } = f;
  const [move, swap] = await Promise.allSettled([authority.moveAppointment(holdMove(f)), authority.swapAppointments(input)]);
  assert.equal(db.revision, 1);
  assert.ok(db.retries > 0);
  if (swap.status === 'fulfilled') {
    assert.ok(move.reason instanceof BookingAuthorityError);
    assertSwapped(f);
  } else {
    assert.ok(swap.reason instanceof BookingAuthorityError);
    assert.equal(move.status, 'fulfilled');
    assert.deepEqual(db.read('appointments/B'), seed['appointments/B']);
    assert.equal(db.read('appointments/A').primaryVanId, 'VAN-4');
    assert.equal(db.read('appointments/A').status, hold);
  }
});

test('moving a hold refuses a stale source, a destination booked since rendering, or an internal block', async () => {
  for (const scenario of ['confirmed', 'booked', 'blocked']) {
    const f = fixture({ status: hold });
    const request = holdMove(f);
    if (scenario === 'confirmed') {
      f.db.store.get('appointments/A').status = 'confirmed';
      f.db.store.get('workOrders/WO-A-1').status = 'Confirmada';
    }
    if (scenario === 'booked') Object.assign(request, { targetVanId: 'VAN-3', requestedTime: '10:30' });
    if (scenario === 'blocked') {
      const [lock] = buildCapacityLocks({ date, assignments: [{ vanId: 'VAN-4', time: '09:30', slots: 1, durationMinutes: 60 }] });
      f.db.store.set('bookingCapacityLocks/' + lock.id, { ...lock, kind: 'internal', active: true });
    }
    await unchangedOnRejection(f.db, () => f.authority.moveAppointment(request));
  }
});

test('a claim-only legacy project blocks both a swap and a free hold move', async () => {
  const f = fixture({ status: hold });
  f.db.store.set('projectBookingClaims/A', { appointmentId: 'A', projectId: 'published' });
  await unchangedOnRejection(f.db, () => f.authority.swapAppointments(f.input));
  await unchangedOnRejection(f.db, () => f.authority.moveAppointment(holdMove(f)));
});

test('previous dates in Aruba cannot be exchanged or moved as holds', async () => {
  const f = fixture({ status: hold });
  const authority = createOperationalMoveAuthority({ db: f.db, clock: () => new Date('2026-12-20T04:01:00Z') });
  await unchangedOnRejection(f.db, () => authority.swapAppointments(f.input));
  await unchangedOnRejection(f.db, () => authority.moveAppointment(holdMove(f)));
});

test('Work Order revisions use the same timestamp precision as the live REST board', () => {
  const { Timestamp } = require('firebase-admin/firestore');
  const { checkSource } = require('./bookingOperationalPlacement');
  const { input, seed } = fixture();
  const appointment = seed['appointments/A'];
  const order = seed['workOrders/WO-A-1'];
  for (const [nanos, suffix] of [[0, ''], [123000000, '.123'], [123456000, '.123456'], [123456789, '.123456789']]) {
    order.updatedAt = new Timestamp(Date.parse(created) / 1000, nanos);
    const expected = { ...input.first, updatedAt: '2026-12-17T18:00:00' + suffix + 'Z' };
    const source = { id: 'A', appointment, assignment: appointment.assignments[0], currentOrders: [order], slotCount: 1, durationMinutes: 60 };
    assert.equal(checkSource({ ...source, expected }), order);
    assert.throws(() => checkSource({ ...source, expected: { ...expected, updatedAt: '2026-12-17T18:00:00.123456788Z' } }), BookingAuthorityError);
  }
});
