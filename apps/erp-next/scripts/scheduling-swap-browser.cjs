// Isolated live board + real Office client. Only synthetic records and transport are used.
// Set SCHEDULING_TEST_TOOLS and SCHEDULING_TEST_OUTPUT as for scheduling-refresh-browser.cjs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { stubs: base } = require('./scheduling-refresh-browser.cjs');
const { build } = require(path.join(process.env.SCHEDULING_TEST_TOOLS, 'node_modules/esbuild'));
const { chromium } = require(path.join(process.env.SCHEDULING_TEST_TOOLS, 'node_modules/playwright'));
const app = path.resolve(__dirname, '..');
const output = process.env.SCHEDULING_TEST_OUTPUT;
const preview = path.join(output, 'DEMAC-Intercambio-de-citas.html');
const stubs = {
  ...base,
  'isolated-preview': `export function firebaseTransportUrl(){return 'demo:office';}`,
  'firestore-rest': `export function listFirestoreCollection(){throw Error('Offline');}`,
  'shared-projects': `export const PROJECTS_CHANGED_EVENT='projects-changed';
    export async function loadSchedulingProjects(){return [];}
    export async function loadSharedProjects(){return {projects:[]};}`,
  'live-operational-capacity': base['live-operational-capacity']
    .replace("'VAN-3'", "'VAN-3','VAN-4','VAN-5'")
    .replace("label:'Synthetic crew'", "label:'Equipo de prueba'")
    + 'export function liveVanIsHalfDay(){return false;}',
  'live-appointment-details-drawer': `export function LiveAppointmentDetailsDrawer({appointment,onClose}){
    return <dialog open role="dialog"><h2>{appointment.customer}</h2>
      <p>Haz doble clic en la cita para moverla o intercambiarla.</p><button onClick={onClose}>Cerrar</button></dialog>;
  }`,
};
delete stubs['drag-move-confirmation'];

const entry = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {LiveSchedulingOverview} from './components/scheduling/live-scheduling-overview';
import {projectLiveSchedulingAppointments} from './lib/live-scheduling';
import {currentArubaDateKey} from './lib/scheduling-capacity';
import readable from './components/scheduling/scheduling-readable-type.module.css';
import shell from './components/scheduling/scheduling-page-shell.module.css';

