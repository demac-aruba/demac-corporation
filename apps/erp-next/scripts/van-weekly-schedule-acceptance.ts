import assert from 'node:assert/strict';
import { canonicalVanScheduleForDate, type CanonicalOperationsState, type CanonicalVanHalfDaySchedule } from '../lib/canonical-operations';
import { deriveAttendanceDay, summarizeAttendancePeriod } from '../lib/employee-attendance-policy';
import { calculatePayrollDay, payrollPeriodDates, payrollPeriodFromDates, summarizeEmployee } from '../lib/employee-payroll';
import {
  liveOperationalStartTimes, liveOperationalWindowAllows, liveVanIsHalfDay, type LiveOperationalCapacityState,
} from '../lib/live-operational-capacity';
import { projectLiveSchedulingAppointments } from '../lib/live-scheduling';
import { visualOptionFitsVanPolicy, visualVanSlotAvailableByPolicy } from '../lib/visual-schedule-operational-policy';
import { scheduleForDate, upcomingSchedules, validWeeklyWindow, type VanScheduleHistoryEntry } from '../lib/van-schedule-history';

const driver = { id: 'test-driver', name: 'Driver', employeeType: 'Técnico' };
const helper = { id: 'test-helper', name: 'Helper', role: 'Ayudante' };
const vanId = 'VAN-1';
const base = { id: 'original', vanId, weekday: 1, workdayStart: '08:00', workdayEnd: '13:00' };
const change = (effectiveFrom: string, weekday: number, workdayStart = '08:00', workdayEnd = '13:00'): VanScheduleHistoryEntry => ({
  effectiveFrom, at: '2026-11-15T14:00:00Z', actorId: 'operator', value: { active: true, weekday, workdayStart, workdayEnd },
});
// Deliberately append in non-calendar order and correct a future day.
const rule = { ...base, scheduleHistory: [
  change('2027-01-04', 1), change('2026-11-27', 3), change('2026-11-27', 6, '09:00', '12:00'),
] };
assert.equal(scheduleForDate(rule, '2026-11-26'), rule);
assert.equal(scheduleForDate(rule, '2026-11-27').weekday, 6);
assert.equal(scheduleForDate(rule, '2027-01-03').weekday, 6);
assert.equal(scheduleForDate(rule, '2027-01-04').weekday, 1);
assert.deepEqual(upcomingSchedules(rule, '2026-11-25').map(entry => entry.value.weekday), [6, 1]);
assert.deepEqual(upcomingSchedules(rule, '2026-11-27').map(entry => entry.value.weekday), [1]);
const injected = { ...rule, scheduleHistory: [change('2026-11-27', 6)] };
Object.assign(injected.scheduleHistory[0].value, { id: 'other', vanId: 'VAN-8' });
assert.equal(scheduleForDate(injected, '2026-11-27').id, 'original');
assert.equal(scheduleForDate(injected, '2026-11-27').vanId, vanId);

const period = payrollPeriodFromDates('2026-10-27', '2026-11-26'); // Thursday, before the new Saturday half-day
const attendance = { payrollSettings: [], timesheets: [{
  id: 'test-timesheet', employeeId: driver.id, employeeName: driver.name, date: '2026-11-23', payrollPeriodId: period.id,
  scheduledWorkHours: 5, regularHours: 5, overtimeHours: 2, overtimeMinutes: 120, paidFreeHours: 0, aoHours: 0,
  noWorkNoPayHours: 0, status: 'Present', updatedAt: '2026-11-23T17:00:00Z',
}] };
function operations(schedule: CanonicalVanHalfDaySchedule): CanonicalOperationsState {
  return {
    staffProfiles: [driver, helper],
    vans: [{ id: 'physical-1', name: 'Van 1', responsibleStaffId: driver.id, regularHelperId: helper.id }],
    vanHalfDaySchedules: [{ ...schedule, vanId: 'physical-1' }],
    staffAbsences: [{ id: 'absence', staffId: helper.id, fromDate: '2026-11-16', toDate: '2026-11-16', reason: 'Vacaciones' }],
    dailyVanAssignments: [], calendarClosures: [], vanMaintenanceLogs: [], businessCalendar: { id: 'business-calendar', closedWeekdays: [0] },
  };
}
function capacity(schedule: CanonicalVanHalfDaySchedule): LiveOperationalCapacityState {
  const vans = [vanId, 'VAN-2'].map(id => ({ id, active: true, status: 'Disponible' }));
  return { vans: new Map(vans.map(van => [van.id, van])), staffProfiles: [driver, helper], dailyAssignments: [],
    halfDaySchedules: [schedule], calendarClosures: [], closedWeekdays: [0] };
}
function historicalProjection(schedule: CanonicalVanHalfDaySchedule) {
  const ops = operations(schedule);
  const live = capacity(schedule);
  const dates = payrollPeriodDates(period);
  const orders = [{ id: 'past', appointmentId: 'apt-past', date: '2026-11-23', time: '10:30', scheduledSlots: 2,
    status: 'Completada', vanId, appointmentPresetId: 'installation_standard' }];
  return {
    payroll: [driver, helper].map(employee => {
      const input = { employee, operations: ops, attendance };
      return {
        summary: summarizeEmployee({ ...input, period }),
        calendar: summarizeAttendancePeriod({ ...input, period: { id: period.id, start: period.startDate, end: period.endDate } }),
        daily: dates.map(date => [calculatePayrollDay({ ...input, date }), deriveAttendanceDay({ ...input, date })]),
      };
    }),
    availability: dates.map(date => [liveVanIsHalfDay(live, vanId, date),
      ...['08:30', '09:30', '10:30', '11:30', '13:30', '14:30', '15:30'].map(start =>
        visualVanSlotAvailableByPolicy(live, vanId, date, start))]),
    jobs: projectLiveSchedulingAppointments(orders, [], [], [], [], live),
  };
}
const original = historicalProjection(base);
assert.equal(original.payroll[0].summary.weeklyPaidBaseHours, 45);
assert.equal(original.payroll[0].summary.overtime150Hours, 2);
assert.equal(original.payroll[1].summary.vacationHours, 5);
assert.equal(original.jobs[0].assignments[0].end, '12:30');
assert.deepEqual(historicalProjection(rule), original, 'The 27th cannot affect the previous period, its base, or historical capacity.');
const noBaseline = { id: 'first', active: true, vanId, scheduleHistory: [change('2026-11-27', 6)] };
assert.equal(liveVanIsHalfDay(capacity(noBaseline), vanId, '2026-11-21'), false);
assert.equal(calculatePayrollDay({ employee: helper, date: '2026-11-21', operations: operations(noBaseline), attendance }).scheduledWorkHours, 8);

