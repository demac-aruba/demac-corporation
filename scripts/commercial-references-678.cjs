'use strict';
// Release only the commercial writer reviewed in PR 678.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {createHash} = require('node:crypto');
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

const BASE='f84c5a20345b2dde8da6c4863c271b4d0d18fffa';
const PRODUCT='c50104399546dbf61083879e1241ce1a22525ae2';
const branch='release/commercial-references-678';
const resource='projects/'+PROJECT+'/locations/'+REGION;
const targets = {
  "commercialWorkspace": {
    "root": "commercialWorkspaceFunction.js",
    "revision": "commercialworkspace-00004-dil",
    "files": [
      "commercialDocuments.js",
      "commercialWorkspace.js"
    ],
    "tests": [
      "commercialWorkspace.test.js",
      "commercialPaymentReview.test.js",
      "commercialCustomerPayment.test.js",
      "commercialCustomerBalance.test.js",
      "commercialWorkOrderCosts.test.js",
      "commercialOperations.test.js",
      "commercialDocuments.test.js",
      "commercialAccountantReport.test.js",
      "commercialAllocationSettings.test.js",
      "commercialNumbering.test.js"
    ],
    "testCount": 116
  }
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
 assert.equal(git('rev-parse',PRODUCT+'^{tree}'),'2e05cd3a1d0944e91afb9015d01347449f2f58a7');
 assert.equal(git('diff','--name-only',PRODUCT,'HEAD'),'.github/workflows/commercial-references-678.yml\nscripts/commercial-references-678.cjs');
 assert.equal(git('rev-parse',BASE+'^{tree}'),'a5627e6dc8ffc8680afaea35352cbb75b9dd722d');
}
const location='projects/demac-corporation/locations/us-central1';
let token;
async function api(suffix,method='GET',body){
 assert.ok(suffix.startsWith(location+'/'));
 if(!token)token=cloud(['auth','print-access-token']).trim();
 const result=await fetch('https://cloudfunctions.googleapis.com/v2/'+suffix,{method,headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},redirect:'error',signal:AbortSignal.timeout(40000),...(body?{body:JSON.stringify(body)}:{})});
 if(!result.ok){const data=await result.json().catch(()=>null);throw Object.assign(Error('Cloud API HTTP '+result.status),{httpStatus:result.status,rpcStatus:data?.error?.status});}
 return result.json();
}
async function operations(){
 let page;const all=[];do{const r=await api(location+'/operations?pageSize=100'+(page?'&pageToken='+encodeURIComponent(page):''));all.push(...(r.operations||[]));page=r.nextPageToken;}while(page);return all;
}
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
  const schedulerHash = null;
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
   assert.ok(original[file] && fs.existsSync(dest), 'Missing active '+file);
   assert.equal(git('hash-object',dest),git('rev-parse',BASE+':'+src),'Source drift in '+file);
   fs.copyFileSync(path.join(root, src), dest);
   assert.equal(git('hash-object', dest), git('rev-parse', PRODUCT+':'+src));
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
      console.log('TEST678',name,notes.join(' ').slice(0,400));throw e;
    }
  };
  const copy=file=>{
    const dest=path.join(testCopy,file);
    fs.mkdirSync(path.dirname(dest),{recursive:true});
    fs.copyFileSync(path.join(root,'functions',file),dest);
  };
  if(name==='commercialWorkspace') for (const f of ['commercialPracticeDomain.js','commercialPracticeSeed.js','commercialPracticeStore.js']) copy(f);
  copy('test-support/referenceDb.cjs');
  copy('test-support/transactionalFirestore.js');
  for (const file of targets[name].tests) copy(file);
  const output=runTest(['--test','--test-reporter=tap',...targets[name].tests]);
  const passed=Number(output.match(/^# pass (\d+)/m)?.[1]);
  assert.ok(passed===targets[name].testCount && /^# fail 0$/m.test(output) && /^# skipped 0$/m.test(output));
  console.log('TEST678',name,passed,'passed');
}
// Read only numbering metadata. No customer details, claims or writes.
async function verifyExistingSeries(){
 const base='https://firestore.googleapis.com/v1/projects/'+PROJECT+'/databases/(default)/documents/commercialWorkspaces/DEMAC/';
 const auth=cloud(['auth','print-access-token']).trim();
 async function get(path,keys){
   const url=new URL(base+path);
   for(const key of keys) url.searchParams.append('mask.fieldPaths',key);
   const res=await fetch(url,{headers:{Authorization:'Bearer '+auth},redirect:'error',signal:AbortSignal.timeout(20000)});
   if(res.status===404){
     assert.equal((await res.json()).error?.status,'NOT_FOUND');
     return null;
   }
   assert.equal(res.status,200,'Cannot verify numbering metadata');
   return (await res.json()).fields||{};
 }
 for(const [prefix,start] of [['INV',693594],['EST',485446]]){
   const head=await get('counters/'+prefix,['start','startDate','year','last','shortYear','shortLast']);
   let next=start;
   if(head){
     assert.ok(!head.shortYear&&!head.shortLast,'Series already transitioned');
     const year=head.year?.stringValue;
     const last=Number(head.last?.integerValue);
     assert.ok(/^\d{4}$/.test(year)&&Number.isSafeInteger(last)&&last>0&&last<999999,'Invalid counter');
     assert.ok(Number(head.start?.integerValue)===start&&head.startDate?.stringValue==='2026-12-18','Series settings changed');
     const mirror=await get('counters/'+prefix+'-'+year,['last','continuous','shortLast']);
     assert.ok(mirror?.continuous?.booleanValue===true&&Number(mirror.last?.integerValue)===last&&!mirror.shortLast,'Annual counter mismatch');
     next=Math.max(start,last+1);
   }
   const first=prefix+'-'+(prefix==='INV'?2027:next);
   assert.ok(await get('documents/'+first,['id'])===null,'Proposed identifier occupied');
   console.log('SERIES678',prefix,head?'legacy position verified':'no continuous position', 'proposed ID free');
 }
}

let step='start';
async function main(){
 const [mode,name]=process.argv.slice(2);
 assert.ok(['check','publish'].includes(mode) && Object.hasOwn(targets,name));
 gate();
 const tmp=process.env.RUNNER_TEMP;
 assert.ok(path.isAbsolute(tmp));
 const out=fs.mkdtempSync(path.join(tmp,'schedule-'));
 const receipt=path.join(tmp,'receipt678.json');
 const store=createSourceStorage({out,cloud,sourceSha:sha});
 step='inspect active function';
 const cfg=inspectConfig(name,cloud);
 assert.equal(cfg.fn.state,'ACTIVE');
 const spec=targets[name];
 const source=cfg.fn.buildConfig.source.storageSource;
 const prev=mode==='publish'?JSON.parse(fs.readFileSync(path.join(tmp,'audited','receipt678.json'))):null;
 if(prev){assert.equal(prev.name,name);assert.equal(prev.release,sha);assert.equal(prev.commit,PRODUCT);requireSameTarget(prev,cfg,name);}
 else assert.equal(cfg.fn.serviceConfig.revision,spec.revision,'Different active revision');
 step='check source';
 const current=store.download(prev?.source||source,name);

 assert.equal(cfg.fn.serviceConfig.environmentVariables?.DEMAC_COMMERCIAL_ENABLED,'true','Commercial activation drift');
 const beforeHash=runtimeSourceHash(current.files);
 assert.equal(beforeHash,'410b76354cbdfb9d93f8c876c8f08046a624f9a7a2b877062ff39dde4f92f4dc','Unexpected commercial workspace runtime after #676');
 if(name==='commercialWorkspace'){
   for(const [key,value] of Object.entries({DEMAC_COMMERCIAL_START_DATE:'2026-12-18',DEMAC_COMMERCIAL_INVOICE_START:'693594',DEMAC_COMMERCIAL_ESTIMATE_START:'485446'})){
     assert.equal(cfg.fn.serviceConfig.environmentVariables[key],value,'Series config drift');
   }
 }
 step='read existing series';
 await verifyExistingSeries();
 const candidate=path.join(out,'candidate');
 const candidateHash=assemble(current,candidate,name);
 const proof={name,release:sha,commit:PRODUCT,revision:spec.revision,source:current.source,sourceHash:beforeHash,candidateHash,
   configHash:cfg.configHash,iamHash:cfg.iamHash,schedulerHash:cfg.schedulerHash};
 if(prev)assert.deepEqual(proof,prev,'Preflight drift');
 const before={...proof,fn:{serviceConfig:{revision:proof.revision}}};
 step='isolate and test candidate';
 validateRuntime(root,out,name,candidate);
 assert.equal(runtimeSourceHash(manifest(candidate)),candidateHash);
 console.log('LIVE678',name,'verified input',spec.revision,'candidate',candidateHash);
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
 {
   const url='https://us-central1-demac-corporation.cloudfunctions.net/commercialWorkspace';
   for(const Origin of ['https://demac-aruba.com','https://www.demac-aruba.com']){
     const headers={Origin,'Content-Type':'application/json','Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'authorization,content-type'};
     const pre=await fetch(url,{method:'OPTIONS',redirect:'error',headers,signal:AbortSignal.timeout(30000)});
     assert.equal(pre.status,204);
     const r=await fetch(url,{method:'POST',headers,redirect:'error',body:JSON.stringify({action:'list_accounts',data:{}}),signal:AbortSignal.timeout(30000)});
     assert.equal(r.status,401);
     assert.equal((await r.json()).error.code,'unauthenticated');
   }
   const bad=await fetch(url,{method:'OPTIONS',headers:{Origin:'https://unauthorized.invalid'},redirect:'error',signal:AbortSignal.timeout(30000)});
   assert.equal(bad.status,403);
   console.log('LIVE678',name,'OPTIONS 204 anonymous 401 untrusted origin 403');
 }
 proof.verified=true;save();
 console.log('LIVE678',name,'ACTIVE',proof.active,'traffic and configuration confirmed',candidateHash);
}
main().catch(e=>{console.error('FAIL678',step,safeProblem(e));process.exitCode=1});
