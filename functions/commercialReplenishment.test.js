'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildAllocationSnapshot } = require('./commercialCashAllocation');
const { invoiceRow } = require('./commercialCashReport');
const { summarizeReplenishment, stockFunds } = require('./commercialReplenishmentSummary');
const { writeReplenishment } = require('./commercialReplenishment');

function opening() {
  return {date:'2026-11-30',buckets:Object.fromEntries(stockFunds.map(k=>[k,
    {cashCents:0,physicalCents:0,transferredCents:0}]))};
}
const sku = {bucket:'equipment',itemKind:'product',itemId:'split-12'};
const event = (key,amount,props={})=>({...sku,key,kind:'physical',amountCents:amount,periodCents:amount,movementId:key,...props});
const receipt = (key,amount,props={})=>({...sku,key,kind:'cash',amountCents:amount,periodCents:amount,invoiceId:key,lineId:'line-1',...props});
const bank = (amount,props={})=>({key:'bank',bucket:'equipment',kind:'bank',amountCents:amount,periodCents:amount,...props});
const summary = (entries,base=opening(),warnings=[])=>summarizeReplenishment(base,entries,warnings)[0];
const iso = '2026-12-07T14:00:00.000Z';

test('5000 Afl in store only creates reserve demand when dispatched; returns use the original value',()=>{
  const supply = {bucket:'consumables',itemKind:'material',itemId:'detergent'};
  const row = entries=>summarizeReplenishment(opening(),entries,[])[2];
  assert.equal(row([]).netDueCents,0);
  const dispatch=event('dispatch',120000,supply);
  assert.equal(row([dispatch]).netDueCents,120000);
  assert.equal(row([dispatch,event('return',-20000,supply)]).netDueCents,100000);
  assert.equal(row([dispatch,event('return',-20000,supply),bank(120000,supply)]).excessTransferredCents,20000);
});

test('operating advance once; later cash on the same delivery covers it without another transfer',()=>{
  const early=event('dispatch',400000,{periodCents:0});
  const advance=bank(400000,{periodCents:0});
  assert.equal(summary([early]).advanceNeededCents,400000);
  const delivery=event('van-sale',0,{saleId:'invoice1',matchedPhysicalCents:400000});
  const paid=receipt('invoice1',200000,{deliveryId:'van-sale'});
  let fund=summary([early,advance,delivery,paid]);
  assert.deepEqual([fund.periodPhysicalCents,fund.periodCashCents,fund.netDueCents,fund.coveredByCashCents],[0,200000,0,200000]);
  fund=summary([early,advance,delivery,{...paid,amountCents:400000}]);
  assert.equal(fund.coveredByCashCents,400000);
  assert.equal(fund.netDueCents,0);
});

test('disjoint SKUs add and confirmed independent sales of the same SKU do not offset',()=>{
  const issued=event('sale-A',60000,{saleId:'A',matchedPhysicalCents:60000});
  assert.equal(summary([issued,receipt('B',40000,{itemId:'cassette'})]).netDueCents,100000);
  assert.equal(summary([issued,receipt('B',40000)]).netDueCents,100000);
  const settled=receipt('A',30000,{deliveryId:'sale-A'});
  assert.equal(summary([issued,settled,receipt('B',40000)]).netDueCents,100000);
  assert.equal(summary([issued,settled,receipt('B',40000)]).coveredByCashCents,30000);
});

test('cash before delivery carries over, with separate shortfall and an evidence hold on ambiguous stock',()=>{
  const cash=receipt('A',20000,{periodCents:0});
  assert.equal(summary([cash]).dueFromCashCents,20000);
  assert.equal(summary([cash,event('dispatch',60000)]).netDueCents,null);
  const sale=event('sale',60000,{saleId:'A',matchedPhysicalCents:60000});
  const f=summary([{...cash,deliveryId:'sale'},sale,bank(15000,{fromCashCents:15000})]);
  assert.deepEqual([f.targetCents,f.netDueCents,f.dueFromCashCents,f.advanceNeededCents],[60000,45000,5000,40000]);
  assert.equal(summary([{...cash,deliveryId:'sale'}, {...sale,saleId:'B'}]).netDueCents,null);
  assert.equal(summary([receipt('service',30000,{itemId:''})]).netDueCents,null);
  assert.equal(summary([event('bad return',-3000)]).netDueCents,null);
});

test('opening requires explicit documented balances and category-specific warnings withhold exact figures',()=>{
  assert.equal(summary([],null).netDueCents,null);
  const base=opening();
  base.buckets.equipment.physicalCents=4000;
  assert.equal(summary([],base).netDueCents,null);
  base.positions=[{...sku,cashCents:0,physicalCents:4000}];
  assert.equal(summary([],base).netDueCents,4000);
  assert.equal(summary([],base,[{bucket:'equipment',reason:'movement_cost'}]).netDueCents,null);
  assert.equal(summary([],base,[{bucket:'consumables',reason:'movement_cost'}]).netDueCents,4000);
  assert.throws(()=>summary([event('dispatch',100),event('dispatch',100)]),/duplicada/);
});

