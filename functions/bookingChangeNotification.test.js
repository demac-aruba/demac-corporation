'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { TransactionalFirestore } = require('./test-support/transactionalFirestore');
const { createOfficeBookingApi } = require('./officeBookingAuthority');
const { renderScheduleChangeText } = require('./appointmentCommunicationRenderer');
const { automaticConfirmationPlan } = require('./appointmentNotificationService');
const { appointmentSuppression } = require('./whatsappReconnectDispatch');

function fixture({ hold = false } = {}) {
  const change = { appointmentId: 'A', changeId: 'LIFE-MOVE-1' };
  const date = '2098-12-19';
  const event = { id: change.changeId, at: '2098-12-18T13:00:00Z', actorId: 'staff', kind: 'operational_move',
    from: { dateKey: date, primaryStart: '08:30', primaryVanId: 'VAN-3' },
    to: { dateKey: date, primaryStart: '10:30', primaryVanId: 'VAN-4' }, note: 'PRIVATE', swapWithAppointmentId: 'PRIVATE-B' };
  const order = {
    appointmentId: 'A', clientId: 'owner', propertyId: 'P', status: hold ? 'Reserva temporal' : 'Confirmada',
    date, time: '10:30', lastOfficeScheduleChangeId: event.id, lastOfficeTimeChangeId: event.id,
    lastOfficeTimeChangedAtIso: event.at, appointmentAssignmentRole: 'primary', technicianInstructions: 'PRIVATE',
    vanId: 'VAN-4', whatsappNotificationsEnabled: !hold,
  };
  const appointment = {
    appointmentId: 'A', customerId: 'owner', propertyId: 'P', status: hold ? 'temporary_hold' : 'confirmed',
    date, startTime: '10:30', workOrderIds: ['W'], lastLifecycleSource: 'office-scheduling', lifecycleHistory: [event],
  };
  const db = new TransactionalFirestore({
    'users/staff': { active: true, name: 'Demo', role: 'office_operator' },
    'users/other': { active: true, role: 'admin' },
    'clients/owner': { name: 'Test Owner', preferredLanguage: 'es', phone: '12025550101' },
    'properties/P': { clientId: 'owner' },
    'appointments/A': appointment,
    'workOrders/W': order,
    'contacts/guest': { clientId: 'owner', name: 'Test Guest', whatsapp: '12025550102', preferredLanguage: 'nl' },
    'contactPropertyAssignments/guest': { clientId: 'owner', propertyId: 'P', contactId: 'guest', role: 'Guest' },
  });
  const api = createOfficeBookingApi({ db, verifyIdToken: async uid => ({ uid, role: 'admin' }) });
  const call = (action, data, uid = 'staff') => api.handle({ method: 'POST', headers: { authorization: 'Bearer ' + uid }, body: { action, data } });
  const preview = (extra, uid) => call('get_change_recipients', { ...change, ...extra }, uid);
  const send = (keys, extra, uid) => call('send_change_notification', {
    ...change, recipientKeys: keys, confirmed: true, requestId: 'office-1', ...extra,
  }, uid);
  const rows = () => [...db.store].filter(([path]) => path.startsWith('whatsappOutboundQueue/')).map(([, row]) => row);
  return { db, change, order, appointment, preview, send, rows };
}

test('confirming a move is distinct from requesting WhatsApp, with server-owned phones, content and actor', async () => {
  const { db, preview, send, rows, order } = fixture();
  const injected = { actor: { id: 'other' }, message: 'PRIVATE', phone: '12025550105', to: '12025550106', confirmed: true };
  const { status, body } = await preview(injected);
  assert.equal(status, 200);
  assert.equal(body.recipients.length, 2);
  assert.equal(db.revision, 0);
  assert.equal(automaticConfirmationPlan({ ...order, time: '08:30', lastOfficeScheduleChangeId: null }, order), null);
  const [owner, contact] = body.recipients;
  assert.match(owner.message, /Hola Test Owner/);
  assert.match(contact.message, /Hallo Test Guest/);
  const response = await send([contact.recipientKey], injected);
  assert.equal(response.status, 200);
  const [row] = rows();
  assert.equal(rows().length, 1);
  assert.equal(row.to, contact.phone);
  assert.equal(row.text, contact.message);
  assert.equal(row.requestedById, 'staff');
  assert.equal(row.createdByUserId, 'staff');
  assert.doesNotMatch(row.text, /VAN-|Test Owner|PRIVATE/);
  assert.deepEqual(db.read('workOrders/W'), order);
  assert.equal(await db.runTransaction(tx => appointmentSuppression(tx, db, row)), null);
  db.write('workOrders/W', { ...order, time: '09:30' });
  assert.ok(await db.runTransaction(tx => appointmentSuppression(tx, db, row)));
});