// Keep the demonstration on an open Saturday even when opened on a Sunday.
const clock = Date;
window.Date = class extends clock {
  constructor(...args) { super(...(args.length ? args : [Date.now()])); }
  static now() { return Date.parse('2026-12-19T11:30:00Z') + Math.floor(performance.now()); }
};
const date = currentArubaDateKey();
const examples = [
  ['A', 'Ana Rivera', 3, '08:30', 'San Nicolas'],
  ['B', 'Bruno León', 3, '10:30', 'San Nicolas', 1, 'Reserva temporal'],
  ['C', 'Clara Díaz', 3, '09:30', 'San Nicolas'],
  ['D', 'Diego Lunares', 4, '08:30', 'Oranjestad'],
  ['E', 'Elena Pinto', 4, '09:30', 'Noord', 2],
  ['F', 'Faro Azul', 2, '08:30', 'Paradera', 2],
  ['G', 'Gabriel Mora', 1, '14:30', 'Santa Cruz'],
  ['H', 'Héctor Silva', 5, '13:30', 'Noord'],
];
const clients = examples.map(([id,name]) => ({id, name}));
const orders = examples.map(([id,name,van,time,zone,slots = 1,status = 'Confirmada']) => ({
  id:'WO-'+id, appointmentId:'DEMO-'+id, clientId:id, propertyId:'Casa '+id, zone,
  date, time, vanId:'VAN-'+van, status, appointmentPresetId:'standard_service',
  appointmentWorkLabel:'Standard Service', appointmentDurationMode:'per_unit',
  appointmentDurationMinutes:60*slots, scheduledSlots:slots, quantity:slots,
  updatedAt:'2026-12-18T14:15:00.000Z',
}));
const project = () => {window.records = projectLiveSchedulingAppointments(orders, clients, []);};
window.fillDay = () => {
  for(const vanId of ['VAN-1','VAN-2','VAN-3','VAN-4','VAN-5']){
    for(const time of ['08:30','09:30','10:30','13:30','14:30','15:30']){
      if(window.records.some(r => r.assignments.some(a => a.vanId===vanId && a.capacitySlotStarts.includes(time))))continue;
      const id = vanId+'-'+time;
      orders.push({...orders[0], id:'WO-'+id, appointmentId:'DEMO-'+id, time, vanId, clientId:'Visita '+id});
    }
  }
  project();
  window.dispatchEvent(new Event('focus'));
};
window.creatorName='Oficina DEMAC';
window.reads=window.attributionReads=window.clockOffset=window.readDelay=window.attributionDelay=0;
window.writes=[];
project();
window.fetch = async (url, init) => {
  if(url!=='demo:office') throw Error('Sin conexión');
  const {action,data} = JSON.parse(init.body);
  if(action==='list_internal_blocks') {
    if(window.failBlockRead) throw Error('Simulated post-commit capacity read failure');
    return Response.json({blocks:[]});
  }
  window.writes.push({action,data});
  await new Promise(resolve => setTimeout(resolve,150));
  const find = id => orders.find(order=>order.appointmentId===id);
  const move = (order,vanId,time) => Object.assign(order,{vanId,time,updatedAt:new Date().toISOString()});
  if(window.rejectSwap) return Response.json({error:{message:'La segunda cita cambió',code:'availability_changed'}},{status:409});
  if(action==='swap_appointments' && data.confirmed===true) {
    const a=find(data.first.appointmentId), b=find(data.second.appointmentId);
    const {vanId,time}=a;
    move(a,b.vanId,b.time); move(b,vanId,time); project();
    return Response.json({success:true,replayed:false,appointmentIds:[a.appointmentId,b.appointmentId],
      customerNotificationRecommended:time!==a.time && [a,b].some(o=>o.status==='Confirmada')});
  }
  if(action==='move_appointment'){
    const order=find(data.appointmentId);
    move(order,data.requiredVanId,data.requestedTime); project();
    return Response.json({success:true,appointmentId:data.appointmentId,customerNotificationRecommended:false});
  }
  return Response.json({error:{message:'Esta demo solo permite mover e intercambiar citas en horario regular.'}},{status:409});
};
createRoot(document.getElementById('app')).render(<React.StrictMode>
  <div className={[shell.shell,shell.scheduleCompact,readable.readable].join(' ')}><LiveSchedulingOverview/></div>
</React.StrictMode>);`;

async function buildDemo() {
  fs.mkdirSync(output, { recursive: true });
  const result = await build({
    absWorkingDir: app, tsconfig: path.join(app, 'tsconfig.json'),
    stdin: { contents: entry, loader: 'tsx', resolveDir: app },
    bundle: true, minify: true, write: false, outfile: path.join(output, 'demo.js'),
    platform: 'browser', format: 'iife', jsx: 'automatic',
    define: { 'process.env': JSON.stringify({ NODE_ENV: 'production', NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-schedule' }) },
    plugins: [{ name: 'offline-schedule', setup(b) {
      b.onResolve({ filter: /.*/ }, ({ path: name }) => {
        const key = path.basename(name);
        if (Object.hasOwn(stubs, key)) return { path: key, namespace: 'synthetic' };
      });
      b.onLoad({ filter: /.*/, namespace: 'synthetic' }, ({ path: key }) => (
        { contents: stubs[key], loader: 'tsx', resolveDir: app }
      ));
    } }],
  });
  const asset = ext => result.outputFiles.find(file => file.path.endsWith(ext)).text;
  // This file also opens offline for operator review. Remove the inert endpoint
  // template in the bundle as well as blocking network I/O with CSP.
  const js = asset('.js').replace(/https:\/\/us-central1-[^/]+\.cloudfunctions\.net\/officeBookingAuthority/g, 'demo:office');
  assert.doesNotMatch(js, /cloudfunctions\.net|firestore\.googleapis\.com/);
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'">
    <meta name="viewport" content="width=device-width,initial-scale=1"><title>DEMAC · Intercambio de citas</title>
    <style>${asset('.css')}
      *{box-sizing:border-box}
      body{margin:0;font:15px system-ui,sans-serif;color:var(--text);background:var(--canvas);--canvas:#f5f7fb;--text:#13233b;
        --surface:white;--surface-2:#eef2f8;--surface-3:#e4e9f0;--brand:#196cd8;--brand-2:#4197ff;--brand-soft:#eaf4ff;
        --muted:#526275;--border:#d9e0ea;--success:#087554;--success-soft:#e4fbf3;--warning:#a25b00;--warning-soft:#fff5e7;--danger:#c13d4d}
      button{font-family:inherit;cursor:pointer}
      #demo{background:#10223b;color:white;display:flex;align-items:center;gap:16px;flex-wrap:wrap;padding:14px 20px;margin-bottom:8px}
      #demo strong{font-size:13px;letter-spacing:.02em;color:#bcdbff}
      #demo span{flex:1 1 360px;font-size:14px;line-height:1.5}
      #demo button,dialog button{padding:9px 13px;border-radius:8px;border:0;background:var(--brand);color:white;font-weight:700}
      dialog[open]{position:fixed;inset:0;z-index:100;max-width:min(90vw,400px);border:1px solid var(--border);border-radius:12px;box-shadow:0 4px 20px #112a4b30}
      [data-schedule-slot=open] button[aria-label^=Book]{pointer-events:none;opacity:.75}
      [data-schedule-slot=open] button:not(:only-of-type), [data-van-lane]>div:last-child, [data-schedule-history-status]{display:none}
    </style></head><body>
    <div id="demo"><strong>DEMAC · DEMO sin conexión · Datos ficticios</strong>
      <span>En la Van 3, haz doble clic en Ana Rivera y elige a Bruno León para intercambiar horarios. Para mover una cita a un cupo libre, usa MOVE. Al recargar se restablece la agenda.</span>
      <button onclick="location.reload()">Reiniciar demo</button></div>
    <div id="app"></div><script>${js.replaceAll('</script', '<\\/script')}</script></body></html>`;
  fs.writeFileSync(preview, html);
}

