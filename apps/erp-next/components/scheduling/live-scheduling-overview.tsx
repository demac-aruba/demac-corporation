'use client';

import { useErpDecision } from '../use-erp-decision';
import { CalendarDays, CalendarCheck, Clock3, Truck } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '../auth/auth-provider';
import type { BrowserAppointmentRecord } from '../../lib/browser-operational';
import { BROWSER_PROJECTS_PREVIEW_KEY, type BrowserProjectsPreviewState, type ProjectSchedulingSnapshot } from '../../lib/browser-projects';
import { loadSchedulingProjects, loadSharedProjects, PROJECTS_CHANGED_EVENT } from '../../lib/shared-projects';
import { schedulingProjectLabel, schedulingProjectLabelFromSnapshots, type SchedulingProjectLabel } from '../../lib/scheduling-project-labels';
import {
  liveCompanyClosureReason,
  liveOperationalStartTimes,
  liveOperationalWindowAllows,
  liveVanCrew,
  liveVanHalfDaySchedule,
  liveVanOperationallyAvailable,
  loadLiveOperationalCapacityState,
  type LiveOperationalCapacityState,
} from '../../lib/live-operational-capacity';
import {
  createLiveSchedulingAttributionCache,
  invalidateLiveSchedulingReferenceCache,
  loadLiveSchedulingAppointmentsFast,
} from '../../lib/live-scheduling-fast';
import { liveJobCapacityEnd } from '../../lib/live-scheduling';
import { applySchedulingAttribution, retainSchedulingAttribution, schedulingAttributionAuthorizationLost } from '../../lib/scheduling-attribution';
import { assignmentReservationLabel, hasServiceWorkEstimate, schedulingAssignmentSummary } from '../../lib/scheduling-card-presentation';
import {
  liveDragMoveCandidates,
  liveMoveSource,
  liveMoveTargetKey,
  liveSwapCandidates,
  projectCommittedLiveMove,
} from '../../lib/live-scheduling-move';
import {
  callOfficeBookingAuthority,
  createOfficeLifecycleRequestId,
  moveOfficeAppointment,
  prepareOfficeAppointmentMove,
  swapOfficeAppointments,
  type OfficeAdhocSupportResult,
  type OfficeMoveSource,
  type OfficeScheduleChange,
} from '../../lib/office-booking-authority';
import {
  afterHoursTargetForVan,
  canPlanAfterHours,
  canPlanCoworkerSupport,
  consecutiveSupportOptions,
  weeklyRestSlotEligible,
  availableSlotAction,
  liveSchedulingInteractionActive,
  type AfterHoursVanTarget,
  type AvailableSlotIntent,
} from '../../lib/live-scheduling-interactions';
import type { CandidateSlot, DispatchJob } from '../../lib/scheduling';
import { getRuntimeSchedulingSettings, minutesToTime, timeToMinutes } from '../../lib/scheduling';
import type { CalendarDispatchJob, OperationalDay } from '../../lib/scheduling-capacity';
import { buildOperationalWeek, currentArubaDateKey, jobOwnsCapacityStart } from '../../lib/scheduling-capacity';
import { type AdhocSupportTarget } from './adhoc-support-drawer';
import { AfterHoursEmergencyDrawer } from './after-hours-emergency-panel';
import { DragMoveConfirmation, type PendingDragMove } from './drag-move-confirmation';
import { ScheduleChangeNotice } from './schedule-change-notice';
import { LiveAppointmentCreateDrawer, type LiveBookingTarget, type LiveCreatedBooking } from './live-appointment-create-drawer';
import { LiveAppointmentDetailsDrawer } from './live-appointment-details-drawer';
import { historyForSlots, type SlotHistoryItem } from '../../lib/scheduling-slot-history';
import type { BookingDocument } from '../../lib/document-booking';
import { arubaClock, invoiceDay, startKey, type InvoiceDay, type InvoiceStart } from '../../lib/invoice-availability';
import { InvoiceBoardSupport, InvoiceVisitPlanner, type BoardSplitRequest } from './invoice-visit-planner';
import { useDocumentBooking } from './use-document-booking';
import { useScheduleHistory } from './use-schedule-history';
import { SlotHistoryNote, SlotHistoryDialog } from './slot-history';
import laneStyles from './live-scheduling-lane-actions.module.css';
import styles from './scheduling-overview-v2.module.css';

type InternalBlock = { blockId: string; date: string; vanId: string; slot: string; reason: string };
type DisplaySlot = { start: string; end: string; segment: 'am' | 'pm'; operational: boolean; offReason?: string; restDayOvertime?: boolean };
type DisplayVan = { id: string; name: string; active: boolean };
type JobLink = { appointmentId: string; appointment: BrowserAppointmentRecord; project?: SchedulingProjectLabel };
type PendingLiveMove = PendingDragMove & { candidate: CandidateSlot; requestId: string; expectedSource: OfficeMoveSource };

function appointmentAssignments(record: BrowserAppointmentRecord): CalendarDispatchJob[] {
  if (record.status === 'cancelled') return [];
  const status = record.status === 'temporary_hold' ? 'temporary_hold' : 'confirmed';
  return record.assignments
    .filter((assignment) => assignment.status !== 'cancelled')
    .map((assignment) => ({ ...assignment, dateKey: record.dateKey, status }));
}

function formatTime(value: string) {
  const [hourText, minute] = value.split(':');
  const hour = Number(hourText);
  return `${hour % 12 || 12}:${minute} ${hour >= 12 ? 'PM' : 'AM'}`;
}

function displaySlotsForVan(day: OperationalDay, vanId: string, capacityState: LiveOperationalCapacityState | null, jobs: CalendarDispatchJob[] = []): DisplaySlot[] {
  if (!day.isOpen) return [];
  const baseStarts = getRuntimeSchedulingSettings().serviceStartTimes;
  const ordinaryStarts = liveOperationalStartTimes(capacityState, vanId, day.dateKey, baseStarts);
  const extension = jobs.filter((job) => job.possibleOvertime && job.vanId === vanId && job.dateKey === day.dateKey).flatMap((job) => job.capacitySlotStarts || []);
  const starts = [...new Set([...ordinaryStarts, ...extension])].sort((a, b) => timeToMinutes(a) - timeToMinutes(b));
  const halfDay = liveVanHalfDaySchedule(capacityState, vanId, day.dateKey);
  const capacityReady = Boolean(capacityState);
  const vanAvailable = capacityReady && liveVanOperationallyAvailable(capacityState, vanId, day.dateKey);

  return starts.map((start) => {
    const startMinutes = timeToMinutes(start);
    const end = minutesToTime(startMinutes + 60);
    const operational = ordinaryStarts.includes(start) && vanAvailable && liveOperationalWindowAllows(capacityState, vanId, day.dateKey, start, end);
    const offReason = operational
      ? undefined
      : !capacityReady
        ? 'Capacity policy loading'
        : !vanAvailable
          ? 'Van unavailable'
          : halfDay
            ? `Weekly half-day · off after ${formatTime(halfDay.workdayEnd || '13:00')}`
            : liveCompanyClosureReason(capacityState, day.dateKey) || 'Outside operating capacity';
    const restDayOvertime = weeklyRestSlotEligible({ dateKey: day.dateKey, today: currentArubaDateKey(), start, companyOpen: day.isOpen && !liveCompanyClosureReason(capacityState, day.dateKey), vanAvailable, schedule: halfDay });
    return { start, end, restDayOvertime, segment: startMinutes < 12 * 60 ? 'am' : 'pm', operational, offReason };
  });
}

function overlapsSlot(job: CalendarDispatchJob, slot: DisplaySlot) {
  return jobOwnsCapacityStart(job, slot.start);
}

function activeJobsForSlot(jobs: CalendarDispatchJob[], slot: DisplaySlot) {
  return jobs.filter((job) => overlapsSlot(job, slot)).sort((a, b) => a.id.localeCompare(b.id));
}

function sameJobSet(left: CalendarDispatchJob[], right: CalendarDispatchJob[]) {
  return left.length === right.length && left.every((job, index) => job.id === right[index]?.id);
}

function activeSetSpan(jobs: CalendarDispatchJob[], slots: DisplaySlot[], startIndex: number) {
  const current = activeJobsForSlot(jobs, slots[startIndex]);
  let span = 1;
  for (let index = startIndex + 1; index < slots.length; index += 1) {
    if (!sameJobSet(current, activeJobsForSlot(jobs, slots[index]))) break;
    span += 1;
  }
  return span;
}

function occupancyForDay(blocks: InternalBlock[], day: OperationalDay, jobs: CalendarDispatchJob[], vans: DisplayVan[], capacityState: LiveOperationalCapacityState | null) {
  if (!day.isOpen) return { total: 0, occupied: 0, open: 0, percent: 0 };
  let total = 0;
  let occupied = 0;
  for (const van of vans) {
    for (const slot of displaySlotsForVan(day, van.id, capacityState)) {
      if (!slot.operational) continue;
      total += 1;
      if (blocks.some(b => b.date === day.dateKey && b.vanId === van.id && b.slot === slot.start) || jobs.some((job) => job.dateKey === day.dateKey && job.vanId === van.id && overlapsSlot(job, slot))) occupied += 1;
    }
  }
  if (!total) return { total: 0, occupied: 0, open: 0, percent: 0 };
  return { total, occupied, open: Math.max(0, total - occupied), percent: Math.round((occupied / total) * 100) };
}

function halfDayVansForDay(day: OperationalDay, vans: DisplayVan[], capacityState: LiveOperationalCapacityState | null) {
  if (!day.isOpen || !capacityState) return [];
  return vans
    .filter((van) => liveVanOperationallyAvailable(capacityState, van.id, day.dateKey))
    .filter((van) => Boolean(liveVanHalfDaySchedule(capacityState, van.id, day.dateKey)))
    .map((van) => van.id.replace('VAN-', 'Van '));
}

