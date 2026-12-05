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

test('weekly rules accept only authenticated appends from today in Aruba and preserve legacy history', async () => {
  const vanId = 'VAN-1';
  const baseline = { vanId, weekday: 1, active: true, workdayStart: '08:00', workdayEnd: '13:00' };
  const path = 'vanHalfDaySchedules/legacy-half-day-1';
  await db.doc(path).set(baseline);
  const office = environment.authenticatedContext('operator').firestore();
  const rule = doc(office, path);
  const day = (offset) => {
    const arubaTime = new Date(Date.now() - 4 * 3600000 + offset * 86400000);
    return arubaTime.toISOString().slice(0, 10);
  };
  const saturday = { effectiveFrom: day(0), weekday: 6, active: true, workdayStart: '08:00', workdayEnd: '13:00', savedBy: 'operator' };
  const monday = { ...saturday, effectiveFrom: day(35), weekday: 1 };
  // A stale tab must be denied even before the first dated change.
  await assertFails(updateDoc(rule, { weekday: 6 }));
  await assertFails(deleteDoc(rule));
  await assertSucceeds(updateDoc(rule, { versions: [saturday] }));
  const correction = { ...saturday, workdayEnd: '12:00' };
  await assertSucceeds(updateDoc(rule, { versions: [saturday, monday] }));
  await assertSucceeds(updateDoc(rule, { versions: [saturday, monday, correction] }));
  const history = [saturday, monday, correction];
  await assertFails(setDoc(rule, baseline));
  await assertFails(updateDoc(rule, { weekday: 6, versions: [...history, saturday] }));
  await assertFails(updateDoc(rule, { versions: [saturday, monday] }));
  await assertFails(updateDoc(rule, { versions: [correction, monday, correction, monday] }));
  for (const invalid of [
    { effectiveFrom: day(-1) }, { effectiveFrom: '2099-02-30' }, { weekday: 0 },
    { workdayEnd: '07:30' }, { savedBy: 'someone-else' }, { vanId: 'VAN-2' },
  ]) {
    await assertFails(updateDoc(rule, { versions: [...history, { ...saturday, ...invalid }] }));
  }
  for (const uid of [null, 'login-helper-a']) {
    const client = uid ? environment.authenticatedContext(uid).firestore() : environment.unauthenticatedContext().firestore();
    await assertFails(updateDoc(doc(client, path), { versions: [...history, { ...saturday, savedBy: uid }] }));
  }

  const first = { vanId: 'VAN-99', active: false, versions: [monday] };
  const newRule = doc(office, 'vanHalfDaySchedules/half-day-VAN-99');
  await assertFails(setDoc(newRule, { ...first, active: true }));
  await assertFails(setDoc(doc(office, 'vanHalfDaySchedules/duplicate-id'), first));
  await assertSucceeds(setDoc(newRule, first));
  // Exercise the REST mask + exists=false used by the web editor on first configuration.
  const { createMockUserToken } = require(require.resolve('@firebase/util', { paths: [tools] }));
  const headers = { Authorization: 'Bearer ' + createMockUserToken({ sub: 'operator' }, PROJECT), 'Content-Type': 'application/json' };
  const collectionUrl = `http://127.0.0.1:8426/v1/projects/${PROJECT}/databases/(default)/documents/vanHalfDaySchedules`;
  const wire = await fetch(collectionUrl + '/half-day-VAN-99', { headers });
  assert.equal(wire.status, 200);
  const { fields } = await wire.json();
  fields.vanId = { stringValue: 'VAN-100' };
  const mask = new URLSearchParams({ 'currentDocument.exists': 'false' });
  for (const field of Object.keys(fields)) mask.append('updateMask.fieldPaths', field);
  const created = await fetch(collectionUrl + '/half-day-VAN-100?' + mask, { method: 'PATCH', headers, body: JSON.stringify({ fields }) });
  assert.equal(created.status, 200, await created.text());
  assert.deepEqual((await getDoc(rule)).data(), { ...baseline, versions: history });
});
