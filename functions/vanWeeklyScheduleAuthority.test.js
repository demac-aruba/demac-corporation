'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { TransactionalFirestore } = require('./test-support/transactionalFirestore');
const { seed } = require('./test-support/vanRosterFixture');
const { ACTION, createVanWeeklyScheduleAuthority } = require('./vanWeeklyScheduleAuthority');
const { scheduleForDate } = require('./vanRosterHistory');
const { canonicalizeSchedulingData } = require('./bookingVanIdentity');
const { halfDayRule, bookingSlots, addDays } = require('./bookingSchedulingPrimitives');

const path = 'vanHalfDaySchedules/a';
const change = { vanId: 'VAN-1', scheduleId: 'a', expectedRevision: '',
  effectiveFrom: '2026-12-19', weekday: 6, workdayStart: '08:00', workdayEnd: '13:00' };

function setup(patch = {}, clock = () => new Date('2026-12-15T01:00:00Z')) {
  const db = new TransactionalFirestore({ ...seed(), ...patch });
  const api = createVanWeeklyScheduleAuthority({ db, clock });
  const save = (data = {}, uid = 'operator') => api.execute({ action: ACTION, data: { ...change, ...data }, uid });
  return { db, save };
}

function slots(rule, date) {
  const data = canonicalizeSchedulingData({ vans: [{ id: 'legacy-101', name: 'Van 1' }], vanHalfDaySchedules: [rule] });
  return bookingSlots(halfDayRule('VAN-1', date, data.vanHalfDaySchedules));
}

test('append, schedule a return, then insert and correct a date without rewriting the baseline, bookings or payroll', async () => {
  const { db, save } = setup();
  const before = structuredClone(db.store);
  const a = await save();
  const b = await save({ expectedRevision: a.schedule.scheduleRevision, effectiveFrom: '2027-01-04', weekday: 1 });
  const c = await save({ expectedRevision: b.schedule.scheduleRevision, effectiveFrom: '2026-12-26', weekday: 3 });
  const d = await save({ expectedRevision: c.schedule.scheduleRevision, effectiveFrom: '2026-12-26', weekday: 4, workdayEnd: '12:00' });
  const saved = db.read(path);
  for (const [key, value] of before) {
    if (key !== path) assert.deepEqual(db.read(key), value, key);
    else for (const field of Object.keys(value)) assert.deepEqual(saved[field], value[field]);
  }
  assert.equal(db.store.size, before.size);
  assert.equal(saved.scheduleRevision, d.schedule.scheduleRevision);
  assert.equal(saved.scheduleHistory.length, 4);
  assert.equal(saved.scheduleHistory[2].value.weekday, 3);
  assert.equal(saved.scheduleHistory[3].actorId, 'operator');
  for (let day = '2026-01-01'; day < change.effectiveFrom; day = addDays(day, 1)) {
    assert.deepEqual(slots(saved, day), slots(before.get(path), day), day);
  }
  assert.equal(slots(saved, '2026-12-19').length, 4);
  assert.equal(slots(saved, '2026-12-21').length, 6);
  assert.equal(slots(saved, '2026-12-26').length, 6);
  assert.deepEqual(slots(saved, '2026-12-31'), ['08:30', '09:30', '10:30']);
  assert.equal(slots(saved, '2027-01-04').length, 4);
  assert.equal(slots(saved, '2028-01-03').length, 4);
});

test('first rule on a new Van has no retroactive weekday, even in its own first week', async () => {
  const { save } = setup();
  const { schedule } = await save({ vanId: 'VAN-5', scheduleId: 'half-day-VAN-5' });
  assert.equal(scheduleForDate(schedule, '2026-12-12').weekday, undefined);
  assert.equal(scheduleForDate(schedule, '2026-12-19').weekday, 6);
});

test('actual Aruba day is inclusive, including UTC rollover, and a transaction spanning midnight cannot backdate', async () => {
  const { save } = setup();
  await assert.rejects(save({ effectiveFrom: '2026-12-13' }), { code: 'schedule_past' });
  await save({ effectiveFrom: '2026-12-14' });
  let tick = 0;
  const rollover = setup({}, () => new Date(tick++ ? '2026-12-15T04:00:00Z' : '2026-12-15T03:59:59Z'));
  await assert.rejects(rollover.save({ effectiveFrom: '2026-12-14' }), { code: 'schedule_past' });
  assert.equal(rollover.db.revision, 0);
});

test('invalid dates, Sundays, unsupported windows, wrong IDs, inactive and unauthorized users cannot change history', async () => {
  const { db, save } = setup({ 'users/disabled': { active: false, role: 'admin' }, 'users/payroll': { active: true, role: 'accounting' } });
  for (const uid of ['login-helper-a', 'disabled', 'unknown', 'payroll']) {
    await assert.rejects(save({}, uid), { status: 403 });
  }
  for (const invalid of [{ effectiveFrom: '2026-02-30' }, { effectiveFrom: '' }, { effectiveFrom: '2026-12-1' },
    { weekday: 0 }, { weekday: 7 }, { weekday: '6' }, { workdayStart: '13:00' }, { workdayEnd: '25:15' },
    { workdayStart: '11:00', workdayEnd: '11:15' }, { workdayEnd: '17:00' }, { expectedRevision: 'forged' },
    { scheduleId: 'b' }, { vanId: 'VAN-9' }, { scheduleId: 'a/log' }]) {
    await assert.rejects(save(invalid));
  }
  assert.equal(db.revision, 0);
  const result = await save({ actorId: 'admin', scheduleHistory: [], active: false, crewHistory: [], scheduleVanId: 'VAN-7' });
  assert.equal(result.schedule.scheduleHistory[0].actorId, 'operator');
  assert.equal(result.schedule.scheduleVanId, 'VAN-1');
  assert.equal(result.schedule.scheduleHistory[0].value.active, true);
  assert.equal(result.schedule.crewHistory, undefined);
});

