const assert = require("node:assert/strict");
const test = require("node:test");
const {
  createWorkOrderApplicationService,
} = require("./workOrderApplicationService");
const { overtimeRateTotals } = require("./employeeAttendanceCalculation");

class FakeSnapshot {
  constructor(id, value, ref = null) {
    this.id = id;
    this._value = value;
    this.exists = value !== undefined;
    this.ref = ref;
  }
  data() { return this._value; }
}

class FakeDocRef {
  constructor(db, collection, id) {
    this.db = db;
    this.collectionName = collection;
    this.id = id;
  }
  key() { return `${this.collectionName}/${this.id}`; }
  async get() { return new FakeSnapshot(this.id, this.db.store.get(this.key()), this); }
  async set(value, options) {
    const current = this.db.store.get(this.key());
    this.db.store.set(this.key(), options?.merge ? { ...(current || {}), ...value } : value);
  }
}

class FakeCollectionRef {
  constructor(db, name) { this.db = db; this.name = name; }
  doc(id) { return new FakeDocRef(this.db, this.name, id); }
  where(field, op, values) {
    assert.equal(op, 'in');
    return { get: async () => ({ docs: (await this.get()).docs.filter(doc => values.includes(doc.data()[field])) }) };
  }
  async get() {
    const prefix = `${this.name}/`;
    const docs = [];
    for (const [path, value] of this.db.store.entries()) {
      if (!path.startsWith(prefix) || path.slice(prefix.length).includes("/")) continue;
      const id = path.slice(prefix.length);
      docs.push(new FakeSnapshot(id, value, new FakeDocRef(this.db, this.name, id)));
    }
    return { docs };
  }
}

class FakeTransaction {
  constructor(db) { this.db = db; this.writes = []; }
  async get(ref) { return ref.get(); }
  set(ref, value, options) { this.writes.push({ ref, value, options }); }
  async commit() {
    for (const write of this.writes) await write.ref.set(write.value, write.options);
  }
}

class FakeFirestore {
  constructor(seed = {}) { this.store = new Map(Object.entries(seed)); }
  collection(name) { return new FakeCollectionRef(this, name); }
  async runTransaction(callback) {
    const transaction = new FakeTransaction(this);
    const result = await callback(transaction);
    await transaction.commit();
    return result;
  }
  read(path) { return this.store.get(path); }
}

const WORK_DATE = "2026-08-27";
const WORK_ORDER_ID = "WO-APT-AH-TEST-1";
const APPOINTMENT_ID = "APT-AH-TEST-1";
const GUARD_ID = "BAH-GUARD-1";
const CREW = ["driver-1", "helper-1", "helper-2"];

function seed(extra = {}) {
  return {
    [`workOrders/${WORK_ORDER_ID}`]: {
      id: WORK_ORDER_ID,
      appointmentId: APPOINTMENT_ID,
      date: WORK_DATE,
      time: "17:30",
      afterHoursStartTime: "17:30",
      afterHoursKind: "after_hours_emergency",
      afterHoursOpenEnded: true,
      afterHoursGuardId: GUARD_ID,
      actualCompletedAt: null,
      vanId: "VAN-1",
      technicianIds: CREW,
      status: "Confirmada",
    },
    [`appointments/${APPOINTMENT_ID}`]: {
      id: APPOINTMENT_ID,
      appointmentId: APPOINTMENT_ID,
      date: WORK_DATE,
      startTime: "17:30",
      afterHoursKind: "after_hours_emergency",
      afterHoursOpenEnded: true,
      actualCompletedAt: null,
      status: "confirmed",
    },
    [`bookingCapacityLocks/${GUARD_ID}`]: {
      id: GUARD_ID,
      appointmentId: APPOINTMENT_ID,
      workOrderId: WORK_ORDER_ID,
      active: true,
      openEnded: true,
    },
    "staffProfiles/driver-1": { id: "driver-1", name: "Miguel Reyes", active: true },
    "staffProfiles/helper-1": { id: "helper-1", name: "Alan Baquero", active: true },
    "staffProfiles/helper-2": { id: "helper-2", name: "Third Helper", active: true },
    ...extra,
  };
}

function fixture(extra = {}, clock = "2026-08-27T23:15:00.000Z") {
  const db = new FakeFirestore(seed(extra));
  const service = createWorkOrderApplicationService({ db, clock: () => new Date(clock) });
  return { db, service };
}