const ops = operations(rule);
const live = capacity(rule);
for (const [date, hours, pmOpen] of [
  ['2026-11-28', 3, false], ['2026-11-29', 0, false], ['2026-11-30', 8, true],
  ['2027-01-02', 3, false], ['2027-01-04', 5, false], ['2027-01-09', 8, true],
] as const) {
  for (const employee of [driver, helper]) {
    const input = { employee, attendance, operations: ops, date };
    assert.equal(calculatePayrollDay(input).scheduledWorkHours, hours, date);
    assert.equal(deriveAttendanceDay(input).schedule.scheduledMinutes, hours * 60, date);
  }
  assert.equal(liveOperationalWindowAllows(live, vanId, date, '13:30', '14:30'), pmOpen, date);
}
const saturday = '2026-11-28';
// A current alias cannot silently redirect an already-authorized dated schedule.
const renamed = { ...rule, vanId: 'VAN-2', scheduleVanId: vanId };
assert.equal(liveVanIsHalfDay(capacity(renamed), 'VAN-2', '2026-11-23'), true);
assert.equal(liveVanIsHalfDay(capacity(renamed), 'VAN-2', saturday), false);
assert.equal(liveVanIsHalfDay(capacity(renamed), vanId, saturday), true);
assert.equal(canonicalVanScheduleForDate('VAN-2', '2026-11-23', [], [renamed])?.weekday, 1);
assert.equal(canonicalVanScheduleForDate('VAN-2', saturday, [], [renamed]), undefined);
assert.equal(canonicalVanScheduleForDate(vanId, saturday, [], [renamed])?.weekday, 6);
assert.equal(visualVanSlotAvailableByPolicy(live, vanId, saturday, '08:30'), false);
assert.equal(visualVanSlotAvailableByPolicy(live, vanId, saturday, '09:30'), true);
assert.equal(visualVanSlotAvailableByPolicy(live, vanId, saturday, '11:30'), false);
assert.equal(visualVanSlotAvailableByPolicy(live, 'VAN-2', saturday, '13:30'), true);
assert.equal(visualOptionFitsVanPolicy(live, vanId, saturday, '09:30', '11:30'), true);
assert.equal(visualOptionFitsVanPolicy(live, vanId, saturday, '09:30', '12:00'), false);
assert.equal(liveOperationalStartTimes(live, vanId, '2027-01-04', []).includes('11:30'), true);
assert.equal(validWeeklyWindow('11:30', '12:30'), true);
for (const [start, end] of [['11:31', '12:30'], ['08:00', '09:29'], ['08:20', '13:31'], ['08:80', '12:30']]) {
  assert.equal(validWeeklyWindow(start, end), false);
}
// Actual dates can straddle rules, but the contracted weekly template has one partial day.
const midweek = operations({ ...base, scheduleHistory: [change('2026-11-25', 6, '09:00', '12:00')] });
const shifted = { employee: helper, operations: midweek, attendance };
assert.equal(summarizeEmployee({ ...shifted, period }).weeklyPaidBaseHours, 43);
assert.equal(calculatePayrollDay({ ...shifted, date: '2026-11-23' }).scheduledWorkHours, 5);
assert.equal(calculatePayrollDay({ ...shifted, date: '2026-11-28' }).scheduledWorkHours, 3);
console.log('PASS effective Van schedules, unchanged closed payroll and attendance, historical jobs, multiple changes and capacity windows');
