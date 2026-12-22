'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { resolveAttendanceShift, scheduledBreakMinutes, calculateAttendanceVarianceWithWorkSegments: calculate, normalizeAttendanceIntervals, validateOvertimePayAllocations, overtimeRateTotals } = require('./employeeAttendanceCalculation');
const schedule = { startTime: '08:00', endTime: '17:00', scheduledMinutes: 480 };
const row = (startTime, endTime, breakMinutes = 0, endDayOffset = 0, startDayOffset = 0) => ({ startTime, endTime, breakMinutes, startDayOffset, endDayOffset });
const workIntervals = [row('08:00', '17:00', 60), row('19:30', '05:00', 0, 1)];
const input = { workDate: '2026-10-26', schedule, clockInTime: '08:00', clockOutTime: '17:00', breakMinutes: 60, workIntervals };

test('owner example: separate shifts, overnight, net breaks and exact rate minutes', () => {
  const result = calculate(input);
  assert.equal(result.workedMinutes, 1050);
  assert.equal(result.overtimeMinutes, 570);
  assert.equal(result.missingScheduledMinutes, 0);
  assert.equal(result.excludedGapMinutes, 150);
  const allocations = [{ rate: 150, minutes: 150 }, { rate: 200, minutes: 420 }];
  assert.deepEqual(validateOvertimePayAllocations(allocations, 570), allocations);
  assert.deepEqual(overtimeRateTotals({ overtimeMinutes: 570, overtimePayAllocations: allocations }), { at150: 150, at200: 420, unassigned: 0, requiresReview: false });
});
test('regular split gap does not invent work, unused lunch, or offset missing regular hours with overtime', () => {
  const result = calculate({ ...input, workIntervals: [row('08:00', '12:00'), row('14:00', '17:00'), row('20:00', '23:00')] });
  assert.equal(result.workedMinutes, 600);
  assert.equal(result.overtimeMinutes, 180);
  assert.equal(result.missingScheduledMinutes, 60);
  assert.deepEqual(result.missingSegments, [{ kind: 'partial_day', minutes: 60 }]);
});
test('normal lunch split and split on a day off', () => {
  const normal = calculate({ ...input, workIntervals: [row('08:00', '12:00'), row('13:00', '17:00')] });
  assert.equal(normal.workedMinutes, 480); assert.equal(normal.overtimeMinutes, 0); assert.equal(normal.missingScheduledMinutes, 0);
  const off = calculate({ ...input, schedule: { startTime: '', endTime: '', scheduledMinutes: 0 }, workIntervals: [row('20:00', '02:00', 30, 1)] });
  assert.equal(off.overtimeMinutes, 330); assert.equal(off.workedMinutes, 330);
});
test('breaks are deducted from their own intervals and boundary dates do not change durations', () => {
  for (const workDate of ['2026-10-26', '2026-12-31', '2028-02-29']) {
    const result = calculate({ ...input, workDate, workIntervals: [row('08:00', '17:00', 60), row('19:30', '05:00', 45, 1)] });
    assert.equal(result.overtimeMinutes, 525); assert.equal(result.workedMinutes, 1005);
  }
});
test('invalid, overlapping, too-long and ambiguous intervals reject without normalization loss', () => {
  for (const intervals of [[], [row('08:00', '08:00')], [row('19:00', '05:00')], [row('08:00', '17:00', -1)], [row('08:00', '17:00', 540)], [row('08:00', '17:00', 1.5)], [row('08:00', '17:00'), row('16:59', '18:00')], [row('23:00', '25:00')], [row('08:00', '09:00', 0, 1)], [row('00:00', '05:00', 0, 1, 1)]]) assert.throws(() => normalizeAttendanceIntervals(intervals));
  assert.equal(normalizeAttendanceIntervals([row('08:00', '12:00'), row('12:00', '17:00')]).length, 2);
});
test('work order evidence union excludes double-counting and off-duty gaps', () => {
  const segment = { workOrderId: 'synthetic-wo', startDate: input.workDate, startTime: '19:30', endDate: '2026-10-27', endTime: '05:00' };
  const same = calculate({ ...input, workSegments: [segment, segment] });
  assert.equal(same.overtimeMinutes, 570); assert.equal(same.workSegmentMinutes, 0);
  const extra = calculate({ ...input, workSegments: [{ ...segment, startTime: '18:30', endDate: input.workDate, endTime: '20:30' }] });
  assert.equal(extra.overtimeMinutes, 630); assert.equal(extra.workSegmentMinutes, 60);
});
test('regular and newly evidenced overtime default to 150% without changing explicit rates or records', () => {
  const old = Object.freeze({ overtimeHours: 7.75 });
  assert.deepEqual(overtimeRateTotals(old), { at150: 465, at200: 0, unassigned: 0, requiresReview: false });
  assert.deepEqual(overtimeRateTotals({ overtimeMinutes: 600, overtimePayAllocations: [{ rate: 200, minutes: 570 }] }), { at150: 30, at200: 570, unassigned: 0, requiresReview: false });
  assert.equal(overtimeRateTotals({ overtimeMinutes: 300, overtimePayAllocations: [{ rate: 200, minutes: 570 }] }).requiresReview, true);
});
test('allocation totals, percentages and integer-minute precision are enforced', () => {
  for (const allocation of [[{ rate: 150, minutes: 569 }], [{ rate: 200, minutes: 571 }], [{ rate: 175, minutes: 570 }], [{ rate: 200, minutes: -1 }], [{ rate: 150, minutes: 569.5 }], []]) assert.throws(() => validateOvertimePayAllocations(allocation, 570));
  assert.deepEqual(validateOvertimePayAllocations([], 0), []);
});

