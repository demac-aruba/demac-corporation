'use strict';
// Targeted release of reviewed scheduling and customer notices from PR 662.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const {applyHunks} = require('./internal-van-blocks-release.cjs');
const {checkRevision,requireSameTarget,safeProblem} = require('./whatsapp-reconnect-source-release.cjs');

const { createSourceStorage } = require('./whatsapp-reconnect-source-storage.cjs');
const { validateLock } = require('./booking-dwelling-candidate-validation.cjs');
const { releaseConfig, runtimeSourceHash } = require('./booking-dwelling-release.cjs');
const { manifest } = require('./appointment-finance-release-audit.cjs');
const { verifyTraffic } = require('./appointment-finance-release.cjs');
const { updateSource } = require('./appointment-finance-source-update.cjs');

const PROJECT = 'demac-corporation';
const REGION = 'us-central1';
const REPOSITORY = 'demac-aruba/demac-corporation';

const BASE='8c5f9117f7e13e24f3adda87c227190e908d0ed5';
const PRODUCT='9074a7e8229bfe2bd3a7431e8c81b68795bb1e45';
const branch='release/appointment-exchange-662';
const resource='projects/'+PROJECT+'/locations/'+REGION;
const recipients=['appointmentCommunicationAuthority','appointmentCommunicationRenderer','appointmentNotificationService','bookingAuthorityCore','bookingChangeRecipients','bookingLocationDisplay','bookingSchedulingPrimitives','customerContactDirectory','messageCopy','messageCopyStore','operatingCalendarService','propertyLocations','schedulingWorkTypes','vanRosterHistory','whatsappTransactionalService'].map(f=>f+'.js').concat(['data/message-copy-catalog.json','data/papiamento-aruba-vocabulary-2009.json']);
const officeFiles=['appointmentCommunicationRenderer','appointmentNotificationService','bookingAuthorityAppointmentLifecycle','bookingAuthorityWorkOrders','bookingChangeNotification','bookingChangeRecipients','bookingOperationalMove','bookingOperationalPlacement','customerContactDirectory','officeBookingAuthority','whatsappTransactionalService'].map(f=>f+'.js');
const targets={
 wacliOutboundPoll:{root:'whatsappWacliGateway.js',revision:'waclioutboundpoll-00031-juv',files:['whatsappReconnectDispatch.js','whatsappWacliGateway.js'],tests:['whatsappReconnectDispatch.test.js','bookingChangeRecipients.test.js']},
 wacliOutboundAck:{root:'whatsappWacliGateway.js',revision:'waclioutboundack-00028-ruw',files:['whatsappReconnectDispatch.js'],tests:['whatsappReconnectDispatch.test.js']},
 queueAppointmentConfirmation:{root:'appointmentNotifications.js',revision:'queueappointmentconfirmation-00051-yik',files:['appointmentNotificationService.js','appointmentNotifications.js'],tests:['appointmentNotificationService.test.js']},
 sendDailyAppointmentReminders:{root:'appointmentNotifications.js',revision:'senddailyappointmentreminders-00047-vuw',scheduler:true,files:['appointmentNotificationService.js'],tests:['appointmentNotificationService.test.js']},
 officeBookingAuthority:{root:'officeBookingAuthorityFacade.js',revision:'officebookingauthority-00100-sav',files:officeFiles,tests:['bookingOperationalSwap.test.js','bookingChangeRecipients.test.js','bookingChangeNotification.test.js','officeBookingAuthority.test.js']},
};
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])]));
}
function hash(value) {
  const bytes = Buffer.isBuffer(value) ? value : JSON.stringify(stable(value));
  return createHash('sha256').update(bytes).digest('hex');
}
function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, ...options });
}


