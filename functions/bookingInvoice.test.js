'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TransactionalFirestore } = require('./test-support/transactionalFirestore');
const { createOfficeBookingAuthorityFacade } = require('./officeBookingAuthorityFacade');
const { loadAssignedJob, loadAssignedSchedule, normalizeFieldIdentity } = require('./fieldOperationsAuthorityCore');

const base = 'commercialWorkspaces/DEMAC';
const ref = { id: 'INV-TEST', version: 2 };
const path = base + '/documents/' + ref.id;
const day = '2098-12-22';
const service = (name, minutes, mode = {}) => ({
  itemType: 'Servicio', name, active: true, durationMinutes: minutes,
  serviceDefinition: { version: 1, duration: { minutes }, ...mode },
});
const line = (id, catalogItemId, kind = 'service', quantity = 1) =>
  ({ id, catalogItemId, kind, quantity, label: catalogItemId + ' · Ground Floor', unitCents: 12345 });
const repeated = [line('1', 'equipment', 'product'), line('2', 'coat'), line('3', 'install'),
  line('4', 'bracket', 'product'), line('5', 'kit', 'product'), line('6', 'removal'), line('7', 'install'),
  line('8', 'bracket', 'product'), line('9', 'kit', 'product'), line('10', 'removal')];

test.beforeEach(() => { process.env.DEMAC_COMMERCIAL_ENABLED = 'true'; });

function setup(sale = {}) {
  const db = new TransactionalFirestore({
    'users/scheduler': { role: 'office_operator', active: true },
    'clients/customer': { name: 'Synthetic customer', active: true },
    'properties/site': { clientId: 'customer', active: true, address: 'Synthetic site' },
    'properties/site2': { clientId: 'customer', active: true, address: 'Other site' },
    'properties/foreign': { clientId: 'other', active: true, address: 'Unrelated' },
    'services/install': service('Standard Installation', 120, { bookingCode: 'installation_test' }),
    'services/extended': service('Extended Installation', 300),
    'services/coat': service('Workshop coating', 0, { workshopOnly: true }),
    'services/removal': service('Removal', 0, { includedInInstallation: true }),
    [path]: { ...ref, number: ref.id, customerId: 'customer', propertyId: 'site', type: 'invoice',
      sourceEstimateId: 'EST-TEST', status: 'issued', totalCents: 12345, lines: repeated, ...sale },
    'businessSettings/business-calendar': { closedWeekdays: [0] },
    'workOrders/occupied': { vanId: 'VAN-2', date: day, time: '13:30', status: 'Confirmada',
      scheduledSlots: 2, propertyId: 'site', clientId: 'customer', appointmentId: 'before' },
  });
  for (const n of [1, 2, 3]) {
    db.write('vans/VAN-' + n, { name: 'Van ' + n, active: true, responsibleStaffId: 'driver' + n });
    db.write('staffProfiles/driver' + n, { active: true, availability: 'Disponible', canDriveVan: true });
  }
  const facade = createOfficeBookingAuthorityFacade({ db, verifyIdToken: async token => ({ uid: token }) });
  const call = (action, data, uid = 'scheduler') => facade.handle({ method: 'POST',
    headers: { authorization: 'Bearer ' + uid }, body: { action, data } });
  const plan = async () => ok(await call('get_invoice_work', ref));
  async function check(patch = {}) {
    const { invoice, workLines } = await plan();
    return { requestId: 'availability-task', customerId: 'customer', propertyId: 'site', workLines,
      sourceInvoice: { ...ref, workToken: invoice.workToken }, requestedDate: day,
      requestedTime: '09:30', requiredVanId: 'VAN-1', ...patch };
  }
  return { db, call, plan, check };
}

function ok(response) {
  assert.equal(response.status, 200, JSON.stringify(response.body.error));
  return response.body;
}

function reservation({ offer, options }) {
  assert.ok(offer);
  return { requestId: 'confirm-task', offerId: offer.id, offerVersion: offer.version, optionId: options[0].id,
    appointmentText: { customerFacingDescription: 'Two installations', technicianInstructions: 'Check the brackets' } };
}

