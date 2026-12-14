const crypto = require("node:crypto");
const { scheduleForDate, scheduleLane } = require("./vanRosterHistory");

const ARUBA_TIME_ZONE = "America/Aruba";
const MORNING_SLOTS = ["08:30", "09:30", "10:30"];
const EXTRA_MORNING_SLOT = "11:30";
const AFTERNOON_SLOTS = ["13:30", "14:30", "15:30"];
const REGULAR_SLOTS = [...MORNING_SLOTS, ...AFTERNOON_SLOTS];
const HALF_DAY_SLOTS = [...MORNING_SLOTS, EXTRA_MORNING_SLOT];
const HALF_DAY_EFFECTIVE_FROM = "2026-08-01";
const MAX_SEARCH_DAYS = 21;
const MAX_VANS = 4;

const ACTIVE_BLOCKING_STATUSES = new Set([
  "Solicitud recibida",
  "Reserva temporal",
  "Confirmada",
  "Asignada",
  "En camino",
  "En el sitio",
  "En proceso",
  "Pendiente",
  "Completada",
  "Facturada",
  "Pagada",
]);

const DEFAULT_ROUTE_CONFIG = {
  officeZoneId: "santa-cruz",
  maximumAnchorDistance: 40,
  zones: [
    { id: "north-far", label: "Malmok / Arashi", position: 100, aliases: ["malmok", "arashi", "westpunt", "tierra del sol", "boca catalina"] },
    { id: "noord", label: "Noord / Palm Beach", position: 90, aliases: ["noord", "north", "palm beach", "bakval", "turibana", "kamay", "salina cerca", "rooi santo"] },
    { id: "north-central", label: "Bubali / Eagle", position: 78, aliases: ["bubali", "eagle beach", "tanki leendert", "boegoeroei", "kudawecha", "cunucu abao"] },
    { id: "oranjestad", label: "Oranjestad / Airport", position: 68, aliases: ["oranjestad", "ponton", "madiki", "dakota", "wayaca", "guayaca", "sabana blanco", "seroe blanco", "morgenster", "companshi", "mon plaisir"] },
    { id: "paradera", label: "Paradera / Hooiberg", position: 58, aliases: ["paradera", "piedra plat", "hooiberg", "papilon", "shaba", "tanki flip"] },
    { id: "santa-cruz", label: "Santa Cruz", position: 50, aliases: ["santa cruz", "macuarima", "urataka", "cashero", "jabruribari", "jan flemming", "bringamosa"] },
    { id: "bosch-chiquito", label: "Bosch Chiquito / Balashi", position: 42, aliases: ["bosch chiquito", "bos chiquito", "pos chiquito", "balashi", "sabana basora", "pavia"] },
    { id: "savaneta", label: "Savaneta", position: 28, aliases: ["savaneta", "sabaneta", "mangel halto", "de cuba", "cura cabai", "commanders bay"] },
    { id: "san-nicolas", label: "San Nicolas", position: 10, aliases: ["san nicolas", "sint nicolaas", "brazil", "zeewijk", "lago heights", "rooi kochi", "rooi kooki", "essoville"] },
    { id: "seroe-colorado", label: "Seroe Colorado", position: 0, aliases: ["seroe colorado", "baby beach", "rodgers beach", "ceru colorado"] },
  ],
};

function cleanText(value, maxLength = 500) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function normalizeText(value) {
  return cleanText(value, 2_000)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function normalizePhone(value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.length === 7) return `297${digits}`;
  return digits;
}

function hashId(value, length = 32) {
  return crypto.createHash("sha256").update(String(value ?? "")).digest("hex").slice(0, length);
}

function snapshotItems(snapshot) {
  return snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
}

function arubaDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: ARUBA_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return {
    date: `${values.year}-${values.month}-${values.day}`,
    time: `${values.hour}:${values.minute}`,
  };
}