function input(actor = { uid: "tech-user-1", role: "technician", staffId: "driver-1", name: "Miguel" }) {
  return { requestId: "complete-after-hours-0001", workOrderId: WORK_ORDER_ID, actor };
}

function existingAttendance(overrides = {}) {
  return {
    id: `driver-1_${WORK_DATE}`,
    employeeId: "driver-1",
    employeeName: "Miguel Reyes",
    date: WORK_DATE,
    payrollPeriodId: "2026-07-27_2026-08-26",
    scheduledWorkHours: 8,
    paidFreeHours: 0,
    regularHours: 8,
    overtimeMinutes: 0,
    overtimeHours: 0,
    aoHours: 0,
    vacationHours: 0,
    noWorkNoPayHours: 0,
    status: "Regular",
    attendanceStatus: "Present",
    clockInTime: "08:00",
    clockOutTime: "17:00",
    breakMinutes: 60,
    updatedAt: "2026-08-27T21:00:00.000Z",
    ...overrides,
  };
}

test("canonical after-hours completion closes the Work Order, releases capacity and writes attendance evidence", async () => {
  const { db, service } = fixture();
  const result = await service.completeAfterHours(input());

  assert.equal(result.success, true);
  assert.equal(result.replayed, false);
  assert.equal(result.afterHoursWorkedMinutes, 105);
  assert.deepEqual(result.technicianIds, CREW);
  assert.deepEqual(result.timesheets.map((entry) => entry.id), CREW.map((staffId) => `${staffId}_${WORK_DATE}`));

  const workOrder = db.read(`workOrders/${WORK_ORDER_ID}`);
  assert.equal(workOrder.status, "Completada");
  assert.equal(workOrder.lifecycle, "technician_complete");
  assert.equal(workOrder.afterHoursWorkedMinutes, 105);
  assert.equal(workOrder.actualCompletedAt, "2026-08-27T23:15:00.000Z");

  const appointment = db.read(`appointments/${APPOINTMENT_ID}`);
  assert.equal(appointment.lifecycleStatus, "technician_complete");
  assert.equal(appointment.afterHoursWorkedMinutes, 105);
  assert.equal(appointment.actualCompletedAt, "2026-08-27T23:15:00.000Z");

  const guard = db.read(`bookingCapacityLocks/${GUARD_ID}`);
  assert.equal(guard.active, false);
  assert.equal(guard.releaseReason, "after-hours-work-order-completed");

  for (const staffId of CREW) {
    const entry = db.read(`employeeTimesheets/${staffId}_${WORK_DATE}`);
    assert.equal(entry.employeeId, staffId);
    assert.equal(entry.scheduledWorkHours, 8);
    assert.equal(entry.regularHours, 0, "Work Order completion must not fabricate regular attendance hours.");
    assert.equal(entry.overtimeMinutes, 105);
    assert.equal(entry.overtimeHours, 1.75);
    assert.equal(entry.clockOutTime, undefined, "Work Order evidence must not extend Clock Out across an unproven gap.");
    assert.equal(entry.scheduledStartTime, "08:00");
    assert.equal(entry.scheduledEndTime, "17:00");
    assert.equal(entry.scheduledBreakMinutes, 60);
    assert.equal(entry.overtimeCalculationSource, "attendance_authority_with_work_segments");
    assert.equal(entry.overtimeReconciliationRequired, false);
    assert.equal(entry.workOrderAttendanceSegments.length, 1);
    assert.deepEqual(entry.workOrderAttendanceSegments[0], {
      workOrderId: WORK_ORDER_ID,
      appointmentId: APPOINTMENT_ID,
      kind: "after_hours_emergency",
      startDate: WORK_DATE,
      startTime: "17:30",
      endDate: WORK_DATE,
      endTime: "19:15",
      completedAt: "2026-08-27T23:15:00.000Z",
    });
  }
});