test('owner payroll example defaults 37h55 to regular and preserves 9h30 special', () => {
  const record = Object.freeze({ overtimeMinutes: 2845, overtimePayAllocations: Object.freeze([Object.freeze({ rate: 200, minutes: 570 })]) });
  assert.deepEqual(overtimeRateTotals(record), { at150: 2275, at200: 570, unassigned: 0, requiresReview: false });
  assert.deepEqual(record.overtimePayAllocations, [{ rate: 200, minutes: 570 }]);
  for (const overtimePayAllocations of [undefined, null, []]) {
    assert.deepEqual(overtimeRateTotals({ overtimeMinutes: 570, overtimePayAllocations }), { at150: 570, at200: 0, unassigned: 0, requiresReview: false });
  }
  assert.deepEqual(overtimeRateTotals({ overtimeMinutes: 600, overtimePayAllocations: [{ rate: 150, minutes: 30 }, { rate: 200, minutes: 570 }] }), { at150: 30, at200: 570, unassigned: 0, requiresReview: false });
  assert.deepEqual(overtimeRateTotals({ overtimeMinutes: 0 }), { at150: 0, at200: 0, unassigned: 0, requiresReview: false });
});
test('invalid explicit allocations remain reviewable instead of receiving an assumed rate', () => {
  for (const overtimePayAllocations of [{ rate: 200, minutes: 570 }, [null], [{ rate: 175, minutes: 10 }], [{ rate: 200, minutes: -1 }]]) {
    assert.deepEqual(overtimeRateTotals({ overtimeMinutes: 570, overtimePayAllocations }), { at150: 0, at200: 0, unassigned: 570, requiresReview: true });
  }
  assert.deepEqual(overtimeRateTotals({ overtimeMinutes: 300, overtimePayAllocations: [{ rate: 200, minutes: 570 }] }), { at150: 0, at200: 570, unassigned: 0, requiresReview: true });
});

