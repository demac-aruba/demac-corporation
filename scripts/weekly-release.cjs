'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const {manifest} = require('./appointment-finance-release-audit.cjs');
const {applyHunks,runRelease} = require('./internal-van-blocks-release.cjs');
const BASE = 'ca8f202be0d1d3c9ecc5b5f856e25f29ec252ec0';
const PRODUCT = '55fefc892394450caacd2d4b60d0a21f127930aa';
const RELEASE = 'release/van-weekly-schedule';
const common = ['vanRosterHistory','bookingSchedulingPrimitives','bookingCapacityAvailability'];
const target = (additional, tests, archived = []) => {
  const updatedTests = ['weeklyProductionReader',...tests].map(f=>f+'.test.js');
  return {files:[...common,...additional].map(f=>f+'.js').sort(),
    tests:[...updatedTests,...archived.map(f=>f+'.test.js')],updatedTests};
};
const technician = target(['technicianScheduleAvailability'],['technicianScheduleAvailability']);
const customer = target(['bookingAuthoritySchedulingProvider'],['bookingAuthoritySchedulingProvider'],['bookingCapacityAvailability','demacCustomerAgentTools']);
const targets = {
  processCustomerAgentInbound:customer,
  processCustomerAgentReactivation:customer,
  sendDailyTechnicianSchedules:technician,
  queueAppointmentConfirmation:technician,
  notifyBookingReferenceUpdate:technician,
  projectAuthority:target(['bookingProjectHistoricalCapacity'],['bookingProjectHistoricalCapacity','projectRecords']),
  workOrderApplication:target(['bookingRestDayOvertime','workOrderApplicationService'],['workOrderApplicationService']),
  officeBookingAuthority:target([
    'bookingAdhocSupport','bookingAuthoritySchedulingProvider','bookingOperationalMove','bookingOperationalMoveOvertime',
    'bookingRegularHistoricalCapacity','bookingRestDayOvertime','internalVanBlocks','officeBookingAuthorityFacade',
    'technicianScheduleAvailability','vanRosterAuthority','vanWeeklyScheduleAuthority'
  ],['vanWeeklyScheduleAuthority','vanRosterAuthority','bookingAuthoritySchedulingProvider','bookingCapacityAvailability',
    'bookingAdhocSupport','bookingOperationalMove','bookingRegularHistoricalCapacity','officeBookingAuthority','technicianScheduleAvailability']),
};
const legacyCapacity = new Set([
 'f3f4523e6fc00385b975f87d77b6ed6ed7fa30e4',
 'a95d445947d91cfe42da222222fb567583a18556',
 '49098291566d35a998a20b766baac5910be9eb5b',
]);
const git = (...args)=>execFileSync('git',args,{encoding:'utf8',stdio:['ignore','pipe','pipe']});
const digest = files => createHash('sha256').update(JSON.stringify(Object.fromEntries(Object.entries(files).sort(([a],[b])=>a<b?-1:a>b?1:0)))).digest('hex');
function verifyProduct(publish) {
  const main = git('ls-remote','origin','refs/heads/main').trim().split(/\s/)[0];
  assert.match(main,/^[a-f0-9]{40}$/);
  if (publish || main!==BASE) assert.equal(git('rev-parse',main+'^{tree}').trim(),PRODUCT,'Unreviewed main tree');
  const changed=git('diff','--name-only',BASE,PRODUCT,'--','functions/').trim().split('\n').filter(f=>/^functions\/\w+\.js$/.test(f));
  assert.deepEqual(changed.sort(),[...new Set(Object.values(targets).flatMap(t=>t.files.map(f=>'functions/'+f)))].sort());
  assert.equal(git('diff','--name-only',PRODUCT,'HEAD','--','functions/','firestore.rules').trim(),'functions/weeklyProductionReader.test.js');
}
// Earlier capacity packages predate routeVisit. Apply the exact reviewed
// additions/deletions to those pinned files, leaving their routing untouched.
function capacityChange(input, diff) {
  let output=input;
  const hunks=diff.split(/^@@ .+?@@.*\n/gm).slice(1);
  assert.equal(hunks.length,4);
  for(const hunk of hunks) {
    const lines=hunk.trimEnd().split('\n');
    assert.ok(lines.every(l=>l.startsWith('-')||l.startsWith('+')));
    const side=sign=>lines.filter(l=>l.startsWith(sign)).map(l=>l.slice(1)+'\n').join('');
    const from=side('-'), to=side('+');
    assert.ok(from && to && output.split(from).length===2,'Missing or duplicate capacity anchor');
    output=output.replace(from,()=>to);
  }
  return output;
}
function prepareSource(root, baseline, candidate, files, name, base=BASE, product=PRODUCT) {
  assert.deepEqual(files,targets[name].files);
  fs.cpSync(baseline,candidate,{recursive:true});
  const before=manifest(baseline), reverse=[];
  for(const file of files) {
    const src='functions/'+file, dest=path.join(candidate,file);
    const patch=(back=false,level=3)=>git('diff','--no-ext-diff','-U'+level,...(back?[product,base]:[base,product]),'--',src);
    assert.ok(patch(),'No approved edits for '+file);
    if(file==='vanRosterHistory.js' && !before[file]) {
      assert.ok(['projectAuthority','sendDailyTechnicianSchedules','queueAppointmentConfirmation','notifyBookingReferenceUpdate'].includes(name));
      fs.writeFileSync(dest,git('show',product+':'+src),{flag:'wx'});
      reverse.push(dir=>fs.unlinkSync(path.join(dir,file)));
    } else if(file==='bookingCapacityAvailability.js' && legacyCapacity.has(git('hash-object',dest).trim())) {
      const transform=(dir,back)=>{
        const target=path.join(dir,file);
        fs.writeFileSync(target,capacityChange(fs.readFileSync(target,'utf8'),patch(back,0)));
      };
      transform(candidate,false);
      reverse.push(dir=>transform(dir,true));
    } else {
      applyHunks(candidate,patch(),file);
      reverse.push(dir=>applyHunks(dir,patch(true),file));
    }
  }
  const after=manifest(candidate);
  assert.deepEqual(Object.keys(after).filter(f=>after[f]!==before[f]).sort(),files);
  for(const file of Object.keys(before)) assert.ok(Object.hasOwn(after,file));
  const restore=candidate+'-reverse';
  fs.cpSync(candidate,restore,{recursive:true});
  try {
    for(const undo of reverse.reverse()) undo(restore);
    assert.deepEqual(manifest(restore),before,'Rollback must restore every original file');
  } finally {fs.rmSync(restore,{recursive:true,force:true});}
  return digest(after);
}
module.exports={targets,prepareSource,capacityChange,verifyProduct,BASE,PRODUCT};
if(require.main===module) {
  const [mode,name]=process.argv.slice(2);
  assert.ok(['audit','publish'].includes(mode) && Object.hasOwn(targets,name));
  const publish=mode==='publish';
  // The customer archive ships v16 with an obsolete v15 test. Use its
  // original v16 suite plus both new date-race tests in a validation copy only.
  if (name.startsWith('processCustomerAgent')) {
    const ref='8dbf5cb03e5ad39833f7ae6791a5e9ccdf796f1d';
    const file='functions/bookingAuthoritySchedulingProvider.test.js';
    const suite=git('show',ref+':'+file);
    const tests=git('show',PRODUCT+':'+file);
    const prior=git('show',BASE+':'+file);
    assert.ok(tests.startsWith(prior));
    assert.match(suite,/provider exposes canonical provider v16/);
    assert.equal(git('rev-parse',ref+':functions/bookingAuthoritySchedulingProvider.js').trim(),'fc69cc7d53d6b2cf18d6514d17a605f8b2b959fa');
    fs.writeFileSync(file,suite+tests.slice(prior.length));
  }
  const plan={
    branches:publish?[RELEASE]:['audit/van-weekly-schedule',RELEASE],
    isPublish:()=>publish,exactRefs:branch=>[branch],verifyProduct:()=>verifyProduct(publish),
    output:()=> 'weekly-'+mode,targets:{[name]:targets[name]},
    prepareSource(root, baseline, candidate, files, target) {
      if (target.startsWith('processCustomerAgent')) {
        const src=path.join(baseline,'bookingAuthoritySchedulingProvider.js');
        assert.equal(git('hash-object',src).trim(),'fc69cc7d53d6b2cf18d6514d17a605f8b2b959fa');
      }
      return prepareSource(root,baseline,candidate,files,target);
    },
    probeAction:'save_van_weekly_schedule',
  };
  runRelease(plan).catch(error=>{console.error(String(error.message).split('\n')[0].slice(0,320));process.exitCode=1;});
}
