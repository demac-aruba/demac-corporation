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

async function bookSwapPair(secondCustomer = {}) {
  const { addDays } = require('./bookingSchedulingPrimitives');
  const tomorrow = addDays(date, 1);
  const requestedDate = new Date(tomorrow + 'T12:00Z').getUTCDay() ? tomorrow : addDays(date, 2);
  const booking = createBookingAuthority({ db, availabilityProvider: createSchedulingProvider({ db }) });
  async function book(vanId, time, status, { customerId = 'DEMO-CUSTOMER', propertyId = 'DEMO-PROPERTY' } = {}) {
    const actor = { id: 'demo-office', source: 'office-scheduling' };
    const context = { channel: 'office', requiredPrimaryVanId: vanId };
    const result = await booking.checkAvailability({
      request: {
        customerId, propertyId,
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
    first: await book('VAN-3', '08:30', 'confirmed'), second: await book('VAN-4', '10:30', 'temporary_hold', secondCustomer) };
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

// The emulator hosts Firestore only. No transport, live queues or customer data.
async function noticeFixture() {
  const { createAppointmentNotificationService } = require('./appointmentNotificationService');
  const clientId = 'DEMO-CUSTOMER';
  const propertyId = 'DEMO-PROPERTY';
  const batch = db.batch();
  batch.update(db.doc('clients/' + clientId), { name: 'Demo titular', whatsapp: '+12025550101', preferredLanguage: 'es' });
  batch.set(db.doc('contacts/DEMO-KEYS'), {
    clientId, active: true, name: 'Demo acceso', whatsapp: '+12025550102', preferredLanguage: 'es',
  });
  batch.set(db.doc('contactPropertyAssignments/DEMO-ASSIGN'), {
    clientId, contactId: 'DEMO-KEYS', scope: 'property', propertyId, active: true,
    role: 'Acceso', appointmentConfirmation: true, appointmentReminder: true,
  });
  batch.set(db.doc('clients/DEMO-OTHER'), {
    name: 'Demo provisional', active: true, whatsapp: '+12025550103', preferredLanguage: 'es',
  });
  batch.set(db.doc('properties/DEMO-OTHER-PROPERTY'), {
    clientId: 'DEMO-OTHER', active: true, name: 'Otra propiedad', address: 'Prueba', operationalZone: 'Santa Cruz',
  });
  await batch.commit();
  const pair = await bookSwapPair({ customerId: 'DEMO-OTHER', propertyId: 'DEMO-OTHER-PROPERTY' });
  const orderId = (await get('appointments/' + pair.first.appointmentId)).workOrderIds[0];
  const order = await get('workOrders/' + orderId);
  const initial = await createAppointmentNotificationService({ db }).queueConfirmationForOrder({
    order: { ...order, id: orderId }, eventId: 'synthetic-created', reason: 'appointment-created',
  });
  assert.equal(initial.notifications.length, 1);
  const initialRef = db.doc('whatsappOutboundQueue/' + initial.notifications[0].queueId);
  await initialRef.update({ status: 'delivered' });
  return { pair, orderId, initialRef };
}

async function successfulOffice(action, data) {
  const response = await office(action, data);
  assert.equal(response.status, 200, JSON.stringify(response.body.error));
  assert.equal(response.body.success, true);
  return response.body;
}

function sendRequest(change, recipients) {
  return { ...change, confirmed: true, requestId: 'notice-' + change.changeId, recipientKeys: recipients.map(r => r.recipientKey) };
}

async function noticeRows() {
  const queued = await db.collection('whatsappOutboundQueue').where('notificationType', '==', 'appointment-schedule-change').get();
  return queued.docs.map(doc => doc.data());
}

test('Office prompts independently after swap, resolves actual initial delivery, and queues only the chosen contact once', async () => {
  const { pair, orderId, initialRef } = await noticeFixture();
  const original = (await initialRef.get()).data();
  const originalOrder = await get('workOrders/' + orderId);
  const swap = await successfulOffice('swap_appointments', pair);
  assert.equal(swap.scheduleChanges.length, 2);
  const first = swap.scheduleChanges.find(change => change.appointmentId === pair.first.appointmentId);
  const second = swap.scheduleChanges.find(change => change.appointmentId === pair.second.appointmentId);
  const saved = await snapshot();
  const a = await successfulOffice('get_change_recipients', first);
  const b = await successfulOffice('get_change_recipients', second);
  assert.deepEqual([a.previousTime, a.time, a.status, a.queuedCount], ['08:30', '10:30', 'confirmed', 0]);
  assert.deepEqual([b.previousTime, b.time, b.status, b.queuedCount], ['10:30', '08:30', 'temporary_hold', 0]);
  assert.deepEqual(a.recipients.map(r => r.name).sort(), ['Demo acceso', 'Demo titular']);
  assert.deepEqual(a.recipients.filter(r => r.originalConfirmation).map(r => r.name), ['Demo titular']);
  assert.deepEqual(b.recipients.map(r => [r.name, r.originalConfirmation]), [['Demo provisional', false]]);
  assert.deepEqual(await snapshot(), saved);
  assert.deepEqual(saved.whatsappOutboundQueue.map(row => row.status), ['delivered']);
  const alternate = a.recipients.find(r => r.name === 'Demo acceso');
  const request = sendRequest(first, [alternate]);
  for (const token of ['', 'invalid', 'demo-technician']) {
    for (const action of ['get_change_recipients', 'send_change_notification']) {
      assert.ok([401, 403].includes((await office(action, request, token)).status));
    }
  }
  for (const bad of [
    { ...request, confirmed: false }, { ...request, recipientKeys: [] },
    sendRequest(first, [alternate, ...b.recipients]), { ...request, changeId: second.changeId },
  ]) assert.equal((await office('send_change_notification', bad)).status, 409);
  assert.deepEqual(await snapshot(), saved, 'no partial notice or receipt on an invalid selection');
  const attempts = await Promise.all([1, 2].map(() => successfulOffice('send_change_notification', request)));
  assert.deepEqual(attempts.map(r => r.replayed).sort(), [false, true]);
  assert.ok(attempts.every(r => r.queuedCount === 1));
  const rows = await noticeRows();
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.deepEqual([row.to, row.text, row.appointmentTime, row.scheduleChangeId, row.appointmentId, row.requestedById],
    ['12025550102', alternate.message, '10:30', first.changeId, first.appointmentId, 'demo-office']);
  assert.equal(row.status, 'queued');
  assert.match(row.text, /10:30/);
  assert.doesNotMatch(row.text, /\bvan\b|técnico|Demo provisional|VAN-[34]/i);
  assert.equal((await successfulOffice('get_change_recipients', first)).queuedCount, 1);
  assert.equal((await successfulOffice('get_change_recipients', second)).queuedCount, 0);
  const currentOrder = await get('workOrders/' + orderId);
  assert.deepEqual(currentOrder.notificationRecipients, originalOrder.notificationRecipients);
  assert.deepEqual(currentOrder.confirmationNotifications, originalOrder.confirmationNotifications);
  assert.deepEqual((await initialRef.get()).data(), original);
  const provisional = await successfulOffice('send_change_notification', sendRequest(second, b.recipients));
  assert.equal(provisional.queuedCount, 1);
  const provisionalRow = (await noticeRows()).find(entry => entry.appointmentId === second.appointmentId);
  assert.equal(provisionalRow.text, b.recipients[0].message);
  assert.equal(provisionalRow.to, '12025550103');
  assert.match(provisionalRow.text, /8:30/);
  assert.match(provisionalRow.text, /pendiente de confirmación/i);
  assert.doesNotMatch(provisionalRow.text, /\bvan\b|técnico|Demo acceso|Demo titular|confirmada/i);
  const held = await get('appointments/' + second.appointmentId);
  assert.equal(held.status, 'temporary_hold');
  assert.equal((await get('workOrders/' + held.workOrderIds[0])).whatsappNotificationsEnabled, false);
});

test('Office revalidates every number and hold status at send time without undoing a committed move', async () => {
  const { pair } = await noticeFixture();
  const { scheduleChanges } = await successfulOffice('swap_appointments', pair);
  const first = scheduleChanges.find(change => change.appointmentId === pair.first.appointmentId);
  const second = scheduleChanges.find(change => change.appointmentId === pair.second.appointmentId);
  const a = await successfulOffice('get_change_recipients', first);
  const b = await successfulOffice('get_change_recipients', second);
  await db.doc('contacts/DEMO-KEYS').update({ whatsapp: '+12025550104' });
  assert.equal((await office('send_change_notification', sendRequest(first, a.recipients))).status, 409);
  await successfulOffice('confirm_temporary_hold', { appointmentId: second.appointmentId, requestId: 'confirm-before-notice' });
  assert.equal((await office('send_change_notification', sendRequest(second, b.recipients))).status, 409);
  assert.deepEqual(await noticeRows(), []);
  assert.equal((await get('appointments/' + first.appointmentId)).startTime, '10:30');
  assert.equal((await get('appointments/' + second.appointmentId)).status, 'confirmed');

  const fresh = await successfulOffice('get_change_recipients', first);
  const refreshed = sendRequest(first, fresh.recipients);
  await db.doc('businessSettings/whatsapp').set({ transactionalOutboundEnabled: false });
  assert.equal((await office('send_change_notification', refreshed)).status, 409);
  assert.deepEqual(await noticeRows(), []);
  await db.doc('businessSettings/whatsapp').set({ transactionalOutboundEnabled: true });
  const result = await successfulOffice('send_change_notification', refreshed);
  assert.equal(result.queuedCount, 2);
  const replay = await successfulOffice('send_change_notification', {
    ...refreshed, recipientKeys: [...refreshed.recipientKeys].reverse(), requestId: 'new-request-after-lost-response',
  });
  assert.equal(replay.replayed, true);
  assert.deepEqual((await noticeRows()).map(row => row.to).sort(), ['12025550101', '12025550104']);
});

test('Office move offers no notices for a Van-only transfer and rejects a time change superseded by a later reschedule', async () => {
  const { pair } = await noticeFixture();
  const { appointmentId } = pair.first;
  const move = { appointmentId, requiredVanId: 'VAN-2', requestedDate: pair.requestedDate };
  const internal = await successfulOffice('move_appointment', { ...move, requestId: 'internal-only', requestedTime: '08:30' });
  assert.deepEqual(internal.scheduleChanges ?? [], []);
  const changed = await successfulOffice('move_appointment', { ...move, requestId: 'time-change', requestedTime: '09:30' });
  assert.equal(changed.scheduleChanges.length, 1);
  const change = changed.scheduleChanges[0];
  const prior = await successfulOffice('get_change_recipients', change);
  assert.equal(prior.time, '09:30');
  const { addDays } = require('./bookingSchedulingPrimitives');
  const next = addDays(pair.requestedDate, 1);
  const requestedDate = new Date(next + 'T12:00Z').getUTCDay() ? next : addDays(next, 1);
  const availability = await successfulOffice('check_availability', {
    appointmentId, requestId: 'new-day-availability', requestedDate, requestedTime: '09:30', requiredVanId: 'VAN-2',
    customerId: 'DEMO-CUSTOMER', propertyId: 'DEMO-PROPERTY', presetId: 'standard_service', serviceId: 'SYNTHETIC-SERVICE', quantity: 1,
  });
  const option = availability.options.find(item => item.date === requestedDate && item.time === '09:30');
  assert.ok(option);
  const rescheduled = await successfulOffice('reschedule_appointment', {
    appointmentId, requestId: 'another-day', offerId: availability.offer.id, offerVersion: availability.offer.version,
    optionId: option.id, reason: 'Synthetic date-only reschedule',
  });
  assert.equal(rescheduled.scheduleChanges.length, 1);
  const current = await successfulOffice('get_change_recipients', rescheduled.scheduleChanges[0]);
  assert.deepEqual([current.previousDate, current.date, current.time], [pair.requestedDate, requestedDate, '09:30']);
  assert.equal((await office('send_change_notification', sendRequest(change, prior.recipients))).status, 409);
  assert.deepEqual(await noticeRows(), []);
});

test('the real optional notices reach an isolated send permit only for still-current contacts', async () => {
  const { gateway } = require('./test-support/wacliGateway.cjs');
  const { call } = gateway(db, { firestore: require('firebase-admin/firestore') });
  const bridge = { bridgeId: 'demo-scheduler', dispatchProtocol: 1 };
  const poll = async () => (await call('wacliOutboundPoll', bridge)).body.command;
  const permit = async ({ queueId, claimToken, dispatchGeneration }) => (await call('wacliOutboundPoll', {
    ...bridge, action: 'authorizeSend', queueId, claimToken, dispatchGeneration,
  })).body.authorized;
  const { pair } = await noticeFixture();
  const swap = await successfulOffice('swap_appointments', pair);
  assert.equal(await poll(), null);
  for (const change of swap.scheduleChanges) {
    const preview = await successfulOffice('get_change_recipients', change);
    const recipient = preview.recipients.find(r => !r.originalConfirmation);
    await successfulOffice('send_change_notification', sendRequest(change, [recipient]));
    const command = await poll();
    assert.equal(command.to, recipient.phone);
    assert.equal(command.text, recipient.message);
    if (preview.status === 'confirmed') {
      await db.doc('contactPropertyAssignments/DEMO-ASSIGN').update({ active: false });
      assert.equal(await permit(command), false);
      assert.equal((await get('whatsappOutboundQueue/' + command.queueId)).status, 'cancelled');
    } else {
      assert.deepEqual((await Promise.all([permit(command), permit(command)])).sort(), [false, true]);
      assert.equal((await get('appointments/' + change.appointmentId)).status, 'temporary_hold');
    }
  }
  assert.equal(await poll(), null);
});
