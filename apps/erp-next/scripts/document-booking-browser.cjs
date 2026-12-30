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
  const css = outputFiles.find(f=>f.path.endsWith('.css')).text;
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({viewport:{width:1440,height:960}});
    await page.clock.install({time:new Date('2026-09-23T12:00:00Z')});
    page.setDefaultTimeout(Number(process.env.BOOKING_BROWSER_TIMEOUT_MS) || 15000);
    const errors = [];
    page.on('pageerror', e => { errors.push(e.message); console.error(e.message); });
    let doc, readOnly = false, newVersion = false, invalidOffer = false, closedWeek = false;
    const starts = ['08:30','09:30','10:30','13:30','14:30','15:30'];
    const label = '12K BTU Standard Installation (Back-to-Back) - Ground Floor';
    const work = [1, 2].map(n=>({id:'line-'+n, presetId:'ins', serviceId:'ins', label, quantity:1, durationMinutesPerUnit:120}));
    const checks = [];
    async function capture(name) {
      if (!process.env.INVOICE_VISIT_SCREENSHOTS) return;
      await page.screenshot({path:path.join(process.env.INVOICE_VISIT_SCREENSHOTS,name+'.png')});
    }
    await page.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === origin && request.isNavigationRequest()) return route.fulfill({contentType:'text/html',
        body:'<style>:root{--text:#112846;--surface:white;--canvas:#f2f7fa;--surface-2:#f2f7fa;--muted:#48627c;--brand:#007c77;--brand-2:#047777;--brand-strong:#00625d;--brand-hover:#00625d;--border:#d4dfe6;--brand-soft:#e5f7f4;--success:#007c77;font:15px Arial}*{box-sizing:border-box}button,input{font:inherit}body{margin:0}</style><style>'+css+'</style><div id="app"></div><script>window.readOnly='+readOnly+'</script><script src="/app.js"></script>'});
      if (url.href === origin+'/app.js') return route.fulfill({contentType:'text/javascript',body:outputFiles.find(f=>f.path.endsWith('.js')).text});
      const body = request.postDataJSON() || {};
      const { action, data } = body;
      if (url.pathname === '/commercialWorkspace' && !body.requestId) {
        const ok = data => route.fulfill({json:{ok:true,data}});
        if (action === 'list_accounts') return ok({permissions:{canSell:true}});
        if (action === 'list_documents') return ok({documents:[doc]});
        if (action === 'get_document' && data.id === doc.id) return ok({document:newVersion && page.url().includes('/scheduling/') ? {...doc,version:2} : doc, stock:[]});
      }
      if (url.pathname === '/officeBookingAuthority') {
        if (action === 'list_internal_blocks') {
          const blocks = ['VAN-1','VAN-2','VAN-3'].flatMap(vanId => starts.flatMap(slot =>
            (vanId === 'VAN-1' || ['09:30','10:30'].includes(slot)) ? [] :
            [{date:'2026-09-23',vanId,slot,blockId:vanId+slot,reason:'Internal'}]));
          if (closedWeek && data.start==='2026-09-21') {
            for (const day of [23,24,25,26]) for (const slot of starts) for (const vanId of ['VAN-1','VAN-2','VAN-3'])
              blocks.push({date:'2026-09-'+day,vanId,slot,blockId:vanId+slot,reason:'Unavailable'});
          }
          if (data.start==='2027-01-04') {
            for (const slot of ['13:30','14:30','15:30'])
              blocks.push({date:'2027-01-05',vanId:'VAN-2',slot,blockId:'off-'+slot,reason:'PM off'});
          }
          return route.fulfill({json:{blocks}});
        }
        if (action === 'get_invoice_work') {
          assert.deepEqual(data,{id:doc.id,version:doc.version});
          if (!doc.lines.length) return route.fulfill({status:400,json:{error:{code:'invalid_request',message:'No work requiring a visit.',details:{reason:'invoice-no-visit'}}}});
          const {id,version,number,customerId,propertyId}=doc;
          return route.fulfill({json:{success:true,invoice:{id,version,number,customerId,propertyId,workToken:'verified'},workLines:work.map((line,index) => ({
            ...line, installation:true, ...(doc.date==='2026-12-29' ? {} : { equipmentSource:index?'customer':'demac' }),
          })),requiredSpots:4}});
        }
        if (action === 'check_availability' && data.sourceInvoice) {
          checks.push(data);
          const time=data.requestedTime, vanId=data.requiredVanId;
          const afternoon=data.requestedDate==='2027-01-05', split=afternoon || vanId==='VAN-2';
          const helper=afternoon ? 'VAN-1' : 'VAN-3', times=afternoon ? ['13:30','14:30','15:30'] : ['09:30','10:30','11:30'];
          const supportSlotCandidates=times.slice(0,2).map((time,i)=>({
            id:(afternoon?'pm-':'spot-')+i,vanId:helper,vanName:helper.replace('VAN-','Van '),time,endTime:times[i+1],slots:1,
          }));
          if (split && !data.supportSlotSelections.length) return route.fulfill({json:{success:true,available:false,options:[],metadata:{supportSlotCandidates}}});
          const assignments=[{vanId,vanName:vanId.replace('VAN-','Van '),role:'primary',time,slots:split?2:4,quantity:split?1:2,durationMinutes:split?120:240,endTime:split?times[2]:'14:30'}];
          if (split) assignments.push({vanId:invalidOffer?'VAN-1':helper,vanName:helper.replace('VAN-','Van '),role:'support',time,slots:2,quantity:1,durationMinutes:120,endTime:times[2]});
          return route.fulfill({json:{success:true,available:true,offer:{id:'offer',version:1,status:'open'},options:[
            {id:'option',date:data.requestedDate,time,assignments,endTime:assignments[0].endTime,workItems:work}
          ]}});
        }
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
    const invoice = async (extra={}) => {
      await open('invoice',{propertyName:'Correct site', lines:[
        ...work.map(w=>({...w,kind:'service',catalogItemId:w.serviceId,unitCents:22500,totalCents:22500})),
        {id:'p',label:'Standard brackets',catalogItemId:'bracket',kind:'product',quantity:2,unitCents:4500,totalCents:9000},
        {id:'r',label:'Old AC Removal',catalogItemId:'remove',kind:'service',quantity:2,unitCents:7500,totalCents:15000},
      ],...extra});
      await schedule.click();
      await page.getByRole('heading',{name:'4 spots required'}).waitFor();
      assert.equal(page.url(),origin+'/scheduling/');
      assert.equal(await page.evaluate(()=>sessionStorage.getItem('demac.erp-next.schedule-document.v1')),null);
    };
    const choice = (name) => page.getByRole('dialog').getByRole('button',{name}).first();
    await invoice();
    await capture('invoice-review');
    await button('Choose date').click();
    await button('Split VAN-2 at 9:30 AM').waitFor();
    const van2=page.getByRole('region',{name:'Van 2 schedule'});
    assert.equal(await van2.getByRole('button',{name:'BOOK',exact:true}).count(),0);
    assert.equal(await van2.getByRole('button',{name:/Book VAN-2 at/}).count(),0);
    await button('Find a van').click();
    await choice(/Van 1 .*4 spots.*8:30 AM/).waitFor();
    assert.equal(await choice(/Van 2/).count(),0);
    await capture('invoice-solo');
    await choice(/Van 1 .*4 spots.*8:30 AM/).click();
    await page.getByText(/Already invoiced/).waitFor();
    await page.getByText(/Correct site/).first().waitFor();
    await page.waitForFunction(()=>document.querySelector('textarea') && [...document.querySelectorAll('button')].some(b=>b.innerText.trim()==='Confirm appointment'&&!b.disabled));
    assert.equal(await page.getByLabel('Search customer').count(),0);
    assert.equal(await page.getByLabel('Customer-facing work description').inputValue(),'2 × '+label);
    assert.match(await instructions.inputValue(),/Invoice: INV-42/);
    assert.match(await instructions.inputValue(),/2 × Standard brackets/);
    assert.doesNotMatch(await instructions.inputValue(),/22500|Afl/);
    assert.equal(await button('Importes y pagos').count(),0);
    assert.equal(await button('Temporary hold').count(),0);
    assert.deepEqual(checks[0].sourceInvoice,{id:doc.id,version:1,workToken:'verified'});
    assert.equal(checks[0].customerId,'c1');
    assert.equal(checks[0].propertyId,'site');
    assert.equal(checks[0].workLines.length,2);
    assert.equal(checks[0].requiredVanId,'VAN-1');
    await capture('invoice-confirm');
    await button('Close').click();
    await button('Find two vans').click();
    await choice(/Van 2 .*2 spots.*Van 3 .*2 spots/).waitFor();
    await capture('invoice-split');
    await choice(/Van 2 .*2 spots.*Van 3 .*2 spots/).click();
    await page.waitForFunction(()=>[...document.querySelectorAll('button')].some(b=>b.innerText.trim()==='Confirm appointment'&&!b.disabled));
    assert.deepEqual(checks.at(-1).supportSlotSelections,['spot-0','spot-1']);
    await page.getByText(/Primary · 1 × 12K/).waitFor();
    await page.getByText(/Support · 1 × 12K/).waitFor();
    await page.getByText('Sold by DEMAC · Linked to invoice').waitFor();
    assert.equal(await page.getByLabel('Van 3 · AC 2 equipment source').inputValue(),'customer');
    assert.doesNotMatch(await instructions.inputValue(), /Primary ·|Support ·/);
    await button('Close').click();
    invalidOffer = true;
    await button('Find two vans').click();
    await choice(/Van 2 .*2 spots.*Van 3 .*2 spots/).click();
    await page.getByText(/selected vans or time cannot cover/i).first().waitFor();
    assert.ok(await button('Confirm appointment').isDisabled());
    invalidOffer = false;
    closedWeek = true;
    await invoice();
    await button('Find a van').click();
    await page.getByRole('heading',{name:/Mon, Sep 28, 2026/}).waitFor();
    await choice(/Van 1 .*4 spots/).waitFor();
    closedWeek = false;
    await open('invoice');
    await schedule.click();
    await page.getByText(/No work requiring a visit/).waitFor();
    assert.equal(await button('BOOK').count(),0);
    // Estimates retain the optional, detachable reference and user-entered text.
    await open('estimate');
    await handoff();
    await page.getByRole('button',{name:/Correct site/,pressed:true}).waitFor();
    await page.getByText(/Convert this estimate/).waitFor();
    await instructions.fill('Estimate: EST-23\nKeep my instructions');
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
    await invoice({propertyId:'unrelated'});
    await button('Find a van').click();
    await choice(/Van 1 .*4 spots/).click();
    await page.getByText(/could not be verified in CRM/).waitFor();
    assert.equal(await instructions.count(),0);
    assert.ok(await button('Confirm appointment').isDisabled());
    await open('estimate');
    newVersion = true;
    await schedule.click();
    await page.getByText(/Could not verify this document/).waitFor().catch(async err=>{
      console.error(page.url(), (await page.locator('body').innerText()).slice(0,520)); throw err;
    });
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

    // Choose date must honor the clicked primary even when the global search
    // would show the same pair once in the opposite order.
    readOnly = false;
    await page.clock.setSystemTime(new Date('2026-12-30T16:00:00Z'));
    await invoice({date:'2026-12-29'});
    await button('Choose date').click();
    await button('›').click();
    const tuesday=page.locator('[data-schedule-day]').filter({hasText:'Jan 5'});
    await tuesday.click();
    const primary=button('Split VAN-3 at 1:30 PM');
    await primary.waitFor();
    assert.equal(await button('Book VAN-3 at 1:30 PM').count(),0);
    assert.equal(await button('Split VAN-2 at 1:30 PM').count(),0);
    assert.equal(await page.getByRole('button',{name:/^(Split|Book) VAN-3 at 3:30 PM$/}).count(),0);
    const beforeSplit=checks.length;
    await primary.click();
    await page.getByRole('dialog',{name:'Send a support van?'}).waitFor();
    await capture('invoice-date-prompt');
    await button('Back to schedule').click();
    await primary.waitFor();
    assert.equal(await tuesday.getAttribute('aria-pressed'),'true');
    assert.equal(await button('Confirm appointment').count(),0);
    await primary.click();
    await button('Choose support van').click();
    const supportChoice=choice(/Van 1 · 2 spots/);
    await supportChoice.waitFor();
    assert.equal(await choice(/Van [23] ·/).count(),0);
    assert.equal(checks.length,beforeSplit,'Opening the prompt or declining must not request a booking offer');
    await capture('invoice-date-choices');
    await supportChoice.click();
    const sale=page.getByLabel('Van 3 · AC 1 equipment source');
    const owned=page.getByLabel('Van 1 · AC 2 equipment source');
    await sale.waitFor();
    assert.equal(await sale.inputValue(),'');
    await sale.selectOption('demac');
    assert.ok(await button('Confirm appointment').isDisabled());
    await owned.selectOption('customer');
    await page.waitForFunction(()=>[...document.querySelectorAll('button')].some(b=>b.innerText.trim()==='Confirm appointment'&&!b.disabled));
    const chosen=checks.at(-1);
    assert.equal(chosen.requestedDate,'2027-01-05');
    assert.equal(chosen.requestedTime,'13:30');
    assert.equal(chosen.requiredVanId,'VAN-3');
    assert.deepEqual(chosen.supportSlotSelections,['pm-0','pm-1']);
    assert.deepEqual(chosen.sourceInvoice,checks[0].sourceInvoice);
    assert.equal(chosen.customerId,'c1');
    assert.equal(chosen.propertyId,'site');
    assert.deepEqual(chosen.workLines,checks[0].workLines);
    await page.getByText('Van 3 · 2 spots + Van 1 · 2 spots',{exact:true}).first().waitFor();
    assert.equal(await page.getByLabel('Customer-facing work description').inputValue(),'2 × '+label);
    await capture('invoice-date-drawer');
    assert.deepEqual(errors,[]);
    console.log('PASS: document handoff, date-specific 2+2 support, exact CRM property, customer changes, cancellation, access, converted/linked/stale documents, no writes.');
  } finally { await browser.close(); }
}
main().catch(error => {console.error(error); process.exitCode=1;});
