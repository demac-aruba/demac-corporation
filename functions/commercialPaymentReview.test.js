'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createCommercialWorkspace } = require('./commercialWorkspace');
const { PracticeStore } = require('./commercialPracticeStore');
const first='2026-12-18', second='2026-12-19', root='commercialWorkspaces/DEMAC/';

async function setup(deposit=false) {
  const db=new PracticeStore({
    'users/finance':{role:'finance',active:true,name:'Reviewer'}, 'users/office':{role:'office',active:true},
    'clients/customer':{active:true,name:'Synthetic customer'},
    'services/s':{name:'Service',itemType:'Servicio',active:true,basePrice:125},
    [root+'itemAccounts/s']:{catalogItemId:'s',accountId:'labor-split',version:1},
  });
  const api=createCommercialWorkspace({db,getConfig:()=>({enabled:true,startDate:first}),
    clock:()=>new Date(second+'T14:00:00Z')});
  const run=(action,data,uid='finance',requestId=randomUUID())=>api.execute(uid,{action,data,requestId});
  const input={date:first,customerId:'customer',lines:[{catalogItemId:'s',quantity:1}]};
  const {quote}=await run('quote_document',input);
  const {document}=await run(deposit?'create_estimate':'create_invoice',{...input,quoteToken:quote.quoteToken});
  const id=document.id;
  if(deposit) await run('approve_estimate',{estimateId:id,expectedVersion:1,approvalReference:'OK'});
  const payment={amount:'50',method:'transfer',reference:'Bank-A',receivedDate:first,
    expectedVersion:deposit?2:1,[deposit?'estimateId':'invoiceId']:id};
  const {receipt}=await run(deposit?'record_estimate_payment':'record_invoice_payment',payment,'office');
  const data={documentId:id,receiptId:receipt.id,expectedVersion:payment.expectedVersion+1,reason:'Customer confirmation'};
  const review=(change,key,uid)=>run('review_payment',{...data,...change},uid,key);
  const pages=async(action,field,from=first,to=second)=>{
    let cursor;const rows=[];
    do { const page=await run(action,{limit:1,from,to,cursor});rows.push(...page[field]);cursor=page.nextCursor; } while(cursor);
    return rows;
  };
  return {db,id,run,data,receipt,review,pages};
}

