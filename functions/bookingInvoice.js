'use strict';

const { BOOKING_ERROR_CODES, BookingAuthorityError, invoiceReference, hashKey, cleanText } = require('./bookingAuthorityCore');
const { normalizeCatalogService, serviceItem } = require('./serviceCatalog');
const { adjustmentBalance, fullyCredited } = require('./commercialAdjustments');

const { invoiceEquipmentSources, installationLabel } = require('./invoiceEquipmentSource');
const { equipmentForVisit, previousUnitSources, splitLine } = require('./invoiceVanAllocation');

const ROOT = 'commercialWorkspaces/DEMAC';

function fail(reason, message) {
  throw new BookingAuthorityError(BOOKING_ERROR_CODES.INVALID_REQUEST, message, { reason });
}

// This deterministic guard links to the authoritative Appointment. A second
// offer for a different van or day must contend for the same document.
function guardRef(db, invoiceId) {
  return db.collection('bookingIdempotency').doc('invoice-' + hashKey(invoiceId, 40));
}

async function bookedInvoiceAppointment(db, transaction, invoiceId) {
  const claim = await transaction.get(guardRef(db, invoiceId));
  if (!claim.exists) return '';
  const { appointmentId, invoiceId: linkedId } = claim.data();
  if (linkedId !== invoiceId || !appointmentId) fail('invoice-link-invalid', 'Review the existing invoice booking link.');
  const appointment = (await transaction.get(db.collection('appointments').doc(appointmentId))).data();
  if (appointment?.sourceInvoice?.id !== invoiceId) fail('invoice-link-invalid', 'Review the existing invoice booking link.');
  return ['cancelled', 'canceled'].includes(appointment.status) ? '' : appointmentId;
}

// Only the Office facade installs this capability. A browser flag, an old
// token role or another Booking Authority consumer cannot grant sales access.
async function authorizeInvoice(db, tx, actor, requireOfficeRole) {
  if (process.env.DEMAC_COMMERCIAL_ENABLED !== 'true' || !requireOfficeRole ||
      actor?.source !== 'office-scheduling' || !actor.id) {
    fail('invoice-booking-unavailable', 'Invoice scheduling is unavailable.');
  }
  const profile = (await tx.get(db.collection('users').doc(actor.id))).data();
  requireOfficeRole(profile?.role);
  try {
    require('./commercialWorkspace').authorise(profile, actor.id, 'get_document', {});
  } catch (error) {
    if (error.code !== 'permission-denied') throw error;
    throw Object.assign(new Error('Your account cannot schedule invoices.'), { code: 'permission_denied' });
  }
}

function validId(value) {
  return typeof value === 'string' && value && !/[\/\u0000-\u001f]/.test(value) &&
    !['.', '..'].includes(value) && cleanText(value, 120) === value;
}

function invalidCatalog() {
  fail('invoice-service-review', 'Check the active service and visit duration in Services & Products before scheduling.');
}

function remainingServices(invoice) {
  const services = invoice.lines.filter(line => line?.kind !== 'product');
  if (!invoice.adjustments && !invoice.creditedCents) return services;
  try {
    adjustmentBalance(invoice);
    const touched = new Set(invoice.adjustments.flatMap(note =>
      note.type === 'credit_note' ? note.lines.map(line => line.lineId) : []));
    // A partial credit is an amount, not a quantity. Never infer units from
    // money or silently omit a visit in response to a price concession.
    const kept = services.filter(line => !touched.has(line.id) || !fullyCredited(invoice, line));
    if (!kept.some(line => touched.has(line.id))) return kept;
  } catch (error) {
    if (error?.code !== 'failed-precondition') throw error;
  }
  fail('invoice-credit-review', 'Review the credited lines with Finance before scheduling this invoice.');
}

