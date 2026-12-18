'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { TransactionalFirestore } = require('./test-support/transactionalFirestore');
const { resolveBookingChangeAudience } = require('./bookingChangeRecipients');
const { resolveAppointmentRecipients } = require('./customerContactDirectory');

function fixture() {
  const appointment = { appointmentId: 'A', customerId: 'owner', propertyId: 'site', workOrderIds: ['W'],
    status: 'confirmed', date: '2026-12-19', startTime: '10:30' };
  const order = { id: 'W', appointmentId: 'A', clientId: 'owner', propertyId: 'site',
    appointmentAssignmentRole: 'primary', confirmationNotifications: { queueIds: ['initial'] },
    notificationRecipients: [{ id: 'client-owner', sendConfirmation: true, whatsapp: '+12025550101' }] };
  const initial = { notificationType: 'appointment-confirmation', reason: 'appointment-created', status: 'delivered',
    clientId: 'owner', appointmentId: 'A', workOrderId: 'W', recipientId: 'contact-keys', recipientSourceId: 'keys',
    recipientType: 'contact', to: '12025550102' };
  const contact = { clientId: 'owner', name: 'Demo access', whatsapp: '+1 (202) 555-0102' };
  const assignment = { clientId: 'owner', contactId: 'keys', scope: 'property', propertyId: 'site', role: 'Access' };
  const seed = {
    'clients/owner': { name: 'Demo owner', phone: '+12025550101', preferredLanguage: 'Español' },
    'properties/site': { clientId: 'owner', active: true },
    'contacts/keys': contact,
    'contactPropertyAssignments/keys': assignment,
    'whatsappOutboundQueue/initial': initial,
  };
  const read = (db = new TransactionalFirestore(seed)) =>
    db.runTransaction(transaction => resolveBookingChangeAudience({ db, transaction, appointment, order }));
  return { appointment, order, initial, contact, assignment, seed, read };
}

test('a verified original is distinct from a reminder, default, queued or failed preference', async () => {
  const { read, order, seed, initial } = fixture();
  order.confirmationNotifications.queueIds.push('later');
  seed['whatsappOutboundQueue/later'] = { ...initial, reason: 'appointment-updated', recipientType: 'client',
    recipientId: 'client-owner', recipientSourceId: 'owner', to: '12025550101' };
  const db = new TransactionalFirestore(seed);
  const { customerName, recipients } = await read(db);
  assert.equal(customerName, 'Demo owner');
  assert.deepEqual(recipients.map(item => [item.id, item.phone, item.originalConfirmation, item.preferredLanguage]),
    [['client-owner', '12025550101', false, 'es'], ['contact-keys', '12025550102', true, 'es']]);
  assert.equal(db.revision, 0);
  assert.equal(order.notificationRecipients[0].sendConfirmation, true);
  for (const patch of [
    { status: 'queued' }, { status: 'processing' }, { status: 'failed' }, { status: 'cancelled' },
    { reason: 'appointment-updated' }, { notificationType: 'appointment-reminder' }, { to: '+12025550103' },
    { clientId: 'other' }, { appointmentId: 'B' }, { workOrderId: 'X' }, { recipientId: 'contact-another' },
    { recipientSourceId: 'different' }, { recipientType: 'client' }, { recipientId: null, recipientSourceId: null },
  ]) {
    seed['whatsappOutboundQueue/initial'] = { ...initial, ...patch };
    assert.equal((await read()).recipients.some(item => item.originalConfirmation), false, JSON.stringify(patch));
  }
  seed['whatsappOutboundQueue/initial'] = { ...initial, status: 'sent', reason: 'appointment-confirmed' };
  assert.equal((await read()).recipients[1].originalConfirmation, true);
});

test('one recipient per normalized phone, with the original addressee taking precedence over the owner', async () => {
  const { read, seed, initial, contact } = fixture();
  seed['clients/owner'].phone = '+2975550102';
  contact.whatsapp = '555-0102';
  initial.to = '2975550102';
  const { recipients } = await read();
  assert.equal(recipients.length, 1);
  assert.deepEqual([recipients[0].sourceId, recipients[0].phone, recipients[0].originalConfirmation], ['keys', '2975550102', true]);
  initial.recipientId = 'contact-somebody-else';
  assert.equal((await read()).recipients[0].originalConfirmation, false);
});