test('Finance corrects a payment once and voids it with dated, attributable before/after evidence', async()=>{
  const {run,data,id,receipt,review,pages}=await setup();
  const edit={operation:'edit',amount:'25.01',method:'pos',reference:'POS-1',receivedDate:second};
  await assert.rejects(review(edit,randomUUID(),'office'),{code:'permission-denied'});
  await assert.rejects(review({...edit,amount:'125.01'}),{code:'payment_balance'});
  await assert.rejects(review({...edit,receivedDate:'2026-12-10'}),{code:'failed-precondition'});
  await assert.rejects(review({...edit,reason:''}),{code:'invalid-argument'});
  await assert.rejects(review({...edit,receiptId:'another'}),{code:'failed-precondition'});
  const key=randomUUID();
  const [written,retried]=await Promise.all([review(edit,key),review(edit,key)]);
  assert.deepEqual(written,retried);
  assert.equal(written.document.balanceCents,9999);
  await assert.rejects(review(edit),{code:'version_conflict'});
  assert.deepEqual((await pages('get_bank_reconciliation','entries')).map(e=>[e.amountCents,e.date]),[[2501,second]]);
  const cancel={operation:'void',expectedVersion:3};
  await assert.rejects(review(cancel));
  const {document}=await review({...cancel,confirmed:true});
  assert.equal(document.balanceCents,12500);
  const status=await run('get_document',{id});
  assert.equal(status.receipts[0].number,receipt.number);
  assert.equal(status.receipts[0].status,'voided');
  await assert.rejects(run('get_payment_history',data,'office'),{code:'permission-denied'});
  const audit=await run('get_payment_history',data);
  assert.equal(audit.createdBy,'office');
  assert.deepEqual(audit.changes.map(e=>[e.before.amountCents,e.after.amountCents,e.actorId,e.after.status]),
    [[5000,2501,'finance','recorded'],[2501,2501,'finance','voided']]);
  assert.deepEqual(await pages('get_bank_reconciliation','entries'),[]);
  assert.equal((await run('get_customer_balance',{customerId:'customer'})).amountDueCents,12500);
});
test('history resolves the original operator separately from a correction without exposing profiles or rewriting evidence',async()=>{
  const {run,data,review,db,receipt}=await setup();
  await review({operation:'edit',amount:'25',method:'pos',reference:'POS-1',receivedDate:second});
  db.write('users/office',{active:false,role:'office',name:'  ',displayName:'Alex  Gómez',email:'private@example.invalid'});
  db.write('users/finance',{active:true,role:'finance',name:'New name'});
  const revision=db.revision;
  const audit=await run('get_payment_history',{...data,createdBy:'finance',createdByName:'Client supplied'});
  assert.equal(audit.createdBy,'office');
  assert.equal(audit.createdByName,'Alex Gómez');
  assert.equal(audit.changes[0].actorName,'Reviewer');
  assert.equal(audit.changes[0].actorId,'finance');
  assert.doesNotMatch(JSON.stringify(audit),/private@example|Client supplied|New name/);
  assert.equal(db.revision,revision);
  assert.equal(db.read('payments/'+receipt.id).createdByName,undefined);
  await assert.rejects(run('get_payment_history',{...data,documentId:'different'}),{code:'failed-precondition'});
});
test('missing names and raw ID placeholders stay anonymous unless a matching profile is available',async()=>{
  const {run,data,review,db,receipt}=await setup();
  db.write('users/finance',{role:'finance',active:true});
  await review({operation:'void',confirmed:true});
  const audit=()=>run('get_payment_history',data);
  const unknown=await audit();
  assert.equal(unknown.createdByName,null);
  assert.equal(unknown.changes[0].actorName,null);
  db.write('users/finance',{role:'finance',active:true,displayName:'Correction Operator'});
  db.write('users/office',{name:'office',displayName:'private@example.invalid'});
  assert.equal((await audit()).changes[0].actorName,'Correction Operator');
  assert.equal((await audit()).createdByName,null);
  const path='payments/'+receipt.id;
  const stored=db.read(path);
  for (const uid of ['unknown','../finance','finance/other/operator','__bad__','',null]) {
    db.write(path,{...stored,createdBy:uid});
    assert.equal((await audit()).createdByName,null);
  }
  db.write(path,{...stored,createdByName:'Original Operator'});
  assert.equal((await audit()).createdByName,'Original Operator');
});
test('duplicate references, original appointment payments, conflicting revisions and credits are protected',async()=>{
  const {run,id,review,db}=await setup();
  await run('record_invoice_payment',{invoiceId:id,expectedVersion:2,receivedDate:second,amount:'10',method:'transfer',reference:'Bank-B'});
  const edit={operation:'edit',expectedVersion:3,amount:'25',method:'transfer',reference:' BANK-B ',receivedDate:second};
  await assert.rejects(review(edit),{code:'payment_duplicate'});
  const results=await Promise.allSettled([review({...edit,reference:'Bank-C'}),review({...edit,reference:'Bank-D'})]);
  assert.equal(results.filter(e=>e.status==='fulfilled').length,1);
  await run('issue_credit_note',{invoiceId:id,expectedVersion:4,reference:'CN-test',amountCents:100,
    reason:'Verified discount',lines:[{lineId:'line-1',amountCents:100}]});
  await assert.rejects(review({...edit,expectedVersion:5}),{code:'failed-precondition'});
  const original=db.read(root+'documents/'+id);
  db.write(root+'documents/'+id,{...original,adjustments:[],sourceAppointmentId:'a'});
  await assert.rejects(review({...edit,expectedVersion:5}),{code:'failed-precondition'});
});
test('real deposit refund has its own date, reference and signed cash across conversion, without erasing the payment',async()=>{
  const {db,run,id,receipt,review,pages}=await setup(true);
  const data={operation:'refund',amount:'20',method:'transfer',reference:'RET-1',executed:true};
  for(const change of [{executed:false},{amount:'50.01'},{reference:''},{reason:''}])
    await assert.rejects(review({...data,...change}));
  await assert.rejects(review(data,randomUUID(),'office'),{code:'permission-denied'});
  const key=randomUUID();
  const returned=await review(data,key);
  assert.deepEqual(returned,await review(data,key));
  assert.equal(returned.adjustment.number,'DEMAC-DR-2026-000001');
  assert.equal(returned.document.balanceCents,9500);
  const audit=await run('get_payment_history',{documentId:id,receiptId:receipt.id});
  assert.equal(audit.createdByName,null);
  assert.deepEqual(audit.refundNames,{[returned.adjustment.id]:'Reviewer'});
  assert.deepEqual(db.read('payments/'+receipt.id),receipt);
  await assert.rejects(review({...data,expectedVersion:4}),{code:'payment_reference'});
  await assert.rejects(review({...data,expectedVersion:4,reference:'RET-2',amount:'30.01'}),{code:'payment_balance'});
  await assert.rejects(review({operation:'void',expectedVersion:4,confirmed:true}),{code:'failed-precondition'});
  const period=(date)=>pages('get_cash_distribution','unapplied',date,date);
  assert.deepEqual((await period(first)).map(e=>e.amountCents),[5000]);
  assert.deepEqual((await period(second)).map(e=>e.amountCents),[-2000]);
  const {document:bill}=await run('convert_estimate',{estimateId:id,expectedVersion:4,date:second});
  assert.equal(bill.balanceCents,9500);
  assert.deepEqual((await period(first)).map(e=>e.amountCents),[5000]);
  const cash=await pages('get_cash_distribution','rows',second,second);
  assert.equal(cash[0].cashInPeriodCents,-2000);
  assert.equal(cash[0].cashThroughCents,3000);
  assert.equal((await run('get_customer_balance',{customerId:'customer'})).amountDueCents,9500);
  const bank=await pages('get_bank_reconciliation','entries');
  assert.deepEqual(bank.map(e=>[e.kind,e.amountCents]),[['receipt',5000],['refund',-2000]]);
  const accounting=await pages('get_report','rows');
  assert.equal(accounting.filter(r=>r.kind==='refund')[0].amountCents,-2000);
  await assert.rejects(review({...data,expectedVersion:5,reference:'RET-2'}),{code:'failed-precondition'});
  db.write('payments/'+returned.adjustment.id,{...db.read('payments/'+returned.adjustment.id),amountCents:2001});
  await assert.rejects(pages('get_bank_reconciliation','entries'));
});
test('a full deposit refund reopens the estimate and prevents a concurrent conversion or double refund',async()=>{
  const {id,run,review,pages}=await setup(true);
  const refund={operation:'refund',amount:'50',method:'cash',reference:'Cash-refund',executed:true};
  const actions=await Promise.allSettled([review(refund),review({...refund,reference:'Other-refund'})]);
  assert.equal(actions.filter(e=>e.status==='fulfilled').length,1);
  await assert.rejects(run('convert_estimate',{estimateId:id,expectedVersion:3,date:second}),{code:'version_conflict'});
  const details=await run('get_document',{id});
  assert.equal(details.paymentSummary.receivedCents,0);
  assert.equal(details.paymentSummary.balanceCents,12500);
  assert.equal((await pages('get_report','rows')).reduce((n,row)=>n+row.amountCents,0),0);
});

