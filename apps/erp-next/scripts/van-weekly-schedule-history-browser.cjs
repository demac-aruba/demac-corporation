'use strict';

// Run the real Vans editor, date calculations and Firestore REST adapter against intercepted fixture data.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const APP = path.resolve(__dirname, '..');
const toolPaths = [process.env.SCHEDULING_TEST_TOOLS || APP];
const { build } = require(require.resolve('esbuild', { paths: toolPaths }));
const { chromium } = require(require.resolve('playwright', { paths: toolPaths }));
const origin = 'http://127.0.0.1:37001';
const project = 'demo-weekly-rule';
const collectionPath = '/v1/projects/' + project + '/databases/(default)/documents/';
const rulePath = 'vanHalfDaySchedules/existing-rule';
const newRulePath = 'vanHalfDaySchedules/half-day-VAN-2';
const field = stringValue => ({ stringValue });
const initialRule = {
  vanId: field('retired-van-profile'), weekday: { integerValue: '1' }, active: { booleanValue: true },
  workdayStart: field('08:00'), workdayEnd: field('13:00'), extraMorningSlot: field('11:30'), notes: field('Historical baseline'),
};
const syntheticModules = {
  'auth-provider': `export function useAuth() { return {principal:{active:true, userId:'operator', displayName:'Test operator', capabilities:new Set(['scheduling.manage'])}}; }`,
  session: `export async function requireFirebaseWebSession() { return {uid:'operator',idToken:'fixture'}; }`,
  'isolated-preview': `export function firebaseTransportUrl(url) { const target = new URL(url); if(target.hostname!=='firestore.googleapis.com') throw Error('Unexpected destination'); return target.pathname+target.search; }`,
  'van-schedule-settings': `export async function getVanScheduleGroupSettings() { return {groups:[]}; } export async function saveVanScheduleGroupSetting() { throw Error('Unexpected messaging write'); }`,
  'fleet-crew-editor': `export function FleetCrewEditor() { return null; }`,
};

const entry = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import { AdvancedVansWorkspace } from './components/vans/advanced-vans-workspace';
  import { loadCanonicalOperationsState } from './lib/canonical-operations';
  import { loadLiveOperationalCapacityState, liveVanIsHalfDay } from './lib/live-operational-capacity';
  import { resolveEmployeeSchedule } from './lib/employee-work-schedule';

  window.readSchedules = async dates => {
    const [operations, capacity] = await Promise.all([loadCanonicalOperationsState(), loadLiveOperationalCapacityState({force:true})]);
    return dates.map(date => {
      const employee = resolveEmployeeSchedule({profile:operations.staffProfiles[0], date, vans:operations.vans, halfDaySchedules:operations.vanHalfDaySchedules});
      return [date, liveVanIsHalfDay(capacity, 'VAN-1', date), employee.scheduledMinutes];
    });
  };
  createRoot(document.getElementById('app')).render(<AdvancedVansWorkspace/>);
