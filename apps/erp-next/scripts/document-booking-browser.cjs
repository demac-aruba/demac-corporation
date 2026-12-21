// Offline UI regression for the document -> Scheduler -> BOOK handoff.
// Uses the same SCHEDULING_TEST_* environment as scheduling-refresh-browser.cjs.
const assert = require('node:assert/strict');
const path = require('node:path');
const { stubs } = require('./scheduling-refresh-browser.cjs');
const { build } = require(path.join(process.env.SCHEDULING_TEST_TOOLS, 'node_modules/esbuild'));
const { chromium } = require(path.join(process.env.SCHEDULING_TEST_TOOLS, 'node_modules/playwright'));
const root = path.resolve(__dirname, '..');
const origin = 'https://erp.invalid';
const sites = [
  { id: 'other', name: 'First site', clientId: 'c1' },
  { id: 'site', name: 'Correct site', clientId: 'c1' },
  { id: 'unrelated', name: 'Other site', clientId: 'c2' },
];
const adapters = {
  ...stubs,
  'customer-alerts': require('./customer-alert-empty-adapter.cjs'),
  'auth-provider': `const principal = { active:true, userId:'office', role:'office_operator',
    capabilities:new Set(['scheduling.view', ...(window.readOnly ? [] : ['scheduling.manage'])]) };
    export function useAuth(){return {principal};}`,
  'live-scheduling-booking-data': `
    export async function loadBookingMasterReferenceData(){return {
      clients:[{id:'c1',name:'Original client'},{id:'c2',name:'Another client'}], properties:${JSON.stringify(sites)}
    };}
    export async function loadBookingContactReferenceData(){return {contacts:[],contactAssignments:[]};}
    export function createBookingCustomerWithProperty(){throw Error('Unexpected write');}
    export function createBookingProperty(){throw Error('Unexpected write');}`,
  'live-scheduling-fast': stubs['live-scheduling-fast'] + 'export function primeLiveSchedulingReferenceCache(){}',
};
delete adapters['live-appointment-create-drawer'];
const entry = `
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {CommercialDocuments} from './components/commercial/documents';
  import {LiveSchedulingOverview} from './components/scheduling/live-scheduling-overview';
  window.getSyntheticUid=()=> 'office';
  window.records=[]; window.reads=0; window.clockOffset=0;
  const type = location.pathname.startsWith('/estimates') ? 'estimate' : 'invoice';
  createRoot(document.getElementById('app')).render(<React.StrictMode>
    {location.pathname==='/scheduling/' ? <LiveSchedulingOverview/> : <CommercialDocuments type={type}/>}
  </React.StrictMode>);`;

