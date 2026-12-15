'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { stockPositions, readOpeningReview } = require('./commercialOpeningReview');
const catalog = { itemType:'Producto', inventoryUnit:'m', inventoryUse:'material' };
test('count reserved stock once and retain thousandths without adding tracked rolls',()=>{
  const item = {productId:'wire',onHand:50.625,reserved:10,balances:{
    'VAN-1':{onHand:40.5,reserved:10},'WH-MAIN':{onHand:10.125}},
    rolls:[{id:'R1',locationId:'VAN-1',remaining:40.5,capacity:50,reservedQuantity:10,reservationId:'TEST'}]};
  const positions=stockPositions('wire',true,item,catalog);
  assert.deepEqual(positions.map(row=>row.amount),[40500,10125]);
  assert.equal(stockPositions('wire',true,{onHand:5},catalog)[0].owner,'LEGACY-UNASSIGNED');
  assert.equal(stockPositions('tape',false,{quantity:2})[0].owner,'WH-MAIN');
});
test('inconsistent stock and malformed paging must fail closed',async()=>{
  for (const record of [{onHand:10, balances:{'VAN-1':{onHand:5}}}, {balances:{a:{onHand:-1}}},
    {productId:'other'}, {onHand:1.0001}, {balances:{'VAN-1':{onHand:2,reserved:3}}}]) {
    assert.throws(()=>stockPositions('wire',true,record,catalog),{code:'report_reconciliation'});
  }
  assert.throws(()=>stockPositions('ac',true,{onHand:1.5},{itemType:'Producto'}),{code:'report_reconciliation'});
  for (const data of [{scope:'finance'}, {scope:'stock', csv:'external'}, {scope:'invoices',cursor:'stock-funds-v1:AA'}]) {
    await assert.rejects(readOpeningReview({data}),{code:'invalid-argument'});
  }
});

test('orphaned rolls, duplicate identities and hidden reservations block the opening',()=>{
  const roll = {id:'R1',locationId:'VAN-1',remaining:10,capacity:100};
  for (const rolls of [[{...roll,remaining:100}], [{...roll,locationId:'VAN-2'}], [roll,roll],
    [{...roll,reservedQuantity:5,reservationId:'TEST'}]]) {
    assert.throws(()=>stockPositions('wire',true,{balances:{'VAN-1':{onHand:10}},rolls}, catalog),
      {code:'report_reconciliation'});
  }
});