test('invalid or absent operator consent, conflicting contacts and mismatched change IDs cause no writes', async () => {
  const { db, preview, send, rows } = fixture();
  const [key] = (await preview()).body.recipients.map(r => r.recipientKey);
  for (const extra of [{ confirmed: undefined }, { confirmed: 'yes' }, { confirmed: false }, { requestId: 'no' },
    { recipientKeys: [] }, { recipientKeys: [key, key] }, { recipientKeys: [key, 'a'.repeat(64)] },
    { recipientKeys: ['12025550102'] }, { changeId: 'LIFE-MOVE-2' }, { appointmentId: '../W' }]) {
    assert.equal((await send([key], extra)).status, 409);
  }
  assert.equal(db.revision, 0);
  assert.deepEqual(rows(), []);
});

test('stale token claims, disabled staff and another operator cannot send for this action', async () => {
  const { db, preview, send, rows } = fixture();
  const keys = (await preview()).body.recipients.map(r => r.recipientKey);
  for (const [uid, expected] of [['missing', 403], ['other', 409]]) {
    assert.equal((await preview(undefined, uid)).status, expected);
    assert.equal((await send(keys, {}, uid)).status, expected);
  }
  for (const user of [{ role: 'office' }, { role: 'office', active: false }, { role: 'technician', active: true }]) {
    db.write('users/staff', user);
    assert.equal((await preview()).status, 403);
    assert.equal((await send(keys)).status, 403);
  }
  assert.deepEqual(rows(), []);
});

test('disabled channel and a provider without an approved template fail without a fallback confirmation', async () => {
  const { db, preview, send, rows } = fixture({ hold: true });
  const keys = (await preview()).body.recipients.map(r => r.recipientKey);
  for (const [settings, reason] of [
    [{ transactionalOutboundEnabled: false }, 'whatsapp-disabled'], [{ transactionalProvider: 'meta' }, 'whatsapp-provider-unsupported'],
  ]) {
    db.write('businessSettings/whatsapp', settings);
    const result = await send(keys);
    assert.equal(result.status, 409);
    assert.equal(result.body.error.details.reason, reason);
    assert.equal(rows().length, 0);
  }
  db.write('businessSettings/whatsapp', { transactionalProvider: 'wacli' });
  assert.equal((await send(keys)).body.queuedCount, 2);
  assert.equal(db.read('appointments/A').status, 'temporary_hold');
  assert.match(rows().find(r => r.languageCode === 'es').text, /pendiente de confirmación/);
});

test('all selected contacts are rechecked together, including role, language, phone and membership', async () => {
  for (const [path, patch] of [['contacts/guest', { preferredLanguage: 'es' }], ['contacts/guest', { name: 'Changed' }],
    ['contacts/guest', { whatsapp: '12025550109' }], ['contactPropertyAssignments/guest', { active: false }],
    ['contactPropertyAssignments/guest', { role: 'Changed' }], ['clients/owner', { active: false }],
    ['properties/P', { clientId: 'other' }], ['workOrders/W', { status: 'Cancelada' }],
    ['workOrders/W', { lastOfficeTimeChangeId: 'newer' }], ['workOrders/W', { customerCommunicationOwner: false }],
    ['workOrders/W', { appointmentAssignmentRole: 'support' }], ['appointments/A', { backdated: true }],
    ['appointments/A', { status: 'cancelled' }], ['appointments/A', { startTime: '09:30' }]]) {
    const { db, preview, send, rows } = fixture();
    const keys = (await preview()).body.recipients.map(r => r.recipientKey);
    db.write(path, { ...db.read(path), ...patch });
    assert.equal((await send(keys)).status, 409, path + JSON.stringify(patch));
    assert.deepEqual(rows(), []);
  }
});

test('concurrent selections cannot create extra messages or replace the successful receipt', async () => {
  const { preview, send, rows } = fixture();
  const keys = (await preview()).body.recipients.map(r => r.recipientKey);
  const results = await Promise.all(keys.map((key, i) => send([key], { requestId: 'request-' + i })));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const winner = results.findIndex(r => r.status === 200);
  assert.equal((await send([keys[winner]], { requestId: 'lost-ack' })).body.replayed, true);
  assert.equal(rows().length, 1);
  assert.equal((await preview()).body.queuedCount, 1);
});

test('all four languages present both dates and times without any dispatch information', () => {
  const sample = { name: 'Demo', previousDate: '2098-12-19', previousTime: '08:30', date: '2098-12-21', time: '10:30',
    note: 'PRIVATE', van: 'VAN-5', counterpart: 'PRIVATE' };
  for (const languageCode of ['es', 'en', 'pap', 'nl']) {
    const message = renderScheduleChangeText({ ...sample, languageCode, status: 'confirmed' });
    const hold = renderScheduleChangeText({ ...sample, languageCode, status: 'temporary_hold' });
    assert.notEqual(hold, message);
    for (const text of [hold, message]) {
      assert.match(text, /19.+8:30[\s\S]*21.+10:30/);
      assert.doesNotMatch(text, /PRIVATE|VAN-|técnico|technician/);
    }
  }
});
