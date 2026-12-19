'use strict';

const { BOOKING_ERROR_CODES, BookingAuthorityError, cleanText, hashKey } = require('./bookingAuthorityCore');
const { automaticCustomerFacingDescription, requestCustomerFacingDescription, requestTechnicianInstructions } = require('./bookingAuthorityWorkOrders');
const { assertNoFieldExecutionEvidence } = require('./projectCommercialGuard');

const limits = { technicianInstructions: 1500, customerFacingDescription: 500 };
const allowed = new Set(['appointmentId', 'requestId', 'expectedRevision', ...Object.keys(limits)]);

function invalid(message) {
  throw new BookingAuthorityError(BOOKING_ERROR_CODES.INVALID_REQUEST, message);
}

function stale() {
  throw new BookingAuthorityError(BOOKING_ERROR_CODES.AVAILABILITY_CHANGED,
    'La cita o sus instrucciones cambiaron. Vuelve a abrir la cita antes de guardar.', { reason: 'appointment-text-changed' });
}

function validId(id) {
  return typeof id === 'string' && id && !id.includes('/') && !['.', '..'].includes(id) && cleanText(id, 180) === id;
}

function textPatch(data) {
  if (!validId(data.appointmentId) || typeof data.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(data.expectedRevision)
    || Object.keys(data).some(key => !allowed.has(key))) invalid('Solo puedes modificar los textos de esta cita.');
  return validatedTextFields(data);
}

// A new booking supplies a complete pair. A later edit may patch just one field.
function initialAppointmentText(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || Object.keys(data).length !== Object.keys(limits).length
    || !Object.keys(limits).every(field => Object.hasOwn(data, field))) {
    invalid('Se requieren únicamente la descripción y las instrucciones de la cita.');
  }
  return validatedTextFields(data);
}

function validatedTextFields(data) {
  const patch = {};
  for (const [field, limit] of Object.entries(limits)) {
    if (!Object.hasOwn(data, field)) continue;
    if (typeof data[field] !== 'string' || data[field].trim().length > limit) {
      const label = field === 'technicianInstructions' ? 'Las instrucciones admiten' : 'La descripción admite';
      invalid(`${label} hasta ${limit} caracteres.`);
    }
    patch[field] = data[field].trim();
  }
  if (!Object.keys(patch).length) invalid('Falta el texto que deseas modificar.');
  return patch;
}

// Some overtime bookings carry the shared text only on the primary order.
// Bind the edit to the actual records displayed, including blank/cleared text.
async function textState({ db, get, appointment, appointmentId }) {
  const ids = appointment.workOrderIds ?? [appointment.workOrderId];
  if (!validId(appointmentId) || (appointment.appointmentId && appointment.appointmentId !== appointmentId)
    || (appointment.id && appointment.id !== appointmentId)
    || !Array.isArray(ids) || !ids.length || !ids.every(validId) || new Set(ids).size !== ids.length) stale();
  const orders = await Promise.all(ids.map(async id => {
    const ref = db.collection('workOrders').doc(id);
    const order = (await get(ref)).data();
    if (!order || (order.id && order.id !== id) || order.appointmentId !== appointmentId
      || !appointment.customerId || !appointment.propertyId
      || order.clientId !== appointment.customerId || order.propertyId !== appointment.propertyId) stale();
    return { id, ref, order };
  }));
  const primary = orders.filter(({ order }) => (order.appointmentAssignmentRole || order.assignmentRole) !== 'support');
  if (primary.length !== 1) stale();
  const { order } = primary[0];
  const textFields = {
    technicianInstructions: order.technicianInstructions ?? requestTechnicianInstructions(appointment),
    customerFacingDescription: order.customerFacingDescription ?? requestCustomerFacingDescription(appointment),
  };
  const textRevision = hashKey(JSON.stringify([
    appointmentId, appointment.customerId, appointment.propertyId, appointment.status, appointment.updatedAtIso,
    appointment.date, appointment.startTime, appointment.primaryVanId, appointment.workLines, appointment.assignments,
    orders.map(({ id, order }) => [id, order.status, order.appointmentAssignmentRole, order.supportAssignmentKind,
      order.technicianInstructions, order.customerFacingDescription]),
  ]), 64);
  return { orders, textFields, textRevision };
}

async function readAppointmentText(db, appointment, appointmentId) {
  // Older bookings without a linked order still use the existing workload editor.
  if (!appointment.workLines?.length || (!appointment.workOrderIds?.length && !appointment.workOrderId)) return {};
  const { textFields, textRevision } = await textState({ db, get: ref => ref.get(), appointment, appointmentId });
  return { textFields, textRevision };
}