const cloud=args=>run('gcloud',args,{timeout:120000});
const git=(...args)=>run('git',args).trim();
const root=process.cwd();
const sha=process.env.GITHUB_SHA;
function gate(){
 assert.equal(process.env.GITHUB_REPOSITORY,REPOSITORY);
 assert.equal(process.env.GITHUB_REF_NAME,branch);
 assert.equal(process.env.GITHUB_EVENT_NAME,'push');
 assert.equal(process.versions.node.split('.')[0],'22');
 assert.equal(git('rev-parse','HEAD'),sha);
 assert.equal(git('ls-remote','origin','refs/heads/main').split(/\s/)[0],PRODUCT);
 assert.equal(git('ls-remote','origin','refs/heads/'+branch).split(/\s/)[0],sha);
 assert.equal(git('rev-parse',PRODUCT+'^'),BASE);
 assert.equal(git('rev-parse',PRODUCT+'^{tree}'),'f5134d72b10e3d6ad001c3e9d313e490ec083041');
 assert.equal(git('diff','--name-only',PRODUCT,'HEAD','--','functions/','apps/','firestore.rules'),'');
}
const { discoverAbsentMonitors,inventoryPath }=require('./whatsapp-reconnect-monitor-presence.cjs');
const location='projects/demac-corporation/locations/us-central1';
let token;
async function api(suffix,method='GET',body){
 assert.ok(suffix.startsWith(location+'/')||method==='GET'&&suffix.split('?')[0]===inventoryPath);
 if(!token)token=cloud(['auth','print-access-token']).trim();
 const result=await fetch('https://cloudfunctions.googleapis.com/v2/'+suffix,{method,headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},redirect:'error',signal:AbortSignal.timeout(40000),...(body?{body:JSON.stringify(body)}:{})});
 if(!result.ok){const data=await result.json().catch(()=>null);throw Object.assign(Error('Cloud API HTTP '+result.status),{httpStatus:result.status,rpcStatus:data?.error?.status});}
 return result.json();
}
async function operations(){
 let page;const all=[];do{const r=await api(location+'/operations?pageSize=100'+(page?'&pageToken='+encodeURIComponent(page):''));all.push(...(r.operations||[]));page=r.nextPageToken;}while(page);return all;
}
const monitorAbsent=async()=> (await discoverAbsentMonitors({read:p=>api(p),operations})).has('whatsappMessagingMonitorTick');
function inspectConfig(name, cloud) {
  const fn = JSON.parse(cloud(['functions', 'describe', name, '--gen2', '--region=' + REGION, '--project=' + PROJECT, '--format=json']));
  assert.equal(fn.name, resource + '/functions/' + name);
  assert.equal(fn.buildConfig.entryPoint, name);
  assert.equal(fn.buildConfig.runtime, 'nodejs22', name + ': unsupported deployed runtime');
  const serviceName = fn.serviceConfig.service;
  assert.match(serviceName || '', /^projects\/(demac-corporation|1053571783393)\/locations\/us-central1\/services\/[a-z0-9-]+$/, name + ': unexpected Cloud Run service');
  const serviceArgs = [serviceName.split('/').pop(), '--region=' + REGION, '--project=' + PROJECT, '--format=json'];
  const service = JSON.parse(cloud(['run', 'services', 'describe', ...serviceArgs]));
  if (fn.state === 'ACTIVE') verifyTraffic(service, fn.serviceConfig.revision);
  const iam = JSON.parse(cloud(['run', 'services', 'get-iam-policy', ...serviceArgs]));
  let schedulerHash = null;
  if (targets[name].scheduler) {
    const job = JSON.parse(cloud(['scheduler', 'jobs', 'describe', 'firebase-schedule-' + name + '-' + REGION,
      '--project=' + PROJECT, '--location=' + REGION, '--format=json']));
    assert.equal(job.state,'ENABLED');
    assert.equal(job.schedule,'0 10 * * *');
    assert.equal(job.timeZone,'America/Aruba');
    schedulerHash = hash(Object.fromEntries(['name', 'schedule', 'timeZone', 'state', 'httpTarget', 'pubsubTarget', 'retryConfig', 'attemptDeadline'].map(k => [k, job[k]])));
  }
  return { fn, configHash: hash({ config: releaseConfig(fn), labels: fn.labels || {}, kmsKeyName: fn.kmsKeyName }), iamHash: hash(iam), schedulerHash };
}


