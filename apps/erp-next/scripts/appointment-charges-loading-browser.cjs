// Real drawer, finance component and read hook; synthetic authority with controlled
// latency and concurrency. External requests and production mutations are forbidden.
const answerDecision = require('./erp-decision.cjs');
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http'),os=require('node:os');
const {appointment,stubs:detailStubs}=require('./appointment-detail-browser.cjs');
const APP=path.resolve(__dirname,'..'),tooling=process.env.BOOKING_MODAL_TEST_TOOLS,artifacts=process.env.BOOKING_MODAL_TEST_OUTPUT;
const {build}=require(path.join(tooling,'node_modules/esbuild')),{chromium}=require(path.join(tooling,'node_modules/playwright'));
const output=fs.mkdtempSync(path.join(os.tmpdir(),'demac-charges-loading-'));fs.mkdirSync(artifacts,{recursive:true});
const stubs={...detailStubs};delete stubs['appointment-charges'];
for(const name of ['live-appointment-edit-panel','partial-completion-panel','remaining-work-schedule-picker'])stubs[name]=stubs[name].replace('</section>','<button onClick={props.onSaved||props.onRescheduled}>Simular guardado del panel</button></section>');
stubs['office-booking-authority']+=`
export class OfficeBookingRequestError extends Error {}
export const officeBookingOutcomeUnknown=error=>error.unknown===true;
export async function callOfficeBookingAuthority(action,data){
 if(action==='get_appointment_charges'){
  const index=window.__reads.push({id:data.appointmentId,at:performance.now()})-1;
  const result=structuredClone(window.__record),failure=window.__readError;
  if(window.__holdReads)await new Promise(resolve=>window.__release[index]=resolve);
  else await new Promise(resolve=>setTimeout(resolve,window.__delay));
  if(failure)throw Error(failure);return result;
 }
 if(action==='quote_appointment_charges')window.__quoteReads=(window.__quoteReads||0)+1;
 if(action==='quote_appointment_charges'){
  window.__lastQuoteInput=structuredClone(data);
  if(window.__quoteError)throw Error('Synthetic quote failure');
  const saved=window.__record.state.final||window.__record.state.estimate||{lines:[],currency:'AWG'};
  const lines=data.lines.map(line=>{const old=saved.lines.find(x=>x.id===line.id&&(x.serviceId||'')===(line.serviceId||'')&&(x.presetId||'')===(line.presetId||'')&&(x.btu||null)===(line.btu||null));const unitCents=old?old.unitCents:line.serviceId?(window.__unitCents??5500):null;return {...line,quantityMillis:Number(line.quantity)*1000,unitCents,baseUnitCents:unitCents,totalCents:unitCents===null?null:Math.round(unitCents*Number(line.quantity)),pendingReason:unitCents===null?'Selecciona un servicio con tarifa':'',retainedPrice:!!old,manualPrice:!!old?.manualPrice};});
  const knownTotalCents=lines.reduce((n,line)=>n+(line.totalCents||0),0);
  const result={success:true,quote:{...saved,lines,totalCents:lines.every(l=>l.unitCents!==null)?knownTotalCents:null,knownTotalCents,quoteToken:'synthetic-quote'}};
  if(window.__holdQuotes)await new Promise(resolve=>(window.__quoteReleases||=[]).push(resolve));
  if(window.__quoteDelay)await new Promise(resolve=>setTimeout(resolve,window.__quoteDelay));
  return result;
 }
 if(action.endsWith('_appointment_charge_edit')){
  (window.__leaseCalls||=[]).push({action,data});
  if(window.__leaseDelay)await new Promise(resolve=>setTimeout(resolve,window.__leaseDelay));
  if(window.__leaseHold&&action==='acquire_appointment_charge_edit')await new Promise(resolve=>window.__leaseRelease=resolve);
  if(window.__leaseError)throw Error('Synthetic lease unavailable');
  const mine=!window.__leaseOther&&action!=='release_appointment_charge_edit';
  // Real grants fence financial versions; renewals and same-session recovery do not.
  if(window.__fenceAcquires&&mine&&action==='acquire_appointment_charge_edit'&&window.__fencedSession!==data.editSessionId){window.__fencedSession=data.editSessionId;window.__record.state.version++;}
  if(window.__fenceAcquires&&action==='release_appointment_charge_edit'&&window.__fencedSession===data.editSessionId)window.__fencedSession=null;
  return {success:true,edit:{held:true,mine,ownerName:mine?'Operador de prueba':'Scarlet de prueba',token:mine?'synthetic-lease':undefined,financialVersion:window.__leaseVersion||window.__record.state?.version||1,serverTime:new Date().toISOString(),expiresAt:window.__badExpiry?'invalid':new Date(Date.now()+(window.__leaseTtl||90000)).toISOString(),ttlMs:window.__leaseTtl||90000}};
 }
 if(action==='list_charge_services'){window.__catalogReads=(window.__catalogReads||0)+1;if(window.__catalogHold)await new Promise(resolve=>window.__catalogRelease=resolve);if(window.__catalogError)throw Error('Synthetic catalog read failed');return {success:true,services:structuredClone(window.__catalogItems||[])};}
 window.__writes.push({action,data:structuredClone(data)});
 if(window.__holdWrite)await new Promise(resolve=>window.__releaseWrite=resolve);
 if(window.__unknown)throw Object.assign(Error('Synthetic unknown outcome'),{unknown:true});
 if(data.expectedVersion!==window.__record.state.version)throw Error('Synthetic version conflict');
 window.__record.state.version++;return {success:true,state:window.__record.state};
}`;
const entry=`import React,{useState} from 'react';import {createRoot} from 'react-dom/client';import {LiveAppointmentDetailsDrawer} from './components/scheduling/live-appointment-details-drawer';import './app/globals.css';import shell from './components/scheduling/scheduling-page-shell.module.css';import readable from './components/scheduling/scheduling-readable-type.module.css';
function Harness(){const [canManage,setCanManage]=useState(window.__canManage!==false);window.__setCanManage=setCanManage;const [open,setOpen]=useState(true),[id,setId]=useState('APPOINTMENT-TEST'),[session,setSession]=useState(1),[uid,setUid]=useState('synthetic-office');window.__userId=setUid;window.__open=()=>setOpen(true);window.__select=setId;window.__session=()=>setSession(n=>n+1);return <div className={shell.shell+' '+shell.scheduleCompact+' '+readable.readable}>{open?<LiveAppointmentDetailsDrawer currentUserId={uid} key={session+'-'+uid} appointment={{...${JSON.stringify(appointment)},...window.__appointment,id}} canManage={canManage} onClose={()=>setOpen(false)} onChanged={()=>{}}/>:<p>Cita cerrada</p>}</div>}createRoot(document.getElementById('app')).render(<React.StrictMode><Harness/></React.StrictMode>);`;
const quote={lines:[{id:'line-1',label:'CheckUp de ejemplo',quantityMillis:1000,unitCents:15000,totalCents:15000,baseUnitCents:15000,pendingReason:'',manualPrice:false}],totalCents:15000,knownTotalCents:15000,currency:'AWG',capturedAt:'2026-10-10T12:00:00Z',quoteToken:'synthetic-quote'};
const record={success:true,state:{schemaVersion:1,version:1,originalEstimate:quote,estimate:quote,final:null,receivedCents:0,paymentCount:0},history:[],payments:[],blocker:'',appointmentStatus:'confirmed',candidateEvidence:{fingerprint:'field-v1',records:[{id:'field',revisionNumber:1,lines:[{description:'Revisión de ejemplo',quantity:1,lineTotal:150}],blockers:[]}]}};
// Synthetic final snapshot exercises agreed prices, changed scope, add-ons and voids.
const premium=structuredClone(record);
const work=(id,label,cents,btu)=>({...quote.lines[0],id,label,baseUnitCents:12500,unitCents:cents,totalCents:cents,btu});
premium.state.originalEstimate={...quote,lines:[work('ac-1','Standard service',12500,12000),work('ac-2','Standard service',13500,18000)],totalCents:26000,knownTotalCents:26000};
premium.state.estimate=structuredClone(premium.state.originalEstimate);
premium.state.final={...quote,lines:[work('ac-1','Standard service',12500,12000),{...work('ac-2','Deep cleaning',23500,18000),manualPrice:true,reason:'Limpieza profunda autorizada'},work('addon','Tratamiento antibacterial',7000)],totalCents:43000,knownTotalCents:43000,note:'Se autorizó limpieza profunda y tratamiento antibacterial.'};
premium.state.receivedCents=20000;premium.state.paymentCount=3;
premium.payments=[{id:'p1',method:'transfer',amountCents:15000,status:'recorded',createdAt:'2026-10-10T10:00:00Z',receivedAt:'2026-10-10T10:00:00Z',createdByName:'Operador de prueba',reference:'REF-DEMO-01'},{id:'p2',method:'cash',amountCents:5000,status:'recorded',createdAt:'2026-10-10T11:00:00Z',receivedAt:'2026-10-10T11:00:00Z',createdByName:'Operador de prueba'},{id:'p3',method:'pos',amountCents:1000,status:'voided',createdAt:'2026-10-10T11:30:00Z',receivedAt:'2026-10-10T11:30:00Z',voidReason:'Referencia duplicada de prueba'}];
premium.candidateEvidence={fingerprint:'field-v1',records:[]};
const catalogItems=[{id:'line-service',name:'Deep cleaning',itemType:'Servicio',description:'Limpieza profunda con desmontaje del equipo',category:'Mantenimiento',sku:'DEEP-DEMO',durationMinutes:120},{id:'gas',name:'Refrigerante de prueba',itemType:'Producto',description:'Aplicación y revisión por libra',category:'Refrigerantes',sku:'R410A-DEMO',durationMinutes:null},{id:'other-gas',name:'Refrigerante de prueba',itemType:'Producto',description:'Otro producto con identidad diferente',category:'Refrigerantes',sku:'R32-DEMO',durationMinutes:null}];
// Upper-bound synthetic catalog and charge-line count. No live catalog is read.
const largeCatalog=Array.from({length:1000},(_,index)=>({id:`perf-${index}`,name:`Artículo de prueba ${String(index).padStart(4,'0')} `.padEnd(220,'n'),itemType:index%2?'Producto':'Servicio',description:'Descripción sintética para buscar aplicación '.padEnd(600,'d'),category:'Categoría de prueba '.padEnd(120,'c'),sku:`SKU-PERF-${String(index).padStart(4,'0')} `.padEnd(120,'s'),durationMinutes:index%2?null:60}));
const largeRecord=structuredClone(premium);largeRecord.state.final.lines=Array.from({length:60},(_,index)=>({...work(`perf-line-${index}`,`Concepto de prueba ${index+1}`,12500),serviceId:`perf-${index}`}));largeRecord.state.final.totalCents=750000;largeRecord.state.final.knownTotalCents=750000;
const catalogPerformanceOnly=process.argv.includes('--catalog-performance-only');
const descriptionRecoveryOnly=process.argv.includes('--description-recovery-only');
const invoicePerformanceOnly=process.argv.includes('--invoice-performance-only'), baselinePerformance=process.argv.includes('--baseline-performance');
const tabPerformanceOnly=process.argv.includes('--tab-performance-only'), tabPerformanceBaseline=process.argv.includes('--tab-performance-baseline');
const desktop={width:1440,height:1000};
const tab=(page,name)=>page.getByRole('navigation',{name:'Secciones de la cita'}).getByRole('button',{name,exact:true});
const finance=page=>page.locator('[data-charge-stage]');
async function loaded(page){await page.waitForFunction(()=>document.querySelector('[data-charge-stage]')?.getAttribute('aria-busy')==='false');}
async function openFinance(page){await tab(page,'Importes y pagos').click();await loaded(page);}
async function selectActualService(page){await page.getByLabel('Añadir servicio o producto',{exact:true}).fill('DEEP-DEMO');await page.getByRole('button',{name:'Seleccionar Deep cleaning · DEEP-DEMO',exact:true}).click();}
async function reads(page){return page.evaluate(()=>window.__reads.length);}
async function focus(page,age=31_000){await page.evaluate(age=>{window.__offset+=age;window.dispatchEvent(new Event('focus'));},age);}
async function main(){
 await build({absWorkingDir:APP,stdin:{contents:entry,loader:'tsx',resolveDir:APP},outfile:path.join(output,'app.js'),bundle:true,platform:'browser',format:'iife',jsx:'automatic',define:{'process.env':JSON.stringify({NODE_ENV:'development'})},plugins:[{name:'synthetic-authority',setup(builder){builder.onResolve({filter:/.*/},args=>{const key=path.basename(args.path);if(key==='booking-visit-references'&&args.path.includes('/lib/'))return {path:'booking-reference-data',namespace:'fixture'};if(stubs[key])return {path:key,namespace:'fixture'};});builder.onLoad({filter:/.*/,namespace:'fixture'},args=>({contents:stubs[args.path],loader:'tsx',resolveDir:APP}));}}]});
 const server=http.createServer((req,res)=>{const name=new URL(req.url,'http://local').pathname;if(['/app.js','/app.css'].includes(name)){res.setHeader('Content-Type',name.endsWith('.js')?'application/javascript':'text/css');return res.end(fs.readFileSync(path.join(output,name.slice(1))));}res.setHeader('Content-Type','text/html');res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body><div id="app"></div><script src="/app.js"></script></body></html>');});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+server.address().port;
 const browser=await chromium.launch({headless:true,...(process.env.BOOKING_MODAL_CHROMIUM?{executablePath:process.env.BOOKING_MODAL_CHROMIUM}:{})});const results=[];
 async function run(name,test,flags={},viewport=desktop){if((tabPerformanceOnly||tabPerformanceBaseline)&&!name.startsWith('tab-performance-'))return;if(baselinePerformance&&name!=='invoice-performance-known-quantity')return;if(invoicePerformanceOnly&&!name.startsWith('invoice-performance-'))return;if(catalogPerformanceOnly&&name!=='catalog-1000-items-bounded-local-search')return;if(descriptionRecoveryOnly&&!name.startsWith('description-recovery-'))return;const context=await browser.newContext({viewport,serviceWorkers:'block'}),errors=[],external=[];await context.route('**/*',route=>{if(new URL(route.request().url()).origin===origin)return route.continue();external.push(route.request().url());return route.abort();});await context.addInitScript(({record,flags})=>{Object.assign(window,{__sequence:0,__referenceReads:[],__referenceWrites:[],__commReads:[],__commWrites:[],__lifecycle:[],__uploads:[],__mediaReads:[],__record:record,__reads:[],__writes:[],__release:[],__delay:0,__offset:0,...flags});const now=Date.now;Date.now=()=>now()+window.__offset;},{record,flags});const page=await context.newPage();page.setDefaultTimeout(10000);page.on('pageerror',e=>errors.push(e.message));try{await page.goto(origin);await test(page);assert.deepEqual(errors,[]);assert.deepEqual(external,[]);results.push({name,status:'PASS'});console.log('PASS '+name);}catch(error){await page.screenshot({path:path.join(artifacts,name+'-failure.png'),fullPage:true});console.error({name,errors,text:(await page.locator('body').innerText()).slice(0,5000)});throw error;}finally{await context.close();}}
 try{
  for(const viewport of [desktop,{width:390,height:844}])await run('tab-performance-retained-session-'+viewport.width,async page=>{
   await loaded(page);assert.equal(await page.evaluate(()=>window.__leaseCalls?.length||0),0,'Summary prefetch never acquires');
   await tab(page,'Historial').click();await page.getByRole('heading',{name:'Historial de importes y pagos',exact:true}).waitFor();
   assert.equal(await page.evaluate(()=>window.__leaseCalls?.length||0),0,'History-only never acquires');
   await openFinance(page);await page.getByRole('button',{name:'Editar trabajos',exact:true}).click();
   await page.getByLabel('Descripción 1',{exact:true}).fill('Descripción conservada entre pestañas');
   await page.getByLabel('Revisé los trabajos realizados',{exact:false}).check();
   const counts=()=>page.evaluate(()=>({reads:window.__reads.length,acquires:window.__leaseCalls.filter(c=>c.action==='acquire_appointment_charge_edit').length,releases:window.__leaseCalls.filter(c=>c.action==='release_appointment_charge_edit').length,quotes:window.__quoteReads,catalog:window.__catalogReads,version:window.__record.state.version}));
   const before=await counts(),latencies=[];let pendingFrames=0;
   for(const name of ['Resumen','Historial','Resumen','Historial']){
    await tab(page,name).click();
    await page.evaluate(()=>{window.__tabPending=false;window.__tabObserver=new MutationObserver(()=>{const node=document.querySelector('[data-charge-stage]');if(node&&getComputedStyle(node).display!=='none'&&node.innerText.includes('Por confirmar'))window.__tabPending=true;});window.__tabObserver.observe(document.getElementById('app'),{subtree:true,childList:true,characterData:true});});
    const start=performance.now();await tab(page,'Importes y pagos').click();
    await page.waitForFunction(()=>{const input=document.querySelector('[aria-label="Descripción 1"]');const node=document.querySelector('[data-charge-stage]');return input&&!input.matches(':disabled')&&node?.getAttribute('aria-busy')==='false'&&!node.innerText.includes('Validando tarifas')&&!node.innerText.includes('Por confirmar');});
    latencies.push(Math.round(performance.now()-start));pendingFrames+=await page.evaluate(()=>{window.__tabObserver.disconnect();return Number(window.__tabPending);});
    assert.equal(await page.getByLabel('Descripción 1',{exact:true}).inputValue(),'Descripción conservada entre pestañas');
   }
   const after=await counts(),metrics={name:'tab-performance-metrics-'+viewport.width,baseline:tabPerformanceBaseline,latenciesMs:latencies,pendingTransitions:pendingFrames,before,after,syntheticDelaysMs:{read:1000,acquire:200,quote:600}};results.push(metrics);console.log(JSON.stringify(metrics));
   if(!tabPerformanceBaseline){assert.deepEqual(after,before,'Internal tabs must not change the lease, record, catalog or tariff inputs');assert.equal(pendingFrames,0);assert.ok(Math.max(...latencies)<500,'Tabs must not wait for server latency');assert.equal(await page.getByLabel('Revisé los trabajos realizados',{exact:false}).isChecked(),true);assert.equal(await page.getByRole('button',{name:'Confirmar monto final',exact:true}).isEnabled(),true);}
   await page.screenshot({path:path.join(artifacts,'tab-performance-'+viewport.width+'.png'),fullPage:true});
   assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:premium,__fenceAcquires:true,__leaseDelay:200,__delay:1000,__quoteDelay:600},viewport);
  for(const viewport of [desktop,{width:1366,height:768},{width:390,height:844}])await run('single-step-payment-visible-'+viewport.width,async page=>{
   await openFinance(page);
   const amount=page.getByLabel('Monto recibido (Afl.)',{exact:true}), submit=page.getByRole('button',{name:'Registrar pago',exact:true});
   assert.equal(await amount.isVisible(),true);assert.equal(await amount.inputValue(),'');assert.equal(await submit.count(),1);assert.equal(await submit.isDisabled(),true);
   for(const method of ['Efectivo','Transferencia','POS','SUAVE'])assert.equal(await page.getByRole('button',{name:method,exact:true}).count(),1,'Exactly one method selector');
   const date=page.getByLabel('Fecha del pago',{exact:true});
   assert.equal(await date.getAttribute('type'),'date');assert.equal(await date.inputValue(),new Date(Date.now()-4*3600000).toISOString().slice(0,10),'Default date is today in Aruba');
   assert.equal(await page.getByLabel('Nota del pago',{exact:true}).isVisible(),false);
   // Real sequential typing catches remounts/focus loss on the first edit.
   await amount.focus();await amount.pressSequentially('250');assert.equal(await amount.inputValue(),'250');assert.equal(await amount.evaluate(el=>document.activeElement===el),true);
   await page.getByRole('button',{name:'Transferencia',exact:true}).click();assert.equal(await submit.isDisabled(),true,'Transfer needs a reference');
   await page.getByLabel('Referencia / comprobante',{exact:false}).fill('REF-PRUEBA-250');
   await date.fill('2026-10-18');await page.getByRole('button',{name:'POS',exact:true}).click();assert.equal(await date.inputValue(),'2026-10-18','Selecting a method keeps backdated receipt time');
   await page.getByText('Añadir nota (opcional)',{exact:true}).click();await page.getByLabel('Nota del pago',{exact:true}).fill('Nota de prueba');await page.getByText('Añadir nota (opcional)',{exact:true}).click();
   assert.equal(await submit.isEnabled(),true);assert.deepEqual(await page.evaluate(()=>window.__writes),[],'Editing does not write');
   await page.screenshot({path:path.join(artifacts,'single-step-payment-'+viewport.width+'.png'),fullPage:true});
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
   // Clear returns to the visible pristine form without navigation or a write.
   await page.getByRole('button',{name:'Limpiar',exact:true}).click();assert.equal(await amount.inputValue(),'');assert.equal(await submit.isDisabled(),true);
   let dialogs=0;page.on('dialog',dialog=>{dialogs++;void dialog.dismiss();});await page.getByRole('button',{name:'Cerrar cita',exact:true}).click();await page.getByText('Cita cerrada',{exact:true}).waitFor();assert.equal(await page.getByRole('alertdialog').count(),0);assert.equal(dialogs,0,'Pristine payment form does not block closing');
  },{__record:{...record,candidateEvidence:{fingerprint:'empty',records:[]}}},viewport);
  await run('single-step-payment-saves-once-with-original-date-and-note',async page=>{
   await openFinance(page);await page.getByLabel('Monto recibido (Afl.)',{exact:true}).fill('250');await page.getByRole('button',{name:'Transferencia',exact:true}).click();await page.getByLabel('Referencia / comprobante',{exact:false}).fill('REF-PRUEBA-250');await page.getByLabel('Fecha del pago',{exact:true}).fill('2026-10-18');await page.getByText('Añadir nota (opcional)',{exact:true}).click();await page.getByLabel('Nota del pago',{exact:true}).fill('Pago recibido ayer');await page.getByText('Añadir nota (opcional)',{exact:true}).click();
   await page.getByRole('button',{name:'Registrar pago',exact:true}).evaluate(button=>{button.click();button.click();});await page.waitForFunction(()=>window.__writes.length===1);
   assert.equal(await page.getByRole('button',{name:'Registrar pago',exact:true}).isDisabled(),true);assert.equal(await page.getByRole('button',{name:'Limpiar',exact:true}).isDisabled(),true);assert.match(await finance(page).innerText(),/Guardando pago/);assert.doesNotMatch(await finance(page).innerText(),/Pago registrado/);
   assert.deepEqual(await page.evaluate(()=>window.__writes[0].data.payment),{method:'transfer',amount:'250',reference:'REF-PRUEBA-250',receivedDate:'2026-10-18',receivedAt:'2026-10-18T04:00:00.000Z',note:'Pago recibido ayer'});
   await page.evaluate(()=>{window.__holdWrite=false;window.__releaseWrite();});await page.getByRole('status').filter({hasText:'Pago registrado'}).waitFor();await loaded(page);assert.equal(await page.getByLabel('Monto recibido (Afl.)',{exact:true}).inputValue(),'');assert.equal(await page.evaluate(()=>window.__writes.length),1);
  },{__holdWrite:true});
  const legacyDescriptions=structuredClone(premium);
  legacyDescriptions.state.final.lines[0].serviceId='line-service';
  Object.assign(legacyDescriptions.state.final.lines[1],{serviceId:'gas',description:'Texto exclusivo de esta factura'});
  Object.assign(legacyDescriptions.state.final.lines[2],{serviceId:'other-gas',description:''});
  for(const viewport of [desktop,{width:1366,height:768},{width:390,height:844}])await run('description-recovery-catalog-snapshot-'+viewport.width,async page=>{
   await openFinance(page);await page.getByRole('button',{name:'Editar trabajos',exact:true}).click();
   await page.getByLabel('Cantidad 1',{exact:true}).fill('3');await page.getByRole('button',{name:'Cerrar cita',exact:true}).click();
   // A pre-description draft has no property, unlike a deliberate empty string.
   await page.evaluate(()=>{const key='demac.erp-next.charge-recovery.v1:synthetic-office:APPOINTMENT-TEST';const copy=JSON.parse(sessionStorage.getItem(key));delete copy.draft.lines[0].description;sessionStorage.setItem(key,JSON.stringify(copy));window.__open();});
   await openFinance(page);await page.getByText(/Borrador recuperado/).waitFor();
   await page.waitForFunction(()=>typeof window.__catalogRelease==='function');
   await page.evaluate(()=>{window.__catalogHold=false;window.__catalogRelease();});
   await page.waitForFunction(()=>document.querySelector('[aria-label="Descripción 1"]')?.value==='Limpieza profunda con desmontaje del equipo');
   assert.equal(await page.getByLabel('Descripción 2',{exact:true}).inputValue(),'Texto exclusivo de esta factura');
   assert.equal(await page.getByLabel('Descripción 3',{exact:true}).inputValue(),'');
   assert.equal(await page.getByLabel('Cantidad 1',{exact:true}).inputValue(),'3');
   await page.getByLabel('Importe 1',{exact:true}).filter({hasText:'Afl. 375.00'}).waitFor();
   assert.equal(await page.evaluate(()=>Object.hasOwn(window.__record.state.final.lines[0],'description')),false,'Reading never backfills the confirmed record');
   const catalogBefore=await page.evaluate(()=>structuredClone(window.__catalogItems));
   const quoteReads=await page.evaluate(()=>window.__quoteReads);
   await page.getByLabel('Descripción 1',{exact:true}).fill('Detalle cambiado solamente para este cliente');
   await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,400)));
   assert.equal(await page.evaluate(()=>window.__quoteReads),quoteReads,'Description typing does not quote again');
   await page.getByRole('button',{name:'Cerrar cita',exact:true}).click();await page.evaluate(()=>window.__open());await openFinance(page);
   await page.getByLabel('Descripción 1',{exact:true}).waitFor();assert.equal(await page.getByLabel('Descripción 1',{exact:true}).inputValue(),'Detalle cambiado solamente para este cliente');
   assert.equal(await page.getByLabel('Descripción 3',{exact:true}).inputValue(),'');
   await page.getByLabel('Importe 1',{exact:true}).filter({hasText:'Afl. 375.00'}).waitFor();
   await page.screenshot({path:path.join(artifacts,'description-recovery-'+viewport.width+'.png'),fullPage:true});
   await page.getByLabel('Revisé los trabajos realizados',{exact:false}).check();await page.getByRole('button',{name:'Confirmar monto final',exact:true}).click();
   await page.waitForFunction(()=>window.__writes.length===1);
   const saved=await page.evaluate(()=>window.__writes[0]);assert.equal(saved.action,'finalize_appointment_charges');assert.equal(saved.data.lines[0].description,'Detalle cambiado solamente para este cliente');assert.equal(saved.data.lines[1].description,'Texto exclusivo de esta factura');assert.equal(saved.data.lines[2].description,'');
   assert.deepEqual(await page.evaluate(()=>window.__catalogItems),catalogBefore,'Invoice edits never modify catalog metadata');
  },{__record:legacyDescriptions,__catalogItems:catalogItems,__catalogHold:true},viewport);
  await run('description-recovery-catalog-before-editor-and-late-user-edit',async page=>{
   await openFinance(page);await page.getByLabel('Añadir servicio o producto',{exact:true}).fill('DEEP-DEMO');await page.getByRole('button',{name:'Seleccionar Deep cleaning · DEEP-DEMO',exact:true}).waitFor();await page.getByLabel('Añadir servicio o producto',{exact:true}).press('Escape');
   await page.getByRole('button',{name:'Editar trabajos',exact:true}).click();await page.waitForFunction(()=>document.querySelector('[aria-label="Descripción 1"]')?.value==='Limpieza profunda con desmontaje del equipo');
   await page.getByLabel('Descripción 1',{exact:true}).fill('');await page.getByRole('button',{name:'Cerrar cita',exact:true}).click();
   await page.evaluate(()=>{window.__catalogHold=true;window.__open();});await openFinance(page);await page.getByLabel('Descripción 1',{exact:true}).waitFor();
   await page.getByLabel('Descripción 1',{exact:true}).fill('Edición antes de recibir el catálogo');await page.waitForFunction(()=>typeof window.__catalogRelease==='function');await page.evaluate(()=>window.__catalogRelease());
   assert.equal(await page.getByLabel('Descripción 1',{exact:true}).inputValue(),'Edición antes de recibir el catálogo');assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:legacyDescriptions,__catalogItems:catalogItems});
  await run('description-recovery-pending-request-is-immutable',async page=>{
   await openFinance(page);await page.getByRole('button',{name:'Editar trabajos',exact:true}).click();await page.getByLabel('Revisé los trabajos realizados',{exact:false}).check();await page.getByRole('button',{name:'Confirmar monto final',exact:true}).click();
   await page.getByRole('alert').filter({hasText:'Synthetic unknown outcome'}).waitFor();const before=await page.evaluate(()=>JSON.parse(sessionStorage.getItem('demac.erp-next.charge-recovery.v1:synthetic-office:APPOINTMENT-TEST')));
   await page.evaluate(()=>window.__catalogRelease());await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,100)));
   const after=await page.evaluate(()=>JSON.parse(sessionStorage.getItem('demac.erp-next.charge-recovery.v1:synthetic-office:APPOINTMENT-TEST')));assert.deepEqual(after.pending,before.pending);assert.deepEqual(after.draft.lines,before.draft.lines);assert.equal(await page.getByLabel('Descripción 1',{exact:true}).inputValue(),'');
  },{__record:legacyDescriptions,__catalogItems:catalogItems,__catalogHold:true,__unknown:true});
  for(const viewport of [desktop,{width:390,height:844}])await run('preload-retention-'+viewport.width,async page=>{
   await page.waitForFunction(()=>window.__reads.length===1);assert.equal(await tab(page,'Resumen').getAttribute('aria-current'),'page');await loaded(page);
   const start=Date.now();await openFinance(page);const clickToVisibleMs=Date.now()-start;assert.ok(clickToVisibleMs<600,'Preloaded tab should not wait for the synthetic 1200ms server delay');
   for(const name of ['Resumen','Importes y pagos','Historial','Importes y pagos']){await tab(page,name).click();assert.equal(await tab(page,name).evaluate(node=>getComputedStyle(node).cursor),'pointer');}
   assert.equal(await reads(page),1,'StrictMode and tab changes share one initial read');
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+2),false);
   await page.screenshot({path:path.join(artifacts,'loaded-'+viewport.width+'.png'),fullPage:true});results.push({name:'latency-'+viewport.width,syntheticServerMs:1200,clickToVisibleMs});
  },{__delay:1200},viewport);
  await run('slow-first-load-skeleton-dedupe',async page=>{
   await page.waitForFunction(()=>window.__reads.length===1);await tab(page,'Importes y pagos').click();await page.getByText('Cargando importes y pagos…',{exact:true}).waitFor();
   assert.equal(await page.getByRole('button',{name:'Cerrar cita'}).isEnabled(),true);assert.doesNotMatch(await page.locator('[aria-busy="true"]').innerText(),/Afl\. 0/);
   const height=await page.getByRole('dialog').evaluate(node=>node.getBoundingClientRect().height);assert.ok(height>650);
   await focus(page);await tab(page,'Historial').click();await tab(page,'Resumen').click();await tab(page,'Importes y pagos').click();assert.equal(await reads(page),1);
   await page.screenshot({path:path.join(artifacts,'loading-desktop.png'),fullPage:true});await page.evaluate(()=>window.__release[0]());await loaded(page);
  },{__holdReads:true});
  for(const viewport of [{width:1600,height:1000},{width:1366,height:768},{width:390,height:844}])await run('direct-catalog-entry-'+viewport.width,async page=>{
   await openFinance(page);
   assert.equal(await page.getByRole('button',{name:/Registrar trabajos realizados|Usar trabajos agendados/}).count(),0);
   const search=page.getByLabel('Añadir servicio o producto',{exact:true});await search.waitFor();
   const top=await search.boundingBox(),panel=await page.getByRole('region',{name:'Trabajos e importes',exact:true}).boundingBox();
   assert.ok(top.y-panel.y<130,'Entry row begins directly below the work heading');
   assert.equal(await page.getByLabel('Concepto 1',{exact:true}).count(),0,'Forecast is not copied into actual work');
   assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
   await page.screenshot({path:path.join(artifacts,'direct-empty-'+viewport.width+'.png'),fullPage:true});
   const catalogReads=await page.evaluate(()=>window.__catalogReads);
   await page.getByRole('button',{name:'Añadir',exact:true}).click();
   const popup=await page.getByRole('region',{name:'Buscar en catálogo 0',exact:true}).boundingBox();
   assert.ok(popup.y>=0 && popup.y+popup.height<=viewport.height,'Initial catalog stays inside the viewport');
   await page.screenshot({path:path.join(artifacts,'direct-search-'+viewport.width+'.png'),fullPage:true});
   await page.getByRole('button',{name:'Seleccionar Deep cleaning · DEEP-DEMO',exact:true}).click();
   await search.fill('R410A-DEMO');await page.getByRole('button',{name:'Seleccionar Refrigerante de prueba · R410A-DEMO',exact:true}).click();
   await search.fill('ADDON-DEMO');await page.getByRole('button',{name:'Seleccionar Adicional de prueba · ADDON-DEMO',exact:true}).click();
   for(const [i,label] of ['Deep cleaning','Refrigerante de prueba','Adicional de prueba'].entries())assert.equal(await page.getByLabel('Concepto '+(i+1),{exact:true}).textContent(),label);
   assert.equal(await search.inputValue(),'');assert.equal(await search.evaluate(node=>node===document.activeElement),true);
   assert.equal(await page.locator('input[aria-label^="BTU"],select[aria-label^="Servicio realizado"]').count(),0);
   assert.equal(await page.evaluate(()=>window.__catalogReads),catalogReads,'Adding entries reuses the loaded catalog');
   assert.deepEqual(await page.evaluate(()=>window.__writes),[],'Selection does not finalize work or record a payment');
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+2),false);
   await page.getByLabel('Importe 3',{exact:true}).filter({hasText:'Afl. 55.00'}).waitFor();
   await page.screenshot({path:path.join(artifacts,'direct-three-lines-'+viewport.width+'.png'),fullPage:true});
  },{__record:{...record,candidateEvidence:{fingerprint:'empty',records:[]}},__catalogItems:[...catalogItems,{id:'addon',name:'Adicional de prueba',itemType:'Servicio',category:'Adicionales',sku:'ADDON-DEMO'}]},viewport);
  await run('refresh-retains-data-error-blocks-writes-recovers',async page=>{
   await openFinance(page);await page.getByText(/Ver proyección del booking/).click();await page.evaluate(()=>{window.__holdReads=true;window.__readError='Synthetic read unavailable';});await focus(page);await page.waitForFunction(()=>window.__reads.length===2);
   assert.match(await finance(page).innerText(),/CheckUp de ejemplo/);assert.equal(await page.getByRole('button',{name:'Registrar pago',exact:true}).isDisabled(),true);
   await focus(page);assert.equal(await reads(page),2);await page.evaluate(()=>window.__release[1]());await page.getByRole('alert').filter({hasText:'Synthetic read unavailable'}).waitFor();
   assert.match(await finance(page).innerText(),/última consulta/);assert.equal(await page.getByRole('button',{name:'Registrar pago',exact:true}).isDisabled(),true);
   await page.evaluate(()=>{window.__readError='';window.__holdReads=false;});await page.getByRole('button',{name:'Actualizar importes',exact:true}).click();await loaded(page);assert.equal(await page.getByLabel('Monto recibido (Afl.)',{exact:true}).isEnabled(),true);assert.equal(await page.getByRole('button',{name:'Registrar pago',exact:true}).isDisabled(),true,'Empty form cannot submit');
  });
  await run('draft-version-fingerprint-and-cross-tab-preservation',async page=>{
   await openFinance(page);await selectActualService(page);await page.getByLabel('Descripción 1',{exact:true}).fill('Alcance de prueba');await page.getByLabel('Concilié los conceptos Field',{exact:false}).check();await page.getByLabel('Revisé los trabajos realizados',{exact:false}).check();
   await tab(page,'Resumen').click();await focus(page);await tab(page,'Importes y pagos').click();assert.equal(await reads(page),1);assert.equal(await page.getByLabel('Descripción 1',{exact:true}).inputValue(),'Alcance de prueba');
   await page.evaluate(()=>{window.__record.state.version=2;window.__record.candidateEvidence.fingerprint='field-v2';});await page.getByRole('button',{name:'Actualizar importes',exact:true}).click();await loaded(page);
   await page.getByRole('alert').filter({hasText:'Los importes cambiaron'}).waitFor();assert.equal(await page.getByLabel('Concilié los conceptos Field',{exact:false}).isChecked(),false);assert.equal(await page.getByRole('button',{name:'Confirmar monto final',exact:true}).isDisabled(),true);
   await page.getByRole('button',{name:'Descartar borrador',exact:true}).click();await answerDecision(page,'accept');await selectActualService(page);await page.getByLabel('Descripción 1',{exact:true}).fill('Revisión actualizada');await page.getByLabel('Concilié los conceptos Field',{exact:false}).check();await page.getByLabel('Revisé los trabajos realizados',{exact:false}).check();await page.getByRole('button',{name:'Confirmar monto final',exact:true}).click();await page.waitForFunction(()=>window.__writes.length===1);
   const write=await page.evaluate(()=>window.__writes[0]);assert.equal(write.data.expectedVersion,2);assert.equal(write.data.candidateFingerprint,'field-v2');
  },{__catalogItems:catalogItems});
  await run('payment-conflict-cannot-adopt-new-version',async page=>{
   await openFinance(page);await page.getByLabel('Monto recibido (Afl.)',{exact:true}).fill('50');await page.evaluate(()=>window.__record.state.version=2);await page.getByRole('button',{name:'Actualizar importes',exact:true}).click();await loaded(page);assert.equal(await page.getByRole('button',{name:'Registrar pago',exact:true}).isDisabled(),true);assert.equal(await page.getByLabel('Monto recibido (Afl.)',{exact:true}).inputValue(),'50');await page.getByRole('button',{name:'Limpiar',exact:true}).click();assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  });
  await run('unknown-payment-preserves-exact-retry',async page=>{
   await openFinance(page);await page.getByLabel('Monto recibido (Afl.)',{exact:true}).fill('50');await page.getByRole('button',{name:'Registrar pago',exact:true}).click();await page.getByRole('button',{name:'Reintentar la misma operación'}).waitFor();await focus(page);assert.equal(await reads(page),1);assert.equal(await page.getByRole('button',{name:'Cerrar cita'}).isDisabled(),true);await page.evaluate(()=>window.__unknown=false);await page.getByRole('button',{name:'Reintentar la misma operación'}).click();await page.waitForFunction(()=>window.__writes.length===2&&window.__reads.length===2);assert.deepEqual(await page.evaluate(()=>window.__writes[0]),await page.evaluate(()=>window.__writes[1]));
  },{__unknown:true});
  await run('appointment-session-isolation-late-response',async page=>{
   await page.waitForFunction(()=>window.__reads.length===1);await page.evaluate(()=>{window.__record.state.estimate.lines[0].label='Segunda cita de ejemplo';window.__select('APPOINTMENT-SECOND');});await page.waitForFunction(()=>window.__reads.length===2);await page.evaluate(()=>window.__release[1]());await openFinance(page);await page.getByText(/Ver proyección del booking/).click();await page.evaluate(()=>window.__release[0]());assert.match(await finance(page).innerText(),/Segunda cita de ejemplo/);assert.doesNotMatch(await finance(page).innerText(),/CheckUp de ejemplo/);
   await page.evaluate(()=>{window.__record.state.estimate.lines[0].label='Nueva sesión de ejemplo';window.__session();});await page.waitForFunction(()=>window.__reads.length===3);await tab(page,'Importes y pagos').click();assert.equal(await finance(page).count(),0);await page.evaluate(()=>window.__release[2]());await loaded(page);await page.getByText(/Ver proyección del booking/).click();assert.match(await finance(page).innerText(),/Nueva sesión de ejemplo/);
  },{__holdReads:true});
  for(const error of ['', 'Synthetic permission denied'])await run(error?'prefetch-denial-keeps-overview-usable':'close-during-read',async page=>{
   await page.waitForFunction(()=>window.__reads.length===1);assert.equal(await page.getByRole('button',{name:'Editar cita',exact:true}).isEnabled(),true);assert.equal(await page.getByRole('button',{name:'Cerrar cita'}).isEnabled(),true);if(error){await tab(page,'Importes y pagos').click();await page.getByRole('alert').filter({hasText:error}).waitFor();await tab(page,'Resumen').click();}await page.getByRole('button',{name:'Cerrar cita'}).click();await page.getByText('Cita cerrada').waitFor();if(!error)await page.evaluate(()=>window.__release[0]());assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__holdReads:!error,__readError:error});
  for(const viewport of [desktop,{width:1366,height:768},{width:390,height:844}])await run('premium-final-'+viewport.width,async page=>{
   await openFinance(page);const text=await finance(page).innerText();
   assert.match(text,/Importe final confirmado/);assert.doesNotMatch(text,/Trabajo completado/);assert.match(text,/2 pagos vigentes/);assert.match(text,/Anulado · Referencia duplicada de prueba/);
   for(const value of ['Afl. 260.00','Afl. 430.00','Afl. 200.00','Afl. 230.00','+ Afl. 170.00','18,000 BTU','Servicio cambiado','Concepto añadido'])assert.ok(text.includes(value),value);
   const row=page.getByRole('row').filter({hasText:'Deep cleaning'});assert.match(await row.innerText(),/235.00/);assert.doesNotMatch(await row.innerText(),/125.00/);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+2),false);
   await page.screenshot({path:path.join(artifacts,'premium-final-'+viewport.width+'.png'),fullPage:true});
   await page.getByRole('button',{name:'Editar trabajos',exact:true}).click();await page.getByLabel('Descripción 1',{exact:true}).fill('Corrección pendiente');
   await page.getByRole('button',{name:'Ver movimientos',exact:true}).click();await page.getByRole('heading',{name:'Historial de importes y pagos'}).waitFor();await tab(page,'Importes y pagos').click();assert.equal(await page.getByLabel('Descripción 1',{exact:true}).inputValue(),'Corrección pendiente');assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:premium},viewport);
  const historicalRecord=(()=>{const r=structuredClone(record);r.state.estimate={...quote,lines:[{...work('historic','Acuerdo histórico',6500),manualPrice:true,btu:null}],totalCents:6500,knownTotalCents:6500};r.state.originalEstimate=structuredClone(r.state.estimate);r.candidateEvidence={fingerprint:'empty',records:[]};return r;})();
  await run('historical-estimate-preserved-without-copying-planned-work',async page=>{
   await openFinance(page);await page.getByText(/Ver proyección del booking/).click();
   assert.match(await finance(page).innerText(),/Acuerdo histórico/);assert.match(await finance(page).innerText(),/Afl. 65.00/);
   assert.equal(await page.getByLabel('Concepto 1',{exact:true}).count(),0);
   await selectActualService(page);assert.equal(await page.getByLabel('Concepto 1',{exact:true}).textContent(),'Deep cleaning');
   await page.getByLabel('Precio unitario 1',{exact:true}).filter({hasText:'Afl. 55.00'}).waitFor();
   assert.deepEqual(await page.evaluate(()=>window.__record.state.estimate),historicalRecord.state.estimate);
   assert.deepEqual(await page.evaluate(()=>window.__record.state.originalEstimate),historicalRecord.state.originalEstimate);
   assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:historicalRecord,__catalogItems:catalogItems});
  await run('historical-confirmed-agreed-price-remains-editable',async page=>{
   await openFinance(page);await page.getByRole('button',{name:'Editar trabajos',exact:true}).click();
   assert.equal(await page.getByLabel('Concepto 1',{exact:true}).textContent(),'Acuerdo histórico');
   await page.getByLabel('Precio unitario 1',{exact:true}).filter({hasText:'Afl. 65.00'}).waitFor();
   await page.getByLabel('Cantidad 1',{exact:true}).fill('2');await page.getByText('Afl. 130.00',{exact:true}).first().waitFor();
   assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:{...historicalRecord,state:{...historicalRecord.state,final:historicalRecord.state.estimate}}});
  await run('single-step-methods-preserve-payment-draft',async page=>{
   await openFinance(page);
   for(const method of ['Efectivo','Transferencia','POS','SUAVE']){
    await page.getByRole('button',{name:method,exact:true}).click();assert.equal(await page.getByRole('button',{name:method,exact:true}).getAttribute('aria-pressed'),'true');await page.getByLabel('Monto recibido (Afl.)',{exact:true}).fill('25');
    await page.getByRole('button',{name:'Ver movimientos',exact:true}).click();await tab(page,'Importes y pagos').click();assert.equal(await page.getByLabel('Monto recibido (Afl.)',{exact:true}).inputValue(),'25');assert.equal(await page.getByRole('button',{name:method,exact:true}).getAttribute('aria-pressed'),'true');await page.getByRole('button',{name:'Limpiar',exact:true}).click();
   }assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  });
  for(const scenario of ['read-only','blocker','hold','cancelled'])await run('premium-restriction-'+scenario,async page=>{
   await openFinance(page);if(scenario==='blocker'){assert.match(await finance(page).innerText(),/Pagos pendientes de conciliación/);assert.match(await finance(page).innerText(),/Por conciliar/);assert.doesNotMatch(await finance(page).innerText(),/0 pagos vigentes|✓ Pagado/);}assert.equal(await page.getByRole('button',{name:'Editar trabajos',exact:true}).isDisabled(),true);
   for(const name of ['Efectivo','Transferencia','POS','SUAVE'])assert.equal(await page.getByRole('button',{name,exact:true}).isDisabled(),scenario!=='cancelled','Cancelled visits retain authorized outstanding-payment behavior');assert.equal(await page.getByRole('button',{name:'Registrar pago',exact:true}).isDisabled(),true,'Empty form cannot submit');assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__canManage:scenario!=='read-only',__record:{...premium,blocker:scenario==='blocker'?'Synthetic legacy blocker':'',appointmentStatus:scenario==='hold'?'temporary_hold':scenario==='cancelled'?'cancelled':'confirmed'}});
  for(const scenario of ['unknown','zero','credit','empty','fractional','final-only'])await run('premium-amount-'+scenario,async page=>{
   await openFinance(page);if(scenario==='unknown')await page.getByText(/Ver proyección del booking/).click();const text=await finance(page).innerText();
   if(scenario==='final-only'){assert.match(text,/Importe final confirmado/);assert.match(text,/Todos los cambios quedan en el historial/);assert.match(text,/Sin proyección guardada/);assert.doesNotMatch(text,/El estimado original se conserva en el historial/);assert.doesNotMatch(text,/vs. estimado/);}
   if(scenario==='unknown'){assert.match(text,/Por confirmar/);assert.doesNotMatch(text,/✓ Pagado/);assert.match(text,/BTU pendiente/);}
   if(scenario==='zero'){assert.match(text,/Afl. 0.00/);assert.match(text,/Sin saldo pendiente/);assert.match(text,/✓ Pagado/);}
   if(scenario==='credit'){assert.match(text,/SALDO A FAVOR/);assert.match(text,/Afl. 20.00/);assert.doesNotMatch(text,/✓ Pagado/);}
   if(scenario==='empty'){assert.match(text,/Sin registrar/);assert.match(text,/Sin proyección guardada/);assert.match(text,/Por confirmar/);assert.equal(await page.getByLabel('Concepto 1',{exact:true}).count(),0);assert.doesNotMatch(text,/✓ Pagado/);}
   if(scenario==='fractional'){const row=page.getByRole('row').filter({hasText:'Hora adicional'});assert.match(await row.innerText(),/1.5/);assert.match(await row.innerText(),/45.00/);assert.match(await row.innerText(),/67.50/);}
  },{__record:(()=>{const r=structuredClone(premium);if(scenario==='final-only')r.state.originalEstimate=null;if(scenario==='empty')r.state=null;if(scenario==='unknown'){r.state.final=null;r.state.estimate.totalCents=null;r.state.estimate.lines[0].unitCents=null;r.state.estimate.lines[0].totalCents=null;r.state.estimate.lines[0].pendingReason='BTU pendiente';}if(scenario==='zero'){r.state.final.totalCents=0;r.state.final.lines=[];r.state.receivedCents=0;r.payments=[];}if(scenario==='credit')r.state.receivedCents=45000;if(scenario==='fractional'){r.state.final.lines=[{...work('extra','Hora adicional',4500),quantityMillis:1500,totalCents:6750}];r.state.final.totalCents=6750;}return r;})()});

  await run('lease-fence-discards-stale-prefetch-and-preserves-expired-draft',async page=>{
   await page.clock.install();
   await page.waitForFunction(()=>window.__reads.length===1);await loaded(page);
   await page.evaluate(()=>{window.__holdReads=true;window.__leaseVersion=2;});
   await page.clock.fastForward(31000);await tab(page,'Importes y pagos').click();await page.waitForFunction(()=>window.__reads.length===2&&window.__leaseCalls?.length>0);
   assert.equal(await page.getByRole('button',{name:'Registrar pago',exact:true}).isDisabled(),true);
   await page.evaluate(()=>{window.__record.state.version=2;window.__release[1]();});
   await page.waitForFunction(()=>window.__reads.length===3);
   assert.equal(await page.getByRole('button',{name:'Registrar pago',exact:true}).isDisabled(),true);
   await page.evaluate(()=>{window.__holdReads=false;window.__release[2]();});
   await page.getByLabel('Monto recibido (Afl.)',{exact:true}).fill('42');
   await tab(page,'Resumen').click();await page.evaluate(()=>{Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});window.__record.state.version=3;window.__leaseVersion=3;});await page.clock.fastForward(91000);await page.evaluate(()=>Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'}));await tab(page,'Importes y pagos').click();await page.getByRole('button',{name:'Recuperar acceso de edición',exact:true}).click();
   await page.getByRole('alert').filter({hasText:'Los importes cambiaron'}).waitFor();
   assert.equal(await page.getByLabel('Monto recibido (Afl.)',{exact:true}).inputValue(),'42');
   assert.equal(await page.getByRole('button',{name:'Registrar pago',exact:true}).isDisabled(),true);assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  });
  await run('lease-other-operator-read-only-and-recovery-preserves-draft',async page=>{
   await openFinance(page);await page.getByText(/Scarlet de prueba está editando/).waitFor();
   assert.equal(await page.getByRole('button',{name:'Editar trabajos',exact:true}).isDisabled(),true);
   assert.equal(await page.getByRole('button',{name:'Registrar pago',exact:true}).isDisabled(),true);
   await page.evaluate(()=>window.__leaseOther=false);await page.getByRole('button',{name:'Recuperar acceso de edición'}).click();
   await page.getByRole('button',{name:'Editar trabajos',exact:true}).click();await page.getByLabel('Descripción 1',{exact:true}).fill('Borrador que se conserva');
   await tab(page,'Resumen').click();await page.evaluate(()=>{window.__leaseOther=true;window.dispatchEvent(new Event('focus'));});await tab(page,'Importes y pagos').click();
   await page.getByText(/Scarlet de prueba está editando/).waitFor();assert.equal(await page.getByLabel('Descripción 1',{exact:true}).inputValue(),'Borrador que se conserva');assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:premium,__leaseOther:true});
  await run('lease-unknown-acquire-retries-same-session-and-invalid-expiry-blocks',async page=>{
   await openFinance(page);await page.getByText('Synthetic lease unavailable',{exact:true}).waitFor();
   const original=await page.evaluate(()=>window.__leaseCalls.find(c=>c.action==='acquire_appointment_charge_edit').data.editSessionId);
   await page.evaluate(()=>{window.__leaseError=false;window.__badExpiry=true;});await page.getByRole('button',{name:'Recuperar acceso de edición'}).click();
   await page.getByText('El servidor no confirmó el vencimiento del acceso de edición.',{exact:true}).waitFor();assert.equal(await page.getByRole('button',{name:'Editar trabajos',exact:true}).isDisabled(),true);
   await page.evaluate(()=>window.__badExpiry=false);await page.getByRole('button',{name:'Recuperar acceso de edición'}).click();await page.getByText('Edición reservada para ti en esta cita.',{exact:true}).waitFor();
   assert.equal(await page.evaluate(id=>window.__leaseCalls.filter(c=>c.action==='acquire_appointment_charge_edit').every(c=>c.data.editSessionId===id),original),true);assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:premium,__leaseError:true});
  await run('lease-late-acquire-after-closing-dialog-releases-its-own-session',async page=>{
   await openFinance(page);await page.waitForFunction(()=>!!window.__leaseRelease);
   await tab(page,'Resumen').click();await page.getByRole('button',{name:'Cerrar cita',exact:true}).click();await page.evaluate(()=>window.__leaseRelease());
   await page.waitForFunction(()=>window.__leaseCalls.some(c=>c.action==='release_appointment_charge_edit'));
   const calls=await page.evaluate(()=>window.__leaseCalls);assert.equal(calls[0].data.editSessionId,calls.at(-1).data.editSessionId);assert.equal(calls.at(-1).data.editToken,'synthetic-lease');assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:premium,__leaseHold:true});
  await run('tab-session-catalog-query-survives-hidden-resize',async page=>{
   await openFinance(page);const search=page.getByLabel('Añadir servicio o producto',{exact:true});await search.fill('DEEP-DEMO');await page.getByRole('button',{name:'Seleccionar Deep cleaning · DEEP-DEMO',exact:true}).waitFor();
   const before=await page.evaluate(()=>window.__catalogReads);await tab(page,'Historial').click();await page.setViewportSize({width:390,height:844});await tab(page,'Importes y pagos').click();
   assert.equal(await search.inputValue(),'DEEP-DEMO');assert.equal(await search.getAttribute('aria-expanded'),'false');await search.click();
   const popup=await page.getByRole('region',{name:'Buscar en catálogo 0',exact:true}).boundingBox();assert.ok(popup.y>=0&&popup.y+popup.height<=844,'Reopened popup fits the current visible viewport');
   await page.getByRole('button',{name:'Seleccionar Deep cleaning · DEEP-DEMO',exact:true}).click();await page.getByLabel('Descripción 1',{exact:true}).waitFor();assert.equal(await page.getByLabel('Descripción 1',{exact:true}).inputValue(),'Limpieza profunda con desmontaje del equipo');assert.equal(await page.evaluate(()=>window.__catalogReads),before);assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__catalogItems:catalogItems});
  await run('tab-session-payment-draft-and-permission-revocation',async page=>{
   await openFinance(page);await page.getByLabel('Monto recibido (Afl.)',{exact:true}).fill('42');await page.getByRole('button',{name:'Transferencia',exact:true}).click();await page.getByLabel('Referencia / comprobante',{exact:false}).fill('KEPT-42');
   const before=await page.evaluate(()=>({reads:window.__reads.length,acquires:window.__leaseCalls.filter(c=>c.action==='acquire_appointment_charge_edit').length}));
   for(const name of ['Resumen','Historial','Resumen','Importes y pagos'])await tab(page,name).click();
   assert.equal(await page.getByLabel('Monto recibido (Afl.)',{exact:true}).inputValue(),'42');assert.equal(await page.getByLabel('Referencia / comprobante',{exact:false}).inputValue(),'KEPT-42');assert.equal(await page.getByRole('button',{name:'Registrar pago',exact:true}).isEnabled(),true);
   assert.deepEqual(await page.evaluate(()=>({reads:window.__reads.length,acquires:window.__leaseCalls.filter(c=>c.action==='acquire_appointment_charge_edit').length})),before);
   await tab(page,'Historial').click();await page.evaluate(()=>window.__setCanManage(false));await page.waitForFunction(()=>window.__leaseCalls.some(c=>c.action==='release_appointment_charge_edit'));
   await tab(page,'Importes y pagos').click();assert.equal(await page.getByLabel('Monto recibido (Afl.)',{exact:true}).inputValue(),'42');assert.equal(await page.getByRole('button',{name:'Registrar pago',exact:true}).isDisabled(),true);assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:premium,__fenceAcquires:true});
  await run('tab-session-late-acquire-retained-until-close',async page=>{
   await openFinance(page);await page.waitForFunction(()=>!!window.__leaseRelease);await tab(page,'Historial').click();await page.evaluate(()=>window.__leaseRelease());
   await tab(page,'Importes y pagos').click();await page.getByText('Edición reservada para ti en esta cita.',{exact:true}).waitFor();
   assert.equal(await page.evaluate(()=>window.__leaseCalls.length),1);await tab(page,'Resumen').click();await page.getByRole('button',{name:'Cerrar cita',exact:true}).click();await page.waitForFunction(()=>window.__leaseCalls.length===2);
   const calls=await page.evaluate(()=>window.__leaseCalls);assert.equal(calls[1].action,'release_appointment_charge_edit');assert.equal(calls[0].data.editSessionId,calls[1].data.editSessionId);assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:premium,__leaseHold:true,__fenceAcquires:true});
  for(const originTab of ['Resumen','Historial'])await run('tab-session-stale-pristine-data-still-refreshes-'+originTab,async page=>{
   await openFinance(page);await page.getByText('Edición reservada para ti en esta cita.',{exact:true}).waitFor();await tab(page,originTab).click();
   await page.evaluate(()=>{window.__offset+=31000;window.__record.state.receivedCents=21000;window.__holdReads=true;});await tab(page,'Importes y pagos').click();await page.waitForFunction(()=>window.__reads.length===2);
   // The transport records the call before React commits its pending state. Keep the response held while checking that state.
   await page.locator('[data-charge-stage][aria-busy="true"]').waitFor();
   assert.match(await finance(page).innerText(),/Afl. 200.00/);assert.equal(await page.getByLabel('Monto recibido (Afl.)',{exact:true}).isDisabled(),true);assert.equal(await page.getByRole('button',{name:'Cerrar cita',exact:true}).isEnabled(),true);
   await page.evaluate(()=>{window.__holdReads=false;window.__release[1]();});await loaded(page);assert.match(await finance(page).innerText(),/Afl. 210.00/);assert.equal(await page.evaluate(()=>window.__leaseCalls.filter(c=>c.action==='acquire_appointment_charge_edit').length),1);assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:premium});
  await run('lease-hidden-focus-resumes-renewal-and-expiry-keeps-draft',async page=>{
   await page.clock.install();await openFinance(page);await page.getByRole('button',{name:'Editar trabajos',exact:true}).click();await page.getByLabel('Descripción 1',{exact:true}).fill('Conservar al vencer');
   await page.evaluate(()=>Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>window.__visibility||'visible'}));
   await page.evaluate(()=>window.__visibility='hidden');await page.clock.fastForward(26000);
   assert.equal(await page.evaluate(()=>window.__leaseCalls.filter(c=>c.action==='renew_appointment_charge_edit').length),0);
   await page.evaluate(()=>{window.__visibility='visible';document.dispatchEvent(new Event('visibilitychange'));});
   await page.waitForFunction(()=>window.__leaseCalls.filter(c=>c.action==='renew_appointment_charge_edit').length===1);
   await page.clock.fastForward(26000);await page.waitForFunction(()=>window.__leaseCalls.filter(c=>c.action==='renew_appointment_charge_edit').length===2);
   await page.evaluate(()=>window.__visibility='hidden');await page.clock.fastForward(91000);await page.getByText(/La sesión de edición venció. Tu borrador se conserva/).waitFor();
   assert.equal(await page.getByLabel('Descripción 1',{exact:true}).inputValue(),'Conservar al vencer');assert.equal(await page.getByLabel('Descripción 1',{exact:true}).isDisabled(),true);assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:premium});
  const search=page=>page.getByLabel('Añadir servicio o producto',{exact:true});
  const plus=page=>page.getByRole('button',{name:'Añadir',exact:true});
  for(const viewport of [desktop,{width:390,height:844}])await run('catalog-search-no-mutations-'+viewport.width,async page=>{
   await openFinance(page);await page.getByRole('button',{name:'Editar trabajos',exact:true}).click();await plus(page).click();
   await page.getByRole('button',{name:'Seleccionar Deep cleaning · DEEP-DEMO',exact:true}).waitFor();await search(page).fill('desmontaje profunda');assert.equal(await page.getByRole('button',{name:'Seleccionar Deep cleaning · DEEP-DEMO',exact:true}).count(),1);
   const catalogReads=await page.evaluate(()=>window.__catalogReads);await search(page).fill('R410A aplicacion');await page.getByRole('button',{name:'Productos',exact:true}).click();assert.equal(await page.getByRole('button',{name:'Seleccionar Refrigerante de prueba · R410A-DEMO',exact:true}).count(),1);assert.equal(await page.getByRole('button',{name:'Seleccionar Refrigerante de prueba · R32-DEMO',exact:true}).count(),0);
   assert.equal(await page.getByLabel('Concepto 1',{exact:true}).textContent(),'Standard service');await page.getByLabel('Precio unitario 1',{exact:true}).filter({hasText:'Afl. 125.00'}).waitFor();assert.deepEqual(await page.evaluate(()=>window.__writes),[]);assert.equal(await page.evaluate(()=>window.__catalogReads),catalogReads);
   await page.screenshot({path:path.join(artifacts,'catalog-search-'+viewport.width+'.png'),fullPage:true});await page.getByRole('button',{name:'Seleccionar Refrigerante de prueba · R410A-DEMO',exact:true}).click();
   assert.equal(await page.getByLabel('Concepto 4',{exact:true}).textContent(),'Refrigerante de prueba');assert.equal(await page.getByLabel('Concepto 1',{exact:true}).textContent(),'Standard service');assert.equal(await page.locator('input[aria-label^="Precio unitario"],input[aria-label^="BTU"],select[aria-label^="Servicio realizado"]').count(),0);
   await page.getByLabel('Precio unitario 4',{exact:true}).filter({hasText:'Afl. 55.00'}).waitFor();assert.equal(await search(page).inputValue(),'');assert.equal(await search(page).evaluate(node=>node===document.activeElement),true);
   const positions=await page.evaluate(()=>({list:document.querySelector('[aria-label="Lista de trabajos y detalles"]').getBoundingClientRect().bottom,search:document.querySelector('[aria-label="Añadir servicio o producto"]').getBoundingClientRect().top}));assert.ok(positions.search>positions.list,'Next search stays below the scrollable selected-lines viewport');
   await plus(page).click();await search(page).press('Escape');assert.equal(await page.getByRole('dialog').count(),1);assert.equal(await search(page).getAttribute('aria-expanded'),'false');assert.equal(await search(page).evaluate(node=>node===document.activeElement),true);assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+2),false);
   await page.screenshot({path:path.join(artifacts,'catalog-lines-'+viewport.width+'.png'),fullPage:true});
  },{__record:premium,__catalogItems:catalogItems},viewport);
  await run('catalog-error-retry-and-missing-saved-item',async page=>{
   await openFinance(page);await page.getByRole('button',{name:'Editar trabajos',exact:true}).click();await plus(page).click();await page.getByRole('button',{name:'Reintentar catálogo',exact:true}).waitFor();await page.getByLabel('Precio unitario 1',{exact:true}).filter({hasText:'Afl. 125.00'}).waitFor();await page.evaluate(()=>window.__catalogError=false);await page.getByRole('button',{name:'Reintentar catálogo',exact:true}).click();await page.getByRole('button',{name:'Seleccionar Deep cleaning · DEEP-DEMO',exact:true}).waitFor();
   assert.equal(await page.getByLabel('Concepto 1',{exact:true}).textContent(),'Standard service');assert.equal(await page.getByLabel('Precio unitario 1',{exact:true}).textContent(),'Afl. 125.00');assert.equal(await page.evaluate(()=>window.__lastQuoteInput.lines[0].serviceId),'retired');assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:(()=>{const r=structuredClone(premium);r.state.final.lines[0].serviceId='retired';return r;})(),__catalogItems:catalogItems,__catalogError:true});
  await run('catalog-old-response-empty-and-refresh-lock',async page=>{
   await openFinance(page);await page.getByRole('button',{name:'Editar trabajos',exact:true}).click();await plus(page).click();await page.getByRole('button',{name:'Seleccionar Legacy item',exact:true}).waitFor();assert.equal(await page.getByRole('button',{name:'Productos',exact:true}).count(),0);await search(page).fill('nothing');await page.getByText('No hay coincidencias. Prueba otro nombre o código.').waitFor();await page.getByLabel('Precio unitario 1',{exact:true}).filter({hasText:'Afl. 125.00'}).waitFor();
   await page.evaluate(()=>window.__holdReads=true);await page.getByRole('button',{name:'Actualizar importes',exact:true}).click();await page.waitForFunction(()=>window.__reads.length===2);assert.equal(await search(page).isDisabled(),true);assert.equal(await plus(page).isDisabled(),true);await page.evaluate(()=>window.__release[1]());await loaded(page);assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:premium,__catalogItems:[{id:'legacy',name:'Legacy item'}]});
  await run('catalog-refresh-new-product-retains-draft',async page=>{
   await openFinance(page);await page.getByRole('button',{name:'Editar trabajos',exact:true}).click();await page.getByLabel('Cantidad 1',{exact:true}).fill('2');await page.getByLabel('Descripción 1',{exact:true}).fill('Alcance que no debe perderse');await plus(page).click();await page.getByRole('button',{name:'Seleccionar Deep cleaning · DEEP-DEMO',exact:true}).waitFor();await page.evaluate(()=>window.__catalogItems.push({id:'new-product',name:'Producto recién creado',itemType:'Producto',sku:'NEW'}));await page.getByRole('button',{name:'Actualizar catálogo',exact:true}).click();await page.getByRole('button',{name:'Seleccionar Producto recién creado · NEW',exact:true}).waitFor();assert.equal(await page.getByLabel('Cantidad 1',{exact:true}).inputValue(),'2');assert.equal(await page.getByLabel('Descripción 1',{exact:true}).inputValue(),'Alcance que no debe perderse');assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:premium,__catalogItems:catalogItems});
  await run('catalog-failure-keeps-unpriced-without-manual-override',async page=>{
   await openFinance(page);await page.getByRole('button',{name:'Editar trabajos',exact:true}).click();await plus(page).click();await page.getByRole('button',{name:'Reintentar catálogo',exact:true}).waitFor();assert.equal(await page.getByLabel('Concepto 1',{exact:true}).textContent(),'Standard service');assert.equal(await page.locator('input[aria-label^="Precio unitario"],input[aria-label^="BTU"]').count(),0);await page.getByLabel('Precio unitario 1',{exact:true}).filter({hasText:'Por confirmar'}).waitFor();assert.equal(await page.getByRole('button',{name:'Confirmar monto final',exact:true}).isDisabled(),true);assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:(()=>{const r=structuredClone(premium);Object.assign(r.state.final.lines[0],{serviceId:'unpriced',unitCents:null,totalCents:null});return r;})(),__catalogError:true});
  await run('catalog-empty-does-not-invent-generic-services',async page=>{
   await openFinance(page);await plus(page).click();await page.getByText('Todavía no hay productos o servicios activos.').waitFor();assert.equal(await page.getByRole('button',{name:/^Seleccionar /}).count(),0);assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__catalogItems:[]});
  await run('catalog-1000-items-bounded-local-search',async page=>{
   await openFinance(page);const editorStart=await page.evaluate(()=>performance.now());await page.getByRole('button',{name:'Editar trabajos',exact:true}).click();await page.getByLabel('Concepto 60',{exact:true}).waitFor();
   assert.equal(await search(page).isDisabled(),true);assert.equal(await plus(page).isDisabled(),true);
   await page.getByRole('button',{name:'Eliminar concepto 60',exact:true}).click();await plus(page).click();await page.getByText('1000 resultados · Mostrando los primeros 40; precisa la búsqueda',{exact:true}).waitFor();
   const editorReadyMs=await page.evaluate(start=>performance.now()-start,editorStart);const panel=page.getByRole('region',{name:'Buscar en catálogo 0',exact:true});assert.equal(await panel.getByRole('button',{name:/^Seleccionar /}).count(),40);
   await page.getByLabel('Precio unitario 1',{exact:true}).filter({hasText:'Afl. 125.00'}).waitFor();
   // Removing row 60 schedules a legitimate quote. Its retained price may render
   // before validation finishes; measure search only after that prior edit settles.
   await page.waitForFunction(()=>window.__lastQuoteInput?.lines.length===59&&!document.querySelector('[data-charge-stage]')?.textContent.includes('Validando tarifas…'));
   const before=await page.evaluate(()=>({catalog:window.__catalogReads,charge:window.__reads.length,quote:window.__quoteReads,writes:window.__writes.length,resources:performance.getEntriesByType('resource').length}));
   await page.evaluate(()=>{window.__searchFrames=[];document.addEventListener('input',event=>{if(event.target.getAttribute('aria-label')!=='Añadir servicio o producto')return;const started=performance.now();requestAnimationFrame(()=>requestAnimationFrame(()=>window.__searchFrames.push(performance.now()-started)));},true);});
   const queries=['sku-perf-0999','sku-perf-0000','aplicacion categoria','missing-perf-result',''];
   for(let sample=0;sample<15;sample++){const query=queries[sample%queries.length];await search(page).fill(query);await page.waitForFunction(count=>window.__searchFrames.length===count,sample+1);assert.equal(await panel.getByRole('button',{name:/^Seleccionar /}).count(),query.startsWith('sku-')?1:query.startsWith('missing')?0:40);}
   const after=await page.evaluate(()=>({catalog:window.__catalogReads,charge:window.__reads.length,quote:window.__quoteReads,writes:window.__writes.length,resources:performance.getEntriesByType('resource').length}));assert.deepEqual(after,before,'Typing must not read the authority, quote, fetch, or write');assert.equal(after.writes,0);
   await panel.getByRole('button',{name:/^Seleccionar /}).first().click();await page.getByLabel('Concepto 60',{exact:true}).waitFor();assert.equal(await search(page).isDisabled(),true);assert.equal(await plus(page).isDisabled(),true);
   const samples=await page.evaluate(()=>window.__searchFrames),sorted=[...samples].sort((a,b)=>a-b);const metrics={name:'catalog-1000-synthetic-performance',catalogItems:1000,chargeLines:59,maximumLinesVerified:60,renderedResultsLimit:40,payloadBytes:Buffer.byteLength(JSON.stringify({success:true,services:largeCatalog})),editorReadyMs,inputToTwoAnimationFramesMs:{samples:samples.length,median:sorted[Math.floor(sorted.length/2)],p95:sorted[Math.ceil(sorted.length*.95)-1],max:sorted.at(-1)},authorityRequestsWhileTyping:0,networkRequestsWhileTyping:0,productionWrites:0};results.push(metrics);console.log(JSON.stringify(metrics));
  },{__record:largeRecord,__catalogItems:largeCatalog});
  const compactRecord=(()=>{const r=structuredClone(premium);r.state.originalEstimate=null;r.state.estimate=null;r.state.final={...quote,totalCents:37500,knownTotalCents:37500,lines:[{...work('actual','Servicio estándar de prueba',12500,12000),quantity:3,quantityMillis:3000,totalCents:37500}]};r.state.receivedCents=25000;r.state.paymentCount=1;r.payments=[{...premium.payments[0],amountCents:25000}];r.candidateEvidence={fingerprint:'empty',records:[]};return r;})();
  await run('invoice-performance-known-quantity',async page=>{
   await openFinance(page);await page.getByRole('button',{name:'Editar trabajos',exact:true}).click();
   await page.getByLabel('Precio unitario 1',{exact:true}).filter({hasText:'Afl. 125.00'}).waitFor();
   await page.evaluate(()=>window.__quoteDelay=1200);
   const before=await page.evaluate(()=>({at:performance.now(),reads:window.__quoteReads}));
   await page.getByLabel('Cantidad 1',{exact:true}).fill('4');
   const masked=await page.getByLabel('Precio unitario 1',{exact:true}).textContent();
   await page.getByLabel('Importe 1',{exact:true}).filter({hasText:'Afl. 500.00'}).waitFor();
   const ms=await page.evaluate(t=>performance.now()-t,before.at);
   assert.equal(await page.getByRole('button',{name:'Confirmar monto final',exact:true}).isDisabled(),true);
   if(!baselinePerformance){assert.notEqual(masked,'Consultando…');assert.ok(ms<500,'Known price quantity updates must not wait for the server: '+ms);}
   const metric={name:'invoice-quantity-latency',mode:baselinePerformance?'before':'after',serverDelayMs:1200,visibleAmountMs:ms,unitPriceImmediately:masked};results.push(metric);console.log(JSON.stringify(metric));
   assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:compactRecord});
  await run('invoice-performance-add-repeat-delete-and-coalesce',async page=>{
   await openFinance(page);await selectActualService(page);
   await page.getByLabel('Precio unitario 1',{exact:true}).filter({hasText:'Afl. 55.00'}).waitFor();
   const before=await page.evaluate(()=>{window.__quoteDelay=1200;return {quotes:window.__quoteReads,reads:window.__reads.length,catalog:window.__catalogReads};});
   const start=await page.evaluate(()=>performance.now());await selectActualService(page);
   assert.equal(await page.getByLabel('Precio unitario 1',{exact:true}).textContent(),'Afl. 55.00');
   await page.getByLabel('Importe 2',{exact:true}).filter({hasText:'Afl. 55.00'}).waitFor();
   const repeatMs=await page.evaluate(t=>performance.now()-t,start);assert.ok(repeatMs<600,'Repeat selection should not wait for the 1200ms server');
   await page.getByLabel('Cantidad 2',{exact:true}).fill('2');
   assert.equal(await page.getByLabel('Importe 2',{exact:true}).textContent(),'Afl. 110.00');
   await page.getByLabel('Eliminar concepto 1',{exact:true}).click();
   assert.equal(await page.getByLabel('Importe 1',{exact:true}).textContent(),'Afl. 110.00');
   assert.equal(await page.getByLabel('Precio unitario 1',{exact:true}).textContent(),'Afl. 55.00');
   await page.getByLabel('Revisé los trabajos realizados',{exact:false}).check();
   const settled=await page.evaluate(()=>window.__quoteReads);
   // One burst of edits coalesces into one full validation. It does not reload the visit/catalog.
   await page.getByLabel('Cantidad 1',{exact:true}).fill('3');await page.getByLabel('Cantidad 1',{exact:true}).fill('4');await page.getByLabel('Cantidad 1',{exact:true}).fill('5');
   assert.equal(await page.getByLabel('Importe 1',{exact:true}).textContent(),'Afl. 275.00');
   assert.equal(await page.getByRole('button',{name:'Confirmar monto final',exact:true}).isDisabled(),true);
   await page.getByLabel('Revisé los trabajos realizados',{exact:false}).check();
   assert.equal(await page.evaluate(()=>window.__quoteReads),settled+1);
   const after=await page.evaluate(()=>({reads:window.__reads.length,catalog:window.__catalogReads,writes:window.__writes}));
   assert.equal(after.reads,before.reads);assert.equal(after.catalog,before.catalog);assert.deepEqual(after.writes,[]);
   results.push({name:'invoice-repeat-latency',serverDelayMs:1200,visibleAmountMs:repeatMs,fullVisitReloads:0,catalogReloads:0,quoteRequestsPerThreeRapidEdits:1});
   await page.screenshot({path:path.join(artifacts,'instant-invoice-preview.png'),fullPage:true});
  },{__record:{...premium,state:{...premium.state,final:null,estimate:null}},__catalogItems:catalogItems});
  await run('invoice-performance-unknown-line-and-error-isolation',async page=>{
   await openFinance(page);await selectActualService(page);
   await page.getByLabel('Precio unitario 1',{exact:true}).filter({hasText:'Afl. 55.00'}).waitFor();
   await page.evaluate(()=>window.__quoteDelay=900);
   await page.getByLabel('Añadir servicio o producto',{exact:true}).fill('R410A-DEMO');await page.getByRole('button',{name:'Seleccionar Refrigerante de prueba · R410A-DEMO',exact:true}).click();
   assert.equal(await page.getByLabel('Precio unitario 1',{exact:true}).textContent(),'Afl. 55.00');
   assert.equal(await page.getByLabel('Precio unitario 2',{exact:true}).textContent(),'Consultando…');
   await page.getByText('TOTAL DE TRABAJOS',{exact:true}).locator('..').getByText('Por confirmar',{exact:true}).waitFor();
   await page.getByLabel('Revisé los trabajos realizados',{exact:false}).check();
   await page.evaluate(()=>{window.__quoteError=true;window.__quoteDelay=0;});
   await page.getByLabel('Cantidad 1',{exact:true}).fill('2');await page.getByRole('alert').filter({hasText:'Synthetic quote failure'}).waitFor();
   await page.getByText('TOTAL DE TRABAJOS',{exact:true}).locator('..').getByText('Por confirmar',{exact:true}).waitFor();
   await page.evaluate(()=>{window.__quoteError=false;window.__quoteDelay=900;});await page.getByLabel('Cantidad 1',{exact:true}).fill('3');
   assert.equal(await page.getByLabel('Precio unitario 1',{exact:true}).textContent(),'Consultando…','A failed validation clears all provisional prices');
   assert.equal(await page.getByRole('button',{name:'Confirmar monto final',exact:true}).isDisabled(),true);assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:{...premium,state:{...premium.state,final:null,estimate:null}},__catalogItems:catalogItems});
  await run('invoice-performance-late-response-never-authorizes-current-draft',async page=>{
   await openFinance(page);await selectActualService(page);await page.getByLabel('Precio unitario 1',{exact:true}).filter({hasText:'Afl. 55.00'}).waitFor();
   await page.evaluate(()=>window.__holdQuotes=true);
   await page.getByLabel('Cantidad 1',{exact:true}).fill('2');await page.waitForFunction(()=>window.__quoteReleases?.length===1);
   await page.evaluate(()=>window.__unitCents=6000);await page.getByLabel('Cantidad 1',{exact:true}).fill('3');await page.waitForFunction(()=>window.__quoteReleases?.length===2);
   assert.equal(await page.getByLabel('Importe 1',{exact:true}).textContent(),'Afl. 165.00');
   await page.evaluate(()=>window.__quoteReleases[1]());await page.getByLabel('Revisé los trabajos realizados',{exact:false}).check();
   assert.equal(await page.getByLabel('Importe 1',{exact:true}).textContent(),'Afl. 180.00','Canonical tariff replaces preview before acknowledgment');
   await page.evaluate(()=>window.__quoteReleases[0]());await page.waitForTimeout(100);
   assert.equal(await page.getByLabel('Importe 1',{exact:true}).textContent(),'Afl. 180.00');
   assert.equal(await page.getByRole('button',{name:'Confirmar monto final',exact:true}).isEnabled(),true);
   await page.getByLabel('Cantidad 1',{exact:true}).fill('2');assert.equal(await page.getByRole('button',{name:'Confirmar monto final',exact:true}).isDisabled(),true);
   assert.equal(await page.getByLabel('Revisé los trabajos realizados',{exact:false}).isChecked(),false);
   await page.getByRole('button',{name:'Actualizar importes',exact:true}).click();
   assert.equal(await page.getByLabel('Precio unitario 1',{exact:true}).textContent(),'Consultando…','Explicit refresh invalidates cached tariffs');
   assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:{...premium,state:{...premium.state,final:null,estimate:null}},__catalogItems:catalogItems});
  await run('draft-balance-independent-and-stale-quote-fails-closed',async page=>{
   await openFinance(page);await page.getByRole('button',{name:'Editar trabajos',exact:true}).click();
   const metric=page.getByText('SALDO ESTIMADO',{exact:true}).locator('..');
   await metric.getByText('Afl. 125.00',{exact:true}).waitFor();assert.match(await metric.innerText(),/Según este borrador/);
   await page.getByLabel('Descripción 1',{exact:true}).fill('Confirmación de prueba');await page.getByLabel('Revisé los trabajos realizados',{exact:false}).check();
   await page.evaluate(()=>window.__quoteDelay=600);await page.getByLabel('Cantidad 1',{exact:true}).fill('4');
   await metric.getByText('Afl. 250.00',{exact:true}).waitFor();assert.equal(await page.getByRole('button',{name:'Confirmar monto final',exact:true}).isDisabled(),true);
   await page.getByLabel('Cantidad 1',{exact:true}).fill('2');await metric.getByText('Afl. 0.00',{exact:true}).waitFor();
   assert.doesNotMatch(await finance(page).innerText(),/✓ Pagado/,'A zero draft balance is not a paid confirmed amount');
   await page.evaluate(()=>{window.__quoteDelay=0;window.__quoteError=true;});await page.getByLabel('Cantidad 1',{exact:true}).fill('3');await page.getByRole('alert').filter({hasText:'Synthetic quote failure'}).waitFor();await metric.getByText('Por confirmar',{exact:true}).waitFor();assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:compactRecord});
  for(const viewport of [{width:1600,height:900},{width:1366,height:768}])await run('compact-scroll-search-footer-'+viewport.width,async page=>{
   await openFinance(page);await page.getByRole('button',{name:'Editar trabajos',exact:true}).click();await page.getByLabel('Precio unitario 8',{exact:true}).filter({hasText:'Afl. 125.00'}).waitFor();
   const dimensions=await page.evaluate(()=>{const box=node=>{const b=node.getBoundingClientRect();return {top:b.top,bottom:b.bottom,width:b.width,height:b.height}};const list=document.querySelector('[aria-label="Lista de trabajos y detalles"]');return {list:box(list),scrollable:list.scrollHeight>list.clientHeight,search:box(document.querySelector('[aria-label="Añadir servicio o producto"]')),confirm:box(document.querySelector('[aria-label="Confirmar monto final"]')),dialog:box(document.querySelector('[role="dialog"]')),kpis:[...document.querySelectorAll('[class*="metrics"]>div')].map(box)};});
   assert.ok(dimensions.scrollable);assert.ok(dimensions.search.top>dimensions.list.bottom);assert.ok(dimensions.search.bottom<dimensions.confirm.top);assert.ok(dimensions.confirm.bottom<=viewport.height);assert.ok(dimensions.dialog.width>=viewport.width-60);assert.ok(dimensions.kpis.every(k=>k.height<90));
   await plus(page).click();const panel=page.getByRole('region',{name:'Buscar en catálogo 0'});await panel.waitFor();const box=await panel.boundingBox();assert.ok(box.y>=0&&box.y+box.height<=viewport.height);await search(page).press('Escape');
   await page.screenshot({path:path.join(artifacts,'compact-eight-lines-'+viewport.width+'.png'),fullPage:true});
  },{__record:{...compactRecord,state:{...compactRecord.state,final:{...compactRecord.state.final,totalCents:100000,lines:Array.from({length:8},(_,i)=>({...work('actual-'+i,'Servicio de prueba '+(i+1),12500,12000),quantity:1}))}}},__catalogItems:catalogItems},viewport);
  await run('pdf-fresh-authorized-read-without-edit-lease',async page=>{
   await openFinance(page);await page.evaluate(()=>{window.__record.state.receivedCents=30000;window.__record.payments[0].amountCents=30000;});
   const download=page.waitForEvent('download');await page.getByRole('button',{name:'Descargar PDF',exact:true}).click();const file=await download;await file.saveAs(path.join(artifacts,'fresh-confirmed.pdf'));
   const source=fs.readFileSync(path.join(artifacts,'fresh-confirmed.pdf'),'utf8');assert.match(source,/Afl\. 75.00/);assert.match(source,/Afl\. 300.00/);assert.doesNotMatch(source,/Afl\. 125.00.*Saldo/);
   assert.equal(await reads(page),2);assert.deepEqual(await page.evaluate(()=>window.__writes),[]);assert.equal(await page.evaluate(()=>window.__leaseCalls?.length||0),0);
  },{__record:compactRecord,__canManage:false});
  await run('pdf-fresh-blocker-is-visible-and-never-downloads',async page=>{
   await openFinance(page);let downloads=0;page.on('download',()=>downloads++);await page.evaluate(()=>window.__record.blocker='Synthetic changed financial source');await page.getByRole('button',{name:'Descargar PDF',exact:true}).click();await page.getByRole('alert').filter({hasText:'pagos conciliados'}).waitFor();assert.equal(downloads,0);assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:compactRecord});
  await run('pdf-loading-does-not-block-close-and-discards-late-result',async page=>{
   await openFinance(page);let downloads=0;page.on('download',()=>downloads++);await page.evaluate(()=>window.__holdReads=true);await page.getByRole('button',{name:'Descargar PDF',exact:true}).click();await page.waitForFunction(()=>window.__reads.length===2);assert.equal(await page.getByRole('button',{name:'Preparando PDF…',exact:true}).isDisabled(),true);await page.getByRole('button',{name:'Cerrar cita',exact:true}).click();await page.getByText('Cita cerrada').waitFor();await page.evaluate(()=>window.__release[1]());await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));assert.equal(downloads,0);assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:compactRecord});

  for(const closeMethod of ['button','escape','overlay'])await run('draft-close-reopen-'+closeMethod,async page=>{
   await openFinance(page);await page.getByRole('button',{name:'Editar trabajos',exact:true}).click();await page.getByLabel('Cantidad 1',{exact:true}).fill('3');await page.getByLabel('Descripción 1',{exact:true}).fill('Nota pendiente conservada');await page.getByText(/Borrador conservado en esta pestaña/).waitFor();
   assert.equal(await page.evaluate(()=>{const event=new Event('beforeunload',{cancelable:true});window.dispatchEvent(event);return event.defaultPrevented;}),true);
   if(closeMethod==='button')await page.getByRole('button',{name:'Cerrar cita',exact:true}).click();else if(closeMethod==='escape')await page.getByLabel('Cantidad 1',{exact:true}).press('Escape');else await page.getByRole('presentation').click({position:{x:2,y:2}});
   await page.getByText('Cita cerrada',{exact:true}).waitFor();await page.evaluate(()=>window.__open());await openFinance(page);await page.getByLabel('Cantidad 1',{exact:true}).waitFor();assert.equal(await page.getByLabel('Cantidad 1',{exact:true}).inputValue(),'3');assert.equal(await page.getByLabel('Descripción 1',{exact:true}).inputValue(),'Nota pendiente conservada');assert.equal(await page.getByLabel('Revisé los trabajos realizados',{exact:false}).isChecked(),false);assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:premium});
  await run('draft-user-and-appointment-isolation',async page=>{
   await openFinance(page);await page.getByRole('button',{name:'Editar trabajos',exact:true}).click();await page.getByLabel('Cantidad 1',{exact:true}).fill('3');await page.getByText(/Borrador conservado en esta pestaña/).waitFor();
   await page.evaluate(()=>window.__userId('another-user'));await openFinance(page);assert.equal(await page.getByLabel('Cantidad 1',{exact:true}).count(),0);
   await page.evaluate(()=>window.__userId('synthetic-office'));await openFinance(page);await page.getByLabel('Cantidad 1',{exact:true}).waitFor();assert.equal(await page.getByLabel('Cantidad 1',{exact:true}).inputValue(),'3');
   await page.evaluate(()=>window.__select('OTHER-APPOINTMENT'));await loaded(page);assert.equal(await page.getByLabel('Cantidad 1',{exact:true}).count(),0);
   await page.evaluate(()=>window.__select('APPOINTMENT-TEST'));await page.getByLabel('Cantidad 1',{exact:true}).waitFor();assert.equal(await page.getByLabel('Cantidad 1',{exact:true}).inputValue(),'3');assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:premium});
  await run('draft-foreign-same-total-requires-review',async page=>{
   await openFinance(page);await page.getByRole('button',{name:'Editar trabajos',exact:true}).click();await page.getByLabel('Cantidad 1',{exact:true}).fill('3');await page.getByRole('button',{name:'Cerrar cita',exact:true}).click();
   await page.evaluate(()=>{window.__record.state.version++;window.__record.state.final.lines[0].serviceId='different-service';window.__open();});await openFinance(page);await page.getByText('Los datos guardados cambiaron desde este borrador.',{exact:true}).waitFor();assert.equal(await page.getByRole('button',{name:'Confirmar monto final',exact:true}).isDisabled(),true);assert.equal(await page.getByLabel('Cantidad 1',{exact:true}).inputValue(),'3');
   await page.getByLabel('Revisé los trabajos y pagos guardados',{exact:false}).check();await page.evaluate(()=>{window.__record.state.version++;window.__record.state.final.lines[0].serviceId='third-service';});await page.getByRole('button',{name:'Actualizar importes',exact:true}).click();await loaded(page);assert.equal(await page.getByLabel('Revisé los trabajos y pagos guardados',{exact:false}).isChecked(),false);assert.equal(await page.getByRole('button',{name:'Continuar con este borrador',exact:true}).isDisabled(),true);
   await page.getByLabel('Revisé los trabajos y pagos guardados',{exact:false}).check();await page.getByRole('button',{name:'Continuar con este borrador',exact:true}).click();await page.getByText('Los datos guardados cambiaron desde este borrador.',{exact:true}).waitFor({state:'hidden'});assert.equal(await page.getByLabel('Revisé los trabajos realizados',{exact:false}).isChecked(),false);assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:premium});
  await run('draft-storage-failure-close-and-payment-guard',async page=>{
   await openFinance(page);await page.evaluate(()=>Storage.prototype.setItem=function(){throw new DOMException('synthetic quota','QuotaExceededError');});await page.getByRole('button',{name:'Editar trabajos',exact:true}).click();await page.getByLabel('Cantidad 1',{exact:true}).fill('3');await page.getByRole('alert').filter({hasText:'No se pudo conservar el borrador'}).waitFor();
   await page.getByRole('button',{name:'Cerrar cita',exact:true}).click();await answerDecision(page,'cancel');assert.equal(await page.getByLabel('Cantidad 1',{exact:true}).inputValue(),'3');await page.getByRole('button',{name:'Efectivo',exact:true}).click();await page.getByLabel('Monto recibido (Afl.)',{exact:true}).fill('250');await page.getByRole('button',{name:'Registrar pago',exact:true}).click();await page.getByRole('alert').filter({hasText:'No se envió ningún cambio'}).waitFor();assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:premium});
  for(const action of ['Editar cita','Registrar resultado','Reprogramar','Cancelar cita','Confirmar reserva'])await run('draft-lifecycle-close-guard-'+action,async page=>{
   await openFinance(page);await page.getByRole('button',{name:'Efectivo',exact:true}).click();await page.getByLabel('Monto recibido (Afl.)',{exact:true}).fill('250');await tab(page,'Resumen').click();
   if(action==='Cancelar cita'){await page.getByText('Más acciones',{exact:true}).click();await page.getByRole('button',{name:action,exact:true}).click();await page.getByRole('combobox').selectOption('Other');await page.getByRole('button',{name:'Cancel Appointment',exact:true}).click();await answerDecision(page,'cancel');}
   else if(action==='Confirmar reserva'){await page.getByRole('button',{name:action,exact:true}).click();await answerDecision(page,'cancel');}
   else {await page.getByRole('button',{name:action,exact:true}).click();await page.getByRole('button',{name:'Simular guardado del panel',exact:true}).click();await answerDecision(page,'cancel');await page.getByRole('button',{name:'Volver a resumen',exact:true}).click();}
   assert.equal(await page.getByText('Cita cerrada',{exact:true}).count(),0);assert.equal(await page.getByLabel('Monto recibido (Afl.)',{exact:true}).inputValue(),'250');assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:premium,...(action==='Confirmar reserva'?{__appointment:{status:'temporary_hold'}}:{})});
  await run('draft-corrupt-copy-not-silently-cleared',async page=>{
   await loaded(page);await page.evaluate(()=>sessionStorage.setItem('demac.erp-next.charge-recovery.v1:synthetic-office:APPOINTMENT-TEST','corrupt'));await openFinance(page);await page.getByRole('alert').filter({hasText:'No se pudo recuperar el borrador'}).waitFor();assert.equal(await page.evaluate(()=>sessionStorage.getItem('demac.erp-next.charge-recovery.v1:synthetic-office:APPOINTMENT-TEST')),'corrupt');assert.equal(await page.getByRole('button',{name:'Registrar pago',exact:true}).isDisabled(),true);
   await page.getByRole('button',{name:'Descartar copia de recuperación',exact:true}).click();await answerDecision(page,'accept');await page.getByRole('alert').filter({hasText:'No se pudo recuperar el borrador'}).waitFor({state:'hidden'});assert.deepEqual(await page.evaluate(()=>window.__writes),[]);
  },{__record:premium});
  fs.writeFileSync(path.join(artifacts,'results.json'),JSON.stringify({results,externalRequests:0,productionWrites:0},null,2));
 }finally{await browser.close();await new Promise(resolve=>server.close(resolve));fs.rmSync(output,{recursive:true,force:true});}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
