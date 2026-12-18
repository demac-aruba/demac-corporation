'use strict';

const { BOOKING_ERROR_CODES, BookingAuthorityError, cleanText } = require('./bookingAuthorityCore');
const { hashId } = require('./bookingSchedulingPrimitives');
const { resolveBookingChangeAudience, upcomingNotice } = require('./bookingChangeRecipients');
const { renderScheduleChangeText, templateLanguageForRecipient } = require('./appointmentCommunicationRenderer');
const { createWhatsAppTransactionalService, normalizeWhatsAppPhone, validWhatsAppPhone } = require('./whatsappTransactionalService');

function invalid(message, reason) {
  throw new BookingAuthorityError(BOOKING_ERROR_CODES.INVALID_REQUEST, message, reason ? { reason } : {});
}

function stale() {
  throw new BookingAuthorityError(BOOKING_ERROR_CODES.AVAILABILITY_CHANGED,
    'La cita cambió o ya no está disponible. Revisa la agenda antes de avisar.');
}

function validId(value) {
  return typeof value === 'string' && value && value !== '.' && value !== '..'
    && !value.includes('/') && cleanText(value, 180) === value;
}

function selectedKeys(data) {
  const keys = data.recipientKeys;
  if (data.confirmed !== true || !Array.isArray(keys) || keys.length === 0
    || new Set(keys).size !== keys.length || keys.some(key => typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key))) {
    invalid('Selecciona a quién avisar y confirma el envío.');
  }
  return [...keys].sort();
}

function validPlacement(date, time) {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && /^([01]\d|2[0-3]):[0-5]\d$/.test(time)
    && Number.isFinite(Date.parse(date + 'T12:00:00Z'));
}

function verifiedChange(appointment, actor, changeId) {
  const event = appointment?.lifecycleHistory?.at(-1);
  if (!event || event.id !== changeId || !['operational_move', 'customer_reschedule'].includes(event.kind)
    || event.actorId !== actor.id || appointment.lastLifecycleSource !== 'office-scheduling'
    || !['confirmed', 'temporary_hold'].includes(appointment.status)
    || appointment.backdated || appointment.bookingMode === 'backdated'
    || !validId(appointment.customerId) || !validId(appointment.propertyId)
    || !validId(appointment.workOrderIds?.[0]) || !Number.isFinite(Date.parse(event.at))) stale();
  const { dateKey: date, primaryStart: time } = event.to || {};
  const { dateKey: previousDate, primaryStart: previousTime } = event.from || {};
  if (!validPlacement(date, time) || !validPlacement(previousDate, previousTime)
    || (date === previousDate && time === previousTime)
    || appointment.date !== date || appointment.startTime !== time || !upcomingNotice(date, time)) stale();
  return { date, time, previousDate, previousTime, status: appointment.status, at: event.at };
}

function verifyOrder(order, appointment, changeId, schedule) {
  const statusMatches = schedule.status === 'temporary_hold' ? order.status === 'Reserva temporal'
    : ['confirmada', 'confirmed', 'pendiente', 'pending', 'asignada'].includes(cleanText(order.status, 80).toLowerCase());
  if (!statusMatches || order.appointmentId !== appointment.id || order.clientId !== appointment.customerId
    || order.propertyId !== appointment.propertyId || order.date !== schedule.date || order.time !== schedule.time
    || order.lastOfficeTimeChangeId !== changeId || order.lastOfficeTimeChangedAtIso !== schedule.at
    || order.lastOfficeScheduleChangeId !== changeId || order.customerCommunicationOwner === false
    || (order.appointmentAssignmentRole && order.appointmentAssignmentRole !== 'primary')
    || order.backdated || order.bookingMode === 'backdated' || order.operationalOutcomeStatus) stale();
}

// These keys bind a checkbox to THIS appointment, change, recipient, destination
// and exact text. A different phone or name after preview requires a fresh choice.
function previewRecipient(recipient, appointmentId, changeId, schedule) {
  const languageCode = templateLanguageForRecipient(recipient);
  const message = renderScheduleChangeText({ ...schedule, name: recipient.name, languageCode, now: new Date(schedule.at) });
  const phone = normalizeWhatsAppPhone(recipient.whatsapp || recipient.phone);
  const recipientKey = hashId(JSON.stringify([appointmentId, changeId, recipient.recipientKey, phone, message]), 64);
  return {
    recipient, languageCode,
    preview: { recipientKey, name: recipient.name, role: recipient.role, phone, message,
      originalConfirmation: recipient.originalConfirmation === true },
  };
}