// Read only service IDs produced by the commercial writer. No keyword, price,
// marketing choice or generic Scheduling tile establishes the visit duration.
async function readInvoiceWork({ db, tx, actor, requireOfficeRole, reference, request }) {
  const { id, version } = invoiceReference(reference, false);
  await authorizeInvoice(db, tx, actor, requireOfficeRole);
  const [snapshot, alreadyBooked] = await Promise.all([
    tx.get(db.collection(ROOT + '/documents').doc(id)),
    bookedInvoiceAppointment(db, tx, id),
  ]);
  if (alreadyBooked) fail('invoice-already-booked', 'This invoice already has an appointment. Open it to reschedule.');
  const sale = snapshot.data();
  if (!sale || sale.type !== 'invoice' || sale.status !== 'issued' || sale.id !== id ||
      sale.number !== id || sale.version !== version || sale.sourceAppointmentId || sale.appointmentId || sale.invoiceId ||
      (sale.creditedCents && sale.creditedCents >= sale.totalCents) ||
      !sale.customerId || !Array.isArray(sale.lines) || sale.lines.length > 60 || sale.lines.some(line => !line)) {
    fail('invoice-unavailable', 'This invoice changed or is unavailable. Reopen it before scheduling.');
  }
  const services = remainingServices(sale);
  if (services.some(line => line?.kind !== 'service' || !validId(line.catalogItemId) || !validId(line.id)) ||
      new Set(services.map(line => line.id)).size !== services.length) invalidCatalog();
  const ids = [...new Set(services.map(line => line.catalogItemId))];
  const catalog = new Map(await Promise.all(ids.map(async key => {
    const raw = (await tx.get(db.collection('services').doc(key))).data();
    if (!raw || !serviceItem(raw) || (raw.id && raw.id !== key)) invalidCatalog();
    const definition = raw.serviceDefinition;
    const minutes = definition?.duration?.minutes;
    const noVisit = definition?.workshopOnly === true || definition?.includedInInstallation === true;
    if (definition?.version !== 1 || !Number.isSafeInteger(minutes) ||
        (noVisit ? minutes !== 0 : minutes < 30 || minutes > 720) ||
        (raw.durationMinutes != null && raw.durationMinutes !== minutes)) invalidCatalog();
    const preset = normalizeCatalogService({ ...raw, id: key });
    if (!noVisit && !preset) invalidCatalog();
    return [key, preset];
  })));
  const equipment = invoiceEquipmentSources(sale);
  const workLines = [];
  let minutes = 0;
  for (const line of services) {
    const preset = catalog.get(line.catalogItemId);
    if (!preset) continue;
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1) invalidCatalog();
    const equipmentSource = equipment.get(line.id);
    const installation = equipmentSource || /\b(?:install(?:ation)?s?|instalaci[oó]n)\b/i.test([line.label, preset.label, preset.id].join(' ').replace(/_/g, ' '));
    const label = cleanText(line.label, 240) || preset.label;
    workLines.push({ id: line.id, serviceId: line.catalogItemId, presetId: preset.id,
      ...(installation ? { installation: true } : {}),
      ...(equipmentSource ? { equipmentSource } : {}),
      label: installation ? installationLabel(sale, line, label, equipmentSource) : label, quantity: line.quantity,
      durationMinutesPerUnit: preset.durationMinutesPerUnit });
    minutes += line.quantity * preset.durationMinutesPerUnit;
  }
  if (!Number.isSafeInteger(minutes)) invalidCatalog();
  if (!minutes) fail('invoice-no-visit', 'This invoice has no work requiring a customer visit.');
  const workToken = hashKey(JSON.stringify([id, version, sale.customerId, sale.propertyId || '', workLines]), 64);
  if (request && (request.project || request.customerId !== sale.customerId ||
      (sale.propertyId && sale.propertyId !== request.propertyId) ||
      request.sourceInvoice.workToken !== workToken || !sameScope(request.workLines, workLines))) {
    fail('invoice-work-changed', 'The invoice customer, property or work changed. Reopen it to check the current spots.');
  }
  return { success: true, invoice: { id, number: id, version, customerId: sale.customerId,
    propertyId: sale.propertyId || '', workToken }, workLines, requiredSpots: Math.ceil(minutes / 60) };
}

function sameScope(actual, expected, checkMinutes = false) {
  return actual?.length === expected.length && expected.every((line, index) => {
    const item = actual[index];
    return item && item.id === line.id && item.serviceId === line.serviceId &&
      item.presetId === line.presetId && item.quantity === line.quantity && !item.manualDurationMinutes &&
      (!checkMinutes || (item.durationMinutesPerUnit === line.durationMinutesPerUnit &&
        item.durationMinutes === line.durationMinutesPerUnit * line.quantity));
  });
}