test('holds allow only live contacts without reviving a historic confirmation or enabling notifications', async () => {
  const { read, appointment, order } = fixture();
  appointment.status = 'temporary_hold';
  order.whatsappNotificationsEnabled = false;
  order.notificationRecipients = [];
  const before = structuredClone(order);
  const { recipients } = await read();
  assert.equal(recipients.length, 2);
  assert.ok(recipients.every(item => !item.originalConfirmation));
  assert.deepEqual(order, before);
});

test('exclude neighboring dwellings, unrelated properties and unassigned contacts even if stored as visit parties', async () => {
  const { appointment, order, seed, read, contact, assignment } = fixture();
  appointment.dwellingId = order.dwellingId = 'D';
  appointment.requesterId = 'contact:neighbor';
  seed['properties/site'].hasIndependentDwellings = true;
  seed['properties/site/dwellings/D'] = { clientId: 'owner', propertyId: 'site', active: true };
  assignment.dwellingId = 'D';
  for (const [id, scope] of Object.entries({
    neighbor: { dwellingId: 'other' }, other: { propertyId: 'other-site' }, archived: { active: false },
    foreign: { clientId: 'unrelated' }, manager: { scope: 'all_properties', dwellingId: '' },
  })) {
    seed['contacts/' + id] = { ...contact, name: 'Demo ' + id, whatsapp: '+12025550109' };
    seed['contactPropertyAssignments/' + id] = { ...assignment, contactId: id, ...scope };
  }
  seed['contacts/unassigned'] = { ...contact, whatsapp: '+12025550104' };
  assert.deepEqual((await read()).recipients.map(item => item.sourceId), ['owner', 'manager', 'keys']);
  seed['properties/site/dwellings/D'].clientId = 'other';
  assert.deepEqual((await read()).recipients, []);
});

test('missing, inconsistent, inactive, support or historical records expose no choices', async () => {
  for (const mutate of [
    f => { delete f.seed['clients/owner']; },
    f => { delete f.seed['properties/site']; },
    f => { f.seed['clients/owner'].active = false; },
    f => { f.seed['properties/site'].active = false; },
    f => { f.seed['properties/site'].clientId = 'other'; },
    f => { f.seed['properties/site'].hasIndependentDwellings = true; },
    f => { f.appointment.dwellingId = 'unverified'; },
    f => { f.order.propertyId = 'other'; }, f => { f.order.clientId = 'other'; },
    f => { f.order.appointmentId = 'other'; }, f => { f.order.id = 'other'; },
    f => { f.order.appointmentAssignmentRole = 'support'; }, f => { f.order.customerCommunicationOwner = false; },
    f => { f.appointment.status = 'cancelled'; }, f => { f.order.backdated = true; },
  ]) {
    const f = fixture();
    mutate(f);
    assert.deepEqual(await f.read(), { customerName: '', recipients: [] });
  }
});

test('a snapshot cannot resurrect a missing or removed relationship, even through a stale legacy projection', async () => {
  const { order, seed, read, assignment, contact } = fixture();
  order.notificationRecipients.push({ id: 'contact-keys', sourceId: 'keys', phone: contact.whatsapp, sendConfirmation: true });
  seed['properties/site'].contacts = [{ ...contact, id: 'old-keys' }];
  assignment.active = false;
  assert.deepEqual((await read()).recipients.map(item => item.sourceId), ['owner']);
  assignment.active = true;
  delete seed['contacts/keys'];
  assert.deepEqual((await read()).recipients.map(item => item.sourceId), ['owner']);
  delete seed['contactPropertyAssignments/keys'];
  assert.deepEqual((await read()).recipients.map(item => item.sourceId), ['owner', 'old-keys']);
});

test('reject malformed numbers and group destinations rather than stripping them into a phone', async () => {
  const { contact, read } = fixture();
  for (const raw of ['123', '+5550101', '12025550102@g.us', '12025550102 ext. 4', 'invalid', '0'.repeat(10), '1'.repeat(16)]) {
    contact.whatsapp = raw;
    assert.deepEqual((await read()).recipients.map(item => item.sourceId), ['owner']);
  }
});

