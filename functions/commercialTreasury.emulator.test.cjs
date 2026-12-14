'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {Firestore} = require('@google-cloud/firestore');
const {createCommercialWorkspace} = require('./commercialWorkspace');
const {stockFunds, summarizeReplenishment} = require('./commercialReplenishmentSummary');

test('the treasury calculation uses one read time and fresh authorization across cash and stock', async t => {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/);
  const db = new Firestore({projectId:'demo-treasury-'+randomUUID().slice(0,8)});
  t.after(()=>db.terminate());
  const date='2026-12-14', range={from:date,to:date,limit:1};
  const workspace=createCommercialWorkspace({db,getConfig:()=>({enabled:true,startDate:date}),clock:()=>new Date(date+'T16:00:00Z')});
  const call=(action,data,uid='finance')=>workspace.execute(uid,{action,data,requestId:randomUUID()});
  const profile=db.doc('users/finance');
  await profile.set({active:true,role:'finance'});
  await call('save_replenishment_opening',{expectedVersion:0,date,reason:'Prueba de corte',
    buckets:Object.fromEntries(stockFunds.map(k=>[k,{physicalCents:0,cashCents:0,transferredCents:0}]))});
  const event={movementId:'S1',type:'stock_damage',date,itemKind:'material',itemId:'Tape',
    amountCents:11500,bucket:'consumables'};
  await db.doc('commercialWorkspaces/DEMAC/stockReplenishmentEvents/S1').set(event);
  const first=await call('get_cash_distribution',range);
  await call('save_replenishment_transfer',{expectedVersion:0,bucket:'consumables',reason:'Prueba de separación',
    reference:'demo',bankDate:date,coverageDate:date,amountCents:9500,fromCashCents:0});
  const last=await call('get_cash_distribution',{...range,cursor:first.nextCursor});
  const cursor=last.replenishmentCursor;
  assert.equal(last.nextCursor,null);
  assert.ok(cursor);
  assert.equal(last.asOf,first.asOf);
  await profile.update({active:false});
  await assert.rejects(call('get_stock_replenishment',{...range,cursor}),{code:'permission-denied'});
  await profile.update({active:true});
  await assert.rejects(call('get_stock_replenishment',{...range,cursor,from:'2026-12-13'}),{code:'report_cursor'});
  async function due(cursor) {
    const entries=[];
    let page;
    const pinned=Boolean(cursor);
    do {
      page=await call('get_stock_replenishment',{...range,cursor});
      if(pinned) assert.equal(page.asOf,first.asOf);
      entries.push(...page.entries);
      cursor=page.nextCursor;
    } while(cursor);
    return summarizeReplenishment(page.opening,entries,[]).find(f=>f.bucket==='consumables').netDueCents;
  }
  assert.equal(await due(cursor),11500);
  assert.equal(await due(null),2000);
});
