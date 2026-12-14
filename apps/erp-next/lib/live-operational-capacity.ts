import { canonicalVanId } from './canonical-operations';
import { datedPartialDayAllows, scheduleForDate, scheduleLane, type VanScheduleHistory } from './van-schedule-history';
import { crewForDate, type CrewHistoryEntry } from './van-roster-history';
import {
  getFirestoreDocument,
  listFirestoreCollection,
  queryFirestoreCollectionDateRange,
} from './firebase/firestore-rest';

export type LiveDailyVanAssignment = {
  id: string;
  date?: string;
  vanId?: string;
  driverStaffId?: string;
  helperStaffId?: string;
  additionalHelperStaffId?: string;
  status?: string;
};

export type LiveVanHalfDaySchedule = VanScheduleHistory & {
  id: string;
  active?: boolean;
  vanId?: string;
  weekday?: number | string;
  workdayStart?: string;
  workdayEnd?: string;
  extraMorningSlot?: string;
};

export type LiveCalendarClosure = {
  id: string;
  active?: boolean;
  date?: string;
  reason?: string;
};

export type LiveBusinessCalendar = {
  id: string;
  closedWeekdays?: number[];
};

export type LiveStaffProfile = {
  id: string;
  name?: string;
  active?: boolean;
};

export type LiveOperationalVan = {
  id: string;
  active: boolean;
  status: string;
  responsibleStaffId?: string;
  regularHelperId?: string;
  additionalHelperId?: string;
  crewHistory?: CrewHistoryEntry[];
};

export type LiveOperationalCapacityState = {
  vans: Map<string, LiveOperationalVan>;
  staffProfiles: LiveStaffProfile[];
  dailyAssignments: LiveDailyVanAssignment[];
  halfDaySchedules: LiveVanHalfDaySchedule[];
  calendarClosures: LiveCalendarClosure[];
  closedWeekdays: number[];
};

export type LiveVanCrew = {
  driverStaffId?: string;
  helperStaffId?: string;
  additionalHelperStaffId?: string;
  driverName?: string;
  helperName?: string;
  additionalHelperName?: string;
  technicianIds: string[];
  label: string;
};

type CapacityLoadArgs = {
  startDate?: string;
  endDate?: string;
  force?: boolean;
};

type RawVan = {
  id: string;
  name?: string;
  active?: boolean;
  status?: string;
  responsibleStaffId?: string;
  regularHelperId?: string;
  additionalHelperId?: string;
  crewHistory?: CrewHistoryEntry[];
};

const CACHE_TTL_MS = 60_000;
let cachedState: { key: string; loadedAt: number; value: LiveOperationalCapacityState } | null = null;
let pendingLoad: { key: string; promise: Promise<LiveOperationalCapacityState> } | null = null;
let capacityGeneration = 0;
let invalidationRevision = 0;

export function liveCapacityRevision() {
  return invalidationRevision;
}

export function invalidateLiveOperationalCapacityState() {
  capacityGeneration += 1;
  invalidationRevision += 1;
  cachedState = null;
  pendingLoad = null;
}

function weekday(dateKey: string) {
  return new Date(`${dateKey}T12:00:00Z`).getUTCDay();
}

function timeMinutes(value: string) {
  const match = String(value || '').match(/^(\d{2}):(\d{2})$/);
  if (!match) return Number.NaN;
  return Number(match[1]) * 60 + Number(match[2]);
}

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function blockedOperationalStatus(value: string | undefined) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return normalized === 'mantenimiento' || normalized === 'fuera de servicio' || normalized === 'sin personal';
}

function normalizeClosedWeekdays(value: unknown) {
  if (!Array.isArray(value)) return [0];
  return [...new Set(value.map(Number).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))].sort();
}

function capacityKey(startDate?: string, endDate?: string) {
  return `${startDate || '*'}|${endDate || '*'}`;
}

async function readDateScopedCollection<T extends { id: string; date?: string }>(collectionId: string, startDate?: string, endDate?: string, limit = 1000) {
  if (startDate && endDate) {
    return queryFirestoreCollectionDateRange<T>({
      collectionId,
      fieldPath: 'date',
      startInclusive: startDate,
      endInclusive: endDate,
      limit,
    });
  }
  return listFirestoreCollection<T>(collectionId, limit);
}

