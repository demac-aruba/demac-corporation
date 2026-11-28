// Apply this PR's reviewed hunks to each function's actual running package.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');
const {manifest} = require('./appointment-finance-release-audit.cjs');
const {safePaths, isolatedTestEnv, configHash} = require('./booking-dwelling-release.cjs');
const {validateAttendanceCandidate} = require('./employee-split-candidate.cjs');
const {createZip, retainZip, sourceVerifier} = require('./appointment-finance-transport.cjs');
const {verifyPrivateBucket, verifyInheritedPolicies} = require('./appointment-finance-prepare.cjs');
const {updateSource} = require('./appointment-finance-source-update.cjs');
const {verifyTraffic} = require('./appointment-finance-release.cjs');

const BASE = '32337f07d58322040976fa55e89651bd4c6234bf';
const PROJECT = 'demac-corporation';
const BUCKET = 'gcf-v2-sources-1053571783393-us-central1';
const REGION = 'us-central1';
const shared = ['bookingCapacityAvailability.js','bookingAuthoritySchedulingProvider.js','bookingAuthorityAppointmentLifecycle.js'];
const agent = {files: shared, tests: ['bookingAuthoritySchedulingProvider.test.js','bookingCapacityAvailability.test.js','demacCustomerAgentTools.test.js']};
// Upgrade the consumers before enabling creation of the first block in Office.
const targets = {
  processCustomerAgentInbound: agent, processCustomerAgentReactivation: agent,
  projectAuthority: {files:['projectHistoricalBooking.js'], tests:['projectRecords.test.js','bookingProjectHistoricalCapacity.test.js']},
  officeBookingAuthority: {files:[...shared,'bookingOperationalMove.js','internalVanBlocks.js','officeBookingAuthority.js'],
    tests:['bookingAdhocSupport.test.js','bookingCapacityAvailability.test.js','bookingAuthorityAppointmentLifecycle.test.js','bookingOperationalMove.test.js','officeBookingAuthority.test.js']},
};
const run = (command,args,options={}) => execFileSync(command,args,{encoding:'utf8',stdio:['pipe','pipe','pipe'],maxBuffer:50*1024*1024,...options});
const stable = v => v && typeof v === 'object' ? Array.isArray(v) ? v.map(stable) : Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])) : v;
const hash = v => crypto.createHash('sha256').update(Buffer.isBuffer(v)||typeof v==='string'?v:JSON.stringify(stable(v))).digest('hex');
const cloud = args => run('gcloud',args);
const json = args => JSON.parse(cloud([...args,'--format=json']));

