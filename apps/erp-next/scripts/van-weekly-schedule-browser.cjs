'use strict';
// Same optional tool paths as van-roster-browser.cjs. All requests stay inside Playwright.
const assert = require('node:assert/strict');
const path = require('node:path');
const { TransactionalFirestore } = require('../../../functions/test-support/transactionalFirestore');
const { seed } = require('../../../functions/test-support/vanRosterFixture');
const { createVanRosterAuthority } = require('../../../functions/vanRosterAuthority');
const { createVanWeeklyScheduleAuthority } = require('../../../functions/vanWeeklyScheduleAuthority');
const APP = path.resolve(__dirname, '..');
const paths = [APP, process.env.VAN_ROSTER_TEST_TOOLS, process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES].filter(Boolean);
const { build } = require(require.resolve('esbuild', { paths }));
const { chromium } = require(require.resolve('playwright', { paths }));

const stubs = {
  'auth-provider': `export function useAuth() { return { principal: {
    active: true, userId: 'operator', capabilities: new Set(location.search ? [] : ['scheduling.manage'])
  } }; }`,
  'client-config': "export const firebaseClientConfig = {projectId:'demo-test'};",
  session: "export const requireFirebaseWebSession = async () => ({uid:'operator', idToken:'test'});",
  'isolated-preview': "export const firebaseTransportUrl = () => '/office';",
  'van-schedule-settings': `export const getVanScheduleGroupSettings = async () => ({groups:[]});
    export const saveVanScheduleGroupSetting = async () => {throw Error('Unexpected WhatsApp edit')};`,
  'firestore-rest': `
    export const listFirestoreCollection = name => fetch('/collection/' + name).then(r => r.json());
    export const getFirestoreDocument = async (name,id) => (await listFirestoreCollection(name)).find(x => x.id === id);
    const deny = async () => { throw Error('Unexpected direct Firestore operation'); };
    export {deny as queryFirestoreCollectionDateRange, deny as saveFirestoreDocument,
      deny as updateFirestoreDocument, deny as mutateFirestoreDocumentWithReads};
  `,
};
async function assets() {
  const { outputFiles } = await build({
    absWorkingDir: APP, tsconfig: path.join(APP, 'tsconfig.json'), bundle: true, write: false,
    platform: 'browser', jsx: 'automatic', outfile: 'workspace.js',
    stdin: { loader: 'tsx', resolveDir: APP, contents: `
      import {createRoot} from 'react-dom/client';
      import {AdvancedVansWorkspace} from './components/vans/advanced-vans-workspace';
      import {loadLiveOperationalCapacityState, liveOperationalWindowAllows} from './lib/live-operational-capacity';
      import {loadCanonicalOperationsState} from './lib/canonical-operations';
      import {resolveEmployeeSchedule} from './lib/employee-work-schedule';
      createRoot(document.getElementById('app')).render(<AdvancedVansWorkspace/>);
      window.readDates = async dates => {
        const [capacity, ops] = await Promise.all([loadLiveOperationalCapacityState(), loadCanonicalOperationsState()]);
        return dates.map(date => [
          liveOperationalWindowAllows(capacity, 'VAN-1', date, '13:30', '14:30'),
          ...['tech-a', 'helper-a'].map(id => resolveEmployeeSchedule({
            profile: ops.staffProfiles.find(p => p.id === id), date, vans: ops.vans,
            halfDaySchedules: ops.vanHalfDaySchedules
          }).scheduledMinutes)
        ]);
      };
    ` },
    plugins: [{ name: 'synthetic-data', setup(b) {
      b.onResolve({filter: /.*/}, ({path: file}) => {
        const name = path.basename(file);
        if (Object.hasOwn(stubs, name)) return {path: name, namespace: 'synthetic'};
      });
      b.onLoad({filter: /.*/, namespace: 'synthetic'}, args => ({contents: stubs[args.path]}));
    }}],
  });
  return Object.fromEntries(outputFiles.map(f => ['/' + path.basename(f.path), f.text]));
}