test('identity, language, number, appointment and change revisions are bound to each choice', async () => {
  const { read, seed, appointment, order, contact } = fixture();
  const current = async () => (await read()).recipients[1].recipientKey;
  const first = await current();
  assert.match(first, /^[a-f0-9]{48}$/);
  assert.equal(await current(), first);
  for (const edit of [
    () => { contact.name = 'Updated name'; }, () => { contact.whatsapp = '+12025550105'; },
    () => { seed['clients/owner'].preferredLanguage = 'Nederlands'; },
    () => { order.lastOfficeScheduleChangeId = 'another-event'; },
    () => { appointment.appointmentId = order.appointmentId = 'B'; },
  ]) {
    const before = await current();
    edit();
    assert.notEqual(await current(), before);
  }
  assert.equal((await read()).recipients[1].originalConfirmation, false);
});

test('linked customer and directory reads share a transaction and do not mutate previous recipient snapshots', async () => {
  const { seed, appointment, order, contact } = fixture();
  contact.linkedCustomerId = 'person';
  seed['clients/person'] = { name: 'Demo linked', whatsapp: '+12025550109', preferredLanguage: 'Papiamento' };
  const db = new TransactionalFirestore(seed);
  await db.runTransaction(async transaction => {
    const refs = [];
    const reader = { get(ref) { refs.push(ref.path); return transaction.get(ref); } };
    const options = { clientId: 'owner', propertyId: 'site', transaction: reader };
    const before = await resolveAppointmentRecipients(db, options);
    assert.equal(before[1].name, 'Demo linked');
    assert.deepEqual(refs.sort(), ['clients/owner', 'clients/person', 'contactPropertyAssignments', 'contacts', 'properties/site']);
    const audience = await resolveBookingChangeAudience({ db, transaction: reader, appointment, order });
    assert.deepEqual(audience.recipients.map(item => item.preferredLanguage), ['es', 'pap']);
    assert.equal(audience.recipients[1].phone, '12025550109');
    assert.equal(audience.recipients[1].originalConfirmation, false);
    assert.equal(before[1].phone, '+12025550109');
  });
  db.write('clients/person', { ...seed['clients/person'], active: false });
  const { recipients } = await db.runTransaction(transaction => resolveBookingChangeAudience({ db, transaction, appointment, order }));
  assert.deepEqual(recipients.map(item => item.sourceId), ['owner']);
});

test('multiple successful initial destinations remain identifiable without using a later update as evidence', async () => {
  const { seed, initial, order, read } = fixture();
  const ids = ['initial', 'also-sent'];
  order.confirmationNotifications = { latestQueueIds: ids };
  seed['whatsappOutboundQueue/also-sent'] = { ...initial, status: 'read', recipientId: 'client-owner',
    recipientType: 'client', recipientSourceId: 'owner', to: '12025550101' };
  assert.deepEqual((await read()).recipients.map(item => item.originalConfirmation), [true, true]);
});

test('a stored alias cannot substitute an unassigned contact or redirect to a nested record', async () => {
  const { contact, seed, read } = fixture();
  seed['contacts/third-party'] = { ...contact, id: 'keys', whatsapp: '+12025550107' };
  assert.equal((await read()).recipients[1].phone, '12025550102');
  contact.linkedCustomerId = 'owner/private/other';
  seed['clients/owner/private/other'] = { name: 'Not a client', phone: '+12025550107' };
  assert.deepEqual((await read()).recipients.map(item => item.sourceId), ['owner']);
});

test('a legacy contact without an explicit ID retains the original generated identity only when unambiguous', async () => {
  const { seed, read, initial } = fixture();
  delete seed['contactPropertyAssignments/keys'];
  const legacy = { name: 'Legacy person', phone: '5550102' };
  seed['properties/site'].contacts = [legacy];
  const db = new TransactionalFirestore(seed);
  const [, created] = await db.runTransaction(transaction => resolveAppointmentRecipients(db,
    { transaction, clientId: 'owner', propertyId: 'site' }));
  assert.match(created.id, /^legacy-contact-/);
  Object.assign(initial, { recipientId: created.id, recipientSourceId: created.sourceId, to: '2975550102' });
  const [, offered] = (await read()).recipients;
  assert.equal(offered.id, created.id);
  assert.equal(offered.originalConfirmation, true);
  seed['properties/site'].contacts = [{ ...legacy, id: 'same' }, { ...legacy, id: 'same', phone: '5550103' }];
  assert.deepEqual((await read()).recipients.map(item => item.sourceId), ['owner']);
});