function addDays(dateKey: string, amount: number) {
  const date = new Date(`${dateKey}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

function anchorFor(jobs: CalendarDispatchJob[], vanId: string, segment: 'am' | 'pm') {
  const anchor = jobs
    .filter((job) => job.vanId === vanId)
    .filter((job) => segment === 'am' ? timeToMinutes(job.start) < 12 * 60 : timeToMinutes(job.start) >= 13 * 60)
    .sort((a, b) => timeToMinutes(a.start) - timeToMinutes(b.start))[0];
  return anchor?.sector || 'Open';
}

function readinessLabel(value: DispatchJob['readiness']) {
  return value === 'ready' ? 'Ready' : value === 'blocked' ? 'Blocked' : value === 'at_risk' ? 'At Risk' : 'Booked';
}

function slotClass(value: DispatchJob['readiness']) {
  return value === 'ready' ? styles.ready : value === 'blocked' ? styles.blocked : value === 'at_risk' ? styles.risk : styles.notChecked;
}

function jobCrossesLunch(job: CalendarDispatchJob) {
  const ownedStarts = job.capacitySlotStarts ?? [];
  return (ownedStarts.some((start) => timeToMinutes(start) < 12 * 60) && ownedStarts.some((start) => timeToMinutes(start) >= 13 * 60))
    || (timeToMinutes(job.start) < 12 * 60 && timeToMinutes(liveJobCapacityEnd(job)) > 13 * 60);
}

function bookingBadge(name?: string) {
  return <div className={styles.bookingAttribution} data-booking-attribution>
    {name ? <span tabIndex={0} title={`Booked by ${name}`}>Booked by {name}</span> : null}
  </div>;
}

export function LiveSchedulingOverview() {
  const { principal } = useAuth();
  const sessionKey = `${principal.userId}:${principal.role}:${principal.active}:${[...principal.capabilities].sort().join(',')}`;
  if (!principal.active || !principal.capabilities.has('scheduling.view')) return <p>Scheduling access is unavailable.</p>;
  return <LiveSchedulingSession key={sessionKey} />;
}

function LiveSchedulingSession() {
  const { principal, refreshPrincipal } = useAuth();
  const [selectedHistory, setSelectedHistory] = useState<SlotHistoryItem[] | null>(null);
  const history = useScheduleHistory(() => { setSelectedHistory(null); void refreshPrincipal().catch(() => undefined); });
  const [today] = useState(() => currentArubaDateKey());
  const [activeDate, setActiveDate] = useState(today);
  const [verifiedView, setVerifiedView] = useState('');
  const [blocks, setBlocks] = useState<InternalBlock[]>([]);
  const [blockTarget, setBlockTarget] = useState<{date:string; vanId:string; start:string; blockId:string; max:number; release:boolean} | null>(null);
  const [blockBusy, setBlockBusy] = useState(false);
  const [blockError, setBlockError] = useState('');
  const [appointments, setAppointments] = useState<BrowserAppointmentRecord[]>([]);
  const [projectState, setProjectState] = useState<
    | { kind: 'planning'; state: BrowserProjectsPreviewState }
    | { kind: 'scheduling'; projects: ProjectSchedulingSnapshot[] }
    | null
  >(null);
  const [capacityState, setCapacityState] = useState<LiveOperationalCapacityState | null>(null);
  const [capacityError, setCapacityError] = useState('');
  const [selectedAppointmentId, setSelectedAppointmentId] = useState('');
  const [bookingDrawer, setBookingDrawer] = useState<{ target: LiveBookingTarget; source?: BookingDocument } | null>(null);
  const bookingTarget = bookingDrawer?.target ?? null;
  const [supportTarget, setSupportTarget] = useState<AdhocSupportTarget | null>(null);
  const [afterHoursTarget, setAfterHoursTarget] = useState<AfterHoursVanTarget | null>(null);
  const [moveArmedJobId, setMoveArmedJobId] = useState('');
  const [pendingDragMove, setPendingDragMove] = useState<PendingLiveMove | null>(null);
  const [scheduleChanges, setScheduleChanges] = useState<OfficeScheduleChange[] | null>(null);
  const [moveBusy, setMoveBusy] = useState(false);
  const [moveNotice, setMoveNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [lastSyncedAt, setLastSyncedAt] = useState('');
  const [activeVanIndex, setActiveVanIndex] = useState(0);
  const clickTimerRef = useRef<number | null>(null);
  const reconcileTimerRef = useRef<number | null>(null);
  const refreshSequenceRef = useRef(0);
  const boardScrollRef = useRef<HTMLDivElement>(null);
  const vanScrollFrameRef = useRef<number | null>(null);
  const baseWeek = useMemo(() => buildOperationalWeek(activeDate), [activeDate]);
  const weekStartDate = baseWeek[0]?.dateKey ?? activeDate;
  const weekEndDate = baseWeek[6]?.dateKey ?? activeDate;
  const week = useMemo(() => baseWeek.map((day) => {
    const closureReason = liveCompanyClosureReason(capacityState, day.dateKey);
    return closureReason ? { ...day, isOpen: false, shiftLabel: closureReason } : day;
  }), [baseWeek, capacityState]);
  const canManage = principal.active && principal.capabilities.has('scheduling.manage');
  const ask = useErpDecision(`${principal.userId}:${canManage}:${activeDate}`);
  const { request: documentRequest, clear: clearDocument } = useDocumentBooking(principal.userId, principal.role, canManage);
  const invoice = documentRequest?.status === 'ready' && documentRequest.source.plan ? documentRequest.source : null;
  const invoicePlan = invoice?.plan;
  const [boardSplit, setBoardSplit] = useState<BoardSplitRequest | null>(null);
  const canView = principal.active && principal.capabilities.has('scheduling.view');
  const canScheduleProjects = principal.active && principal.capabilities.has('projects.schedule');
  const canManageProjects = principal.active && principal.capabilities.has('projects.view') && principal.capabilities.has('projects.manage');
  const projectPrincipal = `${principal.userId}:${canScheduleProjects}:${canManageProjects}`;
  const projectPrincipalRef = useRef(projectPrincipal);
  projectPrincipalRef.current = projectPrincipal;
  const projectLoadSequence = useRef(0);
  const refreshProjectLabels = useCallback(() => {
    const sequence = ++projectLoadSequence.current;
    if (!canScheduleProjects) { setProjectState(null); return; }
    const load = canManageProjects
      ? loadSharedProjects(principal.userId).then(state => ({ kind: 'planning' as const, state }))
      : loadSchedulingProjects(principal.userId).then(projects => ({ kind: 'scheduling' as const, projects }));
    void load.then(state => {
      if (projectPrincipalRef.current === projectPrincipal && sequence === projectLoadSequence.current) setProjectState(state);
    }).catch(() => {
      if (projectPrincipalRef.current === projectPrincipal && sequence === projectLoadSequence.current) setProjectState(null);
    });
  }, [canScheduleProjects, canManageProjects, principal.userId, projectPrincipal]);
  useEffect(() => {
    setProjectState(null);
    refreshProjectLabels();
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === BROWSER_PROJECTS_PREVIEW_KEY) refreshProjectLabels();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', refreshProjectLabels);
    window.addEventListener(PROJECTS_CHANGED_EVENT, refreshProjectLabels);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', refreshProjectLabels);
      window.removeEventListener(PROJECTS_CHANGED_EVENT, refreshProjectLabels);
      projectLoadSequence.current += 1;
    };
  }, [refreshProjectLabels]);
  const authScope = `${principal.userId}:${principal.active}:${[...principal.capabilities].sort().join(',')}`;
  const attributionCache = useMemo(() => createLiveSchedulingAttributionCache(), [authScope]);
  const viewKey = `${authScope}:${weekStartDate}:${weekEndDate}`;
  const capacityVerified = verifiedView === viewKey && Boolean(capacityState);
  const visibleMoveNotice = moveNotice && !capacityVerified && (error || capacityError)
    ? `${moveNotice} La agenda puede mostrar horarios anteriores. Pulsa «Refresh live» antes de continuar.`
    : moveNotice;
  const viewRef = useRef(viewKey);
  viewRef.current = viewKey;
  const mountedRef = useRef(false);
  const refreshInFlight = useRef<{ key: string; sequence: number; promise: Promise<void> } | null>(null);
  const actor = useMemo(() => ({ id: principal.userId, name: principal.displayName }), [principal.displayName, principal.userId]);
  const interactionActive = Boolean(blockTarget || blockBusy || selectedHistory || scheduleChanges) || liveSchedulingInteractionActive({
    selectedAppointmentId,
    bookingTarget,
    supportTarget,
    afterHoursTarget,
    moveArmedJobId,
    pendingDragMove,
    moveBusy,
    manualRefreshing,
  });

  const refresh = useCallback((forceCapacity = false): Promise<void> => {
    if (!canView || !mountedRef.current) return Promise.resolve();
    refreshProjectLabels();
    const inFlight = refreshInFlight.current;
    if (!forceCapacity && inFlight?.key === viewKey && inFlight.sequence === refreshSequenceRef.current) return inFlight.promise;
    const sequence = ++refreshSequenceRef.current;
    const current = () => mountedRef.current && viewRef.current === viewKey && sequence === refreshSequenceRef.current;
    if (forceCapacity) invalidateLiveSchedulingReferenceCache();
    const promise = (async () => {
    try {
      const [next, blockResult, capacityResult] = await Promise.all([
        loadLiveSchedulingAppointmentsFast({ startDate: weekStartDate, endDate: weekEndDate }),
        callOfficeBookingAuthority<{blocks: InternalBlock[]}>('list_internal_blocks', {start:weekStartDate,end:weekEndDate})
          .then(({blocks}) => {
            if (!Array.isArray(blocks)) throw new Error('Invalid internal block response');
            return {blocks, error: ''};
          })
          .catch(() => ({blocks: [], error: 'No se pudieron verificar los spots bloqueados. Actualiza la agenda.'})),
        loadLiveOperationalCapacityState({ startDate: weekStartDate, endDate: weekEndDate, force: forceCapacity })
          .then((value) => ({ value, error: '' }))
          .catch((capacityLoadError) => ({
            value: null,
            error: capacityLoadError instanceof Error ? capacityLoadError.message : 'Live operational capacity could not be loaded.',
          })),
      ]);
      if (!current()) return;
      setAppointments((items) => current() ? retainSchedulingAttribution(items, next) : items);
      setBlocks(blockResult.blocks);
      setVerifiedView(blockResult.error || capacityResult.error ? '' : viewKey);
      setCapacityState(capacityResult.value);
      setCapacityError(blockResult.error || capacityResult.error);
      setError('');
      setLastSyncedAt(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
      setLoading(false);

      void attributionCache.resolve(next.map((item) => item.id))
        .then((patches) => {
          if (current()) setAppointments((items) => current() ? applySchedulingAttribution(items, patches) : items);
        })
        .catch((attributionError) => {
          if (current() && schedulingAttributionAuthorizationLost(attributionError)) {
            attributionCache.clear();
            setAppointments((items) => current() ? items.map((item) => ({ ...item, bookedById: undefined, bookedByName: undefined, bookedBySource: undefined })) : items);
            void refreshPrincipal().catch(() => undefined);
          }
          // Booking attribution is supplemental; operational scheduling stays usable without it.
        });
    } catch (loadError) {
      if (!current()) return;
      setVerifiedView('');
      setError(loadError instanceof Error ? loadError.message : 'Live scheduling data could not be loaded.');
      setLoading(false);
    }
    })();
    refreshInFlight.current = { key: viewKey, sequence, promise };
    void promise.finally(() => { if (refreshInFlight.current?.promise === promise) refreshInFlight.current = null; });
    return promise;
  }, [attributionCache, canView, refreshPrincipal, refreshProjectLabels, viewKey, weekEndDate, weekStartDate]);

  const refreshNow = useCallback(async () => {
    if (interactionActive) return;
    setManualRefreshing(true);
    void history.refresh(true);
    try {
      await refresh(true);
    } finally {
      setManualRefreshing(false);
    }
  }, [interactionActive, refresh, history.refresh]);

  useEffect(() => {
    mountedRef.current = true;
    invalidateLiveSchedulingReferenceCache();
    setAppointments([]);
    setBlocks([]);
    setVerifiedView('');
    setBlockTarget(null);
    setBlockError('');
    setCapacityState(null);
    setSelectedAppointmentId('');
    setBookingDrawer(null);
    setSupportTarget(null);
    setAfterHoursTarget(null);
    setPendingDragMove(null);
    setMoveArmedJobId('');
    return () => {
      mountedRef.current = false;
      refreshSequenceRef.current += 1;
      attributionCache.clear();
      invalidateLiveSchedulingReferenceCache();
    };
  }, [attributionCache]);

  useEffect(() => {
    void refresh(true);
    return () => { refreshSequenceRef.current += 1; };
  }, [refresh]);

  useEffect(() => {
    if (interactionActive) return;
    const interval = window.setInterval(() => void refresh(), 15_000);
    const onFocus = () => void refresh(true);
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, [interactionActive, refresh]);

  useEffect(() => () => {
    if (clickTimerRef.current) window.clearTimeout(clickTimerRef.current);
    if (reconcileTimerRef.current) window.clearTimeout(reconcileTimerRef.current);
    if (vanScrollFrameRef.current) window.cancelAnimationFrame(vanScrollFrameRef.current);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || moveBusy || event.defaultPrevented) return;
      // Booking owns its focus, pending writes and nested-editor dismissal.
      if (document.querySelector('[data-booking-modal]')) return;
      if (supportTarget) {
        setSupportTarget(null);
        return;
      }
      if (afterHoursTarget) {
        setAfterHoursTarget(null);
        return;
      }
      if (bookingTarget) {
        setBookingDrawer(null);
        return;
      }
      if (pendingDragMove) {
        setPendingDragMove(null);
        setMoveNotice('Move cancelled. Nothing was changed.');
        return;
      }
      if (moveArmedJobId) {
        setMoveArmedJobId('');
        setMoveNotice('Move mode cancelled.');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [afterHoursTarget, bookingTarget, moveArmedJobId, moveBusy, pendingDragMove, supportTarget]);

  const jobs = useMemo(() => appointments.flatMap(appointmentAssignments), [appointments]);
  const allVans = useMemo<DisplayVan[]>(() => {
    if (!capacityState) return [];
    return [...capacityState.vans.values()]
      .sort((left, right) => left.id.localeCompare(right.id, undefined, { numeric: true }))
      .map((van) => ({ id: van.id, name: van.id.replace(/^VAN-(\d+)$/, 'Van $1'), active: van.active }));
  }, [capacityState]);
  const vans = useMemo(() => allVans.filter((van) => liveVanOperationallyAvailable(capacityState, van.id, activeDate)), [allVans, capacityState, activeDate]);
  useEffect(() => {
    setActiveVanIndex((current) => Math.min(current, Math.max(0, vans.length - 1)));
  }, [vans.length]);
  const canonicalVanIds = useMemo(() => new Set(allVans.map((van) => van.id)), [allVans]);
  const unresolvedJobs = useMemo(() => capacityState ? jobs.filter((job) => !canonicalVanIds.has(job.vanId)) : [], [capacityState, canonicalVanIds, jobs]);
  const projectLabels = useMemo(() => new Map(appointments.map((appointment) => [
    appointment.id, !canScheduleProjects || !projectState ? undefined
      : projectState.kind === 'planning'
        ? schedulingProjectLabel(appointment, projectState.state)
        : schedulingProjectLabelFromSnapshots(appointment, projectState.projects),
  ])), [appointments, canScheduleProjects, projectState]);
  // Older Project links may predate projectId on the work order. Keep known
  // Project assignments out of exchanges even before the authority rechecks.
  const moveAppointments = useMemo(() => appointments.map(record => projectLabels.get(record.id)
    ? { ...record, requiresCoordinatedMove: true } : record), [appointments, projectLabels]);
  const jobLinks = useMemo(() => {
    const result = new Map<string, JobLink>();
    for (const appointment of moveAppointments) {
      for (const assignment of appointment.assignments) result.set(assignment.id, { appointmentId: appointment.id, appointment, project: projectLabels.get(appointment.id) });
    }
    return result;
  }, [moveAppointments, projectLabels]);
  const weekSummaries = useMemo(
    () => Object.fromEntries(week.map((day) => [day.dateKey, occupancyForDay(blocks, day, jobs, allVans, capacityState)])),
    [blocks, capacityState, jobs, allVans, week],
  );
  const activeDay = week.find((day) => day.dateKey === activeDate) ?? week[0];
  const dayBlockKeys = useMemo(() => new Set(blocks
    .filter(block => block.date === activeDate)
    .map(block => liveMoveTargetKey(block.vanId, block.slot))), [blocks, activeDate]);
  const activeJobs = useMemo(() => jobs.filter((job) => job.dateKey === activeDate), [jobs, activeDate]);
  // Use the same dated lanes, ownership (including lunch), holds and blocks
  // as the board. A shown start is a suggestion, never a reservation.
  const invoiceDays = useMemo(() => {
    if (!invoicePlan || !capacityVerified || !capacityState || unresolvedJobs.length) return null;
    const currentDay = currentArubaDateKey();
    const clock = arubaClock();
    return week.map(day => invoiceDay(invoicePlan, day.dateKey, allVans.map(van => {
      const occupied = jobs.filter(job => job.dateKey === day.dateKey && job.vanId === van.id);
      const blocked = new Set(blocks.filter(b => b.date === day.dateKey && b.vanId === van.id).map(b => b.slot));
      const slots = displaySlotsForVan(day, van.id, capacityState).map(slot => ({
        ...slot, free: slot.operational && !blocked.has(slot.start) && !occupied.some(job => overlapsSlot(job, slot)),
      }));
      return { vanId: van.id, vanName: van.name, slots,
        technicianIds: liveVanCrew(capacityState, van.id, day.dateKey).technicianIds };
    }), currentDay, clock));
  }, [invoicePlan, capacityVerified, capacityState, unresolvedJobs, week, allVans, jobs, blocks]);
  const invoiceToday = invoiceDays?.find(day => day.dateKey === activeDate);
  function reviewInvoiceStart(option: InvoiceStart) {
    if (!invoice || !canManage || !capacityVerified || interactionActive || !invoiceToday ||
        option.dateKey !== activeDate) return;
    const choices = option.invoiceSupport
      ? invoiceToday.supportByStart.get(startKey(option.vanId, option.start)) : invoiceToday.solo;
    if (!choices?.some(choice => choice === option)) return;
    setBoardSplit(null);
    const now = currentArubaDateKey();
    if (activeDate < now || (activeDate === now && option.start + ':00' < arubaClock())) {
      setMoveNotice('This start time has passed. Select a later time.');
      void refresh(true);
      return;
    }
    setMoveNotice('');
    setBookingDrawer({ target: option, source: invoice });
  }

  // Removing an unavailable lane must never make its existing bookings inaccessible.
  const unavailableVanJobs = activeJobs.filter((job) => !vans.some((van) => van.id === job.vanId));
  const unavailableVanBlocks = blocks.filter(b => b.date === activeDate && !vans.some(van => van.id === b.vanId));
  const activeOccupancy = occupancyForDay(blocks, activeDay, jobs, vans, capacityState);
  const confirmed = appointments.filter((appointment) => appointment.dateKey === activeDate && appointment.status === 'confirmed').length;
  const temporaryHolds = appointments.filter((appointment) => appointment.dateKey === activeDate && appointment.status === 'temporary_hold').length;
  const selectedAppointment = appointments.find((appointment) => appointment.id === selectedAppointmentId) ?? null;
  const activeConflictSlots = vans.reduce((total, van) => {
    const vanJobs = activeJobs.filter((job) => job.vanId === van.id);
    return total + displaySlotsForVan(activeDay, van.id, capacityState).filter((slot) => activeJobsForSlot(vanJobs, slot).length > 1).length;
  }, 0);
  const outsideCapacityJobs = activeJobs.filter((job) => {
    if (job.scheduledOvertime && activeDay.isOpen && !liveCompanyClosureReason(capacityState, activeDay.dateKey)
      && liveVanOperationallyAvailable(capacityState, job.vanId, activeDay.dateKey)) return false;
    const slots = displaySlotsForVan(activeDay, job.vanId, capacityState);
    return slots.some((slot) => !slot.operational && overlapsSlot(job, slot));
  });
  const armedLink = moveArmedJobId ? jobLinks.get(moveArmedJobId) : undefined;
  const dragCandidates = useMemo(
    () => liveDragMoveCandidates(activeDay, armedLink?.appointment, activeJobs, capacityState, dayBlockKeys),
    [activeDay, activeJobs, armedLink?.appointment, dayBlockKeys, capacityState],
  );
  const swapCandidates = useMemo(
    () => liveSwapCandidates(activeDay, armedLink?.appointment, moveAppointments, activeJobs, capacityState, dayBlockKeys),
    [activeDay, armedLink?.appointment, moveAppointments, activeJobs, capacityState, dayBlockKeys],
  );
  const dragCandidateMap = useMemo(
    () => new Map(dragCandidates.map((slot) => [liveMoveTargetKey(slot.vanId, slot.start), slot])),
    [dragCandidates],
  );
  const validDropTargets = useMemo(() => new Set(dragCandidateMap.keys()), [dragCandidateMap]);
  const overtimeDropTargets = useMemo(() => new Set(dragCandidates.filter((slot) => slot.possibleOvertime).map((slot) => liveMoveTargetKey(slot.vanId, slot.start))), [dragCandidates]);
  const moveRequestInFlight = useRef(false);

  const vanLanes = () => Array.from(boardScrollRef.current?.querySelectorAll<HTMLElement>('[data-van-lane]') ?? []);

  const scrollToVan = (requestedIndex: number) => {
    const scroller = boardScrollRef.current;
    const lanes = vanLanes();
    if (!scroller || !lanes.length) return;
    const nextIndex = Math.max(0, Math.min(requestedIndex, lanes.length - 1));
    const lane = lanes[nextIndex];
    scroller.scrollTo({ left: lane.offsetLeft, behavior: 'smooth' });
  };

  const syncActiveVanFromScroll = () => {
    const scroller = boardScrollRef.current;
    if (!scroller) return;
    if (vanScrollFrameRef.current) window.cancelAnimationFrame(vanScrollFrameRef.current);
    vanScrollFrameRef.current = window.requestAnimationFrame(() => {
      const lanes = vanLanes();
      if (!lanes.length) {
        vanScrollFrameRef.current = null;
        return;
      }
      const closestIndex = lanes.reduce((closest, lane, index) => (
        Math.abs(lane.offsetLeft - scroller.scrollLeft) < Math.abs(lanes[closest].offsetLeft - scroller.scrollLeft)
          ? index
          : closest
      ), 0);
      setActiveVanIndex(closestIndex);
      vanScrollFrameRef.current = null;
    });
  };

  const openJob = (jobId: string) => {
    const link = jobLinks.get(jobId);
    if (link) { if (!invoice) clearDocument(); setSelectedAppointmentId(link.appointmentId); }
  };

  const scheduleOpenJob = (jobId: string) => {
    if (interactionActive) return;
    if (clickTimerRef.current) window.clearTimeout(clickTimerRef.current);
    clickTimerRef.current = window.setTimeout(() => {
      openJob(jobId);
      clickTimerRef.current = null;
    }, 220);
  };

  const openCreateAppointment = async (vanId: string, start: string, end: string, restDayOvertime = false) => {
    if (moveArmedJobId || pendingDragMove || moveBusy || supportTarget) return;
    if (!canManage) {
      setMoveNotice('Your account does not have permission to create appointments.');
      return;
    }
    if (!capacityVerified) {
      setMoveNotice(`Live capacity is not ready${capacityError ? `: ${capacityError}` : '.'} Refresh the agenda before creating an appointment.`);
      return;
    }
    const van = vans.find((item) => item.id === vanId);
    if (!van) return;
    setSelectedAppointmentId('');
    setMoveNotice('');
    if (invoice) {
      const candidate = invoiceToday?.solo.find(option => option.vanId === vanId && option.start === start);
      if (candidate && !restDayOvertime) reviewInvoiceStart(candidate);
      else if (!restDayOvertime && !interactionActive && invoiceToday?.supportByStart.has(startKey(vanId, start))) {
        setBoardSplit({ dateKey: activeDate, vanId, start });
      } else setMoveNotice('Not enough consecutive spots for this invoice. Choose a full block or find two vans.');
      return;
    }
    if (restDayOvertime && !await ask(`${van.name} tiene libre en este horario. Cualquier trabajo agendado en este bloque será considerado overtime.\n\n¿Deseas continuar?`)) return;
    if (documentRequest && documentRequest.status !== 'ready') return;
    setBookingDrawer({
      target: { dateKey: activeDay.dateKey, vanId, vanName: van.name, start, end, restDayOvertime },
      source: documentRequest?.source,
    });
    clearDocument();
  };

  const openSupportAssignment = (vanId: string, start: string, end: string) => {
    if (moveArmedJobId || pendingDragMove || moveBusy || supportTarget) return;
    if (!canManage) {
      setMoveNotice('Your account does not have permission to assign operational support.');
      return;
    }
    if (!capacityVerified) {
      setMoveNotice(`Live capacity is not ready${capacityError ? `: ${capacityError}` : '.'} Refresh the agenda before assigning support.`);
      return;
    }
    if (!canPlanCoworkerSupport(activeDay.dateKey)) {
      setMoveNotice('Choose a valid date to assign coworker support.');
      return;
    }
    const van = vans.find((item) => item.id === vanId);
    if (!van) return;
    setSelectedAppointmentId('');
    setMoveNotice('');
    const vanJobs = activeJobs.filter(job => job.vanId === vanId);
    const durationOptions = consecutiveSupportOptions(
      displaySlotsForVan(activeDay, vanId, capacityState, activeJobs).map(slot => ({
        ...slot, occupied: dayBlockKeys.has(liveMoveTargetKey(vanId, slot.start)) || activeJobsForSlot(vanJobs, slot).length > 0,
      })), start,
    );
    if (!durationOptions.length) {
      setMoveNotice('This support slot is no longer available. Refresh the agenda.');
      return;
    }
    clearDocument();
    setBookingDrawer(current => current ?? { target: { dateKey: activeDay.dateKey, vanId, vanName: van.name, start, end } });
    setSupportTarget({ dateKey: activeDay.dateKey, vanId, vanName: van.name, start, end, durationOptions });
  };

  const openAfterHours = (van: DisplayVan) => {
    if (interactionActive || !capacityVerified) return;
    if (!canManage) {
      setMoveNotice('Your account does not have permission to create after-hours jobs.');
      return;
    }
    if (!canPlanAfterHours(activeDay.dateKey, today)) {
      setMoveNotice('Choose today or a future date for an after-hours emergency.');
      return;
    }
    setSelectedAppointmentId('');
    setMoveNotice('');
    clearDocument();
    setAfterHoursTarget(afterHoursTargetForVan(activeDay.dateKey, van));
  };

  const handleCreatedBooking = (booking: LiveCreatedBooking) => {
    if (invoice) clearDocument();
    setBookingDrawer(null);
    setSelectedAppointmentId('');
    const customer = booking.customer.name || booking.customer.company || 'customer';
    const van = booking.option.assignments[0]?.vanName || booking.option.assignments[0]?.vanId || bookingTarget?.vanName || 'van';
    const project = booking.project ? ` · ${booking.project.projectNumber} ${booking.project.name}` : '';
    const projectSync = booking.project?.syncStatus === 'pending' ? ' The appointment is saved, but the Projects preview link needs review.' : '';
    setMoveNotice(booking.status === 'temporary_hold'
      ? `Temporary hold ${booking.appointmentId} reserved for ${customer} · ${van} · ${formatTime(booking.option.time)}${project}. Capacity is blocked; no customer confirmation or reminder was sent.${projectSync}`
      : `Appointment ${booking.appointmentId} confirmed for ${customer} · ${van} · ${formatTime(booking.option.time)}${project}.${projectSync}`);
    void refresh();
  };

  const handleAvailabilityConflict = useCallback(() => refresh(true), [refresh]);

  const handleCreatedAfterHours = (booking: LiveCreatedBooking) => {
    const target = afterHoursTarget;
    setAfterHoursTarget(null);
    setSelectedAppointmentId('');
    const customer = booking.customer.name || booking.customer.company || 'customer';
    const van = target?.vanName || booking.option.assignments[0]?.vanName || booking.option.assignments[0]?.vanId || 'van';
    setMoveNotice(`After-hours appointment ${booking.appointmentId} confirmed for ${customer} · ${van} · ${formatTime(booking.option.time)}. The Work Order remains open until real field completion.`);
    void refresh();
  };

  const handleCreatedSupport = async (result: OfficeAdhocSupportResult, appointment: BrowserAppointmentRecord) => {
    const target = supportTarget;
    setSupportTarget(null);
    setBookingDrawer(null);
    setSelectedAppointmentId('');
    setMoveNotice(result.supportWorkOrder.backdated === true && target
      ? `${target.vanName} support was recorded for ${target.dateKey} at ${formatTime(target.start)}. The original work remains unchanged. No customer or technician alerts were sent.`
      : target ? `${target.vanName} was assigned to support ${appointment.customer} at ${formatTime(target.start)}. The primary appointment remains unchanged. Support is included in the Van schedule; immediate internal alerts apply to same-day changes.`
      : `Operational support ${result.supportWorkOrderId} was assigned to ${appointment.customer}.`);
    await refresh();
  };

  const armMove = (jobId: string) => {
    if (moveBusy || pendingDragMove || bookingTarget || supportTarget) return;
    if (clickTimerRef.current) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }
    if (!canManage) {
      setMoveNotice('Your account does not have permission to move appointments.');
      return;
    }
    if (!capacityVerified) {
      setMoveNotice(`Live van capacity is not ready${capacityError ? `: ${capacityError}` : '.'} Refresh the agenda before moving an appointment.`);
      return;
    }
    if (moveArmedJobId === jobId) {
      setMoveArmedJobId('');
      setMoveNotice('Move mode cancelled.');
      return;
    }
    const link = jobLinks.get(jobId);
    if (!link) return;
    if (link.appointment.assignments.length !== 1) {
      setMoveNotice('This booking uses multiple vans. Use the appointment panel → Reschedule so Booking Authority can coordinate all linked capacity safely.');
      setSelectedAppointmentId(link.appointmentId);
      return;
    }
    const candidates = liveDragMoveCandidates(activeDay, link.appointment, activeJobs, capacityState, dayBlockKeys);
    const swaps = liveSwapCandidates(activeDay, link.appointment, moveAppointments, activeJobs, capacityState, dayBlockKeys);
    if (!candidates.length && !swaps.size) {
      setMoveNotice(`No hay cupos ni intercambios compatibles para ${link.appointment.customer} en esta fecha. Puedes revisar la cita en sus detalles.`);
      return;
    }
    refreshSequenceRef.current += 1;
    setSelectedAppointmentId('');
    setMoveArmedJobId(jobId);
    setMoveNotice([
      `${link.appointment.customer} · Arrastra la cita o selecciona un destino resaltado.`,
      swaps.size && 'Intercambiar conserva la duración y el estado de ambas citas.',
      candidates.some(slot => slot.possibleOvertime) && 'Los cupos ámbar requieren aceptar el posible overtime.',
    ].filter(Boolean).join(' '));
  };

  const dropMove = async (targetVanId: string, targetStart: string, swapJobId?: string) => {
    if (!moveArmedJobId || moveBusy || pendingDragMove || moveRequestInFlight.current) return;
    const movingJobId = moveArmedJobId;
    const link = jobLinks.get(movingJobId);
    const currentJob = jobs.find((job) => job.id === movingJobId);
    const target = swapJobId ? jobLinks.get(swapJobId)?.appointment : undefined;
    const expectedSource = link && liveMoveSource(link.appointment);
    const second = target && liveMoveSource(target);
    const candidate = swapJobId ? swapCandidates.get(swapJobId) : dragCandidateMap.get(liveMoveTargetKey(targetVanId, targetStart));
    if (!link || !currentJob || !expectedSource || !candidate || (swapJobId && !second)
      || candidate.vanId !== targetVanId || candidate.start !== targetStart || !capacityVerified || !canManage) {
      setMoveArmedJobId('');
      setMoveNotice('That destination is not valid for the complete appointment. Nothing was changed.');
      return;
    }
    const appointment = link.appointment;

    setMoveArmedJobId('');
    setMoveNotice('');
    const pending: PendingLiveMove = {
      appointmentId: appointment.id,
      assignmentId: currentJob.id,
      expectedSource,
      temporaryHold: appointment.status === 'temporary_hold',
      ...(target && second ? { swap: {
        second, customer: target.customer, date: appointment.dateKey, sectors: [appointment.sector, target.sector],
        checkCrews: expectedSource.vanId !== second.vanId && expectedSource.status !== second.status,
      } } : {}),
      customer: appointment.customer,
      scope: 'primary',
      fromVanId: currentJob.vanId,
      fromStart: currentJob.start,
      fromEnd: currentJob.end,
      targetVanId,
      targetStart,
      targetEnd: candidate.end,
      customerNotificationRecommended: currentJob.start !== targetStart && (appointment.status === 'confirmed' || second?.status === 'confirmed'),
      candidate,
      requestId: createOfficeLifecycleRequestId(target ? 'swap' : 'drag-move'),
    };
    if (candidate.possibleOvertime) {
      moveRequestInFlight.current = true;
      setMoveBusy(true);
      setMoveNotice('Validando cupos y finalización estimada…');
      try {
        const result = await prepareOfficeAppointmentMove({ appointmentId: appointment.id, requestId: pending.requestId, requestedDate: appointment.dateKey, requestedTime: targetStart, requiredVanId: targetVanId, reason: 'Drag-and-drop operational move' });
        pending.overtime = result.proposal;
        pending.targetEnd = result.proposal.estimatedEnd;
      } catch (cause) {
        setMoveNotice(`${cause instanceof Error ? cause.message : 'No se pudo validar el destino.'} No se ha modificado la cita.`);
        return;
      } finally {
        moveRequestInFlight.current = false;
        setMoveBusy(false);
      }
    }
    setMoveNotice('');
    setPendingDragMove(pending);
  };

  const cancelPendingMove = () => {
    if (moveBusy) return;
    setPendingDragMove(null);
    setMoveNotice(pendingDragMove?.swap ? 'Intercambio cancelado. Ambas citas siguen en su lugar.' : 'Move cancelled. Nothing was changed.');
  };

  const offerChangeNotice = (changes: OfficeScheduleChange[] | undefined, ids: string[]) => {
    if (!changes?.length || !canManage || !mountedRef.current) return;
    const matches = ids.flatMap(id => changes.filter(change => change.appointmentId === id && change.changeId).slice(0, 1));
    if (matches.length) setScheduleChanges(matches);
  };

  const confirmPendingMove = async () => {
    const pending = pendingDragMove;
    if (!pending || moveBusy || moveRequestInFlight.current) return;
    const appointment = appointments.find((item) => item.id === pending.appointmentId);
    const currentJob = appointment?.assignments.find((assignment) => assignment.id === pending.assignmentId) ?? appointment?.assignments[0];
    if (!appointment || !currentJob || !capacityVerified || !canManage) {
      setPendingDragMove(null);
      setMoveNotice('The appointment changed before the move could be saved. Nothing was changed. Refresh the agenda and try again.');
      return;
    }

    moveRequestInFlight.current = true;
    setMoveBusy(true);
    setMoveNotice(pending.swap ? 'Guardando el intercambio de citas…' : `Moving ${appointment.customer} to ${pending.targetVanId.replace('VAN-', 'Van ')} at ${formatTime(pending.targetStart)}…`);
    refreshSequenceRef.current += 1;
    if (reconcileTimerRef.current) window.clearTimeout(reconcileTimerRef.current);

    try {
      if (pending.swap) {
        const result = await swapOfficeAppointments({
          requestId: pending.requestId,
          requestedDate: pending.swap.date,
          first: pending.expectedSource,
          second: pending.swap.second,
          confirmed: true,
        });
        if (!result.success || !result.appointmentIds?.includes(appointment.id) || !result.appointmentIds.includes(pending.swap.second.appointmentId)) {
          throw new Error('No se pudo verificar el intercambio.');
        }
        setPendingDragMove(null);
        void history.refresh(true);
        await refresh(true);
        setMoveNotice([
          'Citas intercambiadas.',
          !result.scheduleChanges?.length && result.customerNotificationRecommended && 'Revisa el nuevo horario con los clientes que ya confirmaron.',
          pending.swap.checkCrews && 'Verifica la agenda con ambos equipos.',
        ].filter(Boolean).join(' '));
        if (pending.fromStart !== pending.targetStart) offerChangeNotice(result.scheduleChanges, [appointment.id, pending.swap.second.appointmentId]);
        return;
      }
      const result = await moveOfficeAppointment({
        appointmentId: appointment.id,
        expectedSource: pending.expectedSource,
        requestId: pending.requestId,
        requestedDate: appointment.dateKey,
        requestedTime: pending.targetStart,
        requiredVanId: pending.targetVanId,
        reason: 'Drag-and-drop operational move',
        note: `${currentJob.vanId} ${currentJob.start} → ${pending.targetVanId} ${pending.targetStart}`,
        ...(pending.overtime ? { overtimeConsent: { accepted: true as const, confirmationToken: pending.overtime.confirmationToken } } : {}),
      });

      if (pending.temporaryHold) {
        if (!result.success || result.appointmentId !== appointment.id) throw new Error('No se pudo verificar el cambio de reserva.');
        setPendingDragMove(null);
        void history.refresh(true);
        await refresh(true);
        setMoveNotice('Reserva temporal movida. Sigue pendiente de confirmación.');
        if (pending.fromStart !== pending.targetStart) offerChangeNotice(result.scheduleChanges, [appointment.id]);
        return;
      }

      const committedSlot: CandidateSlot = {
        ...pending.candidate,
        vanId: pending.targetVanId,
        start: pending.targetStart,
        end: pending.targetEnd,
        segment: timeToMinutes(pending.targetStart) < 12 * 60 ? 'am' : 'pm',
        requiresSupportVan: false,
        supportVanId: undefined,
        supportStart: undefined,
        supportEnd: undefined,
        supportSegment: undefined,
        primaryUnits: appointment.totalQuantity,
      };
      const projected = projectCommittedLiveMove({
        appointment,
        slot: committedSlot,
        dateKey: appointment.dateKey,
        actor,
      });
      // A local projection's clock is not the persisted work order revision.
      projected.record.updatedAt = typeof result.appointment?.updatedAtIso === 'string' ? result.appointment.updatedAtIso : undefined;
      if (pending.overtime) projected.record.assignments = projected.record.assignments.map((job) => ({ ...job, possibleOvertime: true, capacityEnd: pending.overtime!.capacityEnd, scheduledOvertime: pending.overtime!.kind === 'weekly_rest_overtime', scheduledOvertimeKind: pending.overtime!.kind }));

      refreshSequenceRef.current += 1;
      setAppointments((items) => items.map((item) => item.id === appointment.id ? projected.record : item));
      setPendingDragMove(null);
      setError('');
      void history.refresh(true);
      setLastSyncedAt(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
      if (pending.fromStart !== pending.targetStart && result.scheduleChanges?.length) {
        setMoveNotice(`Cita movida a las ${formatTime(pending.targetStart)}.`);
        offerChangeNotice(result.scheduleChanges, [appointment.id]);
      } else setMoveNotice(result.customerNotificationRecommended || pending.customerNotificationRecommended
        ? `Appointment moved to ${pending.targetVanId.replace('VAN-', 'Van ')} at ${formatTime(pending.targetStart)}. Customer follow-up is recommended because the promised time changed.`
        : `Appointment reassigned immediately to ${pending.targetVanId.replace('VAN-', 'Van ')} at ${formatTime(pending.targetStart)}.`);

      reconcileTimerRef.current = window.setTimeout(() => {
        reconcileTimerRef.current = null;
        void refresh();
      }, 350);
    } catch (cause) {
      setPendingDragMove(null);
      void history.refresh(true);
      setMoveNotice(`${cause instanceof Error ? cause.message : 'No se pudo verificar el cambio.'} Actualizando la agenda para comprobar el resultado.`);
      await refresh(true);
    } finally {
      moveRequestInFlight.current = false;
      setMoveBusy(false);
    }
  };

  return (
    <section className={`${styles.page} ${laneStyles.mobileSchedule}`} data-live-schedule>
      <header className={styles.pageHeader}>
        <div>
          <CalendarDays aria-hidden size={41} />
          <span className={styles.eyebrow}>Operations · Aruba · Live</span>
          <h1>Scheduling &amp; Dispatch</h1>
          <p>Live Booking Authority schedule. Confirmed appointments, temporary holds and canonical operating capacity are read from Firestore; browser-only demo scheduling is not mixed into this view.</p>
        </div>
        <div className={styles.pageActions}>
          <button type="button" className={styles.secondary} onClick={() => void refreshNow()} disabled={loading || interactionActive}>
            {manualRefreshing ? '↻ Refreshing…' : '↻ Refresh live'}
          </button>
          <span style={{ color: error ? 'var(--danger)' : 'var(--muted)', fontSize: 7.5, fontWeight: 800, whiteSpace: 'nowrap' }}>
            {error ? 'Sync error' : manualRefreshing ? 'Syncing now…' : loading ? 'Syncing…' : lastSyncedAt ? `Synced ${lastSyncedAt}` : 'Live'}
          </span>
        </div>
      </header>

      {invoice && invoicePlan && !bookingDrawer && !selectedAppointmentId && <InvoiceVisitPlanner
        key={invoicePlan.id} source={invoice} plan={invoicePlan} activeDate={activeDate}
        days={invoiceDays} nextWeek={addDays(weekEndDate, 1)} today={currentArubaDateKey()}
        error={Boolean(error || capacityError || unresolvedJobs.length)} busy={interactionActive}
        onDate={setActiveDate} onChoose={reviewInvoiceStart} onCancel={clearDocument} onRetry={() => void refreshNow()} />}
      {invoice && invoicePlan && boardSplit && <InvoiceBoardSupport
        number={invoice.number} plan={invoicePlan} request={boardSplit} day={invoiceToday}
        busy={interactionActive || !canManage || !capacityVerified}
        onChoose={reviewInvoiceStart} onBack={() => setBoardSplit(null)} />}
      {documentRequest && !invoice && <div role="status" className={styles.notice}>
        <span>{documentRequest.status === 'loading' ? 'Checking document…'
          : documentRequest.status === 'unavailable' ? documentRequest.message || 'Could not verify this document. Reopen it to schedule, or cancel to book without it.'
          : <><strong>{documentRequest.source.number}</strong> · Choose a date and van, then select BOOK. Check for an existing visit before you confirm.</>}</span>
        <button type="button" onClick={clearDocument}>Cancel</button>
      </div>}
      {error ? <div className={styles.notice}><span>Live sync error: {error}</span></div> : null}
      {capacityError ? <div className={styles.notice}><span>Canonical operating-capacity policy could not be loaded: {capacityError}. Appointment data remains visible, but scheduling changes are disabled until capacity refresh succeeds.</span></div> : null}
      {visibleMoveNotice ? <div role="status" className={styles.notice}><span>{visibleMoveNotice}</span>{moveArmedJobId && !moveBusy ? <button type="button" onClick={() => { setMoveArmedJobId(''); setMoveNotice('Move mode cancelled.'); }}>×</button> : null}</div> : null}
      {unresolvedJobs.length ? <div className={styles.notice}><span>Data integrity attention: {unresolvedJobs.length} assignment{unresolvedJobs.length === 1 ? '' : 's'} reference a van that cannot be resolved to the canonical fleet. They are not converted into fake extra lanes.</span></div> : null}
      {unavailableVanJobs.length ? <div className={styles.notice} data-unavailable-van-jobs>
        <span>Bookings without available Van lanes · review or reassign:</span>
        {unavailableVanJobs.map((job) => <button key={job.id} type="button" onClick={() => setSelectedAppointmentId(jobLinks.get(job.id)?.appointmentId ?? '')}>
          {job.vanId.replace('VAN-', 'Van ')} · {formatTime(job.start)} · {job.customer}
        </button>)}
      </div> : null}
      {capacityVerified && unavailableVanBlocks.length > 0 && <div className={styles.notice}>
        <span>Bloqueos en vans fuera de servicio</span>
        {unavailableVanBlocks.map(b => <button key={b.vanId + b.slot} type="button" disabled={!canManage || interactionActive} onClick={() => {
          setBlockError('');
          setBlockTarget({ date: b.date, vanId: b.vanId, start: b.slot, max: 1, blockId: b.blockId, release: true });
        }}>{b.vanId} · {formatTime(b.slot)} · {b.reason} · Liberar bloqueo</button>)}
      </div>}
      {activeConflictSlots ? <div className={styles.notice}><span>Capacity integrity attention: {activeConflictSlots} occupied slot{activeConflictSlots === 1 ? '' : 's'} contain overlapping appointments after duplicate fleet records were collapsed to their canonical physical Vans. Both appointments remain visible below so they can be reviewed and rescheduled safely.</span></div> : null}
      {outsideCapacityJobs.length ? <div className={styles.notice}><span>Operating-calendar attention: {outsideCapacityJobs.length} appointment{outsideCapacityJobs.length === 1 ? '' : 's'} currently extend into capacity that is closed by the canonical van/company calendar. They remain visible for correction but are not counted as open capacity.</span></div> : null}

      <div className={styles.toolbar} data-schedule-toolbar>
        <div className={styles.dayNav}>
          <button type="button" onClick={() => setActiveDate(addDays(activeDate, -7))} disabled={interactionActive}>‹</button>
          <div><strong>{week[0]?.shortDate} – {week[6]?.shortDate}</strong><span>Navigate the live operational week</span></div>
          <button type="button" onClick={() => setActiveDate(addDays(activeDate, 7))} disabled={interactionActive}>›</button>
        </div>
        <div className={styles.dayNav}>
          <button type="button" onClick={() => setActiveDate(today)} disabled={interactionActive} style={{ width: 'auto', padding: '0 10px' }}>Today</button>
        </div>
      </div>

      <div className={styles.weekStrip} data-schedule-week>
        {week.map((day) => {
          const summary = weekSummaries[day.dateKey];
          const halfDayVans = halfDayVansForDay(day, allVans, capacityState);
          return (
            <button key={day.dateKey} type="button" data-schedule-day aria-pressed={day.dateKey === activeDate} className={`${styles.dayCard} ${day.dateKey === activeDate ? styles.dayActive : ''} ${day.isToday ? styles.today : ''}`} disabled={!day.isOpen || interactionActive || (!!invoice && day.dateKey < currentArubaDateKey())} onClick={() => setActiveDate(day.dateKey)}>
              <div><span>{day.weekday}</span><strong>{day.shortDate}</strong>{day.isToday ? <b>Today</b> : null}</div>
              <small>{day.shiftLabel}{halfDayVans.length ? ` · ${halfDayVans.join(', ')} PM off` : ''}</small>
              <i><em style={{ width: `${summary?.percent ?? 0}%` }} /></i>
              <p>{day.isOpen ? !capacityVerified ? 'Disponibilidad pendiente' : `${summary?.occupied ?? 0}/${summary?.total ?? 0} capacity spots filled · ${summary?.open ?? 0} open` : 'Operationally closed'}</p>
            </button>
          );
        })}
      </div>

      <div className={styles.metrics} data-schedule-metrics>
        <article><CalendarCheck aria-hidden size={36} /><span>Confirmed</span><strong>{confirmed}</strong><small>{activeDay.shortDate}</small></article>
        <article><span>Data source</span><strong className={styles.metricGood}>LIVE</strong><small>Booking Authority + canonical capacity</small></article>
        <article><span>Temporary holds</span><strong style={{ color: 'var(--warning, #b45309)' }}>{temporaryHolds}</strong><small>Canonical capacity reserved · customer not confirmed</small></article>
        <article><Clock3 aria-hidden size={36} /><span>Open spots</span><strong className={styles.metricGood}>{capacityVerified ? activeOccupancy.open : '—'}</strong><small>{capacityVerified ? `${activeOccupancy.occupied}/${activeOccupancy.total} operating spots occupied` : 'Disponibilidad pendiente'}</small><i style={{ width: `${activeOccupancy.percent}%` }} />{activeJobs.some((job) => job.possibleOvertime) ? <small style={{ color: 'var(--warning)' }}>{activeJobs.filter((job) => job.possibleOvertime).length} trabajo(s) con overtime programado</small> : null}</article>
      </div>

      <div className={styles.board} data-schedule-board>
        <header className={styles.boardHeader} data-schedule-board-header>
          <div>
            <strong><Truck aria-hidden size={16} /> Live Van Schedule</strong>
            <span>{activeDay.weekday} {activeDay.shortDate} · Clic para ver detalles · Doble clic en una cita o reserva temporal para moverla o intercambiarla</span>
            {visibleMoveNotice ? <span style={{ marginTop: 3, fontWeight: 700 }}>{visibleMoveNotice}</span> : null}
          </div>
          <b>{moveBusy ? 'SAVING MOVE…' : moveArmedJobId ? `${validDropTargets.size + swapCandidates.size} VALID TARGETS` : capacityVerified ? `${activeOccupancy.open} OPEN SPOTS` : 'Disponibilidad pendiente'}</b>
        </header>
        <div className={styles.notice} role="status" data-schedule-history-status>
          <span>{history.error || (history.loading ? 'Cargando historial de cancelaciones y cambios… La agenda sigue disponible.' : 'Historial de cancelaciones y cambios disponible · las notas no ocupan cupos.')}</span>
          {history.error ? <button type="button" onClick={() => void history.refresh(true)} disabled={history.loading}>Reintentar historial</button> : null}
        </div>
        <div
          ref={boardScrollRef}
          className={styles.boardScroll}
          role="region"
          aria-label="Van schedule pages"
          data-schedule-board-scroll
          onScroll={syncActiveVanFromScroll}
        >
          {capacityState && !vans.length ? <p role="status">No available Vans for this date.</p> : null}
          <div
            className={styles.vanGrid}
            data-schedule-van-grid
            style={{
              gridTemplateColumns: `repeat(${Math.max(1, vans.length)}, minmax(230px, 1fr))`,
              minWidth: `${Math.max(980, vans.length * 238)}px`,
            }}
          >
            {vans.map((van) => {
              const vanJobs = activeJobs.filter((job) => job.vanId === van.id);
              const vanSlots = displaySlotsForVan(activeDay, van.id, capacityState, activeJobs);
              const vanHistory = history.items.filter(item => item.date === activeDay.dateKey && item.vanId === van.id);
              const outsideSlotHistory = vanHistory.filter(item => !historyForSlots([item], vanSlots.map(slot => slot.start)).length);
              const crew = liveVanCrew(capacityState, van.id, activeDay.dateKey);
              const halfDay = liveVanHalfDaySchedule(capacityState, van.id, activeDay.dateKey);
              const operational = liveVanOperationallyAvailable(capacityState, van.id, activeDay.dateKey);
              const laneStatus = !operational
                ? 'UNAVAILABLE'
                : halfDay
                  ? `HALF-DAY · TO ${formatTime(halfDay.workdayEnd || '13:00')}`
                  : van.active ? 'ACTIVE' : 'INACTIVE';
              return (
                <section
                  key={van.id}
                  data-van-lane
                  aria-label={`${van.name} schedule`}
                  className={`${styles.vanLane} ${laneStyles.laneLayout}`}
                >
                  <header>
                    <div className={styles.vanIdentity}>
                      <span>{van.id.replace('VAN-', 'V')}</span>
                      <div>
                        <strong>{van.name}</strong>
                        <small title={`Technician: ${crew.driverName || 'Unassigned'} · Helper: ${crew.helperName || 'Unassigned'}`}>{crew.label}</small>
                      </div>
                    </div>
                    <b data-van-status={!operational ? 'off' : halfDay ? 'partial' : 'active'} style={{ color: !operational ? 'var(--danger)' : halfDay ? 'var(--warning)' : undefined }}>{laneStatus}</b>
                  </header>
                  <div className={styles.anchorBar}>
                    <div><span>AM anchor</span><strong>{anchorFor(activeJobs, van.id, 'am')}</strong></div>
                    <div><span>PM anchor</span><strong>{halfDay ? `Off after ${formatTime(halfDay.workdayEnd || '13:00')}` : anchorFor(activeJobs, van.id, 'pm')}</strong></div>
                  </div>
                  <VanScheduleSlots
                    capacityVerified={capacityVerified}
                    blocks={blocks.filter(b => b.vanId === van.id && b.date === activeDay.dateKey)}
                    onBlock={(start,max,existing) => {
                      setBlockError('');
                      setBlockTarget({date:activeDay.dateKey,vanId:van.id,start,max,blockId:existing || crypto.randomUUID(),release:Boolean(existing)});
                    }}
                    slots={vanSlots}
                    jobs={vanJobs}
                    vanId={van.id}
                    jobLinks={jobLinks}
                    historyItems={vanHistory}
                    historyDisabled={interactionActive}
                    onOpenHistory={(items) => {
                      if (interactionActive) return;
                      if (clickTimerRef.current) window.clearTimeout(clickTimerRef.current);
                      setSelectedHistory(items);
                    }}
                    moveArmedJobId={moveArmedJobId}
                    moveBusy={moveBusy}
                    canCreate={canManage && capacityVerified && (!documentRequest || documentRequest.status === 'ready')}
                    invoiceSpots={invoicePlan?.requiredSpots}
                    invoiceDay={invoiceToday}
                    canSupport={!documentRequest && canManage && capacityVerified && canPlanCoworkerSupport(activeDay.dateKey)}
                    validDropTargets={validDropTargets}
                    swapCandidates={swapCandidates}
                    overtimeDropTargets={overtimeDropTargets}
                    onCreateAppointment={openCreateAppointment}
                    onSendSupport={openSupportAssignment}
                    onOpenAppointment={scheduleOpenJob}
                    onArmMove={armMove}
                    onDropMove={dropMove}
                  />
                  {outsideSlotHistory.length ? <div style={{ padding: 7 }}><SlotHistoryNote items={outsideSlotHistory} disabled={interactionActive} onOpen={setSelectedHistory} /></div> : null}
                  {!activeDay.isOpen ? <div className={styles.closedDay}>{activeDay.shiftLabel || 'Operationally closed.'}</div> : null}
                  <div className={laneStyles.laneAction}>
                    <button
                      type="button"
                      className={styles.secondary}
                      disabled={!!documentRequest || !canManage || !capacityVerified || !canPlanAfterHours(activeDay.dateKey, today) || !operational || interactionActive}
                      onClick={() => openAfterHours(van)}
                      title={canPlanAfterHours(activeDay.dateKey, today) ? `Create after-hours emergency for ${van.name} on ${activeDay.dateKey}` : 'Choose today or a future date'}
                    >＋ AFTER-HOURS / EMERGENCY</button>
                  </div>
                </section>
              );
            })}
          </div>
        </div>
        {vans.length ? <nav className={laneStyles.vanPager} aria-label="Choose a van schedule">
          <button
            type="button"
            aria-label="Previous van"
            disabled={activeVanIndex === 0}
            onClick={() => scrollToVan(activeVanIndex - 1)}
          >‹</button>
          <div className={laneStyles.vanPagerCenter}>
            <span className={laneStyles.vanPagerStatus} role="status" aria-live="polite" aria-atomic="true">
              {vans[activeVanIndex]?.name ?? 'Van'} · {activeVanIndex + 1} of {vans.length}
            </span>
            <div className={laneStyles.vanPagerDots}>
              {vans.map((van, index) => <button
                type="button"
                key={van.id}
                aria-label={`Show ${van.name}`}
                aria-current={index === activeVanIndex ? 'page' : undefined}
                className={index === activeVanIndex ? laneStyles.vanPagerDotActive : undefined}
                onClick={() => scrollToVan(index)}
              />)}
            </div>
            <small>Swipe left or right to change van</small>
          </div>
          <button
            type="button"
            aria-label="Next van"
            disabled={activeVanIndex >= vans.length - 1}
            onClick={() => scrollToVan(activeVanIndex + 1)}
          >›</button>
        </nav> : null}
      </div>

      {selectedHistory ? <SlotHistoryDialog items={selectedHistory} onClose={() => setSelectedHistory(null)} /> : null}
      {selectedAppointment ? <LiveAppointmentDetailsDrawer currentUserId={principal.userId} appointment={selectedAppointment} project={projectLabels.get(selectedAppointment.id)} canManage={canManage} onClose={() => setSelectedAppointmentId('')} onChanged={async changes => {
        void history.refresh(true);
        await refresh();
        if (changes?.length) {
          setMoveNotice('Cita reprogramada.');
          offerChangeNotice(changes, [selectedAppointment.id]);
        }
      }} /> : null}
      {bookingTarget ? <LiveAppointmentCreateDrawer documentSource={bookingDrawer?.source} availableSlotStarts={capacityVerified ? displaySlotsForVan(activeDay, bookingTarget.vanId, capacityState, activeJobs)
        .filter(slot => slot.operational && !blocks.some(b => b.date === bookingTarget.dateKey && b.vanId === bookingTarget.vanId && b.slot === slot.start) && !activeJobsForSlot(activeJobs.filter(job => job.vanId === bookingTarget.vanId), slot).length).map(slot => slot.start) : []} mode={bookingTarget.restDayOvertime ? 'rest_day_overtime' : 'standard'} target={bookingTarget} onSendSupport={!invoice && canManage && capacityVerified && !bookingTarget.restDayOvertime && canPlanCoworkerSupport(bookingTarget.dateKey) ? () => openSupportAssignment(bookingTarget.vanId, bookingTarget.start, bookingTarget.end) : undefined} support={supportTarget ? { target: supportTarget, appointments, onCreated: handleCreatedSupport } : undefined} onClose={() => { setBookingDrawer(null); setSupportTarget(null); }} onCreated={(booking) => { setSupportTarget(null); handleCreatedBooking(booking); }} onAvailabilityConflict={handleAvailabilityConflict} /> : null}
      {canManage && blockTarget && <dialog className={laneStyles.blockDialog} aria-labelledby="internal-block-title" ref={node => { if (node && !node.open) node.showModal(); }} onCancel={event => { event.preventDefault(); if (!blockBusy) setBlockTarget(null); }}>
        <form onSubmit={async event => {
          event.preventDefault();
          if (blockBusy) return;
          const values = new FormData(event.currentTarget);
          setBlockBusy(true); setBlockError('');
          try {
            await callOfficeBookingAuthority(blockTarget.release ? 'release_internal_block' : 'create_internal_block', {...blockTarget,count:Number(values.get('count')),reason:values.get('reason')});
            if (!mountedRef.current || viewRef.current !== viewKey) return;
            setVerifiedView('');
            await refresh(true);
            setBlockTarget(null);
          } catch (error) { setBlockError(error instanceof Error ? error.message : 'No se pudo guardar.'); }
          finally { setBlockBusy(false); }
        }}>
          <h3 id="internal-block-title">{blockTarget.release ? 'Liberar todos los spots del bloqueo' : 'Bloquear spots no facturables'}</h3>
          <p>{blockTarget.vanId} · {blockTarget.date} · {formatTime(blockTarget.start)}</p>
          {!blockTarget.release && <><label>Spots consecutivos <select name="count">{Array.from({length:blockTarget.max},(_,i) => <option key={i}>{i+1}</option>)}</select></label>
          <p><label>Motivo <input name="reason" required maxLength={160} placeholder="Cita médica, uso interno…" /></label></p></>}
          {blockError && <p role="alert">{blockError}</p>}
          <button type="button" className={styles.secondary} disabled={blockBusy} onClick={() => setBlockTarget(null)}>Cancelar</button>
          <button className={styles.primary} disabled={blockBusy}>{blockTarget.release ? 'Liberar' : 'Confirmar bloqueo'}</button>
        </form>
      </dialog>}
      {afterHoursTarget ? <AfterHoursEmergencyDrawer target={afterHoursTarget} onClose={() => setAfterHoursTarget(null)} onCreated={handleCreatedAfterHours} /> : null}
      {pendingDragMove ? <DragMoveConfirmation live move={pendingDragMove} busy={moveBusy} onCancel={cancelPendingMove} onConfirm={() => void confirmPendingMove()} /> : null}
      {scheduleChanges && canManage ? <ScheduleChangeNotice changes={scheduleChanges} uid={principal.userId}
        onClose={summary => { setScheduleChanges(null); setMoveNotice(current => [current, summary].filter(Boolean).join(' ')); }} /> : null}
    </section>
  );
}

function VanScheduleSlots({
  blocks, onBlock, capacityVerified, invoiceSpots, invoiceDay,
  slots,
  jobs,
  vanId,
  jobLinks,
  historyItems,
  historyDisabled,
  onOpenHistory,
  moveArmedJobId,
  moveBusy,
  canCreate,
  canSupport,
  validDropTargets,
  swapCandidates,
  overtimeDropTargets,
  onCreateAppointment,
  onSendSupport,
  onOpenAppointment,
  onArmMove,
  onDropMove,
}: {
  capacityVerified: boolean;
  invoiceSpots?: number;
  invoiceDay?: InvoiceDay;
  blocks: InternalBlock[];
  onBlock: (start:string,max:number,existing?:string) => void;
  slots: DisplaySlot[];
  jobs: CalendarDispatchJob[];
  vanId: string;
  jobLinks: Map<string, JobLink>;
  historyItems: SlotHistoryItem[];
  historyDisabled: boolean;
  onOpenHistory: (items: SlotHistoryItem[]) => void;
  moveArmedJobId: string;
  moveBusy: boolean;
  canCreate: boolean;
  canSupport: boolean;
  validDropTargets: Set<string>;
  swapCandidates: Map<string, CandidateSlot>;
  overtimeDropTargets: Set<string>;
  onCreateAppointment: (vanId: string, start: string, end: string, restDayOvertime?: boolean) => void;
  onSendSupport: (vanId: string, start: string, end: string) => void;
  onOpenAppointment: (jobId: string) => void;
  onArmMove: (jobId: string) => void;
  onDropMove: (vanId: string, start: string, swapJobId?: string) => void;
}) {
  const rows: React.ReactNode[] = [];
  let index = 0;

  while (index < slots.length) {
    const slot = slots[index];
    const previous = slots[index - 1];
    const firstAfternoon = index > 0 && previous?.segment === 'am' && slot.segment === 'pm';
    if (firstAfternoon) rows.push(<div className={styles.lunchRow} data-schedule-lunch key={`lunch-${slot.start}`}><span>12:00</span><div>Lunch / reset</div><span>1:00</span></div>);

    const active = activeJobsForSlot(jobs, slot);
    const slotHistory = historyForSlots(historyItems, [slot.start]);
    const weeklyRestMoveTarget = Boolean(moveArmedJobId) && !moveBusy && !slot.operational
      && validDropTargets.has(liveMoveTargetKey(vanId, slot.start))
      && overtimeDropTargets.has(liveMoveTargetKey(vanId, slot.start));
    const block = blocks.find(b => b.slot === slot.start);
    if (block) {
      rows.push(<div key={slot.start} className={`${styles.openSlot} ${laneStyles.blockedSlot}`}>
        <div className={styles.slotTime}><strong>{formatTime(slot.start)}</strong><span>{formatTime(slot.end)}</span></div>
        <div><strong>Bloqueado · No facturable</strong><div>{block.reason}</div></div>
        {canCreate && !moveArmedJobId && !moveBusy && <button className={styles.secondary} onClick={() => onBlock(slot.start, 1, block.blockId)}>Liberar</button>}
        <SlotHistoryNote items={slotHistory} disabled={historyDisabled} onOpen={onOpenHistory} />
      </div>);
      index++;
      continue;
    }
    if (!active.length && !slot.operational && !weeklyRestMoveTarget) {
      const canBookOvertime = !invoiceSpots && slot.restDayOvertime && canCreate && !moveArmedJobId && !moveBusy;
      rows.push(<div
        className={styles.openSlot}
        data-schedule-slot="off"
        key={`off-${slot.start}`}
        style={{ borderStyle: 'solid', borderColor: 'var(--border)', background: 'var(--surface-2)', cursor: canBookOvertime ? 'pointer' : 'default', opacity: canBookOvertime ? 1 : 0.76 }}
      >
        <div className={styles.slotTime}><strong>{formatTime(slot.start)}</strong><span>{formatTime(slot.end)}</span></div>
        <div><strong style={{ color: canBookOvertime ? 'var(--warning)' : 'var(--muted)' }}>{canBookOvertime ? 'Weekly rest · overtime' : 'Not available'}</strong><span>{slot.offReason || 'Outside operating capacity'}</span></div>
        {canBookOvertime ? <button type="button" className={styles.secondary} style={{ color: 'var(--warning)' }} onClick={() => onCreateAppointment(vanId, slot.start, slot.end, true)}>BOOK OVERTIME</button> : <b style={{ color: 'var(--muted)' }}>OFF</b>}
        <SlotHistoryNote items={slotHistory} disabled={historyDisabled} onOpen={onOpenHistory} />
      </div>);
      index += 1;
      continue;
    }

    if (!active.length) {
      const dropEnabled = capacityVerified && Boolean(moveArmedJobId)
        && !moveBusy
        && (slot.operational || weeklyRestMoveTarget)
        && validDropTargets.has(liveMoveTargetKey(vanId, slot.start));
      const key = startKey(vanId, slot.start);
      const available = invoiceDay?.open.get(key) ?? 0;
      const splitChoices = invoiceSpots && !dropEnabled ? invoiceDay?.supportByStart.get(key) : undefined;
      const split = splitChoices?.[0];
      const tooShort = invoiceSpots && !dropEnabled && !split && available < invoiceSpots;
      const capacityLabel = !invoiceDay ? 'Checking capacity…'
        : split ? splitChoices.every(option => option.spots === split.spots)
          ? `${split.spots} + ${split.invoiceSupport.starts.length} spots` : `${invoiceSpots} spots across 2 vans`
        : tooShort ? `${available} of ${invoiceSpots} spots` : `${invoiceSpots} spots available`;
      const createEnabled = !tooShort && !moveArmedJobId && !moveBusy && canCreate && slot.operational;
      const overtimeTarget = dropEnabled && overtimeDropTargets.has(liveMoveTargetKey(vanId, slot.start));
      const supportEnabled = !moveArmedJobId && !moveBusy && canSupport && slot.operational;
      const runAvailableAction = (intent: AvailableSlotIntent) => {
        const action = availableSlotAction(intent);
        if (action === 'support') onSendSupport(vanId, slot.start, slot.end);
        else if (createEnabled) onCreateAppointment(vanId, slot.start, slot.end);
      };
      const labels = <>
        <span className={styles.slotTime}><strong>{formatTime(slot.start)}</strong><span>{formatTime(slot.end)}</span></span>
        <span className={laneStyles.availabilityLabel}><strong>{weeklyRestMoveTarget ? 'Día libre · overtime' : overtimeTarget ? 'Posible overtime' : dropEnabled ? 'Drop to move' : split ? 'Split available' : tooShort ? 'Cannot fit invoice' : capacityVerified ? 'Available' : 'Por verificar'}</strong><span>{overtimeTarget ? 'Requiere confirmación · conserva todos los cupos' : dropEnabled ? 'Valid for the complete appointment' : invoiceSpots ? capacityLabel : createEnabled || supportEnabled ? 'Choose how to use this operating capacity' : capacityVerified ? 'Open work spot' : 'Disponibilidad pendiente'}</span></span>
      </>;
      rows.push(<div
        className={styles.openSlot}
        data-schedule-slot="open"
        data-possible-overtime={overtimeTarget || undefined}
        key={`open-${slot.start}`}
        onDragOver={(event) => { if (dropEnabled) event.preventDefault(); }}
        onDrop={(event) => {
          if (!dropEnabled) return;
          event.preventDefault();
          onDropMove(vanId, slot.start);
        }}
        style={dropEnabled
          ? { borderStyle: 'solid', borderColor: overtimeTarget ? 'var(--warning)' : 'var(--brand)', background: overtimeTarget ? 'color-mix(in srgb,var(--warning) 12%,var(--surface))' : 'var(--brand-soft)', cursor: 'copy' }
          : undefined}
      >
        {createEnabled ? <button type="button" className={laneStyles.slotCardButton} aria-label={`${split ? 'Split' : 'Book'} ${vanId} at ${formatTime(slot.start)}`} onClick={() => runAvailableAction('card')}>{labels}</button> : labels}
        {dropEnabled ? <button type="button" className={styles.secondary} onClick={() => onDropMove(vanId, slot.start)}>{overtimeTarget ? 'REVISAR' : 'MOVE'}</button> : createEnabled || supportEnabled ? <div className={createEnabled ? laneStyles.slotActions : undefined} style={{ display: 'flex', gap: 5, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
          {createEnabled ? <button type="button" className={styles.secondary} data-slot-action={split ? 'split' : 'book'} style={{ padding: '5px 7px', minHeight: 0 }} onClick={(event) => { event.stopPropagation(); runAvailableAction('book'); }}>{split ? 'SPLIT' : 'BOOK'}</button> : null}
          {createEnabled && !invoiceSpots && <button type="button" className={styles.secondary} data-slot-action="block" onClick={() => {
            const options = consecutiveSupportOptions(slots.map(item => ({
              ...item,
              occupied: blocks.some(b => b.slot === item.start) || activeJobsForSlot(jobs, item).length > 0,
            })), slot.start);
            if (options.length) onBlock(slot.start, options.length);
          }}>Bloquear</button>}
          {supportEnabled ? <button type="button" className={styles.secondary} data-slot-action="support" style={{ padding: '5px 7px', minHeight: 0 }} onClick={(event) => { event.stopPropagation(); runAvailableAction('support'); }}>SUPPORT</button> : null}
        </div> : tooShort ? <b>—</b> : <b>LIVE</b>}
        <SlotHistoryNote items={slotHistory} disabled={historyDisabled} onOpen={onOpenHistory} />
      </div>);
      index += 1;
      continue;
    }

    const span = activeSetSpan(jobs, slots, index);
    const spanHistory = historyForSlots(historyItems, slots.slice(index, index + span).map(item => item.start));
    const historyNote = spanHistory.length ? <SlotHistoryNote items={spanHistory} disabled={historyDisabled} onOpen={onOpenHistory} /> : null;
    const spanOutsideCapacity = slots.slice(index, index + span).some((spanSlot) => !spanSlot.operational);
    if (active.length > 1) {
      rows.push(<ConflictBlock key={`conflict-${slot.start}-${active.map((job) => job.id).join('-')}`} jobs={active} span={span} jobLinks={jobLinks} historyNote={historyNote} onOpenAppointment={onOpenAppointment} />);
      index += span;
      continue;
    }

    const job = active[0];
    rows.push(<AppointmentBlock
      key={`${job.id}-${slot.start}`}
      job={job}
      historyNote={historyNote}
      appointment={jobLinks.get(job.id)?.appointment}
      project={jobLinks.get(job.id)?.project}
      span={span}
      crossesLunch={jobCrossesLunch(job)}
      continuation={job.start !== slot.start}
      armed={moveArmedJobId === job.id}
      onSwap={capacityVerified && !moveBusy && swapCandidates.has(job.id) ? () => onDropMove(vanId, job.start, job.id) : undefined}
      outsideCapacity={spanOutsideCapacity}
      onOpen={() => onOpenAppointment(job.id)}
      onArm={() => onArmMove(job.id)}
    />);
    index += span;
  }

  return <div className={styles.slotList} data-schedule-slots>{rows}</div>;
}

function AppointmentBlock({ job, appointment, project, span, crossesLunch, continuation = false, armed, outsideCapacity, historyNote, onOpen, onArm, onSwap }: {
  job: CalendarDispatchJob;
  appointment?: BrowserAppointmentRecord;
  project?: SchedulingProjectLabel;
  span: number;
  crossesLunch: boolean;
  continuation?: boolean;
  armed: boolean;
  outsideCapacity: boolean;
  historyNote: React.ReactNode;
  onOpen: () => void;
  onArm: () => void;
  onSwap?: () => void;
}) {
  const temporaryHold = appointment?.status === 'temporary_hold' || job.status === 'temporary_hold';
  const capacityEnd = liveJobCapacityEnd(job);
  const capacityOutlastsWork = capacityEnd !== job.end;
  const minHeight = span * 64 + Math.max(0, span - 1) * 6 + (crossesLunch ? 18 : 0);
  const openFromKeyboard = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (onSwap) onSwap(); else onOpen();
    }
  };
  return <div className={styles.occupiedSlot} data-schedule-slot="occupied"
    onDragOver={onSwap ? event => { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; } : undefined}
    onDrop={onSwap ? event => { event.preventDefault(); onSwap(); } : undefined}
    style={{
    minHeight,
    gridTemplateRows: historyNote ? '1fr auto' : undefined,
    outline: onSwap ? '2px dashed var(--brand)' : armed ? '2px solid var(--brand)' : temporaryHold ? '1px solid var(--warning, #f59e0b)' : outsideCapacity ? '1px solid var(--warning)' : undefined,
    background: armed ? 'var(--brand-soft)' : temporaryHold ? 'color-mix(in srgb, var(--warning, #f59e0b) 12%, var(--surface))' : undefined,
  }}>
    <div className={styles.slotTime}><strong>{formatTime(job.start)}</strong><span>{formatTime(capacityEnd)}</span>{span > 1 ? <span>{span} spots</span> : null}</div>
    <div className={styles.slotJobs}>
      <article
        className={styles.jobCard}
        data-schedule-job
        data-hold={temporaryHold || undefined}
        data-swap-target={onSwap ? 'true' : undefined}
        role="button"
        tabIndex={0}
        draggable={armed}
        onDragStart={(event) => {
          if (!armed) {
            event.preventDefault();
            return;
          }
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('text/plain', job.id);
        }}
        onClick={(event) => { if (event.detail === 1) (onSwap ?? onOpen)(); }}
        onDoubleClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (!onSwap) onArm();
        }}
        onKeyDown={openFromKeyboard}
        style={{ minHeight: '100%', alignItems: 'center', cursor: armed ? 'grab' : 'pointer' }}
      >
        <div>
          <div className={styles.jobTitle}><strong>{job.customer}</strong><b className={armed ? styles.ready : temporaryHold ? styles.risk : slotClass(job.readiness)}>{armed ? 'MOVE ARMED' : temporaryHold ? 'TEMP HOLD' : readinessLabel(job.readiness)}</b></div>
          {continuation ? <span>Van capacity reserved until {formatTime(capacityEnd)}</span> : <span>{schedulingAssignmentSummary(appointment, job, project)}</span>}
          <small>{job.site} · {job.sector}{job.supportForJobId ? ' · Support assignment' : ''}</small>
          {!continuation ? <small>{formatTime(job.start)}–{formatTime(capacityEnd)} · {assignmentReservationLabel(job)}</small> : null}
          {job.scheduledOvertime && job.scheduledOvertimeKind !== 'capacity_overflow_overtime' ? <small style={{ color: 'var(--warning)', fontWeight: 800 }}>Overtime programado · descanso semanal · hasta {formatTime(job.end)}</small> : null}
          {job.possibleOvertime && (!job.scheduledOvertime || job.scheduledOvertimeKind === 'capacity_overflow_overtime') ? <small style={{ color: 'var(--warning)', fontWeight: 800 }}>Posible overtime aceptado · finalización estimada {formatTime(job.end)}</small> : null}
          {!continuation && capacityOutlastsWork && hasServiceWorkEstimate(appointment, project) ? <small>Service-work estimate {formatTime(job.start)}–{formatTime(job.end)} · capacity remains protected through {formatTime(capacityEnd)}</small> : null}
          {temporaryHold ? <small style={{ color: 'var(--warning, #b45309)', fontWeight: 800 }}>Capacity reserved · customer not confirmed · no reminder/confirmation sent</small> : null}
          {crossesLunch ? <small>{project ? 'Lunch / break · Van capacity remains reserved' : 'Lunch remains non-sellable · service-capacity ownership is preserved'}</small> : null}
          {outsideCapacity && !job.scheduledOvertime ? <small style={{ color: 'var(--warning)', fontWeight: 800 }}>Outside canonical operating capacity · review schedule</small> : null}
          {bookingBadge(appointment?.bookedByName)}
          {onSwap ? <small style={{ color: 'var(--brand)', fontWeight: 850 }}>⇄ Intercambiar · clic o arrastra aquí</small>
            : <small>{armed ? 'Arrastra esta cita o elige un destino resaltado' : 'Single click details · double click to move'}</small>}
        </div>
      </article>
    </div>
    {historyNote}
  </div>;
}

function ConflictBlock({ jobs, span, jobLinks, historyNote, onOpenAppointment }: {
  jobs: CalendarDispatchJob[];
  span: number;
  historyNote: React.ReactNode;
  jobLinks: Map<string, JobLink>;
  onOpenAppointment: (jobId: string) => void;
}) {
  const start = jobs.reduce((earliest, job) => timeToMinutes(job.start) < timeToMinutes(earliest) ? job.start : earliest, jobs[0].start);
  const end = jobs.reduce((latest, job) => {
    const capacityEnd = liveJobCapacityEnd(job);
    return timeToMinutes(capacityEnd) > timeToMinutes(latest) ? capacityEnd : latest;
  }, liveJobCapacityEnd(jobs[0]));
  const minHeight = Math.max(span * 64 + Math.max(0, span - 1) * 6, jobs.length * 86 + 34);
  return <div className={styles.occupiedSlot} data-schedule-slot="occupied" style={{ minHeight, gridTemplateRows: historyNote ? '1fr auto' : undefined, outline: '1px solid var(--danger)' }}>
    <div className={styles.slotTime}><strong>{formatTime(start)}</strong><span>{formatTime(end)}</span><span>Conflict</span></div>
    <div className={styles.slotJobs}>
      <div style={{ fontSize: 8, fontWeight: 800, color: 'var(--danger)', letterSpacing: '.06em', textTransform: 'uppercase' }}>Capacity conflict · review both appointments</div>
      {jobs.map((job) => {
        const capacityEnd = liveJobCapacityEnd(job);
        return <article key={job.id} className={styles.jobCard} data-schedule-job role="button" tabIndex={0} onClick={() => onOpenAppointment(job.id)} onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpenAppointment(job.id);
        }
      }} style={{ cursor: 'pointer' }}>
        <div>
          <div className={styles.jobTitle}><strong>{job.customer}</strong><b className={styles.risk}>CONFLICT</b></div>
          <span>{schedulingAssignmentSummary(jobLinks.get(job.id)?.appointment, job, jobLinks.get(job.id)?.project)} · Van capacity {formatTime(job.start)}–{formatTime(capacityEnd)}</span>
          <small>{assignmentReservationLabel(job)}</small>
          {capacityEnd !== job.end && hasServiceWorkEstimate(jobLinks.get(job.id)?.appointment, jobLinks.get(job.id)?.project) ? <small>Service-work estimate ends {formatTime(job.end)} · capacity remains protected through {formatTime(capacityEnd)}</small> : null}
          <small>{job.site} · {job.sector}</small>
          {bookingBadge(jobLinks.get(job.id)?.appointment.bookedByName)}
          <small>Click to review / reschedule</small>
        </div>
      </article>;
      })}
    </div>
    {historyNote}
  </div>;
}
