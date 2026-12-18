'use strict';

const { BookingAuthorityError, cleanText, hashKey } = require('./bookingAuthorityCore');
const { appointmentRecipientDirectory } = require('./customerContactDirectory');
const { resolvePropertyLocation } = require('./propertyLocations');
const { SUCCESS_STATES } = require('./appointmentCommunicationAuthority');
const { notificationQueueIds, templateLanguageForRecipient } = require('./appointmentNotificationService');
const { normalizeWhatsAppPhone, validWhatsAppPhone } = require('./whatsappTransactionalService');

function documentId(value, limit = 180) {
  return typeof value === 'string' && value.length > 0 && value === cleanText(value, limit)
    && !value.includes('/') && value !== '.' && value !== '..';
}

// Only personal numbers. A group JID or an extension must never turn into a
// plausible customer number by dropping the non-digit characters.
function individualNumber(raw) {
  const text = String(raw ?? '').trim();
  if (!/^\+?[\d\s().-]+$/.test(text) || (text.startsWith('+') && text.replace(/\D/g, '').length < 8)) return '';
  const digits = normalizeWhatsAppPhone(text);
  return validWhatsAppPhone(digits) && !digits.startsWith('0') ? digits : '';
}

async function originalConfirmations(db, transaction, order) {
  const history = order.confirmationNotifications || order.confirmationNotification;
  const ids = [...new Set([...notificationQueueIds(history), ...notificationQueueIds(history, { preferLatest: true })])].slice(-50);
  const messages = await Promise.all(ids.filter(id => documentId(id, 1200)).map(async id => {
    const snapshot = await transaction.get(db.collection('whatsappOutboundQueue').doc(id));
    return snapshot.exists ? snapshot.data() : null;
  }));
  // A recipient preference, queued command, later update or reminder is not
  // evidence that the initial confirmation was sent to this person.
  const confirmations = messages.filter(message => message?.notificationType === 'appointment-confirmation'
    && message.clientId === order.clientId && message.appointmentId === order.appointmentId
    && message.workOrderId === order.id && SUCCESS_STATES.has(message.status));
  const created = confirmations.filter(message => message.reason === 'appointment-created');
  return created.length ? created : confirmations.filter(message => message.reason === 'appointment-confirmed');
}

function originalMatch(message, recipient, phone) {
  return individualNumber(message.to) === phone
    && (!message.recipientType || message.recipientType === recipient.recipientType)
    && (!message.recipientId || message.recipientId === recipient.id)
    && (!message.recipientSourceId || message.recipientSourceId === recipient.sourceId)
    && (message.recipientId === recipient.id
      || (message.recipientType === recipient.recipientType && message.recipientSourceId === recipient.sourceId));
}

function currentProfile(directory, recipient) {
  const { customer, property, assignments, contactById, linkedCustomerById } = directory;
  if (recipient.recipientType === 'client') return customer;
  if (recipient.source === 'legacy_property_contact') {
    // An archived relationship must not reappear via an old embedded copy.
    if (assignments.some(item => item.scope === 'all_properties' || item.propertyId === property.id)) return null;
    return directory.legacyProfiles.get(recipient.id);
  }
  const contact = contactById.get(recipient.sourceId);
  if (!contact || contact.clientId !== customer.id) return null;
  if (!contact.linkedCustomerId) return contact;
  const linked = linkedCustomerById.get(contact.linkedCustomerId);
  return linked?.id === contact.linkedCustomerId ? linked : null;
}

