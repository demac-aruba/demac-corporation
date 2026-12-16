'use strict';

const BEFORE_RECONNECTION = 'before-whatsapp-reconnection';
const UNCERTAIN_DELIVERY = 'whatsapp-delivery-unconfirmed';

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
  'appointment-confirmation', 'van-same-day-schedule-change', 'van-adhoc-support-change',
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

function suppressionReason(snapshot, control, now = Date.now()) {
  const row = snapshot.data();
  if ([UNCERTAIN_DELIVERY, BEFORE_RECONNECTION].includes(row.cancellationReason)) return row.cancellationReason;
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
    && [BEFORE_RECONNECTION, UNCERTAIN_DELIVERY, 'owner-requested-20261019-cutover'].includes(row.cancellationReason);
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

module.exports = { BEFORE_RECONNECTION, UNCERTAIN_DELIVERY, reconnectDispatchRef, dispatchTimeMs,
  dispatchEnabled, suppressionReason, discardedByDispatch, discardClaim };
