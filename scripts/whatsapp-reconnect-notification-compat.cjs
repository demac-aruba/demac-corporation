'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

// These independently deployed entry points predate the monitoring fields on
// the confirmation trigger. Bind both the live baseline and the produced bytes.
const reminder = {
  file: 'appointmentNotifications.js',
  historical: '57e3eb73fea79860f4d3a6b910f52e79fff8eef6abfb1bcba9e76b4a418deea6',
  reviewed: 'edf4f396759a2fc89ce80730ddeb1adb2ebcc8470d6c1cf62e71611f64ab4c33',
  candidate: '11b342b702947274639c46609cc471d46cf2908793e52e6e3894faac7da4f185',
};
const service = {
  file: 'appointmentNotificationService.js',
  historical: 'b69ed8649fc069a5d3271928846eba642ede3d5dd107a329a196040ca94b710b',
  reviewed: 'c43f8956076ade80486a492455012973acddc128b970b2fb295b8e880aa943c4',
  candidate: 'b7ae49b7337448a24618708a3ea17463864f27042108199d9113749c8b81ff57',
};

function notificationCompatibility({ name, file, current, approved }) {
  if (name !== 'sendDailyAppointmentReminders' && name !== 'officeBookingAuthority') return null;
  const variant = file === reminder.file && name === 'sendDailyAppointmentReminders' ? reminder : file === service.file ? service : null;
  if (!variant || hash(approved) !== variant.reviewed) return null;
  const currentHash = hash(current);
  if (currentHash === variant.candidate) return current;
  if (currentHash !== variant.historical) return null;

  let source;
  if (variant === reminder) {
    // The active scheduler includes the two approved changes to source time.
    // Retain the independently released confirmation export in the same file.
    const marker = 'exports.sendDailyAppointmentReminders = onSchedule(';
    const previous = current.toString('utf8');
    const reviewed = approved.toString('utf8');
    source = previous.slice(0, previous.indexOf(marker)) + reviewed.slice(reviewed.indexOf(marker));
  } else {
    // Replay only the source-time delta on the historical service. Confirmation
    // can still use its event version when callers supply it.
    source = current.toString('utf8')
      .replaceAll('requestedByName }) {', 'requestedByName, sourceOccurredAtMs }) {')
      .replace('        notificationType,\n        reason,\n        recipientId:',
        '        notificationType,\n        sourceOccurredAtMs,\n        reason,\n        recipientId:')
      .replace('        eventId,\n        templateName,', '        eventId,\n        sourceOccurredAtMs,\n        templateName,')
      .replace('reason, changedFields = [] }) {', 'reason, changedFields = [], sourceVersionMs, sourceOccurredAtMs = sourceVersionMs ?? Date.now() }) {')
      .replace('manual = false }) {', 'manual = false, sourceOccurredAtMs = Date.now() }) {')
      .replaceAll('      eventId,\n      templateName:', '      eventId,\n      sourceOccurredAtMs,\n      templateName:');
  }
  const bytes = Buffer.from(source);
  assert.equal(hash(bytes), variant.candidate, 'Unreviewed notification compatibility result: ' + file);
  return bytes;
}

module.exports = { notificationCompatibility };