test("completion uses the Van/team partial-day schedule snapshot without converting the gap into overtime", async () => {
  const { db, service } = fixture({
    "vanHalfDaySchedules/van1-thursday": {
      id: "van1-thursday",
      vanId: "VAN-1",
      weekday: 4,
      workdayStart: "08:00",
      workdayEnd: "13:00",
      active: true,
    },
  });
  const result = await service.completeAfterHours(input());
  assert.equal(result.afterHoursWorkedMinutes, 105);
  const entry = db.read(`employeeTimesheets/driver-1_${WORK_DATE}`);
  assert.equal(entry.scheduledWorkHours, 5);
  assert.equal(entry.regularHours, 0);
  assert.equal(entry.overtimeMinutes, 105, "Only the evidenced 17:30–19:15 segment is overtime; 13:00–17:30 is not fabricated work.");
  assert.equal(entry.scheduledStartTime, "08:00");
  assert.equal(entry.scheduledEndTime, "13:00");
  assert.equal(entry.scheduleSnapshotSource, "van_team_partial_day");
});

test("existing attendance and after-hours evidence are unioned without double counting overlap", async () => {
  const existingId = `driver-1_${WORK_DATE}`;
  const { db, service } = fixture({
    [`employeeTimesheets/${existingId}`]: existingAttendance({
      clockOutTime: "18:00",
      overtimeMinutes: 60,
      overtimeHours: 1,
      workedMinutes: 540,
      overtimeCalculationSource: "attendance_authority",
    }),
  });
  await service.completeAfterHours(input());
  const entry = db.read(`employeeTimesheets/${existingId}`);
  assert.equal(entry.overtimeMinutes, 135, "08:00–18:00 contributes 60 minutes and only 18:00–19:15 adds another 75 minutes.");
  assert.equal(entry.overtimeHours, 2.25);
  assert.equal(entry.clockOutTime, "18:00", "Completion must preserve the separately recorded attendance Clock Out.");
  assert.equal(entry.workOrderAttendanceSegments.length, 1);
  assert.equal(entry.overtimeReconciliationRequired, false);
});

test("after-hours completion preserves regular pay and shifted-break overtime on replay", async () => {
  const existingId = `driver-1_${WORK_DATE}`;
  const { db, service } = fixture({
    [`employeeTimesheets/${existingId}`]: existingAttendance({
      clockOutTime: "16:30",
      breakMinutes: 0,
      overtimeMinutes: 30,
      overtimeHours: 0.5,
      workedMinutes: 510,
      attendanceExceptions: [],
      overtimeCalculationSource: "attendance_authority",
    }),
  });
  await service.completeAfterHours(input());
  await service.completeAfterHours(input());
  const entry = db.read(`employeeTimesheets/${existingId}`);
  assert.equal(entry.regularHours, 8);
  assert.equal(entry.overtimeMinutes, 135, "30 shifted-break overtime minutes plus 105 after-hours minutes, once.");
  assert.equal(entry.workedMinutes, 615);
  assert.equal(entry.noWorkNoPayHours, 0);
  assert.equal(entry.breakMinutes, 0);
  assert.equal(entry.clockOutTime, "16:30");
  assert.deepEqual(entry.attendanceExceptions, []);
  assert.equal(entry.workOrderAttendanceSegments.length, 1);
});

test("work-order evidence fully covered by the attendance interval is not added twice", async () => {
  const existingId = `driver-1_${WORK_DATE}`;
  const { db, service } = fixture({
    [`employeeTimesheets/${existingId}`]: existingAttendance({
      clockOutTime: "19:15",
      overtimeMinutes: 135,
      overtimeHours: 2.25,
      workedMinutes: 615,
      overtimeCalculationSource: "attendance_authority",
    }),
  });
  await service.completeAfterHours(input());
  const entry = db.read(`employeeTimesheets/${existingId}`);
  assert.equal(entry.overtimeMinutes, 135);
  assert.equal(entry.overtimeHours, 2.25);
});

