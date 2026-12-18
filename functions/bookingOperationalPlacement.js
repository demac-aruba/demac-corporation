'use strict';

const { BOOKING_ERROR_CODES, BookingAuthorityError, cleanText } = require('./bookingAuthorityCore');
const { arubaDateParts, halfDayRule, resolveAssignment, resolveCrewMembership, vanCanReceiveAppointments } = require('./bookingSchedulingPrimitives');
const { assignmentCapacityInterval, intervalsOverlap, workOrderCapacityInterval } = require('./bookingCapacityAvailability');
const { activeOpenAfterHours, businessDateOpen } = require('./bookingAfterHours');
const { assertNoFieldExecutionEvidence, executionMarker } = require('./projectCommercialGuard');

function changed(message = 'La cita cambió. Actualiza la agenda y selecciona las citas de nuevo.') {
  throw new BookingAuthorityError(BOOKING_ERROR_CODES.AVAILABILITY_CHANGED, message);
}

function conflict() {
  throw new BookingAuthorityError(BOOKING_ERROR_CODES.SLOT_CONFLICT, 'El cupo ya no está disponible para el cambio.');
}

// Only these fields are operator expectations. Never accept a replacement
// assignment, crew, end time, customer or capacity document from the browser.
function expectedPlacement(input) {
  const { appointmentId, vanId, time, status, durationMinutes, slots, updatedAt } = input || {};
  if (typeof appointmentId !== 'string' || !appointmentId || appointmentId.includes('/') || ['.', '..'].includes(appointmentId)
    || cleanText(appointmentId, 180) !== appointmentId || typeof vanId !== 'string' || !/^VAN-[1-9]\d*$/.test(vanId)
    || typeof time !== 'string' || !/^\d{2}:\d{2}$/.test(time)
    || !['confirmed', 'temporary_hold'].includes(status)
    || !Number.isSafeInteger(durationMinutes) || durationMinutes < 1
    || !Number.isSafeInteger(slots) || slots < 1 || slots > 6
    || (updatedAt !== undefined && (typeof updatedAt !== 'string' || updatedAt.length > 80))) {
    throw new BookingAuthorityError(BOOKING_ERROR_CODES.INVALID_REQUEST, 'Selecciona una cita válida en la agenda.');
  }
  return { appointmentId, vanId, time, status, durationMinutes, slots, updatedAt };
}

// The live REST projection returns a string for both ISO values and Firestore
// timestamps. Preserve the timestamp precision when comparing a saved revision.
function orderRevision(order) {
  const value = order?.updatedAt;
  if (typeof value === 'string') return value;
  if (typeof value?.toDate !== 'function') return undefined;
  const iso = value.toDate().toISOString();
  const nanos = String(value.nanoseconds).padStart(9, '0');
  const fraction = nanos.slice(6) !== '000' ? nanos : nanos.slice(3) !== '000000' ? nanos.slice(0, 6)
    : nanos === '000000000' ? '' : nanos.slice(0, 3);
  return iso.slice(0, 19) + (fraction ? '.' + fraction : '') + 'Z';
}

function checkSource({ expected, id, appointment, assignment, currentOrders, slotCount, durationMinutes }) {
  const order = currentOrders.find(item => item.id === appointment.workOrderIds?.[0]);
  const status = cleanText(order?.status, 80).toLowerCase();
  const hold = expected.status === 'temporary_hold';
  // Notification and technician triggers recognize the exact stored hold status.
  const statusMatches = hold ? order?.status === 'Reserva temporal'
    : ['confirmada', 'confirmed', 'pendiente', 'pending', 'asignada'].includes(status);
  if (expected.appointmentId !== id || (appointment.appointmentId && appointment.appointmentId !== id)
    || appointment.status !== expected.status || assignment.vanId !== expected.vanId
    || (appointment.primaryVanId && appointment.primaryVanId !== expected.vanId)
    || appointment.startTime !== expected.time || (assignment.time && assignment.time !== expected.time)
    || expected.durationMinutes !== durationMinutes || expected.slots !== slotCount
    || !order || !statusMatches || order.vanId !== expected.vanId || order.time !== expected.time
    || (expected.updatedAt || undefined) !== orderRevision(order)
    || executionMarker(appointment) || executionMarker(order)) changed();
  return order;
}

