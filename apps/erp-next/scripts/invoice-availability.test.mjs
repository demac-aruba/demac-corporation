import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSync } from 'esbuild';

const code = buildSync({
  stdin: { contents: "export * from '../lib/invoice-availability';export * from '../lib/document-booking';",
    resolveDir: import.meta.dirname }, bundle:true, platform:'browser', format:'esm', write:false,
});
const { invoiceDay, invoicePlan, invoiceSplitSizes } =
  await import('data:text/javascript;base64,' + Buffer.from(code.outputFiles[0].contents).toString('base64'));
const today = '2026-12-29';
const tomorrow = '2026-12-30';
const sale = {id:'INV-TEST', number:'INV-TEST', type:'invoice', version:1, customerId:'client', propertyId:'site'};
const plan = { requiredSpots:4, lines:[{id:'line1', presetId:'ins', serviceId:'service',
  label:'Split · Ground Floor', quantity:2, durationMinutesPerUnit:120}] };
const starts = ['08:30','09:30','10:30','13:30','14:30','15:30'];
const lane = (vanId,free) => ({vanId,vanName:vanId,slots:starts.map((start,i)=>({
  start,end:['09:30','10:30','11:30','14:30','15:30','16:30'][i],free:free.includes(i),
}))});
test('only uninterrupted capacity fits and lunch is never an extra spot', () => {
  const result=invoiceDay(plan,tomorrow,[lane('A',[0,1,2,3,4,5]),lane('B',[1,2,4,5])],today,'17:01:00');
  assert.deepEqual(result.solo.map(o=>[o.vanId,o.start,o.end]),[
    ['A','08:30','14:30'],['A','09:30','15:30'],['A','10:30','16:30'],
  ]);
  assert.equal(result.open.get('B|09:30'),2);
  assert.equal(result.split.some(o=>o.vanId==='B' && o.invoiceSupport.vanId==='A' && o.start==='09:30'),true);
  assert.deepEqual(invoiceDay(plan,today,[lane('A',[0,1,2,3,4,5])],today,'10:30:01').solo,[]);
  assert.deepEqual(invoiceDay(plan,today,[lane('A',[0,1,2,3,4,5])],tomorrow,'07:00:00').solo,[]);
});
test('two vans may cover two whole units at the same time, never 3+1 or half a unit', () => {
  assert.deepEqual(invoiceSplitSizes(plan),[2]);
  const lanes=[lane('Van 2',[1,2]),lane('Van 3',[1,2]),lane('Van 4',[2,3])];
  const day=invoiceDay(plan,tomorrow,lanes,today,'15:59:59');
  assert.equal(day.solo.length,0);
  assert.equal(day.split.length,1);
  assert.deepEqual(day.split[0].invoiceSupport.starts,['09:30','10:30']);
  assert.equal(invoiceDay(plan,tomorrow,[lane('A',[0,1,2]),lane('B',[0])],today,'13:12:00').split.length,0);
  assert.deepEqual(invoiceSplitSizes({requiredSpots:7,lines:[{quantity:1,durationMinutesPerUnit:420}]}),[]);
});
test('invoice handoff rejects other identities or inconsistent durations and omits fully credited equipment', () => {
  const doc={...sale,lines:[{id:'line1',kind:'service',catalogItemId:'service',quantity:2},
    {id:'kit',kind:'product',label:'Kit',quantity:2,totalCents:15000},
    {id:'coating',kind:'service',label:'Workshop coating',quantity:1,totalCents:22000}],
    adjustments:[{type:'credit_note',lines:[{lineId:'kit',amountCents:15000}]}]};
  const data={success:true,invoice:{...sale,workToken:'verified'},workLines:plan.lines,requiredSpots:4};
  assert.deepEqual(invoicePlan(doc,data).materials,['1 × Workshop coating']);
  for (const patch of [{version:2},{customerId:'other'},{propertyId:'other'},{workToken:''}])
    assert.equal(invoicePlan(doc,{...data,invoice:{...data.invoice,...patch}}),null);
  assert.equal(invoicePlan(doc,{...data,requiredSpots:2}),null);
  assert.equal(invoicePlan(doc,{...data,workLines:[{...plan.lines[0],id:'foreign'}]}),null);
});
