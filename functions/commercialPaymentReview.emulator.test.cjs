'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Firestore } = require('@google-cloud/firestore');
const { createCommercialWorkspace } = require('./commercialWorkspace');

test('deposit return, net conversion, duplicate retries and Finance corrections reconcile on local Firestore', async t => {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/, 'Local emulator required');
  const db = new Firestore({projectId:'demo-review-'+randomUUID().slice(0,8)});
  t.after(()=>db.terminate());
  const startDate='2026-12-18',date='2026-12-19';
  const api=createCommercialWorkspace({db,clock:()=>new Date(date+'T12:00:00Z'),getConfig:()=>({enabled:true,startDate})});
  const call=(action,data,requestId=randomUUID(),uid='finance')=>api.execute(uid,{action,data,requestId});
  const seed={
    'users/office':{role:'office',active:true,displayName:'Original Operator'}, 'users/finance':{role:'finance',active:true,name:'Reviewer'},
    'clients/customer':{name:'Fictitious customer'}, 'services/item':{itemType:'Servicio',name:'Maintenance',basePrice:125,active:true},
  };
  await Promise.all(Object.entries(seed).map(([p,v])=>db.doc(p).set(v)));
  await call('save_item_account',{catalogItemId:'item',accountId:'labor-split',expectedVersion:0});
  const data={date:startDate,customerId:'customer',lines:[{catalogItemId:'item',quantity:1}]};
  const {quote}=await call('quote_document',data);
  const estimateId=(await call('create_estimate',{...data,quoteToken:quote.quoteToken})).document.id;
  await call('approve_estimate',{estimateId,expectedVersion:1,approvalReference:'ACCEPT'});
  const {receipt}=await call('record_estimate_payment',{estimateId,expectedVersion:2,amount:'100',receivedDate:startDate,method:'cash'});
  const refund={documentId:estimateId,receiptId:receipt.id,expectedVersion:3,reason:'Partial refund requested',amount:'30.01',
    method:'transfer',reference:'RET',executed:true,operation:'refund'};
  await assert.rejects(call('review_payment',refund,randomUUID(),'office'),{code:'permission-denied'});
  const request=randomUUID();
  const [returned,retried]=await Promise.all([call('review_payment',refund,request),call('review_payment',refund,request)]);
  assert.deepEqual(returned,retried);
  const invoiceId=(await call('convert_estimate',{estimateId,date,expectedVersion:4})).document.id;
  const paid=await call('record_invoice_payment',{invoiceId,expectedVersion:1,amount:'10',method:'pos',reference:'WRONG',receivedDate:date},randomUUID(),'office');
  const correction={operation:'edit',documentId:invoiceId,receiptId:paid.receipt.id,expectedVersion:2,
    amount:'15.01',receivedDate:date,method:'transfer',reference:'CORRECT',reason:'Corrected bank evidence'};
  const {document}=await call('review_payment',correction);
  assert.equal(document.balanceCents,4000);
  const history=await call('get_payment_history',{documentId:invoiceId,receiptId:paid.receipt.id});
  assert.equal(history.createdBy,'office');
  assert.equal(history.createdByName,'Original Operator');
  assert.equal(history.changes[0].actorName,'Reviewer');
  assert.equal(history.changes[0].before.reference,'WRONG');
  assert.equal((await call('get_customer_balance',{customerId:'customer'})).amountDueCents,4000);
  const rows=async(action,key)=>{
    const list=[];let cursor;
    do {
      const page=await call(action,{from:startDate,to:date,cursor,limit:1});
      list.push(...page[key]);cursor=page.nextCursor;
    } while(cursor);
    return list;
  };
  const bank=await rows('get_bank_reconciliation','entries');
  assert.equal(bank.length,3);
  assert.equal(bank.reduce((sum,r)=>sum+r.amountCents,0),8500);
  assert.equal((await rows('get_cash_distribution','rows'))[0].cashInPeriodCents,8500);
  const report=await rows('get_report','rows');
  assert.equal(report.find(e=>e.kind==='refund').amountCents,-3001);
  const voided=await call('review_payment',{documentId:invoiceId,receiptId:paid.receipt.id,expectedVersion:3,
    operation:'void',confirmed:true,reason:'Duplicate receipt'});
  assert.equal(voided.document.balanceCents,5501);
  assert.equal((await rows('get_bank_reconciliation','entries')).length,2);
});
