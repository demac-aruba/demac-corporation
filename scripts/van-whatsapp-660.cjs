'use strict';
// PR 660. Deploy only reviewed modules to the four existing functions.
// The isolated monitor was absent during live discovery. Do not provision it here.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const {applyHunks} = require('./internal-van-blocks-release.cjs');
const {checkRevision,requireSameTarget,safeProblem} = require('./whatsapp-reconnect-source-release.cjs');
const {boundaries} = require('./message-template-settings-install.cjs');
const { createSourceStorage } = require('./whatsapp-reconnect-source-storage.cjs');
const { validateLock } = require('./booking-dwelling-candidate-validation.cjs');
const { releaseConfig, runtimeSourceHash } = require('./booking-dwelling-release.cjs');
const { manifest } = require('./appointment-finance-release-audit.cjs');
const { verifyTraffic } = require('./appointment-finance-release.cjs');
const { updateSource } = require('./appointment-finance-source-update.cjs');

const PROJECT = 'demac-corporation';
const REGION = 'us-central1';
const REPOSITORY = 'demac-aruba/demac-corporation';

const BASE='5d3406e7f6cef3ef350b1ad8cccebeaeae2a0605';
const PRODUCT='69646a5a99499d85cc17a4157c2d2301dc325ff9';
const branch='release/van-whatsapp-660';
const resource='projects/'+PROJECT+'/locations/'+REGION;
const catalog='data/message-copy-catalog.json';
const daily='technicianDailyScheduleService.js';
const include=[catalog,daily,'whatsappTransactionalService.js'];
const tests=['technicianDailyScheduleService.test.js','technicianDailyScheduleCanonicalTime.test.js','technicianScheduleAvailability.test.js'];
const targets={
 sendDailyTechnicianSchedules:{root:'technicianDailySchedules.js',revision:'senddailytechnicianschedules-00046-mon',scheduler:true,files:[...include,'technicianDailySchedules.js'],tests},
 officeBookingAuthority:{root:'officeBookingAuthorityFacade.js',revision:'officebookingauthority-00099-zos',files:[...include,'vanScheduleCommunicationAuthority.js'],tests:[...tests,'vanScheduleCommunicationAuthority.test.js']},
 messageCopySettings:{root:'messageCopySettingsFunction.js',revision:'messagecopysettings-00001-joj',files:[catalog],tests:[]},
 wacliOutboundPoll:{root:'whatsappWacliGateway.js',revision:'waclioutboundpoll-00030-fim',files:['whatsappReconnectDispatch.js'],tests:['whatsappReconnectDispatch.test.js']},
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
    assert.equal(job.schedule,'0,5,10 8 * * *');
    assert.equal(job.timeZone,'America/Aruba');
    schedulerHash = hash(Object.fromEntries(['name', 'schedule', 'timeZone', 'state', 'httpTarget', 'pubsubTarget', 'retryConfig', 'attemptDeadline'].map(k => [k, job[k]])));
  }
  return { fn, configHash: hash({ config: releaseConfig(fn), labels: fn.labels || {}, kmsKeyName: fn.kmsKeyName }), iamHash: hash(iam), schedulerHash };
}


