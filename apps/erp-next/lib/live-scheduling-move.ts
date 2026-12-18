import type { BrowserAppointmentRecord } from './browser-operational';
import type { OfficeMoveSource } from './office-booking-authority';
import {
  liveCompanyClosureReason,
  liveOperationalStartTimes,
  liveOperationalWindowAllows,
  liveVanIsHalfDay,
  liveVanHalfDaySchedule,
  liveVanOperationallyAvailable,
  type LiveOperationalCapacityState,
} from './live-operational-capacity';
import type { CandidateSlot } from './scheduling';
import {
  getRuntimeSchedulingSettings,
  halfDayForTime,
  minutesToTime,
  previewVans,
  timeToMinutes,
} from './scheduling';
import { currentArubaDateKey, jobOwnsCapacityStart, type CalendarDispatchJob, type OperationalDay } from './scheduling-capacity';
import { weeklyRestSlotEligible } from './live-scheduling-interactions';
import {
  applyAppointmentScheduleChange,
  appointmentSnapshot,
  type AppointmentActor,
} from './scheduling-appointment-lifecycle';

export function liveMoveTargetKey(vanId: string, start: string) {
  return `${vanId}|${start}`;
}

function canonicalAppointmentDurationMinutes(appointment: BrowserAppointmentRecord) {
  const duration = Number(appointment.scheduledDurationMinutes || 0);
  if (Number.isFinite(duration) && duration > 0) return Math.max(1, Math.round(duration));
  const stored = Number(appointment.scheduledSlotCount || 0);
  if (Number.isFinite(stored) && stored > 0) return Math.max(1, Math.ceil(stored) * 60);
  const assignment = appointment.assignments[0];
  if (!assignment) return 0;
  const wallClock = timeToMinutes(assignment.end) - timeToMinutes(assignment.start);
  return Number.isFinite(wallClock) && wallClock > 0 ? wallClock : 0;
}

function canonicalCapacitySlotCount(appointment: BrowserAppointmentRecord) {
  const stored = Number(appointment.scheduledSlotCount || 0);
  if (Number.isFinite(stored) && stored > 0) return Math.max(1, Math.ceil(stored));
  return Math.max(1, Math.ceil(canonicalAppointmentDurationMinutes(appointment) / 60));
}

export function liveMoveSource(appointment: BrowserAppointmentRecord): OfficeMoveSource | null {
  if (appointment.assignments.length !== 1 || appointment.status === 'cancelled') return null;
  const job = appointment.assignments[0];
  return {
    appointmentId: appointment.id,
    vanId: job.vanId,
    time: job.start,
    status: appointment.status,
    durationMinutes: canonicalAppointmentDurationMinutes(appointment),
    slots: canonicalCapacitySlotCount(appointment),
    ...(appointment.updatedAt ? { updatedAt: appointment.updatedAt } : {}),
  };
}

function simpleReservation(appointment: BrowserAppointmentRecord, day: OperationalDay, today: string) {
  const [job] = appointment.assignments;
  return appointment.dateKey === day.dateKey && day.dateKey >= today && !appointment.requiresCoordinatedMove
    && appointment.assignments.length === 1 && job.isPrimaryAssignment && !job.supportForJobId
    && job.status === appointment.status && !job.possibleOvertime && !job.scheduledOvertime;
}

function elapsedTimeOverlaps(start: string, end: string, job: CalendarDispatchJob) {
  return timeToMinutes(start) < timeToMinutes(job.end) && timeToMinutes(end) > timeToMinutes(job.start);
}

/**
 * Manual LIVE drag is a direct office dispatch action rather than an automatic route
 * recommendation. Canonical duration is elapsed work time. Lunch remains unavailable as
 * an independent appointment start because it is absent from serviceStartTimes, but a
 * long job may span lunch without receiving a synthetic extra hour. Booking Authority
 * remains the commit-time source of truth and revalidates both elapsed time and owned
 * service-capacity slots.
 */
