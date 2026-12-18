'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { TransactionalFirestore } = require('./test-support/transactionalFirestore');
const { createAfterHoursAuthority } = require('./bookingAfterHours');
const { createOfficeBookingAuthorityFacade } = require('./officeBookingAuthorityFacade');
const { createSchedulingProvider } = require('./bookingAuthoritySchedulingProvider');
const { automaticConfirmationPlan } = require('./appointmentNotificationService');
const { sameDayScheduleChangeRequired } = require('./technicianScheduleChangeService');
const { technicianInstructions } = require('./technicianDailyScheduleService');

const now = new Date('2026-12-18T14:00:00Z');
const customerId = 'customer', propertyId = 'property', vanId = 'VAN-3';
const date = '2026-12-22', time = '10:30';
const workLines = ['standard_installation', 'installation_extended_labor'].map(presetId => ({ presetId, quantity: 1 }));

async function fixture() {
  const db = new TransactionalFirestore({
    'users/dispatcher': { active: true, role: 'office', name: 'Test operator' },
    'clients/customer': { active: true, name: 'Synthetic customer' },
    'properties/property': { clientId: customerId, address: 'Test property', operationalZone: 'Dakota' },
    'vans/VAN-3': { name: 'Van 3', active: true, status: 'Disponible', responsibleStaffId: 'driver', regularHelperId: 'helper' },
    'staffProfiles/driver': { active: true, availability: 'Disponible', canDriveVan: true },
    'staffProfiles/helper': { active: true, availability: 'Disponible' },
    'businessSettings/business-calendar': { closedWeekdays: [0] },
  });
  const overtime = createAfterHoursAuthority({ db, clock: () => now, serverTimestamp: () => now });
  const input = {
    requestId: 'overtime-creation', customerId, propertyId, requiredVanId: vanId, requestedDate: date, requestedTime: time,
    workLines, technicianInstructions: 'Original note', customerFacingDescription: 'Install equipment',
    actor: { id: 'dispatcher', name: 'Test operator', source: 'office-scheduling' },
  };
  const { proposal } = await overtime.prepareCapacityOvertime(input);
  const { appointmentId, workOrderIds } = await overtime.createCapacityOvertime({
    ...input, overtimeConsent: { accepted: true, confirmationToken: proposal.confirmationToken },
  });
  const facade = createOfficeBookingAuthorityFacade({ db, verifyIdToken: async () => ({ uid: 'dispatcher', role: 'office' }) });
  const call = (action, data) => facade.handle({
    method: 'POST', headers: { authorization: 'Bearer synthetic' }, body: { action, data: { appointmentId, ...data } },
  });
  const read = async () => {
    const result = await call('get_appointment', { includeText: true });
    assert.equal(result.status, 200, JSON.stringify(result.body.error));
    return result.body;
  };
  const original = await read();
  const save = (data = {}) => call('update_appointment_text', {
    requestId: 'edit-0001', expectedRevision: original.textRevision, technicianInstructions: 'Bring 3 m of cable', ...data,
  });
  return { db, read, call, save, original, appointmentId, ap: 'appointments/' + appointmentId, wo: 'workOrders/' + workOrderIds[0] };
}