const shifted = { startTime: '15:00', endTime: '00:00', endDayOffset: 1, breakMinutes: 60 };
test('continuous overnight shift: 14 worked hours, 8 regular and 6 overtime, no break', () => {
  const planned = resolveAttendanceShift(schedule, shifted);
  assert.equal(scheduledBreakMinutes(planned), 60);
  for (const [end, offset, pause, worked, overtime, missing] of [['05:00',1,0,840,360,0], ['05:00',1,60,780,300,0], ['00:00',1,0,540,60,0], ['23:00',0,0,480,0,0], ['22:00',0,0,420,0,60]]) {
    const result = calculate({ workDate: '2026-10-20', schedule: planned, workIntervals: [row('15:00',end,pause,offset)] });
    assert.equal(result.workedMinutes, worked); assert.equal(result.overtimeMinutes, overtime); assert.equal(result.missingScheduledMinutes, missing);
  }
  assert.equal(planned.scheduledMinutes, 480); assert.deepEqual(schedule, {startTime:'08:00',endTime:'17:00',scheduledMinutes:480});
  assert.throws(() => calculate({ schedule: planned, workIntervals: [row('15:00','05:00')] }), /next day/);
  assert.throws(() => calculate({ schedule: planned, clockInTime: '15:00', clockOutTime: '05:00' }), /dated work intervals/);
});
test('daily shift only moves the regular window; invalid offsets, changed entitlement and day off reject', () => {
  for (const override of [null, {...shifted,endDayOffset:2}, {...shifted,endDayOffset:null}, {...shifted,endDayOffset:undefined}, {...shifted,breakMinutes:0}, {...shifted,endTime:'01:00'}, {...shifted,startTime:'25:00'}]) assert.throws(() => resolveAttendanceShift(schedule, override));
  assert.throws(() => resolveAttendanceShift({...schedule,scheduledMinutes:0},shifted), /scheduled workday/);
  assert.throws(() => scheduledBreakMinutes({...schedule,endDayOffset:2}), /Scheduled end date/);
  assert.equal(resolveAttendanceShift(schedule, undefined), schedule);
  const planned = resolveAttendanceShift({...schedule,paidFreeMinutes:30},shifted);
  assert.equal(planned.paidFreeMinutes,30);
  const result = calculate({workDate:'2026-10-20',schedule:planned,workIntervals:[row('15:00','05:00',0,1)],workSegments:[{startDate:'2026-10-20',startTime:'18:00',endDate:'2026-10-21',endTime:'06:00'}]});
  assert.equal(result.workedMinutes,900);assert.equal(result.overtimeMinutes,420);
});

test('part-time shifts accept dated full days and measure an extension separately', () => {
  const base = { partTime: true, startTime: '13:00', endTime: '18:00', scheduledMinutes: 300 };
  for (const [startTime, endTime] of [['08:00', '17:00'], ['09:00', '18:00']]) {
    const adjusted = resolveAttendanceShift(base, { startTime, endTime, endDayOffset: 0, breakMinutes: 60 });
    assert.equal(adjusted.scheduledMinutes, 480);
    assert.equal(base.scheduledMinutes, 300);
  }
  const variance = calculate({ workDate: '2026-11-24', schedule: base, clockInTime: '13:00', clockOutTime: '19:00', breakMinutes: 0 });
  assert.equal(variance.workedMinutes, 360);
  assert.equal(variance.overtimeMinutes, 60);
});