export function liveOperationalMoveCapacityCandidates(
  day: OperationalDay,
  appointment: BrowserAppointmentRecord,
  jobs: CalendarDispatchJob[],
  capacityState: LiveOperationalCapacityState | null = null,
  blockedSpots?: ReadonlySet<string>,
  onlyAt?: Pick<CalendarDispatchJob, 'vanId' | 'start'>,
): CandidateSlot[] {
  if (!day.isOpen || liveCompanyClosureReason(capacityState, day.dateKey) || appointment.status === 'cancelled' || appointment.assignments.length !== 1) return [];

  const today = currentArubaDateKey();
  const settings = getRuntimeSchedulingSettings();
  const durationMinutes = canonicalAppointmentDurationMinutes(appointment);
  const capacitySlotCount = canonicalCapacitySlotCount(appointment);
  if (!durationMinutes) return [];
  const dayEnd = timeToMinutes(settings.workdayEnd) - settings.routeMarginMinutes;
  // Monday through Saturday share the same canonical service starts. Per-van half-days
  // are applied below by liveOperationalStartTimes/liveOperationalWindowAllows.
  const baseStarts = settings.serviceStartTimes;
  const assignmentIds = new Set(appointment.assignments.map((assignment) => assignment.id));
  const otherJobs = jobs.filter((job) => !assignmentIds.has(job.id) && job.status !== 'cancelled');
  const candidates: CandidateSlot[] = [];

  const vans = capacityState ? [...capacityState.vans.values()] : previewVans;
  for (const van of vans.filter(resource => resource.active)) {
    if (onlyAt && onlyAt.vanId !== van.id) continue;
    if (!liveVanOperationallyAvailable(capacityState, van.id, day.dateKey)) continue;
    const halfDay = liveVanIsHalfDay(capacityState, van.id, day.dateKey);
    const schedule = liveVanHalfDaySchedule(capacityState, van.id, day.dateKey);
    const allStarts = liveOperationalStartTimes(capacityState, van.id, day.dateKey, baseStarts);
    const starts = allStarts.filter((start) => liveOperationalWindowAllows(capacityState, van.id, day.dateKey, start, minutesToTime(timeToMinutes(start) + 60)));
    for (const start of allStarts) {
      if (onlyAt && onlyAt.start !== start) continue;
      const weeklyRest = weeklyRestSlotEligible({ dateKey: day.dateKey, today, start, companyOpen: true, vanAvailable: true, schedule });
      if (!weeklyRest && !starts.includes(start)) continue;
      const end = minutesToTime(timeToMinutes(start) + durationMinutes);
      const startIndex = starts.indexOf(start);
      const ownedStarts = weeklyRest
        ? Array.from({ length: capacitySlotCount }, (_, index) => minutesToTime(timeToMinutes(start) + index * 60))
        : starts.slice(startIndex, startIndex + capacitySlotCount);
      if (blockedSpots && ownedStarts.some(time => blockedSpots.has(liveMoveTargetKey(van.id, time)))) continue;
      const ordinaryEnd = halfDay ? timeToMinutes(liveVanHalfDaySchedule(capacityState, van.id, day.dateKey)?.workdayEnd || '13:00') : dayEnd;
      const possibleOvertime = weeklyRest || ownedStarts.length < capacitySlotCount || timeToMinutes(end) > ordinaryEnd;
      if (possibleOvertime && ((!weeklyRest && van.id === appointment.assignments[0].vanId) || !ownedStarts.length || timeToMinutes(end) >= 24 * 60 || appointment.status !== 'confirmed')) continue;
      if (possibleOvertime && !weeklyRest && starts.slice(startIndex).some((value, i, tail) => i > 0 && timeToMinutes(value) - timeToMinutes(tail[i - 1]) !== 60)) continue;
      const capacityEnd = weeklyRest ? Math.max(timeToMinutes(end), timeToMinutes(start) + capacitySlotCount * 60) : timeToMinutes(end);
      if (weeklyRest && (capacityEnd >= 24 * 60
        || timeToMinutes(start) < 13 * 60 && capacityEnd > 12 * 60
        || timeToMinutes(start) < timeToMinutes(schedule?.workdayStart || '08:00') && capacityEnd > timeToMinutes(schedule?.workdayStart || '08:00'))) continue;
      if (!possibleOvertime && !liveOperationalWindowAllows(capacityState, van.id, day.dateKey, start, end)) continue;
      if (otherJobs.some((job) => job.vanId === van.id && (
        elapsedTimeOverlaps(start, minutesToTime(capacityEnd), job)
        || ownedStarts.some((ownedStart) => jobOwnsCapacityStart(job, ownedStart))
      ))) continue;

      candidates.push({
        vanId: van.id,
        start,
        end,
        segment: halfDay ? halfDayForTime(start) : timeToMinutes(start) < 12 * 60 && timeToMinutes(end) > 13 * 60 ? 'full_day' : halfDayForTime(start),
        sector: appointment.sector,
        score: 0,
        reasons: [possibleOvertime ? 'Possible overtime: canonical preparation and explicit consent required' : 'Manual operational move: elapsed work and owned service-capacity slots both fit'],
        requiresSupportVan: false,
        primaryUnits: appointment.totalQuantity,
        ...(possibleOvertime ? { possibleOvertime: { requiredSlots: capacitySlotCount, ordinarySlots: weeklyRest ? 0 : ownedStarts.length, ...(weeklyRest ? { kind: 'weekly_rest_overtime' as const } : {}) } } : {}),
      });
    }
  }

  return candidates.sort((left, right) => left.vanId.localeCompare(right.vanId) || timeToMinutes(left.start) - timeToMinutes(right.start));
}

