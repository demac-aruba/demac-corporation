const { invoiceVanWork } = require('./invoiceVanWork');
const { referenceMessageParts } = require('./bookingVisitReferences');
const { bookingLocationLabel, bookingMessageAddressLines } = require('./bookingLocationDisplay');
const { canonicalizeVanCatalog, resolveCanonicalVanId } = require("./bookingVanIdentity");
const { endTimeFromOccupiedSlots, workOrderCapacityInterval } = require("./bookingCapacityAvailability");
const { AFTERNOON_SLOTS, halfDayRule, isHalfDay, occupiedSlots } = require("./bookingSchedulingPrimitives");
const { pendingPeriod, pendingSlotsForVan } = require("./technicianScheduleAvailability");
const { createWhatsAppTransactionalService, safeDocumentId, validWacliRecipient } = require("./whatsappTransactionalService");

const VAN_DAILY_LANGUAGE = "es";
const PREFERRED_LUNCH_START_MINUTES = 12 * 60;
const LUNCH_DURATION_MINUTES = 60;
const AFTERNOON_START_MINUTES = timeToMinutes(AFTERNOON_SLOTS[0]) || (13 * 60 + 30);
const INACTIVE_WORK_ORDER_STATUSES = new Set([
  "Solicitud recibida",
  "Reserva temporal",
  "Cancelada",
  "Reprogramada",
  "Completada",
  "Facturada",
  "Pagada",
]);
const DEFAULT_VAN_GROUP_NAMES = Object.freeze({
  "VAN-1": "TEC - Miguel",
  "VAN-2": "Gollo y Walter",
  "VAN-3": "TEC - Mario y Ronald",
  "VAN-4": "TEC - Alejandro y Edwin",
});

function normalizedText(value) {
  return String(value ?? "").trim();
}