async function assertUnstarted({ db, get, appointment, appointmentId, order, id }) {
  const status = cleanText(order.status, 40).toLowerCase();
  if ((appointment.status === 'temporary_hold') !== (status === 'reserva temporal')) stale();
  const normalized = status === 'confirmed' ? 'confirmada' : status === 'pending' ? 'pendiente' : status;
  try {
    await assertNoFieldExecutionEvidence({
      db, get, appointment, appointmentId, workOrderId: id, order: { ...order, status: normalized },
    });
  } catch (error) {
    if (!(error instanceof BookingAuthorityError)) throw error;
    invalid('La orden ya tiene actividad de campo o no está pendiente. Revisa la cita antes de editar.');
  }
}

// No offer, slot selection or replacement work lines can enter this transaction.
async function updateAppointmentText({ db, data, actor, requestId, requireOfficeRole }) {
  const patch = textPatch(data);
  const { appointmentId, expectedRevision } = data;
  const appointmentRef = db.collection('appointments').doc(appointmentId);
  const receiptRef = db.collection('bookingIdempotency').doc('TEXT-' + hashKey(JSON.stringify([actor.id, requestId]), 40));
  const fingerprint = hashKey(JSON.stringify([appointmentId, expectedRevision, patch]), 64);
  return db.runTransaction(async transaction => {
    const get = ref => transaction.get(ref);
    const [profile, receipt, source] = await Promise.all([get(db.collection('users').doc(actor.id)), get(receiptRef), get(appointmentRef)]);
    requireOfficeRole(profile.data()?.active === true ? profile.data().role : null);
    if (receipt.exists) {
      if (receipt.data().fingerprint !== fingerprint) {
        throw new BookingAuthorityError(BOOKING_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'Esta solicitud ya se usó para otro cambio.');
      }
      return { success: true, appointmentId, replayed: true };
    }
    const appointment = source.data();
    if (!appointment || !['confirmed', 'temporary_hold'].includes(appointment.status)
      || appointment.executionOutcome || appointment.backdated || appointment.bookingMode === 'backdated'
      || !Array.isArray(appointment.workLines) || !appointment.workLines.length) {
      invalid('Solo se puede editar una cita reservada sin trabajo realizado.');
    }
    const { textRevision, orders } = await textState({ db, get, appointment, appointmentId });
    if (expectedRevision !== textRevision) stale();
    await Promise.all(orders.map(item => assertUnstarted({ db, get, appointment, appointmentId, ...item })));

    const at = new Date();
    const updatedAtIso = at.toISOString();
    const workLines = appointment.workLines.map(line => ({ ...line, ...patch }));
    const orderPatch = { ...patch, updatedAt: updatedAtIso };
    if (Object.hasOwn(patch, 'customerFacingDescription')) {
      // An empty value would expose the old overtime description via order.problem.
      const automatic = automaticCustomerFacingDescription(appointment, { workLines }) || 'Trabajo programado';
      orderPatch.customerFacingDescription = patch.customerFacingDescription || automatic;
      orderPatch.customerFacingDescriptionIsDefault = orderPatch.customerFacingDescription === automatic;
    }
    const event = {
      id: receiptRef.id, kind: 'details_edited', at: updatedAtIso, actorId: actor.id, actorName: actor.name,
      reason: 'Appointment text updated', changedFields: Object.keys(patch), customerNotificationRecommended: false,
    };
    transaction.update(appointmentRef, {
      workLines, updatedAt: at, updatedAtIso, detailsEditedAtIso: updatedAtIso,
      lifecycleHistory: [...(appointment.lifecycleHistory || []), event],
    });
    for (const { ref, order } of orders) {
      // Separately requested rescue support has its own instructions and reason.
      if (order.supportAssignmentKind === 'adhoc_rescue' && !order.workloadSupport) continue;
      const sharedSupport = order.workloadSupport && order.appointmentAssignmentRole === 'support';
      transaction.update(ref, sharedSupport && Object.hasOwn(patch, 'technicianInstructions')
        ? { ...orderPatch, supportReason: patch.technicianInstructions || 'Apoyo para completar la carga de esta cita.' }
        : orderPatch);
    }
    transaction.create(receiptRef, { operation: 'update_appointment_text', appointmentId, actorId: actor.id, fingerprint, createdAt: at });
    return { success: true, appointmentId, replayed: false };
  });
}

module.exports = { initialAppointmentText, readAppointmentText, updateAppointmentText };
