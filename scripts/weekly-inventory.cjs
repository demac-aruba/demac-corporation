'use strict';
const {execFileSync:exec}=require('node:child_process');
const run=(cmd,...args)=>exec(cmd,args,{encoding:'utf8',stdio:['ignore','pipe','pipe'],maxBuffer:5e7});
const path=require('node:path'),fs=require('node:fs'),assert=require('node:assert/strict');
const {safePaths}=require('./booking-dwelling-release.cjs');
const {applyHunks}=require('./internal-van-blocks-release.cjs');
const base='ca8f202be0d1d3c9ecc5b5f856e25f29ec252ec0';
const all=run('git','diff','--name-only',base,'HEAD','--','functions/').trim().split('\n').filter(x=>/^functions\/\w+\.js$/.test(x));
const names='officeBookingAuthority workOrderApplication projectAuthority sendDailyTechnicianSchedules queueAppointmentConfirmation notifyBookingReferenceUpdate whatsappMessagingMonitorTick processCustomerAgentInbound processCustomerAgentReactivation whatsappCopilotDraft'.split(' ');
const bucket='gcf-v2-sources-1053571783393-us-central1';
const region='us-central1';
const flags=['--project=demac-corporation'];
let list=JSON.parse(run('gcloud','functions','list','--v2','--regions='+region,...flags,'--format=json(name,state)')).map(f=>f.name.split('/').pop());
console.log('Absent:',names.filter(n=>!list.includes(n)).join(','));
const seen=new Set();
for (const name of names.filter(n=>list.includes(n))) {
  const fn=JSON.parse(run('gcloud','functions','describe',name,'--gen2','--region='+region,...flags,'--format=json(state,buildConfig,serviceConfig.revision)'));
  const src=fn.buildConfig.source.storageSource;
  assert.equal(src.bucket,bucket);assert.match(String(src.generation),/^\d+$/);
  const dir=path.join(process.env.RUNNER_TEMP,name), zip=dir+'.zip';
  fs.mkdirSync(dir);
  run('gcloud','storage','cp','gs://'+bucket+'/'+src.object+'#'+src.generation,zip,'--quiet');
  const gz=fs.readFileSync(zip)[0]===31;
  safePaths((gz?run('tar','-tzf',zip):run('unzip','-Z1',zip)).trim().split('\n'));
  gz?run('tar','-xzf',zip,'-C',dir):run('unzip','-q',zip,'-d',dir);
  const pkg=JSON.parse(fs.readFileSync(path.join(dir,'package.json')));
  console.log('Package',name,fn.state,fn.buildConfig.runtime,fn.serviceConfig.revision,pkg.main,pkg.name);
  const info=[];
  for (const file of all) {
    const short=file.slice(10),dest=path.join(dir,short);
    if(!fs.existsSync(dest)){if(short!=='vanWeeklyScheduleAuthority.js')info.push(short+' absent');continue}
    const sha=run('git','hash-object',dest).trim();
    if(sha===run('git','rev-parse',base+':'+file).trim())continue;
    let status='clean patch';
    try {applyHunks(dir,run('git','diff',base,'HEAD','--',file),short)}catch{status='conflict'}
    const version=run('git','log','--all','--format=%H','--find-object='+sha,'--',file).trim().split('\n').find(c=>{try{return run('git','rev-parse',c+':'+file).trim()===sha}catch{return false}});
    info.push(short+' '+status+' '+sha.slice(0,10)+' '+(version||'local').slice(0,12));
  }
  console.log('Delta',name,info.join(', ')||'baseline');
}
