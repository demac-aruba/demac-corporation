'use strict';
const {test}=require('node:test');
const fs=require('node:fs');
const {execFileSync:exec}=require('node:child_process');
const assert=require('node:assert/strict');
const {targets,capacityChange,prepareSource,BASE,PRODUCT}=require('./weekly-release.cjs');
const git=(...args)=>exec('git',args,{encoding:'utf8',stdio:['ignore','pipe','pipe']});
const before=process.env.GITHUB_ACTIONS?BASE:'HEAD~2';
const after=process.env.GITHUB_ACTIONS?PRODUCT:'HEAD';
test('older capacity packages get the same four edits with no ambiguous matches',()=>{
  const f='functions/bookingCapacityAvailability.js';
  const source=git('show',before+':'+f);
  const diff=git('diff','-U0',before,after,'--',f);
  assert.equal(capacityChange(source,diff),git('show',after+':'+f));
  assert.throws(()=>capacityChange(source+source,diff));
  assert.throws(()=>capacityChange('',diff));
});
test('only Office receives the writer and all package edits reverse cleanly',()=>{
  assert.equal(Object.keys(targets).length,8);
  for(const [name,{files}] of Object.entries(targets)){
    assert.equal(files.includes('vanWeeklyScheduleAuthority.js'),name==='officeBookingAuthority');
    const root=fs.mkdtempSync('/tmp/weekly-test-');
    try{
      fs.mkdirSync(root+'/initial');
      for(const f of files)if(f!=='vanWeeklyScheduleAuthority.js')fs.writeFileSync(root+'/initial/'+f,git('show',before+':functions/'+f));
      prepareSource(process.cwd(),root+'/initial',root+'/patched',files,name,before,after);
      for(const f of files)assert.equal(fs.readFileSync(root+'/patched/'+f,'utf8'),git('show',after+':functions/'+f));
    }finally{fs.rmSync(root,{recursive:true,force:true});}
  }
});