export function liveDragMoveCandidates(
  day: OperationalDay,
  appointment: BrowserAppointmentRecord | undefined,
  jobs: CalendarDispatchJob[],
  capacityState: LiveOperationalCapacityState | null = null,
  blockedSpots?: ReadonlySet<string>,
): CandidateSlot[] {
  if (!appointment || appointment.status === 'cancelled' || appointment.assignments.length !== 1) return [];
  if (appointment.status === 'temporary_hold' && !simpleReservation(appointment, day, currentArubaDateKey())) return [];
  const current = appointmentSnapshot(appointment);
  return liveOperationalMoveCapacityCandidates(day, appointment, jobs, capacityState, blockedSpots)
    .filter((slot) => !(slot.vanId === current.primaryVanId && slot.start === current.primaryStart));
}

/** Equal workload preserves both occupied footprints. Test each at its own start
 * against every other job and internal block, including the reverse destination.
 * Return work order IDs so no other card at that time can become the target. */
export function liveSwapCandidates(
  day: OperationalDay,
  source: BrowserAppointmentRecord | undefined,
  appointments: BrowserAppointmentRecord[],
  jobs: CalendarDispatchJob[],
  capacityState: LiveOperationalCapacityState | null,
  blockedSpots?: ReadonlySet<string>,
) {
  const targets = new Map<string, CandidateSlot>();
  if (!source || !capacityState) return targets;
  const first = liveMoveSource(source);
  if (!first) return targets;
  const today = currentArubaDateKey();
  function currentSlot(record: BrowserAppointmentRecord) {
    const job = record.assignments[0];
    const [slot] = liveOperationalMoveCapacityCandidates(day, record, jobs, capacityState, blockedSpots, job);
    return slot && !slot.possibleOvertime && slot.end === job.end ? slot : null;
  }
  if (!simpleReservation(source, day, today) || !currentSlot(source)) return targets;
  for (const record of appointments) {
    if (source.id === record.id || !simpleReservation(record, day, today)) continue;
    const second = liveMoveSource(record);
    if (!second || first.durationMinutes !== second.durationMinutes || first.slots !== second.slots
      || (first.vanId === second.vanId && first.time === second.time)) continue;
    const slot = currentSlot(record);
    if (slot) targets.set(record.assignments[0].id, slot);
  }
  return targets;
}

export function projectCommittedLiveMove(args: {
  appointment: BrowserAppointmentRecord;
  slot: CandidateSlot;
  dateKey: string;
  actor?: AppointmentActor;
}) {
  const result = applyAppointmentScheduleChange({
    record: args.appointment,
    slot: args.slot,
    dateKey: args.dateKey,
    kind: 'operational_move',
    actor: args.actor,
    reason: 'Confirmed live drag-and-drop operational move',
  });
  if (args.slot.possibleOvertime) {
    result.record.assignments = result.record.assignments.map((job) => {
      const starts = [...(job.capacitySlotStarts || [])];
      if (!starts.length) starts.push(args.slot.start);
      while (starts.length < args.slot.possibleOvertime!.requiredSlots) starts.push(minutesToTime(timeToMinutes(starts[starts.length - 1]) + 60));
      return { ...job, possibleOvertime: true, capacitySlotStarts: starts };
    });
  }
  return result;
}
