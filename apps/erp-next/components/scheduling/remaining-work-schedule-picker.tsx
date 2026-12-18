'use client';

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { BrowserAppointmentRecord } from '../../lib/browser-operational';
import {
  checkOfficeCreateAvailability,
  checkOfficeRescheduleAvailability,
  createOfficeLifecycleRequestId,
  getOfficeAppointment,
  OfficeBookingRequestError,
  rescheduleOfficeAppointment,
  type OfficeAvailabilityResult,
  type OfficeBookingOption,
  type OfficeBookingWorkLine,
  type OfficeScheduleChange,
} from '../../lib/office-booking-authority';
import {
  createPartialOutcomeRequestId,
  scheduleOfficeRemainingWork,
  type PartialCompletionOutcome,
} from '../../lib/office-partial-completion-authority';
import {
  optionAssignmentCapacityEnd,
  optionAssignmentStart,
  optionPrimaryAssignment,
  optionSupportWindows,
} from '../../lib/live-appointment-edit-state';
import {
  liveCompanyClosureReason,
  liveOperationalStartTimes,
  liveVanCrew,
  type LiveOperationalCapacityState,
} from '../../lib/live-operational-capacity';
import { currentArubaDateKey, jobOwnsCapacityStart } from '../../lib/scheduling-capacity';
import { getRuntimeSchedulingSettings, minutesToTime, timeToMinutes } from '../../lib/scheduling';
import {
  addDays,
  emptyManualRescheduleSelection,
  laterDate,
  manualRescheduleCandidateOption,
  manualReschedulePrimaryChoices,
  optionDurationMinutes,
  optionKey,
  optionsForVan,
  resolveManualReschedulePrimarySelection,
} from '../../lib/remaining-work-schedule-picker-model';
import {
  loadVisualScheduleDay,
  peekVisualScheduleDay,
  prefetchAdjacentVisualScheduleDays,
} from '../../lib/visual-schedule-day-cache';
import {
  visualOptionFitsVanPolicy,
  visualVanDayStatus,
  visualVanSlotAvailableByPolicy,
} from '../../lib/visual-schedule-operational-policy';
import styles from './remaining-work-schedule-picker.module.css';

type CanonicalAppointment = Record<string, unknown> & {
  customerId?: string;
  propertyId?: string;
  workLines?: unknown;
};

type RemainingProps = {
  appointment: BrowserAppointmentRecord;
  canonical: CanonicalAppointment;
  outcome: PartialCompletionOutcome;
  onClose: () => void;
  onScheduled: () => Promise<void> | void;
};

type RescheduleProps = {
  appointment: BrowserAppointmentRecord;
  onClose: () => void;
  onRescheduled: (changes?: OfficeScheduleChange[]) => Promise<void> | void;
};

type VanJob = {
  appointment: BrowserAppointmentRecord;
  assignment: BrowserAppointmentRecord['assignments'][number];
};

type VisualPickerProps = {
  appointment: BrowserAppointmentRecord;
  title: string;
  subtitle: string;
  quantity: number;
  workLabel: string;
  workLines: OfficeBookingWorkLine[];
  initialDate: string;
  minDate: string;
  originalJobNote: string;
  fallbackRequiredMinutes: number;
  controls?: ReactNode;
  canConfirm?: boolean;
  manualVanSelection?: boolean;
  confirmLabel: string;
  confirmingLabel: string;
  footerNote: string;
  loadAvailability: (dateKey: string) => Promise<OfficeAvailabilityResult>;
  confirmSelection: (availability: OfficeAvailabilityResult, option: OfficeBookingOption, routeWarningAcknowledged: boolean) => Promise<void>;
  onClose: () => void;
};

const rescheduleReasons = [
  'Customer requested another date',
  'Customer work / personal conflict',
  'No one will be at the property',
  'Access unavailable',
  'DEMAC operational adjustment',
  'Weather / external condition',
  'Other',
];

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function formatTime(value?: string) {
  if (!value) return '—';
  const [hourText, minute = '00'] = value.split(':');
  const hour = Number(hourText);
  if (!Number.isFinite(hour)) return value;
  return `${hour % 12 || 12}:${minute} ${hour >= 12 ? 'PM' : 'AM'}`;
}

