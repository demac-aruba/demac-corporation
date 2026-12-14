'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TransactionalFirestore } = require('./test-support/transactionalFirestore');
const { scheduleForDate } = require('./vanRosterHistory');
const { createVanRosterAuthority, snapshotProjection } = require('./vanRosterAuthority');
const { canonicalizeSchedulingData } = require('./bookingVanIdentity');
const { isHalfDay, halfDayRule, addDays } = require('./bookingSchedulingPrimitives');
const { canonicalDaySlots } = require('./technicianScheduleAvailability');
const { resolvedTechnicalSchedule } = require('./workOrderApplicationService');
const { ordinaryMoveWindow } = require('./bookingOperationalMoveOvertime');
const { internalVanBlocks } = require('./internalVanBlocks');

const vanId = 'VAN-8';
const baseline = { id: 'a', vanId, active: true, weekday: 1, workdayStart: '08:00', workdayEnd: '13:00' };
const version = (effectiveFrom, weekday, workdayStart = '08:00', workdayEnd = '13:00') => ({
  effectiveFrom, actorId: 'operator', at: '2026-12-14T16:00:00Z',
  value: { active: true, weekday, workdayStart, workdayEnd },
});
const changed = { ...baseline, scheduleHistory: [
  version('2027-01-01', 1),
  version('2026-12-19', 3),
  version('2026-12-19', 6, '09:00', '12:00'),
] };

test('before first change every day retains its legacy capacity, Field schedule and technician slots', () => {
  const before = structuredClone(changed);
  // Includes original August cutoff, Sundays, and a legacy short worked window.
  for (let date = '2026-07-01'; date < '2026-12-19'; date = addDays(date, 1)) {
    for (const reader of [isHalfDay, canonicalDaySlots]) {
      const old = { ...baseline, workdayEnd: '11:00' };
      assert.deepEqual(reader(vanId, date, [{ ...changed, ...old }]), reader(vanId, date, [old]), date);
    }
    assert.deepEqual(resolvedTechnicalSchedule(date, vanId, [changed]), resolvedTechnicalSchedule(date, vanId, [baseline]), date);
  }
  assert.deepEqual(changed, before);
  assert.equal(isHalfDay(vanId, '2026-07-27', [changed]), false);
  assert.equal(isHalfDay(vanId, '2026-08-03', [changed]), true);
});

test('effective date is inclusive, later append wins ties, future changes survive and identity is frozen', () => {
  const dated = scheduleForDate(changed, '2026-12-19');
  assert.equal(dated.weekday, 6);
  assert.equal(isHalfDay(vanId, '2026-12-21', [changed]), false);
  assert.equal(isHalfDay(vanId, '2026-12-26', [changed]), true);
  assert.equal(isHalfDay(vanId, '2027-01-02', [changed]), false);
  assert.equal(isHalfDay(vanId, '2027-01-04', [changed]), true);
  assert.equal(isHalfDay('VAN-9', '2026-12-19', [changed]), false);
  assert.equal(isHalfDay(vanId, '2026-12-19', [{ ...changed, active: false }]), false);
  const tampered = structuredClone(changed);
  Object.assign(tampered.scheduleHistory.at(-1).value, { vanId: 'VAN-9', id: 'wrong', scheduleHistory: [] });
  assert.deepEqual(scheduleForDate(tampered, '2026-12-19'), { ...dated, scheduleHistory: tampered.scheduleHistory });
});

test('Field, technician messages and move planning resolve exact work windows and physical Van IDs', () => {
  const rule = { ...changed, vanId: 'physical-8', scheduleVanId: vanId };
  assert.equal(isHalfDay(vanId, '2026-12-14', [rule]), false); // Legacy non-catalog reader keeps its original result.
  assert.equal(isHalfDay('physical-8', '2026-12-14', [rule]), true);
  assert.equal(resolvedTechnicalSchedule('2026-12-14', vanId, [rule]).scheduledMinutes, 480);
  assert.deepEqual(canonicalDaySlots(vanId, '2026-12-19', [rule]), ['09:30', '10:30']);
  const window = ordinaryMoveWindow({ vanHalfDaySchedules: [rule] }, vanId, '2026-12-19');
  assert.deepEqual(window.starts, ['09:30', '10:30']);
  assert.deepEqual([window.start, window.end], [540, 720]);
  for (const id of [vanId, 'physical-8']) {
    assert.equal(halfDayRule(id, '2026-12-19', [rule], { physicalIds: true }).weekday, 6);
    const field = resolvedTechnicalSchedule('2026-12-19', id, [rule]);
    assert.deepEqual([field.startTime, field.endTime, field.scheduledMinutes], ['09:00', '12:00', 180]);
    assert.equal(resolvedTechnicalSchedule('2026-12-20', id, [rule]).scheduledMinutes, 0);
    assert.equal(resolvedTechnicalSchedule('2026-12-21', id, [rule]).scheduledMinutes, 480);
  }
});

test('a re-numbered physical alias never duplicates the saved lane in Booking Authority or the crew roster', () => {
  const vans = [{ id: 'physical-8', name: 'Van 9' }, { id: vanId, name: 'Van 8' }];
  const rules = [{ ...changed, vanId: 'physical-8', scheduleVanId: vanId }];
  const data = canonicalizeSchedulingData({ vans, vanHalfDaySchedules: rules });
  for (const [date, active, other] of [['2026-12-14', 'VAN-9', vanId], ['2026-12-19', vanId, 'VAN-9']]) {
    assert.equal(isHalfDay(active, date, data.vanHalfDaySchedules), true);
    assert.equal(isHalfDay(other, date, data.vanHalfDaySchedules), false);
    const rows = snapshotProjection(vans, rules, [], date).rows;
    assert.deepEqual(rows.filter(row => row.schedule).map(row => row.vanId), [active]);
  }
});

test('a first future rule remains absent from the current roster until midnight in Aruba', async () => {
  const db = new TransactionalFirestore({
    'users/operator': { active: true, role: 'office' },
    'vans/VAN-8': { active: true },
    'vanHalfDaySchedules/a': { vanId, active: true, scheduleHistory: changed.scheduleHistory },
  });
  const get = time => createVanRosterAuthority({ db, clock: () => new Date(time) })
    .execute({ action: 'get_van_roster', uid: 'operator' });
  const before = await get('2026-12-19T03:59:59Z');
  assert.equal(before.rows[0].schedule, null);
  assert.equal(halfDayRule(vanId, '2026-12-14', [db.read('vanHalfDaySchedules/a')]), null);
  const after = await get('2026-12-19T04:00:00Z');
  assert.equal(after.rows[0].schedule.weekday, 6);
  assert.equal(after.rows[0].schedule.workdayEnd, '12:00');
  assert.equal(db.revision, 0);
});

test('internal blocks use the dated worked window and reject an overlapping rest slot without writes', async () => {
  const db = new TransactionalFirestore({
    'vans/VAN-8': { active: true, responsibleStaffId: 'driver' },
    'staffProfiles/driver': { active: true, canDriveVan: true },
    'vanHalfDaySchedules/a': changed,
  });
  const block = start => internalVanBlocks(db, 'create_internal_block', {
    blockId: 'e462ab78-739f-4cfa-9777-8531676d9303', date: '2026-12-19', vanId, reason: 'staff', start, count: 2,
  }, { id: 'operator' });
  for (const start of ['08:30', '10:30', '13:30']) {
    await assert.rejects(block(start), /spots/);
    assert.equal(db.revision, 0);
  }
  assert.equal((await block('09:30')).success, true);
  assert.deepEqual(db.read('vanHalfDaySchedules/a'), changed);
});
