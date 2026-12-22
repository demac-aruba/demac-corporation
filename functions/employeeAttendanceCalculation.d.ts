export type AttendanceExceptionKind = 'late_arrival' | 'early_departure' | 'extended_break' | 'partial_day';
export type AttendancePaymentTreatment = 'paid' | 'no_work_no_pay';

export type AttendanceExceptionClassification = {
  kind: AttendanceExceptionKind;
  treatment?: AttendancePaymentTreatment;
  reason?: string;
};

export type DetectedAttendanceException = {
  kind: AttendanceExceptionKind;
  minutes: number;
  fromTime?: string;
  toTime?: string;
};

export type AttendanceExceptionSegment = DetectedAttendanceException & {
  treatment: AttendancePaymentTreatment;
  reason: string;
};

export type AttendanceShiftOverride = { startTime: string; endTime: string; endDayOffset: 0 | 1; breakMinutes: number };

export type AttendanceScheduleForCalculation = {
  partTime?: boolean;
  endDayOffset?: 0 | 1;
  startTime: string;
  endTime: string;
  scheduledMinutes: number;
};

export type AttendanceWorkSegment = {
  workOrderId: string;
  appointmentId?: string;
  kind?: string;
  startDate: string;
  startTime: string;
  endDate: string;
  endTime: string;
  startedAt?: string;
  completedAt?: string;
};

export type AttendanceWorkInterval = {
  startTime: string;
  endTime: string;
  startDayOffset: 0 | 1;
  endDayOffset: 0 | 1;
  breakMinutes: number;
};
export type OvertimePayAllocation = { rate: 150 | 200; minutes: number };
export function normalizeAttendanceIntervals(intervals: AttendanceWorkInterval[]): Array<AttendanceWorkInterval & { start: number; end: number }>;
export function validateOvertimePayAllocations(allocations: OvertimePayAllocation[], overtimeMinutes: number): OvertimePayAllocation[];
export function overtimeRateTotals(entry?: { overtimeMinutes?: number; overtimeHours?: number; overtimePayAllocations?: OvertimePayAllocation[] }): { at150: number; at200: number; unassigned: number; requiresReview: boolean };

export type AttendanceVariance = {
  expectedBreakMinutes: number;
  workedMinutes: number;
  earlyStartMinutes: number;
  lateFinishMinutes: number;
  unusedBreakMinutes: number;
  breakAppliedToEarlyDepartureMinutes: number;
  overtimeMinutes: number;
  /** Clock deviation; partial-day no-work totals are owned by missingSegments. */
  lateArrivalMinutes: number;
  earlyDepartureMinutes: number;
  extendedBreakMinutes: number;
  missingScheduledMinutes: number;
  missingSegments: DetectedAttendanceException[];
};

export type AttendanceVarianceWithWorkSegments = AttendanceVariance & {
  excludedGapMinutes?: number;
  workSegmentMinutes: number;
  workSegmentOvertimeMinutes: number;
};

export function minutesBetween(startTime: string, endTime: string): number;
export function workedMinutes(clockInTime: string, clockOutTime: string, breakMinutes?: number): number;
export function resolveAttendanceShift<T extends AttendanceScheduleForCalculation>(schedule: T, override?: AttendanceShiftOverride): T & { endDayOffset?: 0 | 1 };
export function scheduledBreakMinutes(schedule: AttendanceScheduleForCalculation): number;
export function hasValidWorkedTimeRange(clockInTime: string, clockOutTime: string): boolean;
export function calculateAttendanceVariance(input: {
  schedule: AttendanceScheduleForCalculation;
  clockInTime: string;
  clockOutTime: string;
  breakMinutes: number;
}): AttendanceVariance;
export function calculateAttendanceVarianceWithWorkSegments(input: {
  workDate: string;
  schedule: AttendanceScheduleForCalculation;
  clockInTime: string;
  clockOutTime: string;
  breakMinutes: number;
  workSegments?: AttendanceWorkSegment[];
  workIntervals?: AttendanceWorkInterval[];
}): AttendanceVarianceWithWorkSegments;
export const DAILY_REGULAR_MINUTES: number;
export function dailyOvertimeMinutes(workedMinutes: number, premiumMinutes?: number): number;
export function calculateAttendancePay(input: Parameters<typeof calculateAttendanceVarianceWithWorkSegments>[0] & {
  partTimePremium?: boolean;
}): AttendanceVarianceWithWorkSegments & { regularWorkedMinutes: number };
export function classifyAttendanceExceptions(
  variance: AttendanceVariance,
  classifications: AttendanceExceptionClassification[] | undefined,
): AttendanceExceptionSegment[];
export function attendanceExceptionTotals(segments: AttendanceExceptionSegment[]): { paidMinutes: number; noWorkNoPayMinutes: number };
export function attendanceExceptionKindLabel(kind: AttendanceExceptionKind): string;

export function attendanceWorkWindows(entry: {date: string; clockInTime?: string; clockOutTime?: string; workIntervals?: AttendanceWorkInterval[]; workOrderAttendanceSegments?: AttendanceWorkSegment[]}, referenceDate: string): Array<[number, number]>;
