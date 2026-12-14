'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildAllocationSnapshot } = require('./commercialCashAllocation');
const { invoiceRow } = require('./commercialCashReport');
const { summarizeReplenishment, stockFunds, internalDispatches, lastCompletedStockWeek } = require('./commercialReplenishmentSummary');
const { writeReplenishment } = require('./commercialReplenishment');
const { planPhysicalValuation, writeValuations } = require('./inventoryReplenishmentValuation');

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

test('stock closes at Aruba Sunday midnight, including Sundays and weeks across years',()=>{
  assert.deepEqual(lastCompletedStockWeek(new Date('2026-12-14T03:59:59Z')),{from:'2026-11-30',to:'2026-12-06'});
  assert.deepEqual(lastCompletedStockWeek(new Date('2026-12-14T04:00:00Z')),{from:'2026-12-07',to:'2026-12-13'});
  assert.deepEqual(lastCompletedStockWeek(new Date('2027-01-04T09:00:00Z')),{from:'2026-12-28',to:'2027-01-03'});
});

test('internal supplies accrue once at pickup, even before van receipt, independent of jobs or payment',async()=>{
  const prefix='commercialWorkspaces/DEMAC/';
  const ledger=new Map([[prefix+'stockReplacementCosts/material-foam',{bucket:'consumables',unitCostCents:2500}]]);
  const db={collection:path=>({doc:id=>path+'/'+id})};
  const tx={get:async key=>({data:()=>ledger.get(key)}),set:(key,value)=>ledger.set(key,value)};
  const movement={id:'pickup',type:'transfer_out',itemKind:'material',itemId:'foam',sourceLocationId:'WH-MAIN',
    destinationLocationId:'VAN-1',quantity:4,occurredAt:'2026-12-14T03:59:59Z'};
  async function apply(update,beforeOnHand,pickupMovementId) {
    writeValuations(tx,await planPhysicalValuation({db,tx,movement:{...movement,...update},beforeOnHand,
      inventoryUse:'consumable',pickupMovementId}));
  }
  const events=()=>Array.from(ledger.entries()).filter(([path])=>path.startsWith(prefix+'stockReplenishmentEvents/'))
    .map(([key,e])=>({key,kind:'physical',periodCents:e.amountCents,...e}));
  const report=()=>internalDispatches(events(),[],'2026-12-07','2026-12-13');
  await apply({},5);
  assert.equal(report().vanCents,10000);
  assert.equal(summarizeReplenishment(opening(),events(),[])[2].netDueCents,10000);
  ledger.set(prefix+'stockReplacementCosts/material-foam',{bucket:'consumables',unitCostCents:5000});
  const monday={occurredAt:'2026-12-14T04:00:00Z'};
  await apply({...monday,id:'receipt',type:'transfer_in'},0,'pickup');
  await apply({...monday,id:'usage',type:'issue_to_work_order',quantity:1,workOrderId:'demo-job',
    sourceLocationId:'VAN-1',destinationLocationId:''},4);
  assert.equal(events().length,1);
  const back={...monday,sourceLocationId:'VAN-1',destinationLocationId:'WH-MAIN',quantity:2};
  await apply({...back,id:'back'},3);
  await apply({...back,id:'returned',type:'transfer_in'},1,'back');
  assert.equal(report().netCents,10000);
  const next=internalDispatches(events(),[],'2026-12-14','2026-12-20');
  assert.deepEqual([next.vanCents,next.returnCents,next.netCents],[0,5000,-5000]);
  const accumulated=summarizeReplenishment(opening(),[...events(),bank(3000,{bucket:'consumables',fromCashCents:0})],[])[2];
  assert.deepEqual([accumulated.targetCents,accumulated.netDueCents],[5000,2000]);
});