test("after-hours completion retains the partial-day decision only on the remaining shortfall", async () => {
  for (const treatment of ['paid', 'no_work_no_pay']) {
    const existingId = `driver-1_${WORK_DATE}`;
    const { db, service } = fixture({
      [`employeeTimesheets/${existingId}`]: existingAttendance({
        clockInTime: '13:00', clockOutTime: '16:00', breakMinutes: 0,
        regularHours: 3, workedMinutes: 180,
        paidFreeHours: treatment === 'paid' ? 5 : 0,
        noWorkNoPayHours: treatment === 'paid' ? 0 : 5,
        attendanceExceptions: [{ kind: 'partial_day', minutes: 300, treatment, reason: 'Test decision' }],
        overtimeCalculationSource: 'attendance_authority',
      }),
    });
    await service.completeAfterHours(input());
    await service.completeAfterHours(input());
    const entry = db.read(`employeeTimesheets/${existingId}`);
    assert.equal(entry.regularHours, 4.75);
    assert.equal(entry.workedMinutes, 285);
    assert.equal(entry.overtimeMinutes, 0);
    assert.equal(entry.paidFreeHours, treatment === 'paid' ? 3.25 : 0);
    assert.equal(entry.noWorkNoPayHours, treatment === 'paid' ? 0 : 3.25);
    assert.deepEqual(entry.attendanceExceptions, [{ kind: 'partial_day', minutes: 195, treatment, reason: 'Test decision' }]);
    assert.equal(entry.attendanceHistory.length, 1);
    assert.equal(entry.attendanceHistory[0].before.attendanceExceptions[0].minutes, 300);
    assert.equal(entry.attendanceHistory[0].after.attendanceExceptions[0].minutes, 195);
    assert.equal(entry.workOrderAttendanceSegments.length, 1);
  }
});

test('a full day pays only net work over eight hours as overtime, retaining the actual clocks and excluding the gap', async () => {
  const path = `employeeTimesheets/driver-1_${WORK_DATE}`;
  for (const [start, missed, ot] of [['09:45', 105, 0], ['09:44', 104, 1], ['09:30', 90, 15]]) {
    const original = existingAttendance({
      clockInTime: start, clockOutTime: '17:00', breakMinutes: 60, lateMinutes: missed,
      regularHours: Math.round((480 - missed) / 60 * 100) / 100, workedMinutes: 480 - missed,
      noWorkNoPayHours: Math.round(missed / 60 * 100) / 100,
      attendanceExceptions: [{ kind: 'late_arrival', fromTime: '08:00', toTime: start, minutes: missed, treatment: 'no_work_no_pay', reason: 'Approved late start' }],
    });
    const { db, service } = fixture({ [path]: original });
    await service.completeAfterHours(input());
    const entry = db.read(path);
    assert.equal(entry.workedMinutes, 480 + ot);
    assert.equal(entry.regularHours, 8);
    assert.equal(entry.overtimeMinutes, ot);
    assert.equal(overtimeRateTotals(entry).at150, ot);
    assert.equal(entry.noWorkNoPayHours, 0);
    assert.deepEqual(entry.attendanceExceptions, []);
    assert.deepEqual(entry.attendanceHistory[0].before.attendanceExceptions, original.attendanceExceptions);
    assert.equal(entry.lateMinutes, missed);
    assert.equal(entry.clockInTime, start);
    assert.equal(entry.clockOutTime, '17:00');
    assert.equal(entry.breakMinutes, 60);
    assert.equal(entry.workOrderAttendanceSegments[0].startTime, '17:30');
    await service.completeAfterHours(input());
    assert.deepEqual(db.read(path), entry);
  }
});

test('a shorter team shift with actual attendance reaches the same daily threshold without counting a gap', async () => {
  const path = `employeeTimesheets/driver-1_${WORK_DATE}`;
  const { db, service } = fixture({
    'vanHalfDaySchedules/van1-thursday': { vanId: 'VAN-1', weekday: 4, workdayStart: '08:00', workdayEnd: '13:00', active: true },
    [path]: existingAttendance({ scheduledWorkHours: 5, clockOutTime: '13:00', breakMinutes: 0, regularHours: 5, workedMinutes: 300 }),
  });
  await service.completeAfterHours(input());
  const entry = db.read(path);
  assert.equal(entry.workedMinutes, 405);
  assert.equal(entry.regularHours, 6.75);
  assert.equal(entry.overtimeMinutes, 0);
});

test('a work order reduces a short-day absence only against that actual scheduled entitlement', async () => {
  const path = `employeeTimesheets/driver-1_${WORK_DATE}`;
  const original = existingAttendance({
    scheduledStartTime: '08:00', scheduledEndTime: '13:00', scheduledWorkHours: 5, scheduledBreakMinutes: 0,
    clockInTime: '08:00', clockOutTime: '11:00', breakMinutes: 0,
    regularHours: 3, workedMinutes: 180, paidFreeHours: 2,
    attendanceExceptions: [{ kind: 'early_departure', fromTime: '11:00', toTime: '13:00', minutes: 120, treatment: 'paid', reason: 'Approved' }],
  });
  const { db, service } = fixture({ [path]: original });
  await service.completeAfterHours(input());
  const saved = db.read(path);
  assert.equal(saved.workedMinutes, 285);
  assert.equal(saved.regularHours, 4.75);
  assert.equal(saved.overtimeMinutes, 0);
  assert.equal(saved.paidFreeHours, 0.25);
  assert.deepEqual(saved.attendanceExceptions, [{kind: 'partial_day', minutes: 15, treatment: 'paid', reason: 'Approved'}]);
  assert.deepEqual(saved.attendanceHistory[0].before.attendanceExceptions, original.attendanceExceptions);
});

