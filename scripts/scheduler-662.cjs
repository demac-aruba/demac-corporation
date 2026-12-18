'use strict';
// Read-only inspection of reviewed runtime modules.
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

const branch='release/appointment-exchange-662-audit';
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
 assert.equal(git('rev-parse','HEAD^{tree}').length,40);
 assert.equal(git('rev-parse','HEAD^'),'346f7306181a8cc4fe20e495984dd536c189dea0');
}
const { discoverAbsentMonitors,inventoryPath }=require('./whatsapp-reconnect-monitor-presence.cjs');
const location='projects/demac-corporation/locations/us-central1';
let token;
async function api(suffix,method='GET',body){
 assert.ok(suffix.startsWith(location+'/')||method==='GET'&&suffix.split('?')[0]===inventoryPath);
 assert.equal(method,'GET');if(!token)token=cloud(['auth','print-access-token']).trim();
 const result=await fetch('https://cloudfunctions.googleapis.com/v2/'+suffix,{method,headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},redirect:'error',signal:AbortSignal.timeout(40000),...(body?{body:JSON.stringify(body)}:{})});
 if(!result.ok){const data=await result.json().catch(()=>null);throw Object.assign(Error('Cloud API HTTP '+result.status),{httpStatus:result.status,rpcStatus:data?.error?.status});}
 return result.json();
}
async function operations(){
 let page;const all=[];do{const r=await api(location+'/operations?pageSize=100'+(page?'&pageToken='+encodeURIComponent(page):''));all.push(...(r.operations||[]));page=r.nextPageToken;}while(page);return all;
}
const monitorAbsent=async()=> (await discoverAbsentMonitors({read:p=>api(p),operations})).has('whatsappMessagingMonitorTick');
async function main(){
 gate();
 const name=process.argv[3];
 assert.ok('wacliOutboundPoll, wacliOutboundAck, queueAppointmentConfirmation, sendDailyAppointmentReminders, officeBookingAuthority, whatsappMessagingObserveOrder'.split(', ').includes(name));
 if(name==='whatsappMessagingObserveOrder'&&await monitorAbsent())return console.log('AUDIT662',name,'confirmed absent');
 const cfg=require('./whatsapp-reconnect-source-release.cjs').inspectConfig(name,cloud);
 assert.equal(cfg.fn.state,'ACTIVE');
 const out=fs.mkdtempSync(path.join(process.env.RUNNER_TEMP,'read-'));
 const store=createSourceStorage({out,cloud,sourceSha:sha});
 const current=store.download(cfg.fn.buildConfig.source.storageSource,name);
 console.log('AUDIT662',name,cfg.fn.serviceConfig.revision);
 const files=git('diff','--name-only','8c5f9117f7e13e24f3adda87c227190e908d0ed5','346f7306181a8cc4fe20e495984dd536c189dea0','--','functions/').split('\n').filter(x=>x.endsWith('.js')&&!x.includes('.test.')).map(x=>x.slice(10));
 files.push('bookingAuthorityCore.js','appointmentCommunicationAuthority.js','propertyLocations.js','bookingLocationDisplay.js','operatingCalendarService.js','data/message-copy-catalog.json','whatsappReferenceBundle.js','officeBookingAuthorityFacade.js','package-lock.json');
 for(const f of files){
 const file=path.join(current.directory,f);
 let result='MISSING';
 if(fs.existsSync(file)){
 const active=git('hash-object',file);
 try{result=active===git('rev-parse','8c5f9117f7e13e24f3adda87c227190e908d0ed5:functions/'+f)?'base':active}catch{result=active}
 }
 console.log('SRC662',f,result);
 }
}
main().catch(e=>{console.error('FAIL662',safeProblem(e));process.exitCode=1});