test('concurrent corrections serialize, lost responses replay, superseded retries cannot restore stale state', async () => {
  const { db, save } = setup();
  const edits = [{ weekday: 3 }, { weekday: 4 }];
  const results = await Promise.allSettled(edits.map(edit => save(edit)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'schedule_stale');
  const winner = edits[results.findIndex(r => r.status === 'fulfilled')];
  const retry = await save(winner);
  assert.equal(retry.replayed, true);
  assert.equal(db.read(path).scheduleHistory.length, 1);
  await save({ expectedRevision: retry.schedule.scheduleRevision, weekday: 5 });
  await assert.rejects(save(winner), { code: 'schedule_stale' });
  assert.equal(db.read(path).scheduleHistory.length, 2);
});

test('pending work, holds, shifts crossing the window and the old extra spot block the change atomically', async () => {
  for (const row of [
    { time: '13:30' }, { time: '14:30', status: 'Reserva temporal' },
    { time: '10:30', scheduledSlots: 2 }, { time: '08:30', fullDaySingleProperty: true },
    { time: '11:30', date: '2026-12-21' }, { time: '11:30', appointmentDurationMinutes: 120 },
    { time: '10:30', serviceId: 'two' }, { time: '' },
    { time: '10:30', scheduledSlots: ['10:30', '13:30'] },
    { time: '09:30', scheduledSlots: ['09:30'], appointmentCapacityEndTime: '13:30' },
    { time: '09:30', scheduledSlots: 1, appointmentEndTime: '14:00' },
    { time: '09:30', duration: 240 },
  ]) {
    const { db, save } = setup({ 'workOrders/future': { vanId: 'legacy-101', status: 'Asignada', date: '2026-12-19', ...row },
      'services/two': { durationMinutes: 120 } });
    await assert.rejects(save(), { code: 'schedule_booking_conflict' });
    assert.equal(db.revision, 0);
  }
  const prior = { ...seed()[path], weekday: 6, workdayEnd: '11:30' };
  const exact = setup({ [path]: prior, 'workOrders/oldAnchor': { date: '2026-12-19', time: '11:30', vanId: 'VAN-1' } });
  await assert.rejects(exact.save({ workdayEnd: '11:30' }), { code: 'schedule_booking_conflict' });
});

test('in-window, earlier, cancelled, other-Van and beyond-next-change work remains untouched', async () => {
  const order = { date: '2026-12-19', time: '13:30', vanId: 'VAN-1', status: 'Confirmada' };
  const { db, save } = setup({
    'workOrders/earlier': { ...order, date: '2026-12-12' },
    'workOrders/fits': { ...order, time: '09:30', scheduledSlots: 2 },
    'workOrders/legacy': { ...order, time: '08:30', scheduledSlots: ['08:30'] },
    'workOrders/cancelled': { ...order, status: 'Cancelada' },
    'workOrders/other': { ...order, vanId: 'VAN-2' },
    'workOrders/later': { ...order, date: '2027-01-09' },
  });
  const later = await save({ effectiveFrom: '2027-01-04', weekday: 1 });
  await save({ expectedRevision: later.schedule.scheduleRevision });
  assert.equal(db.revision, 2);
});

test('ambiguous or oversized reads fail closed without a partial update', async () => {
  const duplicate = setup({ 'vanHalfDaySchedules/dup': { vanId: 'VAN-1', weekday: 4 } });
  await assert.rejects(duplicate.save(), { code: 'schedule_identity' });
  const volume = setup(Object.fromEntries(Array.from({ length: 1001 }, (_, i) =>
    ['workOrders/' + i, { date: '2026-12-20', vanId: 'VAN-2' }])));
  await assert.rejects(volume.save(), { code: 'schedule_volume' });
  assert.equal(volume.db.revision, 0);
});

test('renumbering a physical alias cannot reassign a versioned history to a different Van', async () => {
  const { db, save } = setup();
  const { schedule } = await save();
  db.write('vans/legacy-101', { ...db.read('vans/legacy-101'), name: 'Van 7' });
  db.write('vans/VAN-1', { name: 'Van 1' });
  await assert.rejects(save({ vanId: 'VAN-7', expectedRevision: schedule.scheduleRevision }), { code: 'schedule_identity' });
  await assert.rejects(save({ scheduleId: 'half-day-VAN-1' }), { code: 'schedule_identity' });
  assert.equal(db.read(path).scheduleVanId, 'VAN-1');
  assert.equal(db.read(path).scheduleHistory.length, 1);
});
