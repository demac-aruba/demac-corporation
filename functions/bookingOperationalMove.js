const {
  BOOKING_ERROR_CODES,
  BookingAuthorityError,
  cleanText,
} = require("./bookingAuthorityCore");
const {
  BOOKING_COLLECTIONS,
  compactObject,
} = require("./bookingAuthorityFirestore");
const {
  capacitySlotsForOwnership,
  hashId,
  halfDayRule,
  isHalfDay,
  orderSlotCount,
  snapshotItems,
} = require("./bookingSchedulingPrimitives");
const {
  normalizeOrderTime,
  workOrderDurationMinutes,
} = require("./bookingCapacityAvailability");
const {
  canonicalizeSchedulingData,
} = require("./bookingVanIdentity");
const { moveOvertimePlan } = require('./bookingOperationalMoveOvertime');
const { afterHoursGuard } = require('./bookingAfterHours');

const {
  changed, conflict: capacityConflict, expectedPlacement, checkSource,
  verifyReservation, ordinaryInterval, checkedDestination,
} = require('./bookingOperationalPlacement');

const OPERATIONAL_MOVE_VERSION = 5;
const INACTIVE_WORK_ORDER_STATUSES = new Set([
  "cancelada",
  "cancelled",
  "canceled",
  "reprogramada",
  "rescheduled",
]);

function defaultServerTimestamp() {
  const { FieldValue } = require("firebase-admin/firestore");
  return FieldValue.serverTimestamp();
}

function asDate(value) {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : new Date();
}

function normalizedStatus(value) {
  return cleanText(value, 80).toLowerCase();
}

