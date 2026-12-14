'use strict';
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict'), path = require('node:path'), fs = require('node:fs');
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { createOfficeBookingAuthorityFacade } = require('./officeBookingAuthorityFacade');
const { seed } = require('./test-support/vanRosterFixture');
const tools = process.env.VAN_ROSTER_TEST_TOOLS;
if (!tools) throw Error('Isolated VAN_ROSTER_TEST_TOOLS required');
const { initializeTestEnvironment, assertFails, assertSucceeds } = require(path.join(tools,'node_modules/@firebase/rules-unit-testing'));
const { doc, updateDoc, setDoc, getDoc, deleteDoc } = require(path.join(tools,'node_modules/firebase/firestore'));
const PROJECT = 'demo-demac-van-roster';
if (process.env.GCLOUD_PROJECT !== PROJECT || process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8426' || process.env.GOOGLE_APPLICATION_CREDENTIALS) throw Error('Loopback demo emulator without production credentials required');
const app = initializeApp({projectId:PROJECT},'van-roster-test'), db = getFirestore(app);
const facade = createOfficeBookingAuthorityFacade({ db, verifyIdToken: async token => { if(token==='invalid') throw Error('Invalid token'); return {uid:token}; } });
const call = (action,data,uid='operator') => facade.handle({method:'POST',headers:uid?{authorization:'Bearer '+uid}:{},body:{action,data}});
let environment;
before(async()=>{ environment=await initializeTestEnvironment({projectId:PROJECT,firestore:{host:'127.0.0.1',port:8426,rules:fs.readFileSync(path.join(__dirname,'../firestore.rules'),'utf8')}}); });
beforeEach(async()=>{await environment.clearFirestore();const batch=db.batch();for(const [ref,value] of Object.entries(seed())){if(['workOrders/pending','appointments/appointment'].includes(ref))value.date=require('./bookingSchedulingPrimitives').arubaDateParts().date;batch.set(db.doc(ref),value);}await batch.commit();});
after(async()=>{await environment.cleanup();await db.terminate();await deleteApp(app);});
async function request(){const view=await call('get_van_roster');assert.equal(view.status,200);const {rows,token,effectiveDate}=view.body;[rows[0].regularHelperId,rows[1].regularHelperId]=[rows[1].regularHelperId,rows[0].regularHelperId];return {rows,expectedToken:token,effectiveDate,requestId:'emulator-swap-001'};}
test('HTTP boundary rejects anonymous/invalid/technical callers before writes',async()=>{
 for(const uid of [null,'invalid'])assert.equal((await call('save_van_roster',{},uid)).status,401);
 assert.equal((await call('get_van_roster',{},'login-helper-a')).status,403);
});
test('real Firestore query transactions serialize swaps, preserve linked data and permit exact retry',async()=>{
 // Fixture dates use the actual authority business date, with no live data involved.
 const req=await request();
 const results=await Promise.all([call('save_van_roster',req),call('save_van_roster',{...req,requestId:'emulator-swap-002'})]);
 assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
 const index=results.findIndex(r=>r.status===200),saved=index?{...req,requestId:'emulator-swap-002'}:req;
 assert.equal((await call('save_van_roster',saved)).body.replayed,true);
 assert.equal((await db.doc('vans/legacy-101').get()).data().regularHelperId,'helper-b');
 assert.equal((await db.doc('staffProfiles/helper-a').get()).data().primaryVanId,'VAN-2');
 assert.equal((await db.doc('users/login-helper-a').get()).data().vanId,'VAN-2');
 assert.equal((await db.doc('employeeTimesheets/helper-a_2026-10-19').get()).data().overtimeMinutes,60);
});
test('rules allow vehicle maintenance but reject direct crew/history mutations even for old admin clients',async()=>{
 await db.doc('users/admin').set({active:true,role:'admin'});
 for(const uid of ['operator','admin']){
  const client=environment.authenticatedContext(uid).firestore(),van=doc(client,'vans/legacy-101');
  await assertSucceeds(getDoc(van));await assertSucceeds(updateDoc(van,{odometerKm:5000}));
  for(const patch of [{regularHelperId:'helper-b'},{responsibleStaffId:'tech-b'},{additionalHelperId:'spare'},{technicianIds:['tech-b']},{crewHistory:[]},{crewRevision:'forged'}])await assertFails(updateDoc(van,patch));
  await assertFails(setDoc(doc(client,'vans/forged'),{name:'Van 9',status:'Disponible',responsibleStaffId:'tech-a',regularHelperId:'helper-a'}));
  await assertSucceeds(setDoc(doc(client,'vans/empty-'+uid),{name:'Van 9',status:'Fuera de servicio',technicianIds:[]}));
  await assertFails(setDoc(doc(client,'businessSettings/van-roster/events/forged'),{actor:uid}));
  await assertFails(getDoc(doc(client,'businessSettings/van-roster/events/forged')));
 }
 const tech=environment.authenticatedContext('login-helper-a').firestore();await assertFails(updateDoc(doc(tech,'vans/legacy-101'),{odometerKm:6000}));
});

test('weekly schedule history is writable only through the authorized command, including from old admin sessions', async () => {
  await db.doc('users/admin').set({ active: true, role: 'admin' });
  for (const uid of ['operator', 'admin', 'login-helper-a']) {
    const client = environment.authenticatedContext(uid).firestore();
    const rule = doc(client, 'vanHalfDaySchedules/a');
    await assertSucceeds(getDoc(rule));
    await assertFails(setDoc(doc(client, 'vanHalfDaySchedules/duplicate'), { vanId: 'VAN-1', weekday: 4 }));
    await assertFails(updateDoc(rule, { weekday: 5 }));
    await assertFails(updateDoc(rule, { scheduleHistory: [], scheduleRevision: 'forged' }));
    await assertFails(deleteDoc(rule));
  }
  const action = 'save_van_weekly_schedule';
  for (const uid of [null, 'invalid']) assert.equal((await call(action, {}, uid)).status, 401);
  assert.equal((await call(action, {}, 'login-helper-a')).status, 403);
  const { arubaDateParts, addDays, weekday } = require('./bookingSchedulingPrimitives');
  const today = arubaDateParts().date;
  const effectiveFrom = addDays(today, 7);
  const change = { vanId: 'VAN-1', scheduleId: 'a', weekday: 6, effectiveFrom, expectedRevision: '',
    workdayStart: '08:00', workdayEnd: '13:00' };
  assert.equal((await call(action, { ...change, effectiveFrom: addDays(today, -1) })).status, 400);
  const saturday = addDays(effectiveFrom, 6 - weekday(effectiveFrom));
  const order = db.doc('workOrders/future');
  await order.set({ date: saturday, status: 'Confirmada', time: '13:30', scheduledSlots: 2, vanId: 'VAN-1' });
  const blocked = await call(action, change);
  assert.equal(blocked.body.error.code, 'schedule_booking_conflict');
  assert.equal((await order.get()).data().time, '13:30');
  await order.update({ time: '09:30' });
  const attempts = [change, { ...change, weekday: 4 }];
  const results = await Promise.all(attempts.map(data => call(action, data)));
  assert.deepEqual(results.map(item => item.status).sort(), [200, 409]);
  const winner = attempts[results.findIndex(item => item.status === 200)];
  assert.equal((await call(action, winner)).body.replayed, true);
  const saved = (await db.doc('vanHalfDaySchedules/a').get()).data();
  assert.equal(saved.weekday, 1);
  assert.equal(saved.scheduleHistory.length, 1);
  assert.equal(saved.scheduleHistory[0].value.weekday, winner.weekday);
  assert.equal(saved.scheduleHistory[0].actorId, 'operator');
  assert.equal((await db.doc('employeeTimesheets/helper-a_2026-10-19').get()).data().overtimeMinutes, 60);
});

test('a concurrent weekly change and afternoon appointment cannot both win, even with no prior schedule document', async () => {
  const { createBookingAuthority } = require('./bookingAuthorityFirestore');
  const { createSchedulingProvider } = require('./bookingAuthoritySchedulingProvider');
  const { seedRecords } = require('./test-support/manualMoveSynthetic.cjs');
  const { arubaDateParts, addDays, weekday } = require('./bookingSchedulingPrimitives');
  const today = arubaDateParts().date;
  const date = addDays(today, 8 - weekday(today)); // A future Monday in Aruba.
  const vanId = 'VAN-2';
  await environment.clearFirestore();
  const batch = db.batch();
  for (const [path, value] of Object.entries(seedRecords(date))) batch.set(db.doc(path), value);
  await batch.commit();
  const booking = createBookingAuthority({ db, availabilityProvider: createSchedulingProvider({ db }),
    clock: () => new Date(date + 'T12:00:00Z') });
  const actor = { id: 'demo-office', source: 'office-scheduling' };
  const context = { channel: 'office', requiredPrimaryVanId: vanId };
  const request = { customerId: 'DEMO-CUSTOMER', propertyId: 'DEMO-PROPERTY',
    workLines: [{ id: 'line-1', presetId: 'standard_service', serviceId: 'SYNTHETIC-SERVICE', quantity: 2 }],
    constraints: { requestedDate: date, requestedTime: '13:30' } };
  const offer = await booking.checkAvailability({ request, actor, context });
  const option = offer.options.find(item => item.time === '13:30' && item.assignments[0].vanId === vanId);
  assert.ok(option);
  const scheduleId = 'half-day-' + vanId;
  const [change, reservation] = await Promise.allSettled([
    call('save_van_weekly_schedule', { vanId, scheduleId, expectedRevision: '', effectiveFrom: date,
      weekday: 1, workdayStart: '08:00', workdayEnd: '13:00' }, actor.id),
    booking.createAppointment({ offerId: offer.offer.id, offerVersion: offer.offer.version, optionId: option.id,
      idempotencyKey: 'weekly-change-race-01', actor, context }),
  ]);
  assert.equal(change.status, 'fulfilled');
  const changed = change.value.status === 200;
  assert.notEqual(changed, reservation.status === 'fulfilled', JSON.stringify([change, reservation]));
  if (changed) {
    // Booking Authority rechecks once before opening the transaction and again inside it.
    const rejected = reservation.reason;
    if (rejected.code === 'availability_changed') assert.equal(rejected.details.reason, 'capacity-or-route-changed');
    else {
      assert.equal(rejected.code, 'slot_conflict');
      assert.equal(rejected.details.reason, 'invalid-capacity-interval');
    }
  } else assert.equal(change.value.body.error.code, 'schedule_booking_conflict');
  const locks = await db.collection('bookingCapacityLocks').where('vanId', '==', vanId).get();
  assert.equal(locks.size, changed ? 0 : 2);
  assert.equal((await db.doc('vanHalfDaySchedules/' + scheduleId).get()).exists, changed);
  assert.equal((await db.collection('appointments').where('primaryVanId', '==', vanId).get()).size, changed ? 0 : 1);
  assert.equal((await db.collection('workOrders').where('vanId', '==', vanId).get()).size, changed ? 0 : 1);
});
