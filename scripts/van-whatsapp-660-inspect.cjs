'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process');
const {createSourceStorage}=require('./whatsapp-reconnect-source-storage.cjs');
const {safeProblem}=require('./whatsapp-reconnect-source-release.cjs');
const {applyHunks}=require('./internal-van-blocks-release.cjs');
const base='5d3406e7f6cef3ef350b1ad8cccebeaeae2a0605', release='69646a5a99499d85cc17a4157c2d2301dc325ff9';
const run=(cmd,args)=>execFileSync(cmd,args,{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:90000});
const git=(...args)=>run('git',args);
const cloud=args=>run('gcloud',args);
assert.equal(process.env.GITHUB_REF,'refs/heads/audit/van-whatsapp-660');
assert.equal(git('ls-remote','origin','refs/heads/main').split(/\s/)[0],release);
const out=fs.mkdtempSync(path.join(process.env.RUNNER_TEMP,'inspect-'));
const storage=createSourceStorage({out,cloud,sourceSha:process.env.GITHUB_SHA});
const files=["data/message-copy-catalog.json","technicianDailyScheduleService.js","technicianDailySchedules.js","vanScheduleCommunicationAuthority.js","whatsappMonitorService.js","whatsappReconnectDispatch.js","whatsappTransactionalService.js","bookingSchedulingPrimitives.js","bookingCapacityAvailability.js","technicianScheduleAvailability.js","vanRosterHistory.js","messageCopy.js","messageCopyStore.js","bookingLocationDisplay.js","bookingVisitReferences.js"];
const jobs=["sendDailyTechnicianSchedules","officeBookingAuthority","messageCopySettings","wacliOutboundPoll","whatsappMessagingMonitorTick"];
async function inspect(name) {
 const args=['functions','describe',name,'--gen2','--region=us-central1','--project=demac-corporation','--format=json'];
 const fn=JSON.parse(cloud(args));
 assert.equal(fn.name,'projects/demac-corporation/locations/us-central1/functions/'+name);
 assert.equal(fn.state,'ACTIVE');assert.equal(fn.buildConfig.entryPoint,name);
 const current=storage.download(fn.buildConfig.source.storageSource,name);
 const result={};
 for (const file of files) {
  const dest=path.join(current.directory,file);
  if(!fs.existsSync(dest)){result[file]='absent';continue;}
  const blob=git('hash-object',dest).trim();
  const src='functions/'+file;
  let status=blob===git('rev-parse',base+':'+src).trim()?'base':blob===git('rev-parse',release+':'+src).trim()?'updated':'variant';
  if(status==='variant'){
   const diff=git('diff',base,release,'--',src);
   if(diff)try{applyHunks(current.directory,diff,file);status='applicable'}catch{status='conflict'}
  }
  result[file]=status==='base'?'base':status+' '+blob;
 }
 console.log('CHECK660',name,fn.serviceConfig.revision,JSON.stringify(result));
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
async function checkAll(){
 for(const name of jobs){
  try{
    if(name==='whatsappMessagingMonitorTick' && await monitorAbsent()){console.log('CHECK660',name,'confirmed absent');continue}
    await inspect(name);
  }catch(e){console.log('CHECK660',name,safeProblem(e));process.exitCode=1;}
 }
}
checkAll().catch(()=>{process.exitCode=1;});