function store() {
  const records = new Map();
  const ref = path=>({path,collection:name=>({doc:id=>ref(path+'/'+name+'/'+id)})});
  const root = ref('root');
  const tx = {get:async r=>({data:()=>records.get(r.path)}), set:(r,value)=>records.set(r.path,value)};
  return {records,send:(action,data)=>writeReplenishment({root,tx,action,data,actor:{uid:'fin'},at:iso})};
}
test('bank confirmations carry coverage and real dates, normalized reference, versioned and reversible with audit',async()=>{
  const {send,records}=store();
  await send('save_replenishment_opening',{...opening(),reason:'Bank reconciled to zero',expectedVersion:0});
  const cash={bucket:'materials',reference:'Bank ABC',reason:'Recorded transfer',amountCents:5000,bankDate:'2026-12-07',coverageDate:'2026-12-05',expectedVersion:0};
  const {transfer:first}=await send('save_replenishment_transfer',cash);
  await assert.rejects(send('save_replenishment_transfer',{...cash,reference:'bank   aBc'}),{code:'aborted'});
  const {transfer:second}=await send('save_replenishment_transfer',{...cash,amountCents:5020,expectedVersion:1,reason:'Bank corrected amount'});
  const {transfer:third}=await send('void_replenishment_transfer',{...cash,expectedVersion:2,reason:'Bank reversal'});
  assert.equal(first.id,second.id); assert.equal(third.status,'void');
  assert.equal(records.get('root/stockFundTransfers/'+first.id+'/revisions/2').amountCents,5020);
  assert.equal(records.get('root/stockFundTransfers/'+first.id+'/revisions/3').reason,'Bank reversal');
  await assert.rejects(send('save_replenishment_transfer',{...cash,reference:'Tomorrow',bankDate:'2026-12-08'}),{code:'invalid-argument'});
});

test('old invoice uses frozen per-line policies across two partial payments and apportions every cash cent',async()=>{
  const lines=[{id:'x',kind:'product',inventoryUse:'equipment',catalogItemId:'A',totalCents:601},
    {id:'y',kind:'product',inventoryUse:'equipment',catalogItemId:'B',totalCents:399}];
  const invoice={id:'inv',number:'inv',date:'2026-11-01',type:'invoice',status:'issued',currency:'AWG',totalCents:1000,lines};
  const rules=buildAllocationSnapshot(lines.map((l,i)=>({lineId:l.id,saleCents:l.totalCents,equipmentCostCents:i?100:301,
    materialsCostCents:0,consumablesCostCents:0,profitBps:i?1000:0,taxBps:700,marketingBps:i?300:500})));
  const receipts=[{id:'P1',date:'2026-12-02',status:'recorded',amountCents:431},{id:'P2',date:'2026-12-08',status:'recorded',amountCents:569}];
  const tx={get:async ref=>ref==='pol'?{exists:true,data:()=>({...rules,invoiceId:'inv'})}:{size:0,docs:[]}};
  const args={tx,root:{collection:()=>({doc:()=>'pol'})},doc:{id:'inv',data:()=>invoice,ref:{collection:()=>({limit:()=>'deliveries'})}},
    invoicePayments:async()=>({paymentSummary:{receivedCents:1000},receipts,nextCursor:null})};
  const first=await invoiceRow({...args,period:{from:'2026-11-30',to:'2026-12-05'},replacementPeriodFrom:'2026-11-30'});
  const final=await invoiceRow({...args,period:{from:'2026-11-30',to:'2026-12-12'},replacementPeriodFrom:'2026-12-07'});
  assert.deepEqual(final.entries.map(e=>e.amountCents),[301,100]);
  first.entries.forEach((e,i)=>assert.equal(e.periodCents+final.entries[i].periodCents,final.entries[i].amountCents));
  assert.equal(final.entries.reduce((s,e)=>s+e.amountCents,0),final.cumulative.buckets.equipment.periodCents);
});

test('a pre-opening delivery can cover later collections; independently verified openings preserve attribution',async()=>{
  const {send,records}=store();
  const base=opening();
  const prior={...sku,invoiceId:'INV-0',lineId:'L',deliveryId:'dispatch-0',physicalCents:40000,cashCents:15000};
  base.buckets.equipment={cashCents:15000,physicalCents:40000,transferredCents:40000};
  const req={...base,positions:[prior],reason:'Apertura con comprobantes.',expectedVersion:0};
  await assert.rejects(send('save_replenishment_opening',req),{code:'failed-precondition'});
  records.set('root/documents/INV-0',{type:'invoice'});
  records.set('root/documents/INV-0/fulfillments/L',{status:'delivered',invoiceId:'INV-0',lineId:'L',
    productId:'split-12',movementId:'dispatch-0',updatedAt:'2026-11-26T18:05:00Z'});
  const {opening:saved}=await send('save_replenishment_opening',req);
  const later=receipt('INV-0',25000,{deliveryId:'dispatch-0',lineId:'L'});
  const result=summary([later],saved);
  assert.deepEqual([result.cashCents,result.coveredByCashCents,result.targetCents,result.netDueCents],[40000,40000,40000,0]);
});

test('funding source distinguishes new cash on a different SKU from an earlier operating advance',()=>{
  const separate=event('direct',40000,{saleId:'other',matchedPhysicalCents:40000});
  const entries=[separate,receipt('B',20000,{itemId:'cassette'})];
  const paidByOps=summary([...entries,bank(40000,{fromCashCents:0})]);
  assert.deepEqual([paidByOps.netDueCents,paidByOps.dueFromCashCents,paidByOps.advanceNeededCents],[20000,20000,0]);
  const uncertain=summary([...entries,bank(40000)]);
  assert.deepEqual([uncertain.netDueCents,uncertain.dueFromCashCents],[20000,null]);
});