test('facade resolves repeated units, exact service IDs and sold labels without price, stock or workshop duration', async () => {
  const { db, plan, call } = setup();
  const result = await plan();
  assert.equal(result.requiredSpots, 4);
  assert.deepEqual(result.workLines.map(line => [line.id, line.presetId, line.serviceId, line.quantity, line.label]),
    ['3', '7'].map(id => [id, 'installation_test', 'install', 1, 'install · Ground Floor']));
  assert.ok(!JSON.stringify(result).includes('unitCents'));
  assert.deepEqual([...db.store.keys()].filter(key => key.includes('booking')), []);
  db.write(path, { ...db.read(path), lines: [line('a', 'install', 'service', 2), line('b', 'extended')] });
  assert.equal((await plan()).requiredSpots, 9);
  const legacy = 'DEMAC-INV-2025-000123';
  db.write(base + '/documents/' + legacy, { ...db.read(path), id: legacy, number: legacy });
  assert.equal(ok(await call('get_invoice_work', { id: legacy, version: 2 })).requiredSpots, 9);
});

test('solo invoice booking owns four sellable spots, one link, no parallel charges, and replays once', async () => {
  const { db, call, check } = setup();
  const result = ok(await call('check_availability', await check()));
  const booking = reservation(result);
  const saved = ok(await call('create_appointment_with_text', booking));
  const { appointmentId, appointment } = saved;
  assert.deepEqual(appointment.sourceInvoice, { ...ref, number: ref.id });
  assert.equal(appointment.jobCharges, undefined);
  assert.equal(appointment.workItems.length, 2);
  assert.equal(appointment.workOrders?.length ?? saved.workOrderIds.length, 1);
  assert.equal(db.read(base + '/appointmentInvoices/' + appointmentId).invoiceId, ref.id);
  assert.deepEqual(appointment.capacityLockIds.map(id => db.read('bookingCapacityLocks/' + id).slot).sort(),
    ['09:30', '10:30', '13:30', '14:30']);
  assert.equal(ok(await call('create_appointment_with_text', booking)).replayed, true);
  assert.equal((await call('get_invoice_work', ref)).body.error.details.reason, 'invoice-already-booked');
  const charges = ok(await call('get_appointment_charges', { appointmentId }));
  assert.equal(charges.nativeInvoiceId, ref.id);
  assert.ok(charges.blocker);
  assert.equal((await call('record_appointment_payment', { appointmentId, requestId: 'test-payment' })).body.error.code, 'appointment_already_invoiced');
  assert.ok(![...db.store.keys()].some(key => key.startsWith('payments/')));
});

test('two primary spots require two same-start support spots, with distinct line ownership and no duplicate billing', async () => {
  const { db, call, check } = setup();
  const input = await check({ requiredVanId: 'VAN-2' });
  const short = ok(await call('check_availability', input));
  assert.equal(short.available, false);
  assert.equal(short.metadata.capacitySummary.primarySpots, 2);
  assert.equal(short.metadata.capacitySummary.requiredSpots, 4);
  const expected = short.metadata.supportSlotCandidates.filter(c => c.vanId === 'VAN-3' && ['09:30', '10:30'].includes(c.time)).map(c => c.id);
  assert.equal(expected.length, 2);
  const split = ok(await call('check_availability', { ...input, supportSlotSelections: expected }));
  const booking = reservation(split);
  const saved = ok(await call('create_appointment_with_text', booking));
  assert.equal(saved.appointment.capacityLockIds.length, 4);
  assert.deepEqual(saved.appointment.assignments.map(a => [a.vanId, a.slots]), [['VAN-2', 2], ['VAN-3', 2]]);
  const orders = saved.workOrderIds.map(id => db.read('workOrders/' + id));
  assert.deepEqual(orders.map(o => o.invoiceAssignment.map(l => l.id)), [['3'], ['7']]);
  assert.equal(orders[1].supportNonBillable, true);
  assert.deepEqual(orders[1].notificationRecipients, []);
});

