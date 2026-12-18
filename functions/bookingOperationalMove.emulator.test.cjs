const assert = require('node:assert/strict');
const { test, beforeEach, after } = require('node:test');
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { PROJECT, assertIsolated, resetSynthetic } = require('./test-support/manualMoveSynthetic.cjs');
const { createOperationalMoveAuthority } = require('./bookingOperationalMove');
const { createAfterHoursAuthority } = require('./bookingAfterHours');
const { createOfficeBookingAuthorityFacade } = require('./officeBookingAuthorityFacade');
const { candidateAvailability, assignmentCapacityInterval } = require('./bookingCapacityAvailability');
const { createBookingAuthority } = require('./bookingAuthorityFirestore');
const { createSchedulingProvider } = require('./bookingAuthoritySchedulingProvider');
const { arubaDateParts, REGULAR_SLOTS } = require('./bookingSchedulingPrimitives');
const { BOOKING_ERROR_CODES } = require('./bookingAuthorityCore');
assertIsolated();
const app = initializeApp({ projectId: PROJECT });
const db = getFirestore(app);
const date = arubaDateParts(new Date()).date;
const authority = createOperationalMoveAuthority({ db });
const afterHours = createAfterHoursAuthority({ db });
const facade = createOfficeBookingAuthorityFacade({ db, verifyIdToken: async (token) => {
  if (!['demo-office', 'demo-technician'].includes(token)) throw new Error('Invalid demo token');
  return { uid: token };
} });
const input = (requestId = 'emulator-move-001') => ({ appointmentId: 'DEMO-APT', requestId, requestedDate: date, requestedTime: '14:30', targetVanId: 'VAN-2', actor: { id: 'demo-office', source: 'office-scheduling' } });
const get = async (path) => (await db.doc(path).get()).data();
async function prepared(request = input()) {
  const { proposal } = await authority.prepareMove(request);
  return { ...request, overtimeConsent: { accepted: true, confirmationToken: proposal.confirmationToken } };
}
async function snapshot() {
  const result = {};
  for (const collection of ['appointments', 'workOrders', 'bookingCapacityLocks', 'bookingIdempotency', 'employeeTimesheets', 'whatsappOutboundQueue']) result[collection] = (await db.collection(collection).orderBy('__name__').get()).docs.map((doc) => ({ id: doc.id, ...doc.data() }));
  return result;
}
beforeEach(() => resetSynthetic(db, date));
after(() => deleteApp(app));

test('real Firestore preparation is read only; commit persists the complete move and actual payroll stays untouched', async () => {
  const before = await snapshot();
  const request = await prepared();
  assert.deepEqual(await snapshot(), before);
  await authority.moveAppointment(request);
  const appointment = await get('appointments/DEMO-APT');
  assert.equal(appointment.endTime, '17:30');
  assert.equal(appointment.capacityLockIds.length, 3);
  assert.equal(appointment.lifecycleHistory.length, 1);
  assert.equal((await get('workOrders/DEMO-WO')).scheduledSlots, 3);
  assert.equal((await db.collection('employeeTimesheets').get()).size, 0);
  assert.equal((await db.collection('whatsappOutboundQueue').get()).size, 0);
  assert.equal((await authority.moveAppointment(request)).replayed, true);
});

test('simultaneous duplicate submissions commit one lifecycle event and one receipt', async () => {
  const request = await prepared();
  const results = await Promise.all([authority.moveAppointment(request), authority.moveAppointment(request)]);
  assert.equal(results.filter((result) => !result.replayed).length, 1);
  assert.equal((await get('appointments/DEMO-APT')).lifecycleHistory.length, 1);
  assert.equal((await db.collection('bookingIdempotency').get()).size, 1);
});