function normalizedIdentity(value) {
  return normalizedText(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function phoneDigits(value) {
  return normalizedText(value).replace(/\D/g, "");
}

function activeWorkOrder(order) {
  return Boolean(order) && !INACTIVE_WORK_ORDER_STATUSES.has(normalizedText(order.status));
}

function isSupportOrder(order) {
  return normalizedText(order?.appointmentAssignmentRole || order?.assignmentRole).toLowerCase() === "support";
}

function orderTimeKey(order) {
  return normalizedText(order.time || "99:99").padStart(5, "0");
}

function timeToMinutes(value) {
  const match = normalizedText(value).match(/^(\d{1,2}):(\d{2})/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

function minutesToTime(value) {
  const total = Math.max(0, Math.round(Number(value) || 0));
  const hour = Math.floor(total / 60) % 24;
  const minute = total % 60;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function formatClock(value) {
  const match = normalizedText(value).match(/^(\d{1,2}):(\d{2})/);
  if (!match) return normalizedText(value) || "Hora pendiente";
  const hour = Number(match[1]);
  const minute = match[2];
  return `${hour % 12 || 12}:${minute} ${hour >= 12 ? "PM" : "AM"}`;
}

function formatScheduleDate(dateKey) {
  const date = new Date(`${dateKey}T12:00:00Z`);
  return new Intl.DateTimeFormat("es-ES", {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "long",
    timeZone: "UTC",
  }).format(date);
}

function workSummary(order) {
  const workItems = Array.isArray(order.appointmentWorkItems) ? order.appointmentWorkItems : [];
  if (workItems.length) {
    return workItems
      .map((item) => {
        const label = normalizedText(item.label || item.presetId || item.serviceId || "Trabajo");
        const quantity = Math.max(1, Number(item.quantity) || 1);
        return `${label} × ${quantity}`;
      })
      .join("; ");
  }
  return normalizedText(order.appointmentWorkLabel || order.problem || order.serviceId || "Trabajo programado");
}

function customerDescription(order) {
  return normalizedText(order.customerFacingDescription || order.problem);
}

function explicitOrderDurationMinutes(order) {
  const direct = Number(order?.appointmentDurationMinutes);
  if (Number.isFinite(direct) && direct > 0) return Math.max(30, Math.round(direct));
  const workItems = Array.isArray(order?.appointmentWorkItems) ? order.appointmentWorkItems : [];
  const itemDuration = workItems.reduce((sum, item) => sum + Math.max(0, Number(item?.durationMinutes) || 0), 0);
  return itemDuration > 0 ? Math.max(30, Math.round(itemDuration)) : 0;
}

function orderDurationMinutes(order) {
  const explicit = explicitOrderDurationMinutes(order);
  if (explicit > 0) return explicit;
  const start = timeToMinutes(order?.time);
  const end = timeToMinutes(order?.appointmentEndTime);
  if (start !== null && end !== null && end > start) return Math.max(30, end - start);
  const slots = Number(order?.scheduledSlots);
  if (Number.isFinite(slots) && slots > 0) return Math.max(30, Math.round(slots * 60));
  return 60;
}

function projectedOrderEndMinutes(order) {
  const start = timeToMinutes(order?.time);
  return start === null ? null : start + orderDurationMinutes(order);
}

function hasCanonicalReservedCapacity(order) {
  if (Array.isArray(order?.scheduledSlots)) return order.scheduledSlots.length > 0;
  const slots = Number(order?.scheduledSlots);
  return Number.isFinite(slots) && slots > 0;
}

function canonicalReservedEndTime(order, halfDaySchedules = []) {
  if (!hasCanonicalReservedCapacity(order)) return "";
  if (Array.isArray(order?.scheduledSlots)) {
    const stored = order.scheduledSlots.map((slot) => normalizedText(slot)).filter(Boolean);
    const end = endTimeFromOccupiedSlots(stored);
    if (end) return end;
  } else {
    const slotCount = Math.max(1, Math.round(Number(order?.scheduledSlots) || 0));
    const halfDay = isHalfDay(normalizedText(order?.vanId), normalizedText(order?.date), halfDaySchedules);
    const stored = occupiedSlots(normalizedText(order?.time), slotCount, halfDay);
    const end = endTimeFromOccupiedSlots(stored);
    if (end) return end;
  }
  return "";
}

function displayedOrderEndTime(order, halfDaySchedules = []) {
  const start = timeToMinutes(order?.time);
  if (order?.fullDaySingleProperty === true) {
    const explicitCapacityEnd = normalizedText(order?.appointmentCapacityEndTime);
    const explicitCapacityEndMinutes = timeToMinutes(explicitCapacityEnd);
    if (start !== null && explicitCapacityEndMinutes !== null && explicitCapacityEndMinutes > start) {
      return explicitCapacityEnd;
    }
    const reservedEnd = canonicalReservedEndTime(order, halfDaySchedules);
    if (reservedEnd) return reservedEnd;
  }
  const explicitDuration = explicitOrderDurationMinutes(order);
  if (start !== null && explicitDuration > 0) return minutesToTime(start + explicitDuration);

  const storedEnd = normalizedText(order?.appointmentEndTime);
  const storedEndMinutes = timeToMinutes(storedEnd);
  if (start !== null && storedEndMinutes !== null && storedEndMinutes > start) return storedEnd;

  // scheduledSlots is historical/capacity metadata only. It remains a fallback for
  // records that predate canonical duration/end snapshots, never the modern timing
  // authority. This prevents lunch gaps from being added to technician-visible time.
  return canonicalReservedEndTime(order, halfDaySchedules);
}

function technicianInstructions(appointment, order) {
  const direct = normalizedText(order?.technicianInstructions);
  const lineInstructions = (Array.isArray(appointment?.workLines) ? appointment.workLines : [])
    .map((line) => normalizedText(line?.technicianInstructions))
    .filter(Boolean);
  const unique = [...new Set([direct, ...lineInstructions].filter(Boolean))];
  return unique.join("\n");
}

function propertyAccessInstructions(property) {
  return normalizedText(
    property?.accessInstructions
      || property?.propertyAccessInstructions
      || property?.entryInstructions
      || property?.accessNotes,
  );
}

function staffNamesForOrder(order, staffById = new Map()) {
  return [...new Set((Array.isArray(order.technicianIds) ? order.technicianIds : [])
    .map((id) => normalizedText(staffById.get(String(id))?.name || staffById.get(String(id))?.displayName))
    .filter(Boolean))];
}

function firstName(value) {
  return normalizedText(value).split(/\s+/).filter(Boolean)[0] || "";
}

function staffFirstNamesForOrder(order, staffById = new Map()) {
  return [...new Set(staffNamesForOrder(order, staffById).map(firstName).filter(Boolean))];
}

function geographicDistrict(property) {
  const explicit = normalizedText(property?.district || property?.addressDistrict);
  if (explicit) return explicit;
  const source = normalizedText(property?.operationalZone || property?.zone).toLowerCase();
  if (source.includes("oranjestad")) return "Oranjestad";
  if (source.includes("noord")) return "Noord";
  if (source.includes("paradera")) return "Paradera";
  if (source.includes("santa cruz")) return "Santa Cruz";
  if (source.includes("savaneta")) return "Savaneta";
  if (source.includes("san nicolas") || source.includes("san nicolaas")) return "San Nicolas";
  return "";
}

function geographicZone(property) {
  return normalizedText(property?.neighborhood || property?.addressNeighborhood);
}

function propertyLocationName(property) {
  const name = normalizedText(property?.name);
  if (!name) return "";
  const normalized = name.toLowerCase().replace(/\s+/g, " ");
  if (normalized === "primary property" || normalized === "property" || /^property\s+\d+$/.test(normalized)) return "";
  return name;
}

function samePersonAsCustomer(recipient, client) {
  if (!recipient || !client) return false;
  if (normalizedText(recipient.recipientType).toLowerCase() === "client") return true;
  if (normalizedText(recipient.sourceId) && normalizedText(recipient.sourceId) === normalizedText(client.id)) return true;
  const recipientName = normalizedIdentity(recipient.name);
  const clientName = normalizedIdentity(client.name || client.company);
  if (recipientName && clientName && recipientName === clientName) return true;
  const recipientPhone = phoneDigits(recipient.whatsapp || recipient.phone);
  const clientPhone = phoneDigits(client.whatsapp || client.phone);
  return Boolean(recipientPhone && clientPhone && recipientPhone === clientPhone);
}

function arrivalContact(order, client) {
  const recipients = Array.isArray(order.notificationRecipients) ? order.notificationRecipients : [];
  const preferred = recipients.find((recipient) => (
    recipient?.technicianArrival === true
      && normalizedText(recipient.name)
      && !samePersonAsCustomer(recipient, client)
  ));
  if (!preferred) return null;
  return { name: normalizedText(preferred.name), source: "additional-property-contact" };
}

function supportUnitCount(order) {
  const items = Array.isArray(order?.appointmentWorkItems) ? order.appointmentWorkItems : [];
  const itemQuantity = items.reduce((sum, item) => sum + Math.max(0, Number(item?.quantity) || 0), 0);
  if (itemQuantity > 0) return itemQuantity;
  const airCount = Number(order?.airConditionerCount);
  if (Number.isFinite(airCount) && airCount > 0) return Math.round(airCount);
  const slots = Number(order?.scheduledSlots);
  return Number.isFinite(slots) && slots > 0 ? Math.round(slots) : 1;
}

function primaryVanLabel(appointment, supportVanId = "") {
  const assignments = Array.isArray(appointment?.assignments) ? appointment.assignments : [];
  const primary = assignments.find((assignment) => normalizedText(assignment?.role).toLowerCase() !== "support")
    || assignments.find((assignment) => normalizedText(assignment?.vanId) !== normalizedText(supportVanId));
  return normalizedText(primary?.vanName || primary?.vanId);
}

function mergeSupportWorkItems(left, right) {
  const merged = new Map();
  for (const item of [...(Array.isArray(left) ? left : []), ...(Array.isArray(right) ? right : [])]) {
    const key = [item?.id, item?.presetId, item?.serviceId, item?.label].map(normalizedText).join("|");
    const current = merged.get(key);
    if (!current) {
      merged.set(key, { ...item });
      continue;
    }
    current.quantity = Math.max(0, Number(current.quantity) || 0) + Math.max(0, Number(item?.quantity) || 0);
    current.durationMinutes = Math.max(0, Number(current.durationMinutes) || 0) + Math.max(0, Number(item?.durationMinutes) || 0);
  }
  return [...merged.values()];
}

function supportOrdersCanCollapse(left, right) {
  if (!isSupportOrder(left) || !isSupportOrder(right)) return false;
  if (normalizedText(left.vanId) !== normalizedText(right.vanId)) return false;
  if (normalizedText(left.appointmentId) !== normalizedText(right.appointmentId)) return false;
  if (normalizedText(left.clientId) !== normalizedText(right.clientId)) return false;
  if (normalizedText(left.propertyId) !== normalizedText(right.propertyId)) return false;
  const leftEnd = projectedOrderEndMinutes(left);
  const rightStart = timeToMinutes(right.time);
  return leftEnd !== null && rightStart !== null && leftEnd === rightStart;
}

function mergeContiguousSupportOrders(left, right) {
  const durationMinutes = orderDurationMinutes(left) + orderDurationMinutes(right);
  const slots = Math.max(1, Number(left.scheduledSlots) || 1) + Math.max(1, Number(right.scheduledSlots) || 1);
  const start = timeToMinutes(left.time);
  return {
    ...left,
    appointmentWorkItems: mergeSupportWorkItems(left.appointmentWorkItems, right.appointmentWorkItems),
    appointmentDurationMinutes: durationMinutes,
    appointmentEndTime: start === null ? normalizedText(right.appointmentEndTime) : minutesToTime(start + durationMinutes),
    appointmentCapacityEndTime: normalizedText(right.appointmentCapacityEndTime || right.appointmentEndTime),
    scheduledSlots: slots,
    airConditionerCount: supportUnitCount(left) + supportUnitCount(right),
    technicianIds: [...new Set([...(Array.isArray(left.technicianIds) ? left.technicianIds : []), ...(Array.isArray(right.technicianIds) ? right.technicianIds : [])])],
    scheduleSourceWorkOrderIds: [
      ...(Array.isArray(left.scheduleSourceWorkOrderIds) ? left.scheduleSourceWorkOrderIds : [left.id]),
      ...(Array.isArray(right.scheduleSourceWorkOrderIds) ? right.scheduleSourceWorkOrderIds : [right.id]),
    ].filter(Boolean),
  };
}

function collapseContiguousSupportOrders(orders) {
  const sorted = [...(Array.isArray(orders) ? orders : [])]
    .sort((a, b) => orderTimeKey(a).localeCompare(orderTimeKey(b)) || String(a.id || "").localeCompare(String(b.id || "")));
  const collapsed = [];
  for (const order of sorted) {
    const previous = collapsed[collapsed.length - 1];
    if (previous && supportOrdersCanCollapse(previous, order)) {
      collapsed[collapsed.length - 1] = mergeContiguousSupportOrders(previous, order);
    } else {
      collapsed.push(order);
    }
  }
  return collapsed;
}

function renderVanWorkOrderText({ van, order, client, property, appointment, staffById, halfDaySchedules = [], sequence }) {
  const start = formatClock(order.time);
  const endValue = displayedOrderEndTime(order, halfDaySchedules);
  const end = endValue ? formatClock(endValue) : "";
  const contact = arrivalContact(order, client);
  const team = staffFirstNamesForOrder(order, staffById);
  const support = isSupportOrder(order);
  const vanWork = invoiceVanWork(order, appointment);
  const description = vanWork?.summary || (support ? workSummary(order) : (customerDescription(order) || workSummary(order)));
  const instructions = technicianInstructions(appointment, order);
  const access = propertyAccessInstructions(property);
  const district = geographicDistrict(property);
  const zone = geographicZone(property);
  const bookedLocation = bookingLocationLabel(order, appointment);
  const locationName = bookedLocation ? '' : propertyLocationName(property);
  const vanLabel = normalizedText(van.name || van.id) || "Van";
  const headerLabel = team.length ? `${vanLabel} · ${team.join(" y ")}` : vanLabel;
  const header = [`*DEMAC · ${headerLabel}*`, `*Trabajo ${sequence} · ${formatScheduleDate(order.date)}*`];
  const customerBlock = [
    `*Hora:* ${start}${end ? ` – ${end}` : ""}`,
  ];
  if (support && !vanWork) {
    const primaryVan = primaryVanLabel(appointment, order.vanId);
    customerBlock.push(`*Apoyo:* ${primaryVan ? `${primaryVan} · ` : ""}${supportUnitCount(order)} spot${supportUnitCount(order) === 1 ? "" : "s"}`);
  }
  customerBlock.push(`*Cliente:* ${normalizedText(client?.name || client?.company || order.clientName) || "Cliente"}`);
  if (contact?.name) customerBlock.push(`*Contacto:* ${contact.name}`);
  const locationBlock = [];
  if (locationName) locationBlock.push(`*Location:* ${locationName}`);
  const addressLines = bookingMessageAddressLines(order, property?.address || property?.addressRaw || "Dirección pendiente", {
    appointment, languageCode: 'es',
  });
  locationBlock.push(...addressLines.map((line) => `*Dirección:* ${normalizedText(line) || "Dirección pendiente"}`));
  if (district) locationBlock.push(`*Distrito:* ${district}`);
  if (zone) locationBlock.push(`*Zona:* ${zone}`);
  if (access) locationBlock.push(`*Acceso:* ${access}`);
  const descriptionBlock = description ? [`*Descripción:* ${description}`] : [];
  const blocks = [header, customerBlock, locationBlock, descriptionBlock];
  if (vanWork?.coordination) blocks.push(['*Instrucciones técnico:* ' + vanWork.coordination]);
  if (instructions) blocks.push([(vanWork ? '*Notas de la visita:* ' : '*Instrucciones técnico:* ') + instructions]);
  if (appointment?.visitReferences?.notes) blocks.push([`*Referencias para la visita:* ${appointment.visitReferences.notes}`]);
  if (appointment?.visitReferences?.location?.url) blocks.push([`*GPS · ${appointment.visitReferences.location.label}:* ${appointment.visitReferences.location.url}`]);
  if (appointment?.visitReferences?.files?.length) blocks.push([`*Archivos de referencia:* ${appointment.visitReferences.files.length} (a continuación, en orden).`]);
  return blocks.map((block) => block.filter(Boolean).join("\n")).filter(Boolean).join("\n\n");
}

function longSingleProject(orders) {
  if (!Array.isArray(orders) || orders.length !== 1) return false;
  const [order] = orders;
  return order.fullDaySingleProperty === true
    || Number(order.scheduledSlots || 0) >= 5
    || orderDurationMinutes(order) >= 300;
}

function scheduleSpansLunch(orders) {
  if (!Array.isArray(orders) || !orders.length) return false;
  if (longSingleProject(orders)) return true;
  return orders.some((order) => {
    const start = timeToMinutes(order.time);
    const end = projectedOrderEndMinutes(order);
    return (start !== null && start >= AFTERNOON_START_MINUTES)
      || (end !== null && end > PREFERRED_LUNCH_START_MINUTES);
  });
}

function planLunchBreak(orders, afternoonOffFrom = null) {
  const sorted = [...(Array.isArray(orders) ? orders : [])]
    .sort((a, b) => orderTimeKey(a).localeCompare(orderTimeKey(b)) || String(a.id || "").localeCompare(String(b.id || "")));
  if (!sorted.length || (afternoonOffFrom === null && !scheduleSpansLunch(sorted))) return null;
  const onSite = longSingleProject(sorted);
  if (onSite) {
    return {
      startMinutes: PREFERRED_LUNCH_START_MINUTES,
      endMinutes: PREFERRED_LUNCH_START_MINUTES + LUNCH_DURATION_MINUTES,
      insertAfterCount: 1,
      onSite: true,
      reason: "single-project-all-day",
    };
  }
  let startMinutes = PREFERRED_LUNCH_START_MINUTES;
  for (const order of sorted) {
    const orderStart = timeToMinutes(order.time);
    const orderEnd = projectedOrderEndMinutes(order);
    if (orderStart === null || orderEnd === null) continue;
    if (afternoonOffFrom !== null && orderStart >= afternoonOffFrom) break;
    if (orderEnd <= startMinutes) continue;
    if (orderStart >= startMinutes + LUNCH_DURATION_MINUTES) break;
    startMinutes = Math.max(startMinutes, orderEnd);
  }
  const endMinutes = startMinutes + LUNCH_DURATION_MINUTES;
  const insertAfterCount = sorted.filter((order) => {
    const start = timeToMinutes(order.time);
    return start !== null && start < startMinutes;
  }).length;
  return {
    startMinutes,
    endMinutes,
    insertAfterCount,
    onSite: false,
    reason: startMinutes === PREFERRED_LUNCH_START_MINUTES ? "standard-lunch-window" : "lunch-shifted-after-work",
  };
}

function renderLunchBreakText() {
  return "*LUNCH BREAK*";
}

function renderPendingSlotText(slot) {
  const period = pendingPeriod(slot);
  return `*PENDIENTE*\n*Hora:* ${formatClock(period.start)} – ${formatClock(period.end)}`;
}

function groupConfigForVan(van) {
  const groupJid = normalizedText(van?.whatsappScheduleGroupJid);
  const groupName = normalizedText(van?.whatsappScheduleGroupName) || DEFAULT_VAN_GROUP_NAMES[van?.id] || van?.name || van?.id;
  return {
    enabled: van?.scheduleDeliveryEnabled !== false,
    groupJid,
    groupName,
    valid: Boolean(groupJid && groupJid.endsWith("@g.us") && validWacliRecipient(groupJid)),
  };
}

function deterministicQueueId({ dateKey, vanId, order, deliveryKey = "auto" }) {
  const time = normalizedText(order.time).replace(/\D/g, "") || "time";
  return safeDocumentId(`van-daily-work-${dateKey}-${vanId}-${time}-${order.id}-${deliveryKey}`);
}

function deterministicLunchQueueId({ dateKey, vanId, deliveryKey = "auto" }) {
  // Lunch and the half-day farewell share one position per delivery. A recovery
  // pass must never send both when the schedule has changed since the first run.
  return safeDocumentId(`van-daily-lunch-${dateKey}-${vanId}-${deliveryKey}`);
}

function deterministicPendingQueueId({ dateKey, vanId, slot, deliveryKey = "auto" }) {
  return safeDocumentId(`van-daily-pending-${dateKey}-${vanId}-${normalizedText(slot).replace(/\D/g, "")}-${deliveryKey}`);
}

function planVanDailyMessages({ van, dateKey, day }) {
  const rawOrders = day.workOrders
    .filter((order) => order.vanId === van.id)
    .sort((a, b) => orderTimeKey(a).localeCompare(orderTimeKey(b)) || String(a.id || "").localeCompare(String(b.id || "")));
  const orders = collapseContiguousSupportOrders(rawOrders);
  const pendingSlots = pendingSlotsForVan({
    van,
    dateKey,
    capacityOrders: day.capacityOrders,
    services: day.services,
    staffProfiles: day.staffProfiles,
    dailyVanAssignments: day.dailyVanAssignments,
    staffAbsences: day.staffAbsences,
    halfDaySchedules: day.halfDaySchedules,
  });
  const halfDay = halfDayRule(van.id, dateKey, day.halfDaySchedules);
  const shiftEnd = halfDay && timeToMinutes(halfDay.workdayEnd || "13:00");
  // A short shift can have extra work confined to the morning.
  const afternoonOffFrom = shiftEnd !== null && shiftEnd <= AFTERNOON_START_MINUTES
    ? Math.max(shiftEnd, PREFERRED_LUNCH_START_MINUTES) : null;
  // Only active work can interrupt weekly rest. Use the original orders so an
  // accepted extension or move is still visible after support visits collapse.
  const endOfDay = afternoonOffFrom !== null && (orders.length > 0 || pendingSlots.length > 0)
    && rawOrders.every(order => {
      const interval = workOrderCapacityInterval(order, day.services, halfDay);
      // Full-day bookings and historical slot arrays can carry a later visible end.
      const visibleEnd = timeToMinutes(displayedOrderEndTime(order, day.halfDaySchedules));
      return interval && Math.max(interval.end, interval.capacityEnd, visibleEnd ?? 0) <= afternoonOffFrom;
    });
  const lunch = endOfDay ? null : planLunchBreak(orders, afternoonOffFrom);
  const workSequence = new Map(orders.map((order, index) => [order.id, index + 1]));
  const timeline = [
    ...orders.map((order) => ({ type: "work", time: order.time, order })),
    ...pendingSlots.map((slot) => ({ type: "pending", time: slot, slot })),
    ...(lunch ? [{ type: "lunch", time: minutesToTime(lunch.startMinutes), lunch }] : []),
  ].sort((a, b) => normalizedText(a.time).localeCompare(normalizedText(b.time)) || a.type.localeCompare(b.type));

  if (endOfDay) timeline.push({ type: "end-of-day", time: minutesToTime(afternoonOffFrom) });
  return { rawOrders, orders, pendingSlots, lunch, endOfDay, workSequence, timeline };
}

function createTechnicianDailyScheduleService({ db } = {}) {
  if (!db || typeof db.collection !== "function") throw new Error("A Firestore-compatible db is required for van daily schedules.");
  const whatsapp = createWhatsAppTransactionalService({ db });

  async function loadDocuments(collectionName, ids) {
    const uniqueIds = [...new Set((ids || []).map((id) => normalizedText(id)).filter(Boolean))];
    const entries = await Promise.all(uniqueIds.map(async (id) => {
      const snapshot = await db.collection(collectionName).doc(id).get();
      return snapshot.exists ? [id, { id: snapshot.id, ...snapshot.data() }] : [id, null];
    }));
    return new Map(entries.filter(([, value]) => value));
  }

  async function loadDay(dateKey, { includeVisitDetails = true } = {}) {
    const [vanSnapshot, staffSnapshot, workOrderSnapshot, serviceSnapshot, assignmentSnapshot, absenceSnapshot, halfDaySnapshot] = await Promise.all([
      db.collection("vans").get(),
      db.collection("staffProfiles").get(),
      db.collection("workOrders").where("date", "==", dateKey).get(),
      db.collection("services").get(),
      db.collection("dailyVanAssignments").get(),
      db.collection("staffAbsences").get(),
      db.collection("vanHalfDaySchedules").get(),
    ]);
    const rawVans = vanSnapshot.docs.map((document) => ({ id: document.id, ...document.data() }));
    const catalog = canonicalizeVanCatalog(rawVans);
    const capacityOrders = workOrderSnapshot.docs
      .map((document) => ({ id: document.id, ...document.data() }))
      .map((order) => ({ ...order, vanId: resolveCanonicalVanId(order.vanId, catalog.aliases) || normalizedText(order.vanId) }));
    const workOrders = capacityOrders.filter(activeWorkOrder);
    const services = serviceSnapshot.docs.map((document) => ({ id: document.id, ...document.data() }));
    const staffProfiles = staffSnapshot.docs.map((document) => ({ id: document.id, ...document.data() }));
    const dailyVanAssignments = assignmentSnapshot.docs.map((document) => ({
      id: document.id,
      ...document.data(),
      vanId: resolveCanonicalVanId(document.data()?.vanId, catalog.aliases) || normalizedText(document.data()?.vanId),
    }));
    const staffAbsences = absenceSnapshot.docs.map((document) => ({ id: document.id, ...document.data() }));
    const halfDaySchedules = halfDaySnapshot.docs.map((document) => ({
      id: document.id,
      ...document.data(),
      vanId: resolveCanonicalVanId(document.data()?.vanId, catalog.aliases) || normalizedText(document.data()?.vanId),
    }));
    const clientsById = includeVisitDetails ? await loadDocuments("clients", workOrders.map((order) => order.clientId)) : new Map();
    const propertiesById = includeVisitDetails ? await loadDocuments("properties", workOrders.map((order) => order.propertyId)) : new Map();
    const appointmentsById = includeVisitDetails ? await loadDocuments("appointments", workOrders.map((order) => order.appointmentId)) : new Map();
    const staffById = new Map(staffProfiles.map((profile) => [profile.id, profile]));
    return {
      vans: catalog.vans,
      workOrders,
      capacityOrders,
      services,
      staffProfiles,
      dailyVanAssignments,
      staffAbsences,
      clientsById,
      propertiesById,
      appointmentsById,
      staffById,
      halfDaySchedules,
    };
  }

  async function queueWorkOrder({ dateKey, van, order, day, sequence, deliveryKey, reason, sourceOccurredAtMs = Date.now(), dependsOnQueueId = null }) {
    const config = groupConfigForVan(van);
    if (!config.enabled) return { queued: false, created: false, reason: "van-group-delivery-disabled", vanId: van.id, groupName: config.groupName, workOrderId: order.id };
    if (!config.valid) return { queued: false, created: false, reason: "van-whatsapp-group-not-configured", vanId: van.id, groupName: config.groupName, workOrderId: order.id };
    const client = day.clientsById.get(String(order.clientId || ""));
    const property = day.propertiesById.get(String(order.propertyId || ""));
    const appointment = day.appointmentsById.get(String(order.appointmentId || ""));
    const queueId = deterministicQueueId({ dateKey, vanId: van.id, order, deliveryKey });
    const detail = renderVanWorkOrderText({ van, order, client, property, appointment, staffById: day.staffById, halfDaySchedules: day.halfDaySchedules, sequence });
    const text = reason === 'visit-references-updated' ? `*REFERENCIAS ACTUALIZADAS*\n${detail}` : detail;
    const result = await whatsapp.queueTransactionalMessage({
      queueId,
      to: config.groupJid,
      text,
      messages: referenceMessageParts({ text, appointment, order, client, sequence }),
      languageCode: VAN_DAILY_LANGUAGE,
      metadata: {
        notificationType: "van-daily-work-order",
        sourceOccurredAtMs,
        dependsOnQueueId,
        referencesVersion: appointment?.visitReferences?.version || 0,
        recipientType: "whatsapp-group",
        vanId: van.id,
        vanName: van.name || van.id,
        groupName: config.groupName,
        groupJid: config.groupJid,
        workOrderId: order.id,
        sourceWorkOrderIds: order.scheduleSourceWorkOrderIds || [order.id],
        appointmentId: order.appointmentId || null,
        scheduleDate: dateKey,
        sequence,
        reason,
      },
    });
    return { ...result, vanId: van.id, groupName: config.groupName, groupJid: config.groupJid, workOrderId: order.id, appointmentId: order.appointmentId || null, sequence };
  }

  async function queueMiddayMessage({ dateKey, van, lunch, endOfDay = false, deliveryKey, reason, sourceOccurredAtMs = Date.now(), dependsOnQueueId = null }) {
    const config = groupConfigForVan(van);
    const context = { vanId: van.id, groupName: config.groupName, ...(endOfDay ? { endOfDay: true } : { lunchBreak: true, lunch }) };
    if (!config.enabled) return { ...context, queued: false, created: false, reason: "van-group-delivery-disabled" };
    if (!config.valid) return { ...context, queued: false, created: false, reason: "van-whatsapp-group-not-configured" };
    const queueId = deterministicLunchQueueId({ dateKey, vanId: van.id, deliveryKey });
    const result = await whatsapp.queueTransactionalMessage({
      queueId,
      to: config.groupJid,
      text: endOfDay ? "🏁 *FIN DE LA JORNADA*" : renderLunchBreakText(),
      languageCode: VAN_DAILY_LANGUAGE,
      metadata: {
        notificationType: endOfDay ? "van-daily-end-of-day" : "van-daily-lunch-break",
        sourceOccurredAtMs,
        dependsOnQueueId,
        recipientType: "whatsapp-group",
        vanId: van.id,
        vanName: van.name || van.id,
        groupName: config.groupName,
        groupJid: config.groupJid,
        scheduleDate: dateKey,
        ...(!endOfDay && {
          lunchStart: minutesToTime(lunch.startMinutes),
          lunchEnd: minutesToTime(lunch.endMinutes),
          afterWorkOrderCount: lunch.insertAfterCount,
          onSite: lunch.onSite === true,
          lunchReason: lunch.reason,
        }),
        reason,
      },
    });
    return { ...result, ...context, groupJid: config.groupJid };
  }

  async function queuePendingSlot({ dateKey, van, slot, deliveryKey, reason, sourceOccurredAtMs = Date.now(), dependsOnQueueId = null }) {
    const config = groupConfigForVan(van);
    if (!config.enabled) return { queued: false, created: false, reason: "van-group-delivery-disabled", vanId: van.id, groupName: config.groupName, pendingSlot: slot };
    if (!config.valid) return { queued: false, created: false, reason: "van-whatsapp-group-not-configured", vanId: van.id, groupName: config.groupName, pendingSlot: slot };
    const period = pendingPeriod(slot);
    const queueId = deterministicPendingQueueId({ dateKey, vanId: van.id, slot, deliveryKey });
    const result = await whatsapp.queueTransactionalMessage({
      queueId,
      to: config.groupJid,
      text: renderPendingSlotText(slot),
      languageCode: VAN_DAILY_LANGUAGE,
      metadata: {
        notificationType: "van-daily-pending-period",
        sourceOccurredAtMs,
        dependsOnQueueId,
        recipientType: "whatsapp-group",
        vanId: van.id,
        vanName: van.name || van.id,
        groupName: config.groupName,
        groupJid: config.groupJid,
        scheduleDate: dateKey,
        pendingStart: period.start,
        pendingEnd: period.end,
        reason,
      },
    });
    return { ...result, vanId: van.id, groupName: config.groupName, groupJid: config.groupJid, pendingSlot: slot, pendingPeriod: period };
  }

  async function queueDay(dateKey, {
    targetVanId = "",
    deliveryKey = "auto",
    reason = "daily-van-schedule",
    // The 08:05 and 08:10 recovery runs belong to the original 08:00 Aruba batch.
    sourceOccurredAtMs = deliveryKey === "auto" ? Date.parse(`${dateKey}T08:00:00-04:00`) : Date.now(),
  } = {}) {
    const day = await loadDay(dateKey);
    const canonicalTarget = targetVanId ? resolveCanonicalVanId(targetVanId) : "";
    const vans = day.vans.filter((van) => !canonicalTarget || van.id === canonicalTarget);
    const results = [];
    let workOrderCount = 0;
    let scheduleVisitCount = 0;
    let lunchBreakCount = 0;
    let endOfDayCount = 0;
    let pendingPeriodCount = 0;
    for (const van of vans) {
      const { rawOrders, orders, pendingSlots, lunch, endOfDay, workSequence, timeline } = planVanDailyMessages({ van, dateKey, day });
      workOrderCount += rawOrders.length;
      scheduleVisitCount += orders.length;
      pendingPeriodCount += pendingSlots.length;
      if (lunch) lunchBreakCount += 1;
      if (endOfDay) endOfDayCount += 1;

      let previousQueueId = null;
      for (const item of timeline) {
        if (item.type === "work") {
          results.push(await queueWorkOrder({
            dateKey,
            van,
            order: item.order,
            day,
            sequence: workSequence.get(item.order.id) || 1,
            dependsOnQueueId: previousQueueId,
            sourceOccurredAtMs,
            deliveryKey,
            reason,
          }));
        } else if (item.type === "pending") {
          results.push(await queuePendingSlot({ dateKey, van, slot: item.slot, deliveryKey, reason, sourceOccurredAtMs, dependsOnQueueId: previousQueueId }));
        } else if (item.type === "lunch" || item.type === "end-of-day") {
          results.push(await queueMiddayMessage({ dateKey, van, lunch: item.lunch, endOfDay, deliveryKey, reason, sourceOccurredAtMs, dependsOnQueueId: previousQueueId }));
        }
        const latest = results[results.length - 1];
        if (latest?.queued && latest.queueId) previousQueueId = latest.queueId;
      }
    }
    return {
      dateKey,
      vanCount: vans.length,
      workOrderCount,
      scheduleVisitCount,
      pendingPeriodCount,
      lunchBreakCount,
      endOfDayCount,
      messageCount: results.length,
      results,
    };
  }

  return { loadDay, queueDay, queueLunchBreak: queueMiddayMessage, queuePendingSlot, queueWorkOrder };
}

module.exports.DEFAULT_VAN_GROUP_NAMES = DEFAULT_VAN_GROUP_NAMES;
module.exports.INACTIVE_WORK_ORDER_STATUSES = INACTIVE_WORK_ORDER_STATUSES;
module.exports.LUNCH_DURATION_MINUTES = LUNCH_DURATION_MINUTES;
module.exports.PREFERRED_LUNCH_START_MINUTES = PREFERRED_LUNCH_START_MINUTES;
module.exports.VAN_DAILY_LANGUAGE = VAN_DAILY_LANGUAGE;
module.exports.activeWorkOrder = activeWorkOrder;
module.exports.arrivalContact = arrivalContact;
module.exports.canonicalReservedEndTime = canonicalReservedEndTime;
module.exports.collapseContiguousSupportOrders = collapseContiguousSupportOrders;
module.exports.createTechnicianDailyScheduleService = createTechnicianDailyScheduleService;
module.exports.customerDescription = customerDescription;
module.exports.deterministicLunchQueueId = deterministicLunchQueueId;
module.exports.deterministicPendingQueueId = deterministicPendingQueueId;
module.exports.deterministicQueueId = deterministicQueueId;
module.exports.displayedOrderEndTime = displayedOrderEndTime;
module.exports.explicitOrderDurationMinutes = explicitOrderDurationMinutes;
module.exports.firstName = firstName;
module.exports.formatScheduleDate = formatScheduleDate;
module.exports.geographicDistrict = geographicDistrict;
module.exports.geographicZone = geographicZone;
module.exports.groupConfigForVan = groupConfigForVan;
module.exports.hasCanonicalReservedCapacity = hasCanonicalReservedCapacity;
module.exports.isSupportOrder = isSupportOrder;
module.exports.mergeContiguousSupportOrders = mergeContiguousSupportOrders;
module.exports.minutesToTime = minutesToTime;
module.exports.orderDurationMinutes = orderDurationMinutes;
module.exports.planLunchBreak = planLunchBreak;
module.exports.primaryVanLabel = primaryVanLabel;
module.exports.projectedOrderEndMinutes = projectedOrderEndMinutes;
module.exports.propertyAccessInstructions = propertyAccessInstructions;
module.exports.propertyLocationName = propertyLocationName;
module.exports.renderLunchBreakText = renderLunchBreakText;
module.exports.renderPendingSlotText = renderPendingSlotText;
module.exports.renderVanWorkOrderText = renderVanWorkOrderText;
module.exports.samePersonAsCustomer = samePersonAsCustomer;
module.exports.scheduleSpansLunch = scheduleSpansLunch;
module.exports.staffFirstNamesForOrder = staffFirstNamesForOrder;
module.exports.staffNamesForOrder = staffNamesForOrder;
module.exports.supportOrdersCanCollapse = supportOrdersCanCollapse;
module.exports.supportUnitCount = supportUnitCount;
module.exports.technicianInstructions = technicianInstructions;
module.exports.timeToMinutes = timeToMinutes;
module.exports.workSummary = workSummary;

module.exports.planVanDailyMessages = planVanDailyMessages;