function applyHunks(directory, diff, file) {
  try {
    run('git',['apply','--no-index','-p2','--check','-'],{cwd:directory,input:diff});
    run('git',['apply','--no-index','-p2','-'],{cwd:directory,input:diff});
  } catch {
    throw Error('Release hunk conflicts with deployed ' + file + '; inspect live delta before proceeding');
  }
}
function prepareSource(root,baseline,candidate,files) {
  fs.cpSync(baseline,candidate,{recursive:true});
  const original = manifest(baseline);
  for (const file of files) {
    const diff = run('git',['diff',BASE,'HEAD','--','functions/'+file],{cwd:root});
    assert.ok(diff,'Expected reviewed change to '+file);
    applyHunks(candidate,diff,file);
  }
  const after = manifest(candidate);
  assert.deepEqual(Object.keys(after).filter(f=>after[f]!==original[f]).sort(),[...files].sort());
  for (const file of Object.keys(original)) assert.ok(Object.hasOwn(after,file));
  return hash(after);
}
function privacy(sha) {
  const bucket=json(['storage','buckets','describe','gs://'+BUCKET]);
  const policy=json(['storage','buckets','get-iam-policy','gs://'+BUCKET]);
  verifyPrivateBucket(bucket,policy);
  const evidence={sourceSha:sha,recoveryBucketConfigHash:hash(bucket),recoveryBucketPolicyHash:hash(policy)};
  if ((bucket.public_access_prevention??bucket.iamConfiguration?.publicAccessPrevention)==='enforced') {
    evidence.inheritedPrivacy={mode:'bucket-public-access-prevention'}; return evidence;
  }
  try {
    const p=json(['org-policies','describe','constraints/storage.publicAccessPrevention','--effective','--project='+PROJECT]);
    if (p.spec?.rules?.length && p.spec.rules.every(r=>r.enforce===true && !r.condition)) {
      evidence.inheritedPrivacy={mode:'effective-public-access-prevention',policyHash:hash(p)}; return evidence;
    }
  } catch { /* verify the complete ancestor policies instead */ }
  const policies=json(['projects','get-ancestors',PROJECT]).map(a=>{
    const kind=String(a.type).toLowerCase();
    assert.ok(['project','folder','organization'].includes(kind));
    return json([...(kind==='project'?['projects']:kind==='folder'?['resource-manager','folders']:['organizations']),'get-iam-policy',String(a.id)]);
  });
  const ancestors=json(['projects','get-ancestors',PROJECT]); verifyInheritedPolicies(ancestors,policies);
  evidence.inheritedPrivacy={mode:'complete-ancestry-iam',levels:ancestors.length,policyHashes:policies.map(hash)};return evidence;
}
async function main() {
  const {GITHUB_REF_NAME:branch,GITHUB_REPOSITORY:repo,GITHUB_SHA:sha,RUNNER_TEMP:tmp}=process.env;
  assert.equal(repo,'demac-aruba/demac-corporation');
  assert.ok(['audit/internal-van-blocks','release/internal-van-blocks'].includes(branch));
  assert.ok(path.isAbsolute(tmp)); assert.equal(process.versions.node.split('.')[0],'22');
  const deploy=branch.startsWith('release/');
  const gate=()=>{
    assert.equal(run('git',['rev-parse','HEAD']).trim(),sha);
    for (const ref of deploy ? [branch,'main'] : [branch]) assert.equal(run('git',['ls-remote','origin','refs/heads/'+ref]).split(/\s/)[0],sha);
  };
  gate();
  const root=process.cwd(),out=path.join(tmp,'internal-blocks');fs.mkdirSync(out);
  const tree=run('git',['rev-parse','HEAD^{tree}']).trim();
  const summary={mode:deploy?'publish':'audit',tree,stage:'preflight',functions:[]};
  const save=()=>fs.writeFileSync(path.join(out,'summary.json'),JSON.stringify(summary,null,2));
  save();
  const audited=deploy?JSON.parse(fs.readFileSync(path.join(tmp,'prior-audit','summary.json'))):null;
  if(deploy){assert.equal(audited.mode,'audit');assert.equal(audited.stage,'complete');assert.equal(audited.tree,tree);}
  const scope=['--region='+REGION,'--project='+PROJECT];
  let downloadId=0;
  const download=(source)=>{
    assert.equal(source.bucket,BUCKET);assert.ok(source.object);assert.match(String(source.generation),/^\d+$/);
    const directory=path.join(out,'package-'+(++downloadId));const zip=directory+'.zip';
    cloud(['storage','cp','gs://'+BUCKET+'/'+source.object+'#'+source.generation,zip,'--quiet']);
    safePaths(run('unzip',['-Z1',zip]).trim().split('\n'));fs.mkdirSync(directory);run('unzip',['-q',zip,'-d',directory]);
    return {directory,sourceHash:hash(manifest(directory)),archiveHash:hash(fs.readFileSync(zip))};
  };
  const inspect=(name,allowFailed=false)=>{
    const fn=json(['functions','describe',name,'--gen2',...scope]);
    if(!allowFailed)assert.equal(fn.state,'ACTIVE');
    assert.equal(fn.buildConfig.entryPoint,name);assert.equal(fn.buildConfig.runtime,'nodejs22');
    const service=fn.serviceConfig.service.split('/').pop();
    if(fn.state==='ACTIVE')verifyTraffic(json(['run','services','describe',service,...scope]),fn.serviceConfig.revision);
    return {fn,configHash:configHash(fn),iamHash:hash(json(['run','services','get-iam-policy',service,...scope]))};
  };
  const prepared=[];
  for(const [name,{files,tests}] of Object.entries(targets)){
    console.log('Checking '+name);
    const expected=audited?.functions.find(i=>i.name===name);
    const current=inspect(name);
    const source=expected?.source??current.fn.buildConfig.source.storageSource;
    const baseline=download(source);
    const candidate=path.join(out,name);
    const candidateHash=prepareSource(root,baseline.directory,candidate,files);
    const record={name,source,sourceHash:baseline.sourceHash,candidateHash,configHash:current.configHash,iamHash:current.iamHash,
      revision:expected?.revision??current.fn.serviceConfig.revision};
    if(deploy){
      for(const key of Object.keys(record))assert.deepEqual(record[key],expected[key],name+' drift: '+key);
      const active=download(current.fn.buildConfig.source.storageSource);
      assert.ok(active.sourceHash===record.candidateHash || (active.sourceHash===record.sourceHash && current.fn.serviceConfig.revision===record.revision));
    }
    const testRoot=path.join(out,'tests-'+name);fs.mkdirSync(testRoot);
    const result=validateAttendanceCandidate({source:candidate,root,out:testRoot,env:isolatedTestEnv(process.env),candidate:true,reconstruct:false,
      name:name+'-candidate',selectedTests:tests,updatedTests:tests,smokeScript:name==='officeBookingAuthority'?'booking-dwelling-runtime-smoke.cjs':'internal-van-blocks-smoke.cjs'});
    assert.equal(hash(manifest(candidate)),candidateHash);
    Object.assign(record,{tests:result.testsPassed,dependencyLockHash:result.dependencyLockSha256});
    if(deploy)assert.equal(record.dependencyLockHash,expected.dependencyLockHash);
    summary.functions.push(record);prepared.push({record,baseline,candidate});save();
  }
  if(deploy){
    const retention=privacy(sha);
    const api=async(resource,method='GET',body)=>{
      const response=await fetch('https://cloudfunctions.googleapis.com/v2/'+resource,{method,
        headers:{Authorization:'Bearer '+cloud(['auth','print-access-token']).trim(),...(body?{'Content-Type':'application/json'}:{})},
        ...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(30000)});
      assert.equal(response.status,200,'Cloud source API HTTP '+response.status);return response.json();
    };
    const prefix='projects/'+PROJECT+'/locations/'+REGION;
    // Retain all four recovery packages before publishing any function.
    for(const item of prepared){
      const {record,baseline,candidate}=item;
      const retain=(name,directory,sha256)=>retainZip({name,directory,archive:{sha256},out,prepared:retention,cloud});
      record.recovery=await retain(record.name+'Baseline',baseline.directory,baseline.archiveHash);
      item.transport=await retain(record.name,candidate,createZip(candidate,path.join(out,record.name+'-proof.zip')).sha256);save();
    }
    for(const {record,transport} of prepared){
      const {name}=record;
      const patch={name:prefix+'/functions/'+name,buildConfig:{source:{storageSource:{bucket:BUCKET,object:transport.uri.slice(('gs://'+BUCKET+'/').length),generation:transport.generation}}}};
      const state=({allowFailed=false}={})=>{
        const live=inspect(name,allowFailed);
        assert.equal(live.configHash,record.configHash);assert.equal(live.iamHash,record.iamHash);
        const active=download(live.fn.buildConfig.source.storageSource);
        const alreadyApplied=active.sourceHash===record.candidateHash;
        assert.ok(alreadyApplied || (active.sourceHash===record.sourceHash && live.fn.serviceConfig.revision===record.revision),'Unreviewed running package');
        return {fn:live.fn,alreadyApplied};
      };
      summary.stage='publishing '+name;save();gate();
      const result=await updateSource({patch,baselineRevision:record.revision,inspect:state,
        operations:async()=>{const entries=[];let page;do{const r=await api(prefix+'/operations?pageSize=100'+(page?'&pageToken='+encodeURIComponent(page):''));entries.push(...(r.operations||[]));page=r.nextPageToken;}while(page);return entries;},
        publish:body=>{gate();state();return api(patch.name+'?updateMask=buildConfig.source','PATCH',body);},
        getOperation:op=>api(op),wait:ms=>new Promise(r=>setTimeout(r,ms)),record:()=>{},
        sourceMatches:sourceVerifier({name,transport,downloadHash:source=>download(source).archiveHash})});
      record.publishedRevision=result.fn.serviceConfig.revision;save();
    }
  }
  summary.stage='complete';save();console.log('Verified '+summary.mode+' for '+prepared.length+' function packages.');
}
module.exports={applyHunks,prepareSource,targets};
if(require.main===module)main().catch(e=>{console.error(String(e.message).slice(0,500));process.exitCode=1;});
