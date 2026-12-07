'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { test } = require('node:test');
const { notificationCompatibility } = require('./whatsapp-reconnect-notification-compat.cjs');

const root = path.resolve(__dirname, '..');
const reviewed = 'dd1b4705fb27522179341ef7fa1fba3b8da54520';
// Historical release recovery artifact 11774320564 and October fleet audit.
const archivedReminder = 'd83185a86d15e8ab12b95f7ec717bce4321c08d4';
const archivedService = '38533a88da1bf7367e94d6a79611205d54ac5383';
const blob = (ref, file) => execFileSync('git', ['show', ref + ':functions/' + file], { cwd: root });

function sample(name, file, ref) {
  return { name, file, current: blob(ref, file), approved: blob(reviewed, file) };
}

test('the active scheduled reminder uses the reviewed scheduler event time and preserves the other export byte for byte', () => {
  const input = sample('sendDailyAppointmentReminders', 'appointmentNotifications.js', archivedReminder);
  const result = notificationCompatibility(input);
  const marker = 'exports.sendDailyAppointmentReminders = onSchedule(';
  const [confirmation, handler] = result.toString().split(marker);
  assert.equal(confirmation, input.current.toString().split(marker)[0]);
  assert.equal(handler, input.approved.toString().split(marker)[1]);
  assert.match(handler, /sourceOccurredAtMs: scheduledTime.getTime\(\)/);
  assert.deepEqual(notificationCompatibility({ ...input, current: result }), result);
  assert.equal(notificationCompatibility({ ...input, name: 'officeBookingAuthority' }), null);
  assert.equal(notificationCompatibility({ ...input, name: 'queueAppointmentConfirmation' }), null);
});

test('office and reminder use the reviewed clock propagation without introducing new monitor writes', () => {
  for (const name of ['officeBookingAuthority', 'sendDailyAppointmentReminders']) {
    const input = sample(name, 'appointmentNotificationService.js', archivedService);
    const result = notificationCompatibility(input);
    // Independently project the reviewed result by subtracting only its
    // confirmation monitoring fields, which were absent from these targets.
    const projected = input.approved.toString()
      .replaceAll('requestedByName, sourceVersionMs, sourceOccurredAtMs', 'requestedByName, sourceOccurredAtMs')
      .split('\n').filter(line => line.trim() !== 'sourceVersionMs,' && !line.includes('monitoringSourceVersionMs:')).join('\n');
    assert.equal(result.toString(), projected);
    assert.deepEqual(notificationCompatibility({ ...input, current: result }), result);
    assert.equal(notificationCompatibility({ ...input, current: Buffer.concat([input.current, Buffer.from('\n')]) }), null);
    assert.equal(notificationCompatibility({ ...input, approved: Buffer.concat([input.approved, Buffer.from('\n')]) }), null);
    assert.equal(notificationCompatibility({ ...input, name: 'queueAppointmentConfirmation' }), null);
  }
});

test('delayed pre-cutoff reminders are suppressed and new office requests are eligible', async () => {
  const { runInNewContext } = require('node:vm');
  const { ReferenceDb } = require('../functions/test-support/referenceDb.cjs');
  const { BEFORE_RECONNECTION, suppressionReason } = require('../functions/whatsappReconnectDispatch.js');
  const fieldValue = { serverTimestamp: () => 1 };
  const logger = { info() {}, warn() {}, error() {} };
  const eventTime = '2026-12-07T12:30:00Z';
  const cutoff = Date.parse('2026-12-07T13:00:00Z');
  const writtenAt = cutoff + 5000;
  const order = { id: 'order', date: '2026-12-08', time: '08:30', clientId: 'client' };
  const db = new ReferenceDb({ 'workOrders/order': order, 'clients/client': { phone: '123', name: 'Fixture' } });
  const writes = [];

  function load(input, dependencies) {
    const module = { exports: {} };
    function loadDependency(id) {
      assert.ok(Object.hasOwn(dependencies, id), 'Unexpected dependency ' + id);
      return dependencies[id];
    }
    runInNewContext(notificationCompatibility(input).toString(), { module, exports: module.exports, require: loadDependency });
    return module.exports;
  }
  const service = load(sample('officeBookingAuthority', 'appointmentNotificationService.js', archivedService), {
    'firebase-admin/firestore': { FieldValue: fieldValue }, 'firebase-functions/logger': logger,
    './operatingCalendarService': require('../functions/operatingCalendarService.js'),
    './appointmentCommunicationRenderer': require('../functions/appointmentCommunicationRenderer.js'),
    './bookingLocationDisplay': require('../functions/bookingLocationDisplay.js'),
    './whatsappTransactionalService': {
      normalizeWhatsAppPhone: String, safeDocumentId: String,
      createWhatsAppTransactionalService: () => ({
        async queueTransactionalMessage({ queueId, metadata }) {
          writes.push({ id: queueId, createTime: writtenAt, data: () => ({ ...metadata, createdAt: writtenAt }) });
          return { queueId, queued: true, created: true };
        },
      }),
    },
  });
  const handler = load(sample('sendDailyAppointmentReminders', 'appointmentNotifications.js', archivedReminder), {
    'firebase-admin/firestore': { FieldValue: fieldValue, getFirestore: () => db }, 'firebase-functions/logger': logger,
    'firebase-functions/v2/firestore': { onDocumentWritten: (_, fn) => fn },
    'firebase-functions/v2/scheduler': { onSchedule: (_, fn) => fn },
    './appointmentNotificationService': service,
    './technicianScheduleChangeService': { createTechnicianScheduleChangeService: () => ({}) },
    './operatingCalendarService': { createOperatingCalendarService: () => ({
      nextOpenDate(runDate) { assert.equal(runDate, '2026-12-07'); return order.date; },
    }) },
  });
  await handler.sendDailyAppointmentReminders({ scheduleTime: eventTime });
  const manual = service.createAppointmentNotificationService({ db });
  await manual.queueConfirmationForOrder({ order, eventId: 'old-confirmation', sourceVersionMs: cutoff - 1 });
  await manual.queueReminderForOrder({ order, eventId: 'new-reminder', sourceOccurredAtMs: cutoff + 1 });
  assert.deepEqual(writes.map(row => row.data().sourceOccurredAtMs), [Date.parse(eventTime), cutoff - 1, cutoff + 1]);
  assert.deepEqual(writes.map(row => suppressionReason(row, { effectiveFrom: cutoff }, writtenAt)),
    [BEFORE_RECONNECTION, BEFORE_RECONNECTION, null]);
});
