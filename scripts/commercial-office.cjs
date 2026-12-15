'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path'), crypto=require('node:crypto');
const {execFileSync}=require('node:child_process');
const {manifest}=require('./appointment-finance-release-audit.cjs');
const {runRelease,applyHunks}=require('./commercial-source-update.cjs');
const base='bfbc6a54dcff67417bbe9def6c1d395e84a8d9e8';
const product='21c06dab3bb28c78457d435107f07935a80b1b46';
const shared=['commercialAllocationSettings','commercialCashAllocation','commercialSalesTax'];
const targets={
  officeBookingAuthority:{files:['appointmentCharges','serviceCatalogEditing','inventoryCatalogSku',...shared],
    tests:['appointmentCharges','serviceCatalogEditing','commercialAllocationSettings']},
  inventoryAuthority:{files:['inventoryAuthority','inventoryIncidents','inventoryRolls','inventoryUnits','inventoryReplenishmentValuation',...shared],
    tests:['inventoryAuthority']},
};
for(const plan of Object.values(targets)){
 plan.files=plan.files.map(n=>n+'.js').sort(); plan.tests=plan.tests.map(n=>n+'.test.js');
}
const git=(...args)=>execFileSync('git',args,{encoding:'utf8',stdio:['ignore','pipe','pipe']});
const release='release/commercial-office-656';
function verifyProduct(publish){
 const main=git('ls-remote','origin','refs/heads/main').split(/\s/)[0];
 assert.match(main,/^[0-9a-f]{40}$/);
 if(publish || main!==base) assert.equal(git('rev-parse',main+'^{tree}').trim(),product,'Main must contain only the reviewed release');
 assert.equal(git('diff','--name-only',product,'HEAD','--','functions/','apps/','firestore.rules').trim(),'');
}
function prepareSource(root,baseline,candidate,files,name){
 assert.deepEqual(files,targets[name].files);
 fs.cpSync(baseline,candidate,{recursive:true});
 const before=manifest(baseline), changes=[], reverse=[];
 for(const file of files){
   const src='functions/'+file, dest=path.join(candidate,file);
   const patch=back=>git('diff','--no-ext-diff',...(back?[product,base]:[base,product]),'--',src);
   assert.ok(patch(false),'Missing approved change for '+file);
   const target=git('show',product+':'+src);
   if(before[file]&&fs.readFileSync(dest,'utf8')===target)continue;
   if(!before[file]){
     fs.writeFileSync(dest,target,{flag:'wx'});
     reverse.push(dir=>fs.unlinkSync(path.join(dir,file)));
   }else{
     applyHunks(candidate,patch(false),file);
     reverse.push(dir=>applyHunks(dir,patch(true),file));
   }
   changes.push(file);
 }
 // The older inventory package predates some dependencies of the shared
 // allocation module. Supply only missing direct or transitive modules.
 if(name==='inventoryAuthority'){
   const support=['appointmentChargeEditing','appointmentCharges','appointmentProjectionPricing',
     'bookingSchedulingPrimitives','bookingVanIdentity','fieldOperationsAuthorityCore',
     'fieldOperationsBillingCandidates','fieldOperationsFirestoreData','servicePricingAuthority',
     'vanRosterHistory','vanScheduleGroupIdentity'];
   for(const file of support.map(s=>s+'.js')){
     if(before[file])continue;
     const text=git('show',product+':functions/'+file);
     fs.writeFileSync(path.join(candidate,file),text,{flag:'wx'});
     reverse.push(dir=>fs.unlinkSync(path.join(dir,file)));
     changes.push(file);
   }
 }
 const after=manifest(candidate);
 assert.deepEqual(Object.keys(after).filter(k=>before[k]!==after[k]).sort(),changes.sort());
 assert.ok(Object.keys(before).every(k=>Object.hasOwn(after,k)));
 const copy=candidate+'-reverse';
 fs.cpSync(candidate,copy,{recursive:true});
 try{for(const undo of reverse.reverse())undo(copy);assert.deepEqual(manifest(copy),before);}
 finally{fs.rmSync(copy,{recursive:true,force:true});}
 console.log(name,'reviewed changes',changes.join(', '));
 return crypto.createHash('sha256').update(JSON.stringify(Object.fromEntries(Object.keys(after).sort().map(k=>[k,after[k]])))).digest('hex');
}
if(require.main===module){
 const [mode,name]=process.argv.slice(2);
 assert.ok(['audit','publish'].includes(mode)&&Object.hasOwn(targets,name));
 const publish=mode==='publish';
 runRelease({branches:publish?[release]:['audit/commercial-office-656',release],isPublish:()=>publish,exactRefs:b=>[b],
   verifyProduct:()=>verifyProduct(publish),prepareSource,targets:{[name]:targets[name]},output:()=> 'office-'+mode,
   probeAction:'list_presets'}).catch(e=>{console.error(String(e.message).split('\n')[0].slice(0,280));process.exitCode=1;});
}
