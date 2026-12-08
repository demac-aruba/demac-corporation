const assert = require('node:assert/strict');
const { test, beforeEach, after } = require('node:test');
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { PROJECT, assertIsolated, resetSynthetic } = require('./test-support/manualMoveSynthetic.cjs');
const { createAfterHoursAuthority } = require('./bookingAfterHours');
const { createOfficeBookingAuthorityFacade } = require('./officeBookingAuthorityFacade');
const { createBookingAuthority } = require('./bookingAuthorityFirestore');
const { createSchedulingProvider } = require('./bookingAuthoritySchedulingProvider');
assertIsolated();
const app = initializeApp({ projectId: PROJECT });
const db = getFirestore(app);
const date = '2098-12-23';
const authority = createAfterHoursAuthority({ db, clock: () => new Date('2098-12-22T12:00:00Z') });
const facade = createOfficeBookingAuthorityFacade({ db, verifyIdToken: async token => {
  if (!['demo-office', 'demo-technician'].includes(token)) throw Error('Invalid synthetic token');
  return { uid: token };
} });
const input = (extra = {}) => ({ requestId: 'synthetic-rest-overtime-001', customerId: 'DEMO-CUSTOMER', propertyId: 'DEMO-PROPERTY',
  presetId: 'standard_service', quantity: 4, requestedDate: date, requestedTime: '13:30', requiredVanId: 'VAN-2', actor: { id: 'demo-office', source: 'office-scheduling' }, ...extra });
async function prepared(request = input()) {
  const { proposal } = await authority.prepareRestDayOvertime(request);
  return { ...request, overtimeConsent: { accepted: true, confirmationToken: proposal.confirmationToken } };
}
async function snapshot() {
  const result = {};
  for (const name of ['appointments', 'workOrders', 'bookingCapacityLocks', 'employeeTimesheets', 'whatsappOutboundQueue']) result[name] = (await db.collection(name).get()).docs.map(doc => ({ id: doc.id, ...doc.data() }));
  return result;
}
beforeEach(async () => {
  await resetSynthetic(db, date);
  await db.doc('vanHalfDaySchedules/REST-VAN-2').set({ vanId: 'VAN-2', weekday: new Date(`${date}T12:00:00Z`).getUTCDay(), active: true, workdayStart: '08:00', workdayEnd: '13:00' });
});
after(() => deleteApp(app));

test('preparation is read-only; concurrent duplicate confirmation creates one appointment and one audited acceptance', async () => {
  const before = await snapshot();
  const request = await prepared();
  assert.deepEqual(await snapshot(), before);
  const results = await Promise.all([authority.createRestDayOvertime(request), authority.createRestDayOvertime(request)]);
  assert.equal(results.filter(result => !result.replayed).length, 1);
  const saved = results[0].appointment;
  assert.equal(saved.endTime, '17:30');
  assert.equal(saved.capacityLockIds.length, 4);
  assert.equal(saved.lifecycleHistory.length, 1);
  assert.equal((await db.collection('employeeTimesheets').get()).size, 0);
  assert.equal((await db.collection('whatsappOutboundQueue').get()).size, 0);
});