test('an 08:30–16:30 day without a break contributes exactly eight hours before the separate default-rate order', async () => {
  const path = `employeeTimesheets/driver-1_${WORK_DATE}`;
  const { db, service } = fixture({ [path]: existingAttendance({
    clockInTime: '08:30', clockOutTime: '16:30', breakMinutes: 0, workedMinutes: 480,
    lateMinutes: 30, attendanceStatus: 'Late', attendanceExceptions: [],
  }) });
  await service.completeAfterHours(input());
  const entry = db.read(path);
  assert.equal(entry.workedMinutes, 585);
  assert.equal(entry.regularHours, 8);
  assert.equal(entry.overtimeMinutes, 105);
  assert.deepEqual(overtimeRateTotals(entry), { at150: 105, at200: 0, unassigned: 0, requiresReview: false });
  assert.equal(entry.workIntervals, undefined);
  assert.equal(entry.overtimePayAllocations, undefined);
  assert.equal(entry.clockOutTime, '16:30');
  assert.equal(entry.workOrderAttendanceSegments[0].startTime, '17:30');
  assert.deepEqual(entry.attendanceExceptions, []);
});

test('conflicting absence decisions cannot be redistributed by a Work Order completion', async () => {
  const path = `employeeTimesheets/driver-1_${WORK_DATE}`;
  const { db, service } = fixture({ [path]: existingAttendance({
    clockInTime: '10:00', clockOutTime: '15:00', breakMinutes: 60, workedMinutes: 240,
    regularHours: 4, paidFreeHours: 2, noWorkNoPayHours: 2,
    attendanceExceptions: [
      { kind: 'late_arrival', minutes: 120, treatment: 'paid', reason: 'Approved' },
      { kind: 'early_departure', minutes: 120, treatment: 'no_work_no_pay', reason: 'Personal' },
    ],
  }) });
  const before = JSON.stringify([...db.store]);
  await assert.rejects(service.completeAfterHours(input()), error => error.code === 'attendance_reconciliation_required'
    && /review the attendance decisions.*retry/i.test(error.message));
  assert.equal(JSON.stringify([...db.store]), before);
});

test('a closed shortfall needs no payment choice even when both paid and unpaid decisions existed', async () => {
  const path = `employeeTimesheets/driver-1_${WORK_DATE}`;
  const original = existingAttendance({
    clockInTime: '09:00', clockOutTime: '16:15', breakMinutes: 60, workedMinutes: 375,
    regularHours: 6.25, paidFreeHours: 1, noWorkNoPayHours: 0.75,
    attendanceExceptions: [
      { kind: 'late_arrival', minutes: 60, treatment: 'paid', reason: 'Approved' },
      { kind: 'early_departure', minutes: 45, treatment: 'no_work_no_pay', reason: 'Personal' },
    ],
  });
  const { db, service } = fixture({ [path]: original });
  await service.completeAfterHours(input());
  const saved = db.read(path);
  assert.equal(saved.workedMinutes, 480);
  assert.equal(saved.regularHours, 8);
  assert.equal(saved.overtimeMinutes, 0);
  assert.deepEqual(saved.attendanceExceptions, []);
  assert.equal(saved.paidFreeHours, 0);
  assert.equal(saved.noWorkNoPayHours, 0);
  assert.deepEqual(saved.attendanceHistory[0].before.attendanceExceptions, original.attendanceExceptions);
  assert.equal(db.read(`workOrders/${WORK_ORDER_ID}`).actualCompletedAt, '2026-08-27T23:15:00.000Z');
  await service.completeAfterHours(input());
  assert.deepEqual(db.read(path), saved);
});