async function exercise(browser, width) {
  const page = await browser.newPage({ viewport: { width, height: 1050 } });
  const errors = [], requests = [];
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (!request.url().startsWith('file:')) requests.push(request.url()); });
  await page.goto(pathToFileURL(preview).href);
  const lane = n => page.locator(`[data-van-lane][aria-label="Van ${n} schedule"]`);
  const card = (name, n) => (n ? lane(n) : page).locator('[data-schedule-job]').filter({ hasText: name });
  const dialog = page.locator('[data-swap-confirmation]');
  const confirm = dialog.getByRole('button', { name: 'Confirmar intercambio' });
  const notice = message => page.locator('[data-schedule-board-header]').filter({ hasText: message }).waitFor();
  const writes = () => page.evaluate(() => window.writes);
  const metrics = () => page.locator('[data-schedule-metrics]').innerText();
  const position = async (name, n, time) => {
    const text = await card(name, n).innerText();
    assert.ok(text.includes(time + '–'), `${name} expected in Van ${n} at ${time}: ${text}`);
    if (name === 'Bruno León') assert.match(text, /TEMP HOLD/i);
  };
  const arm = async name => {
    await card(name).dblclick();
    await page.locator('[data-schedule-job][draggable=true]').filter({ hasText: name }).waitFor();
  };
  const source = (id, van, time, status = 'confirmed') => ({
    appointmentId: 'DEMO-' + id, vanId: 'VAN-' + van, time, status, slots: 1, durationMinutes: 60,
    updatedAt: '2026-12-18T14:15:00.000Z',
  });
  await card('Ana Rivera').waitFor();
  if (width < 900) await page.getByRole('button', { name: 'Show Van 3', exact: true }).click();
  const initial = await metrics();

  // A single click still opens details. Arming a hold must cancel that timer.
  await card('Bruno León').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cerrar' }).click();
  await arm('Bruno León');
  assert.equal(await card('Elena Pinto').getAttribute('data-swap-target'), null, 'Two spots cannot replace one');
  await card('Elena Pinto').click();
  assert.equal(await dialog.count(), 0);
  await card('Ana Rivera').click();
  await dialog.waitFor();
  const description = await dialog.innerText();
  for (const token of ['Ana Rivera', 'Bruno León', '8:30 AM', '10:30 AM', 'Van 3']) assert.ok(description.includes(token), token);
  assert.match(description, /reserva temporal/i);
  assert.doesNotMatch(description, /ambos equipos/i);
  assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1), 'Dialog fits viewport');
  assert.deepEqual(await writes(), []);
  await dialog.getByRole('button', { name: 'Cancelar' }).click();
  await position('Ana Rivera', 3, '8:30 AM');
  await position('Bruno León', 3, '10:30 AM');
  assert.deepEqual(await writes(), []);

  // Same-van confirmed → hold. A rapid second activation cannot send a second write.
  await arm('Ana Rivera');
  if (width >= 900) await card('Ana Rivera').dragTo(card('Bruno León'));
  else await card('Bruno León').click();
  await confirm.evaluate(button => { button.click(); button.click(); });
  await notice('Citas intercambiadas.');
  const [same] = await writes();
  assert.equal(same.action, 'swap_appointments');
  assert.equal(same.data.confirmed, true);
  assert.equal(same.data.requestedDate, '2026-12-19');
  assert.deepEqual(same.data.first, source('A', 3, '08:30'));
  assert.deepEqual(same.data.second, source('B', 3, '10:30', 'temporary_hold'));
  assert.equal((await writes()).length, 1);
  await position('Ana Rivera', 3, '10:30 AM');
  await position('Bruno León', 3, '8:30 AM');
  assert.equal(await metrics(), initial);

  // A hold may also move to a free spot without generating a confirmation command.
  await arm('Bruno León');
  await lane(3).locator('[data-schedule-slot=open]').first().getByRole('button', { name: 'MOVE' }).click();
  const move = page.getByRole('dialog');
  assert.doesNotMatch(await move.innerText(), /flag the appointment for customer communication/i);
  await move.getByRole('button', { name: 'Mover reserva' }).click();
  await notice('Reserva temporal movida.');
  await position('Bruno León', 3, '1:30 PM');
  const [, single] = await writes();
  assert.equal(single.action, 'move_appointment');
  assert.equal(single.data.appointmentId, 'DEMO-B');
  assert.equal(single.data.expectedSource.status, 'temporary_hold');
  assert.equal(single.data.expectedSource.time, '08:30');
  assert.equal(single.data.requestedTime, '13:30');
  assert.equal(await metrics(), initial);

  // Cross-van rejection must reload both unchanged records, then allow a fresh attempt.
  await page.evaluate(() => { window.rejectSwap = true; });
  await arm('Diego Lunares');
  await card('Clara Díaz').click();
  const cross = await dialog.innerText();
  for (const token of ['Van 3', 'Van 4', '8:30 AM', '9:30 AM', 'Clara Díaz', 'Diego Lunares', 'Oranjestad', 'San Nicolas', 'tiempo de traslado']) assert.ok(cross.includes(token), token);
  const previousReads = await page.evaluate(() => window.reads);
  await confirm.click();
  await notice('La segunda cita cambió');
  await page.waitForFunction(reads => window.reads > reads, previousReads);
  await position('Clara Díaz', 3, '9:30 AM');
  await position('Diego Lunares', 4, '8:30 AM');
  await page.waitForFunction(() => !document.querySelector('[data-schedule-toolbar] button').disabled);
  await page.evaluate(() => { window.rejectSwap = false; window.fillDay(); });
  await page.waitForFunction(() => !document.querySelector('[data-schedule-slot=open]'));
  await arm('Diego Lunares');
  if (width >= 900) await card('Diego Lunares').dragTo(card('Clara Díaz'));
  else await card('Clara Díaz').click();
  await confirm.click();
  await notice('Citas intercambiadas.');
  await position('Diego Lunares', 3, '9:30 AM');
  await position('Clara Díaz', 4, '8:30 AM');
  assert.equal(await page.locator('[data-schedule-slot=open]').count(), 0);
  const attempts = await writes();
  assert.deepEqual(attempts.map(w => w.action), ['swap_appointments', 'move_appointment', 'swap_appointments', 'swap_appointments']);
  assert.ok(attempts.every(w => w.data.requestId?.length >= 8));
  assert.equal(new Set(attempts.map(w => w.data.requestId)).size, 4);
  assert.deepEqual(attempts[3].data.first, source('D', 4, '08:30'));
  assert.deepEqual(attempts[3].data.second, source('C', 3, '09:30'));

  // A cross-van hold exchange changes which crew receives confirmed work.
  await arm('Bruno León');
  await card('Clara Díaz').click();
  assert.match(await dialog.innerText(), /ambos equipos/i);
  await page.evaluate(() => { window.failBlockRead = true; });
  await confirm.click();
  await notice('Verifica la agenda con ambos equipos.');
  await notice('La agenda puede mostrar horarios anteriores.');
  await page.evaluate(() => { window.failBlockRead = false; });
  await page.getByRole('button', { name: /Refresh live/ }).click();
  await page.waitForFunction(() => !document.querySelector('[data-schedule-board-header]').innerText.includes('horarios anteriores'));
  await position('Bruno León', 4, '8:30 AM');
  await position('Clara Díaz', 3, '1:30 PM');
  const afterSwap = await writes();
  assert.deepEqual(afterSwap.map(w => w.action), [...attempts.map(w => w.action), 'swap_appointments']);

  await page.evaluate(() => window.switchPrincipal({ capabilities: new Set(['scheduling.view']) }));
  await card('Ana Rivera').dblclick();
  await notice('does not have permission');
  assert.equal(await page.locator('[data-swap-target]').count(), 0);
  assert.deepEqual(await writes(), afterSwap);
  assert.deepEqual(errors, []);
  assert.deepEqual(requests, []);
  await page.close();
  console.log(`PASS ${width}px · swaps, drag/click, hold move, cancel, duration, busy guard, stale conflict, full day, read-only, offline`);
}

async function main() {
  await buildDemo();
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    for (const width of [1550, 390]) await exercise(browser, width);
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
