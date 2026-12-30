import { datedPartialDayStarts } from './van-schedule-history';
import type { BrowserAppointmentRecord } from './browser-operational';
import type { CalendarDispatchJob } from './scheduling-capacity';
import { getRuntimeSchedulingSettings } from './scheduling';
import type { DaySegment, WorkPresetId } from './scheduling';
import { listFirestoreCollection } from './firebase/firestore-rest';
import { listOfficeAppointmentAttribution, type OfficeAppointmentAttribution } from './office-booking-authority';
import {
  liveVanHalfDaySchedule,
  loadLiveOperationalCapacityState,
  type LiveOperationalCapacityState,
} from './live-operational-capacity';

// BrowserAppointmentRecord still carries the old WorkPresetId for compatibility
// with browser-only lifecycle helpers. The live work identity is preserved
// separately as workTypeId/workLabel and is never derived from this list.
const LEGACY_BROWSER_PRESETS = new Set<WorkPresetId>([
  'standard_service',
  'deep_cleaning',
  'diagnostic',
  'repair',
  'installation_standard',
  'installation_extended',
  'installation_rooftop',
  'installation_second_floor',
  'installation_third_floor',
  'anti_corrosive',
  'other',
]);

const ADHOC_SUPPORT_KIND = 'adhoc_rescue';

type LiveWorkItem = {
  id?: string;
  presetId?: string;
  serviceId?: string;
  label?: string;
  quantity?: number;
  durationMinutes?: number;
  durationMinutesPerUnit?: number;
  durationMode?: string;
};

type LiveWorkOrder = {
  dwellingId?: string;
  locationSnapshot?: { locationLabel?: string; accessInstructions?: string };
  scheduledOvertime?: { kind?: string; accepted?: boolean; capacityEnd?: string; slotStarts?: string[] } | null;
  operationalMoveOvertime?: { accepted?: boolean; capacityEnd?: string; kind?: string } | null;
  id: string;
  appointmentId?: string;
  appointmentType?: string;
  appointmentWorkType?: string;
  appointmentPresetId?: string;
  appointmentWorkLabel?: string;
  appointmentWorkItems?: LiveWorkItem[];
  bookingOfferId?: string;
  invoiceAssignment?: Array<LiveWorkItem & { equipmentSource?: 'demac' | 'customer' }>;
  appointmentAssignmentRole?: string;
  appointmentEndTime?: string;
  appointmentCapacityEndTime?: string;
  parentWorkOrderId?: string;
  supportAssignmentKind?: string;
  airConditionerCount?: number;
  assignmentRole?: string;
  supportForWorkOrderId?: string;
  clientId?: string;
  propertyId?: string;
  serviceId?: string;
  presetId?: string;
  quantity?: number;
  date?: string;
  time?: string;
  duration?: number;
  appointmentDurationMinutes?: number;
  appointmentDurationMode?: string;
  address?: string;
  zone?: string;
  operationalZone?: string;
  vanId?: string;
  van?: string;
  scheduledSlots?: number | string[];
  problem?: string;
  customerFacingDescription?: string;
  customerFacingDescriptionIsDefault?: boolean;
  technicianInstructions?: string;
  status?: string;
  source?: string;
  confirmedAt?: string;
  createdAt?: string;
  updatedAt?: string;
  fullDaySingleProperty?: boolean;
  projectId?: string;
  projectPhaseId?: string;
  projectName?: string;
  project?: unknown;
  afterHoursOpenEnded?: boolean;
  actualStartedAt?: unknown;
  actualCompletedAt?: unknown;
  operationalOutcomeStatus?: string;
  partialCompletion?: unknown;
  backdated?: boolean;
  workloadSupport?: boolean;
};

export function liveJobCapacityEnd(job: Pick<CalendarDispatchJob, 'capacityEnd' | 'end'>) {
  return job.capacityEnd || job.end;
}

type LiveClient = {
  id: string;
  name?: string;
  company?: string;
  phone?: string;
  whatsapp?: string;
  email?: string;
  preferredLanguage?: string;
};

type LiveProperty = {
  id: string;
  name?: string;
  address?: string;
  zone?: string;
  operationalZone?: string;
  accessInstructions?: string;
};

export type LiveVan = {
  id: string;
  name?: string;
  label?: string;
  code?: string;
  number?: number | string;
  vanNumber?: number | string;
  unitNumber?: number | string;
  active?: boolean;
};

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function positiveInteger(value: unknown, fallback = 1) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.max(1, Math.round(number)) : fallback;
}