test("legacy overtime without a valid Clock In/Out is preserved conservatively and flagged for reconciliation", async () => {
  const existingId = `driver-1_${WORK_DATE}`;
  const { db, service } = fixture({
    [`employeeTimesheets/${existingId}`]: existingAttendance({
      clockInTime: undefined,
      clockOutTime: undefined,
      overtimeMinutes: 30,
      overtimeHours: 0.5,
      overtimeCalculationSource: undefined,
    }),
  });
  await service.completeAfterHours(input());
  const entry = db.read(`employeeTimesheets/${existingId}`);
  assert.equal(entry.overtimeMinutes, 105, "Unknown legacy overtime must not be blindly added to the 105-minute Work Order segment.");
  assert.equal(entry.overtimeReconciliationRequired, true);
});

test("technician cannot complete an after-hours Work Order assigned to another crew", async () => {
  const { service } = fixture();
  await assert.rejects(
    service.completeAfterHours(input({ uid: "tech-user-x", role: "technician", staffId: "other-staff", name: "Other" })),
    (error) => error.code === "permission_denied" && error.status === 403,
  );
});

test("replaying completion does not duplicate attendance evidence", async () => {
  const { db, service } = fixture();
  const first = await service.completeAfterHours(input());
  const second = await service.completeAfterHours(input());
  assert.equal(first.replayed, false);
  assert.equal(second.replayed, true);
  const entry = db.read(`employeeTimesheets/driver-1_${WORK_DATE}`);
  assert.equal(entry.overtimeMinutes, 105);
  assert.equal(entry.workOrderAttendanceSegments.length, 1);
});

test("after-hours evidence and payroll overtime remain correct when work finishes after midnight", async () => {
  const { db, service } = fixture({}, "2026-08-28T04:30:00.000Z");
  const result = await service.completeAfterHours(input());
  assert.equal(result.afterHoursWorkedMinutes, 420);
  const entry = db.read(`employeeTimesheets/driver-1_${WORK_DATE}`);
  assert.equal(entry.overtimeMinutes, 420);
  assert.equal(entry.overtimeHours, 7);
  assert.equal(entry.clockOutTime, undefined);
  assert.equal(entry.workOrderAttendanceSegments[0].endDate, "2026-08-28");
  assert.equal(entry.workOrderAttendanceSegments[0].endTime, "00:30");
  assert.equal(entry.workOrderAttendanceSegments[0].completedAt, "2026-08-28T04:30:00.000Z");
});

test('split intervals keep rate decisions and saved schedule when another Work Order completes', async () => {
  const id = `driver-1_${WORK_DATE}`;
  const original = existingAttendance({
    regularHours: 8, workedMinutes: 1050, overtimeMinutes: 570, overtimeHours: 9.5,
    scheduledStartTime: '08:00', scheduledEndTime: '17:00', scheduledWorkHours: 8,
    scheduledBreakMinutes: 60, scheduledPaidFreeMinutes: 0,
    workIntervals: [
      { startTime: '08:00', endTime: '17:00', startDayOffset: 0, endDayOffset: 0, breakMinutes: 60 },
      { startTime: '19:30', endTime: '05:00', startDayOffset: 0, endDayOffset: 1, breakMinutes: 0 },
    ],
    overtimePayAllocations: [{ rate: 200, minutes: 570 }],
    attendanceHistory: [], unknownField: { retained: true },
  });
  const { db, service } = fixture({ [`employeeTimesheets/${id}`]: original });
  await service.completeAfterHours(input()); // 17:30–19:15 is new, outside recorded intervals.
  const saved = db.read(`employeeTimesheets/${id}`);
  assert.equal(saved.overtimeMinutes, 675); assert.equal(saved.workedMinutes, 1155);
  assert.equal(saved.regularHours, 8); assert.equal(saved.scheduledEndTime, '17:00');
  assert.deepEqual(saved.workIntervals, original.workIntervals);
  assert.deepEqual(saved.overtimePayAllocations, original.overtimePayAllocations);
  assert.deepEqual(saved.unknownField, original.unknownField);
  assert.equal(saved.attendanceHistory.length, 1);
  assert.equal(saved.attendanceHistory[0].before.overtimeMinutes, 570);
  await service.completeAfterHours(input());
  assert.equal(db.read(`employeeTimesheets/${id}`).attendanceHistory.length, 1);
});