async function exercise(browser, files, viewport) {
  // The browser's UTC date is already Tuesday. In Aruba it is still Monday.
  let now = new Date('2026-12-15T02:00:00Z');
  const db = new TransactionalFirestore(seed());
  db.write('workOrders/future', {date:'2026-12-19', time:'13:30', scheduledSlots:2,
    status:'Confirmada', vanId:'VAN-1', appointmentId:'synthetic-future'});
  const dependencies = {db, clock: () => now};
  const roster = createVanRosterAuthority(dependencies);
  const weekly = createVanWeeklyScheduleAuthority(dependencies);
  const attempts = [], errors = [];
  const page = await browser.newPage({viewport, timezoneId:'UTC', serviceWorkers:'block'});
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.setFixedTime(now);
  const origin = 'https://vans.test';
  const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>*{box-sizing:border-box}body{font:14px Arial}</style><link rel="stylesheet" href="/workspace.css">
    <div id="app"></div><script src="/workspace.js"></script>`;
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    if (Object.hasOwn(files, url.pathname)) return route.fulfill({
      contentType: url.pathname.endsWith('.js') ? 'text/javascript' : 'text/css', body: files[url.pathname],
    });
    if (url.pathname.startsWith('/collection/')) {
      const name = url.pathname.split('/').at(-1);
      const snapshot = await db.collection(name).get();
      return route.fulfill({json: snapshot.docs.map(doc => ({...doc.data(), id: doc.id}))});
    }
    if (url.pathname !== '/office') return route.abort();
    const request = {...route.request().postDataJSON(), uid: 'operator'};
    if (request.action !== 'get_van_roster') attempts.push(request);
    const api = request.action === 'get_van_roster' ? roster : weekly;
    try {
      return await route.fulfill({json: await api.execute(request)});
    } catch (error) {
      return route.fulfill({status: error.status || 500, json: {error: {code: error.code, message: error.message}}});
    }
  });

  await page.goto(origin);
  const field = name => page.getByLabel(name, {exact:true});
  const from = field('Effective from'), end = field('End');
  const weekday = page.getByRole('combobox', {name:'Partial-day weekday', exact:true});
  const save = page.getByRole('button', {name:'Save Weekly Schedule', exact:true});
  const dates = ['2026-12-07', '2026-12-14', '2026-12-19', '2026-12-21', '2026-12-26', '2027-01-04'];
  const readDates = () => page.evaluate(input => window.readDates(input), dates);
  const monday = [false, 300, 300], full = [true, 480, 480], saturday = [false, 240, 240];
  assert.equal(await from.inputValue(), '2026-12-14');
  assert.equal(await from.getAttribute('min'), '2026-12-14');
  assert.equal(await weekday.inputValue(), '1');
  assert.deepEqual(await readDates(), [monday, monday, full, monday, full, monday]);

  await from.fill('2026-12-13');
  assert.ok(await from.evaluate(el => el.validity.rangeUnderflow));
  assert.equal(await save.isDisabled(), true);
  await page.getByRole('alert').filter({hasText:'Aruba'}).waitFor();
  assert.equal(attempts.length, 0);

  // An existing Saturday reservation must block a change starting this week.
  const original = structuredClone(db.store);
  await from.fill('2026-12-14');
  await weekday.selectOption('6');
  await end.fill('12:00');
  await save.click();
  await page.getByRole('alert').filter({hasText:'2026-12-19'}).waitFor();
  assert.equal(attempts.length, 1);
  assert.deepEqual(db.store, original);

  await from.fill('2026-12-21');
  assert.equal(await weekday.inputValue(), '6');
  await save.click();
  await page.getByRole('status').filter({hasText:'Dec 21, 2026'}).waitFor();
  assert.equal(attempts.length, 2);
  assert.equal(db.read('vanHalfDaySchedules/a').weekday, 1);
  // Cache was primed before save and the clock has not advanced.
  assert.deepEqual(await readDates(), [monday, monday, full, full, saturday, full]);
  await page.reload();
  assert.equal(await weekday.inputValue(), '1');
  await page.getByRole('button', {name:/From Dec 21, 2026.*Saturday/}).click();
  assert.equal(await from.inputValue(), '2026-12-21');
  assert.equal(await weekday.inputValue(), '6');
  assert.equal(await end.inputValue(), '12:00');

  // A draft crew change belongs to a separate authority and must not be saved or lost.
  const helper = field('Van 1 ayudante');
  await helper.selectOption('spare');
  await from.fill('2027-01-04');
  assert.equal(await weekday.inputValue(), '6');
  await weekday.selectOption('1');
  await end.fill('13:00');
  await save.click();
  await page.getByRole('status').filter({hasText:'Jan 4, 2027'}).waitFor();
  assert.deepEqual(await readDates(), [monday, monday, full, full, saturday, monday]);
  assert.equal(await helper.inputValue(), 'spare');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await helper.selectOption('helper-a');
  await page.getByRole('button', {name:'Guardar todos los cambios'}).waitFor();

  // Correct the earlier scheduled entry, keeping both its audit and the January change.
  await page.getByRole('button', {name:/From Dec 21, 2026.*Saturday/}).click();
  await end.fill('12:30');
  await save.click();
  await page.getByRole('status').filter({hasText:'Dec 21, 2026'}).waitFor();
  assert.equal(await page.getByRole('group', {name:'Saved weekly schedules'}).getByRole('button').count(), 3);
  assert.equal(db.read('vanHalfDaySchedules/a').scheduleHistory.length, 3);
  const expected = [monday, monday, full, full, [false, 270, 270], monday];
  assert.deepEqual(await readDates(), expected);

  // Revoke authority between initial render and save. The editor must keep the failed draft.
  await from.fill('2027-01-11');
  await weekday.selectOption('3');
  db.write('users/operator', {active: true, role:'technician'});
  const before = structuredClone(db.store);
  await save.click();
  await page.getByRole('alert').filter({hasText:'permission_denied'}).waitFor();
  assert.equal(attempts.length, 5);
  assert.equal(await weekday.inputValue(), '3');
  assert.deepEqual(db.store, before);
  for (const [key, value] of original) {
    if (!['users/operator','vanHalfDaySchedules/a'].includes(key)) assert.deepEqual(db.read(key), value, key);
  }

  now = new Date('2026-12-21T04:00:00Z');
  await page.clock.setFixedTime(now);
  await page.goto(origin + '/?readonly');
  assert.equal(await from.inputValue(), '2026-12-21');
  assert.equal(await weekday.inputValue(), '6');
  assert.equal(await end.inputValue(), '12:30');
  assert.equal(await from.isDisabled(), true);
  assert.equal(await save.isDisabled(), true);
  assert.deepEqual(await readDates(), expected);
  assert.deepEqual(errors, []);
  await page.close();
  console.log('PASS', viewport.width, 'Aruba date, conflict, history, two changes, correction, crew draft, cache, payroll, denial, rollover');
}

async function main() {
  const files = await assets();
  const browser = await chromium.launch({executablePath: process.env.VAN_ROSTER_CHROMIUM});
  try {
    await exercise(browser, files, {width: 1440, height: 1100});
    await exercise(browser, files, {width: 390, height: 844});
  } finally { await browser.close(); }
}
main().catch(error => {console.error(error); process.exitCode = 1;});