test('two appointments racing for the same destination have one winner and preserve the loser', async () => {
  const second = { ...await get('appointments/DEMO-APT'), appointmentId: 'DEMO-APT-2', primaryVanId: 'VAN-3', workOrderIds: ['DEMO-WO-2'], capacityLockIds: [], assignments: [{ vanId: 'VAN-3', time: '08:30', endTime: '11:30', slots: 3, quantity: 3, role: 'primary' }] };
  await db.doc('appointments/DEMO-APT-2').set(second);
  await db.doc('workOrders/DEMO-WO-2').set({ ...await get('workOrders/DEMO-WO'), appointmentId: 'DEMO-APT-2', vanId: 'VAN-3', technicianIds: ['DRIVER-3', 'HELPER-3'] });
  const a = await prepared();
  const b = await prepared({ ...input('emulator-move-002'), appointmentId: 'DEMO-APT-2' });
  const results = await Promise.allSettled([authority.moveAppointment(a), authority.moveAppointment(b)]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.ok(results.some((result) => result.status === 'rejected' && result.reason.code === BOOKING_ERROR_CODES.SLOT_CONFLICT));
  const loser = results[0].status === 'rejected' ? 'DEMO-APT' : 'DEMO-APT-2';
  assert.equal((await get(`appointments/${loser}`)).startTime, '08:30');
  assert.equal((await get(`appointments/${loser}`)).lifecycleHistory.length, 0);
});

test('new additional-interval blocker after preview rejects confirmation with no partial writes', async () => {
  const request = await prepared();
  await db.doc('workOrders/DEMO-CONFLICT').set({ appointmentId: 'DEMO-OTHER', date, time: '17:00', vanId: 'VAN-2', status: 'Confirmada', appointmentDurationMinutes: 60 });
  const before = await snapshot();
  await assert.rejects(() => authority.moveAppointment(request));
  assert.deepEqual(await snapshot(), before);
});

test('after-hours emergency and a bounded transfer share serialization and cannot overlap', async () => {
  const request = await prepared();
  const emergency = { requestId: 'synthetic-after-hours-race', customerId: 'DEMO-CUSTOMER', propertyId: 'DEMO-PROPERTY', presetId: 'standard_service', requestedDate: date, requestedTime: '17:00', requiredVanId: 'VAN-2', actor: { id: 'demo-office' } };
  const results = await Promise.allSettled([authority.moveAppointment(request), afterHours.createEmergency(emergency)]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1, JSON.stringify(results));
  assert.ok(results.some((result) => result.status === 'rejected' && result.reason.code === BOOKING_ERROR_CODES.SLOT_CONFLICT), JSON.stringify(results));
  if (results[0].status === 'rejected') assert.equal((await get('appointments/DEMO-APT')).startTime, '08:30');
  else assert.equal((await get('appointments/DEMO-APT')).endTime, '17:30');
});

test('existing office permission boundary rejects technicians and unauthenticated callers for prepare and confirm', async () => {
  for (const action of ['prepare_appointment_move', 'move_appointment']) {
    for (const token of ['', 'demo-technician', 'invalid']) {
      const result = await facade.handle({ method: 'POST', headers: { authorization: token ? `Bearer ${token}` : '' }, body: { action, data: { ...input(), requiredVanId: 'VAN-2' } } });
      assert.ok([401, 403].includes(result.status), JSON.stringify(result));
    }
  }
  assert.equal((await get('appointments/DEMO-APT')).startTime, '08:30');
});

test('canonical booking availability does not gain overtime capacity, and accepted ordinary tail remains blocked', async () => {
  assert.deepEqual(REGULAR_SLOTS, ['08:30', '09:30', '10:30', '13:30', '14:30', '15:30']);
  assert.equal(assignmentCapacityInterval({ time: '14:30', allocation: { slots: 3, durationMinutes: 180 }, halfDay: false }), null);
  await authority.moveAppointment(await prepared());
  const order = await get('workOrders/DEMO-WO');
  const available = candidateAvailability({ date, time: '15:30', allocation: { slots: 1, durationMinutes: 60 }, van: { id: 'VAN-2', active: true }, assignment: { driverStaffId: 'DRIVER-2', status: 'Disponible' }, data: { workOrders: [order], services: [], properties: [], vanHalfDaySchedules: [] } });
  assert.equal(available, null);
});

test('a normal Booking Authority creation racing the transfer cannot double-book the ordinary tail', async () => {
  const booking = createBookingAuthority({ db, availabilityProvider: createSchedulingProvider({ db }), clock: () => new Date(`${date}T12:00:00Z`) });
  const offerResult = await booking.checkAvailability({ request: { customerId: 'DEMO-CUSTOMER', propertyId: 'DEMO-PROPERTY', workLines: [{ id: 'line-1', presetId: 'standard_service', serviceId: 'SYNTHETIC-SERVICE', quantity: 1 }], constraints: { requestedDate: date, requestedTime: '15:30' } }, actor: { id: 'demo-office' }, context: { channel: 'office', requiredPrimaryVanId: 'VAN-2' } });
  assert.equal(offerResult.available, true, JSON.stringify(offerResult));
  const request = await prepared();
  const option = offerResult.options[0];
  const results = await Promise.allSettled([
    authority.moveAppointment(request),
    booking.createAppointment({ offerId: offerResult.offer.id, offerVersion: offerResult.offer.version, optionId: option.id, idempotencyKey: 'demo-booking-race-001', actor: { id: 'demo-office' }, context: { channel: 'office' } }),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1, JSON.stringify(results));
  assert.ok(results.some((result) => result.status === 'rejected' && [BOOKING_ERROR_CODES.SLOT_CONFLICT, BOOKING_ERROR_CODES.AVAILABILITY_CHANGED].includes(result.reason.code)), JSON.stringify(results));
  assert.equal((await db.collection('appointments').where('primaryVanId', '==', 'VAN-2').get()).size, 1);
});


async function seedRestMove(vanId = 'VAN-1') {
  await db.doc(`vanHalfDaySchedules/REST-${vanId}`).set({ active: true, vanId, weekday: new Date(`${date}T12:00:00Z`).getUTCDay(), workdayStart: '08:00', workdayEnd: '13:00' });
  const appointment = await get('appointments/DEMO-APT');
  await db.doc('appointments/DEMO-APT').update({ assignments: [{ ...appointment.assignments[0], slots: 4, quantity: 4, endTime: '12:30' }], endTime: '12:30' });
  await db.doc('workOrders/DEMO-WO').update({ scheduledSlots: 4, appointmentDurationMinutes: 240, appointmentEndTime: '12:30', airConditionerCount: 4 });
  return { ...input('rest-move-001'), targetVanId: vanId, requestedTime: '13:30' };
}

test('same-Van weekly-rest confirmation atomically swaps four slots and simultaneous retries commit once', async () => {
  const request = await seedRestMove();
  const before = await snapshot();
  const accepted = await prepared(request);
  assert.deepEqual(await snapshot(), before);
  const results = await Promise.all([authority.moveAppointment(accepted), authority.moveAppointment(accepted)]);
  assert.equal(results.filter(result => !result.replayed).length, 1);
  const appointment = await get('appointments/DEMO-APT');
  assert.equal(appointment.primaryVanId, 'VAN-1');
  assert.equal(appointment.endTime, '17:30');
  assert.equal(appointment.capacityLockIds.length, 4);
  assert.equal(appointment.lifecycleHistory.length, 1);
  assert.equal(appointment.operationalMoveOvertime.kind, 'weekly_rest_overtime');
  assert.equal((await get('workOrders/DEMO-WO')).appointmentDurationMinutes, 240);
  assert.equal((await db.collection('employeeTimesheets').get()).size, 0);
  assert.equal((await db.collection('whatsappOutboundQueue').get()).size, 0);
});

test('a weekly-rest same-Van move racing a transfer has one winner and leaves the loser unchanged', async () => {
  const request = await seedRestMove();
  const original = await get('appointments/DEMO-APT');
  await db.doc('appointments/REST-OTHER').set({ ...original, appointmentId: 'REST-OTHER', primaryVanId: 'VAN-3', workOrderIds: ['REST-OTHER-WO'], capacityLockIds: [], assignments: [{ ...original.assignments[0], vanId: 'VAN-3' }] });
  await db.doc('workOrders/REST-OTHER-WO').set({ ...await get('workOrders/DEMO-WO'), appointmentId: 'REST-OTHER', vanId: 'VAN-3', technicianIds: ['DRIVER-3', 'HELPER-3'] });
  const a = await prepared(request);
  const b = await prepared({ ...request, appointmentId: 'REST-OTHER', requestId: 'rest-move-002' });
  const results = await Promise.allSettled([authority.moveAppointment(a), authority.moveAppointment(b)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const loser = results[0].status === 'rejected' ? 'DEMO-APT' : 'REST-OTHER';
  assert.equal((await get(`appointments/${loser}`)).startTime, '08:30');
  assert.equal((await get(`appointments/${loser}`)).lifecycleHistory.length, 0);
});

const office = (action, data, token = 'demo-office') => facade.handle({
  method: 'POST', headers: { authorization: token ? 'Bearer ' + token : '' }, body: { action, data },
});

async function bookSwapPair() {
  const { addDays } = require('./bookingSchedulingPrimitives');
  const tomorrow = addDays(date, 1);
  const requestedDate = new Date(tomorrow + 'T12:00Z').getUTCDay() ? tomorrow : addDays(date, 2);
  const booking = createBookingAuthority({ db, availabilityProvider: createSchedulingProvider({ db }) });
  async function book(vanId, time, status) {
    const actor = { id: 'demo-office', source: 'office-scheduling' };
    const context = { channel: 'office', requiredPrimaryVanId: vanId };
    const result = await booking.checkAvailability({
      request: {
        customerId: 'DEMO-CUSTOMER', propertyId: 'DEMO-PROPERTY',
        workLines: [{ id: 'line-1', presetId: 'standard_service', serviceId: 'SYNTHETIC-SERVICE', quantity: 1 }],
        constraints: { requestedDate, requestedTime: time },
      },
      actor, context,
    });
    const slot = result.options.find(item => item.date === requestedDate && item.time === time && item.assignments[0].vanId === vanId);
    assert.ok(slot, 'Expected an available regular slot at ' + time);
    const created = await booking.createAppointment({
      actor, context, offerId: result.offer.id, offerVersion: result.offer.version, optionId: slot.id,
      idempotencyKey: 'demo-swap-booking-' + vanId, createMode: status,
    });
    const order = await get('workOrders/' + created.workOrderIds[0]);
    return { appointmentId: created.appointmentId, vanId, time, status, slots: order.scheduledSlots,
      durationMinutes: order.appointmentDurationMinutes, updatedAt: order.updatedAt };
  }
  return { requestId: 'demo-swap-request-001', requestedDate, confirmed: true,
    first: await book('VAN-3', '08:30', 'confirmed'), second: await book('VAN-4', '10:30', 'temporary_hold') };
}

test('Office swaps two real booking projections atomically, then confirms the hold at its new location', async () => {
  const data = await bookSwapPair();
  const before = await snapshot();
  for (const token of ['', 'invalid', 'demo-technician']) {
    const denied = await office('swap_appointments', data, token);
    assert.ok([401, 403].includes(denied.status));
  }
  assert.equal((await office('swap_appointments', { ...data, confirmed: false })).status, 409);
  assert.deepEqual(await snapshot(), before);
  const attempts = await Promise.all([office('swap_appointments', data), office('swap_appointments', data)]);
  for (const result of attempts) assert.equal(result.status, 200, JSON.stringify(result.body.error));
  assert.deepEqual(attempts.map(result => result.body.replayed).sort(), [false, true]);
  for (const [source, target] of [[data.first, data.second], [data.second, data.first]]) {
    const after = await get('appointments/' + source.appointmentId);
    const order = await get('workOrders/' + after.workOrderIds[0]);
    assert.deepEqual([after.status, after.startTime, after.primaryVanId], [source.status, target.time, target.vanId]);
    assert.deepEqual([order.time, order.vanId], [target.time, target.vanId]);
    assert.equal(after.lifecycleHistory.length, 1);
    assert.equal(after.lifecycleHistory[0].actorId, 'demo-office');
    assert.equal(after.lifecycleHistory[0].swapWithAppointmentId, target.appointmentId);
    assert.ok(after.updatedAt.toMillis() > 0);
    assert.equal((await get('bookingCapacityLocks/' + after.capacityLockIds[0])).appointmentId, source.appointmentId);
  }
  const appointmentId = data.second.appointmentId;
  const confirmed = await office('confirm_temporary_hold', { appointmentId, requestId: 'confirm-after-swap' });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body.error));
  const appointment = await get('appointments/' + appointmentId);
  assert.equal(appointment.status, 'confirmed');
  assert.equal(appointment.startTime, '08:30');
  assert.equal((await get('workOrders/' + appointment.workOrderIds[0])).status, 'Confirmada');
  assert.equal((await db.collection('employeeTimesheets').get()).size, 0);
});

test('Office move and swap racing on a hold leave a single committed placement', async () => {
  const data = await bookSwapPair();
  const { first, second } = data;
  const results = await Promise.all([
    office('swap_appointments', data),
    office('move_appointment', {
      requestId: 'hold-move-race-001', requestedDate: data.requestedDate, requestedTime: '14:30',
      requiredVanId: 'VAN-2', appointmentId: second.appointmentId, expectedSource: second,
    }),
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409], JSON.stringify(results.map(item => item.body.error)));
  const hold = await get('appointments/' + second.appointmentId);
  assert.equal(hold.status, 'temporary_hold');
  assert.equal(hold.lifecycleHistory.length, 1);
  assert.equal(hold.customerNotificationRecommended, false);
  const other = await get('appointments/' + first.appointmentId);
  assert.deepEqual([hold.startTime, other.startTime], results[0].status === 200 ? ['08:30', '10:30'] : ['14:30', '08:30']);
  for (const appointment of [hold, other]) {
    const order = await get('workOrders/' + appointment.workOrderIds[0]);
    const lock = await get('bookingCapacityLocks/' + appointment.capacityLockIds[0]);
    assert.deepEqual([lock.active, lock.appointmentId, lock.slot, lock.vanId], [true, appointment.appointmentId, order.time, order.vanId]);
  }
});