function formatLongDate(value: string) {
  return new Date(`${value}T12:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'long', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC',
  });
}

function hoursLabel(minutes: number) {
  if (!minutes) return 'Calculated by Booking Authority';
  const hours = minutes / 60;
  const value = Number.isInteger(hours) ? String(hours) : hours.toFixed(1).replace(/\.0$/, '');
  return `${value} hour${hours === 1 ? '' : 's'}`;
}

function vanNumber(value: string) {
  const match = value.match(/(\d+)/);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

function vanLabel(value: string) {
  const match = value.match(/^VAN-(\d+)$/i);
  return match ? `Van ${Number(match[1])}` : value;
}

function slotEnd(start: string) {
  return minutesToTime(timeToMinutes(start) + 60);
}

function candidateWindow(option: OfficeBookingOption) {
  const primary = optionPrimaryAssignment(option);
  return {
    primary,
    start: primary ? optionAssignmentStart(option, primary) : option.time,
    end: primary ? optionAssignmentCapacityEnd(option, primary) : option.capacityEndTime || option.endTime || '',
  };
}

function candidateSummary(option: OfficeBookingOption) {
  const window = candidateWindow(option);
  return `${formatTime(window.start)}–${formatTime(window.end)}`;
}

function canonicalWorkLines(value: unknown): OfficeBookingWorkLine[] {
  if (!Array.isArray(value)) return [];
  return value.map((raw, index) => {
    const item = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const manualDuration = Number(item.manualDurationMinutes || 0);
    return {
      id: text(item.id) || `work-${index + 1}`,
      presetId: text(item.presetId || item.serviceType || item.bookingCode),
      ...(text(item.serviceId) ? { serviceId: text(item.serviceId) } : {}),
      quantity: Math.max(1, Math.round(Number(item.quantity) || 1)),
      ...(Number.isFinite(manualDuration) && manualDuration > 0 ? { manualDurationMinutes: manualDuration } : {}),
      ...(text(item.customerFacingDescription) ? { customerFacingDescription: text(item.customerFacingDescription) } : {}),
      ...(text(item.technicianInstructions) ? { technicianInstructions: text(item.technicianInstructions) } : {}),
    };
  }).filter((line) => Boolean(line.presetId));
}

function sharedWorkText(lines: OfficeBookingWorkLine[], field: 'customerFacingDescription' | 'technicianInstructions') {
  return [...new Set(lines.map((line) => text(line[field])).filter(Boolean))].join('; ');
}

function VisualCapacitySchedulePicker({
  appointment,
  title,
  subtitle,
  quantity,
  workLabel,
  workLines,
  initialDate,
  minDate,
  originalJobNote,
  fallbackRequiredMinutes,
  controls,
  canConfirm = true,
  manualVanSelection = false,
  confirmLabel,
  confirmingLabel,
  footerNote,
  loadAvailability,
  confirmSelection,
  onClose,
}: VisualPickerProps) {
  const [dateKey, setDateKey] = useState(initialDate);
  const initialContext = peekVisualScheduleDay(initialDate);
  const [dayAppointments, setDayAppointments] = useState<BrowserAppointmentRecord[]>(initialContext?.appointments ?? []);
  const [capacityState, setCapacityState] = useState<LiveOperationalCapacityState | null>(initialContext?.capacityState ?? null);
  const [availability, setAvailability] = useState<OfficeAvailabilityResult | null>(null);
  const [selectedOptionKey, setSelectedOptionKey] = useState('');
  const [selectedPrimaryVanId, setSelectedPrimaryVanId] = useState(
    () => emptyManualRescheduleSelection().primaryVanId,
  );
  const [contextLoading, setContextLoading] = useState(!initialContext);
  const [availabilityLoading, setAvailabilityLoading] = useState(true);
  const [scheduling, setScheduling] = useState(false);
  const [error, setError] = useState('');
  const [scheduleWarning, setScheduleWarning] = useState('');
  const [availabilityRevision, setAvailabilityRevision] = useState(0);
  const routeWarningId = useId();
  const requestSequence = useRef(0);
  const availabilityCache = useRef(new Map<string, OfficeAvailabilityResult>());

  const dayOptions = useMemo(
    () => (availability?.options ?? []).filter((option) => option.date === dateKey),
    [availability, dateKey],
  );
  const manualPrimaryChoices = useMemo(
    () => manualVanSelection ? manualReschedulePrimaryChoices(dayOptions, dateKey) : [],
    [dateKey, dayOptions, manualVanSelection],
  );
  const selectedOption = useMemo(() => manualVanSelection
    ? manualRescheduleCandidateOption(dayOptions, dateKey, selectedPrimaryVanId, selectedOptionKey)
    : dayOptions.find((option) => optionKey(option) === selectedOptionKey) ?? null,
  [dateKey, dayOptions, manualVanSelection, selectedOptionKey, selectedPrimaryVanId]);
  const routeWarnings = manualVanSelection && selectedOption
    ? selectedOption.assignments.flatMap((assignment) => assignment.routeWarning
      ? [{ vanId: assignment.vanId, start: optionAssignmentStart(selectedOption, assignment), ...assignment.routeWarning }]
      : [])
    : [];
  const needsRouteConfirmation = routeWarnings.length > 0;
  const internalBlockedSlots = availability?.metadata?.requestedDate === dateKey
    ? availability.metadata.internalBlockedSlots : undefined;
  const internalBlockKeys = useMemo(() => Array.isArray(internalBlockedSlots)
    ? new Set(internalBlockedSlots.map((block) => `${block.vanId}|${block.time}`))
    : null, [internalBlockedSlots]);
  const selectedPrimaryChoice = useMemo(
    () => manualPrimaryChoices.find((choice) => choice.vanId === selectedPrimaryVanId) ?? null,
    [manualPrimaryChoices, selectedPrimaryVanId],
  );
  const selectedPrimaryResolution = useMemo(
    () => resolveManualReschedulePrimarySelection(
      manualVanSelection ? dayOptions : [],
      dateKey,
      selectedPrimaryVanId,
      quantity,
      selectedOptionKey,
    ),
    [dateKey, dayOptions, manualVanSelection, quantity, selectedOptionKey, selectedPrimaryVanId],
  );
  const requiredMinutes = useMemo(() => {
    const fromAuthority = dayOptions.map(optionDurationMinutes).find((value) => value > 0) ?? 0;
    return fromAuthority || fallbackRequiredMinutes;
  }, [dayOptions, fallbackRequiredMinutes]);

  const allVanJobs = useMemo<VanJob[]>(() => dayAppointments.flatMap((item) => item.assignments
    .filter((assignment) => assignment.status !== 'cancelled')
    .map((assignment) => ({ appointment: item, assignment }))), [dayAppointments]);

  const vanIds = useMemo(() => {
    const ids = new Set<string>();
    capacityState?.vans.forEach((_van, id) => ids.add(id));
    allVanJobs.forEach((entry) => ids.add(entry.assignment.vanId));
    dayOptions.forEach((option) => option.assignments.forEach((assignment) => ids.add(assignment.vanId)));
    return [...ids].filter((id) => /^VAN-\d+$/i.test(id)).sort((a, b) => vanNumber(a) - vanNumber(b));
  }, [allVanJobs, capacityState, dayOptions]);

  useEffect(() => {
    const sequence = ++requestSequence.current;
    setSelectedOptionKey('');
    setSelectedPrimaryVanId('');
    setError('');
    setScheduleWarning('');

    const cachedContext = peekVisualScheduleDay(dateKey);
    if (cachedContext) {
      setDayAppointments(cachedContext.appointments);
      setCapacityState(cachedContext.capacityState);
      setContextLoading(false);
    } else {
      setContextLoading(true);
    }

    const cachedAvailability = availabilityCache.current.get(dateKey);
    if (cachedAvailability) {
      setAvailability(cachedAvailability);
      setAvailabilityLoading(false);
      if (!cachedAvailability.available || !cachedAvailability.options.some((option) => option.date === dateKey)) {
        setScheduleWarning('No Van has a complete Booking Authority allocation for all required work on this date. You can inspect the schedule or move to another day.');
      }
    } else {
      setAvailability(null);
      setAvailabilityLoading(true);
      void loadAvailability(dateKey).then((result) => {
        availabilityCache.current.set(dateKey, result);
        if (requestSequence.current !== sequence) return;
        setAvailability(result);
        if (!result.available || !result.options.some((option) => option.date === dateKey)) {
          setScheduleWarning('No Van has a complete Booking Authority allocation for all required work on this date. You can inspect the schedule or move to another day.');
        }
      }).catch((cause) => {
        if (requestSequence.current !== sequence) return;
        setError(cause instanceof Error ? cause.message : 'Booking Authority availability could not be loaded.');
      }).finally(() => {
        if (requestSequence.current === sequence) setAvailabilityLoading(false);
      });
    }

    void loadVisualScheduleDay(dateKey).then((context) => {
      if (requestSequence.current !== sequence) return;
      setDayAppointments(context.appointments);
      setCapacityState(context.capacityState);
      setContextLoading(false);
      prefetchAdjacentVisualScheduleDays(dateKey);
    }).catch(() => {
      if (requestSequence.current !== sequence) return;
      setContextLoading(false);
      setScheduleWarning((current) => current || 'The live schedule context could not be loaded. Booking Authority remains the final capacity authority.');
    });
  }, [dateKey, availabilityRevision]);

  useEffect(() => {
    if (!manualVanSelection || !selectedPrimaryVanId) return;
    setSelectedOptionKey((current) => resolveManualReschedulePrimarySelection(
      dayOptions,
      dateKey,
      selectedPrimaryVanId,
      quantity,
      current,
    ).optionId);
  }, [dateKey, dayOptions, manualVanSelection, quantity, selectedPrimaryVanId]);

  const moveDay = (delta: number) => {
    const next = addDays(dateKey, delta);
    if (next < minDate) return;
    setDateKey(next);
  };

  const confirm = async (routeWarningAcknowledged: boolean) => {
    if (!availability?.offer || !selectedOption || !canConfirm || scheduling || availabilityLoading
      || needsRouteConfirmation !== routeWarningAcknowledged) return;
    setScheduling(true);
    setError('');
    try {
      await confirmSelection(availability, selectedOption, routeWarningAcknowledged);
    } catch (cause) {
      if (manualVanSelection && cause instanceof OfficeBookingRequestError && cause.reason === 'route-warning-changed') {
        availabilityCache.current.delete(dateKey);
        setAvailability(null);
        setSelectedOptionKey('');
        setSelectedPrimaryVanId('');
        setError('The route changed while you were choosing. Refresh availability to review the new route.');
      } else {
        setError(cause instanceof Error ? cause.message : 'The scheduling change could not be completed.');
      }
    } finally {
      setScheduling(false);
    }
  };

  const selectedPrimary = selectedOption ? optionPrimaryAssignment(selectedOption) : null;
  const selectedSupport = selectedOption ? optionSupportWindows(selectedOption) : [];
  const selectedDuration = selectedOption ? optionDurationMinutes(selectedOption) : requiredMinutes;
  const settings = getRuntimeSchedulingSettings();
  const closure = liveCompanyClosureReason(capacityState, dateKey);
  const allocationChoices = selectedPrimaryResolution.nextStep === 'time'
    ? selectedPrimaryResolution.completePrimaryChoices
    : selectedPrimaryResolution.supportChoices;
  const confirmDisabled = !selectedOption || !availability?.offer || availabilityLoading || !canConfirm || scheduling;

  return <div className={styles.overlay} role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !scheduling) onClose(); }}>
    <section className={styles.modal} role="dialog" aria-modal="true" aria-label={title}>
      <header className={styles.header}>
        <div><span className={styles.eyebrow}>BOOKING AUTHORITY · VISUAL CAPACITY</span><h2>{title}</h2><p>{subtitle}</p></div>
        <button type="button" className={styles.close} onClick={onClose} disabled={scheduling} aria-label="Close schedule picker">×</button>
      </header>

      <div className={styles.body}>
        <section className={styles.kpis}>
          <article><span>WORK</span><strong>{quantity} unit{quantity === 1 ? '' : 's'}</strong><small>{workLabel}</small></article>
          <article><span>REQUIRED WORK TIME</span><strong>{hoursLabel(requiredMinutes)}</strong><small>{dayOptions.length ? 'Based on Booking Authority allocation' : 'Recalculated when capacity is available'}</small></article>
          <article><span>ORIGINAL JOB</span><strong>{vanLabel(appointment.primaryVanId)} · {formatLongDate(appointment.dateKey)}</strong><small>{originalJobNote}</small></article>
        </section>

        {controls}

        <section className={styles.dayToolbar}>
          <button type="button" onClick={() => moveDay(-1)} disabled={dateKey <= minDate || scheduling}>← <span>Previous Day</span></button>
          <label><span>📅</span><input type="date" min={minDate} value={dateKey} disabled={scheduling} onChange={(event) => setDateKey(event.target.value)} /><strong>{formatLongDate(dateKey)}</strong></label>
          <button type="button" onClick={() => moveDay(1)} disabled={scheduling}><span>Next Day</span> →</button>
        </section>

        {closure ? <div className={styles.warning}><strong>{closure}</strong><span>This date is operationally closed. Navigate to another day.</span></div> : null}
        {availabilityLoading ? <div className={styles.info}><strong>Checking Booking Authority</strong><span>The live schedule is available while verified complete-match options are being calculated.</span></div> : null}
        {scheduleWarning ? <div className={styles.info}><strong>Capacity note</strong><span>{scheduleWarning}</span></div> : null}
        {error ? <div className={styles.error} role="alert"><strong>Attention</strong><span>{error}</span>
          {manualVanSelection && !availability && !availabilityLoading ? <button type="button" className={styles.cancel}
            onClick={() => setAvailabilityRevision((version) => version + 1)}>Refresh availability</button> : null}
        </div> : null}

        {manualVanSelection ? <section className={styles.assignmentBuilder} aria-label="Choose reschedule Vans">
          <div className={styles.assignmentStep}>
            <b>1</b>
            <div><strong>Choose the primary Van</strong><span>You decide which Van owns the appointment. No Van is selected automatically.</span></div>
          </div>
          <div className={styles.primaryChoices}>
            {manualPrimaryChoices.map((choice) => {
              const selected = selectedPrimaryVanId === choice.vanId;
              return <button
                key={choice.vanId}
                type="button"
                className={`${styles.primaryChoice} ${selected ? styles.primaryChoiceSelected : ''}`}
                aria-pressed={selected}
                disabled={scheduling}
                onClick={() => {
                  setSelectedPrimaryVanId(choice.vanId);
                  setSelectedOptionKey(resolveManualReschedulePrimarySelection(
                    dayOptions,
                    dateKey,
                    choice.vanId,
                    quantity,
                    choice.vanId === selectedPrimaryVanId ? selectedOptionKey : '',
                  ).optionId);
                }}
              >
                <span>{selected ? 'PRIMARY VAN' : 'CHOOSE AS PRIMARY'}</span>
                <strong>{choice.vanName || vanLabel(choice.vanId)}</strong>
                <small>{choice.quantity} of {quantity} work unit{choice.quantity === 1 ? '' : 's'} · {choice.slots} capacity spot{choice.slots === 1 ? '' : 's'}</small>
              </button>;
            })}
          </div>

          {selectedPrimaryChoice ? <div className={styles.coverageSummary}>
            <div><span>PRIMARY CAPACITY</span><strong>{selectedPrimaryChoice.quantity} work unit{selectedPrimaryChoice.quantity === 1 ? '' : 's'} · {selectedPrimaryChoice.slots} spots</strong></div>
            <div><span>STILL TO ASSIGN</span><strong>{selectedPrimaryResolution.remainingQuantity} work unit{selectedPrimaryResolution.remainingQuantity === 1 ? '' : 's'}</strong></div>
          </div> : <p className={styles.assignmentPrompt}>Select a primary Van to see exactly how much work remains and which support Vans can cover it.</p>}

          {selectedPrimaryResolution.nextStep === 'complete' ? <p className={styles.assignmentPrompt}>
            Complete allocation selected automatically. {selectedPrimaryChoice?.vanName || vanLabel(selectedPrimaryVanId)} covers all required work; no support Van is needed.
          </p> : selectedPrimaryResolution.nextStep === 'time' ? <>
            <p className={styles.assignmentPrompt}>This Van covers all required work without support. Choose the exact schedule time.</p>
            <div className={styles.supportChoices}>
              {allocationChoices.map((choice) => {
                const selected = selectedOptionKey === choice.optionId;
                return <button
                  key={choice.optionId}
                  type="button"
                  className={`${styles.supportChoice} ${selected ? styles.supportChoiceSelected : ''}`}
                  aria-pressed={selected}
                  disabled={scheduling}
                  onClick={() => setSelectedOptionKey(choice.optionId)}
                >
                  <span>{selected ? 'SCHEDULE SELECTED' : 'CHOOSE TIME'}</span>
                  <strong>{formatTime(choice.primaryStart)}–{formatTime(choice.primaryCapacityEnd)}</strong>
                  <small>{choice.primaryVanName} only · no support Van required</small>
                </button>;
              })}
            </div>
          </> : selectedPrimaryResolution.nextStep === 'support' ? <>
            <div className={styles.assignmentStep}>
              <b>2</b>
              <div><strong>Choose the support Van</strong><span>The primary Van does not cover all required work. Select the exact support allocation.</span></div>
            </div>
            <div className={styles.supportChoices}>
            {allocationChoices.map((choice) => {
              const option = manualRescheduleCandidateOption(dayOptions, dateKey, selectedPrimaryVanId, choice.optionId);
              if (!option) return null;
              const selected = selectedOptionKey === choice.optionId;
              const supportQuantity = choice.supportVans.reduce((sum, support) => sum + support.quantity, 0);
              const supportSlots = choice.supportVans.reduce((sum, support) => sum + support.slots, 0);
              const supportNames = choice.supportVans.map((support) => support.vanName || vanLabel(support.vanId)).join(' + ');
              return <button
                key={choice.optionId}
                type="button"
                className={`${styles.supportChoice} ${selected ? styles.supportChoiceSelected : ''}`}
                aria-pressed={selected}
                disabled={scheduling}
                onClick={() => setSelectedOptionKey(choice.optionId)}
              >
                <span>{selected ? 'COMPLETE ALLOCATION SELECTED' : 'CHOOSE SUPPORT'}</span>
                <strong>{supportNames}</strong>
                <small>Primary: {formatTime(choice.primaryStart)}–{formatTime(choice.primaryCapacityEnd)}</small>
                <small>{supportQuantity} remaining work unit{supportQuantity === 1 ? '' : 's'} · {supportSlots} support spot{supportSlots === 1 ? '' : 's'} · {choice.supportVans.map((support) => `${formatTime(support.start)}–${formatTime(support.capacityEnd || support.workEnd)}`).join(' · ')}</small>
              </button>;
            })}
            </div>
          </> : selectedPrimaryChoice ? <div className={styles.supportPlaceholder}>No complete allocation is available for this Van on the selected date.</div> : null}
        </section> : null}

        {contextLoading && !dayAppointments.length && !capacityState ? <div className={styles.loadingGrid}>{Array.from({ length: 5 }, (_, index) => <div key={index}><span /><span /><span /><span /></div>)}</div> : <div className={styles.vanScroller}>
          <div className={styles.vanGrid}>
            {vanIds.map((vanId) => {
              const crew = liveVanCrew(capacityState, vanId, dateKey);
              const dayStatus = visualVanDayStatus(capacityState, vanId, dateKey);
              const operational = !closure && dayStatus.operational;
              const jobs = allVanJobs.filter((entry) => entry.assignment.vanId === vanId);
              const candidates = operational ? optionsForVan(dayOptions, dateKey, vanId).filter((option) => {
                const window = candidateWindow(option);
                return visualOptionFitsVanPolicy(capacityState, vanId, dateKey, window.start, window.end);
              }) : [];
              const halfDay = Boolean(dayStatus.halfDay);
              const timelineStarts = liveOperationalStartTimes(
                capacityState,
                vanId,
                dateKey,
                settings.serviceStartTimes,
              );
              return <article key={vanId} className={`${styles.vanCard} ${candidates.length ? styles.hasMatch : ''}`}>
                <header>
                  <div><strong>{vanLabel(vanId)}</strong><span>{crew.label}</span></div>
                  <b className={operational ? styles.activeBadge : styles.offBadge} style={halfDay && operational ? { color: 'var(--warning)' } : undefined}>{closure ? 'UNAVAILABLE' : dayStatus.label}</b>
                </header>

                <div className={styles.matches}>
                  {manualVanSelection ? candidates.length ? <div className={styles.noMatch}>
                    <span>{selectedPrimaryVanId === vanId ? 'PRIMARY VAN SELECTED' : selectedSupport.some((support) => support.assignment.vanId === vanId) ? 'SUPPORT VAN SELECTED' : 'AVAILABLE FOR SELECTION'}</span>
                    <small>Choose this Van in the assignment steps above.</small>
                  </div> : <div className={styles.noMatch}><span>NO VALID ALLOCATION</span><small>{operational ? 'Inspect open slots or try another day.' : 'Van unavailable for this date.'}</small></div> : candidates.length ? candidates.map((option) => {
                    const key = optionKey(option);
                    const selected = selectedOptionKey === key;
                    const duration = optionDurationMinutes(option);
                    const support = optionSupportWindows(option);
                    return <button key={key} type="button" className={`${styles.match} ${selected ? styles.matchSelected : ''}`} aria-pressed={selected} onClick={() => setSelectedOptionKey(key)} disabled={scheduling}>
                      <span>✓ COMPLETE MATCH</span><strong>{candidateSummary(option)}</strong><small>{hoursLabel(duration)} available · fits required work</small>
                      {support.length ? <small>{support.map((item) => `${vanLabel(item.assignment.vanId)} support ${formatTime(item.start)}–${formatTime(item.capacityEnd || item.workEnd)}`).join(' · ')}</small> : null}
                    </button>;
                  }) : <div className={styles.noMatch}><span>NO COMPLETE MATCH</span><small>{operational ? 'Inspect open slots or try another day.' : 'Van unavailable for this date.'}</small></div>}
                </div>

                <div className={styles.timeline}>
                  {timelineStarts.map((slot) => {
                    const owned = jobs.find((entry) => jobOwnsCapacityStart(entry.assignment, slot));
                    const policyAvailable = !closure && visualVanSlotAvailableByPolicy(capacityState, vanId, dateKey, slot);
                    const blocked = manualVanSelection && internalBlockKeys?.has(`${vanId}|${slot}`);
                    const unverified = manualVanSelection && !internalBlockKeys && policyAvailable;
                    const isAvailable = policyAvailable && !owned && !blocked && !unverified;
                    const unavailableReason = blocked ? 'Internal block' : unverified ? 'Availability unverified'
                      : halfDay && !policyAvailable ? 'Half-day schedule' : 'Not available';
                    return <div key={slot} className={owned ? styles.bookedSlot : isAvailable ? styles.availableSlot : styles.closedSlot}>
                      <strong>{formatTime(slot)}–{formatTime(slotEnd(slot))}</strong>
                      <span>{owned ? owned.appointment.customer : isAvailable ? 'Available' : unavailableReason}</span>
                      <b>{owned ? 'Booked' : blocked ? 'Blocked' : unverified ? 'Unverified' : isAvailable ? 'Open' : 'Off'}</b>
                    </div>;
                  }).flatMap((row, index) => {
                    const previous = timelineStarts[index - 1];
                    const firstAfternoon = index > 0
                      && timeToMinutes(previous) < 12 * 60
                      && timeToMinutes(timelineStarts[index]) >= 12 * 60;
                    return firstAfternoon
                      ? [<div key="lunch" className={styles.lunch}><span>{formatTime(settings.lunchStart)}–{formatTime(settings.lunchEnd)}</span><strong>Lunch / Break</strong></div>, row]
                      : [row];
                  })}
                </div>
              </article>;
            })}
          </div>
        </div>}

        {!contextLoading && !vanIds.length ? <div className={styles.empty}><strong>No active Vans were found for this date.</strong><span>Booking Authority did not return a usable fleet view.</span></div> : null}
      </div>

      <footer className={styles.footer}>
        {needsRouteConfirmation ? <section className={styles.routeWarning} id={routeWarningId} role="status">
          <strong>Long distance between visits</strong>
          {routeWarnings.map((warning) => <p key={`${warning.vanId}|${warning.start}`}>
            {vanLabel(warning.vanId)} has a visit in <strong>{warning.fromZone}</strong> at {formatTime(warning.fromTime)}.
            {' '}This appointment is in <strong>{warning.toZone}</strong> at {formatTime(warning.start)}.
          </p>)}
          <strong>Do you want to use this route?</strong>
        </section> : null}
        <div className={styles.footerHint}><span>ⓘ</span><p><strong>{manualVanSelection ? 'You choose the primary Van and any support that is actually required; Booking Authority validates the complete allocation.' : 'Only complete Booking Authority matches are selectable.'}</strong> Open-looking slots are visual context; half-day and operational rules are enforced, and no slot becomes a reservation until the complete allocation is confirmed.</p></div>
        <div className={styles.selection}>
          <div><span>SELECTED OPTION</span>{selectedOption && selectedPrimary ? <><strong>{selectedPrimary.vanName || vanLabel(selectedPrimary.vanId)} · {formatLongDate(selectedOption.date)}</strong><small>{candidateSummary(selectedOption)} · {hoursLabel(selectedDuration)}{selectedSupport.length ? ` · support: ${selectedSupport.map((support) => support.assignment.vanName || vanLabel(support.assignment.vanId)).join(' + ')}` : ' · no support Van required'}</small></> : manualVanSelection && selectedPrimaryChoice ? <><strong>{selectedPrimaryChoice.vanName || vanLabel(selectedPrimaryChoice.vanId)} selected as primary</strong><small>{selectedPrimaryResolution.nextStep === 'time' ? 'Choose one available schedule time.' : selectedPrimaryResolution.nextStep === 'support' ? `${selectedPrimaryResolution.remainingQuantity} work unit${selectedPrimaryResolution.remainingQuantity === 1 ? '' : 's'} still need an exact support allocation.` : 'No complete allocation is available for this Van on the selected date.'}</small></> : <><strong>No allocation selected</strong><small>{manualVanSelection ? 'Choose the primary Van. Support is requested only when the primary cannot cover all work.' : 'Select a green complete-match block above.'}</small></>}</div>
          <div className={styles.workSummary}><span>WORK SUMMARY</span><strong>{quantity} {workLabel} unit{quantity === 1 ? '' : 's'}</strong><small>{footerNote}</small></div>
          <div className={styles.actions}>
            <button type="button" className={styles.cancel} onClick={onClose} disabled={scheduling}>Cancel</button>
            {needsRouteConfirmation ? <button key="approve-route" type="button" className={styles.confirm}
              aria-describedby={routeWarningId} disabled={confirmDisabled} onClick={() => void confirm(true)}>
              {scheduling ? confirmingLabel : `Yes, ${confirmLabel.toLowerCase()}`}
            </button> : <button key="confirm" type="button" className={styles.confirm}
              disabled={confirmDisabled} onClick={() => void confirm(false)}>{scheduling ? confirmingLabel : confirmLabel}</button>}
          </div>
        </div>
      </footer>
    </section>
  </div>;
}

export function RemainingWorkSchedulePicker({ appointment, canonical, outcome, onClose, onScheduled }: RemainingProps) {
  const today = currentArubaDateKey();
  const customerId = text(canonical.customerId) || appointment.customerId || '';
  const propertyId = text(canonical.propertyId) || appointment.siteId || '';
  const workLines = outcome.remainingWorkLines as OfficeBookingWorkLine[];
  const perUnit = Number(appointment.durationMinutesPerUnit || 0);
  const manual = workLines.reduce((sum, line) => sum + Math.max(0, Number(line.manualDurationMinutes) || 0), 0);
  const fallbackRequiredMinutes = perUnit > 0 ? perUnit * outcome.remainingQuantity : manual;

  return <VisualCapacitySchedulePicker
    appointment={appointment}
    title="Schedule Remaining Work"
    subtitle={`${appointment.customer} · ${outcome.remainingQuantity} ${appointment.workLabel || 'work'} unit${outcome.remainingQuantity === 1 ? '' : 's'} remaining`}
    quantity={outcome.remainingQuantity}
    workLabel={appointment.workLabel || workLines[0]?.presetId.replaceAll('_', ' ') || 'work'}
    workLines={workLines}
    initialDate={laterDate(today, addDays(appointment.dateKey, 1))}
    minDate={today}
    originalJobNote="Partial completion recorded"
    fallbackRequiredMinutes={fallbackRequiredMinutes}
    confirmLabel="Confirm Reassignment"
    confirmingLabel="Reassigning…"
    footerNote="Follow-up will stay linked to the original appointment."
    loadAvailability={(target) => {
      if (!customerId || !propertyId || !workLines.length) return Promise.reject(new Error('The remaining work is missing its canonical customer, property, or work definition.'));
      return checkOfficeCreateAvailability({
        requestId: createPartialOutcomeRequestId('remaining-visual-availability'),
        sourcePartialAppointmentId: appointment.id,
        customerId,
        propertyId,
        workLines,
        requestedDate: target,
        requestedTime: '',
        requiredVanId: '',
        customerFacingDescription: workLines.map((line) => line.customerFacingDescription).filter(Boolean).join('; '),
        technicianInstructions: workLines.map((line) => line.technicianInstructions).filter(Boolean).join('; '),
        notes: `Remaining work from partial completion of appointment ${appointment.id}.`,
      });
    }}
    confirmSelection={async (availability, option) => {
      if (!availability.offer) throw new Error('Booking Authority did not return a valid offer.');
      await scheduleOfficeRemainingWork({
        appointmentId: appointment.id,
        requestId: createPartialOutcomeRequestId('remaining-schedule'),
        offerId: availability.offer.id,
        offerVersion: availability.offer.version,
        optionId: option.id,
      });
      await onScheduled();
    }}
    onClose={onClose}
  />;
}

export function AppointmentRescheduleSchedulePicker({ appointment, onClose, onRescheduled }: RescheduleProps) {
  const today = currentArubaDateKey();
  const [canonical, setCanonical] = useState<CanonicalAppointment | null>(null);
  const [canonicalError, setCanonicalError] = useState('');
  const [reason, setReason] = useState('Customer requested another date');
  const [note, setNote] = useState('');

  useEffect(() => {
    let active = true;
    void getOfficeAppointment(appointment.id).then((result) => {
      if (active) setCanonical(result.appointment as CanonicalAppointment);
    }).catch((cause) => {
      if (active) setCanonicalError(cause instanceof Error ? cause.message : 'The canonical appointment could not be loaded.');
    });
    return () => { active = false; };
  }, [appointment.id]);

  if (!canonical) {
    return <div className={styles.overlay} role="presentation"><section className={styles.modal} role="dialog" aria-modal="true" aria-label="Reschedule appointment"><header className={styles.header}><div><span className={styles.eyebrow}>BOOKING AUTHORITY · VISUAL CAPACITY</span><h2>Reschedule Appointment</h2><p>{appointment.customer}</p></div><button type="button" className={styles.close} onClick={onClose}>×</button></header><div className={styles.body}>{canonicalError ? <div className={styles.error}><strong>Attention</strong><span>{canonicalError}</span></div> : <div className={styles.loadingGrid}>{Array.from({ length: 5 }, (_, index) => <div key={index}><span /><span /><span /><span /></div>)}</div>}</div></section></div>;
  }

  const workLines = canonicalWorkLines(canonical.workLines);
  const customerId = text(canonical.customerId) || appointment.customerId || '';
  const propertyId = text(canonical.propertyId) || appointment.siteId || '';
  const quantity = workLines.reduce((sum, line) => sum + line.quantity, 0) || appointment.totalQuantity;
  const fallbackRequiredMinutes = Number(appointment.scheduledDurationMinutes || 0)
    || (Number(appointment.durationMinutesPerUnit || 0) > 0 ? Number(appointment.durationMinutesPerUnit) * quantity : 0);
  const inputStyle = { width: '100%', boxSizing: 'border-box' as const, border: '1px solid var(--border)', borderRadius: 8, padding: 8, color: 'var(--text)', background: 'var(--surface-2)', font: 'inherit', fontSize: 12 };

  return <VisualCapacitySchedulePicker
    appointment={appointment}
    title={appointment.status === 'temporary_hold' ? 'Move Temporary Hold' : 'Reschedule Appointment'}
    subtitle={`${appointment.customer} · move the existing appointment without recreating it`}
    quantity={quantity}
    workLabel={appointment.workLabel || 'scheduled work'}
    workLines={workLines}
    initialDate={laterDate(today, appointment.dateKey)}
    minDate={today}
    originalJobNote="Current appointment"
    fallbackRequiredMinutes={fallbackRequiredMinutes}
    controls={<section style={{ display: 'grid', gridTemplateColumns: 'minmax(220px, .7fr) minmax(320px, 1.3fr)', gap: 10, marginBottom: 10, padding: 10, border: '1px solid var(--border)', borderRadius: 12, background: 'var(--surface)' }}>
      <label style={{ display: 'grid', gap: 5 }}><span style={{ color: 'var(--muted)', fontSize: 10, fontWeight: 850, letterSpacing: '.05em' }}>RESCHEDULE REASON</span><select value={reason} onChange={(event) => setReason(event.target.value)} style={inputStyle}><option value="">Select reason</option>{rescheduleReasons.map((item) => <option key={item}>{item}</option>)}</select></label>
      <label style={{ display: 'grid', gap: 5 }}><span style={{ color: 'var(--muted)', fontSize: 10, fontWeight: 850, letterSpacing: '.05em' }}>INTERNAL NOTE</span><input value={note} onChange={(event) => setNote(event.target.value)} placeholder="Optional operational context" style={inputStyle} /></label>
    </section>}
    canConfirm={Boolean(reason)}
    confirmLabel={appointment.status === 'temporary_hold' ? 'Confirm Hold Move' : 'Confirm Reschedule'}
    confirmingLabel="Rescheduling…"
    footerNote="The same appointment and Work Order relationship will be preserved."
    manualVanSelection
    loadAvailability={(target) => {
      if (!customerId || !propertyId || !workLines.length) return Promise.reject(new Error('This appointment is missing its canonical customer, property, or work definition.'));
      return checkOfficeRescheduleAvailability({
        appointmentId: appointment.id,
        requestId: createOfficeLifecycleRequestId('visual-reschedule-availability'),
        customerId,
        propertyId,
        workLines,
        requestedDate: target,
        includeRequestedDateAlternatives: true,
        customerFacingDescription: sharedWorkText(workLines, 'customerFacingDescription') || appointment.customerFacingDescription,
        technicianInstructions: sharedWorkText(workLines, 'technicianInstructions') || appointment.technicianInstructions,
        changeKind: 'customer_reschedule',
      });
    }}
    confirmSelection={async (availability, option, routeWarningAcknowledged) => {
      if (!availability.offer) throw new Error('Booking Authority did not return a valid reschedule offer.');
      const result = await rescheduleOfficeAppointment({
        appointmentId: appointment.id,
        requestId: createOfficeLifecycleRequestId('visual-reschedule'),
        offerId: availability.offer.id,
        offerVersion: availability.offer.version,
        optionId: option.id,
        ...(routeWarningAcknowledged ? { routeWarningAcknowledged: true } : {}),
        reason,
        note,
        changeKind: 'customer_reschedule',
      });
      await onRescheduled(result?.scheduleChanges);
    }}
    onClose={onClose}
  />;
}