test('access, valid identity, enabled module and complete positive service scope are required', async () => {
  const { db, call } = setup();
  const read = input => call('get_invoice_work', input ?? ref);
  const original = db.read(path);
  for (const patch of [
    { lines: [line('p', 'equipment', 'product'), line('2', 'coat'), line('3', 'removal')] },
    { lines: [line('1', 'missing')] }, { lines: [line('1', 'install', 'service', 1.5)] },
    { type: 'estimate' }, { status: 'draft' }, { sourceAppointmentId: 'existing' },
    { creditedCents: original.totalCents }, { version: 3 },
  ]) {
    db.write(path, { ...original, ...patch });
    assert.equal((await read()).status, 409);
  }
  db.write(path, original);
  assert.equal((await read({ ...ref, id: 'INV-TEST/other/entry' })).status, 409);
  for (const patch of [{ active: false }, { durationMinutes: 60 }, { serviceDefinition: null }]) {
    db.write('services/install', { ...service('Installation', 120), ...patch });
    assert.equal((await read()).body.error.details.reason, 'invoice-service-review');
  }
  for (const profile of [{ role: 'office' }, { role: 'finance', active: true }, { role: 'office', active: false }]) {
    db.write('users/scheduler', profile);
    assert.equal((await read()).status, 403);
  }
  db.write('users/scheduler', { active: true, role: 'owner' });
  process.env.DEMAC_COMMERCIAL_ENABLED = 'false';
  assert.equal((await read()).body.error.details.reason, 'invoice-booking-unavailable');
});

test('customer, property, unit quantities, source and catalog token are binding, no implicit unit fallback', async () => {
  const { db, call, check } = setup();
  const input = await check();
  const [first, last] = input.workLines;
  for (const patch of [
    { customerId: 'other' }, { propertyId: 'site2' }, { sourceInvoice: ref },
    { workLines: [last] }, { workLines: [last, first] },
    { workLines: [{ ...first, quantity: 2 }, last] }, { workLines: [{ ...first, serviceId: 'other' }, last] },
    { workLines: [{ ...first, manualDurationMinutes: 60 }, last] }, { sourcePartialAppointmentId: 'partial' },
  ]) assert.equal((await call('check_availability', { ...input, ...patch })).status, 409);
  assert.ok(![...db.store.keys()].some(k => k.startsWith('bookingOffers/')));
  db.write(path, { ...db.read(path), propertyId: '' });
  const free = await check({ propertyId: 'site2' });
  assert.equal(ok(await call('check_availability', free)).available, true);
  assert.equal((await call('check_availability', { ...free, propertyId: 'foreign' })).status, 409);
  db.write('services/install', service('New duration', 180, { bookingCode: 'installation_test' }));
  assert.equal((await call('check_availability', free)).body.error.details.reason, 'invoice-work-changed');
});

test('a single installation cannot be halved, nor can support start late or span separate vans', async () => {
  const { call, check } = setup();
  const input = await check({ requiredVanId: 'VAN-2', requestedTime: '08:30' });
  const { metadata } = ok(await call('check_availability', input));
  const find = (van, time) => metadata.supportSlotCandidates.find(c => c.time === time && c.vanId === van).id;
  for (const supportSlotSelections of [
    [find('VAN-3', '08:30')],
    [find('VAN-3', '09:30'), find('VAN-3', '10:30')],
    [find('VAN-1', '08:30'), find('VAN-3', '08:30')],
  ]) {
    const rejected = ok(await call('check_availability', { ...input, supportSlotSelections }));
    assert.equal(rejected.available, false);
    assert.equal(rejected.offer, null);
  }
});

