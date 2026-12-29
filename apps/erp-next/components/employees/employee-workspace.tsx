'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useAuth } from '@/components/auth/auth-provider';
import {
  loadCanonicalOperationsState,
  staffDisplayName,
  type CanonicalOperationsState,
  type CanonicalStaffProfile,
} from '@/lib/canonical-operations';
import {
  ATTENDANCE_STATUS_LABELS,
  dateKey,
  employmentOverlapsPayrollPeriod,
  hasAttendanceTimeChange,
  hasRecordedWork,
  usesRecordedWork,
  loadEmployeeAttendanceState,
  payrollPeriodBounds,
  saveAttendanceDay,
  requiresAttendanceChangeReason,
  validateWorkedOvertime,
  scheduleForAttendanceDraft,
  workIntervalsForDraft,
  updateAttendanceClockDraft,
  actualWorkedMinutesForDraft,
  saveSalaryAdvance,
  type AttendanceDayDraft,
  type AttendanceExceptionKind,
  type AttendancePaymentTreatment,
  type AttendanceStatus,
  type EmployeeAttendanceState,
  type EmployeeSalaryAdvance,
  type SalaryAdvanceMethod,
} from '@/lib/employee-attendance';
import {
  attendanceExceptionKindLabel,
  calculateAttendancePay,
  overtimeRateTotals,
  validateOvertimePayAllocations,
  scheduledBreakMinutes,
  hasValidWorkedTimeRange,
} from '@/lib/employee-attendance-calculation';
import { deriveAttendanceDay, summarizeAttendancePeriod } from '@/lib/employee-attendance-policy';
import { belongsToPayrollPeriod, calculatePayrollDay, payrollPeriodFromDates, payrollReportEmployees, shiftPayrollPeriod, summarizeEmployee } from '@/lib/employee-payroll';
import { downloadPayrollAccountingPdf } from '@/lib/payroll-accounting-pdf';
import { employeeVan as resolveEmployeeVan } from '@/lib/employee-work-schedule';
import { EmployeeDirectoryOverview, type EmployeeDirectoryPeriodSummary } from './employee-directory-overview';
import { EmployeeProfileDialog } from './employee-profile-dialog';
import { EmployeeAttendanceShiftEditor } from './employee-attendance-shift-editor';
import { EmployeeAttendanceIntervalEditor } from './employee-attendance-interval-editor';
import { EmployeeBonusesPanel } from './employee-bonuses-panel';
import { payrollBonusReport } from '@/lib/employee-bonuses';
import { activeSalaryAdvance } from '@/lib/employee-advances';
import { PayrollInputActions } from './payroll-input-actions';
import styles from './employee-attendance-command-center.module.css';
import bonusStyles from './employee-bonuses-panel.module.css';

const STATUS_OPTIONS = Object.keys(ATTENDANCE_STATUS_LABELS) as AttendanceStatus[];
const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
type WorkspaceTab = 'overview' | 'calendar' | 'advances' | 'bonuses';
type IconName = 'clock' | 'timer' | 'heart' | 'ban' | 'vacation' | 'wallet' | 'calendar' | 'user' | 'bolt' | 'briefcase';
type EmployeePeriodSummary = {
  employee: CanonicalStaffProfile;
  vanLabel: string;
  scheduled: number;
  regular: number;
  overtime: number;
  overtime150: number;
  overtime200: number;
  overtimeUnassigned: number;
  overtimeRateReviewRequired: boolean;
  ao: number;
  vacation: number;
  nwnp: number;
  paidFree: number;
  lateMinutes: number;
  advances: number;
  recordedDays: number;
  exceptionDays: number;
};
type CalendarCell = { date: string; inPeriod: boolean };