test('part-time Work Orders split only new minutes at eight hours and preserve prior rate decisions on retry', async () => {
  // The 17:30–19:15 order overlaps 30 minutes already recorded through 18:00.
  for (const [start, breakMinutes, regularBefore, otBefore, regularAfter, addedOT] of [
    ['13:00', 0, 300, 0, 375, 0],
    ['11:15', 0, 405, 0, 480, 0],
    ['11:14', 0, 406, 0, 480, 1],
    ['09:30', 60, 450, 0, 480, 45],
    ['09:00', 60, 450, 30, 480, 45], // Existing 200% minutes already count toward the premium.
    ['08:00', 60, 480, 60, 480, 75],
    ['08:00', 60, 540, 0, 540, 75], // Do not reclassify old regular minutes.
  ]) {
    const original = existingAttendance({
      partTimePremium: false, scheduledStartTime: '13:00', scheduledEndTime: '18:00',
      scheduledWorkHours: 5, scheduledBreakMinutes: 0,
      clockInTime: start, clockOutTime: '18:00', breakMinutes,
      regularHours: Math.round(regularBefore / 60 * 100) / 100, workedMinutes: regularBefore + otBefore,
      overtimeMinutes: otBefore, overtimeHours: otBefore / 60,
      overtimePayAllocations: otBefore ? [{ rate: 200, minutes: otBefore }] : [],
    });
    const path = `employeeTimesheets/${original.id}`;
    const { db, service } = fixture({ [path]: original });
    await service.completeAfterHours(input());
    const saved = db.read(path);
    assert.equal(saved.workedMinutes, original.workedMinutes + 75);
    assert.equal(saved.regularHours, regularAfter / 60);
    assert.equal(saved.overtimeMinutes, otBefore + addedOT);
    assert.equal(saved.overtimeHours, Math.round((otBefore + addedOT) / 60 * 100) / 100);
    assert.deepEqual(saved.overtimePayAllocations, original.overtimePayAllocations);
    assert.deepEqual(overtimeRateTotals(saved), { at150: addedOT, at200: otBefore, unassigned: 0, requiresReview: false });
    assert.equal(saved.attendanceHistory.length, 1);
    assert.equal(saved.attendanceHistory[0].before.regularHours, original.regularHours);
    assert.equal(saved.attendanceHistory[0].after.overtimeMinutes, saved.overtimeMinutes);
    await service.completeAfterHours(input());
    assert.deepEqual(db.read(path), saved);
  }
});

test('an emergency starting before a part-time shift ends counts the full gap-free extension exactly once', async () => {
  // After-hours bookings can start at 17:00 even if this individual shift ends later.
  // The manual interval already covers all 270 scheduled work minutes, with the
  // unused 30-minute break at the end. The order now adds 17:30–19:15 (105 min).
  const original = existingAttendance({
    partTimePremium: false, scheduledStartTime: '13:00', scheduledEndTime: '18:00',
    scheduledWorkHours: 4.5, scheduledBreakMinutes: 30, regularHours: 7.5, workedMinutes: 450,
    clockInTime: '10:00', clockOutTime: '17:30', breakMinutes: 0,
  });
  const path = `employeeTimesheets/${original.id}`;
  const { db, service } = fixture({ [path]: original });
  await service.completeAfterHours(input());
  const saved = db.read(path);
  assert.equal(saved.workedMinutes, 555);
  assert.equal(saved.regularHours, 8);
  assert.equal(saved.overtimeMinutes, 75);
  assert.equal(saved.noWorkNoPayHours, 0);
  assert.equal(saved.paidFreeHours, 0);
  await service.completeAfterHours(input());
  assert.deepEqual(db.read(path), saved);
});

test('explicit outside-shift premium on a part-time day remains effective below eight hours', async () => {
  const original = existingAttendance({
    partTimePremium: true, scheduledStartTime: '13:00', scheduledEndTime: '18:00',
    scheduledWorkHours: 5, scheduledBreakMinutes: 0, regularHours: 5, workedMinutes: 300,
    clockInTime: '13:00', clockOutTime: '18:00', breakMinutes: 0,
  });
  const path = `employeeTimesheets/${original.id}`;
  const { db, service } = fixture({ [path]: original });
  await service.completeAfterHours(input());
  const saved = db.read(path);
  assert.equal(saved.regularHours, 5);
  assert.equal(saved.overtimeMinutes, 75);
  assert.equal(saved.workedMinutes, 375);
});

