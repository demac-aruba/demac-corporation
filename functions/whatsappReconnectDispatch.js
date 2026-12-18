'use strict';

const BEFORE_RECONNECTION = 'before-whatsapp-reconnection';
const UNCERTAIN_DELIVERY = 'whatsapp-delivery-unconfirmed';
const SUPERSEDED_APPOINTMENT = 'appointment-schedule-superseded';

function reconnectDispatchRef(db) {
  return db.collection('whatsappReconnectControl').doc('dispatch');
}

function dispatchTimeMs(value) {
  if (value == null) return 0;
  let ms;
  // The Admin SDK's toMillis() truncates sub-millisecond commit timestamps.
  // Preserve Firestore's microsecond precision at the reconnection boundary.
  if (typeof value.toMillis === 'function' && Number.isInteger(value.seconds) && Number.isInteger(value.nanoseconds)) {
    ms = value.seconds * 1000 + value.nanoseconds / 1e6;
  } else if (typeof value.toMillis === 'function') ms = value.toMillis();
  else if (typeof value === 'number') ms = value;
  else if (value instanceof Date) ms = value.getTime();
  else if (typeof value === 'string') ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

// An absent control preserves the unprovisioned installation. Once controlled,
// incomplete state and a bridge incapable of checking a send permit fail closed.
function dispatchEnabled(control, protocol) {
  return !control || (protocol === 1 && control.paused === false
    && typeof control.generation === 'string' && control.generation.length > 0
    && dispatchTimeMs(control.effectiveFrom) > 0);
}

// During a rolling release, a delayed producer from the previous revision may
// still publish a queue record. Use its original event time where provable.
const VERSIONED_NOTICES = new Set([
  'appointment-confirmation', 'appointment-schedule-change', 'van-same-day-schedule-change', 'van-adhoc-support-change',
]);
const SCHEDULED_NOTICES = new Set([
  'appointment-reminder', 'van-daily-work-order', 'van-daily-lunch-break', 'van-daily-end-of-day', 'van-daily-pending-period',
]);
function sourceTime(row, id) {
  if ('sourceOccurredAtMs' in row) return dispatchTimeMs(row.sourceOccurredAtMs);
  if (VERSIONED_NOTICES.has(row.notificationType)) return dispatchTimeMs(row.monitoringSourceVersionMs);
  if (row.source === 'task-tracker-automation') return dispatchTimeMs(row.scheduledFor);
  if (SCHEDULED_NOTICES.has(row.notificationType) || row.sourceInboundMessageId || row.source === 'task-tracker-assignment'
    || (row.source === 'task-tracker-api' && row.reason === 'update_request')
    || (id.startsWith('wa-') && row.conversationId && row.createdByUserId)) return 0;
  return dispatchTimeMs(row.createdAt ?? row.createdAtIso);
}

// The Work Order and its time revision change in the same transaction as
// the appointment. Recheck that revision on both claim and send permit.
// Internal Van transfers at the same time leave the revision intact.
async function appointmentSuppression(transaction, db, row) {
  const changed = row.notificationType === 'appointment-schedule-change';
  if (!changed && row.notificationType !== 'appointment-confirmation' && row.notificationType !== 'appointment-reminder') return null;
  const id = row.workOrderId;
  if (typeof id !== 'string' || !id || id.includes('/') || id === '.' || id === '..'
    || Buffer.byteLength(id) > 1500) return SUPERSEDED_APPOINTMENT;
  const order = (await transaction.get(db.collection('workOrders').doc(id))).data();
  if (!order || (row.appointmentId && row.appointmentId !== order.appointmentId)
    || (row.clientId && row.clientId !== order.clientId)) return SUPERSEDED_APPOINTMENT;
  const status = String(order.status || '').trim().toLowerCase();
  if (changed) {
    const statusMatches = row.appointmentStatus === 'temporary_hold' ? order.status === 'Reserva temporal'
      : row.appointmentStatus === 'confirmed' && ['confirmada', 'confirmed', 'pendiente', 'pending', 'asignada'].includes(status);
    if (!statusMatches || !row.appointmentId || !row.clientId || !row.appointmentDate || !row.appointmentTime
      || !row.scheduleChangeId || !row.lastOfficeTimeChangedAtIso || order.customerCommunicationOwner === false
      || [order.appointmentAssignmentRole, order.assignmentRole].some(role => role && role !== 'primary')
      || order.backdated || order.bookingMode === 'backdated' || order.operationalOutcomeStatus) return SUPERSEDED_APPOINTMENT;
  } else if (['cancelada', 'cancelled', 'canceled', 'reprogramada', 'rescheduled', 'reserva temporal',
    'temporary_hold', 'completada', 'facturada', 'pagada'].includes(status)) return SUPERSEDED_APPOINTMENT;

  if ('appointmentDate' in row || 'appointmentTime' in row) {
    if (row.appointmentDate !== (order.date || null) || row.appointmentTime !== (order.time || null)
      || (row.scheduleChangeId || null) !== (order.lastOfficeTimeChangeId || null)
      || (row.lastOfficeTimeChangedAtIso || null) !== (order.lastOfficeTimeChangedAtIso || null)) return SUPERSEDED_APPOINTMENT;
    if (changed) {
      const { upcomingNotice, currentNoticeRecipient } = require('./bookingChangeRecipients');
      if (!upcomingNotice(order.date, order.time)
        || !await currentNoticeRecipient(db, transaction, row, order)) return SUPERSEDED_APPOINTMENT;
    }
    return null;
  }
  // Pre-release queue rows lack a date/time snapshot. Their original event
  // must be newer than the last time change, regardless of the queue's age.
  const changedAt = dispatchTimeMs(order.lastOfficeTimeChangedAtIso);
  return changedAt && sourceTime(row, '') <= changedAt ? SUPERSEDED_APPOINTMENT : null;
}

function suppressionReason(snapshot, control, now = Date.now()) {
  const row = snapshot.data();
  if ([UNCERTAIN_DELIVERY, BEFORE_RECONNECTION, SUPERSEDED_APPOINTMENT].includes(row.cancellationReason)) return row.cancellationReason;
  const outstandingPermit = row.sendAuthorizedClaimToken && row.sendAuthorizedClaimToken !== row.lastAcknowledgedClaimToken;
  if (outstandingPermit && (row.status === 'queued' || dispatchTimeMs(row.leaseUntil) <= now)) {
    // The provider may already have accepted this message before an ACK was lost.
    return UNCERTAIN_DELIVERY;
  }
  if (!control) return null;
  const cutoff = dispatchTimeMs(control.effectiveFrom);
  // createTime is Firestore's immutable time, independent of a client's clock,
  // retries which change updatedAt, or a late write carrying an older event.
  if (!cutoff || dispatchTimeMs(snapshot.createTime) < cutoff) return BEFORE_RECONNECTION;
  if (dispatchTimeMs(row.createdAt ?? row.createdAtIso) < cutoff) return BEFORE_RECONNECTION;
  return sourceTime(row, snapshot.id) < cutoff ? BEFORE_RECONNECTION : null;
}

function discardedByDispatch(row) {
  return row?.status === 'cancelled'
    && [BEFORE_RECONNECTION, UNCERTAIN_DELIVERY, SUPERSEDED_APPOINTMENT, 'owner-requested-20261019-cutover'].includes(row.cancellationReason);
}

function discardClaim(transaction, snapshot, lockRef, lock, reason, at) {
  const row = snapshot.data();
  transaction.set(snapshot.ref, {
    status: 'cancelled', cancellationReason: reason, cancelledAt: at, updatedAt: at,
    // A matching late durable ACK can still be reconciled without reviving the command.
    suppressedClaimToken: row.claimToken || row.suppressedClaimToken || row.sendAuthorizedClaimToken || null,
    claimToken: null, leaseUntil: null,
  }, { merge: true });
  if (lock.data()?.activeQueueId === snapshot.id) {
    transaction.set(lockRef, { activeQueueId: null, updatedAt: at }, { merge: true });
  }
}

module.exports = { BEFORE_RECONNECTION, UNCERTAIN_DELIVERY, SUPERSEDED_APPOINTMENT, appointmentSuppression, reconnectDispatchRef, dispatchTimeMs,
  dispatchEnabled, suppressionReason, discardedByDispatch, discardClaim };