// Notification is a second, explicitly authorized operation. No scheduling write
// depends on this transaction. One committed selection per appointment and event
// protects a retry even if the browser lost the first response and its request ID.
async function scheduleChangeNotice({ db, data, send, actor, requireOfficeRole }) {
  const { appointmentId, changeId } = data;
  if (!validId(appointmentId) || !validId(changeId) || !validId(actor.id)) invalid('Selecciona un cambio de horario válido.');
  const keys = send ? selectedKeys(data) : [];
  const receiptId = 'SCHEDULE-NOTICE-' + hashId(JSON.stringify([appointmentId, changeId]), 48);
  const receiptRef = db.collection('bookingIdempotency').doc(receiptId);
  const identity = { appointmentId, changeId };
  const fingerprint = hashId(JSON.stringify([actor.id, keys]), 64);
  const whatsapp = createWhatsAppTransactionalService({ db });
  const requestedAt = new Date();
  return db.runTransaction(async transaction => {
    const [profile, receipt] = await Promise.all([
      transaction.get(db.collection('users').doc(actor.id)),
      transaction.get(receiptRef),
    ]);
    requireOfficeRole(profile.data()?.active === true ? profile.data().role : null);
    if (send && receipt.exists) {
      if (receipt.data().fingerprint !== fingerprint) invalid('Este cambio ya tiene avisos registrados. Revisa el monitor de WhatsApp.');
      return { success: true, ...identity, queuedCount: receipt.data().queueIds.length, replayed: true };
    }

    const source = (await transaction.get(db.collection('appointments').doc(appointmentId))).data();
    if (source?.appointmentId && source.appointmentId !== appointmentId) stale();
    const appointment = { ...source, id: appointmentId };
    const schedule = verifiedChange(appointment, actor, changeId);
    const workOrderId = appointment.workOrderIds[0];
    const order = { ...(await transaction.get(db.collection('workOrders').doc(workOrderId))).data(), id: workOrderId };
    verifyOrder(order, appointment, changeId, schedule);
    const { customerName, recipients } = await resolveBookingChangeAudience({ db, transaction, appointment, order });
    const options = recipients.map(item => previewRecipient(item, appointmentId, changeId, schedule))
      .filter(item => validWhatsAppPhone(item.preview.phone));
    if (!send) return {
      success: true, ...identity, date: schedule.date, time: schedule.time, previousDate: schedule.previousDate,
      previousTime: schedule.previousTime, status: schedule.status, customerName,
      recipients: options.map(item => item.preview), queuedCount: receipt.data()?.queueIds?.length || 0,
    };
    const selected = options.filter(item => keys.includes(item.preview.recipientKey));
    if (selected.length !== keys.length || new Set(selected.map(item => item.preview.phone)).size !== keys.length) {
      invalid('Los contactos cambiaron. Revisa los destinatarios antes de volver a enviar.');
    }
    const settings = await whatsapp.getTransportSettings(transaction).catch(error => {
      if (error.code === 'whatsapp_transactional_outbound_disabled') invalid('Los envíos de WhatsApp están desactivados.', 'whatsapp-disabled');
      throw error;
    });
    // Meta requires a separately approved template. Never silently fall back
    // to a generic confirmation, especially for an unconfirmed reservation.
    if (settings.transactionalProvider !== 'wacli') invalid('El proveedor configurado no admite este aviso de cambio de horario.', 'whatsapp-provider-unsupported');
    const queueIds = [];
    for (const { recipient, languageCode, preview } of selected) {
      const queueId = 'appointment-schedule-change-' + preview.recipientKey;
      const result = await whatsapp.queueWacliText({
        transaction, queueId, to: preview.phone, text: preview.message,
        metadata: {
          notificationType: 'appointment-schedule-change', reason: 'office-manual-schedule-change',
          clientId: order.clientId, appointmentId, workOrderId, scheduleChangeId: changeId,
          appointmentStatus: schedule.status, appointmentDate: schedule.date, appointmentTime: schedule.time,
          lastOfficeTimeChangedAtIso: schedule.at, sourceOccurredAtMs: requestedAt.getTime(),
          recipientId: recipient.id, recipientRevision: recipient.recipientKey, recipientSourceId: recipient.sourceId || null, recipientType: recipient.recipientType,
          recipientName: recipient.name, recipientRole: recipient.role, languageCode,
          requestedById: actor.id, requestedByName: actor.name, createdByUserId: actor.id, createdByName: actor.name,
        },
      });
      if (!result.queued) invalid('Revisa el número de WhatsApp del destinatario.');
      queueIds.push(queueId);
    }
    transaction.create(receiptRef, {
      ...identity, fingerprint, queueIds, actorId: actor.id, requestId: cleanText(data.requestId, 240),
      createdAtIso: requestedAt.toISOString(),
    });
    return { success: true, ...identity, queuedCount: queueIds.length, replayed: false };
  });
}

module.exports = { scheduleChangeNotice };