test('Work Order completion rejects cross-date overlap before any document changes', async () => {
  const { db, service } = fixture({
    'employeeTimesheets/driver-1_2026-08-28': { employeeId: 'driver-1', date: '2026-08-28', clockInTime: '00:00', clockOutTime: '01:00' },
  }, '2026-08-28T04:30:00.000Z');
  const before = JSON.stringify([...db.store]);
  await assert.rejects(service.completeAfterHours(input()), (error) => error.code === 'attendance_overlap');
  assert.equal(JSON.stringify([...db.store]), before);
});


test('Work Order uses a sole legacy attendance ID and rejects duplicate identity', async () => {
  const original = existingAttendance({ id: 'legacy-day', workIntervals: [{startTime:'08:00',endTime:'17:00',startDayOffset:0,endDayOffset:0,breakMinutes:60}], overtimePayAllocations: [] });
  const { db, service } = fixture({ 'employeeTimesheets/legacy-day': original });
  await service.completeAfterHours(input());
  assert.equal(db.read('employeeTimesheets/legacy-day').id, 'legacy-day');
  assert.equal(db.read('employeeTimesheets/legacy-day').overtimeMinutes, 105);
  assert.equal(db.read(`employeeTimesheets/driver-1_${WORK_DATE}`), undefined);
  const duplicate = fixture({ 'employeeTimesheets/legacy-day': original, [`employeeTimesheets/driver-1_${WORK_DATE}`]: original });
  const before = JSON.stringify([...duplicate.db.store]);
  await assert.rejects(duplicate.service.completeAfterHours(input()), error => error.code === 'attendance_identity_conflict');
  assert.equal(JSON.stringify([...duplicate.db.store]), before);
});

test('Work Order discovers adjacent overnight attendance under a legacy ID', async () => {
  const { db, service } = fixture({ 'employeeTimesheets/legacy-adjacent': { id: 'legacy-adjacent', employeeId: 'driver-1', date: '2026-08-28', clockInTime: '00:00', clockOutTime: '01:00' } }, '2026-08-28T04:30:00.000Z');
  const before = JSON.stringify([...db.store]);
  await assert.rejects(service.completeAfterHours(input()), error => error.code === 'attendance_overlap');
  assert.equal(JSON.stringify([...db.store]), before);
});

test('overnight daily shift snapshot survives Work Order evidence and retry with manual 200% intact', async () => {
  const id = `driver-1_${WORK_DATE}`;
  const original = existingAttendance({
    regularHours: 8, workedMinutes: 840, overtimeMinutes: 360, overtimeHours: 6,
    clockInTime: '15:00', clockOutTime: '05:00', breakMinutes: 0,
    scheduledStartTime: '15:00', scheduledEndTime: '00:00', scheduledEndDayOffset: 1,
    scheduledWorkHours: 8, scheduledBreakMinutes: 60, scheduledPaidFreeMinutes: 0,
    attendanceShiftOverride: {startTime:'15:00',endTime:'00:00',endDayOffset:1,breakMinutes:60}, attendanceShiftRevision: 1,
    workIntervals: [{startTime:'15:00',endTime:'05:00',startDayOffset:0,endDayOffset:1,breakMinutes:0}],
    overtimePayAllocations: [{rate:200,minutes:360}], attendanceHistory: [], unknownField: {retained:true},
  });
  const { db, service } = fixture({[`employeeTimesheets/${id}`]:original}, '2026-08-28T10:00:00.000Z'); // 06:00 Aruba, 60 new minutes
  await service.completeAfterHours(input());
  const saved = db.read(`employeeTimesheets/${id}`);
  assert.equal(saved.workedMinutes,900); assert.equal(saved.overtimeMinutes,420); assert.equal(saved.regularHours,8);
  assert.equal(saved.scheduledStartTime,'15:00');assert.equal(saved.scheduledEndTime,'00:00');assert.equal(saved.scheduledEndDayOffset,1);
  assert.deepEqual(saved.attendanceShiftOverride,original.attendanceShiftOverride);assert.deepEqual(saved.overtimePayAllocations,original.overtimePayAllocations);
  assert.equal(saved.attendanceShiftRevision,2);assert.equal(saved.attendanceHistory.length,1);assert.deepEqual(saved.unknownField,{retained:true});
  await service.completeAfterHours(input());assert.deepEqual(db.read(`employeeTimesheets/${id}`),saved);
});