function addDays(dateKey, amount) {
  const date = new Date(`${dateKey}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

function weekday(dateKey) {
  return new Date(`${dateKey}T12:00:00Z`).getUTCDay();
}

function dateDistanceInDays(left, right) {
  const leftDate = new Date(`${left}T12:00:00Z`).getTime();
  const rightDate = new Date(`${right}T12:00:00Z`).getTime();
  return Math.round((leftDate - rightDate) / 86_400_000);
}

function normalizeTime(value) {
  const text = normalizeText(value);
  if (!text) return "";
  const match = String(value).match(/\b(\d{1,2})(?::(\d{2}))?\s*(a\.?\s*m\.?|p\.?\s*m\.?)?\b/i);
  if (!match) return "";
  let hour = Number(match[1]);
  const minute = Number(match[2] ?? 0);
  const suffix = String(match[3] ?? "").toLowerCase();
  if (suffix.includes("p") && hour < 12) hour += 12;
  if (suffix.includes("a") && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return "";
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function timeMinutes(value) {
  const match = String(value || "").match(/^(\d{2}):(\d{2})$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

function minutesTime(value) {
  const total = Math.max(0, Math.round(Number(value) || 0));
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function endTime(start, slots) {
  const schedule = start === EXTRA_MORNING_SLOT
    ? HALF_DAY_SLOTS
    : AFTERNOON_SLOTS.includes(start)
      ? AFTERNOON_SLOTS
      : REGULAR_SLOTS;
  const index = schedule.indexOf(start);
  if (index < 0) return start;
  const last = schedule[Math.min(schedule.length - 1, index + Math.max(1, slots) - 1)] ?? start;
  const [hour, minute] = last.split(":").map(Number);
  return `${String(hour + 1).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function orderBlocksCapacity(order) {
  if (ACTIVE_BLOCKING_STATUSES.has(order.status)) return true;
  return !["Cancelada", "Reprogramada"].includes(order.status);
}

function orderSlotCount(order, services) {
  const storedSlots = Number(order.scheduledSlots ?? 0);
  if (storedSlots > 0) return Math.max(1, Math.min(6, Math.ceil(storedSlots)));
  const exactMinutes = Number(order.appointmentDurationMinutes ?? 0);
  if (exactMinutes > 0) return Math.max(1, Math.min(6, Math.ceil(exactMinutes / 60)));
  const service = services.find((item) => item.id === order.serviceId);
  return Math.max(1, Math.min(6, Math.ceil(Number(service?.durationMinutes ?? 60) / 60)));
}

function halfDayRule(vanId, date, schedules = [], { physicalIds = false } = {}) {
  if (!vanId || date < HALF_DAY_EFFECTIVE_FROM) return null;
  const day = weekday(date);
  for (const rule of schedules) {
    if (rule.vanId !== vanId && rule.scheduleVanId !== vanId) continue;
    const schedule = scheduleForDate(rule, date);
    // Historical corrections also accept the original Work Order's physical
    // ID. Never apply both lanes when a catalog normalized the reference.
    if (scheduleLane(schedule) !== vanId && !(physicalIds && rule.vanId === vanId)) continue;
    if (schedule.active !== false && Number(schedule.weekday) === day) return schedule;
  }
  return null;
}

function isHalfDay(vanId, date, schedules) {
  return Boolean(halfDayRule(vanId, date, schedules));
}

function bookingSlots(halfDay) {
  if (!halfDay) return REGULAR_SLOTS;
  // Preserve original capacity calculations (including boolean-only readers
  // of existing reservations). New windows must own each entire hourly spot.
  if (!halfDay.scheduleEffectiveFrom) return HALF_DAY_SLOTS;
  const start = timeMinutes(halfDay.workdayStart);
  const end = timeMinutes(halfDay.workdayEnd);
  if (start === null || end === null) return [];
  return HALF_DAY_SLOTS.filter(slot => {
    const minutes = timeMinutes(slot);
    return minutes >= start && minutes + 60 <= end;
  });
}

/**
 * Capacity locks are anchored only to appointment start times the office can actually sell.
 * Lunch is intentionally absent from REGULAR_SLOTS, but elapsed work time remains continuous.
 * A 10:30–13:30 job therefore owns the 10:30 anchor and releases 13:30 exactly; it does not
 * fabricate 13:30/14:30 occupancy merely because noon is not a sellable appointment start.
 */
function capacitySlotsForInterval(startTime, durationMinutes, halfDay) {
  const schedule = bookingSlots(halfDay);
  if (!schedule.includes(startTime)) return [];
  const start = timeMinutes(startTime);
  const lastStart = timeMinutes(schedule[schedule.length - 1]);
  const duration = Math.max(1, Math.round(Number(durationMinutes) || 0));
  if (start === null || lastStart === null || !duration) return [];
  const end = start + duration;
  const operationalEnd = lastStart + 60;
  if (end > operationalEnd) return [];
  return schedule.filter((slot) => {
    const anchor = timeMinutes(slot);
    return anchor !== null && anchor >= start && anchor < end;
  });
}

/**
 * Capacity ownership is distinct from elapsed appointment time. `slotCount` is the
 * number of canonical service-capacity units assigned to the work, so a missing
 * sellable lunch anchor must not silently reduce that ownership.
 */
function capacitySlotsForOwnership(startTime, slotCount, halfDay) {
  const schedule = bookingSlots(halfDay);
  const index = schedule.indexOf(startTime);
  const count = Math.max(1, Math.ceil(Number(slotCount) || 0));
  if (index < 0 || index + count > schedule.length) return [];
  return schedule.slice(index, index + count);
}

function occupiedSlots(startTime, slotCount, halfDay) {
  return capacitySlotsForOwnership(startTime, slotCount, halfDay);
}

function staffUnavailable(profile, date, absences) {
  if (!profile || profile.active === false || profile.availability === "Inactivo") return true;
  const generallyUnavailable = profile.availability && profile.availability !== "Disponible"
    && (!profile.unavailableFrom || date >= profile.unavailableFrom)
    && (!profile.unavailableUntil || date <= profile.unavailableUntil);
  return Boolean(generallyUnavailable) || absences.some((absence) =>
    absence.active !== false
    && absence.staffId === profile.id
    && date >= absence.fromDate
    && date <= absence.toDate,
  );
}

/**
 * Resolve dated crew membership only. This deliberately does not apply staff absence,
 * driver eligibility, Van maintenance or other Scheduling readiness rules. Field uses
 * membership for authorization while Scheduling layers readiness on top in resolveAssignment().
 */
function resolveCrewMembership(van, date, assignments) {
  van = require('./vanRosterHistory').crewForDate(van, date);
  const saved = assignments.find((item) => item.status !== 'Cancelled' && item.vanId === van.id && item.date === date);
  const driverStaffId = saved?.driverStaffId ?? van.responsibleStaffId;
  const helperStaffId = saved?.helperStaffId ?? van.regularHelperId;
  const additionalHelperStaffId = saved?.additionalHelperStaffId ?? van.additionalHelperId;
  return {
    vanId: van.id,
    driverStaffId,
    helperStaffId,
    additionalHelperStaffId,
    technicianIds: [driverStaffId, helperStaffId, additionalHelperStaffId].filter(Boolean),
    source: saved ? "daily_assignment" : "regular_crew",
    assignmentStatus: saved?.status,
  };
}

function resolveAssignment(van, date, profiles, assignments, absences) {
  van = require('./vanRosterHistory').crewForDate(van, date);
  const membership = resolveCrewMembership(van, date, assignments);
  // Field membership intentionally treats an explicit blank daily slot as removed.
  // Scheduling keeps the established regular-crew fallback for readiness/capacity.
  const driver = profiles.find((item) => item.id === (membership.driverStaffId || van.responsibleStaffId));
  const helper = profiles.find((item) => item.id === (membership.helperStaffId || van.regularHelperId));
  const additionalHelper = profiles.find((item) => item.id === (membership.additionalHelperStaffId || van.additionalHelperId));
  const driverStaffId = driver?.canDriveVan && !staffUnavailable(driver, date, absences) ? driver.id : undefined;
  const helperStaffId = helper && !staffUnavailable(helper, date, absences) ? helper.id : undefined;
  const additionalHelperStaffId = additionalHelper && !staffUnavailable(additionalHelper, date, absences) ? additionalHelper.id : undefined;
  let status;
  if (van.active === false || van.status === "Fuera de servicio" || membership.assignmentStatus === "Fuera de servicio") status = "Fuera de servicio";
  else if (van.status === "Mantenimiento" || membership.assignmentStatus === "Mantenimiento") status = "Mantenimiento";
  else if (!driverStaffId || van.status === "Sin personal" || membership.assignmentStatus === "Sin personal") status = "Sin personal";
  else if (!helperStaffId || membership.assignmentStatus === "Trabajo liviano") status = "Trabajo liviano";
  else status = "Disponible";
  return {
    vanId: van.id,
    driverStaffId,
    helperStaffId,
    additionalHelperStaffId,
    // The optional third helper is crew identity only. It does not alter the protected
    // Booking Authority slot/unit capacity model unless a separately approved rule changes it.
    technicianIds: [driverStaffId, helperStaffId, additionalHelperStaffId].filter(Boolean),
    status,
  };
}

function vanCanReceiveAppointments(van, assignment) {
  return van.active !== false
    && Boolean(assignment.driverStaffId)
    && !["Mantenimiento", "Fuera de servicio", "Sin personal"].includes(assignment.status);
}

function normalizeRouteConfig(raw) {
  const zones = Array.isArray(raw?.zones) && raw.zones.length
    ? raw.zones.map((zone) => ({
      id: cleanText(zone.id, 80),
      label: cleanText(zone.label || zone.id, 120),
      position: Number(zone.position),
      aliases: Array.isArray(zone.aliases) ? zone.aliases.map((alias) => normalizeText(alias)).filter(Boolean) : [],
    })).filter((zone) => zone.id && Number.isFinite(zone.position) && zone.aliases.length)
    : DEFAULT_ROUTE_CONFIG.zones;
  return {
    officeZoneId: cleanText(raw?.officeZoneId, 80) || DEFAULT_ROUTE_CONFIG.officeZoneId,
    maximumAnchorDistance: Number.isFinite(Number(raw?.maximumAnchorDistance))
      ? Math.max(10, Math.min(100, Number(raw.maximumAnchorDistance)))
      : DEFAULT_ROUTE_CONFIG.maximumAnchorDistance,
    zones,
  };
}

function identifyZone(value, routeConfig) {
  const normalized = normalizeText(value);
  if (!normalized) return null;
  let best = null;
  for (const zone of routeConfig.zones) {
    for (const alias of zone.aliases) {
      if (!alias || !normalized.includes(alias)) continue;
      if (!best || alias.length > best.aliasLength) best = { ...zone, aliasLength: alias.length };
    }
  }
  return best ? { id: best.id, label: best.label, position: best.position } : null;
}

function propertyZone(property, fallbackAddress, routeConfig) {
  return identifyZone([
    property?.operationalZone,
    property?.zone,
    property?.neighborhood,
    property?.addressNormalized,
    property?.address,
    fallbackAddress,
  ].filter(Boolean).join(" "), routeConfig);
}

function rescheduleRouteWarning(candidateZone, existingOrders, candidateTime, maximumAnchorDistance) {
  if (!candidateZone) return null;
  const visits = existingOrders.filter(order => order.zoneInfo)
    .sort((a, b) => a.time.localeCompare(b.time) || String(a.id).localeCompare(String(b.id)));
  const previous = visits.filter(order => order.time < candidateTime).pop();
  const next = visits.find(order => order.time > candidateTime);
  const isAfternoon = AFTERNOON_SLOTS.includes(candidateTime);
  const firstInBlock = visits.find(order => AFTERNOON_SLOTS.includes(order.time) === isAfternoon);
  const distant = [previous, next, firstInBlock].find(order =>
    order && Math.abs(candidateZone.position - order.zoneInfo.position) > maximumAnchorDistance);
  return distant ? { fromZone: distant.zoneInfo.label, fromTime: distant.time, toZone: candidateZone.label } : null;
}

function routeCompatibility({ candidateZone, existingOrders, candidateTime, officePosition, maximumAnchorDistance }) {
  if (!candidateZone) return { allowed: true, score: 0, reason: "unknown-zone" };
  const blockSlots = AFTERNOON_SLOTS.includes(candidateTime) ? AFTERNOON_SLOTS : [...MORNING_SLOTS, EXTRA_MORNING_SLOT];
  const blockOrders = existingOrders
    .filter((item) => blockSlots.includes(item.time) && item.zoneInfo)
    .sort((a, b) => a.time.localeCompare(b.time));
  if (!blockOrders.length) return { allowed: true, score: 22, reason: "new-anchor" };

  const anchor = blockOrders[0];
  const anchorDistance = Math.abs(candidateZone.position - anchor.zoneInfo.position);
  const candidateIndex = blockSlots.indexOf(candidateTime);
  const anchorIndex = blockSlots.indexOf(anchor.time);
  const previous = [...blockOrders].reverse().find((item) => blockSlots.indexOf(item.time) < candidateIndex);
  const next = blockOrders.find((item) => blockSlots.indexOf(item.time) > candidateIndex);

  let allowed = anchorDistance <= maximumAnchorDistance;
  let score = Math.max(-25, 26 - anchorDistance);
  let reason = "anchor-compatible";

  if (candidateIndex > anchorIndex) {
    const reference = previous?.zoneInfo ?? anchor.zoneInfo;
    const referenceOfficeDistance = Math.abs(reference.position - officePosition);
    const candidateOfficeDistance = Math.abs(candidateZone.position - officePosition);
    if (candidateOfficeDistance <= referenceOfficeDistance + 4) {
      score += 24;
      reason = "toward-office";
    } else {
      score -= 38;
      reason = "away-from-office";
      if (candidateOfficeDistance - referenceOfficeDistance > 20) allowed = false;
    }
  }

  if (previous?.zoneInfo) score += Math.max(-18, 18 - Math.abs(candidateZone.position - previous.zoneInfo.position));
  if (next?.zoneInfo) score += Math.max(-18, 18 - Math.abs(candidateZone.position - next.zoneInfo.position));
  if (previous?.zoneInfo && next?.zoneInfo) {
    const minimum = Math.min(previous.zoneInfo.position, next.zoneInfo.position) - 8;
    const maximum = Math.max(previous.zoneInfo.position, next.zoneInfo.position) + 8;
    if (candidateZone.position >= minimum && candidateZone.position <= maximum) score += 16;
    else score -= 22;
  }

  return { allowed, score, reason };
}

function tokenSet(value) {
  return new Set(normalizeText(value).split(" ").filter((token) => token.length > 1));
}

function addressSimilarity(left, right) {
  const a = tokenSet(left);
  const b = tokenSet(right);
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  const union = new Set([...a, ...b]).size;
  const jaccard = intersection / union;
  const normalizedLeft = normalizeText(left);
  const normalizedRight = normalizeText(right);
  const inclusion = normalizedLeft.includes(normalizedRight) || normalizedRight.includes(normalizedLeft) ? 0.35 : 0;
  return Math.min(1, jaccard + inclusion);
}

module.exports = {
  bookingSlots,
  AFTERNOON_SLOTS,
  EXTRA_MORNING_SLOT,
  MAX_SEARCH_DAYS,
  MAX_VANS,
  MORNING_SLOTS,
  REGULAR_SLOTS,
  addDays,
  addressSimilarity,
  arubaDateParts,
  capacitySlotsForInterval,
  capacitySlotsForOwnership,
  cleanText,
  dateDistanceInDays,
  endTime,
  hashId,
  halfDayRule,
  isHalfDay,
  minutesTime,
  timeMinutes,
  normalizePhone,
  normalizeRouteConfig,
  normalizeText,
  normalizeTime,
  occupiedSlots,
  orderBlocksCapacity,
  orderSlotCount,
  propertyZone,
  resolveAssignment,
  resolveCrewMembership,
  routeCompatibility,
  rescheduleRouteWarning,
  snapshotItems,
  staffUnavailable,
  vanCanReceiveAppointments,
  weekday,
};