function timeToMinutes(value) {
  const match = cleanText(value, 20).match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

function minutesToTime(value) {
  const normalized = Math.max(0, Math.round(Number(value) || 0));
  return `${String(Math.floor(normalized / 60)).padStart(2, "0")}:${String(normalized % 60).padStart(2, "0")}`;
}

function weekday(dateKey) {
  return new Date(`${dateKey}T12:00:00Z`).getUTCDay();
}

function manualOccupiedSlots(dateKey, startTime, slotCount, rule = null) {
  if (weekday(dateKey) === 0) return [];
  // Keep legacy moves intact. A dated half day owns its morning spots,
  // including 11:30, never a substitute afternoon spot after lunch.
  return capacitySlotsForOwnership(startTime, slotCount, rule?.scheduleEffectiveFrom ? rule : false);
}

function activeAppointment(snapshot, appointmentId) {
  if (!snapshot.exists) {
    throw new BookingAuthorityError(
      BOOKING_ERROR_CODES.APPOINTMENT_NOT_FOUND,
      "The appointment does not exist.",
      { appointmentId },
    );
  }
  const appointment = { id: snapshot.id, ...snapshot.data() };
  const status = normalizedStatus(appointment.status);
  if (["cancelled", "canceled", "cancelada"].includes(status)) {
    throw new BookingAuthorityError(
      BOOKING_ERROR_CODES.INVALID_REQUEST,
      "A cancelled appointment cannot be moved.",
      { appointmentId },
    );
  }
  return appointment;
}

function primaryAssignment(appointment) {
  const assignments = Array.isArray(appointment.assignments) ? appointment.assignments : [];
  if (assignments.length !== 1) {
    throw new BookingAuthorityError(
      BOOKING_ERROR_CODES.AVAILABILITY_CHANGED,
      "Simple drag-and-drop requires exactly one canonical van assignment.",
      { reason: "multi-van-booking-requires-reschedule" },
    );
  }
  return assignments[0] || {};
}

function workOrderBlocksOperationalCapacity(order) {
  const appointmentId = cleanText(order?.appointmentId, 180);
  if (!appointmentId) return false;
  return !INACTIVE_WORK_ORDER_STATUSES.has(normalizedStatus(order?.status));
}

function slotCountFromCanonicalAppointment(appointment, assignment, currentOrders) {
  const storedAssignmentSlots = Number(assignment?.slots);
  if (Number.isFinite(storedAssignmentSlots) && storedAssignmentSlots > 0) {
    return Math.max(1, Math.ceil(storedAssignmentSlots));
  }

  const primaryOrder = currentOrders.find((order) => normalizedStatus(order.appointmentAssignmentRole) !== "support")
    || currentOrders[0];
  if (primaryOrder) {
    const derived = orderSlotCount(primaryOrder, []);
    if (derived > 0) return derived;
  }

  const start = timeToMinutes(cleanText(appointment.startTime || assignment?.time, 20));
  const end = timeToMinutes(cleanText(appointment.endTime || assignment?.endTime, 20));
  if (start !== null && end !== null && end > start) {
    return Math.max(1, Math.min(6, Math.ceil((end - start) / 60)));
  }

  throw new BookingAuthorityError(
    BOOKING_ERROR_CODES.INVALID_REQUEST,
    "The canonical appointment has no reliable duration for drag-and-drop.",
    { appointmentId: cleanText(appointment.appointmentId || appointment.id, 180) },
  );
}

function durationFromCanonicalAppointment(appointment, assignment, currentOrders) {
  const primaryOrder = currentOrders.find((order) => normalizedStatus(order.appointmentAssignmentRole) !== "support")
    || currentOrders[0];
  if (primaryOrder) return workOrderDurationMinutes(primaryOrder, []);

  const start = timeToMinutes(cleanText(appointment.startTime || assignment?.time, 20));
  const end = timeToMinutes(cleanText(appointment.endTime || assignment?.endTime, 20));
  if (start !== null && end !== null && end > start) return end - start;

  return slotCountFromCanonicalAppointment(appointment, assignment, currentOrders) * 60;
}

function targetCrew(van, dailyAssignment) {
  const driverStaffId = cleanText(dailyAssignment?.driverStaffId || van?.responsibleStaffId, 160);
  const helperStaffId = cleanText(dailyAssignment?.helperStaffId || van?.regularHelperId, 160);
  return {
    driverStaffId: driverStaffId || undefined,
    helperStaffId: helperStaffId || undefined,
    technicianIds: [driverStaffId, helperStaffId].filter(Boolean),
  };
}

function capacityLocks(date, vanId, slots) {
  return slots.map((slot) => ({
    id: `BAL-${hashId(`${date}|${vanId}|${slot}`, 32).toUpperCase()}`,
    date,
    vanId,
    slot,
  }));
}

function scheduleSnapshot(appointment = {}) {
  const assignment = Array.isArray(appointment.assignments) ? appointment.assignments[0] || {} : {};
  return compactObject({
    dateKey: cleanText(appointment.date, 20),
    primaryVanId: cleanText(assignment.vanId || appointment.primaryVanId, 120),
    primaryStart: cleanText(assignment.time || appointment.startTime, 20),
    primaryEnd: cleanText(assignment.endTime || appointment.endTime, 20),
  });
}

function actorFields(actor = {}) {
  return {
    actorId: cleanText(actor.id || actor.userId, 160),
    actorName: cleanText(actor.name || actor.displayName, 160),
    source: cleanText(actor.source, 80) || "office-scheduling",
  };
}

function lifecycleEvent({ requestId, actor, reason, note, now, from, to, customerNotificationRecommended }) {
  const actorInfo = actorFields(actor);
  return compactObject({
    id: `LIFE-OPMOVE-${hashId(JSON.stringify([actorInfo.actorId, requestId]), 20).toUpperCase()}`,
    kind: "operational_move",
    at: now.toISOString(),
    actorId: actorInfo.actorId,
    actorName: actorInfo.actorName,
    reason,
    note: cleanText(note, 1_500),
    from,
    to,
    customerNotificationRecommended: customerNotificationRecommended === true,
  });
}

function existingLinkedWorkOrderIds(appointment, currentOrders) {
  const existingIds = new Set(currentOrders.map((order) => cleanText(order.id, 180)).filter(Boolean));
  const canonicalIds = Array.isArray(appointment.workOrderIds)
    ? appointment.workOrderIds.map((id) => cleanText(id, 180)).filter((id) => existingIds.has(id))
    : [];
  if (canonicalIds.length) return canonicalIds;
  return currentOrders
    .filter(workOrderBlocksOperationalCapacity)
    .map((order) => cleanText(order.id, 180))
    .filter(Boolean);
}

function operationalConflict({ orders, appointmentId, vanId, targetStart, targetSlots, durationMinutes, halfDaySchedules }) {
  const targetStartMinutes = timeToMinutes(targetStart);
  if (targetStartMinutes === null) return null;
  const targetEndMinutes = targetStartMinutes + durationMinutes;
  const targetSlotSet = new Set(targetSlots);

  return orders.find((order) => {
    if (!workOrderBlocksOperationalCapacity(order)) return false;
    if (cleanText(order.appointmentId, 180) === appointmentId) return false;
    if (cleanText(order.vanId, 120) !== vanId) return false;
    const existingStart = timeToMinutes(normalizeOrderTime(order.time));
    if (existingStart === null) return false;
    const existingSlotCount = orderSlotCount(order, []);
    const existingSlots = capacitySlotsForOwnership(normalizeOrderTime(order.time), existingSlotCount, isHalfDay(vanId, cleanText(order.date, 20), halfDaySchedules));
    const capacityConflict = existingSlots.some((slot) => targetSlotSet.has(slot));
    const existingEnd = Math.max(
      existingStart + workOrderDurationMinutes(order, []),
      order.operationalMoveOvertime?.accepted === true ? timeToMinutes(order.operationalMoveOvertime.capacityEnd) || 0 : 0,
    );
    const elapsedConflict = targetStartMinutes < existingEnd && targetEndMinutes > existingStart;
    return capacityConflict || elapsedConflict;
  }) || null;
}

function createOperationalMoveAuthority({
  db,
  clock = () => new Date(),
  serverTimestamp = defaultServerTimestamp,
  collections = BOOKING_COLLECTIONS,
} = {}) {
  if (!db || typeof db.collection !== "function" || typeof db.runTransaction !== "function") {
    throw new Error("A Firestore-compatible db is required.");
  }

  async function readDay(transaction, targetDate) {
    const sameDayQuery = db.collection(collections.workOrders).where("date", "==", targetDate);
    const dailyAssignmentQuery = db.collection("dailyVanAssignments").where("date", "==", targetDate);
    const [sameDaySnapshot, vanSnapshot, dailyAssignmentSnapshot, staffSnapshot, absenceSnapshot, halfDaySnapshot, businessSnapshot, closureSnapshot] = await Promise.all([
      transaction.get(sameDayQuery),
      transaction.get(db.collection("vans")),
      transaction.get(dailyAssignmentQuery),
      transaction.get(db.collection('staffProfiles')),
      transaction.get(db.collection('staffAbsences')),
      transaction.get(db.collection('vanHalfDaySchedules')),
      transaction.get(db.collection('businessSettings')),
      transaction.get(db.collection('calendarClosures').where('date', '==', targetDate)),
    ]);

    return canonicalizeSchedulingData({
      workOrders: sameDaySnapshot.docs.map(doc => ({ ...doc.data(), id: doc.id })),
      vans: snapshotItems(vanSnapshot),
      dailyVanAssignments: snapshotItems(dailyAssignmentSnapshot),
      staffProfiles: snapshotItems(staffSnapshot),
      staffAbsences: snapshotItems(absenceSnapshot),
      vanHalfDaySchedules: snapshotItems(halfDaySnapshot),
      businessSettings: snapshotItems(businessSnapshot),
      calendarClosures: snapshotItems(closureSnapshot),
    });
  }

  function writePlacement(transaction, {
    id, appointment, assignment, currentTime, workOrderIds, durationMinutes, slotCount,
    targetDate, targetTime, requiredVanId, targetVan, crew, lockSnapshots,
    overtime, stableRequestId, actor, moveReason, note, now, swapWith,
  }) {
    const appointmentRef = db.collection(collections.appointments).doc(id);
    const requestedSlots = lockSnapshots.map(entry => entry.lock.slot);
    const newLocks = lockSnapshots.map(entry => entry.lock);
    const newLockIds = new Set(newLocks.map(lock => lock.id));
    const targetStartMinutes = timeToMinutes(targetTime);
    const targetEnd = targetStartMinutes === null ? "" : minutesToTime(targetStartMinutes + durationMinutes);
    const capacityEnd = minutesToTime(Math.max(timeToMinutes(targetEnd), timeToMinutes(requestedSlots.at(-1)) + 60));
    const nextAssignment = compactObject({
      ...assignment,
      vanId: requiredVanId,
      vanName: targetVan.name || `Van ${requiredVanId.slice(-1)}`,
      technicianIds: crew.technicianIds,
      driverStaffId: crew.driverStaffId,
      helperStaffId: crew.helperStaffId,
      additionalHelperStaffId: crew.additionalHelperStaffId,
      time: targetTime,
      endTime: targetEnd,
      capacityEndTime: capacityEnd,
      slots: slotCount,
      role: assignment.role || "primary",
    });
    const previousSchedule = scheduleSnapshot(appointment);
    const nextSchedule = {
      dateKey: targetDate,
      primaryVanId: requiredVanId,
      primaryStart: targetTime,
      primaryEnd: targetEnd,
    };
    const customerNotificationRecommended = appointment.status === "confirmed" && currentTime !== targetTime;
    const actorInfo = actorFields(actor);
    const event = lifecycleEvent({
      requestId: stableRequestId,
      actor,
      reason: moveReason,
      note,
      now,
      from: previousSchedule,
      to: nextSchedule,
      customerNotificationRecommended,
    });
    if (swapWith) {
      event.swapWithAppointmentId = swapWith;
      event.swapRequestId = stableRequestId;
      event.id = `LIFE-SWAP-${hashId(actorInfo.actorId + "|" + stableRequestId + "|" + id, 20).toUpperCase()}`;
    }
    const overtimeAcceptance = overtime ? {
      ...overtime.proposal, confirmationToken: undefined,
      accepted: true, acceptedBy: actorInfo.actorId, acceptedByName: actorInfo.actorName,
      acceptedAtIso: now.toISOString(), from: previousSchedule, to: nextSchedule,
    } : null;
    if (overtimeAcceptance) event.possibleOvertime = compactObject(overtimeAcceptance);
    const lifecycleHistory = [...(Array.isArray(appointment.lifecycleHistory) ? appointment.lifecycleHistory : []), event];
    // A swap transfers both owned sets directly. Neither side releases the other.
    const oldLockIds = !swapWith && Array.isArray(appointment.capacityLockIds) ? appointment.capacityLockIds : [];
    const patch = compactObject({
      date: targetDate,
      startTime: targetTime,
      endTime: targetEnd,
      capacityEndTime: capacityEnd,
      assignments: [nextAssignment],
      primaryVanId: requiredVanId,
      capacityLockIds: newLocks.map((lock) => lock.id),
      rescheduleReason: moveReason,
      rescheduleNote: cleanText(note, 1_500),
      lastScheduleChangeKind: "operational_move",
      customerNotificationRecommended,
      rescheduledAtIso: now.toISOString(),
      updatedAtIso: now.toISOString(),
      lifecycleHistory,
      lastLifecycleActorId: actorInfo.actorId,
      lastLifecycleActorName: actorInfo.actorName,
      lastLifecycleSource: actorInfo.source,
      lastOperationalMoveRequestId: stableRequestId,
      lastOperationalMoveAtIso: now.toISOString(),
      operationalMoveVersion: OPERATIONAL_MOVE_VERSION,
      operationalMoveOvertime: overtimeAcceptance ? compactObject(overtimeAcceptance) : null,
      ...(appointment.scheduledOvertime ? { scheduledOvertime: null } : {}),
    });
    patch.updatedAt = serverTimestamp();

    transaction.set(appointmentRef, patch, { merge: true });
    for (const workOrderId of workOrderIds) {
      transaction.set(db.collection(collections.workOrders).doc(workOrderId), compactObject({
        date: targetDate,
        time: targetTime,
        appointmentEndTime: targetEnd,
        vanId: requiredVanId,
        technicianIds: crew.technicianIds,
        scheduledSlots: slotCount,
        appointmentCapacityEndTime: capacityEnd,
        operationalMoveOvertime: overtimeAcceptance ? compactObject(overtimeAcceptance) : null,
        ...(appointment.scheduledOvertime ? { scheduledOvertime: null } : {}),
        updatedAt: now.toISOString(),
        lastOperationalMoveRequestId: stableRequestId,
        lastOfficeScheduleChangeId: event.id,
        ...(currentTime !== targetTime ? { lastOfficeTimeChangeId: event.id, lastOfficeTimeChangedAtIso: event.at } : {}),
      }), { merge: true });
    }
    for (const oldLockId of oldLockIds) {
      if (newLockIds.has(oldLockId)) continue;
      transaction.set(db.collection(collections.capacityLocks).doc(oldLockId), {
        active: false,
        releasedAtIso: now.toISOString(),
        updatedAtIso: now.toISOString(),
        updatedAt: serverTimestamp(),
      }, { merge: true });
    }
    for (const { lock, lockRef } of lockSnapshots) {
      transaction.set(lockRef, {
        ...lock,
        appointmentId: id,
        active: true,
        updatedAtIso: now.toISOString(),
        updatedAt: serverTimestamp(),
      }, { merge: true });
    }

    return {
      success: true,
      replayed: false,
      appointmentId: id,
      changeKind: "operational_move",
      customerNotificationRecommended,
      scheduleChanges: currentTime !== targetTime ? [{ appointmentId: id, changeId: event.id }] : [],
      appointment: { ...appointment, ...patch },
      workOrderIds,
    };
  }

  async function reservationLocks(transaction, date, data, source) {
    const { id, appointment, assignment, currentTime } = source;
    const interval = ordinaryInterval(data, date, assignment.vanId, currentTime, source);
    const end = minutesToTime(interval.end);
    const capacityEnd = minutesToTime(interval.capacityEnd);
    if ([appointment.endTime, assignment.endTime, source.order.appointmentEndTime].some(value => value && value !== end)
      || [appointment.capacityEndTime, assignment.capacityEndTime, source.order.appointmentCapacityEndTime]
        .some(value => value && value !== capacityEnd)) changed();
    const locks = capacityLocks(date, assignment.vanId, interval.lockSlots);
    if (!Array.isArray(appointment.capacityLockIds) || appointment.capacityLockIds.length !== locks.length
      || locks.some(lock => !appointment.capacityLockIds.includes(lock.id))) capacityConflict();
    return Promise.all(locks.map(async lock => {
      const lockRef = db.collection(collections.capacityLocks).doc(lock.id);
      const snapshot = await transaction.get(lockRef);
      const stored = snapshot.data();
      if (!stored || stored.active !== true || stored.kind === 'internal' || stored.appointmentId !== id
        || stored.date !== date || stored.vanId !== lock.vanId || stored.slot !== lock.slot) capacityConflict();
      return { lock, lockRef, snapshot };
    }));
  }

  async function swapAppointments({ requestId, requestedDate, first, second, confirmed, actor = {} } = {}) {
    const stableRequestId = cleanText(requestId, 240);
    const targetDate = cleanText(requestedDate, 20);
    const pair = [expectedPlacement(first), expectedPlacement(second)];
    if (confirmed !== true || !actor.id || actor.source !== 'office-scheduling' || stableRequestId.length < 8
      || !/^\d{4}-\d{2}-\d{2}$/.test(targetDate) || pair[0].appointmentId === pair[1].appointmentId) {
      throw new BookingAuthorityError(BOOKING_ERROR_CODES.INVALID_REQUEST, 'Confirma el intercambio de dos citas distintas.');
    }
    const now = asDate(clock());
    const receiptRef = db.collection(collections.idempotency).doc(`OPSWAP-${hashId(actor.id + '|' + stableRequestId, 40)}`);
    const requestFingerprint = hashId(JSON.stringify({ targetDate, pair }), 64);
    return db.runTransaction(async transaction => {
      const receipt = await transaction.get(receiptRef);
      if (receipt.exists) {
        if (receipt.data().requestFingerprint !== requestFingerprint) {
          throw new BookingAuthorityError(BOOKING_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'Esta solicitud ya se utilizó para otro intercambio.');
        }
        return { ...receipt.data().result, replayed: true };
      }
      if (first.durationMinutes !== second.durationMinutes || first.slots !== second.slots
        || (first.vanId === second.vanId && first.time === second.time)) {
        changed('Selecciona dos citas de igual duración y cantidad de cupos en horarios o vans distintos.');
      }
      // Read both records and the same day snapshot once, before any mutation.
      const [data, ...snapshots] = await Promise.all([
        readDay(transaction, targetDate),
        ...pair.map(item => transaction.get(db.collection(collections.appointments).doc(item.appointmentId))),
      ]);
      const sources = await Promise.all(pair.map(async (expected, index) => {
        const id = expected.appointmentId;
        const appointment = activeAppointment(snapshots[index], id);
        const assignment = primaryAssignment(appointment);
        const currentOrders = data.workOrders.filter(order => order.appointmentId === id && workOrderBlocksOperationalCapacity(order));
        const source = {
          id, appointment, assignment, currentOrders, currentTime: expected.time, workOrderIds: appointment.workOrderIds,
          slotCount: slotCountFromCanonicalAppointment(appointment, assignment, currentOrders),
          durationMinutes: durationFromCanonicalAppointment(appointment, assignment, currentOrders),
        };
        source.order = checkSource({ ...source, expected });
        await verifyReservation({ db, transaction, source, date: targetDate, now, data });
        source.locks = await reservationLocks(transaction, targetDate, data, source);
        return source;
      }));
      if (first.vanId === second.vanId &&
        Math.abs(timeToMinutes(first.time) - timeToMinutes(second.time)) < first.durationMinutes) capacityConflict();
      const excluded = new Set(sources.map(source => source.order.id));
      const plans = sources.map((source, index) => {
        const other = sources[1 - index];
        const requiredVanId = other.assignment.vanId;
        const targetTime = other.currentTime;
        const { crew, van } = checkedDestination({ data, date: targetDate, vanId: requiredVanId, time: targetTime, source, excluded });
        return {
          ...source, targetDate, targetTime, requiredVanId, targetVan: van, crew, lockSnapshots: other.locks,
          stableRequestId, actor, moveReason: 'Intercambio de citas', swapWith: other.id, now,
        };
      });
      const moves = plans.map(plan => writePlacement(transaction, plan));
      const result = {
        success: true, replayed: false, appointmentIds: moves.map(move => move.appointmentId),
        scheduleChanges: moves.flatMap(move => move.scheduleChanges),
        customerNotificationRecommended: moves.some(move => move.customerNotificationRecommended),
      };
      transaction.set(receiptRef, { requestFingerprint, result, createdAtIso: now.toISOString() });
      return result;
    });
  }

  async function moveAppointment({
    appointmentId,
    requestId,
    requestedDate,
    requestedTime,
    targetVanId,
    reason = "Drag-and-drop operational move",
    note = "",
    actor = {},
    prepareOnly = false,
    overtimeConsent = null,
    expectedSource,
  } = {}) {
    const id = cleanText(appointmentId, 180);
    const stableRequestId = cleanText(requestId, 240);
    const targetDate = cleanText(requestedDate, 20);
    const targetTime = cleanText(requestedTime, 20);
    const requiredVanId = cleanText(targetVanId, 120);
    const moveReason = cleanText(reason, 500) || "Drag-and-drop operational move";
    if (!id || stableRequestId.length < 8 || !targetDate || !targetTime || !requiredVanId) {
      throw new BookingAuthorityError(
        BOOKING_ERROR_CODES.INVALID_REQUEST,
        "Operational move requires appointmentId, requestId, requestedDate, requestedTime and targetVanId.",
        { appointmentId: id, requestedDate: targetDate, requestedTime: targetTime, targetVanId: requiredVanId },
      );
    }

    const now = asDate(clock());
    const appointmentRef = db.collection(collections.appointments).doc(id);
    const receiptRef = db.collection(collections.idempotency).doc(`OPMOVE-${hashId(`${actor.id || ''}|${stableRequestId}`, 40)}`);
    const expected = expectedSource == null ? undefined : expectedPlacement(expectedSource);
    const requestFingerprint = hashId(JSON.stringify({ id, targetDate, targetTime, requiredVanId, overtimeConsent, reason: moveReason, note: cleanText(note, 1_500), expected }), 64);

    return db.runTransaction(async (transaction) => {
      const receiptSnapshot = await transaction.get(receiptRef);
      if (receiptSnapshot.exists && !prepareOnly) {
        const receipt = receiptSnapshot.data();
        if (receipt.requestFingerprint !== requestFingerprint) throw new BookingAuthorityError(BOOKING_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'This move request was already used with different input.');
        return { ...receipt.result, replayed: true };
      }
      const appointmentSnapshot = await transaction.get(appointmentRef);
      const appointment = activeAppointment(appointmentSnapshot, id);

      if (!expected && !prepareOnly && !overtimeConsent && cleanText(appointment.lastOperationalMoveRequestId, 240) === stableRequestId) {
        return {
          success: true,
          replayed: true,
          appointmentId: id,
          changeKind: "operational_move",
          customerNotificationRecommended: appointment.customerNotificationRecommended === true,
          appointment,
        };
      }

      const assignment = primaryAssignment(appointment);
      const currentDate = cleanText(appointment.date, 20);
      const currentTime = cleanText(assignment.time || appointment.startTime, 20);
      const currentVanId = cleanText(assignment.vanId || appointment.primaryVanId, 120);
      if (targetDate !== currentDate) {
        throw new BookingAuthorityError(
          BOOKING_ERROR_CODES.AVAILABILITY_CHANGED,
          "Drag-and-drop may only move an appointment within its canonical date.",
          { reason: "operational-move-date-mismatch", currentDate, targetDate },
        );
      }
      const hold = appointment.status === 'temporary_hold';
      if (hold && (!expected || !actor.id || actor.source !== 'office-scheduling' || overtimeConsent || prepareOnly)) changed();
      if (expected && (expected.status !== appointment.status || expected.appointmentId !== id
        || expected.vanId !== currentVanId || expected.time !== currentTime)) changed();
      if (currentVanId === requiredVanId && currentTime === targetTime) {
        return {
          success: true,
          replayed: true,
          appointmentId: id,
          changeKind: "operational_move",
          customerNotificationRecommended: false,
          appointment,
        };
      }

      const canonical = await readDay(transaction, targetDate);
      const targetVan = canonical.vans.find((van) => van.id === requiredVanId);
      if (!targetVan) {
        throw new BookingAuthorityError(
          BOOKING_ERROR_CODES.INVALID_REQUEST,
          "The selected van does not exist in the canonical fleet.",
          { reason: "target-van-not-found", targetVanId: requiredVanId },
        );
      }

      const currentOrders = canonical.workOrders.filter(order => cleanText(order.appointmentId, 180) === id
        && (!hold || workOrderBlocksOperationalCapacity(order)));
      const slotCount = slotCountFromCanonicalAppointment(appointment, assignment, currentOrders);
      const durationMinutes = durationFromCanonicalAppointment(appointment, assignment, currentOrders);
      const source = { id, appointment, assignment, currentOrders, currentTime, slotCount, durationMinutes };
      if (expected) source.order = checkSource({ ...source, expected });
      let holdDestination;
      if (hold) {
        await verifyReservation({ db, transaction, source, date: targetDate, now, data: canonical });
        await reservationLocks(transaction, targetDate, canonical, source);
        holdDestination = checkedDestination({ data: canonical, date: targetDate, vanId: requiredVanId,
          time: targetTime, source, excluded: new Set([source.order.id]) });
      }
      const ordinarySlots = holdDestination?.interval.lockSlots || manualOccupiedSlots(targetDate, targetTime, slotCount,
        halfDayRule(requiredVanId, targetDate, canonical.vanHalfDaySchedules));
      if (!prepareOnly && !overtimeConsent && !ordinarySlots.length) throw new BookingAuthorityError(BOOKING_ERROR_CODES.AVAILABILITY_CHANGED, 'The complete appointment block does not fit in the selected time window.', { reason: 'target-outside-visible-capacity', targetVanId: requiredVanId, targetTime, slotCount });
      const overtime = moveOvertimePlan({ data: canonical, appointment, assignment, van: targetVan, date: targetDate, time: targetTime, slotCount, durationMinutes, now, actor, requestId: stableRequestId });
      if (overtimeConsent && !overtime) throw new BookingAuthorityError(BOOKING_ERROR_CODES.AVAILABILITY_CHANGED, 'The overtime calculation changed. Select the destination again.');
      const requestedSlots = overtime?.owned || ordinarySlots;
      if (!requestedSlots.length) {
        throw new BookingAuthorityError(
          BOOKING_ERROR_CODES.AVAILABILITY_CHANGED,
          "The complete appointment block does not fit in the selected time window.",
          { reason: "target-outside-visible-capacity", targetVanId: requiredVanId, targetTime, slotCount },
        );
      }

      const conflict = operationalConflict({
        orders: canonical.workOrders,
        appointmentId: id,
        vanId: requiredVanId,
        targetStart: targetTime,
        targetSlots: requestedSlots,
        durationMinutes,
        halfDaySchedules: canonical.vanHalfDaySchedules,
      });
      if (conflict) {
        throw new BookingAuthorityError(
          BOOKING_ERROR_CODES.SLOT_CONFLICT,
          "The selected destination is occupied by another active appointment.",
          { reason: "work-order-conflict", workOrderId: conflict.id, appointmentId: conflict.appointmentId, targetVanId: requiredVanId, targetTime },
        );
      }

      const newLocks = capacityLocks(targetDate, requiredVanId, requestedSlots);
      const lockSnapshots = await Promise.all(newLocks.map(async (lock) => {
        const lockRef = db.collection(collections.capacityLocks).doc(lock.id);
        return { lock, lockRef, snapshot: await transaction.get(lockRef) };
      }));
      const guard = overtime ? afterHoursGuard(targetDate, requiredVanId) : null;
      const guardRef = guard ? db.collection(collections.capacityLocks).doc(guard.id) : null;
      const guardSnapshot = guardRef ? await transaction.get(guardRef) : null;
      const sourceLocks = hold ? [] : await Promise.all((appointment.capacityLockIds || []).map(lockId => transaction.get(db.collection(collections.capacityLocks).doc(lockId))));
      if (sourceLocks.some(snapshot => snapshot.exists && snapshot.data().active !== false && snapshot.data().appointmentId !== id)) {
        throw new BookingAuthorityError(BOOKING_ERROR_CODES.SLOT_CONFLICT, 'The source reservation ownership changed; no reservations were released.');
      }
      for (const { snapshot } of lockSnapshots) {
        const lock = snapshot.data();
        if (hold && lock && lock.active !== false && lock.appointmentId !== id) capacityConflict();
        if (lock?.kind === "internal" && lock.active !== false) {
          throw new BookingAuthorityError(BOOKING_ERROR_CODES.SLOT_CONFLICT, "El spot está bloqueado para uso interno.", { reason: "internal-capacity-block" });
        }
      }
      if (overtime) {
        const linked = existingLinkedWorkOrderIds(appointment, currentOrders);
        if (currentOrders.some((order) => order.appointmentAssignmentRole === 'support') || linked.length !== overtime.sourceOrders.length || (appointment.workOrderIds || []).length !== linked.length) throw new BookingAuthorityError(BOOKING_ERROR_CODES.AVAILABILITY_CHANGED, 'Linked Work Orders changed. Use the coordinated appointment workflow.');
        for (const { snapshot } of lockSnapshots) {
          const lock = snapshot.exists ? snapshot.data() : null;
          if (lock && lock.active !== false && lock.appointmentId !== id) throw new BookingAuthorityError(BOOKING_ERROR_CODES.SLOT_CONFLICT, 'A destination reservation is already owned by another appointment.');
        }
        const open = guardSnapshot?.exists ? guardSnapshot.data() : null;
        if (open?.active !== false && open?.appointmentId && open.appointmentId !== id) {
          const order = canonical.workOrders.find((item) => item.id === open.workOrderId);
          if (!order || timeToMinutes(normalizeOrderTime(order.time)) < timeToMinutes(overtime.proposal.capacityEnd)) throw new BookingAuthorityError(BOOKING_ERROR_CODES.SLOT_CONFLICT, 'The additional interval is reserved for after-hours work.');
        }
        if (!prepareOnly && (overtimeConsent?.accepted !== true || overtimeConsent?.confirmationToken !== overtime.proposal.confirmationToken)) throw new BookingAuthorityError(BOOKING_ERROR_CODES.AVAILABILITY_CHANGED, 'Explicit confirmation of the current possible-overtime calculation is required.', { reason: 'overtime-confirmation-required' });
      }
      if (prepareOnly) {
        if (!overtime) throw new BookingAuthorityError(BOOKING_ERROR_CODES.AVAILABILITY_CHANGED, 'This destination no longer requires an overtime exception. Select it again.');
        return { success: true, appointmentId: id, proposal: overtime.proposal };
      }

      // Internal reservations and overtime locks were verified above.
      // If the visible canonical work-order schedule has no conflict, detached/stale lock
      // ownership is healed by the atomic lock swap below. Concurrent real bookings still
      // collide on these lock documents and Firestore retries one transaction safely.
      const workOrderIds = existingLinkedWorkOrderIds(appointment, currentOrders);
      if (!workOrderIds.length) {
        throw new BookingAuthorityError(
          BOOKING_ERROR_CODES.INVALID_REQUEST,
          "The canonical appointment has no active linked work order to move.",
          { appointmentId: id },
        );
      }

      const dailyAssignment = canonical.dailyVanAssignments.find((item) => item.vanId === requiredVanId && item.date === targetDate);
      const crew = overtime?.crew || targetCrew(targetVan, dailyAssignment);
      const result = writePlacement(transaction, {
        id, appointment, assignment, currentTime, workOrderIds, durationMinutes, slotCount,
        targetDate, targetTime, requiredVanId, targetVan, crew: holdDestination?.crew || crew,
        lockSnapshots, overtime, stableRequestId, actor, moveReason, note, now,
      });
      if (guardRef) transaction.set(guardRef, { ...guard, lastBoundedMoveRequestId: stableRequestId, updatedAtIso: now.toISOString(), ...(guardSnapshot.exists ? {} : { active: false }) }, { merge: true });

      // Receipt and lifecycle mutation commit together; never replay an older request
      // as a new move after another operator has subsequently moved this appointment.
      transaction.set(receiptRef, compactObject({ requestFingerprint, result, createdAtIso: now.toISOString() }));
      return result;
    });
  }

  return {
    version: OPERATIONAL_MOVE_VERSION,
    moveAppointment,
    swapAppointments,
    prepareMove: (input) => moveAppointment({ ...input, prepareOnly: true }),
  };
}

module.exports = {
  OPERATIONAL_MOVE_VERSION,
  createOperationalMoveAuthority,
  manualOccupiedSlots,
  workOrderBlocksOperationalCapacity,
};