test('mixed 10:30 installation needs support on ordinary recheck but text edits preserve all five approved overtime spots', async () => {
  const { db, read, save, original, appointmentId, ap, wo } = await fixture();
  const before = db.read(ap), order = db.read(wo);
  assert.deepEqual(original.textFields, { technicianInstructions: 'Original note', customerFacingDescription: 'Install equipment' });
  assert.equal(before.scheduledOvertime.accepted, true);
  assert.equal(order.appointmentDurationMinutes, 300);
  assert.equal(before.capacityEndTime, '17:30');
  assert.equal(before.capacityLockIds.length, 5);
  const locks = () => [...db.store].filter(([p]) => p.startsWith('bookingCapacityLocks/'));
  const occupied = structuredClone(locks());
  const ordinary = await createSchedulingProvider({ db }).checkAvailability({
    request: { customerId, propertyId, workLines: before.workLines, constraints: { requestedDate: date, requestedTime: time } },
    context: { channel: 'office', requiredPrimaryVanId: vanId, excludeAppointmentId: appointmentId, changeKind: 'details_edited' },
    now,
  });
  assert.equal(ordinary.reason, 'support-selection-count');
  assert.equal(ordinary.options.length, 0);
  const result = await save();
  assert.equal(result.status, 200, JSON.stringify(result.body.error));
  const updated = db.read(ap), linked = db.read(wo);
  assert.equal(updated.lifecycleHistory.length, before.lifecycleHistory.length + 1);
  assert.equal(updated.lifecycleHistory.at(-1).actorId, 'dispatcher');
  assert.deepEqual(updated.lifecycleHistory.at(-1).changedFields, ['technicianInstructions']);
  assert.equal(updated.lifecycleHistory.at(-1).customerNotificationRecommended, false);
  for (const key of Object.keys(before).filter(k => !['workLines', 'updatedAt', 'updatedAtIso', 'lifecycleHistory'].includes(k))) {
    assert.deepEqual(updated[key], before[key], key);
  }
  const text = 'Bring 3 m of cable';
  assert.deepEqual(updated.workLines, before.workLines.map(line => ({ ...line, technicianInstructions: text })));
  assert.deepEqual(linked, { ...order, technicianInstructions: text, updatedAt: updated.updatedAtIso });
  assert.equal(technicianInstructions(updated, linked), text);
  assert.equal((await read()).textFields.technicianInstructions, text);
  assert.deepEqual(locks(), occupied);
  assert.equal(automaticConfirmationPlan({ ...order, whatsappNotificationsEnabled: true }, { ...linked, whatsappNotificationsEnabled: true }), null);
  assert.equal(sameDayScheduleChangeRequired(order, linked, { date, time: '09:00' }), false);
  assert.equal([...db.store.keys()].some(key => /^(bookingOffers|whatsappOutboundQueue)\//.test(key)), false);
});

test('exact retry is idempotent, conflicting reuse and simultaneous stale edits cannot overwrite text', async () => {
  const { db, save, ap } = await fixture();
  const simultaneous = await Promise.all([save(), save()]);
  assert.deepEqual(simultaneous.map(r => r.body.replayed).sort(), [false, true]);
  const saved = db.read(ap);
  assert.equal((await save({ technicianInstructions: 'Other text' })).body.error.code, 'idempotency_conflict');
  assert.equal((await save({ requestId: 'other-operator' })).body.error.details.reason, 'appointment-text-changed');
  assert.deepEqual(db.read(ap), saved);
});

test('description alone preserves private notes, intentional clearing propagates and a hold stays a hold', async () => {
  const { db, ap, wo, read, call } = await fixture();
  db.write(ap, { ...db.read(ap), status: 'temporary_hold', scheduledOvertime: null });
  db.write(wo, { ...db.read(wo), status: 'Reserva temporal', scheduledOvertime: null });
  const edit = async changes => call('update_appointment_text', { expectedRevision: (await read()).textRevision, ...changes });
  assert.equal((await edit({ requestId: 'edit-description', customerFacingDescription: 'Replacement' })).status, 200);
  assert.equal(db.read(wo).technicianInstructions, 'Original note');
  assert.equal((await edit({ requestId: 'clear-note', technicianInstructions: '' })).status, 200);
  assert.equal(db.read(ap).status, 'temporary_hold');
  assert.equal(db.read(wo).status, 'Reserva temporal');
  assert.equal(technicianInstructions(db.read(ap), db.read(wo)), '');
  assert.deepEqual((await read()).textFields, { customerFacingDescription: 'Replacement', technicianInstructions: '' });
});

test('text command rejects changes to schedule or workload, invalid input and unprovisioned actors', async () => {
  const { db, save } = await fixture();
  const revision = db.revision;
  for (const patch of [{ workLines }, { assignments: [] }, { scheduledOvertime: null }, { requiredVanId: 'VAN-1' },
    { technicianInstructions: 123 }, { technicianInstructions: 'a'.repeat(1501) }, { customerFacingDescription: 'a'.repeat(501) },
    { expectedRevision: '' }, { requestId: '' }, { appointmentId: 'x/y' }]) {
    assert.equal((await save(patch)).status, 409);
  }
  assert.equal(db.revision, revision);
  for (const profile of [{ role: 'office', active: false }, { role: 'technician', active: true }, {}]) {
    db.write('users/dispatcher', profile);
    assert.equal((await save()).status, 403);
  }
});

test('cancellation, execution, a new work order note or a mismatched owner after opening reject the entire edit', async () => {
  for (const mutate of [
    ({ db, ap }) => db.write(ap, { ...db.read(ap), status: 'cancelled' }),
    ({ db, ap }) => db.write(ap, { ...db.read(ap), executionOutcome: { status: 'partial' } }),
    ({ db, wo }) => db.write(wo, { ...db.read(wo), actualStartedAt: now }),
    ({ db, wo }) => db.write(wo, { ...db.read(wo), clientId: 'different' }),
    ({ db, wo }) => db.write(wo, { ...db.read(wo), technicianInstructions: 'Newer note' }),
    ({ db, appointmentId }) => db.write('workVisits/started', { appointmentId }),
  ]) {
    const current = await fixture();
    mutate(current);
    const revision = current.db.revision;
    assert.equal((await current.save()).status, 409);
    assert.equal(current.db.revision, revision);
  }
});

test('clearing an overtime description uses the automatic summary without exposing the original problem', async () => {
  const { db, ap, wo, call, original } = await fixture();
  const problem = db.read(wo).problem;
  assert.equal(problem, 'Install equipment');
  const result = await call('update_appointment_text', {
    requestId: 'clear-description', expectedRevision: original.textRevision, customerFacingDescription: '',
  });
  assert.equal(result.status, 200);
  assert.equal(db.read(wo).problem, problem);
  assert.equal(db.read(wo).customerFacingDescriptionIsDefault, true);
  assert.match(db.read(wo).customerFacingDescription, /Standard Installation.*Installation Extended Labor/);
  assert.equal(db.read(ap).workLines[0].customerFacingDescription, '');
  assert.equal(db.read(wo).technicianInstructions, 'Original note');
});

test('shared support gets the updated instructions while independent rescue tasks retain their own reason', async () => {
  const { db, ap, wo, read, save } = await fixture();
  const base = { ...db.read(wo), status: 'confirmed', scheduledOvertime: null };
  db.write(wo, base);
  const support = { ...base, id: 'shared', vanId: 'VAN-2', supportAssignmentKind: 'adhoc_rescue',
    appointmentAssignmentRole: 'support', workloadSupport: true, supportReason: 'Original note' };
  const rescue = { ...support, id: 'rescue', vanId: 'VAN-4', workloadSupport: false,
    technicianInstructions: 'Separate task', supportReason: 'Separate task' };
  db.write('workOrders/shared', support);
  db.write('workOrders/rescue', rescue);
  db.write(ap, { ...db.read(ap), scheduledOvertime: null, operationalMoveOvertime: { accepted: true },
    workOrderIds: [base.id, 'shared', 'rescue'] });
  const expectedRevision = (await read()).textRevision;
  const result = await save({ expectedRevision });
  assert.equal(result.status, 200);
  assert.equal(db.read('workOrders/shared').technicianInstructions, 'Bring 3 m of cable');
  assert.equal(db.read('workOrders/shared').supportReason, 'Bring 3 m of cable');
  assert.deepEqual(db.read('workOrders/rescue'), rescue);
  assert.equal(db.read(ap).operationalMoveOvertime.accepted, true);
});

test('two independent operators editing the same revision cannot overwrite one another', async () => {
  const { db, ap, wo, save, original, appointmentId } = await fixture();
  db.write('users/other', { active: true, role: 'office', name: 'Another operator' });
  const other = createOfficeBookingAuthorityFacade({ db, verifyIdToken: async () => ({ uid: 'other' }) });
  const edits = await Promise.all([save(), other.handle({
    method: 'POST', headers: { authorization: 'Bearer synthetic' },
    body: { action: 'update_appointment_text', data: {
      appointmentId, expectedRevision: original.textRevision, requestId: 'second-operator', technicianInstructions: 'Other note',
    } },
  })]);
  assert.deepEqual(edits.map(r => r.status).sort(), [200, 409]);
  assert.equal(db.read(ap).lifecycleHistory.filter(event => event.kind === 'details_edited').length, 1);
  assert.equal(db.read(wo).technicianInstructions, edits[0].status === 200 ? 'Bring 3 m of cable' : 'Other note');
});
