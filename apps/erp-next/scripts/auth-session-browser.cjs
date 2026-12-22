// Fault-injection/component regression, not a hosted preview or Firebase backend UAT.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const tools = process.env.FIELD_PORTAL_TEST_TOOLS;
if (!tools) throw new Error('FIELD_PORTAL_TEST_TOOLS must point to the isolated test installation.');
const esbuild = require(path.join(tools,'node_modules/esbuild'));
const {chromium, webkit} = require(path.join(tools,'node_modules/playwright'));
const app = path.resolve(__dirname,'..');
const output = path.resolve(process.env.AUTH_SESSION_EVIDENCE || path.join(app,'.auth-session-evidence'));
fs.mkdirSync(output,{recursive:true});
const settings = {
  NEXT_PUBLIC_DEMAC_COMMERCIAL_ENABLED:'true', NEXT_PUBLIC_ISOLATED_PREVIEW:'true', NEXT_PUBLIC_FIREBASE_API_KEY:'demo-key',
  NEXT_PUBLIC_FIREBASE_PROJECT_ID:'demo-demac-dwellings',NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN:'demo-demac-dwellings.firebaseapp.com',
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET:'demo-demac-dwellings.appspot.com',NEXT_PUBLIC_FIREBASE_APP_ID:'demo-fixture',
  NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID:'000000', NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID:'',
};
const define = Object.fromEntries(Object.entries(settings).map(([key,value])=>[`process.env.${key}`,JSON.stringify(value)]));
const common = {bundle:true,write:false,tsconfig:path.join(app,'tsconfig.json'),nodePaths:[path.join(tools,'node_modules')],define};
const moduleCode = esbuild.buildSync({...common,stdin:{contents:"export * as session from './lib/firebase/session'; export * as transport from './lib/firebase/request-error';",resolveDir:app,loader:'ts'},platform:'node',format:'cjs'}).outputFiles[0].text;
const modulePath=path.join(output,'session-module.cjs');fs.writeFileSync(modulePath,moduleCode);
const built=esbuild.buildSync({...common,entryPoints:[path.join(__dirname,'auth-session-browser.fixture.tsx')],outfile:path.join(output,'fixture.js'),jsx:'automatic',platform:'browser',format:'iife'});
const js=built.outputFiles.find(file=>file.path.endsWith('.js')).text;
const css=built.outputFiles.find(file=>file.path.endsWith('.css')).text;
const report={kind:'component and deterministic transport fault injection; not backend/public acceptance',unitCases:0,browsers:[],status:'running'};
const record=()=>fs.writeFileSync(path.join(output,'auth-session-results.json'),JSON.stringify(report,null,2));record();
let state;
const reset=()=>{state={refreshStatus:400,fieldRequests:0,profileStatus:200,profileInactive:false,role:'technician',staff:true,profiles:0,holdProfile:false,pending:[]};};reset();
const server=http.createServer(async(req,res)=>{
  if(req.url==='/fixture.js'){res.setHeader('content-type','text/javascript');return res.end(js);}
  if(req.url==='/fixture.css'){res.setHeader('content-type','text/css');return res.end(css);}
  if(req.url==='/erp-tabs-v1.js'){res.setHeader('content-type','text/javascript');return res.end(fs.readFileSync(path.join(app,'public/erp-tabs-v1.js')));}
  if(req.url==='/' || req.url==='/field/'){res.setHeader('content-type','text/html');return res.end('<html lang="es"><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"><style>body{margin:0;font:16px system-ui}main{padding:16px}output{display:block}input{display:block;max-width:95%;padding:10px}button{min-height:44px;margin:5px}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>');}
  if(req.url==='/favicon.ico'){res.statusCode=204;return res.end();}
  res.setHeader('content-type','application/json');
  const send=(status,data)=>{res.statusCode=status;res.end(JSON.stringify(data));};
  if(req.url.includes('accounts:signInWithPassword')){
    let raw='';for await(const chunk of req)raw+=chunk;const input=JSON.parse(raw);const uid=input.email.startsWith('helper')?'synthetic-helper':'synthetic-tech';
    return send(200,{localId:uid,email:input.email,idToken:`synthetic-${uid}-token`,refreshToken:`synthetic-${uid}-refresh`,expiresIn:'3600'});
  }
  if(req.url.includes('securetoken.googleapis.com'))return send(state.refreshStatus,{error:{message:state.refreshStatus===400?'INVALID_REFRESH_TOKEN':'UNAVAILABLE'}});
  if(req.url.includes('fieldOperationsAuthority')) {state.fieldRequests++;return send(500,{error:{message:'Unexpected Field API request in auth fault fixture'}});}
  if(req.url.includes('/documents/users/')){
    state.profiles++;const savedState=state;
    if(savedState.holdProfile)await new Promise(resolve=>savedState.pending.push(resolve));
    if(res.destroyed)return;
    if(savedState.profileStatus!==200)return send(savedState.profileStatus,{error:{status:savedState.profileStatus===403?'PERMISSION_DENIED':savedState.profileStatus===401?'UNAUTHENTICATED':'UNAVAILABLE'}});
    const helper=req.url.includes('synthetic-helper');
    const values={name:helper?'DEMO · Ayudante':'DEMO · Técnico',role:savedState.role,active:!savedState.profileInactive,...(savedState.staff?{staffId:helper?'DEMO-HELPER':'DEMO-TECH'}:{})};
    return send(200,{name:req.url,fields:Object.fromEntries(Object.entries(values).map(([key,value])=>[key,typeof value==='boolean'?{booleanValue:value}:{stringValue:value}]))});
  }
  return send(404,{error:{status:'NOT_FOUND'}});
});
const waitFor=async(fn)=>{for(let i=0;i<100;i++){if(fn())return;await new Promise(r=>setTimeout(r,20));}throw Error('Expected test event was not observed.');};
(async()=>{
  const {session,transport}=require(modulePath);
  report.unitCases=await require('./auth-session-acceptance.cjs')(session,transport);record();
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${server.address().port}`;
  const engines=process.env.AUTH_SESSION_ENGINES==='chromium'?[['chromium',chromium]]:[['chromium',chromium],['webkit',webkit]];
  for(const [name,engine] of engines){
    const browser=await engine.launch({headless:true,...(name==='chromium'&&process.env.FIELD_PORTAL_BROWSER_EXECUTABLE?{executablePath:process.env.FIELD_PORTAL_BROWSER_EXECUTABLE,args:['--no-sandbox']}:{})});
    const context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    const page=await context.newPage();page.setDefaultTimeout(10000);
    const outside=[],errors=[],checks=[];
    page.on('request',req=>{if(!req.url().startsWith(base+'/'))outside.push(new URL(req.url()).origin);});
    page.on('pageerror',error=>errors.push(error.message));
    const authState=()=>page.locator('[data-testid=auth-state]').innerText();
    const expected=async(uid='synthetic-tech')=>page.waitForFunction((uid)=>window.authHarness?.current?.mode==='firebase'&&window.authHarness.current.principal.userId===uid,uid);
    const locked=async()=>page.waitForFunction(()=>window.authHarness?.current?.mode==='signed_out'&&window.authHarness.current.status!=='loading');
    const saved=()=>page.evaluate(()=>window.authHarness.session.loadFirebaseWebSession());
    const login=async()=>{await page.getByRole('button',{name:'Sign in technician',exact:true}).click();await expected();};
    try{
      reset();await page.goto(base);await locked();assert.equal(await saved(),null);checks.push('fresh unauthenticated page stays locked');
      await login();await page.getByLabel('Capture draft').fill('DEMO · captura en progreso');
      const mounts=await page.evaluate(()=>window.draftMounts);const credential=await saved();
      state.profileStatus=503;await page.getByRole('button',{name:'Refresh profile',exact:true}).click();
      await page.getByRole('button',{name:'Reintentar conexión',exact:true}).waitFor();
      assert.equal(await authState(),'firebase:ready:synthetic-tech');assert.equal(await page.getByLabel('Capture draft').inputValue(),'DEMO · captura en progreso');
      assert.equal(await page.evaluate(()=>window.draftMounts),mounts);assert.deepEqual(await saved(),credential);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
      await page.screenshot({path:path.join(output,`session-recovery-${name}.png`),fullPage:true});checks.push('503 retains verified principal, credential, same mounted capture and explicit retry');
      state.profileStatus=200;await page.getByRole('button',{name:'Reintentar conexión',exact:true}).click();
      await page.waitForFunction(()=>!window.authHarness.current.error);assert.equal(await page.getByLabel('Capture draft').inputValue(),'DEMO · captura en progreso');checks.push('retry revalidates account without losing draft');
      for(const status of [408,429,502,504]){
        state.profileStatus=status;await page.getByRole('button',{name:'Refresh profile',exact:true}).click();await page.getByRole('button',{name:'Reintentar conexión',exact:true}).waitFor();
        assert.equal(await page.getByLabel('Capture draft').inputValue(),'DEMO · captura en progreso');state.profileStatus=200;await page.getByRole('button',{name:'Reintentar conexión',exact:true}).click();await page.waitForFunction(()=>!window.authHarness.current.error);
      }checks.push('408/429/502/504 are retryable, not revocations');
      await page.route('**/__preview/firebase/firestore.googleapis.com/**',route=>route.abort('failed'));
      await page.getByRole('button',{name:'Refresh profile',exact:true}).click();await page.getByRole('button',{name:'Reintentar conexión',exact:true}).waitFor();assert.equal(await page.getByLabel('Capture draft').inputValue(),'DEMO · captura en progreso');
      await page.unroute('**/__preview/firebase/firestore.googleapis.com/**');await page.getByRole('button',{name:'Reintentar conexión',exact:true}).click();await page.waitForFunction(()=>!window.authHarness.current.error);checks.push('network failure keeps an already verified capture');
      state.profileStatus=503;await page.reload();await locked();assert.equal(await page.getByLabel('Capture draft').count(),0);assert.ok(await saved());
      await page.getByRole('button',{name:'Reintentar conexión',exact:true}).waitFor();state.profileStatus=200;await page.getByRole('button',{name:'Reintentar conexión',exact:true}).click();await expected();checks.push('cached credential alone never grants fresh-load access; retry verifies before opening');
      await page.getByRole('button',{name:'Sign out',exact:true}).click();await locked();state.profileStatus=503;await page.getByRole('button',{name:'Sign in technician',exact:true}).click();await locked();assert.equal(await page.getByLabel('Capture draft').count(),0);assert.ok(await saved());state.profileStatus=200;await page.getByRole('button',{name:'Reintentar conexión',exact:true}).click();await expected();checks.push('password success plus unavailable profile stays locked and can retry profile only');
      for(const status of [401,403,404]){
        state.profileStatus=status;await page.getByRole('button',{name:'Refresh profile',exact:true}).click();await locked();assert.equal(await saved(),null);assert.equal(await page.getByRole('button',{name:'Reintentar conexión',exact:true}).count(),0);state.profileStatus=200;await login();
      }checks.push('401/403/missing profile lock and clear credentials');
      for(const change of [{profileInactive:true},{role:'unknown'},{staff:false}]){
        Object.assign(state,change);await page.getByRole('button',{name:'Refresh profile',exact:true}).click();await locked();assert.equal(await saved(),null);Object.assign(state,{profileInactive:false,role:'technician',staff:true});await login();
      }checks.push('inactive, unrecognized role and unlinked technician remain denied');
      state.holdProfile=true;const countBefore=state.profiles;
      await page.evaluate(()=>{void Promise.allSettled([window.authHarness.current.refreshPrincipal(),window.authHarness.current.refreshPrincipal()]);});
      await waitFor(()=>state.pending.length===1);assert.equal(state.profiles,countBefore+1);state.holdProfile=false;state.pending.splice(0).forEach(resolve=>resolve());await page.waitForTimeout(100);checks.push('concurrent profile verification shares one request and verdict');
      state.holdProfile=true;await page.getByRole('button',{name:'Refresh profile',exact:true}).click();await waitFor(()=>state.pending.length===1);
      await page.getByRole('button',{name:'Sign out',exact:true}).click();await locked();state.holdProfile=false;state.pending.splice(0).forEach(resolve=>resolve());await page.waitForTimeout(100);assert.equal(await authState(),'signed_out:ready:signed-out');assert.equal(await saved(),null);checks.push('late profile success cannot undo sign-out');
      await login();await page.getByLabel('Capture draft').fill('private to first identity');state.holdProfile=true;state.profileStatus=403;await page.getByRole('button',{name:'Refresh profile',exact:true}).click();await waitFor(()=>state.pending.length===1);
      const old=state;reset();await page.getByRole('button',{name:'Sign in helper',exact:true}).click();await expected('synthetic-helper');old.pending.splice(0).forEach(resolve=>resolve());await page.waitForTimeout(100);await expected('synthetic-helper');assert.equal((await saved()).uid,'synthetic-helper');assert.equal(await page.getByLabel('Capture draft').inputValue(),'');checks.push('late old-account denial cannot clear new login or expose old capture');
      state.refreshStatus=503;
      const queued=await page.evaluate(async()=>{
        const {session:module,field,offline,apiVersion}=window.authHarness;const old=module.loadFirebaseWebSession();module.persistFirebaseWebSession({...old,expiresAt:Date.now()-1});
        const before=await offline.getFieldOutboxSummary(old.uid);const errors=[];
        for(let i=0;i<2;i++)try{await field.setFieldReportFreeText('DEMO-VISIT','DEMO-INTERVENTION','DEMO-NOTES','DEMO · pending capture',1,'synthetic-auth-outbox-v1');}catch(error){errors.push({queued:error instanceof offline.FieldOfflineQueuedError,id:error.outboxId});}
        const after=await offline.getFieldOutboxSummary(old.uid);const other=await offline.getFieldOutboxSummary('synthetic-tech');
        await offline.cacheFieldRead(old.uid,'schedule:2026-09-24:2026-09-24',{success:true,version:apiVersion,jobs:[]});
        const schedule=await field.getFieldSchedule('2026-09-24');
        return {errors,before,after,other,stale:Boolean(schedule.offlineCache?.capturedAt),credentialRetained:module.loadFirebaseWebSession()?.uid===old.uid};
      });
      assert.equal(queued.errors.length,2);assert.ok(queued.errors.every(error=>error.queued));assert.equal(queued.errors[0].id,queued.errors[1].id);
      assert.equal(queued.after.pending-queued.before.pending,1);assert.equal(queued.other.total,0);assert.equal(queued.stale,true);assert.equal(queued.credentialRetained,true);assert.equal(state.fieldRequests,0);await expected('synthetic-helper');
      checks.push('typed transient refresh feeds the real IndexedDB Field outbox once, keeps user scope and marks cached reads stale');
      state.refreshStatus=400;
      const denied=await page.evaluate(async()=>{
        const {session:module,field,offline}=window.authHarness;const old=module.loadFirebaseWebSession();const before=await offline.getFieldOutboxSummary(old.uid);
        let queued=false;try{await field.setFieldReportFreeText('DEMO-VISIT','DEMO-INTERVENTION','DEMO-NOTES','Must not queue under denied session',1,'synthetic-denied-outbox-v1');}catch(error){queued=error instanceof offline.FieldOfflineQueuedError;}
        return {queued,before,after:await offline.getFieldOutboxSummary(old.uid),session:module.loadFirebaseWebSession()};
      });
      await locked();assert.equal(denied.queued,false);assert.deepEqual(denied.after,denied.before);assert.equal(denied.session,null);assert.equal(state.fieldRequests,0);
      checks.push('rejected credentials do not queue a new Field command or clear previously pending captures');
      await login();
      await page.evaluate(async()=>{
        const module=window.authHarness.session;const old=module.loadFirebaseWebSession();module.persistFirebaseWebSession({...old,expiresAt:Date.now()-1});
        try {await module.requireFirebaseWebSession();}catch{}
      });
      await locked();assert.equal(await saved(),null);assert.equal(await page.getByLabel('Capture draft').count(),0);checks.push('invalid refresh from an API consumer locks mounted AuthProvider');
      await login();
      await page.evaluate(()=>{const prefix='demac.erp-next.charge-recovery.v1:',value={schema:1,userId:'synthetic-tech',appointmentId:'apt',savedAt:Date.now(),draft:{lines:[],note:'Synthetic private draft',version:1,baseline:''},pending:null};sessionStorage.setItem(prefix+'synthetic-tech:apt',JSON.stringify(value));sessionStorage.setItem(prefix+'synthetic-tech:pending',JSON.stringify({...value,appointmentId:'pending',pending:{action:'record_appointment_payment',data:{appointmentId:'pending',expectedVersion:1,editSessionId:'synthetic-old',editToken:'synthetic-token',requestId:'synthetic-exact',payment:{amount:'250',method:'cash'}}}}));});
      await page.getByRole('button',{name:'Sign out',exact:true}).click();await locked();assert.deepEqual(await page.evaluate(()=>({ordinary:sessionStorage.getItem('demac.erp-next.charge-recovery.v1:synthetic-tech:apt'),pending:!!sessionStorage.getItem('demac.erp-next.charge-recovery.v1:synthetic-tech:pending')})),{ordinary:null,pending:true});checks.push('explicit sign-out clears ordinary charge draft but preserves unresolved request');
      await page.reload();await locked();assert.equal(await saved(),null);assert.equal(await page.evaluate(()=>!!sessionStorage.getItem('demac.erp-next.charge-recovery.v1:synthetic-tech:pending')),true);checks.push('explicit sign-out remains signed out after reload');
      // The root also uses AuthProvider. Only top-level private pages may join.
      await page.goto(base+'/field/'); await locked(); await login();
      const tab = async (path='/field/', noWorker=false) => {
        const next = await context.newPage();
        next.setDefaultTimeout(10000);
        next.on('pageerror', error => errors.push(error.message));
        next.on('request', req => { if (!req.url().startsWith(base+'/')) outside.push(new URL(req.url()).origin); });
        if (noWorker) await next.addInitScript(() => Object.defineProperty(window,'SharedWorker',{value:undefined}));
        await next.goto(base+path);
        return next;
      };
      const signedOut = async next => {
        await next.waitForFunction(() => window.authHarness?.current?.mode==='signed_out' && window.authHarness.current.status!=='loading');
        assert.equal(await next.evaluate(() => !!window.authHarness.session.loadFirebaseWebSession()),false);
      };
      const signedIn = next => next.waitForFunction(() => window.authHarness?.current?.principal.userId==='synthetic-tech');
      const website = await tab('/'); await signedOut(website); await website.close();
      const blocked = await tab('/field/',true); await signedOut(blocked); await blocked.close();
      await expected(); checks.push('public pages and unsupported browsers stay signed out without disturbing the source');
      state.holdProfile=true;
      const waiting = await tab();
      await waitFor(()=>state.pending.length===1);
      assert.equal(await waiting.getByLabel('Capture draft').count(),0);
      await page.getByRole('button',{name:'Sign out',exact:true}).click(); await locked();
      state.holdProfile=false; state.pending.splice(0).forEach(resolve=>resolve());
      await signedOut(waiting); await waiting.reload(); await signedOut(waiting); await waiting.close();
      checks.push('sign-out during the new profile check blocks a delayed reply and reload');
      await login();
      state.profileStatus=503;
      const peer = await tab();
      await peer.getByRole('button',{name:'Reintentar conexión'}).waitFor();
      assert.equal(await peer.getByLabel('Capture draft').count(),0); await expected();
      state.profileStatus=200;
      await peer.getByRole('button',{name:'Reintentar conexión'}).click(); await signedIn(peer);
      checks.push('unverified peer stays locked on outage and retries without interrupting original tab');
      await peer.evaluate(async () => {
        const api = window.authHarness.session;
        const old = api.loadFirebaseWebSession();
        api.persistFirebaseWebSession({...old,expiresAt:Date.now()-1});
        const save = Storage.prototype.setItem, fetcher = window.fetch;
        Storage.prototype.setItem=function(key,value){
          if(this===sessionStorage) throw new DOMException('full','QuotaExceededError');
          return save.call(this,key,value);
        };
        window.fetch=async()=>new Response(JSON.stringify({user_id:old.uid,id_token:'next-id',refresh_token:'next-refresh',expires_in:'3600'}));
        try { await api.getValidFirebaseWebSession(); } catch (error) { if(error.name!=='QuotaExceededError') throw error; }
        finally { window.fetch=fetcher; Storage.prototype.setItem=save; }
      });
      await signedOut(peer); await expected(); assert.ok(await saved());
      checks.push('quota failure while saving a refreshed credential only locks the affected tab');
      await peer.reload(); await signedIn(peer);
      await peer.getByRole('button',{name:'Sign in helper',exact:true}).click();
      await peer.waitForFunction(()=>window.authHarness.current.principal.userId==='synthetic-helper');
      await signedOut(page);
      await peer.getByRole('button',{name:'Sign out',exact:true}).click();
      await signedOut(peer); await peer.close();
      checks.push('changing accounts locks old tabs without silently switching their working identity');
      await login(); state.profileInactive=true;
      const inactive=await tab(); await signedOut(inactive); await signedOut(page); await inactive.close();
      state.profileInactive=false; checks.push('denied profile in another tab locks all copies of the rejected login');
      await login();
      const lone = await tab(); await signedIn(lone);
      await page.close(); await lone.reload(); await signedIn(lone); await lone.close();
      const fresh = await tab(); await signedOut(fresh); await fresh.close();
      checks.push('a remaining tab can reload, but the change marker alone cannot restore a closed session');
      assert.deepEqual(outside,[]);assert.deepEqual(errors,[]);checks.push('no external requests, uncaught browser errors, or horizontal overflow');
      report.browsers.push({engine:name,viewport:'390x844 emulated',checks,status:'passed'});record();console.log(`PASS actual AuthProvider component: ${name} (${checks.length} groups).`);
    }catch(error){
      report.browsers.push({engine:name,status:'failed',completed:checks,error:String(error.message).slice(0,800)});report.status='failed';record();await page.screenshot({path:path.join(output,`failure-${name}.png`),fullPage:true}).catch(()=>{});throw error;
    }finally{state.pending.splice(0).forEach(resolve=>resolve());await context.close();await browser.close();}
  }
  report.status='passed';record();
})().catch(error=>{report.status='failed';record();console.error(error.message);process.exitCode=1;}).finally(()=>server.close());