function assemble(current,candidate,name) {
 const spec=targets[name];
 fs.cpSync(current.directory,candidate,{recursive:true});
 const original=current.files;
 const changed=[...spec.files];
 for(const file of spec.files){
   step='assemble '+file;
   const src='functions/'+file;
   const dest=path.join(candidate,file);
   const added=['bookingChangeRecipients.js','bookingChangeNotification.js','bookingOperationalPlacement.js'].includes(file);
   const after=git('rev-parse',PRODUCT+':'+src);
   let legacy=false;
   if(added){
     assert.ok(!original[file] && !fs.existsSync(dest));
   }else{
     const active=git('hash-object',dest);
     const before=git('rev-parse',BASE+':'+src);
     if(file==='appointmentNotificationService.js' && name!=='queueAppointmentConfirmation'){
       assert.equal(active,'c7dd0016084bcbed780ddc63976c65da4bdd6b8c');
       // Keep the separately released reminder and office instrumentation.
       applyHunks(candidate,run('git',['diff','-U2',BASE,PRODUCT,'--',src]),file);
       legacy=true;
     }else if(name==='wacliOutboundAck'){
       assert.equal(active,'ab6ffa47b728539b63a215a3b4ebd144c8858709');
       assert.equal(git('hash-object',path.join(candidate,spec.root)),'5a94d8e86af4305983b8fff2056da6da0e54c38f');
     }else assert.equal(active,before,'Unexpected '+file);
   }
   if(!legacy){
     fs.copyFileSync(path.join(root,src),dest);
     assert.equal(git('hash-object',dest),after);
   }
 }
 if(name==='wacliOutboundPoll'){
   // Resolve the new lazy import as a self-contained Node directory module.
   // Every file is byte-identical to the reviewed tree. Older gateway modules
   // at the source root remain untouched.
   assert.ok(!fs.existsSync(path.join(candidate,'bookingChangeRecipients.js')));
   assert.ok(!fs.existsSync(path.join(candidate,'bookingChangeRecipients')));
   for(const file of recipients){
     const relative='bookingChangeRecipients/'+(file==='bookingChangeRecipients.js'?'index.js':file);
     const dest=path.join(candidate,relative);
     fs.mkdirSync(path.dirname(dest),{recursive:true});
     fs.copyFileSync(path.join(root,'functions',file),dest);
     assert.equal(git('hash-object',dest),git('rev-parse',PRODUCT+':functions/'+file));
     changed.push(relative);
   }
 }
 const after=manifest(candidate);
 assert.deepEqual(Object.keys(after).sort(),[...new Set([...changed,...Object.keys(original)])].sort());
 assert.deepEqual(Object.keys(after).filter(f=>after[f]!==original[f]).sort(),changed.sort());
 return runtimeSourceHash(after);
}
function validateRuntime(root, out, name, candidate) {
  const pkg = JSON.parse(fs.readFileSync(path.join(candidate, 'package.json')));
  const lock = fs.readFileSync(path.join(candidate, 'package-lock.json'));
  validateLock(lock, pkg);
  const deps = path.join(out, 'dependencies-' + hash(lock));
  const home = path.join(out, 'smoke-home');
  fs.mkdirSync(home, { recursive: true });
  const env = {
    PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8',
    GCLOUD_PROJECT: 'demo-demac-reconnect', FIREBASE_CONFIG: JSON.stringify({ projectId: 'demo-demac-reconnect', storageBucket: 'demo-demac-reconnect.appspot.com' }),
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:1', FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:1',
    FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:1',
  };
  if (!fs.existsSync(path.join(deps, '.complete'))) {
    fs.mkdirSync(deps, { recursive: true });
    for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(candidate, f), path.join(deps, f));
    run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: deps, env, timeout: 300000 });
    fs.writeFileSync(path.join(deps, '.complete'), '');
  }
  const guard = path.join(root, 'scripts/booking-dwelling-test-network.cjs');
  run(process.execPath, ['--require', guard, '-e', [
    'const assert = require("node:assert/strict");',
    'const path = require("node:path");',
    'const [dir, name, authority] = process.argv.slice(1);',
    'const mod = require(dir);',
    'const owner = require(path.join(dir, authority));',
    'assert.equal(typeof mod[name], "function");',
    'assert.equal(mod[name], owner[name], "Active export comes from the wrong module");',
  ].join('\n'), candidate, name, targets[name].root], { cwd: candidate, env: { ...env, NODE_PATH: path.join(deps, 'node_modules') }, timeout: 45000 });

  const testCopy=path.join(out,'isolated-tests');
  fs.cpSync(candidate,testCopy,{recursive:true});
  const testEnv={...env,NODE_PATH:path.join(deps,'node_modules')};
  const runTest=args=>{
    try{return run(process.execPath,['--require',guard,...args],{cwd:testCopy,env:testEnv,timeout:120000});}
    catch(e){
      const notes=String(e.stdout||'').split('\n').filter(x=>/^not ok |^# Error: Cannot find module/.test(x)).slice(0,6);
      console.log('TEST662',name,notes.join(' ').slice(0,400));throw e;
    }
  };
  const copy=file=>{
    const dest=path.join(testCopy,file);
    fs.mkdirSync(path.dirname(dest),{recursive:true});
    fs.copyFileSync(path.join(root,'functions',file),dest);
  };
  copy('test-support/referenceDb.cjs');
  copy('test-support/transactionalFirestore.js');
  if(name.startsWith('wacli')){
    copy('test-support/wacliGateway.cjs');
    if(name==='wacliOutboundAck'){
      // Run the installed ACK against the reviewed Poll in the isolated test harness.
      for(const file of [...recipients,'whatsappReferenceBundle.js'])copy(file);
      const gatewayFile=path.join(testCopy,'whatsappWacliGateway.js');
      const ack=fs.readFileSync(gatewayFile,'utf8');
      const poll=fs.readFileSync(path.join(root,'functions','whatsappWacliGateway.js'),'utf8');
      const extract=source=>source.slice(source.indexOf('exports.wacliOutboundAck = onRequest('),source.indexOf('exports.appendCommunicationInternalNote = onDocumentCreated('));
      assert.ok(extract(ack).length>200);
      assert.ok(extract(ack)===extract(poll),'ACK handler drift');
      // Keep both handlers in separate module scopes, sharing the mock database.
      fs.renameSync(gatewayFile,path.join(testCopy,'liveAck.js'));
      copy('whatsappWacliGateway.js');
      const helper=path.join(testCopy,'test-support/wacliGateway.cjs');
      const base=fs.readFileSync(helper,'utf8');
      fs.writeFileSync(path.join(testCopy,'test-support/liveAck.cjs'),base.replace("'whatsappWacliGateway.js'","'liveAck.js'"));
      const bridge=base.replace('  async function call(name,', "  const ack = require('./liveAck.cjs').gateway(db);\n  async function call(name,")
        .replace('    const res = response();',"    if(name==='wacliOutboundAck')return ack.call(name,body,query,authorization);\n    const res = response();");
      assert.ok(bridge.includes('return ack.call('));
      fs.writeFileSync(helper,bridge);
    }
  }else{
    // This module is exercised by the sender in a different Cloud Function.
    copy('whatsappReconnectDispatch.js');
    if(name==='sendDailyAppointmentReminders')copy('appointmentNotifications.js');
  }
  for(const file of targets[name].tests)copy(file);
  if(name==='wacliOutboundPoll'){
    // The directory itself is a direct dependency of the test as well as an
    // internal dependency of the recipient module. Exercise that same instance.
    const test=path.join(testCopy,'bookingChangeRecipients.test.js');
    const text=fs.readFileSync(test,'utf8');
    assert.ok(text.includes("require('./customerContactDirectory')"));
    fs.writeFileSync(test,text.replace("require('./customerContactDirectory')","require('./bookingChangeRecipients/customerContactDirectory')"));
  }
  const output=runTest(['--test','--test-reporter=tap',...targets[name].tests]);
  const passed=Number(output.match(/^# pass (\d+)/m)?.[1]);
  assert.ok(passed>0 && /^# fail 0$/m.test(output) && /^# skipped 0$/m.test(output));
  console.log('TEST662',name,passed,'passed');
}
let step='start';
async function main(){
 const [mode,name]=process.argv.slice(2);
 assert.ok(['check','publish'].includes(mode) && Object.hasOwn(targets,name));
 gate();
 const tmp=process.env.RUNNER_TEMP;
 assert.ok(path.isAbsolute(tmp));
 const out=fs.mkdtempSync(path.join(tmp,'schedule-'));
 const receipt=path.join(tmp,'receipt662.json');
 const store=createSourceStorage({out,cloud,sourceSha:sha});
 step='inspect active function';
 const cfg=inspectConfig(name,cloud);
 assert.equal(cfg.fn.state,'ACTIVE');
 const spec=targets[name];
 const source=cfg.fn.buildConfig.source.storageSource;
 const prev=mode==='publish'?JSON.parse(fs.readFileSync(path.join(tmp,'audited','receipt662.json'))):null;
 if(prev){assert.equal(prev.name,name);assert.equal(prev.release,sha);assert.equal(prev.commit,PRODUCT);requireSameTarget(prev,cfg,name);}
 else assert.equal(cfg.fn.serviceConfig.revision,spec.revision,'Different active revision');
 if(name==='queueAppointmentConfirmation')assert.ok(await monitorAbsent(),'Monitor deployment changed');
 step='check source';
 const current=store.download(prev?.source||source,name);
 const beforeHash=runtimeSourceHash(current.files);
 const candidate=path.join(out,'candidate');
 const candidateHash=assemble(current,candidate,name);
 const proof={name,release:sha,commit:PRODUCT,revision:spec.revision,source:current.source,sourceHash:beforeHash,candidateHash,
   configHash:cfg.configHash,iamHash:cfg.iamHash,schedulerHash:cfg.schedulerHash};
 if(prev)assert.deepEqual(proof,prev,'Preflight drift');
 const before={...proof,fn:{serviceConfig:{revision:proof.revision}}};
 step='isolate and test candidate';
 validateRuntime(root,out,name,candidate);
 assert.equal(runtimeSourceHash(manifest(candidate)),candidateHash);
 console.log('LIVE662',name,'verified input',spec.revision,'candidate',candidateHash);
 const save=()=>fs.writeFileSync(receipt,JSON.stringify(proof,null,2));
 save();
 if(mode==='check')return;
 gate();
 step='retain previous and reviewed packages';
 store.preparePrivacy();
 proof.backup=await store.retain(name+'Baseline',current);save();
 const transport=await store.retain(name,{directory:candidate});
 proof.transport=transport;save();
 const patch=store.patchFor(name,transport);
 assert.equal(patch.name,location+'/functions/'+name);
 const inspect=async({allowFailed=false}={})=>{
   const live=inspectConfig(name,cloud);
   if(!allowFailed)assert.equal(live.fn.state,'ACTIVE');
   const active=store.download(live.fn.buildConfig.source.storageSource,name+'-verified');
   const sourceHash=runtimeSourceHash(active.files);
   checkRevision(before,{...live,sourceHash},candidateHash,name);
   return {fn:live.fn,alreadyApplied:sourceHash===candidateHash};
 };
 step='publish source and verify provenance';
 const result=await updateSource({
   patch,baselineRevision:spec.revision,inspect,operations,sourceMatches:store.sourceMatches(name,transport),
   getOperation:op=>api(op),publish:async body=>{
     gate();await inspect();
     return api(patch.name+'?updateMask=buildConfig.source','PATCH',body);
   },
   wait:ms=>new Promise(r=>setTimeout(r,ms)),record:op=>{if(op.name)proof.operation=op.name;save();}
 });
 proof.active=result.fn.serviceConfig.revision;save();
 step='confirm serving revision';
 gate();
 const final=await inspect();
 assert.ok(final.alreadyApplied);
 assert.equal(final.fn.serviceConfig.revision,proof.active);
 if(name==='officeBookingAuthority'){
   const url='https://us-central1-demac-corporation.cloudfunctions.net/officeBookingAuthority';
   for(const Origin of ['https://demac-aruba.com','https://www.demac-aruba.com']){
     const headers={Origin,'Content-Type':'application/json'};
     const pre=await fetch(url,{method:'OPTIONS',redirect:'error',headers,signal:AbortSignal.timeout(30000)});
     assert.equal(pre.status,204);
     const res=await fetch(url,{method:'POST',redirect:'error',headers,body:JSON.stringify({action:'get_change_recipients',data:{}}),signal:AbortSignal.timeout(30000)});
     assert.equal(res.status,401,'Authentication required');
   }
   console.log('LIVE662',name,'OPTIONS 204 anonymous 401');
   assert.ok(await monitorAbsent());
 }
 proof.verified=true;save();
 console.log('LIVE662',name,'ACTIVE',proof.active,'traffic and configuration confirmed',candidateHash);
}
main().catch(e=>{console.error('FAIL662',step,safeProblem(e));process.exitCode=1});