export function EmployeeWorkspace() {
  const { principal } = useAuth();
  const canManageSensitiveAttendance = principal.role === 'super_admin' || principal.capabilities.has('payroll_sensitive.view');
  const canManageEmployees = principal.capabilities.has('employees.manage');
  const today = dateKey(new Date());
  const quickActionsRef = useRef<HTMLDetailsElement>(null);
  const [operations, setOperations] = useState<CanonicalOperationsState | null>(null);
  const [attendance, setAttendance] = useState<EmployeeAttendanceState>({ payrollSettings: [], timesheets: [], advances: [] });
  const [loading, setLoading] = useState(true);
  const [payrollLoaded, setPayrollLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [tab, setTab] = useState<WorkspaceTab>('overview');
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('tab') === 'calendar') setTab('calendar');
  }, []);
  const [periodAnchor, setPeriodAnchor] = useState(today);
  const [selectedEmployeeId, setSelectedEmployeeId] = useState('');
  const [allEmployees, setAllEmployees] = useState(false);
  const [selectedDate, setSelectedDate] = useState(today);
  const [draft, setDraft] = useState<AttendanceDayDraft | null>(null);
  const [advanceDraft, setAdvanceDraft] = useState({ employeeId: '', date: today, amount: '', method: 'Bank Transfer' as SalaryAdvanceMethod, reference: '', notes: '' });
  const [profileTargetId, setProfileTargetId] = useState<string | null | undefined>(undefined);
  const [quickActionsOpen, setQuickActionsOpen] = useState(false);

  const load = useCallback(async (showLoading = true) => {
    if (showLoading) setLoading(true);
    setError('');
    try {
      const canonical = await loadCanonicalOperationsState();
      setOperations(canonical);
      const active = canonical.staffProfiles.filter((profile) => profile.active !== false);
      const first = active[0] ?? canonical.staffProfiles[0];
      setSelectedEmployeeId((current) => canonical.staffProfiles.some((profile) => profile.id === current) ? current : first?.id ?? '');
      if (canManageSensitiveAttendance) {
        try { setAttendance(await loadEmployeeAttendanceState()); setPayrollLoaded(true); }
        catch (cause) { setPayrollLoaded(false); setError(`Attendance/payroll records are restricted or unavailable: ${errorText(cause)}`); }
      }
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      if (showLoading) setLoading(false);
    }
  }, [canManageSensitiveAttendance]);

  useEffect(() => { void load(true); }, [load]);

  useEffect(() => {
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!quickActionsOpen) return;
      const target = event.target;
      if (target instanceof Node && !quickActionsRef.current?.contains(target)) setQuickActionsOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setQuickActionsOpen(false);
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer);
    window.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer);
      window.removeEventListener('keydown', closeOnEscape);
    };
  }, [quickActionsOpen]);

  const period = useMemo(() => payrollPeriodBounds(periodAnchor), [periodAnchor]);
  const employees = useMemo(() => (operations?.staffProfiles ?? []).filter(profile => tab === 'calendar'
    ? belongsToPayrollPeriod(profile, period.start, period.end, attendance.timesheets)
    : profile.active !== false), [operations, tab, period, attendance.timesheets]);
  // Report evidence may retain an archived employee. Only employment
  // overlapping this specific period qualifies them for a new advance.
  const profilesById = useMemo(() => new Map(operations?.staffProfiles.map(profile => [profile.id, profile] as const)), [operations]);
  const advanceEmployees = useMemo(() => canManageSensitiveAttendance && payrollLoaded
    ? (operations?.staffProfiles ?? []).filter(profile => employmentOverlapsPayrollPeriod(profile, period.start, period.end))
    : [], [operations, period, canManageSensitiveAttendance, payrollLoaded]);
  const advanceEmployee = advanceEmployees.find(profile => profile.id === advanceDraft.employeeId);
  const advanceDateInPeriod = advanceDraft.date >= period.start && advanceDraft.date <= period.end;
  const selectedEmployee = allEmployees ? null : employees.find((profile) => profile.id === selectedEmployeeId) ?? employees[0] ?? null;
  const bonusReport = useMemo(() => payrollBonusReport(attendance.payrollSettings, operations?.staffProfiles ?? [], period), [attendance.payrollSettings, operations?.staffProfiles, period]);
  const accountingEmployees = useMemo(() => payrollReportEmployees(
    operations?.staffProfiles ?? [], period, attendance, bonusReport.byEmployee,
  ), [operations?.staffProfiles, period, attendance, bonusReport.byEmployee]);
  const calendarCells = useMemo(() => payrollCalendarDays(period.start, period.end), [period.end, period.start]);

  useEffect(() => {
    if (selectedDate < period.start || selectedDate > period.end) setSelectedDate(period.end);
  }, [period.end, period.start, selectedDate]);

  const employeeVan = useCallback((profile: CanonicalStaffProfile | null) => {
    if (!operations || !profile) return null;
    return resolveEmployeeVan(profile, operations.vans);
  }, [operations]);

  const recordsFor = useCallback((profile: CanonicalStaffProfile, date: string) => {
    if (!operations) throw new Error('Employee operations state is not loaded.');
    return deriveAttendanceDay({ employee: profile, date, operations, attendance });
  }, [attendance, operations]);

  const buildDraft = useCallback((profile: CanonicalStaffProfile, date: string) => {
    const record = recordsFor(profile, date);
    const defaultBreak = scheduledBreakMinutes(record.schedule);
    const status = record.status ?? 'Day Off';
    const recordedAllocations = record.entry?.overtimePayAllocations;
    const editableAllocations = Array.isArray(recordedAllocations) && recordedAllocations.every((row) => row && [150, 200].includes(row.rate) && Number.isInteger(row.minutes) && row.minutes > 0) ? recordedAllocations : undefined;
    const exceptionHours = status === 'Sick' ? record.entry?.aoHours : status === 'Vacation' ? record.entry?.vacationHours : status === 'Absent' ? record.entry?.noWorkNoPayHours : undefined;
    return {
      status,
      clockInTime: record.entry?.clockInTime ?? record.schedule.startTime,
      clockOutTime: record.entry?.clockOutTime ?? record.schedule.endTime,
      breakMinutes: record.entry?.breakMinutes ?? defaultBreak,
      overtimeMinutes: record.entry?.overtimeMinutes ?? Math.round((record.entry?.overtimeHours ?? 0) * 60),
      exceptionHours: exceptionHours ?? (['Sick', 'Vacation', 'Absent'].includes(status) ? record.schedule.scheduledMinutes / 60 : undefined),
      attendanceExceptionClassifications: record.entry?.attendanceExceptions?.map((segment) => ({
        kind: segment.kind,
        treatment: segment.treatment,
        reason: segment.reason,
      })) ?? [],
      notes: record.entry?.notes ?? record.absence?.notes ?? '',
      workIntervals: record.entry?.workIntervals?.map((row) => ({ ...row })),
      partTimePremium: record.entry?.partTimePremium,
      attendanceShiftOverride: record.entry?.attendanceShiftOverride ? { ...record.entry.attendanceShiftOverride } : undefined,
      overtimePayAllocations: editableAllocations?.length ? editableAllocations.map((row) => ({ ...row })) : undefined,
      changeReason: '',
    } satisfies AttendanceDayDraft;
  }, [recordsFor]);

  useEffect(() => { setDraft(selectedEmployee ? buildDraft(selectedEmployee, selectedDate) : null); }, [buildDraft, selectedDate, selectedEmployee]);

  const periodSummaries = useMemo<EmployeePeriodSummary[]>(() => {
    if (!operations) return [];
    return employees.map((employee) => {
      const summary = summarizeAttendancePeriod({ employee, period, operations, attendance });
      const advances = (attendance.advances ?? []).filter((advance) => activeSalaryAdvance(advance) && advance.employeeId === employee.id && advance.payrollPeriodId === period.id);
      const van = employeeVan(employee);
      return {
        employee,
        vanLabel: van?.name ?? van?.id ?? employee.primaryVanId ?? 'UNASSIGNED',
        ...summary,
        advances: advances.reduce((sum, advance) => sum + (advance.amount ?? 0), 0),
      };
    });
  }, [attendance, employeeVan, employees, operations, period]);

  const directorySummaries = useMemo<EmployeeDirectoryPeriodSummary[]>(() => periodSummaries.map((summary) => ({
    employeeId: summary.employee.id,
    overtime: summary.overtime,
    ao: summary.ao,
    vacation: summary.vacation,
    nwnp: summary.nwnp,
    lateMinutes: summary.lateMinutes,
    advances: summary.advances,
    exceptionDays: summary.exceptionDays,
  })), [periodSummaries]);

  const totals = useMemo(() => periodSummaries.reduce((acc, row) => ({
    overtime: acc.overtime + row.overtime,
    ao: acc.ao + row.ao,
    vacation: acc.vacation + row.vacation,
    nwnp: acc.nwnp + row.nwnp,
    advances: acc.advances + row.advances,
  }), { overtime: 0, ao: 0, vacation: 0, nwnp: 0, advances: 0 }), [periodSummaries]);

  const periodAdvances = useMemo(() => (attendance.advances ?? []).filter((advance) => activeSalaryAdvance(advance) && advance.payrollPeriodId === period.id).sort((a, b) => b.date.localeCompare(a.date)), [attendance.advances, period.id]);
  const ledgerAdvances = useMemo(() => !canManageSensitiveAttendance || !payrollLoaded ? [] : (attendance.advances ?? [])
    .filter(advance => advance.payrollPeriodId === period.id && (!advanceEmployee || advance.employeeId === advanceEmployee.id))
    .sort((a, b) => b.date.localeCompare(a.date)), [attendance.advances, period.id, advanceEmployee, canManageSensitiveAttendance, payrollLoaded]);
  const visibleActiveAdvances = ledgerAdvances.filter(activeSalaryAdvance);
  const selectedSummary = periodSummaries.find((summary) => summary.employee.id === selectedEmployee?.id);
  const calendarSummary = allEmployees ? periodSummaries.reduce((sum, row) => ({
    scheduled: sum.scheduled + row.scheduled, regular: sum.regular + row.regular,
    overtime: sum.overtime + row.overtime, exceptionDays: sum.exceptionDays + row.exceptionDays,
    recordedDays: sum.recordedDays + row.recordedDays,
  }), { scheduled: 0, regular: 0, overtime: 0, exceptionDays: 0, recordedDays: 0 }) : selectedSummary;
  const dailyEmployeeRows = useMemo(() => !operations || tab !== 'calendar' || !allEmployees || !payrollLoaded || !canManageSensitiveAttendance ? [] : employees.map((employee) => ({
    employee, day: calculatePayrollDay({ employee, date: selectedDate, operations, attendance }),
  })), [operations, tab, allEmployees, payrollLoaded, canManageSensitiveAttendance, employees, selectedDate, attendance]);
  const dailyTotals = dailyEmployeeRows.reduce((sum, { day }) => ({
    regular: sum.regular + day.regularHours, overtime: sum.overtime + day.overtimeHours,
    overtime150: sum.overtime150 + (day.overtime150Hours ?? 0), overtime200: sum.overtime200 + (day.overtime200Hours ?? 0),
  }), { regular: 0, overtime: 0, overtime150: 0, overtime200: 0 });
  const selectedRecord = selectedEmployee ? recordsFor(selectedEmployee, selectedDate) : null;
  const attendanceInputsChanged = Boolean(selectedRecord && draft && (selectedRecord.entry
    ? !usesRecordedWork(draft, selectedRecord.schedule, selectedRecord.entry)
    : hasAttendanceTimeChange(selectedRecord.schedule, draft) || draft.workIntervals?.length || draft.attendanceShiftOverride || draft.partTimePremium));
  const selectedCalculation = (() => {
    if (!selectedRecord || !draft) return { variance: null, schedule: undefined, error: '' };
    try {
      const schedule = scheduleForAttendanceDraft(selectedRecord.schedule, draft);
      const workIntervals = workIntervalsForDraft(draft);
      if (['Present', 'Late'].includes(draft.status) && draft.clockInTime && draft.clockOutTime && !workIntervals && !hasValidWorkedTimeRange(draft.clockInTime, draft.clockOutTime)) throw new Error('Clock Out must follow Clock In. Select Clock out next day for overnight work.');
      const variance = calculateAttendancePay({ workDate: selectedDate, schedule, partTimePremium: draft.partTimePremium, clockInTime: draft.clockInTime, clockOutTime: draft.clockOutTime, breakMinutes: draft.breakMinutes, workIntervals, workSegments: selectedRecord.entry?.workOrderAttendanceSegments });
      // Offer an audited correction without repricing a saved day on open.
      let correction: { regular: number; overtime: number; missing: number } | undefined;
      if (selectedRecord.entry && !attendanceInputsChanged) {
        const entry = selectedRecord.entry;
        const recordedOt = entry.overtimeMinutes ?? Math.round(entry.overtimeHours * 60);
        const recordedMissing = (entry.attendanceExceptions ?? []).reduce((sum, row) => sum + row.minutes, 0);
        if (schedule.scheduledMinutes > 0 && hasRecordedWork(entry) && !selectedRecord.absence
          && (recordedOt !== variance.overtimeMinutes || recordedMissing !== variance.missingScheduledMinutes
            || Math.round(entry.regularHours * 60) !== variance.regularWorkedMinutes)) {
          correction = { regular: variance.regularWorkedMinutes, overtime: variance.overtimeMinutes, missing: variance.missingScheduledMinutes };
        }
        variance.overtimeMinutes = recordedOt;
        variance.workedMinutes = selectedRecord.entry.workedMinutes ?? variance.workedMinutes;
        variance.missingSegments = selectedRecord.entry.attendanceExceptions ?? [];
        variance.missingScheduledMinutes = recordedMissing;
      }
      return { variance, schedule, correction, error: '' };
    } catch (cause) { return { variance: null, schedule: undefined, error: cause instanceof Error ? cause.message : 'Review the work intervals.' }; }
  })();
  const correction = selectedCalculation.correction;
  const selectedVariance = selectedCalculation.variance;
  const selectedSchedule = selectedCalculation.schedule ?? selectedRecord?.schedule;
  const selectedRates = overtimeRateTotals({ overtimeMinutes: selectedVariance?.overtimeMinutes ?? 0, overtimePayAllocations: draft?.overtimePayAllocations ?? selectedRecord?.entry?.overtimePayAllocations });
  const intervalSaveError = (() => {
    if (selectedCalculation.error) return selectedCalculation.error;
    if (!draft) return '';
    try {
      if (selectedSchedule) validateWorkedOvertime(draft, selectedSchedule, selectedVariance?.overtimeMinutes ?? 0);
      if (draft.overtimePayAllocations === undefined && overtimeRateTotals(selectedRecord?.entry).requiresReview) return 'Recorded overtime rates need review. Select a complete, valid allocation before saving.';
      if (draft.overtimePayAllocations !== undefined) validateOvertimePayAllocations(draft.overtimePayAllocations, selectedVariance?.overtimeMinutes ?? 0);
      if (requiresAttendanceChangeReason(draft, selectedRecord?.entry) && !draft.changeReason?.trim()) return 'Enter a reason for this attendance or overtime-rate change.';
      return '';
    } catch (cause) { return cause instanceof Error ? cause.message : 'Review the overtime allocation.'; }
  })();
  const workedStatus = draft?.status === 'Present' || draft?.status === 'Late';
  const detectedAttendanceExceptions = workedStatus ? selectedVariance?.missingSegments ?? [] : [];
  const partialWorkday = detectedAttendanceExceptions.some((segment) => segment.kind === 'partial_day');
  const selectedWorkedMinutes = !selectedCalculation.error && !attendanceInputsChanged && selectedRecord?.assumedRegular && !selectedRecord.entry && draft?.status === 'Present' && !detectedAttendanceExceptions.length && !(selectedVariance?.overtimeMinutes ?? 0)
    ? selectedRecord.schedule.scheduledMinutes
    : selectedVariance?.workedMinutes ?? 0;
  const actualWorkDuringError = selectedCalculation.error && draft ? actualWorkedMinutesForDraft(selectedDate, draft, selectedRecord?.entry?.workOrderAttendanceSegments) : null;
  const selectedExceptionHours = Math.max(0, Number(draft?.exceptionHours) || 0);
  const selectedRegularHours = selectedRecord && draft
    ? workedStatus
      ? selectedRecord.entry && !attendanceInputsChanged ? selectedRecord.entry.regularHours : (selectedVariance?.regularWorkedMinutes ?? 0) / 60
      : Math.max(0, selectedRecord.schedule.scheduledMinutes / 60 - (['Sick', 'Vacation', 'Absent'].includes(draft.status) ? selectedExceptionHours : 0))
    : 0;
  const partialTreatmentTotals = detectedAttendanceExceptions.reduce((total, segment) => {
    const classification = draft?.attendanceExceptionClassifications?.find((item) => item.kind === segment.kind);
    if (classification?.treatment === 'paid') total.paid += segment.minutes;
    if (classification?.treatment === 'no_work_no_pay') total.unpaid += segment.minutes;
    return total;
  }, { paid: 0, unpaid: 0 });
  const incompleteAttendanceException = detectedAttendanceExceptions.some((segment) => {
    const classification = draft?.attendanceExceptionClassifications?.find((item) => item.kind === segment.kind);
    return !classification?.treatment || !classification.reason?.trim();
  });
  const normalScheduleNeedsNoRecord = Boolean(selectedRecord?.assumedRegular
    && draft?.status === 'Present'
    && !draft.workIntervals?.length
    && !draft.attendanceShiftOverride
    && !hasAttendanceTimeChange(selectedRecord.schedule, draft)
    && (selectedVariance?.overtimeMinutes ?? 0) === 0
    && detectedAttendanceExceptions.length === 0
    && !draft?.notes.trim());
  const selectedAbsenceRanges = useMemo(() => (operations?.staffAbsences ?? []).filter((item) => item.staffId === selectedEmployee?.id && item.active !== false).sort((a, b) => String(b.fromDate ?? '').localeCompare(String(a.fromDate ?? ''))).slice(0, 4), [operations?.staffAbsences, selectedEmployee?.id]);
  const activeSectionLabel = tab === 'calendar' ? 'Employee Calendar' : tab === 'advances' ? 'Salary Advances' : tab === 'bonuses' ? 'Bonuses' : 'Overview';

  async function refreshAfterEmployeeChange(employeeId?: string) {
    if (employeeId) { setAllEmployees(false); setSelectedEmployeeId(employeeId); }
    await load(false);
  }

  function selectPayrollDate(date: string) {
    const next = payrollPeriodBounds(date);
    if (next.id !== period.id) {
      // Do not carry a former employee, an amount or a receipt into another payroll.
      setAdvanceDraft({ employeeId: '', date: today >= next.start && today <= next.end ? today : next.end,
        amount: '', method: 'Bank Transfer', reference: '', notes: '' });
      setMessage('');
      if (tab === 'advances' && payrollLoaded) setError('');
    }
    setPeriodAnchor(date);
    setSelectedDate(date);
  }

  function movePayrollPeriod(offset: number) {
    selectPayrollDate(shiftPayrollPeriod(payrollPeriodFromDates(period.start, period.end), offset).endDate);
  }

  function goToToday() {
    selectPayrollDate(today);
  }

  function updateAttendanceClassification(kind: AttendanceExceptionKind, changes: { treatment?: AttendancePaymentTreatment; reason?: string }) {
    if (!draft) return;
    const current = draft.attendanceExceptionClassifications ?? [];
    const existing = current.find((item) => item.kind === kind);
    const next = existing
      ? current.map((item) => item.kind === kind ? { ...item, ...changes } : item)
      : [...current, { kind, ...changes }];
    setDraft({ ...draft, attendanceExceptionClassifications: next });
  }

  function exportAccountingCsv() {
    if (!operations || !payrollLoaded || bonusReport.issues.length) { setError('Load all payroll records and resolve bonus warnings before exporting.'); return; }
    const headers = ['Employee', 'Role', 'Van / Team', 'Scheduled Hours', 'Regular Hours', 'Overtime Hours', 'AO Hours', 'Vacation Hours', 'NWNP Hours', 'Paid Free Hours', 'Salary Advances Afl', 'Late Minutes', 'Exception Days', 'Manual Records', 'Bonuses Afl', 'Bonus Details', 'Regular OT 150%', 'Special OT 200%', 'OT Rate Review'];
    const rows = accountingEmployees.map((employee) => {
      const summary = summarizeAttendancePeriod({ employee, period, operations, attendance });
      const advances = periodAdvances.filter((advance) => advance.employeeId === employee.id).reduce((sum, advance) => sum + advance.amount, 0);
      return [staffDisplayName(employee), employee.role ?? '', employeeVan(employee)?.name ?? 'UNASSIGNED', summary.scheduled.toFixed(2), summary.regular.toFixed(2), summary.overtime.toFixed(2), summary.ao.toFixed(2), summary.vacation.toFixed(2), summary.nwnp.toFixed(2), summary.paidFree.toFixed(2), advances.toFixed(2), String(summary.lateMinutes), String(summary.exceptionDays), String(summary.recordedDays), (bonusReport.byEmployee[employee.id] ?? 0).toFixed(2), bonusReport.detailsByEmployee[employee.id] ?? '', summary.overtime150.toFixed(2), summary.overtime200.toFixed(2), summary.overtimeRateReviewRequired ? 'Review required' : ''];
    });
    const csv = [headers, ...rows].map((row) => row.map(escapeCsv).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `DEMAC-payroll-inputs-${period.start}-to-${period.end}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  function exportPayrollPdf() {
    setError('');
    setMessage('');
    if (!operations || !payrollLoaded || bonusReport.issues.length) { setError('Load all payroll records and resolve bonus warnings before exporting.'); return; }
    try {
      const payrollPeriod = payrollPeriodFromDates(period.start, period.end);
      const summaries = accountingEmployees.map((employee) => summarizeEmployee({ employee, period: payrollPeriod, operations, attendance }));
      const advancesByEmployee = Object.fromEntries(accountingEmployees.map((employee) => [employee.id, periodAdvances.filter((advance) => advance.employeeId === employee.id).reduce((sum, advance) => sum + advance.amount, 0)]));
      const downloaded = downloadPayrollAccountingPdf({
        filename: `DEMAC_Payroll_Contabilidad_${period.start}_${period.end}.pdf`,
        periodLabel: payrollPeriod.label,
        summaries,
        advancesByEmployee,
        bonusesByEmployee: bonusReport.byEmployee,
        bonusBreakdownByEmployee: bonusReport.breakdownByEmployee,
      });
      setMessage(downloaded
        ? 'Payroll PDF downloaded with bonus amounts by type, totals and overtime at 150% and 200%.'
        : 'PDF export is available from the browser version.');
    } catch (cause) {
      setError(`Payroll PDF could not be generated: ${errorText(cause)}`);
    }
  }

  async function saveDay() {
    if (!selectedEmployee || !draft || !selectedRecord || !canManageSensitiveAttendance) return;
    if (incompleteAttendanceException) {
      setError('Classify every missing-time segment as Paid or No Work No Pay and enter a reason before saving.');
      setMessage('');
      return;
    }
    if (normalScheduleNeedsNoRecord) {
      setError('');
      setMessage('Normal scheduled attendance is already counted automatically. No daily record was created.');
      return;
    }
    setBusy(true); setError(''); setMessage('');
    try {
      const saved = await saveAttendanceDay({ employee: selectedEmployee, date: selectedDate, schedule: selectedRecord.schedule, draft, existingEntry: selectedRecord.entry, existingAbsence: selectedRecord.absence, updatedByUserId: principal.userId, updatedByName: principal.displayName, adjacentEntries: attendance.timesheets, nextScheduledStartTime: recordsFor(selectedEmployee, new Date(Date.parse(`${selectedDate}T12:00:00Z`) + 86400000).toISOString().slice(0, 10)).schedule.startTime });
      setAttendance((current) => ({ ...current, timesheets: [...current.timesheets.filter((entry) => entry.id !== saved.id), saved] }));
      setMessage('Attendance exception saved.');
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }

  async function recordAdvance() {
    if (busy || !canManageSensitiveAttendance || !payrollLoaded || !advanceEmployee || !advanceDateInPeriod) return;
    setBusy(true); setError(''); setMessage('');
    try {
      const saved = await saveSalaryAdvance({ employee: advanceEmployee, payrollPeriodId: period.id, date: advanceDraft.date, amount: Number(advanceDraft.amount), method: advanceDraft.method, reference: advanceDraft.reference, notes: advanceDraft.notes, recordedByUserId: principal.userId, recordedByName: principal.displayName });
      setAttendance((current) => ({ ...current, advances: [...(current.advances ?? []), saved] }));
      setAdvanceDraft(current => current === advanceDraft ? { ...current, amount: '', reference: '', notes: '' } : current);
      setMessage('Salary advance recorded. No automatic payroll deduction was applied.');
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }

  if (loading) return <div className={styles.loadingCard}>Loading Employees…</div>;
  if (!operations) return <div className={styles.error}>Employee registry is unavailable. {error}</div>;

  const profileEmployee = profileTargetId === undefined || profileTargetId === null ? null : profilesById.get(profileTargetId) ?? null;

  return (
    <div className={styles.workspace}>
      <header className={styles.pageHeader}>
        <div className={styles.headerText}>
          <div className={styles.breadcrumb}><span>Workforce</span><b>›</b><span>Employees</span><b>›</b><span>{activeSectionLabel}</span></div>
          <h1>Employees</h1>
          <p>One canonical workspace for employee profiles, attendance exceptions, salary advances and bonuses. Normal scheduled attendance is automatic.</p>
        </div>
        <div className={styles.headerActions}>
          <details
            ref={quickActionsRef}
            className={styles.quickActions}
            open={quickActionsOpen}
            onToggle={(event) => setQuickActionsOpen(event.currentTarget.open)}
          >
            <summary><Icon name="bolt" />Quick actions <span>⌄</span></summary>
            <div className={styles.quickMenu}>
              <button type="button" onClick={() => { setQuickActionsOpen(false); void load(false); }}>Refresh data</button>
              <button type="button" onClick={() => { setQuickActionsOpen(false); setProfileTargetId(null); }} disabled={!canManageEmployees}>Add employee</button>
              <button type="button" onClick={() => { setQuickActionsOpen(false); exportPayrollPdf(); }} disabled={!canManageSensitiveAttendance}>Export payroll summary PDF</button>
              <button type="button" onClick={() => { setQuickActionsOpen(false); exportAccountingCsv(); }} disabled={!canManageSensitiveAttendance}>Export accounting CSV</button>
              <button type="button" onClick={() => { setQuickActionsOpen(false); setTab('advances'); }} disabled={!canManageSensitiveAttendance}>Record salary advance</button>
              <button type="button" onClick={() => { setQuickActionsOpen(false); setTab('bonuses'); }} disabled={!canManageSensitiveAttendance}>Add employee bonus</button>
            </div>
          </details>
        </div>
      </header>

      <nav className={styles.tabs} aria-label="Employee workspace sections">
        <button type="button" className={tab === 'overview' ? styles.activeTab : ''} onClick={() => setTab('overview')}>Overview</button>
        <button type="button" className={tab === 'calendar' ? styles.activeTab : ''} onClick={() => setTab('calendar')}>Employee Calendar</button>
        <button type="button" className={tab === 'advances' ? styles.activeTab : ''} onClick={() => setTab('advances')}>Salary Advances</button>
        {canManageSensitiveAttendance ? <button type="button" className={tab === 'bonuses' ? styles.activeTab : ''} onClick={() => setTab('bonuses')}>Bonuses</button> : null}
      </nav>

      {!canManageSensitiveAttendance ? <div className={styles.notice}>Payroll-sensitive columns are protected. Employee profiles remain available according to your workforce permissions.</div> : null}
      {error ? <div className={styles.error}>{error}</div> : null}
      {message ? <div className={styles.success}>{message}</div> : null}
      {canManageSensitiveAttendance && bonusReport.issues.length ? <div className={styles.error}>{bonusReport.issues.join(' ')}</div> : null}

      {tab === 'overview' ? <>
        {canManageSensitiveAttendance ? <section className={styles.metricsGrid}>
          <Metric icon="timer" tone="purple" label="Overtime" value={hours(totals.overtime)} sub="Recorded overtime this payroll period" />
          <Metric icon="heart" tone="pink" label="AO / Sick" value={hours(totals.ao)} sub="Full + partial exception hours" />
          <Metric icon="ban" tone="orange" label="No Work No Pay" value={hours(totals.nwnp)} sub="Unpaid exception hours" />
          <Metric icon="vacation" tone="green" label="Vacation" value={hours(totals.vacation)} sub="Recorded vacation exception hours" />
          <Metric icon="wallet" tone="blue" label="Salary Advances" value={money(periodAdvances.reduce((sum, advance) => sum + advance.amount, 0))} sub={`${periodAdvances.length} record${periodAdvances.length === 1 ? '' : 's'} this period`} />
          <Metric icon="wallet" tone="green" label="Bonuses" value={money(bonusReport.total)} sub="Approved amounts for Accounting" />
        </section> : null}
        <EmployeeDirectoryOverview
          operations={operations}
          periodSummaries={directorySummaries}
          showPayrollMetrics={canManageSensitiveAttendance}
          canManageEmployees={canManageEmployees}
          today={today}
          onAddEmployee={() => setProfileTargetId(null)}
          onOpenEmployee={(employee) => setProfileTargetId(employee.id)}
        />
      </> : null}

      {tab === 'calendar' ? <>
        <section className={styles.employeeStrip}>
          <div className={styles.employeeIdentity}>
            <div className={styles.avatarLarge}>{allEmployees ? 'ALL' : selectedEmployee ? initials(staffDisplayName(selectedEmployee)) : '—'}</div>
            <div className={styles.employeeIdentityCopy}>
              <div className={styles.employeeNameLine}><strong>{allEmployees ? 'Todos' : selectedEmployee ? staffDisplayName(selectedEmployee) : 'No employee selected'}</strong>{selectedEmployee && <span className={styles.activeStatus}>{selectedEmployee.active === false ? 'Former employee' : <><i />Active</>}</span>}</div>
              <div className={styles.employeeSubline}>{allEmployees ? `${employees.length} employees in this period · Select a day for the breakdown` : `${selectedEmployee?.role ?? selectedEmployee?.employeeType ?? 'Employee'} · ${selectedSummary?.vanLabel ?? 'UNASSIGNED'}`}</div>
              <select className={styles.changeEmployee} aria-label="Calendar employee" value={allEmployees ? '' : selectedEmployee?.id ?? ''} onChange={(event) => { setAllEmployees(!event.target.value); if (event.target.value) setSelectedEmployeeId(event.target.value); }}><option value="">Todos</option>{employees.map((employee) => <option key={employee.id} value={employee.id}>{staffDisplayName(employee)} · {employee.role ?? employee.employeeType ?? 'Employee'}</option>)}</select>
            </div>
          </div>
          <MiniStat label="Scheduled" value={hours(calendarSummary?.scheduled ?? 0)} />
          <MiniStat label="Regular" value={hours(calendarSummary?.regular ?? 0)} />
          <MiniStat label="Overtime" value={hours(calendarSummary?.overtime ?? 0)} />
          <MiniStat label="Exceptions" value={String(calendarSummary?.exceptionDays ?? 0)} />
          <MiniStat label="Manual Records" value={String(calendarSummary?.recordedDays ?? 0)} />
          {selectedEmployee ? <button type="button" className={styles.profileButton} onClick={() => setProfileTargetId(selectedEmployee.id)}><Icon name="user" />View Profile</button> : null}
        </section>

        <div className={styles.mainGrid}>
          <div className={styles.calendarColumn}><section className={styles.calendarCard}>
            <div className={styles.calendarToolbar}>
              <div>
                <h2>{monthLabel(monthKey(period.end))}</h2>
                <span style={{ display: 'block', marginTop: 3, color: 'var(--muted, #738197)', fontSize: 10, fontWeight: 700 }}>
                  Payroll period · {periodLabel(period.start, period.end)}
                </span>
              </div>
              <div className={styles.calendarActions}>
                <button className={styles.squareButton} type="button" onClick={() => movePayrollPeriod(-1)}>‹</button>
                <button className={styles.ghostButton} type="button" onClick={goToToday}>Today</button>
                <button className={styles.squareButton} type="button" onClick={() => movePayrollPeriod(1)}>›</button>
              </div>
            </div>
            <div className={styles.weekHeader}>{WEEKDAY_LABELS.map((day) => <span key={day}>{day}</span>)}</div>
            <div className={styles.calendarGrid}>{calendarCells.map(({ date, inPeriod }) => {
              const record = inPeriod && selectedEmployee ? recordsFor(selectedEmployee, date) : null;
              const assumedLabel = date > today ? 'Scheduled' : 'Regular';
              const exceptionCount = record?.entry?.attendanceExceptions?.length ?? 0;
              const hasOvertime = (record?.entry?.overtimeMinutes ?? 0) > 0 || (record?.entry?.overtimeHours ?? 0) > 0;
              const stateLabel = allEmployees && inPeriod ? 'Daily summary' : record?.assumedRegular
                ? assumedLabel
                : exceptionCount
                  ? `${record?.status === 'Present' ? 'Present' : statusShort(record?.status ?? null)} · ${exceptionCount} ex.`
                  : hasOvertime && record?.status === 'Present'
                    ? (record?.entry?.workIntervals?.length ?? 0) > 1 ? 'Present · Split · OT' : 'Present · OT'
                    : record?.status ? statusShort(record.status) : 'Off';
              return <button
                key={date}
                type="button"
                disabled={!inPeriod}
                title={inPeriod ? formatDate(date) : 'Outside selected payroll period'}
                aria-label={allEmployees ? formatDate(date) : undefined}
                aria-pressed={date === selectedDate}
                className={`${styles.dayButton} ${!inPeriod ? styles.dayOutside : ''} ${date === selectedDate ? styles.daySelected : ''}`}
                onClick={() => setSelectedDate(date)}
              ><span className={styles.dayNumber}>{Number(date.slice(-2))}</span>{record?.status ? <span className={styles.dayState} data-tone={statusTone(record.status)}><i />{stateLabel}</span> : <span className={styles.dayNoRecord}>{stateLabel}</span>}</button>;
            })}</div>
            <div className={styles.calendarLegend}><Legend tone="present">Regular / assumed</Legend><Legend tone="late">Late</Legend><Legend tone="sick">AO / Sick</Legend><Legend tone="vacation">Vacation</Legend><Legend tone="none">Off / outside payroll</Legend><span className={styles.historyLink}><Icon name="calendar" />Absence History</span></div>
          </section>
          {allEmployees ? <section className={styles.payrollBreakdown} aria-label="Daily payroll breakdown">
            <h3>Payroll breakdown · selected day</h3><p className={styles.intervalHint}>{formatDate(selectedDate)} · Todos</p>
            {canManageSensitiveAttendance && payrollLoaded ? <>
              <div className={styles.tableWrap}><table className={styles.dailyBreakdownTable}><thead><tr><th>Employee</th><th>Regular</th><th>Total OT</th><th>Regular OT 150%</th><th>Special OT 200%</th></tr></thead>
                <tbody>{dailyEmployeeRows.map(({ employee, day }) => <tr key={employee.id}><th scope="row">{staffDisplayName(employee)}{day.overtimeRateReviewRequired ? <small className={styles.intervalHint}> · Review OT rates</small> : null}</th><td>{hours(day.regularHours)}</td><td>{hours(day.overtimeHours)}</td><td>{hours(day.overtime150Hours ?? 0)}</td><td>{hours(day.overtime200Hours ?? 0)}</td></tr>)}</tbody>
                <tfoot><tr><th scope="row">Total · {dailyEmployeeRows.length} employees</th><td>{hours(dailyTotals.regular)}</td><td>{hours(dailyTotals.overtime)}</td><td>{hours(dailyTotals.overtime150)}</td><td>{hours(dailyTotals.overtime200)}</td></tr></tfoot>
              </table></div>
              <p className={styles.intervalHint}>Payroll hours for the selected day. Employees without overtime show 0m.</p>
              {dailyEmployeeRows.some(({ day }) => day.overtimeRateReviewRequired) ? <p className={styles.notice} role="alert">Review overtime allocations that conflict with recorded totals before processing payroll.</p> : null}
            </> : <p className={styles.notice}>Payroll records must be available to view the daily breakdown.</p>}
          </section> : <section className={styles.payrollBreakdown}><h3>Payroll breakdown · selected period</h3><table><thead><tr><th>Regular</th><th>Total OT</th><th>Regular OT 150%</th><th>Special OT 200%</th></tr></thead><tbody><tr><td>{hours(selectedSummary?.regular ?? 0)}</td><td>{hours(selectedSummary?.overtime ?? 0)}</td><td>{hours(selectedSummary?.overtime150 ?? 0)}</td><td>{hours(selectedSummary?.overtime200 ?? 0)}</td></tr></tbody></table><p className={styles.intervalHint}>Regular overtime defaults to 150%. Special overtime uses 200% only when selected.</p>{selectedSummary?.overtimeRateReviewRequired ? <p className={styles.notice} role="alert">Review overtime allocations that conflict with recorded totals before processing payroll.</p> : null}</section>}</div>

          <aside className={styles.rightRail}>
            {allEmployees ? <section className={styles.dailyCard}>
              <div className={styles.dailyHeader}><div><h2>Daily overview</h2><span>Selected Date</span><strong><Icon name="calendar" />{formatDate(selectedDate)}</strong></div></div>
              <p className={styles.notice}>Select an employee to view or edit their daily record. The table shows each employee's overtime for this date.</p>
              {canManageSensitiveAttendance && payrollLoaded ? <div className={styles.dailySummary}><SummaryRow icon="timer" label="Total Overtime" value={hours(dailyTotals.overtime)} tone="orange" /><SummaryRow icon="timer" label="Regular overtime · 150%" value={hours(dailyTotals.overtime150)} tone="orange" /><SummaryRow icon="timer" label="Special overtime · 200%" value={hours(dailyTotals.overtime200)} tone="orange" /></div> : null}
            </section> : <><section className={styles.dailyCard}>
              <div className={styles.dailyHeader}><div><h2>Daily Record</h2><span>Selected Date</span><strong><Icon name="calendar" />{formatDate(selectedDate)}</strong><small>{selectedCalculation.error && draft?.attendanceShiftOverride ? 'Adjusted shift · calculation pending' : selectedSchedule?.label ?? 'No configured schedule'}</small></div><span className={styles.statusChip} data-tone={draft?.status ?? 'Present'}>{selectedRecord?.assumedRegular && !selectedRecord.entry ? 'Regular' : draft ? statusShort(draft.status) : 'No shift'}⌄</span></div>
              {selectedEmployee && !selectedRecord?.entry && !employmentOverlapsPayrollPeriod(selectedEmployee, selectedDate, selectedDate)
                ? <p className={styles.notice}>No hours are scheduled outside the employment dates.</p>
                : draft && selectedRecord ? <div className={styles.dailyForm}>
                {selectedRecord.assumedRegular ? <div className={styles.notice}>Normal scheduled attendance is already counted automatically. Enter each work interval and only the breaks taken within it. Overtime starts after 8 hours worked.</div> : null}
                <Field label="Status" full><select className={styles.control} value={draft.status} onChange={(event) => setDraft({ ...draft, status: event.target.value as AttendanceStatus, exceptionHours: ['Sick', 'Vacation', 'Absent'].includes(event.target.value) ? (draft.exceptionHours ?? selectedRecord.schedule.scheduledMinutes / 60) : undefined })}>{STATUS_OPTIONS.map((status) => <option key={status} value={status}>{ATTENDANCE_STATUS_LABELS[status]}</option>)}</select></Field>
                {['Sick', 'Vacation', 'Absent'].includes(draft.status) ? <Field label="Exception Hours" full><input className={styles.control} type="number" min="0" max={selectedRecord.schedule.scheduledMinutes / 60} step="0.25" value={draft.exceptionHours ?? ''} onChange={(event) => setDraft({ ...draft, exceptionHours: Number(event.target.value) })} /></Field> : null}
                <EmployeeAttendanceShiftEditor draft={draft} schedule={selectedRecord.schedule} existing={selectedRecord.entry} disabled={busy || !canManageSensitiveAttendance} onChange={setDraft} />
                {(draft.workIntervals?.length ?? 0) <= 1 ? <>
                <Field label="Clock In"><input className={styles.control} type="time" value={draft.clockInTime} onChange={(event) => setDraft(updateAttendanceClockDraft(draft, { clockInTime: event.target.value }))} /></Field>
                <Field label="Clock Out"><input className={styles.control} type="time" value={draft.clockOutTime} onChange={(event) => setDraft(updateAttendanceClockDraft(draft, { clockOutTime: event.target.value }))} /></Field>
                <label className={styles.dayOffsetToggle}><input type="checkbox" checked={draft.workIntervals?.[0]?.endDayOffset === 1} onChange={(event) => setDraft(updateAttendanceClockDraft(draft, {}, event.target.checked))} />Clock out next day</label>
                <Field label="Break Minutes" full><input className={styles.control} type="number" min="0" step="1" value={draft.breakMinutes} onChange={(event) => setDraft(updateAttendanceClockDraft(draft, { breakMinutes: Number(event.target.value) }))} /></Field>
                </> : null}
                {workedStatus && selectedSchedule?.partTime && <label className={styles.field}>
                  <span>Hours outside this shift</span>
                  <select className={styles.control} disabled={busy || !canManageSensitiveAttendance} value={draft.partTimePremium ? 'premium' : 'regular'} onChange={(event) => setDraft({ ...draft, partTimePremium: event.target.value === 'premium' })}>
                    <option value="regular">Automatic · overtime after 8 h</option>
                    <option value="premium">Pay all net extensions as overtime</option>
                  </select>
                  <small>Breaks are unpaid. Work over 8 hours per day is always overtime.</small>
                </label>}
                {correction && canManageSensitiveAttendance ? <div className={`${styles.notice} ${styles.fieldFull}`} role="status">
                  Recorded hours differ from the daily calculation. Recalculating gives {hoursAndMinutes(correction.regular)} regular, {hoursAndMinutes(correction.overtime)} overtime and {hoursAndMinutes(correction.missing)} missing. Review before saving.
                  <button className={styles.ghostButton} type="button" disabled={busy} onClick={() => setDraft({ ...draft, recalculateWorkedTime: true,
                    attendanceExceptionClassifications: [], overtimePayAllocations: correction.overtime === 0 ? [] : draft.overtimePayAllocations,
                    changeReason: '' })}>Recalculate from worked time</button>
                </div> : null}
                {workedStatus ? <EmployeeAttendanceIntervalEditor draft={draft} onChange={setDraft} existing={selectedRecord.entry} disabled={busy || !canManageSensitiveAttendance} overtimeMinutes={selectedVariance?.overtimeMinutes ?? 0} excludedGapMinutes={selectedVariance?.excludedGapMinutes} calculationError={selectedCalculation.error} /> : null}
                {intervalSaveError ? <div className={styles.notice} role="status">{intervalSaveError}</div> : null}

                {workedStatus && selectedVariance ? <div className={styles.dailySummary}>
                  <SummaryRow icon="timer" label="Calculated Overtime" value={hoursAndMinutes(selectedVariance.overtimeMinutes)} tone="orange" />
                  {selectedVariance.earlyStartMinutes > 0 ? <SummaryRow icon="clock" label="Early start" value={hoursAndMinutes(selectedVariance.earlyStartMinutes)} tone="blue" /> : null}
                  {selectedVariance.lateFinishMinutes > 0 ? <SummaryRow icon="clock" label="Late finish" value={hoursAndMinutes(selectedVariance.lateFinishMinutes)} tone="blue" /> : null}
                  {selectedVariance.unusedBreakMinutes > 0 ? <SummaryRow icon="timer" label="Unused scheduled break" value={hoursAndMinutes(selectedVariance.unusedBreakMinutes)} tone="green" /> : null}
                  {selectedVariance.breakAppliedToEarlyDepartureMinutes > 0 ? <SummaryRow icon="clock" label="Break applied to early departure" value={hoursAndMinutes(selectedVariance.breakAppliedToEarlyDepartureMinutes)} tone="blue" /> : null}
                </div> : null}

                {partialWorkday ? <div className={styles.notice} role="status">Partial workday: {hoursAndMinutes(selectedVariance?.workedMinutes)} worked and {hoursAndMinutes(selectedVariance?.missingScheduledMinutes)} no work. No unused lunch break is credited for this partial day. Should the no-work time be paid or unpaid? Choose below and enter a reason.</div> : null}

                {detectedAttendanceExceptions.map((segment) => {
                  const classification = draft.attendanceExceptionClassifications?.find((item) => item.kind === segment.kind);
                  return <div key={segment.kind} className={styles.dailySummary}>
                    <strong>{attendanceExceptionTitle(segment.kind, segment.fromTime, segment.toTime, segment.minutes)}</strong>
                    <Field label="Payment Treatment" full><select className={styles.control} value={classification?.treatment ?? ''} onChange={(event) => updateAttendanceClassification(segment.kind, { treatment: event.target.value ? event.target.value as AttendancePaymentTreatment : undefined })}><option value="">Select treatment…</option><option value="paid">No Work — Paid</option><option value="no_work_no_pay">No Work No Pay</option></select></Field>
                    <Field label="Reason" full><input className={styles.control} value={classification?.reason ?? ''} onChange={(event) => updateAttendanceClassification(segment.kind, { reason: event.target.value })} placeholder="Doctor appointment, personal permission, sick, other…" /></Field>
                  </div>;
                })}

                {incompleteAttendanceException && !partialWorkday ? <div className={styles.notice}>Classify every missing-time segment as No Work — Paid or No Work No Pay and enter a reason before saving.</div> : null}

                <Field label="Notes" full><textarea className={`${styles.control} ${styles.notes}`} value={draft.notes} onChange={(event) => setDraft({ ...draft, notes: event.target.value })} placeholder="Add notes for this exception…" /></Field>
                <div className={styles.dailySummary}>
                  <SummaryRow icon="clock" label="Scheduled" value={hours((selectedSchedule?.scheduledMinutes ?? 0) / 60)} tone="blue" />
                  <SummaryRow icon="vacation" label="Scheduled Paid Free" value={hours(selectedRecord.schedule.paidFreeMinutes / 60)} tone="green" />
                  <SummaryRow icon="briefcase" label="Actual Worked" value={selectedCalculation.error ? actualWorkDuringError === null ? 'Pending' : hoursAndMinutes(actualWorkDuringError) : hoursAndMinutes(selectedWorkedMinutes)} tone="blue" />
                  <SummaryRow icon="briefcase" label="Regular After Exceptions" value={selectedCalculation.error ? 'Pending' : hours(selectedRegularHours)} tone="blue" />
                  {workedStatus ? <><SummaryRow icon="timer" label="Overtime" value={selectedCalculation.error ? 'Pending' : hoursAndMinutes(selectedVariance?.overtimeMinutes ?? 0)} tone="orange" /><SummaryRow icon="timer" label="Regular overtime · 150%" value={selectedCalculation.error ? 'Pending' : hoursAndMinutes(selectedRates.at150)} tone="orange" /><SummaryRow icon="timer" label="Special overtime · 200%" value={selectedCalculation.error ? 'Pending' : hoursAndMinutes(selectedRates.at200)} tone="orange" />{!selectedCalculation.error && selectedRates.requiresReview ? <p className={styles.notice} role="alert">Review overtime allocations that conflict with recorded totals.</p> : null}</> : null}
                  {partialTreatmentTotals.paid > 0 ? <SummaryRow icon="heart" label="No Work — Paid" value={hoursAndMinutes(partialTreatmentTotals.paid)} tone="green" /> : null}
                  {partialTreatmentTotals.unpaid > 0 ? <SummaryRow icon="ban" label="No Work No Pay" value={hoursAndMinutes(partialTreatmentTotals.unpaid)} tone="pink" /> : null}
                  {workedStatus && detectedAttendanceExceptions.length > 0 ? <SummaryRow icon="wallet" label="Payable hours before overtime" value={hoursAndMinutes(selectedRegularHours * 60 + selectedRecord.schedule.paidFreeMinutes + partialTreatmentTotals.paid)} tone="green" /> : null}
                </div>
                {selectedRecord.entry?.attendanceHistory?.length ? <details className={styles.attendanceAudit}><summary>Attendance history · {selectedRecord.entry.attendanceHistory.length} changes</summary>{[...selectedRecord.entry.attendanceHistory].reverse().map((event) => <article key={event.id}><strong>{event.actorName}</strong> · {new Date(event.at).toLocaleString('en-AW', { timeZone: 'America/Aruba' })}<p>{event.reason}</p><details><summary>Previous and saved values</summary><pre>{JSON.stringify({ before: event.before, after: event.after }, null, 2)}</pre></details></article>)}</details> : null}
                <button className={styles.saveButton} type="button" disabled={busy || !canManageSensitiveAttendance || normalScheduleNeedsNoRecord || incompleteAttendanceException || !!intervalSaveError} onClick={() => void saveDay()}>{busy ? 'Saving…' : normalScheduleNeedsNoRecord ? 'No Exception to Save' : incompleteAttendanceException ? 'Classify Missing Time to Save' : 'Save Exception'}</button>
              </div> : <div className={styles.empty}>No scheduled shift for this employee and date.</div>}
            </section>
            <section className={styles.rangesCard}><div className={styles.rangesIcon}><Icon name="calendar" /></div><div><h3>Recent / Scheduled Ranges</h3>{selectedAbsenceRanges.length ? selectedAbsenceRanges.map((range) => <p key={range.id}><strong>{range.reason ?? 'Absence'}</strong> · {range.fromDate ?? '—'}{range.toDate && range.toDate !== range.fromDate ? ` → ${range.toDate}` : ''}</p>) : <p>No absence ranges recorded.</p>}</div></section></>}
          </aside>
        </div>
      </> : null}

      {tab === 'advances' ? <div className={styles.advancesLayout}>
        <section className={styles.advanceLedger}><div className={styles.sectionHeader}><div><span className={styles.sectionEyebrow}>Payroll input ledger</span><h2>Salary Advances</h2><p>Cash and bank-transfer advances tied to the selected payroll period.</p><div className={bonusStyles.period}><button type="button" disabled={busy} aria-label="Previous advance payroll period" onClick={() => movePayrollPeriod(-1)}>‹</button><strong>{period.start} → {period.end}</strong><button type="button" disabled={busy} aria-label="Next advance payroll period" onClick={() => movePayrollPeriod(1)}>›</button> <button type="button" disabled={busy} onClick={goToToday}>Current Period</button></div></div><span className={styles.totalPill}>{visibleActiveAdvances.length} active · {money(visibleActiveAdvances.reduce((sum, advance) => sum + advance.amount, 0))}</span></div><div className={styles.tableWrap}><table className={styles.advanceTable}><thead><tr><th>Date</th><th>Employee</th><th>Method</th><th>Reference</th><th>Amount</th><th>Recorded by</th><th>Actions</th></tr></thead><tbody>{ledgerAdvances.map((advance: EmployeeSalaryAdvance) => <tr key={advance.id}><td>{shortDate(advance.date)}</td><td>{advance.employeeName}</td><td><span className={styles.methodPill}>{advance.method}</span></td><td>{advance.reference || '—'}</td><td><strong>{money(advance.amount)}</strong></td><td>{advance.recordedByName || '—'}</td><td>{canManageSensitiveAttendance && payrollLoaded ? <PayrollInputActions kind="advance" record={advance} employee={profilesById.get(advance.employeeId)} onSaved={(saved) => { setAttendance((current) => ({ ...current, advances: (current.advances ?? []).map((item) => item.id === saved.id ? saved : item) })); setMessage('Salary advance updated. The change is recorded in History.'); }} /> : null}</td></tr>)}</tbody></table></div>{!ledgerAdvances.length ? <div className={styles.empty}>{advanceEmployee ? 'No salary advances recorded for this employee in this payroll period.' : 'No salary advances recorded for this payroll period.'}</div> : null}</section>
        <section className={styles.advanceFormCard}><span className={styles.sectionEyebrow}>New payroll input</span><h2>Record Salary Advance</h2><p>Recording an advance does not automatically deduct it from pay.</p>
          <div className={styles.dailyForm}>
            <Field label="Employee" full><select className={styles.control} aria-label="Salary advance employee" disabled={busy || !canManageSensitiveAttendance || !payrollLoaded} value={advanceEmployee?.id ?? ''} onChange={(event) => setAdvanceDraft({ ...advanceDraft, employeeId: event.target.value })}><option value="">Todos</option>{advanceEmployees.map((employee) => <option key={employee.id} value={employee.id}>{staffDisplayName(employee)} · {employee.role ?? employee.employeeType ?? 'Employee'}{employee.active === false ? ' · Former employee' : ''}</option>)}</select></Field>
            {!advanceEmployee ? <p className={`${styles.fieldFull} ${styles.notice}`}>Showing advances for all employees. Select an employee to record a new advance.</p> : null}
            <Field label="Date"><input className={styles.control} type="date" min={period.start} max={period.end} value={advanceDraft.date} onChange={(event) => setAdvanceDraft({ ...advanceDraft, date: event.target.value })} /></Field>
            <Field label="Amount (Afl.)"><input className={styles.control} type="number" min="0" step="0.01" value={advanceDraft.amount} onChange={(event) => setAdvanceDraft({ ...advanceDraft, amount: event.target.value })} /></Field>
            {!advanceDateInPeriod ? <p role="alert" className={`${styles.fieldFull} ${styles.error}`}>Choose a date from {period.start} through {period.end}.</p> : null}
            <Field label="Method"><select className={styles.control} value={advanceDraft.method} onChange={(event) => setAdvanceDraft({ ...advanceDraft, method: event.target.value as SalaryAdvanceMethod })}><option value="Bank Transfer">Bank Transfer</option><option value="Cash">Cash</option></select></Field>
            <Field label="Reference / Receipt"><input className={styles.control} value={advanceDraft.reference} onChange={(event) => setAdvanceDraft({ ...advanceDraft, reference: event.target.value })} placeholder="Optional reference" /></Field>
            <Field label="Notes" full><textarea className={`${styles.control} ${styles.notes}`} value={advanceDraft.notes} onChange={(event) => setAdvanceDraft({ ...advanceDraft, notes: event.target.value })} placeholder="Reason or internal note…" /></Field>
            <button className={styles.saveButton} type="button" disabled={busy || !canManageSensitiveAttendance || !payrollLoaded || !advanceEmployee || !advanceDateInPeriod || !advanceDraft.amount} onClick={() => void recordAdvance()}>{busy ? 'Saving…' : 'Record Advance'}</button>
          </div>
        </section>
      </div> : null}

      {tab === 'bonuses' && canManageSensitiveAttendance ? payrollLoaded ? <EmployeeBonusesPanel key={period.id} employees={operations.staffProfiles} settings={attendance.payrollSettings} period={period} onMovePeriod={movePayrollPeriod} onCurrentPeriod={goToToday} onSaved={(record) => setAttendance((current) => ({ ...current, payrollSettings: [...current.payrollSettings.filter((item) => item.id !== record.id), record] }))} /> : <div className={styles.error}>Payroll records must load before bonuses can be managed. <button type="button" onClick={() => void load()}>Retry</button></div> : null}

      <EmployeeProfileDialog
        open={profileTargetId !== undefined}
        employee={profileEmployee}
        operations={operations}
        onClose={() => setProfileTargetId(undefined)}
        onChanged={refreshAfterEmployeeChange}
      />
    </div>
  );
}

function Metric({ icon, tone, label, value, sub }: { icon: IconName; tone: string; label: string; value: string; sub: string }) {
  return <article className={styles.metricCard}><div className={styles.metricIcon} data-tone={tone}><Icon name={icon} /></div><div><span className={styles.metricLabel}>{label}</span><strong className={styles.metricValue}>{value}</strong><span className={styles.metricSub}>{sub}</span></div></article>;
}
function MiniStat({ label, value }: { label: string; value: string }) { return <div className={styles.miniStat}><span>{label}</span><strong>{value}</strong><small>This period</small></div>; }
function Field({ label, full, children }: { label: string; full?: boolean; children: ReactNode }) { return <label className={`${styles.field} ${full ? styles.fieldFull : ''}`}><span>{label}</span>{children}</label>; }
function Legend({ tone, children }: { tone: string; children: ReactNode }) { return <span className={styles.legendItem} data-tone={tone}><i />{children}</span>; }
function SummaryRow({ icon, label, value, tone }: { icon: IconName; label: string; value: string; tone: string }) { return <div className={styles.summaryRow}><span className={styles.summaryIcon} data-tone={tone}><Icon name={icon} /></span><span>{label}</span><strong>{value}</strong></div>; }

function Icon({ name }: { name: IconName }) {
  const common = { width: 22, height: 22, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
  if (name === 'clock') return <svg {...common}><circle cx="12" cy="12" r="8"/><path d="M12 7v5l3.2 2"/></svg>;
  if (name === 'timer') return <svg {...common}><path d="M9 3h6M12 3v3"/><circle cx="12" cy="14" r="7"/><path d="M12 10v4l2.4 1.5"/></svg>;
  if (name === 'heart') return <svg {...common}><path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10Z"/><path d="M9 12h2l1-2 1.5 4 1-2H17"/></svg>;
  if (name === 'ban') return <svg {...common}><circle cx="12" cy="12" r="8"/><path d="m7 17 10-10"/></svg>;
  if (name === 'vacation') return <svg {...common}><path d="M4 18h16M7 18c.5-5 2-8 5-11 3 3 4.5 6 5 11M12 7c-2-2-4-2.5-6-1M12 7c2-2 4-2.5 6-1M12 7V4"/></svg>;
  if (name === 'wallet') return <svg {...common}><path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H18v14H6.5A2.5 2.5 0 0 1 4 16.5v-9Z"/><path d="M16 10h4v5h-4a2.5 2.5 0 0 1 0-5Z"/></svg>;
  if (name === 'calendar') return <svg {...common}><rect x="4" y="5" width="16" height="15" rx="2"/><path d="M8 3v4M16 3v4M4 10h16"/></svg>;
  if (name === 'user') return <svg {...common}><circle cx="12" cy="8" r="3"/><path d="M5.5 20a6.5 6.5 0 0 1 13 0"/></svg>;
  if (name === 'bolt') return <svg {...common}><path d="m13 2-7 12h6l-1 8 7-12h-6l1-8Z"/></svg>;
  return <svg {...common}><rect x="4" y="7" width="16" height="12" rx="2"/><path d="M9 7V5h6v2M4 12h16"/></svg>;
}

function monthKey(date: string) { return date.slice(0, 7); }
function monthLabel(value: string) { return new Date(`${value}-01T12:00:00Z`).toLocaleDateString('en-AW', { month: 'long', year: 'numeric', timeZone: 'UTC' }); }
function formatDate(value: string) { return new Date(`${value}T12:00:00Z`).toLocaleDateString('en-AW', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }); }
function shortDate(value: string) { return new Date(`${value}T12:00:00Z`).toLocaleDateString('en-AW', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }); }
function periodLabel(start: string, end: string) { return `${shortDate(start)} – ${shortDate(end)}`; }
function payrollCalendarDays(start: string, end: string): CalendarCell[] {
  const first = new Date(`${start}T12:00:00Z`);
  const last = new Date(`${end}T12:00:00Z`);
  const calendarStart = new Date(first);
  calendarStart.setUTCDate(first.getUTCDate() - first.getUTCDay());
  const calendarEnd = new Date(last);
  calendarEnd.setUTCDate(last.getUTCDate() + (6 - last.getUTCDay()));
  const count = Math.round((calendarEnd.getTime() - calendarStart.getTime()) / 86_400_000) + 1;
  return Array.from({ length: count }, (_, index) => {
    const current = new Date(calendarStart);
    current.setUTCDate(calendarStart.getUTCDate() + index);
    const date = current.toISOString().slice(0, 10);
    return { date, inPeriod: date >= start && date <= end };
  });
}
function attendanceExceptionTitle(kind: AttendanceExceptionKind, fromTime: string | undefined, toTime: string | undefined, minutes: number) {
  const range = fromTime && toTime ? ` · ${fromTime}–${toTime}` : '';
  const label = attendanceExceptionKindLabel(kind).replace(/^./, (character) => character.toUpperCase());
  return `${label}${range} · ${hoursAndMinutes(minutes)}`;
}
function hoursAndMinutes(minutes: number | undefined) { const value = Math.max(0, Math.round(Number(minutes) || 0)); const h = Math.floor(value / 60); const m = value % 60; if (!h) return `${m}m`; if (!m) return `${h}h 00m`; return `${h}h ${String(m).padStart(2, '0')}m`; }
function hours(value: number) { return hoursAndMinutes(Math.round((Number(value) || 0) * 60)); }
function money(value: number) { return `Afl. ${(Number(value) || 0).toLocaleString('en-AW', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`; }
function errorText(error: unknown) { return error instanceof Error ? error.message : String(error); }
function escapeCsv(value: unknown) { const text = String(value ?? ''); return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text; }
function initials(name: string) { const parts = name.trim().split(/\s+/).filter(Boolean); return `${parts[0]?.[0] ?? ''}${parts[1]?.[0] ?? ''}`.toUpperCase() || '—'; }
function statusTone(status: AttendanceStatus | null) { return status ?? 'No record'; }
function statusShort(status: AttendanceStatus | null) { if (!status) return 'No shift'; if (status === 'Sick') return 'AO / Sick'; if (status === 'Absent') return 'NWNP'; return ATTENDANCE_STATUS_LABELS[status]; }