`;

async function browserBundle() {
  const result = await build({
    absWorkingDir: APP, tsconfig: path.join(APP, 'tsconfig.json'), bundle: true, write: false, outfile: 'app.js',
    platform: 'browser', jsx: 'automatic', stdin: { contents: entry, loader: 'tsx', resolveDir: APP },
    define: { 'process.env': JSON.stringify({
      NODE_ENV: 'production', NEXT_PUBLIC_FIREBASE_API_KEY: 'fixture', NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: 'fixture',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: project, NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: 'fixture',
      NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID: 'fixture', NEXT_PUBLIC_FIREBASE_APP_ID: 'fixture',
    }) },
    plugins: [{ name: 'isolated-fixtures', setup(builder) {
      builder.onResolve({ filter: /.*/ }, args => {
        const name = path.basename(args.path);
        if (Object.hasOwn(syntheticModules, name)) return { path: name, namespace: 'fixture' };
      });
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: syntheticModules[args.path], loader: 'tsx' }));
    } }],
  });
  return new Map(result.outputFiles.map(file => ['/' + path.basename(file.path), file.text]));
}

function syntheticDocument(key, fields) {
  return { name: collectionPath.slice(4) + key, updateTime: '2026-12-04T12:00:00Z', fields };
}

async function testWorkflow(browser, files, width) {
  const context = await browser.newContext({ viewport: { width, height: 1000 }, timezoneId: 'America/Aruba' });
  const page = await context.newPage();
  const unexpected = [], commits = [];
  let concurrentDate;
  const documents = new Map([
    [rulePath, syntheticDocument(rulePath, structuredClone(initialRule))],
    ['vans/retired-van-profile', syntheticDocument('vans/retired-van-profile', { name: field('Van 1'), active: { booleanValue: false } })],
    ['vans/VAN-1', syntheticDocument('vans/VAN-1', { name: field('Van 1'), active: { booleanValue: true }, status: field('Disponible'), responsibleStaffId: field('driver') })],
    ['vans/VAN-2', syntheticDocument('vans/VAN-2', { name: field('Van 2'), active: { booleanValue: true } })],
    ['staffProfiles/driver', syntheticDocument('staffProfiles/driver', { name: field('Test Driver'), employeeType: field('Técnico'), active: { booleanValue: true } })],
  ]);
  page.on('pageerror', error => unexpected.push(error.message));
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin === origin) {
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"><div id="app"></div><script src="/app.js"></script>' });
      if (files.has(url.pathname)) return route.fulfill({ contentType: url.pathname.endsWith('.js') ? 'text/javascript' : 'text/css', body: files.get(url.pathname) });
      if (url.pathname.startsWith(collectionPath) && request.headers().authorization === 'Bearer fixture') {
        const key = decodeURIComponent(url.pathname.slice(collectionPath.length));
        if (request.method() === 'GET') {
          if (!key.includes('/')) return route.fulfill({ json: { documents: [...documents].filter(([id]) => id.startsWith(key + '/')).map(([, value]) => value) } });
          return documents.has(key) ? route.fulfill({ json: documents.get(key) }) : route.fulfill({ status: 404, json: {} });
        }
        if (request.method() === 'PATCH' && [rulePath, newRulePath].includes(key)) {
          const existing = documents.get(key), changes = request.postDataJSON().fields;
          const mask = url.searchParams.getAll('updateMask.fieldPaths');
          if (concurrentDate) {
            // A second operator commits just after the read and before the conditional write.
            const other = structuredClone(changes.versions.arrayValue.values.at(-1));
            Object.assign(other.mapValue.fields, { effectiveFrom: field(concurrentDate), weekday: { integerValue: '3' }, savedBy: field('other') });
            existing.fields.versions.arrayValue.values.push(other);
            existing.updateTime = '2026-12-05T16:01:' + String(commits.length).padStart(2, '0') + 'Z';
            concurrentDate = undefined;
            return route.fulfill({ status: 409, json: { error: { status: 'FAILED_PRECONDITION' } } });
          }
          const matched = existing
            ? url.searchParams.get('currentDocument.updateTime') === existing.updateTime
            : url.searchParams.get('currentDocument.exists') === 'false';
          if (matched && JSON.stringify(mask.sort()) === JSON.stringify(Object.keys(changes).sort())) {
            const doc = existing ?? syntheticDocument(key, {});
            commits.push(key);
            Object.assign(doc.fields, changes);
            doc.updateTime = '2026-12-05T16:00:' + String(commits.length).padStart(2, '0') + 'Z';
            documents.set(key, doc);
            return route.fulfill({ json: doc });
          }
        }
      }
    }
    unexpected.push(request.method() + ' ' + url.href);
    return route.abort();
  });

  try {
    // This instant is December 6 in UTC and still December 5 in Aruba.
    await page.clock.install({ time: new Date('2026-12-06T01:30:00Z') });
    await page.goto(origin);
    const dateInput = page.getByLabel('Vigente desde', { exact: true });
    const weekday = page.getByRole('combobox', { name: /^Partial-day weekday/ });
    const submit = page.getByRole('button', { name: 'Save Weekly Schedule', exact: true });
    const dates = ['2026-11-30', '2026-12-05', '2026-12-07', '2026-12-12', '2027-01-02', '2027-01-04', '2027-01-09'];
    const snapshot = () => page.evaluate(days => window.readSchedules(days), dates);
    await dateInput.waitFor();
    assert.equal(await dateInput.inputValue(), '2026-12-05');
    assert.equal(await dateInput.getAttribute('min'), '2026-12-05');
    await dateInput.fill('2026-12-04');
    assert.equal(await submit.isDisabled(), true);
    const baseline = await snapshot();
    assert.deepEqual(baseline.slice(0, 2), [['2026-11-30', true, 300], ['2026-12-05', false, 480]]);

    async function save(date, day, replacing = false) {
      await dateInput.fill(date);
      await weekday.selectOption(String(day));
      if (!day) assert.equal(await page.getByLabel('Start', { exact: true }).isDisabled(), true);
      const button = replacing ? page.getByRole('button', { name: /^Reemplazar regla del/ }) : submit;
      await button.click();
      await page.getByText(/Horario de Van 1 guardado desde/i).waitFor();
      await page.reload();
      await dateInput.waitFor();
    }
    await save('2026-12-07', 6);
    const december = await snapshot();
    assert.deepEqual(december.slice(0, 2), baseline.slice(0, 2));
    assert.deepEqual(december.slice(2, 5), [['2026-12-07', false, 480], ['2026-12-12', true, 300], ['2027-01-02', true, 300]]);
    await save('2027-01-04', 1);
    const january = await snapshot();
    assert.deepEqual(january.slice(0, 5), december.slice(0, 5));
    assert.deepEqual(january.slice(5), [['2027-01-04', true, 300], ['2027-01-09', false, 480]]);
    for (const [key, value] of Object.entries(initialRule)) assert.deepEqual(documents.get(rulePath).fields[key], value, key);
    assert.deepEqual(commits, [rulePath, rulePath]);
    if (process.env.SCHEDULING_TEST_OUTPUT) {
      fs.mkdirSync(process.env.SCHEDULING_TEST_OUTPUT, { recursive: true });
      await page.screenshot({ path: path.join(process.env.SCHEDULING_TEST_OUTPUT, 'effective-dates-' + width + '.png'), fullPage: true });
    }
    // Re-saving identical settings at an existing effective date must be idempotent.
    await save('2027-01-04', 1, true);
    assert.equal(commits.length, 2);
    await save('2027-01-11', 0);
    await save('2027-01-18', 1);
    assert.deepEqual(await snapshot(), january);
    assert.deepEqual(await page.evaluate(() => window.readSchedules(['2027-01-11', '2027-01-16', '2027-01-18'])), [
      ['2027-01-11', false, 480], ['2027-01-16', false, 480], ['2027-01-18', true, 300],
    ]);
    assert.deepEqual(commits, Array(4).fill(rulePath));

    concurrentDate = '2027-02-01';
    await save('2027-02-08', 5);
    const versions = () => documents.get(rulePath).fields.versions.arrayValue.values.map(item => item.mapValue.fields);
    assert.deepEqual(versions().slice(-2).map(v => [v.effectiveFrom.stringValue, v.savedBy.stringValue, v.extraMorningSlot.stringValue]),
      [['2027-02-01', 'other', '11:30'], ['2027-02-08', 'operator', '11:30']]);

    concurrentDate = '2027-02-08';
    await dateInput.fill(concurrentDate);
    await weekday.selectOption('2');
    await page.getByRole('button', { name: /^Reemplazar regla del/ }).click();
    await page.getByText(/Otro operador cambió la regla para esta fecha/).waitFor();
    assert.equal(commits.length, 5);
    assert.equal(versions().at(-1).weekday.integerValue, '3');
    await page.reload();
    await save('2027-02-08', 2, true);
    assert.deepEqual(versions().slice(-2).map(v => v.weekday.integerValue), ['3', '2']);

    // A previously unconfigured Van keeps a regular schedule before the selected start.
    await page.goto(origin + '/?vanId=VAN-2');
    await dateInput.fill('2026-12-07');
    assert.equal(await weekday.inputValue(), '1');
    await weekday.selectOption('6');
    await submit.click();
    await page.getByText(/Horario de Van 2 guardado desde/i).waitFor();
    const created = documents.get(newRulePath).fields;
    assert.deepEqual(created.active, { booleanValue: false });
    assert.deepEqual(created.vanId, field('VAN-2'));
    assert.equal(created.weekday, undefined);
    assert.deepEqual(created.versions.arrayValue.values[0].mapValue.fields.effectiveFrom, field('2026-12-07'));
    assert.deepEqual(commits, [...Array(6).fill(rulePath), newRulePath]);
    assert.deepEqual(unexpected, []);
    console.log('PASS ' + width + 'px: retired profile alias with active replacement, Aruba date guard, December and January schedules, disable/reactivate, historical Scheduling and Payroll, conditional create, concurrent updates and retry.');
  } finally { await context.close(); }
}

(async () => {
  const files = await browserBundle();
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try { for (const width of [1440, 390]) await testWorkflow(browser, files, width); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
