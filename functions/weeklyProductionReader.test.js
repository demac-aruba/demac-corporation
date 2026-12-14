'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {halfDayRule, isHalfDay, bookingSlots} = require('./bookingSchedulingPrimitives');
const {scheduleForDate} = require('./vanRosterHistory');
const van = 'VAN-3';
const legacy = {vanId:van, active:true, weekday:1, workdayStart:'08:00',workdayEnd:'13:00'};
const changed = {...legacy, scheduleHistory:[
  {effectiveFrom:'2026-12-19', value:{active:true,weekday:6,workdayStart:'09:00',workdayEnd:'12:00'}},
  {effectiveFrom:'2027-01-04', value:legacy},
]};
test('A future change cannot affect earlier dates, including historical slots',()=>{
  for(let d=new Date('2025-12-19');d.toISOString().slice(0,10)<'2026-12-19';d.setUTCDate(d.getUTCDate()+1)){
    const date=d.toISOString().slice(0,10);
    assert.equal(isHalfDay(van,date,[changed]),isHalfDay(van,date,[legacy]));
    assert.deepEqual(bookingSlots(halfDayRule(van,date,[changed])),bookingSlots(isHalfDay(van,date,[legacy])));
  }
});
test('Only the new window applies from its effective date through the next revision',()=>{
  assert.deepEqual(bookingSlots(halfDayRule(van,'2026-12-19',[changed])),['09:30','10:30']);
  assert.equal(isHalfDay(van,'2026-12-21',[changed]),false);
  assert.equal(isHalfDay(van,'2027-01-02',[changed]),true);
  assert.equal(isHalfDay(van,'2027-01-04',[changed]),true);
  assert.equal(isHalfDay(van,'2027-01-09',[changed]),false);
  assert.equal(scheduleForDate(changed,'2027-01-02').weekday,6);
  assert.equal(isHalfDay('VAN-2','2026-12-19',[changed]),false);
});