async function loadCapacityState(startDate?: string, endDate?: string): Promise<LiveOperationalCapacityState> {
  const [rawVans, staffProfiles, rawDailyAssignments, rawHalfDays, rawClosures, businessCalendar] = await Promise.all([
    listFirestoreCollection<RawVan>('vans', 250),
    listFirestoreCollection<LiveStaffProfile>('staffProfiles', 500),
    readDateScopedCollection<LiveDailyVanAssignment>('dailyVanAssignments', startDate, endDate, 1000),
    listFirestoreCollection<LiveVanHalfDaySchedule>('vanHalfDaySchedules', 250),
    readDateScopedCollection<LiveCalendarClosure>('calendarClosures', startDate, endDate, 500),
    getFirestoreDocument<LiveBusinessCalendar>('businessSettings', 'business-calendar'),
  ]);

  const canonicalVans = new Map<string, LiveOperationalVan>();
  for (const van of rawVans) {
    const id = canonicalVanId(van.id, rawVans);
    if (!/^VAN-\d+$/.test(id)) continue;
    const current = canonicalVans.get(id);
    if (!current || van.id === id) {
      canonicalVans.set(id, {
        id,
        active: van.active !== false,
        status: String(van.status ?? ''),
        responsibleStaffId: text(van.responsibleStaffId) || undefined,
        regularHelperId: text(van.regularHelperId) || undefined,
        additionalHelperId: text(van.additionalHelperId) || undefined,
        crewHistory: van.crewHistory,
      });
    }
  }

  const dailyAssignments = rawDailyAssignments.map((assignment) => ({
    ...assignment,
    vanId: canonicalVanId(assignment.vanId, rawVans),
  }));
  const halfDaySchedules = rawHalfDays
    .filter((schedule) => schedule.active !== false)
    .map((schedule) => ({
      ...schedule,
      vanId: canonicalVanId(schedule.vanId, rawVans),
    }));

  return {
    vans: canonicalVans,
    staffProfiles,
    dailyAssignments,
    halfDaySchedules,
    calendarClosures: rawClosures.filter((closure) => closure.active !== false),
    closedWeekdays: normalizeClosedWeekdays(businessCalendar?.closedWeekdays),
  };
}

/**
 * Scheduling needs canonical fleet/calendar policy for display and final drag-target
 * parity with Booking Authority. This reader is deliberately date-scoped and cached:
 * appointments can refresh every 15 seconds without re-reading operational policy on
 * every poll, while a week change or a minute-old cache naturally refreshes the rules.
 * Staff display names ride the same cached read so the live agenda does not add a second
 * workforce-fetch path just to render the assigned Van crew.
 */
export async function loadLiveOperationalCapacityState(args: CapacityLoadArgs = {}): Promise<LiveOperationalCapacityState> {
  const key = capacityKey(args.startDate, args.endDate);
  const now = Date.now();
  if (!args.force && cachedState?.key === key && now - cachedState.loadedAt < CACHE_TTL_MS) return cachedState.value;
  if (!args.force && pendingLoad?.key === key) return pendingLoad.promise;

  const generation = ++capacityGeneration;
  const promise = loadCapacityState(args.startDate, args.endDate)
    .then((value) => {
      if (generation === capacityGeneration) cachedState = { key, loadedAt: Date.now(), value };
      return value;
    })
    .finally(() => {
      if (pendingLoad?.promise === promise) pendingLoad = null;
    });
  pendingLoad = { key, promise };
  return promise;
}

export function liveCompanyClosureReason(state: LiveOperationalCapacityState | null, dateKey: string) {
  if (!state) return '';
  const special = state.calendarClosures.find((closure) => closure.active !== false && closure.date === dateKey);
  if (special) return String(special.reason || 'Company closed');
  return state.closedWeekdays.includes(weekday(dateKey)) ? 'Company closed' : '';
}

