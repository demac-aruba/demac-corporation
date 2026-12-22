import assert from 'node:assert/strict';
import { buildAttendanceShiftOverride, actualWorkedMinutesForDraft, scheduleForAttendanceDraft, updateAttendanceClockDraft, saveAttendanceDay, type EmployeeTimesheetEntry, type AttendanceDayDraft, type AttendanceSchedule } from '../lib/employee-attendance';
import { overtimeRateTotals } from '../lib/employee-attendance-calculation';
import { summarizeEmployee, payrollPeriodFromDates } from '../lib/employee-payroll';
import { summarizeAttendancePeriod } from '../lib/employee-attendance-policy';
import { buildPayrollAccountingPdf } from '../lib/payroll-accounting-pdf';
import type { CanonicalOperationsState } from '../lib/canonical-operations';

async function main() {
  const storage = require('../lib/firebase/firestore-rest') as typeof import('../lib/firebase/firestore-rest');
  const original = storage.mutateFirestoreDocumentWithReads;
  const docs: Record<string, EmployeeTimesheetEntry | null> = {};
  let commits = 0;
  storage.mutateFirestoreDocumentWithReads = async (collection, id, readIds, changesFor) => {
    assert.equal(collection, 'employeeTimesheets');
    const changes = changesFor(docs[id] as never ?? null, Object.fromEntries([id, ...readIds].map(key => [key, docs[key] ?? null])) as never);
    if (changes) { docs[id] = { ...docs[id], ...changes, id } as EmployeeTimesheetEntry; commits++; }
    return structuredClone(docs[id]) as never;
  };
  const employee = { id: 'synthetic-employee', name: 'Synthetic Employee' };
  const schedule: AttendanceSchedule = { startTime: '08:00', endTime: '17:00', scheduledMinutes: 480, paidFreeMinutes: 0, label: 'Fixture' };
  const draft: AttendanceDayDraft = { status: 'Present', clockInTime: '08:00', clockOutTime: '17:00', breakMinutes: 60, overtimeMinutes: 0, notes: '', changeReason: 'Synthetic emergency return', workIntervals: [
    { startTime: '08:00', endTime: '17:00', startDayOffset: 0, endDayOffset: 0, breakMinutes: 60 },
    { startTime: '19:30', endTime: '05:00', startDayOffset: 0, endDayOffset: 1, breakMinutes: 0 },
  ], overtimePayAllocations: [{ rate: 150, minutes: 150 }, { rate: 200, minutes: 420 }] };
  const input = { employee, date: '2026-10-26', schedule, draft, updatedByUserId: 'synthetic-operator', adjacentEntries: [], nextScheduledStartTime: '08:00' };
  try {
    const first = await saveAttendanceDay(input);
    assert.equal(first.regularHours, 8); assert.equal(first.overtimeMinutes, 570);
    assert.equal(first.workedMinutes, 1050); assert.equal(first.payrollPeriodId, '2026-09-27_2026-10-26');
    assert.equal(first.attendanceHistory?.length, 1);
    await saveAttendanceDay(input); assert.equal(commits, 1, 'Lost-response retry must not append history or duplicate hours');
    const changed = { ...first, notes: 'Concurrent operator edit' }; docs[first.id] = changed;
    await assert.rejects(saveAttendanceDay({ ...input, existingEntry: first, draft: { ...draft, changeReason: 'Changed rate', overtimePayAllocations: [{ rate: 200, minutes: 570 }] } }), /changed/);
    assert.equal(commits, 1);
    docs[first.id] = first;
    const rerated = await saveAttendanceDay({ ...input, existingEntry: first, schedule: { ...schedule, endTime: '13:00', scheduledMinutes: 240 }, draft: { ...draft, changeReason: 'Approved 200%', overtimePayAllocations: [{ rate: 200, minutes: 570 }] } });
    for (const key of ['regularHours','workedMinutes','overtimeMinutes','scheduledStartTime','scheduledEndTime','scheduledWorkHours','createdAt'] as const) assert.equal(rerated[key], first[key]);
    const { attendanceHistory: _history, ...before } = first; assert.deepEqual(rerated.attendanceHistory?.at(-1)?.before, before);
    assert.equal(overtimeRateTotals(rerated).at200, 570);
    // Explicitly removing the additional interval clears its allocations, retaining the old record in history.
    const regular = await saveAttendanceDay({ ...input, existingEntry: rerated, draft: { ...draft, workIntervals: draft.workIntervals!.slice(0, 1), overtimePayAllocations: undefined } });
    assert.equal(regular.overtimeMinutes, 0); assert.deepEqual(regular.overtimePayAllocations, []);
    // Adjacent Work Order-only overnight evidence must also block a normal (non-split) next-day save.
    docs['synthetic-employee_2026-10-25'] = { id: 'synthetic-employee_2026-10-25', employeeId: employee.id, date: '2026-10-25', workOrderAttendanceSegments: [{ workOrderId: 'synthetic-work', startDate: '2026-10-25', startTime: '19:30', endDate: '2026-10-26', endTime: '09:00' }] } as EmployeeTimesheetEntry;
    await assert.rejects(saveAttendanceDay({ ...input, existingEntry: regular, draft: { ...draft, clockInTime: '07:00', workIntervals: [{ ...draft.workIntervals![0], startTime: '07:00' }], overtimePayAllocations: [{ rate: 150, minutes: 60 }] } }), /overlap/);
    assert.equal(commits, 3);
    const normalEmployee = { id: 'synthetic-normal', name: 'Synthetic Normal' };
    docs['synthetic-normal_2026-10-25'] = { ...docs['synthetic-employee_2026-10-25']!, id: 'synthetic-normal_2026-10-25', employeeId: normalEmployee.id };
    await assert.rejects(saveAttendanceDay({ ...input, employee: normalEmployee, existingEntry: undefined,
      existingAbsence: { id: 'synthetic-absence', active: true } as never,
      draft: { ...draft, workIntervals: undefined, overtimePayAllocations: undefined, changeReason: undefined },
    }), /overlap/);
    assert.equal(commits, 3, 'Ordinary absence-to-Present conversion must reject before writing either authority');
    delete docs['synthetic-employee_2026-10-25'];
    // Existing legacy identifiers and opaque metadata survive a rate-only update.
    const legacy = { ...first, id: 'legacy-id', workIntervals: undefined, overtimePayAllocations: undefined, attendanceHistory: undefined, overtimeMinutes: 123, overtimeHours: 2.05, unknownMetadata: { preserve: true } };
    docs[legacy.id] = legacy;
    const updated = await saveAttendanceDay({ ...input, existingEntry: legacy, draft: { ...draft, workIntervals: undefined, overtimePayAllocations: [{ rate: 150, minutes: 123 }] } });
    assert.equal(updated.id, 'legacy-id'); assert.equal(updated.overtimeMinutes, 123); assert.deepEqual((updated as typeof legacy).unknownMetadata, { preserve: true });
    await assert.rejects(saveAttendanceDay({ ...input, existingAbsence: { id: 'absence', active: true } as never }), /active absence/);
    const partialEmployee = { id: 'synthetic-partial', name: 'Synthetic Partial' };
    const block = (startTime: string, endTime: string) => ({ startTime, endTime, startDayOffset: 0 as const, endDayOffset: 0 as const, breakMinutes: 0 });
    const threeBlocks: AttendanceDayDraft = { ...draft, clockOutTime: '12:00', breakMinutes: 0, overtimePayAllocations: undefined,
      workIntervals: [block('08:00','12:00'), block('14:00','17:00'), block('19:00','20:00')] };
    const covered = await saveAttendanceDay({ ...input, employee: { ...employee, id: 'synthetic-covered' }, draft: threeBlocks });
    assert.deepEqual([covered.workedMinutes, covered.regularHours, covered.overtimeMinutes, covered.attendanceExceptions], [480,8,0,[]]);
    const partialDraft: AttendanceDayDraft = { ...threeBlocks,
      workIntervals: [block('08:00','12:00'), block('14:00','16:00'), block('19:00','20:00')],
      attendanceExceptionClassifications: [{ kind: 'partial_day', treatment: 'paid', reason: 'Synthetic permission' }] };
    await assert.rejects(saveAttendanceDay({ ...input, employee: partialEmployee, draft: { ...partialDraft, attendanceExceptionClassifications: [] } }), /Choose Paid or No Work No Pay/);
    const partial = await saveAttendanceDay({ ...input, employee: partialEmployee, draft: partialDraft });
    assert.equal(partial.paidFreeHours, 1);
    const reclassified = await saveAttendanceDay({ ...input, employee: partialEmployee, existingEntry: partial, schedule: { ...schedule, endTime: '13:00', scheduledMinutes: 240 }, draft: { ...partialDraft, attendanceExceptionClassifications: [{ kind: 'partial_day', treatment: 'no_work_no_pay', reason: 'Synthetic correction' }] } });
    assert.equal(reclassified.paidFreeHours, 0); assert.equal(reclassified.noWorkNoPayHours, 1);
    assert.deepEqual([reclassified.workedMinutes, reclassified.regularHours, reclassified.overtimeMinutes], [420,7,0]);
    const defaultEmployee = { id: 'synthetic-default', name: 'Synthetic Default' };
    const defaultInput = { ...input, employee: defaultEmployee, draft: { ...draft, overtimePayAllocations: undefined } };
    const defaultSplit = await saveAttendanceDay(defaultInput);
    assert.equal(defaultSplit.overtimeMinutes, 570);
    assert.equal(defaultSplit.overtimePayAllocations, undefined, 'Default is projected; no invented manual selection');
    assert.equal(overtimeRateTotals(defaultSplit).at150, 570);
    const beforeRetry = commits;
    await saveAttendanceDay(defaultInput);
    assert.equal(commits, beforeRetry, 'Default-rate retry remains idempotent');
    const specialSplit = await saveAttendanceDay({ ...defaultInput, existingEntry: defaultSplit, draft: { ...defaultInput.draft, overtimePayAllocations: [{ rate: 200, minutes: 570 }] } });
    const preserved = await saveAttendanceDay({ ...defaultInput, existingEntry: specialSplit, draft: { ...defaultInput.draft, notes: 'Synthetic update' } });
    assert.deepEqual(preserved.overtimePayAllocations, [{ rate: 200, minutes: 570 }]);
    await assert.rejects(saveAttendanceDay({ ...defaultInput, existingEntry: preserved, draft: { ...defaultInput.draft, workIntervals: [draft.workIntervals![0], { ...draft.workIntervals![1], endTime: '06:00' }] } }), /exactly match/);
    const corrupt = { ...preserved, overtimePayAllocations: { rate: 200, minutes: 570 } } as unknown as EmployeeTimesheetEntry;
    docs[corrupt.id] = corrupt;
    const beforeCorruptSave = commits;
    await assert.rejects(saveAttendanceDay({ ...defaultInput, existingEntry: corrupt, draft: { ...defaultInput.draft, notes: 'Must reject malformed saved rates' } }), /allocations/);
    assert.equal(commits, beforeCorruptSave);
    // Empty historical rates mean the regular default, and must not block a new split.
    const emptyRates = { ...preserved, overtimePayAllocations: [] };
    docs[emptyRates.id] = emptyRates;
    const fromEmpty = await saveAttendanceDay({ ...defaultInput, existingEntry: emptyRates });
    assert.deepEqual(overtimeRateTotals(fromEmpty), { at150: 570, at200: 0, unassigned: 0, requiresReview: false });
    const operations = { staffProfiles: [employee], vans: [], vanHalfDaySchedules: [], staffAbsences: [] } as unknown as CanonicalOperationsState;
    // Work on either side of a three-hour gap counts once toward the daily threshold.
    const splitEmployee = { ...employee, id: 'synthetic-net-day' };
    const netDay = { ...input, employee: splitEmployee, date: '2026-12-15', schedule: { ...schedule, startTime: '09:00', endTime: '18:00' },
      draft: { ...threeBlocks, clockOutTime: '10:00', overtimeMinutes: 120, workIntervals: [block('08:00','10:00'), block('13:00','19:00')] } };
    const eight = await saveAttendanceDay(netDay);
    assert.deepEqual([eight.workedMinutes,eight.regularHours,eight.overtimeMinutes,eight.paidFreeHours,eight.noWorkNoPayHours,eight.attendanceExceptions], [480,8,0,0,0,[]]);
    assert.deepEqual(eight.workIntervals, netDay.draft.workIntervals);
    const countBeforeRetry: number = commits;
    await saveAttendanceDay(netDay);
    assert.equal(commits, countBeforeRetry);
    await assert.rejects(saveAttendanceDay({ ...netDay, existingEntry: eight, draft: { ...netDay.draft,
      overtimePayAllocations: [{ rate: 150, minutes: 120 }] } }), /exactly match/);
    const netPeriod = payrollPeriodFromDates(netDay.date, netDay.date);
    const dayInput = { employee: splitEmployee, operations, attendance: { timesheets: [eight], payrollSettings: [], advances: [] } };
    const netTotals = summarizeEmployee({ ...dayInput, period: netPeriod });
    const netCalendar = summarizeAttendancePeriod({ ...dayInput, period: { id: netPeriod.id, start: netDay.date, end: netDay.date } });
    assert.deepEqual([netTotals.actualRegularHours,netTotals.overtimeHours,netTotals.noWorkNoPayHours,netCalendar.regular,netCalendar.overtime,netCalendar.nwnp], [8,0,0,8,0,0]);
    const extra = await saveAttendanceDay({ ...netDay, existingEntry: eight, draft: { ...netDay.draft,
      workIntervals: [block('08:00','10:00'), block('13:00','19:15')] } });
    assert.deepEqual([extra.workedMinutes,extra.regularHours,extra.overtimeMinutes,overtimeRateTotals(extra).at150], [495,8,15,15]);
    const specialExtra = await saveAttendanceDay({ ...netDay, existingEntry: extra, draft: { ...netDay.draft,
      workIntervals: extra.workIntervals, overtimePayAllocations: [{ rate: 200, minutes: 15 }] } });
    assert.deepEqual(overtimeRateTotals(specialExtra), { at150: 0, at200: 15, unassigned: 0, requiresReview: false });
    // Unchanged inputs on a legacy split must not trigger a silent reclassification.
    const prior = { ...eight, regularHours: 6, overtimeMinutes: 120, overtimeHours: 2, noWorkNoPayHours: 2,
      attendanceExceptions: [{ kind: 'partial_day' as const, minutes: 120, treatment: 'no_work_no_pay' as const, reason: 'Historical decision' }] };
    docs[prior.id] = prior;
    const note = await saveAttendanceDay({ ...netDay, existingEntry: prior, draft: { ...netDay.draft, notes: 'Note only',
      attendanceExceptionClassifications: prior.attendanceExceptions.map(({ kind, treatment, reason }) => ({ kind, treatment, reason })) } });
    assert.deepEqual([note.regularHours,note.overtimeMinutes,note.noWorkNoPayHours,note.notes], [6,120,2,'Note only']);
    const paidDecision = await saveAttendanceDay({ ...netDay, existingEntry: note, draft: { ...netDay.draft, status: 'Late',
      attendanceExceptionClassifications: [{ kind: 'partial_day', treatment: 'paid', reason: 'Approved permission' }] } });
    assert.deepEqual([paidDecision.attendanceStatus,paidDecision.regularHours,paidDecision.overtimeMinutes,paidDecision.noWorkNoPayHours,paidDecision.paidFreeHours], ['Late',6,120,0,2]);
    const correction = { ...netDay, existingEntry: paidDecision, draft: { ...netDay.draft, recalculateWorkedTime: true, overtimePayAllocations: [] } };
    await assert.rejects(saveAttendanceDay({ ...correction, draft: { ...correction.draft, changeReason: '' } }), /Enter a reason/);
    const recalculated = await saveAttendanceDay(correction);
    assert.deepEqual([recalculated.regularHours,recalculated.overtimeMinutes,recalculated.paidFreeHours,recalculated.noWorkNoPayHours,recalculated.attendanceExceptions], [8,0,0,0,[]]);
    assert.deepEqual(recalculated.attendanceHistory?.at(-1)?.before?.attendanceExceptions, paidDecision.attendanceExceptions);
    assert.ok(!('recalculateWorkedTime' in recalculated));
    // The posted plan also applies to ordinary clocks if the active template changes.
    const previousClock = { ...prior, id: 'synthetic-ordinary_2026-12-15', employeeId: 'synthetic-ordinary',
      clockOutTime: '17:00', breakMinutes: 60, workIntervals: undefined, overtimePayAllocations: undefined };
    docs[previousClock.id] = previousClock;
    const restored = await saveAttendanceDay({ ...netDay, employee: { ...employee, id: previousClock.employeeId },
      schedule: { ...schedule, partTime: true, startTime: '13:00', endTime: '17:00', scheduledMinutes: 240 },
      existingEntry: previousClock, draft: { ...netDay.draft, clockOutTime: '17:00', breakMinutes: 60,
        workIntervals: undefined, recalculateWorkedTime: true } });
    assert.deepEqual([restored.scheduledStartTime,restored.scheduledEndTime,restored.scheduledWorkHours,restored.regularHours,restored.overtimeMinutes,restored.partTimePremium],
      ['09:00','18:00',8,8,0,undefined]);
    // Decimal compatibility fields round 1 minute to 0.02 h. Calendar and
    // accounting must still show exactly three minutes across three days.
    const minuteDays = [];
    for (const date of ['2026-12-16','2026-12-17','2026-12-18']) {
      const saved = await saveAttendanceDay({ ...netDay, date, draft: { ...netDay.draft,
        workIntervals: [block('08:00','10:00'),block('13:00','19:01')] } });
      assert.deepEqual([saved.regularHours,saved.overtimeMinutes,saved.overtimeHours], [8,1,0.02]);
      minuteDays.push(saved);
    }
    const minuteInput = { ...dayInput, attendance: { ...dayInput.attendance, timesheets: minuteDays } };
    const minutePeriod = payrollPeriodFromDates('2026-12-16', '2026-12-18');
    const minutePayroll = summarizeEmployee({ ...minuteInput, period: minutePeriod });
    const minuteCalendar = summarizeAttendancePeriod({ ...minuteInput, period: { id: minutePeriod.id, start: minutePeriod.startDate, end: minutePeriod.endDate } });
    assert.deepEqual([minutePayroll.overtimeHours, minutePayroll.overtime150Hours, minuteCalendar.overtime, minuteCalendar.overtime150], [3/60,3/60,3/60,3/60]);
    const legacyDays = minuteDays.map(day => ({ ...day, overtimeMinutes: undefined }));
    const legacyCalendar = summarizeAttendancePeriod({ ...minuteInput, attendance: { ...minuteInput.attendance, timesheets: legacyDays },
      period: { id: minutePeriod.id, start: minutePeriod.startDate, end: minutePeriod.endDate } });
    assert.deepEqual([legacyCalendar.overtime,legacyCalendar.overtime150], [3/60,3/60]);
    const missingDays = minuteDays.map(day => ({ ...day, workedMinutes: 479, regularHours: 7.98, overtimeMinutes: 0, overtimeHours: 0,
      noWorkNoPayHours: 0.02, attendanceExceptions: [{ kind: 'partial_day' as const, minutes: 1, treatment: 'no_work_no_pay' as const, reason: 'Synthetic' }] }));
    const shortPayroll = summarizeEmployee({ ...minuteInput, attendance: { ...minuteInput.attendance, timesheets: missingDays }, period: minutePeriod });
    assert.deepEqual([shortPayroll.actualRegularHours,shortPayroll.noWorkNoPayHours], [23.95,0.05]);
    // Existing records across days: exact user example, with no backfill or history mutation.
    const historical = { ...first, id: 'historical', date: '2026-10-23', overtimeMinutes: 2275, overtimeHours: 2275 / 60, overtimePayAllocations: undefined };
    const special = { ...first, date: '2026-10-26', overtimePayAllocations: [{ rate: 200 as const, minutes: 570 }] };
    const attendance = { timesheets: [historical, special], payrollSettings: [], advances: [] };
    const snapshot = structuredClone(attendance);
    const period = payrollPeriodFromDates('2026-10-23', '2026-10-26');
    const payroll = summarizeEmployee({ employee, operations, attendance, period });
    const calendar = summarizeAttendancePeriod({ employee, operations, attendance, period: { id: period.id, start: period.startDate, end: period.endDate } });
    for (const [total, regular, specialHours] of [[payroll.overtimeHours, payroll.overtime150Hours!, payroll.overtime200Hours!], [calendar.overtime, calendar.overtime150, calendar.overtime200]]) {
      assert.equal(Math.round(total * 60), 2845); assert.equal(Math.round(regular * 60), 2275); assert.equal(Math.round(specialHours * 60), 570);
    }
    assert.equal(payroll.overtimeRateReviewRequired, false);
    const pdf = Buffer.from(buildPayrollAccountingPdf({ periodLabel: 'Synthetic overtime policy', summaries: [payroll] })).toString('latin1');
    for (const label of ['(Regular OT)', '(150%)', '(Special OT)', '(200%)', '(37 h 55 min)', '(9 h 30 min)']) assert.ok(pdf.includes(label), label);
    assert.ok(!pdf.includes('Unassigned'));
    assert.deepEqual(attendance, snapshot, 'Payroll and PDF do not rewrite historical evidence');
    const overnightEmployee = { id: 'synthetic-overnight', name: 'Synthetic Overnight' };
    const overnightDraft: AttendanceDayDraft = updateAttendanceClockDraft({ ...draft, workIntervals: undefined, overtimePayAllocations: [{rate:200,minutes:360}], attendanceShiftOverride: {startTime:'15:00',endTime:'00:00',endDayOffset:1,breakMinutes:60} }, {clockInTime:'15:00',clockOutTime:'05:00',breakMinutes:0}, true);
    const overnightInput = {...input, employee:overnightEmployee, date:'2026-10-20', draft:overnightDraft};
    assert.deepEqual(buildAttendanceShiftOverride(schedule,'15:00',60),overnightDraft.attendanceShiftOverride);
    assert.deepEqual(buildAttendanceShiftOverride(schedule,'15:00',0),{startTime:'15:00',endTime:'23:00',endDayOffset:0,breakMinutes:0});
    assert.equal(buildAttendanceShiftOverride({...schedule,scheduledMinutes:240},'22:00',0).endTime,'02:00');
    assert.equal(buildAttendanceShiftOverride(schedule,'15:00',960).endDayOffset,1);
    for (const [start,pause,regular] of [['',60,480],['25:00',60,480],['15:00',-1,480],['15:00',0.5,480],['15:00',961,480],['15:00',60,0],['15:00',60,NaN]] as const) {
      const invalid = buildAttendanceShiftOverride({...schedule,scheduledMinutes:regular},start,pause);
      assert.equal(invalid.endTime,'');
      assert.throws(()=>scheduleForAttendanceDraft({...schedule,scheduledMinutes:regular},{...overnightDraft,attendanceShiftOverride:invalid}));
    }
    const invalidPlan = {...overnightDraft,attendanceShiftOverride:{startTime:'15:00',endTime:'05:00',endDayOffset:1 as const,breakMinutes:0}};
    assert.throws(()=>scheduleForAttendanceDraft(schedule,invalidPlan),/same regular hours/);
    assert.equal(actualWorkedMinutesForDraft('2026-10-20',invalidPlan),840);
    assert.equal(actualWorkedMinutesForDraft('2026-10-20',invalidPlan,[{workOrderId:'synthetic-overlap',startDate:'2026-10-20',startTime:'18:00',endDate:'2026-10-21',endTime:'06:00'}]),900);
    assert.equal(actualWorkedMinutesForDraft('2026-10-20',updateAttendanceClockDraft(invalidPlan,{},false)),null);
    assert.equal(actualWorkedMinutesForDraft('2026-10-20',{...invalidPlan,workIntervals:undefined,attendanceShiftOverride:undefined}),null);
    const overnight = await saveAttendanceDay(overnightInput);
    assert.equal(overnight.workedMinutes,840);assert.equal(overnight.regularHours,8);assert.equal(overnight.overtimeMinutes,360);
    assert.equal(overnight.breakMinutes,0);assert.equal(overnight.scheduledBreakMinutes,60);assert.equal(overnight.scheduledEndDayOffset,1);
    assert.equal(overnight.workIntervals?.length,1);assert.equal(overnight.attendanceShiftRevision,1);assert.equal(overnight.payrollPeriodId,'2026-09-27_2026-10-26');
    const afterOvernight = commits; await saveAttendanceDay(overnightInput); assert.equal(commits,afterOvernight);
    const overnightEdit = await saveAttendanceDay({...overnightInput,existingEntry:overnight,draft:{...overnightDraft,notes:'Synthetic note edit'}});
    assert.equal(overnightEdit.attendanceShiftRevision,2);assert.equal(overnightEdit.workedMinutes,840);assert.equal(overnightEdit.overtimeMinutes,360);assert.equal(overnightEdit.attendanceHistory?.length,2);
    await assert.rejects(saveAttendanceDay({...overnightInput,existingEntry:overnightEdit,draft:{...overnightDraft,attendanceShiftOverride:undefined}}), /recorded daily shift/);
    await assert.rejects(saveAttendanceDay({...overnightInput,existingEntry:overnightEdit,draft:{...overnightDraft,attendanceShiftOverride:{...overnightDraft.attendanceShiftOverride!,breakMinutes:0}}}), /same regular hours/);
    await assert.rejects(saveAttendanceDay({...overnightInput,existingEntry:overnightEdit,draft:{...overnightDraft,workIntervals:undefined}}), /next day/);
    // A shift-only edit must recalculate instead of taking the rates-only shortcut.
    const shiftedAgain = {...overnightDraft, attendanceShiftOverride:{startTime:'16:00',endTime:'01:00',endDayOffset:1 as const,breakMinutes:60}};
    const rescheduled = await saveAttendanceDay({...overnightInput,existingEntry:overnightEdit,draft:shiftedAgain});
    assert.equal(rescheduled.scheduledStartTime,'16:00');assert.equal(rescheduled.scheduledEndTime,'01:00');assert.equal(rescheduled.attendanceShiftRevision,3);assert.equal(rescheduled.overtimeMinutes,360);
    assert.equal(scheduleForAttendanceDraft(schedule,overnightDraft).scheduledMinutes,480);
    const daytime=await saveAttendanceDay({...input,employee:{id:'synthetic-day-shift',name:'Synthetic Day Shift'},draft:{...draft,workIntervals:undefined,clockInTime:'09:00',clockOutTime:'18:00',breakMinutes:60,attendanceShiftOverride:{startTime:'09:00',endTime:'18:00',endDayOffset:0,breakMinutes:60},overtimePayAllocations:undefined}});
    assert.equal(daytime.workIntervals?.length,1);assert.equal(daytime.workedMinutes,480);assert.equal(daytime.overtimeMinutes,0);assert.equal(daytime.attendanceShiftRevision,1);
    console.log('PASS split persistence: exact totals, payroll boundary, retry, stale edit, historical schedule/rates, audit, zero-OT edit, adjacent evidence, legacy identity, absence conflict.');
    const flexible: AttendanceSchedule = { ...schedule, partTime: true, startTime: '13:00', endTime: '18:00', scheduledMinutes: 300 };
    const flexDraft: AttendanceDayDraft = {
      ...draft, clockInTime: '13:00', clockOutTime: '19:00', breakMinutes: 0,
      workIntervals: undefined, overtimePayAllocations: undefined,
      attendanceShiftOverride: { startTime: '13:00', endTime: '18:00', endDayOffset: 0, breakMinutes: 0 },
    };
    const flexInput = { ...input, employee: { ...employee, id: 'synthetic-flex' }, schedule: flexible, draft: flexDraft };
    const extended = await saveAttendanceDay(flexInput);
    assert.equal(extended.regularHours, 6);
    assert.equal(extended.overtimeMinutes, 0);
    const premium = await saveAttendanceDay({ ...flexInput, existingEntry: extended, draft: {
      ...flexDraft, partTimePremium: true, overtimePayAllocations: [{ rate: 200, minutes: 60 }],
    } });
    assert.equal(premium.regularHours, 5);
    assert.equal(premium.overtimeMinutes, 60);
    const fullDay = await saveAttendanceDay({ ...flexInput, date: '2026-10-27', draft: {
      ...flexDraft, clockInTime: '09:00', clockOutTime: '18:00', breakMinutes: 60,
      attendanceShiftOverride: { startTime: '09:00', endTime: '18:00', endDayOffset: 0, breakMinutes: 60 },
    } });
    assert.equal(fullDay.regularHours, 8);
    assert.equal(fullDay.overtimeMinutes, 0);

    await assert.rejects(saveAttendanceDay({ ...flexInput, draft: { ...flexDraft, attendanceShiftOverride: undefined,
      partTimePremium: true, changeReason: '' } }), /Enter a reason/);
    // Same five-hour weekly plan, both with and without a dated shift selection.
    for (const adjusted of [false, true]) {
      const day = '2026-12-05';
      const worker = { ...employee, id: 'flex-extended-' + adjusted };
      const daily = { ...flexDraft, attendanceShiftOverride: adjusted ? flexDraft.attendanceShiftOverride : undefined,
        clockInTime: '08:00', clockOutTime: '18:15', breakMinutes: 60, overtimeMinutes: 999 };
      const request = { ...flexInput, employee: worker, date: day, draft: daily };
      if (!adjusted) {
        for (const status of ['Sick', 'Vacation', 'Absent', 'Day Off'] as const) {
          await assert.rejects(saveAttendanceDay({ ...request, draft: { ...daily, status } }), /Overtime requires Present or Late/);
        }
      }
      const saved = await saveAttendanceDay(request);
      assert.deepEqual([saved.scheduledWorkHours, saved.workedMinutes, saved.regularHours, saved.overtimeMinutes], [5, 555, 8, 75]);
      assert.deepEqual([saved.noWorkNoPayHours, saved.paidFreeHours, saved.attendanceExceptions], [0, 0, []]);
      assert.deepEqual(overtimeRateTotals(saved), { at150: 75, at200: 0, unassigned: 0, requiresReview: false });
      const count: number = commits;
      await saveAttendanceDay(request);
      assert.equal(commits, count, 'A retry must not add another record');
      const totals = summarizeEmployee({ employee: worker, operations, period: payrollPeriodFromDates(day, day),
        attendance: { timesheets: [saved], payrollSettings: [], advances: [] } });
      assert.deepEqual([totals.actualRegularHours, totals.overtimeHours, totals.overtime150Hours, totals.overtime200Hours, totals.noWorkNoPayHours], [8, 1.25, 1.25, 0, 0]);
      const exportText = Buffer.from(buildPayrollAccountingPdf({ periodLabel: 'Flexible day', summaries: [totals] })).toString('latin1');
      assert.ok(exportText.includes('(1 h 15 min)'));
      const at200 = await saveAttendanceDay({ ...request, existingEntry: saved, draft: {
        ...daily, overtimePayAllocations: [{ rate: 200, minutes: 75 }],
      } });
      assert.deepEqual(overtimeRateTotals(at200), { at150: 0, at200: 75, unassigned: 0, requiresReview: false });
      await assert.rejects(saveAttendanceDay({ ...request, existingEntry: at200, draft: {
        ...daily, overtimePayAllocations: [{ rate: 150, minutes: 315 }],
      } }), /exactly match/);
      await assert.rejects(saveAttendanceDay({ ...request, existingEntry: at200, draft: {
        ...daily, clockInTime: '14:00', breakMinutes: 0,
      } }), /Choose Paid or No Work No Pay/);

      // A pre-change record is read as saved. Note-only edits preserve past hour categories.
      const legacyFlex = { ...saved, regularHours: 9.25, overtimeHours: 0, overtimeMinutes: 0, overtimePayAllocations: [] };
      legacyFlex.workIntervals = saved.workIntervals?.map(({ breakMinutes, endDayOffset, endTime, startDayOffset, startTime }) =>
        ({ breakMinutes, endDayOffset, endTime, startDayOffset, startTime }));
      docs[saved.id] = legacyFlex;
      const noted = await saveAttendanceDay({ ...request, existingEntry: legacyFlex, draft: { ...daily, notes: 'Note only' } });
      assert.deepEqual([noted.regularHours, noted.overtimeMinutes, noted.notes], [9.25, 0, 'Note only']);
    }
    console.log('PASS flexible hours: unpaid break, automatic daily cap, manual rates, payroll export and history.');
  } finally { storage.mutateFirestoreDocumentWithReads = original; }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