async function main() {
  const { outputFiles } = await build({
    absWorkingDir: root, tsconfig: path.join(root, 'tsconfig.json'),
    stdin: { contents: entry, loader: 'tsx', resolveDir: root }, write: false, outfile: 'app.js',
    bundle: true, jsx: 'automatic', define: { 'process.env': JSON.stringify({
      NODE_ENV: 'production', NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-demac-booking', NEXT_PUBLIC_DEMAC_COMMERCIAL_ENABLED: 'true',
    }) },
    plugins: [{name:'offline', setup(b){
      b.onResolve({filter:/.*/}, ({path: p, importer})=>{
        const key = path.basename(p);
        if (['live-operational-capacity', 'live-scheduling-fast'].includes(key) &&
            !/live-(scheduling-overview|appointment-create-drawer)\.tsx$/.test(importer)) return;
        if (key === 'session' && !/(documents\.tsx|commercial-workspace\.ts|office-booking-authority\.ts)$/.test(importer)) return;
        if (adapters[key]) return {path:key,namespace:'offline'};
      });
      b.onLoad({filter:/.*/,namespace:'offline'}, ({path:p})=>({contents:adapters[p], loader:'tsx',resolveDir:root}));
    }}],
  });
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage();
    await page.clock.install({time:new Date('2026-09-23T12:00:00Z')});
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    let doc, readOnly = false, newVersion = false;
    await page.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === origin && request.isNavigationRequest()) return route.fulfill({contentType:'text/html',
        body:'<div id="app"></div><script>window.readOnly='+readOnly+'</script><script src="/app.js"></script>'});
      if (url.href === origin+'/app.js') return route.fulfill({contentType:'text/javascript',body:outputFiles.find(f=>f.path.endsWith('.js')).text});
      const body = request.postDataJSON() || {};
      const { action, data } = body;
      if (url.pathname === '/commercialWorkspace' && !body.requestId) {
        const ok = data => route.fulfill({json:{ok:true,data}});
        if (action === 'list_accounts') return ok({permissions:{canSell:true}});
        if (action === 'list_documents') return ok({documents:[doc]});
        if (action === 'get_document' && data.id === doc.id) return ok({document:newVersion ? {...doc,version:2} : doc, stock:[]});
      }
      if (url.pathname === '/officeBookingAuthority') {
        if (action === 'list_internal_blocks') return route.fulfill({json:{blocks:[]}});
        if (action === 'list_presets') return route.fulfill({json:{presets:[]}});
        if (action === 'list_property_locations') return route.fulfill({json:{property:sites.find(s=>s.id===data.propertyId),areas:[],dwellings:[],assignments:[]}});
      }
      errors.push(action || url.pathname);
      return route.abort();
    });
    const button = name => page.getByRole('button', {name, exact:true}).first();
    const schedule = button('Schedule Appointment');
    const instructions = page.getByLabel('Technician instructions');
    async function open(type, extra = {}) {
      doc = {type, id:'record', number:type==='invoice'?'INV-42':'EST-23',version:1,
        date:'2026-09-23',status:'issued',customerId:'c1',customerName:'Original client',propertyId:'site',
        lines:[], totalCents:943210, ...extra};
      await page.goto(origin+'/'+type+'s/');
      await button(doc.number).click();
      await page.getByText('Issue date', {exact:false}).first().waitFor();
    }
    async function handoff() {
      await schedule.click();
      await page.getByText(/Choose a date and van/).waitFor();
      assert.equal(page.url(),origin+'/scheduling/');
      assert.equal(await page.evaluate(()=>sessionStorage.getItem('demac.erp-next.schedule-document.v1')),null);
      await button('BOOK').click();
      await page.getByText(/internal reference only/).waitFor();
      assert.equal(await page.getByLabel('Customer-facing work description').inputValue(),'');
      assert.ok((await instructions.inputValue()).endsWith(doc.number));
    }
    await open('invoice');
    await handoff();
    await page.getByRole('button',{name:/Correct site/,pressed:true}).waitFor();
    await page.getByText(/Already invoiced/).waitFor();
    await instructions.fill('Invoice: INV-42\nKeep my instructions');
    await page.getByLabel('Customer-facing work description').fill('Keep my description');
    await page.getByRole('button',{name:/First site/}).click();
    await page.getByText(/Document reference removed/).waitFor();
    assert.equal(await instructions.inputValue(),'Keep my instructions');
    assert.equal(await page.getByLabel('Customer-facing work description').inputValue(),'Keep my description');
    await button('Close').click();
    await button('BOOK').click();
    assert.equal(await instructions.inputValue(),'');
    await page.getByText('Select a customer to load their properties.').waitFor();
    await open('estimate',{status:'approved',propertyId:undefined});
    await handoff();
    await page.getByText(/Select the service property/).waitFor();
    await page.getByText(/Convert this estimate to an invoice only once/).waitFor();
    await page.getByLabel('Search customer').fill('Another');
    await page.getByRole('button',{name:/Another client/}).click();
    await page.getByText(/Document reference removed/).waitFor();
    assert.equal(await instructions.inputValue(),'');
    await open('invoice',{propertyId:'unrelated'});
    await schedule.click();
    await page.getByText(/Choose a date and van/).waitFor();
    await button('BOOK').click();
    await page.getByText(/could not be verified in CRM/).waitFor();
    assert.equal(await instructions.inputValue(),'');
    await open('estimate');
    newVersion = true;
    await schedule.click();
    await page.getByText(/Could not verify this document/).waitFor();
    await button('Cancel').click();
    await button('BOOK').click();
    assert.equal(await instructions.inputValue(),'');
    newVersion = false;
    await open('estimate',{status:'converted',invoiceId:'invoice'});
    assert.equal(await schedule.count(),0);
    await open('invoice',{sourceAppointmentId:'a1'});
    assert.equal(await schedule.count(),0);
    readOnly = true;
    await open('invoice');
    assert.equal(await schedule.count(),0);
    assert.deepEqual(errors,[]);
    console.log('PASS: document handoff, exact CRM property, customer changes, cancellation, access, converted/linked/stale documents, no writes.');
  } finally { await browser.close(); }
}
main().catch(error => {console.error(error); process.exitCode=1;});