function assemble(current,candidate,name) {
 const spec=targets[name];
 fs.cpSync(current.directory,candidate,{recursive:true});
 const original=current.files;
 for(const file of spec.files){
   const src='functions/'+file;
   const dest=path.join(candidate,file);
   assert.ok(original[file], 'Missing live module '+file);
   const before=git('rev-parse',BASE+':'+src);
   const after=git('rev-parse',PRODUCT+':'+src);
   assert.notEqual(before,after);
   if(file===daily && git('hash-object',dest)==='501c0e551fb6562df5f439678ff792d42879632f'){
     // Both installed copies still plan the same timeline inline. Restore only
     // the reviewed planner extraction and verify byte parity before applying 660.
     const refactor=run('git',['diff','2024b537f93aa6824f5b5e788ef24b46a2baaded','5cff22bb09a16b3d8eebae43eb998b6cec5f8922','--',src]);
     applyHunks(candidate,refactor,file);
   }
   assert.equal(git('hash-object',dest),before,'Unreviewed baseline for '+file);
   applyHunks(candidate,run('git',['diff',BASE,PRODUCT,'--',src]),file);
   assert.equal(git('hash-object',dest),after,'Candidate differs from 660 for '+file);
 }
 const after=manifest(candidate);
 assert.deepEqual(Object.keys(after).sort(),Object.keys(original).sort());
 assert.deepEqual(Object.keys(after).filter(f=>after[f]!==original[f]).sort(),[...spec.files].sort());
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
      console.log('TEST660',name,notes.join(' ').slice(0,400));throw e;
    }
  };
  const copy=file=>{
    const dest=path.join(testCopy,file);
    fs.mkdirSync(path.dirname(dest),{recursive:true});
    fs.copyFileSync(path.join(root,'functions',file),dest);
  };
  copy('test-support/referenceDb.cjs');
  if(name==='messageCopySettings'){
    runTest([path.join(root,'scripts/van-whatsapp-660-settings.cjs'),testCopy,path.join(testCopy,'test-support/referenceDb.cjs')]);
    console.log('TEST660',name,'catalog, permissions, settings and preview passed');
  }else{
    if(name==='wacliOutboundPoll')copy('test-support/wacliGateway.cjs');
    for(const file of targets[name].tests)copy(file);
    const output=runTest(['--test','--test-reporter=tap',...targets[name].tests]);
    const passed=Number(output.match(/^# pass (\d+)/m)?.[1]);
    assert.ok(passed>0 && /^# fail 0$/m.test(output) && /^# skipped 0$/m.test(output));
    console.log('TEST660',name,passed,'passed');
  }
}
let step='start';
async function main(){
 const [mode,name]=process.argv.slice(2);
 assert.ok(['check','publish'].includes(mode) && Object.hasOwn(targets,name));
 gate();
 const tmp=process.env.RUNNER_TEMP;
 assert.ok(path.isAbsolute(tmp));
 const out=fs.mkdtempSync(path.join(tmp,'halfday-'));
 const receipt=path.join(tmp,'receipt660.json');
 const store=createSourceStorage({out,cloud,sourceSha:sha});
 step='inspect active function';
 const cfg=inspectConfig(name,cloud);
 assert.equal(cfg.fn.state,'ACTIVE');
 const spec=targets[name];
 const source=cfg.fn.buildConfig.source.storageSource;
 const prev=mode==='publish'?JSON.parse(fs.readFileSync(path.join(tmp,'audited','receipt660.json'))):null;
 if(prev){assert.equal(prev.name,name);assert.equal(prev.release,sha);assert.equal(prev.commit,PRODUCT);requireSameTarget(prev,cfg,name);}
 else assert.equal(cfg.fn.serviceConfig.revision,spec.revision,'Different active revision');
 if(name==='sendDailyTechnicianSchedules')assert.ok(await monitorAbsent(),'Monitor deployment changed');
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
 console.log('LIVE660',name,'verified input',spec.revision,'candidate',candidateHash);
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
 if(name==='messageCopySettings')await boundaries();
 if(name==='officeBookingAuthority'){
  const res=await fetch('https://us-central1-demac-corporation.cloudfunctions.net/officeBookingAuthority',{method:'POST',redirect:'error',headers:{Origin:'https://demac-aruba.com','Content-Type':'application/json'},body:JSON.stringify({action:'get_van_schedule_groups',data:{}}),signal:AbortSignal.timeout(25000)});
  assert.equal(res.status,401,'Expected authentication for manual send configuration');
 }
 if(name==='sendDailyTechnicianSchedules')assert.ok(await monitorAbsent());
 proof.verified=true;save();
 console.log('LIVE660',name,'ACTIVE',proof.active,'traffic and configuration confirmed',candidateHash);
}
main().catch(e=>{console.error('FAIL660',step,safeProblem(e));process.exitCode=1});