// A helper can take whole service units from the end of the invoice, never
// half an installation. Keep one commercial scope and one notification owner.
function invoiceAssignments({ workLines, requiredSpots }, option, sources) {
  const lanes = option.assignments;
  if (!sameScope(option.workItems, workLines, true) || lanes.length > 2 ||
      lanes[0]?.role !== 'primary' || (lanes[1] && (!option.workloadSupport ||
      lanes[1].role !== 'support' || lanes[0].vanId === lanes[1].vanId)) ||
      lanes.some(lane => (lane.time || option.time) !== option.time ||
        lane.slots !== Math.ceil(lane.durationMinutes / 60)) ||
      lanes.reduce((sum, lane) => sum + lane.slots, 0) !== requiredSpots) return null;
  const groups = lanes.map(() => []);
  let index = 0;
  let remaining = lanes[0].durationMinutes;
  for (const line of workLines) {
    let units = line.quantity;
    while (units) {
      if (!remaining) remaining = lanes[++index]?.durationMinutes;
      const count = Math.min(units, Math.floor(remaining / line.durationMinutesPerUnit));
      if (!count) return null;
      groups[index].push(...splitLine(line, line.quantity - units, count, sources));
      remaining -= count * line.durationMinutesPerUnit;
      units -= count;
    }
  }
  return remaining === 0 && index === lanes.length - 1 ? groups : null;
}

// Rescheduling can change the van and time, but cannot replace sold services
// with shorter presets. Partial completion already records the exact remainder.
function retainedInvoiceWork(appointment, request, option, partialRevision) {
  const previous = appointment.workItems;
  const outcome = appointment.executionOutcome;
  let workLines = previous?.map(item => ({ ...item }));
  if (partialRevision != null) {
    const remaining = outcome?.remainingWorkLines;
    if (previous?.length !== 1 || outcome?.status !== 'partial' || outcome.revision !== partialRevision ||
        outcome.remainingWorkStatus !== 'pending_schedule' || remaining?.length !== 1 ||
        remaining[0].quantity !== outcome.remainingQuantity) {
      fail('invoice-work-changed', 'Review the remaining work on the original appointment.');
    }
    workLines = [{ ...previous[0], id: remaining[0].id, quantity: outcome.remainingQuantity }];
  }
  if (request.project || !workLines?.length || !sameScope(request.workLines, workLines)) {
    fail('invoice-work-changed', 'Keep the services and quantities on the original invoice.');
  }
  const minutes = workLines.reduce((sum, line) => sum + line.quantity * line.durationMinutesPerUnit, 0);
  const work = { invoice: appointment.sourceInvoice, workLines, requiredSpots: Math.ceil(minutes / 60) };
  const sources = partialRevision == null ? previousUnitSources(appointment, workLines) : null;
  const groups = invoiceAssignments(work, option, sources);
  if (!groups) fail('invoice-work-changed', 'Keep the duration and whole units on the original invoice.');
  return { ...work, groups };
}

async function prepareInvoiceBooking({ db, tx, actor, requireOfficeRole, request, option,
  appointmentId, now, customer, property, locks, invoiceParent, context }) {
  let work;
  if (invoiceParent) {
    await authorizeInvoice(db, tx, actor, requireOfficeRole);
    const parent = await tx.get(db.collection(ROOT + '/appointmentInvoices').doc(context.sourcePartialAppointmentId));
    if (parent.data()?.invoiceId !== invoiceParent.sourceInvoice.id || !context.sourcePartialOutcomeRevision) {
      fail('invoice-link-invalid', 'Review the existing invoice booking link.');
    }
    work = retainedInvoiceWork(invoiceParent, request, option, context.sourcePartialOutcomeRevision);
  } else {
    work = await readInvoiceWork({ db, tx, actor, requireOfficeRole, reference: request.sourceInvoice, request });
  }
  const { id, version, number } = work.invoice;
  const sources = equipmentForVisit(work.workLines, option.assignments, context.invoiceEquipment);
  const groups = work.groups || invoiceAssignments(work, option, sources);
  if (!groups || customer.active === false || property.active === false ||
      customer.id !== request.customerId || property.id !== request.propertyId ||
      locks.length !== work.requiredSpots || option.assignments.some(lane =>
        locks.filter(lock => lock.date === option.date && lock.vanId === lane.vanId).length !== lane.slots)) {
    fail('invoice-capacity-changed', 'Review the customer, property and available spots before booking this invoice.');
  }
  const claim = db.collection(ROOT + '/appointmentInvoices').doc(appointmentId);
  if ((await tx.get(claim)).exists) fail('invoice-link-invalid', 'This visit is already linked to an invoice.');
  const audit = { invoiceId: id, appointmentId, invoiceVersion: version, createdAt: now.toISOString(), createdBy: actor.id };
  return {
    sourceInvoice: { id, version, number },
    groups,
    write() {
      if (!invoiceParent) tx.set(guardRef(db, id), audit);
      tx.set(claim, { ...audit, source: 'invoice-booking' });
    },
  };
}

module.exports = { authorizeInvoice, bookedInvoiceAppointment, readInvoiceWork, invoiceAssignments, retainedInvoiceWork, prepareInvoiceBooking };