test('the dispatch breakdown separates measurable sales, transfers and movements with missing evidence',()=>{
  const from='2026-12-07',to='2026-12-13';
  const supply={bucket:'consumables',itemKind:'material',itemId:'tape',date:from,type:'transfer_out'};
  const entries=[event('tape',2500,supply),event('direct',500,{...supply,type:'issue_to_work_order'}),
    event('returned',-200,{...supply,type:'transfer_in'}),event('before',200,{...supply,date:'2026-12-06'}),
    event('after',300,{...supply,date:'2026-12-14'}),event('cable',400,{...supply,bucket:'materials',itemKind:'product'}),
    event('billed',3500,{...supply,itemKind:'product'}),receipt('paid',700,supply),bank(2000,supply)];
  const missing={bucket:'consumables',itemKind:'material',reason:'movement_cost',date:from};
  const totals=internalDispatches(entries,[{...missing,date:'2026-12-06'},{...missing,itemKind:'product'}],from,to);
  assert.deepEqual([totals.vanCents,totals.directCents,totals.returnCents,totals.netCents],[2500,500,200,2800]);
  assert.equal(internalDispatches(entries,[missing],from,to).netCents,null);
  assert.throws(()=>internalDispatches([entries[0],entries[0]],[],from,to),/identidad/);
  assert.throws(()=>internalDispatches([event('wrong',-1,supply)],[],from,to),/importe/);
});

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

test('a converted estimate and the final payment contribute only once to the replacement target',async()=>{
  const line={id:'L1',kind:'product',inventoryUse:'equipment',catalogItemId:'split',totalCents:100000};
  const invoice={id:'INV',number:'INV',date:'2026-12-14',type:'invoice',status:'issued',currency:'AWG',
    sourceEstimateId:'EST',totalCents:100000,lines:[line]};
  const policy=buildAllocationSnapshot([{lineId:'L1',saleCents:100000,equipmentCostCents:60000,
    materialsCostCents:0,consumablesCostCents:0,profitBps:1000,taxBps:700,marketingBps:500}]);
  const tx={get:async ref=>ref==='policy'?{exists:true,data:()=>({...policy,invoiceId:'INV'})}:{size:0,docs:[]}};
  const advance={id:'P1',estimateId:'EST',status:'recorded',method:'pos',amountCents:70000,date:'2026-12-12'};
  const final={id:'P2',status:'recorded',method:'transfer',amountCents:30000,date:'2026-12-14'};
  const args={tx,root:{collection:()=>({doc:()=>'policy'})},doc:{id:'INV',data:()=>invoice,
    ref:{collection:()=>({limit:()=>'deliveries'})}},invoicePayments:async(_db,_tx,_doc,{cursor})=>({
      paymentSummary:{receivedCents:100000},receipts:cursor?[final]:[advance],nextCursor:cursor?null:'P1'})};
  const through=(replacementPeriodFrom,to)=>invoiceRow({...args,period:{from:'2026-12-07',to},replacementPeriodFrom});
  assert.equal(await through('2026-12-07','2026-12-13'),null);
  const {entries}=await through('2026-12-14','2026-12-20');
  assert.equal(entries.length,1);
  const funds=summary(entries);
  assert.deepEqual([funds.periodCashCents,funds.cashCents,funds.netDueCents],[18000,60000,60000]);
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

test('an inspected return lowers matched physical cost, never applies to a different delivery or debits a receipt',()=>{
  const delivered=event('sold',12000,{saleId:'INV1',matchedPhysicalCents:12000});
  const returned=event('back',-3000,{type:'customer_return',originalMovementId:'sold',originalSaleId:'INV1'});
  const paid=receipt('INV1',9000,{deliveryId:'sold'});
  const fund=summary([returned,paid,delivered]);
  assert.equal(fund.netDueCents,9000);
  assert.equal(fund.coveredByCashCents,9000);
  assert.equal(fund.cashCents,9000);
  assert.equal(delivered.matchedPhysicalCents,12000);
  assert.equal(summary([delivered,paid,{...returned,originalSaleId:'other'}]).netDueCents,null);
  assert.equal(summary([delivered,paid,{...returned,amountCents:-13000}]).netDueCents,null);
});

test('internal losses in vans and direct warehouse issues do not double the funded dispatch',()=>{
  const props={bucket:'consumables',date:'2026-12-12',itemKind:'material',itemId:'tape'};
  const rows=[event('out',1500,{...props,type:'transfer_out'}),event('accident',0,{...props,type:'stock_damage'}),
    event('lost',500,{...props,type:'stock_loss'})];
  const result=internalDispatches(rows,[],'2026-12-07','2026-12-13');
  assert.equal(result.netCents,2000);
  assert.equal(result.directCents,500);
});