// Holds and both sides of an exchange must be simple, unstarted reservations.
// Their exact lock sets are checked separately, inside the same transaction.
async function verifyReservation({ db, transaction, source, date, now, data }) {
  const { appointment, assignment, order, id, currentOrders, durationMinutes, slotCount } = source;
  if (appointment.date !== date || date < arubaDateParts(now).date
    || !businessDateOpen(date, data.businessSettings, data.calendarClosures)
    || !Array.isArray(appointment.workOrderIds) || appointment.workOrderIds.length !== 1 || currentOrders.length !== 1
    || assignment.fullDay || [assignment.role, order.appointmentAssignmentRole, order.assignmentRole]
      .some(role => role && cleanText(role, 60).toLowerCase() !== 'primary')
    || [appointment, order].some(record => record.projectId || record.projectPhaseId || record.projectName
      || record.project || record.backdated || record.workloadSupport || record.supportForWorkOrderId
      || record.operationalOutcomeStatus || record.partialCompletion
      || record.afterHoursOpenEnded || record.fullDaySingleProperty || record.operationalMoveOvertime?.accepted
      || record.scheduledOvertime?.accepted)
    || (order.clientId && appointment.customerId && order.clientId !== appointment.customerId)
    || (order.propertyId && appointment.propertyId && order.propertyId !== appointment.propertyId)
    || (assignment.durationMinutes != null && Number(assignment.durationMinutes) !== durationMinutes)
    || Number(order.appointmentDurationMinutes) !== durationMinutes
    || Number(assignment.slots) !== slotCount || Number(order.scheduledSlots) !== slotCount) {
    changed('Solo se pueden mover reservas regulares de una van sin trabajo iniciado.');
  }
  // Older published projects can be linked only through this claim.
  if ((await transaction.get(db.collection('projectBookingClaims').doc(id))).exists) {
    changed('La cita está vinculada a un proyecto. Revisa su planificación.');
  }
  try {
    // The shared Field guard uses the Spanish status names. checkSource
    // has already verified the Work Order and Appointment agree.
    await assertNoFieldExecutionEvidence({
      db, get: ref => transaction.get(ref), appointment, appointmentId: id, workOrderId: order.id,
      order: { ...order, status: appointment.status === 'temporary_hold' ? 'Reserva temporal' : 'Confirmada' },
    });
  } catch (error) {
    if (!(error instanceof BookingAuthorityError)) throw error;
    changed('La cita ya tiene actividad de campo. Revisa la orden de trabajo.');
  }
}

function ordinaryInterval(data, date, vanId, time, source) {
  const halfDay = halfDayRule(vanId, date, data.vanHalfDaySchedules);
  const interval = assignmentCapacityInterval({ time, allocation: { durationMinutes: source.durationMinutes, slots: source.slotCount }, halfDay });
  if (!interval || interval.lockSlots.length !== source.slotCount || interval.lockSlots[0] !== time) {
    changed('La cita debe caber completa en el horario regular de la van.');
  }
  return interval;
}

function checkedDestination({ data, date, vanId, time, source, excluded }) {
  const interval = ordinaryInterval(data, date, vanId, time, source);
  const van = data.vans.find(item => item.id === vanId);
  if (!van) changed();
  const crew = resolveAssignment(van, date, data.staffProfiles, data.dailyVanAssignments, data.staffAbsences);
  const members = resolveCrewMembership(van, date, data.dailyVanAssignments).technicianIds;
  if (!vanCanReceiveAppointments(van, crew) || new Set(members).size !== members.length
    || members.some(id => !crew.technicianIds.includes(id))
    || data.vans.some(other => other.id !== vanId && resolveCrewMembership(other, date, data.dailyVanAssignments)
      .technicianIds.some(id => crew.technicianIds.includes(id)))) {
    changed('La van o su equipo ya no están disponibles.');
  }
  for (const order of data.workOrders) {
    if (excluded.has(order.id) || ['cancelada', 'cancelled', 'canceled', 'reprogramada', 'rescheduled'].includes(cleanText(order.status, 80).toLowerCase())) continue;
    if (order.vanId !== vanId && !(order.technicianIds || []).some(id => crew.technicianIds.includes(id))) continue;
    const other = workOrderCapacityInterval(order, [], halfDayRule(order.vanId, date, data.vanHalfDaySchedules));
    if (!other) conflict();
    if (activeOpenAfterHours(order)) other.capacityEnd = 24 * 60;
    if (intervalsOverlap(interval, other)) conflict();
  }
  return { crew, interval, van };
}

module.exports = { changed, conflict, expectedPlacement, checkSource, verifyReservation, ordinaryInterval, checkedDestination };