// Both the preview and the actual outbound command call this inside their
// transaction. Only the current CRM directory can supply an address. Historical
// communication snapshots are read as evidence and are never changed.
async function resolveBookingChangeAudience({ db, transaction, appointment = {}, order = {}, targetId }) {
  const empty = { customerName: '', recipients: [] };
  const { customerId: clientId, propertyId, dwellingId = '' } = appointment;
  const appointmentId = appointment.appointmentId || appointment.id;
  if (!transaction || ![appointmentId, order.id, clientId, propertyId].every(value => documentId(value))
    || (appointment.id && appointment.id !== appointmentId)
    || order.appointmentId !== appointmentId || order.clientId !== clientId || order.propertyId !== propertyId
    || (dwellingId && !documentId(dwellingId)) || (order.dwellingId || '') !== dwellingId
    || (appointment.workOrderIds?.length && appointment.workOrderIds[0] !== order.id)
    || [order.appointmentAssignmentRole, order.assignmentRole].some(role => role && role !== 'primary')
    || !['confirmed', 'temporary_hold'].includes(appointment.status)
    || order.customerCommunicationOwner === false || appointment.backdated || order.backdated
    || appointment.bookingMode === 'backdated' || order.bookingMode === 'backdated') return empty;

  const directory = await appointmentRecipientDirectory(db, { clientId, propertyId, dwellingId, transaction });
  const { customer, property } = directory;
  if (customer?.id !== clientId || property?.id !== propertyId || property.clientId !== clientId) return empty;
  try {
    await resolvePropertyLocation({ db, transaction, customer, property, request: { customerId: clientId, dwellingId } });
  } catch (error) {
    if (error instanceof BookingAuthorityError) return empty;
    throw error;
  }

  const originals = !targetId && appointment.status === 'confirmed' ? await originalConfirmations(db, transaction, order) : [];
  const byNumber = new Map();
  for (const recipient of directory.recipients) {
    if (targetId && recipient.id !== targetId) continue;
    const profile = currentProfile(directory, recipient);
    if (!profile || profile.active === false || !documentId(recipient.sourceId)) continue;
    const phone = individualNumber(profile.whatsapp || profile.phone);
    if (!phone || phone !== individualNumber(recipient.whatsapp)) continue;
    const { id, sourceId, recipientType, name, role } = recipient;
    const preferredLanguage = templateLanguageForRecipient(profile, {
      preferredLanguage: customer.preferredLanguage, templateLanguage: customer.templateLanguage || recipient.preferredLanguage,
    });
    const originalConfirmation = originals.some(message => originalMatch(message, recipient, phone));
    // Select a shared phone once, under the identity actually addressed at creation.
    if (byNumber.has(phone) && !originalConfirmation) continue;
    const recipientKey = hashKey(JSON.stringify([appointmentId, order.id, appointment.status, order.lastOfficeTimeChangeId || order.lastOfficeScheduleChangeId,
      appointment.date, appointment.startTime, clientId, propertyId, dwellingId,
      id, sourceId, recipientType, recipient.assignmentId, recipient.linkedCustomerId, name, role, phone, preferredLanguage]), 48);
    byNumber.set(phone, { id, sourceId, recipientType, name, role, phone, whatsapp: phone,
      preferredLanguage, originalConfirmation, recipientKey });
  }
  return { customerName: cleanText(customer.name || customer.company, 180), recipients: [...byNumber.values()] };
}

// Recheck the selected identity at dispatch, not just when the operator clicks.
// A later telephone change or revoked relationship must never redirect a queued
// notice. The live lookup is scoped to the existing recipient and skips history.
async function currentNoticeRecipient(db, transaction, row, order) {
  if (!documentId(row.appointmentId) || !documentId(row.recipientId, 240)) return false;
  const snapshot = await transaction.get(db.collection('appointments').doc(row.appointmentId));
  const appointment = { ...snapshot.data(), id: row.appointmentId };
  if (appointment.status !== row.appointmentStatus || appointment.date !== row.appointmentDate
    || appointment.startTime !== row.appointmentTime || appointment.workOrderIds?.[0] !== row.workOrderId) return false;
  const { recipients } = await resolveBookingChangeAudience({
    db, transaction, appointment, order: { ...order, id: row.workOrderId }, targetId: row.recipientId,
  });
  return recipients.some(recipient => recipient.whatsapp === row.to && recipient.recipientKey === row.recipientRevision);
}

function upcomingNotice(date, time) {
  // Aruba operates at UTC-4 throughout the year.
  return Date.parse(date + 'T' + time + ':00-04:00') > Date.now();
}

module.exports = { resolveBookingChangeAudience, currentNoticeRecipient, upcomingNotice };