test('a broken original deposit blocks an isolated refund in bank, accountant and cash review', async()=>{
  const {db,review,pages,receipt}=await setup(true);
  await review({operation:'refund',amount:'30',method:'cash',reference:'RETURN',executed:true});
  db.write('payments/'+receipt.id,{...receipt,status:'voided'});
  for (const [action,field] of [['get_report','rows'],['get_bank_reconciliation','entries'],['get_cash_distribution','unapplied']])
    await assert.rejects(pages(action,field,second,second),{code:'failed-precondition'});
});

test('a bank match, accounting link or external allocation protects a receipt from edits and voids',async()=>{
  for (const deposit of [false,true]) {
    const {db,review,receipt,id}=await setup(deposit);
    const changes=[{operation:'void',confirmed:true},{operation:'edit',amount:'10',receivedDate:second,method:'cash'}];
    for (const field of ['bankTransactionId','reconciledAt','qboPaymentId','allocationIds']) {
      db.write('payments/'+receipt.id,{...receipt,[field]:field==='allocationIds'?['a']:'matched'});
      for (const change of changes) await assert.rejects(review(change),{code:'payment_reconciled'});
    }
    db.write('payments/'+receipt.id,receipt);
    db.write('payment_allocations/evidence',{paymentId:receipt.id});
    for (const change of changes) await assert.rejects(review(change),{code:'payment_reconciled'});
    assert.equal(db.read(root+'documents/'+id).receivedCents,5000);
    assert.deepEqual(db.read('payments/'+receipt.id),receipt);
  }
});