test('commit rereads invoice, customer, current profile and durations and rejects hold or extra charges', async () => {
  const { call, check, db } = setup();
  const saved = reservation(ok(await call('check_availability', await check())));
  assert.equal((await call('create_temporary_hold_with_text', saved)).status, 409);
  const create = extras => call('create_appointment_with_text', { ...saved, ...extras });
  const charges = { lines: [{ id: 'a', serviceId: 'install', quantity: 1 }] };
  assert.equal((await create({ charges })).status, 409);
  for (const [key, patch] of [
    [path, { version: 3 }], ['clients/customer', { active: false }], ['properties/site', { active: false }],
    ['services/install', service('New duration', 180, { bookingCode: 'installation_test' })],
  ]) {
    const original = db.read(key);
    db.write(key, { ...original, ...patch });
    const result = await create();
    assert.equal(result.status, 409, key + ' ' + JSON.stringify(result.body.error));
    db.write(key, original);
  }
  db.write('users/scheduler', { role: 'owner' });
  assert.equal((await create()).status, 403);
  assert.ok(![...db.store.keys()].some(k => /^(appointments|bookingCapacityLocks|bookingIdempotency)\//.test(k)));
});

test('different vans racing for the same invoice commit one visit, cancellation permits one new visit', async () => {
  const { call, check, db } = setup();
  const input = await check();
  const bookings = await Promise.all(['VAN-1', 'VAN-3'].map(async requiredVanId =>
    reservation(ok(await call('check_availability', { ...input, requiredVanId })))));
  const outcomes = await Promise.all(bookings.map(b => call('create_appointment_with_text', b)));
  assert.deepEqual(outcomes.map(r => r.status).sort(), [200, 409]);
  assert.equal(outcomes.find(r => r.status === 409).body.error.details.reason, 'invoice-already-booked');
  assert.equal([...db.store.keys()].filter(k => k.startsWith('appointments/')).length, 1);
  const { appointmentId } = outcomes.find(r => r.status === 200).body;
  const [winning, other] = outcomes[0].status === 200 ? bookings : bookings.toReversed();
  db.write('users/scheduler', { role: 'office' });
  assert.equal((await call('create_appointment_with_text', winning)).status, 403);
  db.write('users/scheduler', { role: 'office', active: true });
  ok(await call('cancel_appointment', { appointmentId, requestId: 'cancel-invoice', reason: 'Customer request' }));
  const newVisit = ok(await call('create_appointment_with_text', other));
  assert.notEqual(newVisit.appointmentId, appointmentId);
  assert.equal(db.read(base + '/appointmentInvoices/' + appointmentId).invoiceId, ref.id);
});

test('a regular reschedule can move an invoice visit but cannot drop sold work', async () => {
  const { db, call, check } = setup();
  const input = await check();
  const { appointmentId } = ok(await call('create_appointment_with_text',
    reservation(ok(await call('check_availability', input)))));
  const { sourceInvoice, ...regular } = input;
  const reschedule = async workLines => {
    const offer = ok(await call('check_availability', { ...regular, workLines, appointmentId,
      requiredVanId: 'VAN-3', changeKind: 'customer_reschedule', requestId: 'check-reschedule-' + workLines.length }));
    return call('reschedule_appointment', { ...reservation(offer), appointmentId,
      changeKind: 'customer_reschedule', reason: 'Customer request' });
  };
  assert.equal((await reschedule(input.workLines.slice(0, 1))).body.error.details.reason, 'invoice-work-changed');
  ok(await reschedule(input.workLines));
  const fresh = db.read('appointments/' + appointmentId);
  assert.equal(fresh.primaryVanId, 'VAN-3');
  assert.equal(fresh.sourceInvoice.id, ref.id);
  assert.equal(db.read('workOrders/' + fresh.workOrderIds[0]).invoiceAssignment.length, 2);
});

test('a partial follow-up keeps the original invoice and does not create a new financial projection', async () => {
  const { call, check, db } = setup({ lines: [line('1', 'install', 'service', 2)] });
  const input = await check();
  const { appointmentId } = ok(await call('create_appointment_with_text',
    reservation(ok(await call('check_availability', input)))));
  const original = 'appointments/' + appointmentId;
  db.write(original, { ...db.read(original), date: '2020-01-01' });
  const { outcome } = ok(await call('record_partial_completion', { appointmentId, requestId: 'partial-test-id',
    completedQuantity: 1, actualEndTime: '11:30', reason: 'Customer request' }));
  const { sourceInvoice, ...regular } = input;
  const offer = ok(await call('check_availability', { ...regular, workLines: outcome.remainingWorkLines,
    sourcePartialAppointmentId: appointmentId, requiredVanId: 'VAN-3', requestId: 'remaining-work-test' }));
  const { followUpAppointmentId } = ok(await call('schedule_remaining_work', { ...reservation(offer), appointmentId }));
  const next = db.read('appointments/' + followUpAppointmentId);
  assert.equal(next.jobCharges, undefined);
  assert.equal(next.sourceInvoice.id, ref.id);
  assert.equal(db.read(base + '/appointmentInvoices/' + followUpAppointmentId).invoiceId, ref.id);
  assert.equal((await call('get_invoice_work', ref)).body.error.details.reason, 'invoice-already-booked');
});

test('a fully credited installation drops from scope, partial or inconsistent credits require review', async () => {
  const account = { id: 'income', type: 'income' };
  const lines = ['1', '2'].map(id => ({ ...line(id, 'install'), account, accountId: account.id, totalCents: 12345 }));
  function adjusted(amount) {
    const number = 'DEMAC-CN-2026-000001';
    return { lines, date: '2026-01-01', currency: 'AWG', totalCents: 24690, receivedCents: 0, creditedCents: amount,
      refundedCents: 0, balanceCents: 24690 - amount, refundDueCents: 0, adjustments: [
        { id: number, number, type: 'credit_note', invoiceId: ref.id, customerId: 'customer', currency: 'AWG',
          date: '2026-01-02', createdBy: 'finance', createdAt: '2026-01-02T12:00:00Z', amountCents: amount,
          receivedCentsAtPosting: 0, reference: 'test', reason: 'One unit cancelled',
          lines: [{ lineId: '1', amountCents: amount, account }] },
      ] };
  }
  const { plan, call, db } = setup(adjusted(12345));
  const scope = await plan();
  assert.equal(scope.requiredSpots, 2);
  assert.deepEqual(scope.workLines.map(line => line.id), ['2']);
  for (const patch of [adjusted(5000), { ...adjusted(12345), balanceCents: 0 }, { adjustments: [] }]) {
    db.write(path, { ...db.read(path), ...patch });
    assert.equal((await call('get_invoice_work', ref)).body.error.details.reason, 'invoice-credit-review');
  }
});

test('confirmation by offer ID checks for revoked tokens even when the browser sends no invoice data', async () => {
  const { db, call, check } = setup();
  const booking = reservation(ok(await call('check_availability', await check())));
  const revoked = createOfficeBookingAuthorityFacade({ db, verifyIdToken: async (token, checkRevoked) => {
    if (checkRevoked) throw new Error('Revoked');
    return { uid: token };
  } });
  for (const action of ['create_appointment', 'create_appointment_with_text']) {
    const result = await revoked.handle({ method: 'POST', headers: { authorization: 'Bearer scheduler' },
      body: { action, data: booking } });
    assert.equal(result.status, 401);
  }
  assert.ok(![...db.store.keys()].some(k => k.startsWith('appointments/')));
});

test('Field shows only the current van allocation without mutating notes or billing, including after split to solo', async () => {
  const { call, check, db } = setup({ lines: [line('1', 'install'), { ...line('2', 'install'), label: 'Second Floor installation' }] });
  const input = await check({ requiredVanId: 'VAN-2' });
  const { metadata } = ok(await call('check_availability', input));
  const supportSlotSelections = metadata.supportSlotCandidates
    .filter(c => c.vanId === 'VAN-3' && ['09:30', '10:30'].includes(c.time)).map(c => c.id);
  const split = ok(await call('check_availability', { ...input, supportSlotSelections }));
  const booking = reservation(split);
  const { appointmentId, workOrderIds } = ok(await call('create_appointment_with_text', booking));
  const identity = normalizeFieldIdentity({ uid: 'scheduler', profile: { active: true, role: 'office_operator' }, decoded: {} });
  const jobs = await loadAssignedSchedule(db, identity, day, day);
  const [primary, helper] = workOrderIds.map(id => jobs.find(job => job.workOrderId === id));
  assert.equal(primary.vanWorkSummary, '1 × install · Ground Floor · 2 cupos');
  assert.equal(helper.vanWorkSummary, '1 × Second Floor installation · 2 cupos');
  for (const [job, name, other, peer] of [[primary, 'Van 2', helper, 'Van 3'], [helper, 'Van 3', primary, 'Van 2']]) {
    assert.ok(job.technicianInstructions.startsWith(name + ' · ' + job.vanWorkSummary));
    assert.ok(job.technicianInstructions.includes(peer + ' hará otro trabajo en la misma dirección'));
    assert.ok(job.technicianInstructions.includes(other.vanWorkSummary.split(' · 2 cupos')[0]));
    assert.ok(job.technicianInstructions.endsWith('Check the brackets'));
  }
  assert.equal((await loadAssignedJob(db, identity, helper.workOrderId)).technicianInstructions, helper.technicianInstructions);
  assert.equal(primary.plannedWork.length, 2);
  assert.deepEqual(helper.plannedWork, []);
  for (const job of [primary, helper]) {
    assert.equal(job.customerFacingDescription, 'Two installations');
    assert.equal(db.read('workOrders/' + job.workOrderId).technicianInstructions, 'Check the brackets');
  }
  const { sourceInvoice, ...regular } = input;
  const solo = ok(await call('check_availability', { ...regular, appointmentId, requiredVanId: 'VAN-1',
    workLines: input.workLines.map(line => ({ ...line, technicianInstructions: 'Check the brackets' })),
    changeKind: 'customer_reschedule', requestId: 'reschedule-solo-check' }));
  ok(await call('reschedule_appointment', { ...reservation(solo), appointmentId,
    changeKind: 'customer_reschedule', reason: 'New time' }));
  const updated = (await loadAssignedSchedule(db, identity, day, day)).filter(job => job.appointmentId === appointmentId);
  assert.equal(updated.length, 1);
  assert.equal(updated[0].technicianInstructions, 'Check the brackets');
  assert.equal(updated[0].plannedWork.length, 2);
});

async function splitAfternoon(lines) {
  const { db, call, check } = setup({ lines });
  const input = await check({ requestedTime: '13:30', requiredVanId: 'VAN-3' });
  const first = ok(await call('check_availability', input));
  const supportSlotSelections = first.metadata.supportSlotCandidates
    .filter(c => c.vanId === 'VAN-1' && ['13:30','14:30'].includes(c.time)).map(c => c.id);
  assert.equal(supportSlotSelections.length, 2);
  const booking = reservation(ok(await call('check_availability', { ...input, supportSlotSelections })));
  const save = invoiceEquipment => call('create_appointment_with_text', { ...booking, invoiceEquipment });
  return { db, input, save };
}

test('two vans keep sold 12K and customer 18K separate, including after confirmation retries', async () => {
  const { db, input, save } = await splitAfternoon([
    { ...line('ac','equipment','product'), guided: { role:'main', group:'a', capacity:12000, installation:'standard' } },
    { ...line('new','install'), label:'Standard Installation', guided:{ role:'installation', group:'a' } },
    { ...line('owned','install'), label:'Standard Installation', guided:{ role:'main', group:'b', capacity:18000, installation:'standard' } },
  ]);
  assert.deepEqual(input.workLines.map(l => [l.label,l.equipmentSource]), [
    ['12K BTU Standard Installation','demac'], ['18K BTU Standard Installation','customer'],
  ]);
  const choices = [{ lineId:'new', unit:1, source:'demac' }, { lineId:'owned', unit:1, source:'customer' }];
  for (const invalid of [[], choices.slice(1), [choices[0],choices[0]], choices.slice().reverse(),
    [{...choices[0],source:'customer'},choices[1]], [choices[0],{...choices[1],source:'free text'}]]) {
    assert.equal((await save(invalid)).body.error.details.reason,'invoice-equipment-changed');
  }
  assert.equal([...db.store.keys()].filter(k => k.startsWith('appointments/')).length,0);
  const saved = ok(await save(choices));
  assert.equal(ok(await save(choices)).replayed,true);
  assert.equal((await save([choices[0],{...choices[1],source:'demac'}])).body.error.code,'idempotency_conflict');
  assert.equal(saved.appointment.capacityLockIds.length,4);
  const id = normalizeFieldIdentity({uid:'scheduler',profile:{active:true,role:'office_operator'},decoded:{}});
  const jobs = (await loadAssignedSchedule(db,id,day,day)).filter(job => job.appointmentId === saved.appointmentId);
  assert.equal(jobs.length,2);
  for (const job of jobs) {
    const primary = job.vanId === 'VAN-3';
    assert.equal(job.vanWorkQuantity,1);
    assert.match(job.vanWorkSummary,primary ? /12K.*DEMAC.*2 cupos/ : /18K.*cliente.*2 cupos/);
    assert.match(job.technicianInstructions,primary ? /Van 1.*18K.*cliente/ : /Van 3.*12K.*DEMAC/);
    assert.match(job.technicianInstructions,/Cada equipo instala un aire distinto/);
    assert.equal(job.customerFacingDescription,'Two installations');
    assert.equal(job.time,'13:30');
    assert.equal(job.endTime,'15:30');
  }
});

test('two identical installs on one line keep separate equipment origins by unit', async () => {
  const { db, save } = await splitAfternoon([line('both','install','service',2)]);
  const choices = [{ lineId:'both', unit:1, source:'customer' },{ lineId:'both', unit:2, source:'demac' }];
  const saved = ok(await save(choices));
  assert.deepEqual(saved.workOrderIds.map(id=>db.read('workOrders/'+id).invoiceAssignment[0].equipmentSource),['customer','demac']);
  const { retainedInvoiceWork } = require('./bookingInvoice');
  const apt = saved.appointment;
  const moved = retainedInvoiceWork(apt, { workLines:apt.workItems }, { ...apt, time:apt.startTime, assignments:apt.assignments.slice().map((lane,i)=>({...lane,vanId:'VAN-'+(i+4)})) });
  assert.deepEqual(moved.groups.map(lines=>lines[0].equipmentSource),['customer','demac']);
});
