'use strict';
// Health checks only. No messages, identifiers, contact or account data.
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
async function main(){
 assert.equal(process.env.GITHUB_REF_NAME,'release/appointment-exchange-662-audit');
 assert.equal(process.env.GITHUB_REPOSITORY,'demac-aruba/demac-corporation');
 assert.equal(process.env.GITHUB_EVENT_NAME,'push');
 const cmd=(name,args)=>execFileSync(name,args,{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
 assert.equal(cmd('git',['rev-parse','HEAD']),process.env.GITHUB_SHA);
 assert.equal(cmd('git',['ls-remote','origin','refs/heads/main']).split(/\s/)[0],'9074a7e8229bfe2bd3a7431e8c81b68795bb1e45');
 const auth=cmd('gcloud',['auth','print-access-token']);
 const read=async(path,fields)=>{
   const query=new URLSearchParams(); for(const field of fields)query.append('mask.fieldPaths',field);
   const resp=await fetch('https://firestore.googleapis.com/v1/projects/demac-corporation/databases/(default)/documents/'+path+'?'+query,{method:'GET',redirect:'error',signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+auth}});
   if(resp.status===404)return null;
   if(!resp.ok){console.log('HEALTH662 HTTP',resp.status);throw Error();}
   return (await resp.json()).fields||{};
 };
 const [settings,gate,pulse]=await Promise.all([read('businessSettings/whatsapp',['transactionalProvider','transactionalOutboundEnabled']),read('whatsappReconnectControl/dispatch',['status','paused']),read('whatsappReconnectControl/bridge',['lastLiveAtMs','lastSeenAtMs'])]);
 const fresh=v=>{const ms=Number(v?.integerValue??v?.doubleValue);return Number.isFinite(ms)&&Math.abs(Date.now()-ms)<60000;};
 console.log('HEALTH662',JSON.stringify({transportSupported:String(settings?.transactionalProvider?.stringValue||'').trim().toLowerCase()!=='meta',outboundEnabled:settings?.transactionalOutboundEnabled?.booleanValue!==false,controlPresent:Boolean(gate),connected:gate?.status?.stringValue==='connected',unpaused:gate?.paused?.booleanValue===false,seenInLastMinute:fresh(pulse?.lastSeenAtMs),liveInLastMinute:fresh(pulse?.lastLiveAtMs)}));
}
main().catch(()=>{console.error('HEALTH662 unable to verify');process.exitCode=1});