function legacyBrowserPresetId(value: unknown): WorkPresetId {
  const candidate = text(value) as WorkPresetId;
  return LEGACY_BROWSER_PRESETS.has(candidate) ? candidate : 'other';
}

function workOrderWorkTypeId(order: LiveWorkOrder) {
  return text(order.appointmentPresetId || order.appointmentWorkType || order.presetId) || 'other';
}

function humanizeWorkType(value: string) {
  return value.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function workOrderWorkLabel(order: LiveWorkOrder) {
  const item = Array.isArray(order.appointmentWorkItems) ? order.appointmentWorkItems[0] : undefined;
  return text(order.appointmentWorkLabel) || text(item?.label) || humanizeWorkType(workOrderWorkTypeId(order));
}

function workOrderSummaryLines(order: LiveWorkOrder): NonNullable<BrowserAppointmentRecord['workSummaryLines']> {
  const items = Array.isArray(order.appointmentWorkItems) ? order.appointmentWorkItems : [];
  if (items.length) return items.map((item) => {
    const workType = text(item.presetId);
    const label = text(item.label) || (workType && workType !== 'other' ? humanizeWorkType(workType) : 'Work details pending verification');
    const mode = text(item.durationMode) || text(order.appointmentDurationMode);
    const quantity = Number(item.quantity);
    const quantified = mode !== 'manual' && workType !== 'other' && Number.isInteger(quantity) && quantity > 0;
    return { label, durationMode: mode,
      ...(quantified ? { quantity, quantityUnit: mode === 'per_unit' ? 'unit' as const : 'service' as const } : {}),
    };
  });
  const type = workOrderWorkTypeId(order);
  const hasIdentity = Boolean(text(order.appointmentWorkLabel) || text(order.appointmentPresetId) || text(order.appointmentWorkType) || text(order.presetId));
  const quantity = Number(order.airConditionerCount ?? order.quantity);
  const quantified = hasIdentity && type !== 'other' && text(order.appointmentDurationMode) !== 'manual'
    && Number.isInteger(quantity) && quantity > 0;
  return [{ label: hasIdentity ? workOrderWorkLabel(order) : 'Work details pending verification',
    durationMode: text(order.appointmentDurationMode),
    ...(quantified ? { quantity, quantityUnit: 'unit' as const } : {}),
  }];
}

function canonicalVanIdFromValue(value: unknown) {
  const raw = text(value);
  if (!raw) return '';
  const upper = raw.toUpperCase().replaceAll('_', '-').replace(/\s+/g, '-');
  if (/^VAN-\d+$/.test(upper)) return upper;
  const compact = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
  const match = compact.match(/^(?:van|v)(\d+)$/);
  return match ? `VAN-${Number(match[1])}` : '';
}

function canonicalVanIdFromRecord(van: LiveVan | undefined) {
  if (!van) return '';
  const numericCandidates = [van.number, van.vanNumber, van.unitNumber]
    .map((value) => Number(value))
    .filter((value) => Number.isInteger(value) && value >= 1);
  if (numericCandidates.length) return `VAN-${numericCandidates[0]}`;

  // Human/canonical metadata owns lane identity for an existing document. A Firestore
  // legacy id such as `van-1783800405341` must not be parsed as a future Van number.
  for (const candidate of [van.name, van.label, van.code]) {
    const canonical = canonicalVanIdFromValue(candidate);
    if (canonical) return canonical;
  }
  return canonicalVanIdFromValue(van.id);
}

export function resolveCanonicalVanId(value: unknown, vans: LiveVan[] = []) {
  const raw = text(value);
  if (!raw) return '';

  // Resolve an exact stored record first, matching the canonical operations authority.
  // Direct future lanes such as VAN-5 still work when no legacy record shadows the id.
  const matchingRecord = vans.find((van) => van.id === raw);
  const fromRecord = canonicalVanIdFromRecord(matchingRecord);
  if (fromRecord) return fromRecord;
  return canonicalVanIdFromValue(raw);
}

function workOrderVanId(order: LiveWorkOrder, vans: LiveVan[] = []) {
  return resolveCanonicalVanId(order.vanId || order.van, vans);
}

function workOrderPresetId(order: LiveWorkOrder) {
  return legacyBrowserPresetId(workOrderWorkTypeId(order));
}

function workOrderAssignmentRole(order: LiveWorkOrder) {
  return text(order.appointmentAssignmentRole || order.assignmentRole).toLowerCase();
}

function workOrderSupportForId(order: LiveWorkOrder) {
  return text(order.parentWorkOrderId || order.supportForWorkOrderId);
}

function workOrderQuantity(order: LiveWorkOrder) {
  const singleItem = order.appointmentWorkItems?.length === 1 ? order.appointmentWorkItems[0] : undefined;
  return positiveInteger(order.airConditionerCount ?? order.quantity ?? singleItem?.quantity);
}

// The fast board reads the work orders, without fetching an appointment per card.
// Only trust shares from the same booking which account for all the sold units.
// Keep the primary's appointmentWorkItems intact for the whole-visit details.
function projectInvoiceSplit(orders: LiveWorkOrder[], jobs: CalendarDispatchJob[]) {
  const [primary, helper] = orders;
  if (helper?.workloadSupport !== true || (!primary.invoiceAssignment && !helper.invoiceAssignment)) return;
  // A partial or stale pair cannot safely fall back to showing both installations.
  for (const job of jobs) job.invoiceAssignment = [];
  if (orders.length !== 2 || !jobs[0].isPrimaryAssignment || jobs[1].isPrimaryAssignment ||
      jobs[1].supportForJobId !== primary.id || jobs[0].vanId === jobs[1].vanId ||
      !text(primary.bookingOfferId) || primary.bookingOfferId !== helper.bookingOfferId ||
      primary.clientId !== helper.clientId || primary.propertyId !== helper.propertyId ||
      primary.date !== helper.date || primary.time !== helper.time ||
      !Array.isArray(primary.appointmentWorkItems)) return;
  const remaining = new Map(primary.appointmentWorkItems.map(item => [item.id, { ...item }]));
  if (remaining.size !== primary.appointmentWorkItems.length) return;
  const shares = orders.map((): NonNullable<CalendarDispatchJob['invoiceAssignment']> => []);
  for (const [index, order] of orders.entries()) {
    if (!Array.isArray(order.invoiceAssignment) || !order.invoiceAssignment.length) return;
    for (const line of order.invoiceAssignment) {
      const item = remaining.get(line?.id);
      if (!item || !text(line.id) || !text(line.serviceId) || line.serviceId !== item.serviceId ||
          !text(line.label) || !Number.isSafeInteger(item.quantity) || !item.quantity ||
          !Number.isSafeInteger(line.quantity) || !line.quantity || line.quantity < 1 || line.quantity > item.quantity) return;
      item.quantity -= line.quantity;
      shares[index].push({ label: text(line.label), quantity: line.quantity, equipmentSource: line.equipmentSource });
    }
  }
  if ([...remaining.values()].some(item => item.quantity !== 0)) return;
  jobs.forEach((job, i) => { job.invoiceAssignment = shares[i]; });
}

function contributesAppointmentWorkQuantity(order: LiveWorkOrder) {
  // Planned support splits the customer's real workload and therefore contributes
  // quantity. Ad-hoc rescue support is an extra resource assignment to the same work
  // and must never fabricate another AC/service unit in appointment totals.
  return text(order.supportAssignmentKind).toLowerCase() !== ADHOC_SUPPORT_KIND;
}

function timeToMinutes(value: string) {
  const match = value.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return 0;
  return Number(match[1]) * 60 + Number(match[2]);
}

function minutesToTime(value: number) {
  const bounded = Math.max(0, Math.min(23 * 60 + 59, Math.round(value)));
  return `${String(Math.floor(bounded / 60)).padStart(2, '0')}:${String(bounded % 60).padStart(2, '0')}`;
}

function validTime(value: unknown) {
  const candidate = text(value);
  return /^\d{2}:\d{2}$/.test(candidate) ? candidate : '';
}

function normalizedSlots(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.map(text).filter((slot) => /^\d{2}:\d{2}$/.test(slot)).sort();
}

function numericSlotCount(value: unknown) {
  if (Array.isArray(value)) return 0;
  const count = Number(value);
  return Number.isFinite(count) && count > 0 ? Math.max(1, Math.min(12, Math.ceil(count))) : 0;
}

function canonicalSlotStarts(
  state: LiveOperationalCapacityState | null,
  vanId: string,
  dateKey: string,
) {
  const regular = getRuntimeSchedulingSettings().serviceStartTimes;
  const halfDay = liveVanHalfDaySchedule(state, vanId, dateKey);
  if (!halfDay) return regular;
  if (halfDay.scheduleEffectiveFrom) return datedPartialDayStarts(halfDay);
  const windowStart = timeToMinutes(validTime(halfDay.workdayStart) || '08:00');
  const windowEnd = timeToMinutes(validTime(halfDay.workdayEnd) || '13:00');
  const extraMorning = validTime(halfDay.extraMorningSlot) || '11:30';
  return [...new Set([...regular, extraMorning])]
    .filter((slot) => {
      const minute = timeToMinutes(slot);
      return minute >= windowStart && minute < windowEnd;
    })
    .sort((left, right) => timeToMinutes(left) - timeToMinutes(right));
}

function endFromCanonicalSlotCount(
  start: string,
  count: number,
  state: LiveOperationalCapacityState | null,
  vanId: string,
  dateKey: string,
) {
  const schedule = canonicalSlotStarts(state, vanId, dateKey);
  const index = schedule.indexOf(start);
  if (index >= 0 && index + count <= schedule.length) {
    const lastStart = schedule[index + count - 1];
    return minutesToTime(timeToMinutes(lastStart) + 60);
  }
  return minutesToTime(timeToMinutes(start) + count * 60);
}

function assignmentEnd(
  order: LiveWorkOrder,
  vans: LiveVan[],
  operationalState: LiveOperationalCapacityState | null,
) {
  const start = text(order.time) || '08:30';

  // Canonical appointment duration is elapsed work time. Lunch is not a sellable
  // appointment start, but it must never add a synthetic hour to a long job.
  const duration = positiveInteger(order.appointmentDurationMinutes ?? order.duration, 0);
  if (duration > 0) return minutesToTime(timeToMinutes(start) + duration);

  const workItemDuration = Array.isArray(order.appointmentWorkItems)
    ? order.appointmentWorkItems.reduce((sum, item) => sum + Math.max(0, Number(item.durationMinutes) || 0), 0)
    : 0;
  if (workItemDuration > 0) return minutesToTime(timeToMinutes(start) + workItemDuration);

  const explicit = validTime(order.appointmentEndTime);
  if (explicit && timeToMinutes(explicit) > timeToMinutes(start)) return explicit;

  // Compatibility fallback only for historical records that predate duration/end snapshots.
  const slots = normalizedSlots(order.scheduledSlots);
  if (slots.length) return minutesToTime(timeToMinutes(slots[slots.length - 1]) + 60);

  const slotCount = numericSlotCount(order.scheduledSlots);
  if (slotCount) {
    return endFromCanonicalSlotCount(
      start,
      slotCount,
      operationalState,
      workOrderVanId(order, vans),
      text(order.date),
    );
  }

  return minutesToTime(timeToMinutes(start) + 60);
}

function assignmentCapacitySlotStarts(
  order: LiveWorkOrder,
  start: string,
  vanId: string,
  operationalState: LiveOperationalCapacityState | null,
) {
  if (order.scheduledOvertime?.accepted && order.scheduledOvertime.slotStarts?.length) return order.scheduledOvertime.slotStarts.filter((slot) => Boolean(validTime(slot)));
  const schedule = canonicalSlotStarts(operationalState, vanId, text(order.date));
  if (order.fullDaySingleProperty === true) return schedule;
  const count = numericSlotCount(order.scheduledSlots)
    || normalizedSlots(order.scheduledSlots).length
    || Math.ceil(positiveInteger(order.appointmentDurationMinutes ?? order.duration, 60) / 60);
  if (order.operationalMoveOvertime?.accepted && order.operationalMoveOvertime.kind === 'weekly_rest_overtime') {
    return Array.from({ length: count }, (_, index) => minutesToTime(timeToMinutes(start) + index * 60));
  }
  const index = schedule.indexOf(start);
  if (order.operationalMoveOvertime?.accepted && index >= 0) {
    const owned = schedule.slice(index, index + count);
    while (owned.length < count) owned.push(minutesToTime(timeToMinutes(owned[owned.length - 1]) + 60));
    return owned;
  }
  if (index < 0 || index + count > schedule.length) return [];
  return schedule.slice(index, index + count);
}

function capacityEndFromSlotStarts(starts: string[], fallback: string) {
  if (!starts.length) return fallback;
  const lastStart = starts.reduce((latest, current) => (
    timeToMinutes(current) > timeToMinutes(latest) ? current : latest
  ), starts[0]);
  return minutesToTime(timeToMinutes(lastStart) + 60);
}

function daySegment(start: string, end: string): DaySegment {
  if (timeToMinutes(start) < 12 * 60 && timeToMinutes(end) > 13 * 60) return 'full_day';
  return timeToMinutes(start) < 12 * 60 ? 'am' : 'pm';
}

function normalizedStatus(status: unknown) {
  return text(status).toLowerCase();
}

function isCancelled(status: unknown) {
  return ['cancelada', 'cancelled', 'canceled'].includes(normalizedStatus(status));
}

function isTemporaryHold(status: unknown) {
  return ['reserva temporal', 'temporary_hold', 'temporary hold'].includes(normalizedStatus(status));
}

function requiresCoordinatedMove(order: LiveWorkOrder) {
  // Display legacy hold aliases, but only move the exact silent status recognized
  // by the notification workers. The authority also verifies field activity and locks.
  const eligibleStatus = order.status === 'Reserva temporal'
    || ['confirmada', 'confirmed', 'pendiente', 'pending', 'asignada'].includes(normalizedStatus(order.status));
  return !eligibleStatus || !Number(order.appointmentDurationMinutes) || !numericSlotCount(order.scheduledSlots)
    || [order.appointmentAssignmentRole, order.assignmentRole].some(role => Boolean(role) && normalizedStatus(role) !== 'primary')
    || Boolean(order.projectId || order.projectPhaseId || order.projectName || order.project
      || order.fullDaySingleProperty || order.afterHoursOpenEnded || order.actualStartedAt || order.actualCompletedAt
      || order.operationalOutcomeStatus || order.partialCompletion || order.backdated || order.workloadSupport || order.supportForWorkOrderId);
}

function projectedStatus(status: unknown): CalendarDispatchJob['status'] {
  if (isCancelled(status)) return 'cancelled';
  return isTemporaryHold(status) ? 'temporary_hold' : 'confirmed';
}

function cleanCustomerDescription(problem: unknown, fallback: string) {
  const raw = text(problem).replace(/^cita confirmada:\s*/i, '').replace(/\.$/, '').trim();
  return raw || fallback;
}

function clientLabel(client: LiveClient | undefined, fallbackId: string) {
  return text(client?.name) || text(client?.company) || fallbackId || 'Customer';
}

function propertyLabel(property: LiveProperty | undefined, fallbackId: string) {
  return text(property?.name) || text(property?.address) || fallbackId || 'Property';
}

function firstWorkItem(order: LiveWorkOrder) {
  return Array.isArray(order.appointmentWorkItems) ? order.appointmentWorkItems[0] : undefined;
}

function durationPerUnit(order: LiveWorkOrder) {
  const item = firstWorkItem(order);
  const explicit = Number(item?.durationMinutesPerUnit || 0);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const total = Number(order.appointmentDurationMinutes || order.duration || 0);
  const quantity = workOrderQuantity(order);
  return total > 0 && quantity > 0 ? Math.round(total / quantity) : 0;
}

export function bookingActorLabel(appointment: OfficeAppointmentAttribution | undefined) {
  if (!appointment) return '';
  const source = text(appointment.source).toLowerCase();
  if (source === 'demac-customer-agent') return 'Maya';
  return text(appointment.createdByName) || (source === 'office-scheduling' ? 'Office' : '');
}

function workOrderAssignment(
  order: LiveWorkOrder,
  customer: string,
  site: string,
  sector: string,
  vans: LiveVan[],
  operationalState: LiveOperationalCapacityState | null,
): CalendarDispatchJob {
  const legacySlots = normalizedSlots(order.scheduledSlots);
  const start = text(order.time) || legacySlots[0] || '08:30';
  const resolvedVanId = workOrderVanId(order, vans) || 'UNASSIGNED';
  const end = assignmentEnd({ ...order, time: start }, vans, operationalState);
  const capacitySlotStarts = assignmentCapacitySlotStarts(order, start, resolvedVanId, operationalState);
  const capacityEnd = [
    end,
    validTime(order.appointmentCapacityEndTime),
    capacityEndFromSlotStarts(capacitySlotStarts, end),
  ].filter(Boolean).reduce((latest, current) => (
    timeToMinutes(current) > timeToMinutes(latest) ? current : latest
  ), end);
  const role = workOrderAssignmentRole(order);
  const primary = role !== 'support';
  const supportForJobId = workOrderSupportForId(order);
  return {
    id: order.id,
    dateKey: text(order.date),
    customer,
    site,
    sector,
    start,
    end,
    capacityEnd,
    segment: daySegment(start, end),
    vanId: resolvedVanId,
    capacitySlotStarts,
    possibleOvertime: order.operationalMoveOvertime?.accepted === true || order.scheduledOvertime?.accepted === true,
    scheduledOvertime: order.scheduledOvertime?.accepted === true || order.operationalMoveOvertime?.accepted === true && order.operationalMoveOvertime.kind === 'weekly_rest_overtime',
    scheduledOvertimeKind: order.scheduledOvertime?.kind || order.operationalMoveOvertime?.kind,
    presetId: workOrderPresetId(order),
    quantity: workOrderQuantity(order),
    status: projectedStatus(order.status),
    readiness: 'not_checked',
    isPrimaryAssignment: primary,
    customerCommunicationOwner: primary,
    ...(primary || !supportForJobId ? {} : { supportForJobId }),
  };
}

export function projectLiveSchedulingAppointments(
  workOrders: LiveWorkOrder[],
  clients: LiveClient[],
  properties: LiveProperty[],
  vans: LiveVan[] = [],
  canonicalAppointments: OfficeAppointmentAttribution[] = [],
  operationalState: LiveOperationalCapacityState | null = null,
): BrowserAppointmentRecord[] {
  const clientById = new Map(clients.map((client) => [client.id, client]));
  const propertyById = new Map(properties.map((property) => [property.id, property]));
  const appointmentById = new Map(canonicalAppointments.map((appointment) => [appointment.appointmentId, appointment]));
  const grouped = new Map<string, LiveWorkOrder[]>();

  for (const order of workOrders) {
    const appointmentId = text(order.appointmentId);
    if (!appointmentId || !text(order.date) || !workOrderVanId(order, vans)) continue;
    const current = grouped.get(appointmentId) ?? [];
    current.push(order);
    grouped.set(appointmentId, current);
  }

  const appointments: BrowserAppointmentRecord[] = [];
  for (const [appointmentId, allOrders] of grouped.entries()) {
    const activeOrders = allOrders.filter((order) => !isCancelled(order.status));
    const orders = activeOrders.length ? activeOrders : allOrders;
    const sorted = [...orders].sort((a, b) => {
      const aSupport = workOrderAssignmentRole(a) === 'support' ? 1 : 0;
      const bSupport = workOrderAssignmentRole(b) === 'support' ? 1 : 0;
      return aSupport - bSupport || text(a.time).localeCompare(text(b.time)) || a.id.localeCompare(b.id);
    });
    const primary = sorted[0];
    const authorityAppointment = appointmentById.get(appointmentId);
    const clientId = text(primary.clientId);
    const propertyId = text(primary.propertyId);
    const client = clientById.get(clientId);
    const property = propertyById.get(propertyId);
    const customer = clientLabel(client, clientId);
    const site = text(primary.locationSnapshot?.locationLabel) || propertyLabel(property, propertyId);
    const sector = text(primary.operationalZone) || text(primary.zone) || text(property?.operationalZone) || text(property?.zone) || 'Unknown';
    const assignments = sorted.map((order) => workOrderAssignment(order, customer, site, sector, vans, operationalState));
    projectInvoiceSplit(sorted, assignments);
    const primaryAssignment = assignments.find((assignment) => assignment.isPrimaryAssignment) ?? assignments[0];
    const supportAssignment = assignments.find((assignment) => !assignment.isPrimaryAssignment);
    const quantity = sorted.reduce((total, order) => total + (contributesAppointmentWorkQuantity(order) ? workOrderQuantity(order) : 0), 0);
    const workTypeId = workOrderWorkTypeId(primary);
    const workLabel = workOrderWorkLabel(primary);
    const workSummaryLines = workOrderSummaryLines(primary);
    // A single-service Work Order snapshots its assigned quantity. Details describe
    // the whole appointment; cards override this with their own assignment quantity.
    if (workSummaryLines.length === 1 && workSummaryLines[0].quantity !== undefined) workSummaryLines[0].quantity = quantity;
    const serviceWorkEstimateAvailable = Number(primary.appointmentDurationMinutes ?? primary.duration) > 0
      && workSummaryLines.every((line) => line.quantity !== undefined && line.durationMode !== 'manual');
    const fallbackDescription = `${workLabel} × ${quantity}`;
    const customerFacingDescription = text(primary.customerFacingDescription)
      || cleanCustomerDescription(primary.problem, fallbackDescription);
    const cancelled = activeOrders.length === 0 && assignments.every((assignment) => assignment.status === 'cancelled');
    const temporaryHold = !cancelled && assignments.some((assignment) => assignment.status === 'temporary_hold');
    const confirmedAt = text(primary.confirmedAt) || text(primary.createdAt);
    const actorLabel = bookingActorLabel(authorityAppointment);
    const durationMinutes = positiveInteger(primary.appointmentDurationMinutes ?? primary.duration, 60);
    const slotCount = numericSlotCount(primary.scheduledSlots) || normalizedSlots(primary.scheduledSlots).length || Math.ceil(durationMinutes / 60);
    const perUnitMinutes = durationPerUnit(primary);

    appointments.push({
      id: appointmentId,
      dateKey: text(primary.date),
      customerId: clientId || undefined,
      siteId: propertyId || undefined,
      customer,
      site,
      sector,
      presetId: primaryAssignment.presetId,
      workTypeId,
      workLabel,
      workSummaryLines,
      serviceWorkEstimateAvailable,
      serviceId: text(primary.serviceId) || undefined,
      totalQuantity: quantity,
      scheduledDurationMinutes: durationMinutes,
      scheduledSlotCount: slotCount,
      requiresCoordinatedMove: requiresCoordinatedMove(primary),
      durationMinutesPerUnit: perUnitMinutes || undefined,
      workLines: [{
        id: `${appointmentId}-work`,
        presetId: primaryAssignment.presetId,
        quantity,
        customerFacingDescription,
      }],
      customerFacingDescription,
      technicianInstructions: text(primary.technicianInstructions) || undefined,
      customerPhone: text(client?.phone) || undefined,
      customerWhatsapp: text(client?.whatsapp) || undefined,
      customerEmail: text(client?.email) || undefined,
      customerPreferredLanguage: text(client?.preferredLanguage) || undefined,
      propertyAddress: text(property?.address) || text(primary.address) || undefined,
      propertyAccessInstructions: text(primary.locationSnapshot?.accessInstructions) || text(property?.accessInstructions) || undefined,
      status: cancelled ? 'cancelled' : temporaryHold ? 'temporary_hold' : 'confirmed',
      assignments,
      primaryVanId: primaryAssignment.vanId,
      supportVanId: supportAssignment?.vanId,
      bookedById: text(authorityAppointment?.createdBy) || undefined,
      bookedByName: actorLabel || undefined,
      bookedBySource: text(authorityAppointment?.source) || undefined,
      createdAt: text(authorityAppointment?.createdAtIso) || text(primary.createdAt) || confirmedAt || new Date(0).toISOString(),
      updatedAt: text(authorityAppointment?.updatedAtIso) || text(primary.updatedAt) || undefined,
      confirmedAt: temporaryHold ? undefined : confirmedAt || undefined,
      workOrderId: primary.id,
      workOrderIds: sorted.map((order) => order.id),
    });
  }

  return appointments.sort((a, b) => a.dateKey.localeCompare(b.dateKey) || a.assignments[0].start.localeCompare(b.assignments[0].start) || a.id.localeCompare(b.id));
}

export async function loadLiveSchedulingAppointments() {
  const [workOrders, clients, properties, vans, operationalState] = await Promise.all([
    listFirestoreCollection<LiveWorkOrder>('workOrders', 1000),
    listFirestoreCollection<LiveClient>('clients', 1000),
    listFirestoreCollection<LiveProperty>('properties', 1000),
    listFirestoreCollection<LiveVan>('vans', 250),
    loadLiveOperationalCapacityState(),
  ]);
  const appointmentIds = [...new Set(workOrders.map((order) => text(order.appointmentId)).filter(Boolean))];
  let attribution: OfficeAppointmentAttribution[] = [];
  try {
    attribution = await listOfficeAppointmentAttribution(appointmentIds);
  } catch {
    // Attribution is supplemental. The operational board must remain available even if the authenticated metadata read is temporarily unavailable during a deployment transition.
  }
  return projectLiveSchedulingAppointments(workOrders, clients, properties, vans, attribution, operationalState);
}