test('two distinct overtime bookings racing for the same rest interval have one winner', async () => {
  const a = await prepared();
  const b = await prepared(input({ requestId: 'synthetic-rest-overtime-002' }));
  const results = await Promise.allSettled([authority.createRestDayOvertime(a), authority.createRestDayOvertime(b)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal((await db.collection('appointments').where('primaryVanId', '==', 'VAN-2').get()).size, 1);
});

test('emergency and four-service rest booking share serialization and cannot overlap', async () => {
  const request = await prepared();
  const emergency = input({ requestId: 'synthetic-future-emergency', requestedTime: '17:00', quantity: 1 });
  const results = await Promise.allSettled([authority.createRestDayOvertime(request), authority.createEmergency(emergency)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1, JSON.stringify(results));
});

test('a future weekly version preserves already prepared overtime for the preceding week', async () => {
  const request = await prepared();
  await db.doc('vanHalfDaySchedules/REST-VAN-2').update({ versions: [
    { effectiveFrom: '2099-01-01', active: true, weekday: 6, workdayStart: '08:00', workdayEnd: '13:00' },
  ] });
  assert.equal((await authority.createRestDayOvertime(request)).appointment.startTime, '13:30');
});

test('a newly effective Saturday rule invalidates pending consent for the former weekly rest without moving booked work or sending messages', async () => {
  const request = await prepared();
  const before = await snapshot();
  const rule = db.doc('vanHalfDaySchedules/REST-VAN-2');
  await rule.update({ versions: [{ effectiveFrom: date, active: true, weekday: 6, workdayStart: '08:00', workdayEnd: '13:00' }] });
  await assert.rejects(() => authority.createRestDayOvertime(request), error => error.details?.reason === 'overtime-not-weekly-rest');
  assert.deepEqual(await snapshot(), before);
});

test('dated schedule change and new reservation after consent fail without partial writes', async () => {
  const request = await prepared();
  await db.doc('vanHalfDaySchedules/REST-VAN-2').update({ workdayEnd: '12:30' });
  const before = await snapshot();
  await assert.rejects(() => authority.createRestDayOvertime(request), /Confirm the current overtime/);
  assert.deepEqual(await snapshot(), before);
});

test('office facade rejects unauthenticated and technician prepare/create; office confirmed path succeeds', async () => {
  for (const action of ['prepare_rest_day_overtime', 'create_rest_day_overtime', 'create_after_hours_emergency']) {
    for (const token of ['', 'demo-technician', 'invalid']) {
      const result = await facade.handle({ method: 'POST', headers: { authorization: token ? `Bearer ${token}` : '' }, body: { action, data: input() } });
      assert.ok([401, 403].includes(result.status), JSON.stringify(result));
    }
  }
  const handle = (action, data) => facade.handle({ method: 'POST', headers: { authorization: 'Bearer demo-office' }, body: { action, data } });
  const preview = await handle('prepare_rest_day_overtime', input());
  assert.equal(preview.status, 200, JSON.stringify(preview));
  const result = await handle('create_rest_day_overtime', { ...input(), overtimeConsent: { accepted: true, confirmationToken: preview.body.proposal.confirmationToken } });
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.equal(result.body.appointment.endTime, '17:30');
});

test('ordinary availability still excludes weekly rest, including after confirmed overtime', async () => {
  const booking = createBookingAuthority({ db, availabilityProvider: createSchedulingProvider({ db }), clock: () => new Date('2098-12-22T12:00:00Z') });
  const check = () => booking.checkAvailability({ request: { customerId: 'DEMO-CUSTOMER', propertyId: 'DEMO-PROPERTY', workLines: [{ presetId: 'standard_service', quantity: 1 }], constraints: { requestedDate: date, requestedTime: '13:30' } }, actor: { id: 'demo-office' }, context: { channel: 'office', requiredPrimaryVanId: 'VAN-2' } });
  assert.equal((await check()).available, false);
  await authority.createRestDayOvertime(await prepared());
  assert.equal((await check()).available, false);
});

const capacityInput = extra => input({ requestId: 'synthetic-capacity-overtime', requiredVanId: 'VAN-4', ...extra });
async function preparedCapacity(request = capacityInput()) {
  const { proposal } = await authority.prepareCapacityOvertime(request);
  return { ...request, overtimeConsent: { accepted: true, confirmationToken: proposal.confirmationToken } };
}

test('four new afternoon services: read-only preparation and concurrent exact retries save one complete booking', async () => {
  const before = await snapshot();
  const request = await preparedCapacity();
  assert.deepEqual(await snapshot(), before);
  const results = await Promise.all([authority.createCapacityOvertime(request), authority.createCapacityOvertime(request)]);
  assert.equal(results.filter(result => !result.replayed).length, 1);
  assert.equal(results[0].appointment.endTime, '17:30');
  assert.equal(results[0].workOrder.airConditionerCount, 4);
  assert.equal(results[0].appointment.capacityLockIds.length, 4);
});

test('new overflow bookings and emergencies serialize, preventing overlapping overtime reservations', async () => {
  for (const emergency of [false, true]) {
    await resetSynthetic(db, date);
    const first = await preparedCapacity();
    const second = emergency ? capacityInput({ requestId: 'emergency-capacity-race', requestedTime: '17:00', quantity: 1 })
      : await preparedCapacity(capacityInput({ requestId: 'second-capacity-race' }));
    const results = await Promise.allSettled([authority.createCapacityOvertime(first), emergency ? authority.createEmergency(second) : authority.createCapacityOvertime(second)]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  }
});

test('ordinary confirmation and capacity overflow compete atomically for the same afternoon', async () => {
  const request = await preparedCapacity();
  const booking = createBookingAuthority({ db, availabilityProvider: createSchedulingProvider({ db }), clock: () => new Date('2098-12-22T12:00:00Z') });
  const checked = await booking.checkAvailability({ request: { customerId: 'DEMO-CUSTOMER', propertyId: 'DEMO-PROPERTY', workLines: [{ presetId: 'standard_service', quantity: 1 }], constraints: { requestedDate: date, requestedTime: '13:30' } }, actor: { id: 'demo-office' }, context: { channel: 'office', requiredPrimaryVanId: 'VAN-4' } });
  assert.equal(checked.available, true);
  const result = await Promise.allSettled([
    authority.createCapacityOvertime(request),
    booking.createAppointment({ idempotencyKey: 'ordinary-capacity-race', offerId: checked.offer.id, offerVersion: checked.offer.version, optionId: checked.options[0].id, actor: { id: 'demo-office' }, context: { channel: 'office' } }),
  ]);
  assert.equal(result.filter(item => item.status === 'fulfilled').length, 1, JSON.stringify(result));
  assert.equal((await db.collection('appointments').where('primaryVanId', '==', 'VAN-4').get()).size, 1);
});

test('new overtime endpoints enforce office authentication and bind current crew/consent', async () => {
  for (const action of ['prepare_capacity_overtime', 'create_capacity_overtime']) {
    for (const token of ['', 'demo-technician', 'invalid']) {
      const result = await facade.handle({ method: 'POST', headers: { authorization: token ? `Bearer ${token}` : '' }, body: { action, data: capacityInput() } });
      assert.ok([401, 403].includes(result.status));
    }
  }
  const handle = (action, data) => facade.handle({ method: 'POST', headers: { authorization: 'Bearer demo-office' }, body: { action, data } });
  const preview = await handle('prepare_capacity_overtime', capacityInput());
  assert.equal(preview.status, 200, JSON.stringify(preview));
  const data = { ...capacityInput(), overtimeConsent: { accepted: true, confirmationToken: preview.body.proposal.confirmationToken } };
  await db.doc('dailyVanAssignments/stale-crew').set({ date, vanId: 'VAN-4', driverStaffId: 'DRIVER-4', helperStaffId: '' });
  const before = await snapshot();
  const result = await handle('create_capacity_overtime', data);
  assert.notEqual(result.status, 200);
  assert.deepEqual(await snapshot(), before);
  await db.doc('dailyVanAssignments/stale-crew').delete();
  const success = await handle('create_capacity_overtime', data);
  assert.equal(success.status, 200, JSON.stringify(success));
  assert.equal(success.body.workOrder.scheduledOvertime.kind, 'capacity_overflow_overtime');
});

async function projectRequest(extra = {}) {
  await db.doc('projectRecords/DEMO-PROJECT').set({ id: 'DEMO-PROJECT', name: 'Synthetic Project', projectNumber: 'PRJ-DEMO',
    customerId: 'DEMO-CUSTOMER', siteId: 'DEMO-PROPERTY', serverVersion: 1, status: 'Planned',
    assignments: [], phases: [], assignedVans: [], scheduledFutureHours: 0 });
  return input({ project: { id: 'DEMO-PROJECT', phaseId: 'GENERAL-PROJECT-WORK', version: 1 },
    workLines: [{ presetId: 'other', quantity: 1, manualDurationMinutes: 120 }], ...extra });
}

test('concurrent Project confirmations persist one atomic link; replay survives the version increment', async () => {
  const request = await prepared(await projectRequest());
  const results = await Promise.all([authority.createRestDayOvertime(request), authority.createRestDayOvertime(request)]);
  assert.equal(results.filter(result => !result.replayed).length, 1);
  const project = (await db.doc('projectRecords/DEMO-PROJECT').get()).data();
  assert.equal(project.serverVersion, 2);
  assert.equal(project.assignments.length, 1);
  assert.equal(project.scheduledFutureHours, 2);
  assert.equal(project.assignments[0].appointmentId, results[0].appointmentId);
  assert.equal(results[0].workOrder.projectId, project.id);
  assert.equal((await db.collection('projectBookingClaims').get()).size, 1);
});

test('two distinct Project bookings racing for the same slots have one winner and no orphan link', async () => {
  const request = await projectRequest();
  const a = await prepared(request);
  const b = await prepared({ ...request, requestId: 'synthetic-project-rest-race-002' });
  const results = await Promise.allSettled([authority.createRestDayOvertime(a), authority.createRestDayOvertime(b)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal((await db.doc('projectRecords/DEMO-PROJECT').get()).data().assignments.length, 1);
  assert.equal((await db.collection('projectBookingClaims').get()).size, 1);
  assert.equal((await db.collection('appointments').where('primaryVanId', '==', 'VAN-2').get()).size, 1);
});

test('Project changes after preparation fail atomically with no booking or locks', async () => {
  const request = await prepared(await projectRequest());
  await db.doc('projectRecords/DEMO-PROJECT').update({ serverVersion: 2, name: 'Changed in another session' });
  const before = await snapshot();
  await assert.rejects(() => authority.createRestDayOvertime(request), /Project changed/);
  assert.deepEqual(await snapshot(), before);
  assert.equal((await db.doc('projectRecords/DEMO-PROJECT').get()).data().assignments.length, 0);
  assert.equal((await db.collection('projectBookingClaims').get()).size, 0);
});