const { calculateAttendancePay } = require('./employeeAttendanceCalculation');
const flexibleShift = { partTime: true, startTime: '13:00', endTime: '18:00', scheduledMinutes: 300 };
const flexDay = { workDate: '2026-12-05', schedule: flexibleShift, clockInTime: '08:00', clockOutTime: '18:15', breakMinutes: 60 };
test('flexible pay caps net work at eight regular hours with or without a dated adjustment', () => {
  for (const [end, pause, worked] of [['16:59',60,479], ['17:00',60,480], ['17:01',60,481], ['18:15',60,555], ['18:15',0,615]]) {
    for (const workIntervals of [undefined, [row('08:00', end, pause)]]) {
      const day = calculateAttendancePay({ ...flexDay, clockOutTime: end, breakMinutes: pause, workIntervals });
      assert.equal(day.workedMinutes, worked);
      assert.equal(day.regularWorkedMinutes, Math.min(480, worked));
      assert.equal(day.overtimeMinutes, Math.max(0, worked - 480));
      assert.equal(day.missingScheduledMinutes, Math.max(0, 18 * 60 - (worked + pause + 8 * 60)));
      assert.ok(day.missingSegments.every(s => s.kind !== 'extended_break'));
    }
  }
  for (const invalid of [-1, 1.5, 615, 616]) {
    assert.throws(() => calculateAttendancePay({ ...flexDay, breakMinutes: invalid }), /Break minutes/);
  }
  const fullPlan = { ...flexibleShift, startTime: '08:00', endTime: '18:15', scheduledMinutes: 555 };
  assert.equal(calculateAttendancePay({ ...flexDay, schedule: fullPlan }).overtimeMinutes, 75);
  const adjusted = calculateAttendancePay({ ...flexDay, workIntervals: [row('08:00', '18:15', 60)] });
  assert.deepEqual(adjusted.missingSegments, []);
  assert.deepEqual([adjusted.earlyStartMinutes, adjusted.lateFinishMinutes], [300, 15]);
  assert.deepEqual(overtimeRateTotals(adjusted), { at150: 75, at200: 0, unassigned: 0, requiresReview: false });
});

test('unpaid meal minutes do not hide missed time or count twice on flexible shifts', () => {
  for (const workIntervals of [undefined, [row('14:00', '19:00', 30)]]) {
    const day = calculateAttendancePay({ ...flexDay, clockInTime: '14:00', clockOutTime: '19:00', breakMinutes: 30, workIntervals });
    assert.equal(day.missingScheduledMinutes, 60);
    assert.equal(day.regularWorkedMinutes, 270);
    assert.equal(day.overtimeMinutes, 0);
  }
  const gap = calculateAttendancePay({ ...flexDay, workIntervals: [row('08:00','15:00',60),row('16:00','19:00')] });
  assert.equal(gap.excludedGapMinutes, 60);
  assert.equal(gap.missingScheduledMinutes, 60);
  assert.deepEqual([gap.regularWorkedMinutes, gap.overtimeMinutes], [480, 60]);
  const premium = calculateAttendancePay({ ...flexDay, partTimePremium: true });
  assert.deepEqual([premium.regularWorkedMinutes, premium.overtimeMinutes], [300, 255]);
  const afterHours = { startDate: flexDay.workDate, endDate: flexDay.workDate, startTime: '17:30', endTime: '19:15' };
  const independent = calculateAttendancePay({ ...flexDay, clockInTime: '13:00', clockOutTime: '18:00', partTimePremium: true, workSegments: [afterHours] });
  assert.deepEqual([independent.regularWorkedMinutes, independent.overtimeMinutes], [240, 75]);
  const fixed = calculateAttendancePay({ ...flexDay, schedule, clockOutTime: '17:00', breakMinutes: 90 });
  assert.equal(fixed.extendedBreakMinutes, 30);
  assert.equal(fixed.missingScheduledMinutes, 30);
});

test('one flexible day cap across midnight, breaks, disjoint intervals and duplicate evidence', () => {
  const extra = {startDate: flexDay.workDate, startTime: '22:00', endDate: '2026-12-06', endTime: '00:45'};
  const result = calculateAttendancePay({ ...flexDay, workIntervals: [row('13:00','18:00'), row('19:00','00:15',15,1)], workSegments: [extra,extra] });
  assert.equal(result.excludedGapMinutes, 60);
  assert.equal(result.workSegmentMinutes, 30);
  assert.deepEqual([result.workedMinutes, result.regularWorkedMinutes, result.overtimeMinutes], [630,480,150]);
  assert.deepEqual(result.missingSegments, []);
});