export function liveVanHalfDaySchedule(state: LiveOperationalCapacityState | null, vanId: string, dateKey: string) {
  if (!state) return undefined;
  const day = weekday(dateKey);
  for (const schedule of state.halfDaySchedules) {
    if (schedule.active === false || (schedule.vanId !== vanId && schedule.scheduleVanId !== vanId)) continue;
    const effective = scheduleForDate(schedule, dateKey);
    if (scheduleLane(effective, schedule.vanId ?? '') === vanId
      && effective.weekday != null && Number(effective.weekday) === day) return effective;
  }
  return undefined;
}

export function liveVanIsHalfDay(state: LiveOperationalCapacityState | null, vanId: string, dateKey: string) {
  return Boolean(liveVanHalfDaySchedule(state, vanId, dateKey));
}

export function liveVanCrew(state: LiveOperationalCapacityState | null, vanId: string, dateKey: string): LiveVanCrew {
  if (!state) return { technicianIds: [], label: 'Crew loading…' };
  const current = state.vans.get(vanId);
  const van = current ? crewForDate(current, dateKey) : undefined;
  const daily = state.dailyAssignments.find((assignment) => assignment.status !== 'Cancelled' && assignment.date === dateKey && assignment.vanId === vanId);
  const driverStaffId = text(daily?.driverStaffId) || text(van?.responsibleStaffId) || undefined;
  const helperStaffId = text(daily?.helperStaffId) || text(van?.regularHelperId) || undefined;
  const additionalHelperStaffId = text(daily?.additionalHelperStaffId) || text(van?.additionalHelperId) || undefined;
  const driverName = driverStaffId ? text(state.staffProfiles.find((profile) => profile.id === driverStaffId)?.name) || undefined : undefined;
  const helperName = helperStaffId ? text(state.staffProfiles.find((profile) => profile.id === helperStaffId)?.name) || undefined : undefined;
  const additionalHelperName = additionalHelperStaffId ? text(state.staffProfiles.find((profile) => profile.id === additionalHelperStaffId)?.name) || undefined : undefined;
  const technicianIds = [driverStaffId, helperStaffId, additionalHelperStaffId].filter((value): value is string => Boolean(value));
  const label = [driverName, helperName, additionalHelperName].filter(Boolean).join(' · ') || 'Crew unassigned';
  return {
    driverStaffId,
    helperStaffId,
    additionalHelperStaffId,
    driverName,
    helperName,
    additionalHelperName,
    technicianIds,
    label,
  };
}

export function liveVanOperationallyAvailable(state: LiveOperationalCapacityState | null, vanId: string, dateKey: string) {
  if (!state) return true;
  const van = state.vans.get(vanId);
  if (!van || !van.active || blockedOperationalStatus(van.status)) return false;
  const daily = state.dailyAssignments.find((assignment) => assignment.status !== 'Cancelled' && assignment.date === dateKey && assignment.vanId === vanId);
  return !blockedOperationalStatus(daily?.status);
}

export function liveOperationalWindowAllows(
  state: LiveOperationalCapacityState | null,
  vanId: string,
  dateKey: string,
  start: string,
  end: string,
) {
  if (!state) return true;
  if (liveCompanyClosureReason(state, dateKey)) return false;
  const halfDay = liveVanHalfDaySchedule(state, vanId, dateKey);
  if (!halfDay) return true;
  if (halfDay.scheduleEffectiveFrom) return datedPartialDayAllows(halfDay, start, end);
  const startMinutes = timeMinutes(start);
  const endMinutes = timeMinutes(end);
  const windowStart = timeMinutes(halfDay.workdayStart || '08:00');
  const windowEnd = timeMinutes(halfDay.workdayEnd || '13:00');
  return Number.isFinite(startMinutes)
    && Number.isFinite(endMinutes)
    && startMinutes >= windowStart
    && endMinutes <= windowEnd;
}

export function liveOperationalStartTimes(
  state: LiveOperationalCapacityState | null,
  vanId: string,
  dateKey: string,
  baseStarts: string[],
) {
  const starts = new Set(baseStarts);
  const halfDay = liveVanHalfDaySchedule(state, vanId, dateKey);
  if (halfDay?.scheduleEffectiveFrom) starts.add('11:30');
  else if (halfDay?.extraMorningSlot) starts.add(halfDay.extraMorningSlot);
  return [...starts].sort((left, right) => timeMinutes(left) - timeMinutes(right));
}
