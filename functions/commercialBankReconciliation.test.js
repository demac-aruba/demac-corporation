'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { defaultAccounts, buildExpense } = require('./commercialAccounting');
const { TransactionalFirestore } = require('./test-support/transactionalFirestore');
const { createCommercialWorkspace } = require('./commercialWorkspace');
const { bankCandidates } = require('./commercialBankReconciliation');

const period = { from:'2026-12-01',to:'2026-12-07' };
const snap = (id,data) => ({id, data:() => ({id,...data})});
const read = (source,docs) => bankCandidates({}, {}, source, docs, period);
const inconsistent = { code:'report_reconciliation' };

test('bank worksheet revalidates report access and module gate, rejects statement data and foreign cursors', async () => {
  const db = new TransactionalFirestore({
    'users/admin':{role:'admin',active:true}, 'users/office':{role:'office',active:true},
    'users/former':{role:'finance',active:false}, 'users/viewer':{role:'auditor',active:true},
    'users/driver':{role:'technician',active:true}, 'users/finance':{role:'finance',active:true},
  });
  const config = {enabled:true,startDate:period.from};
  const service = createCommercialWorkspace({db,getConfig:()=>config});
  const get = (uid, data = period) => service.execute(uid,{action:'get_bank_reconciliation',data});
  for (const uid of ['office','former','driver','none']) await assert.rejects(get(uid),{code:'permission-denied'});
  for (const uid of ['admin','finance','viewer']) {
    await assert.rejects(get(uid,{...period,cursor:'stock-funds-v1:foo'}),{code:'invalid-argument'});
    await assert.rejects(get(uid,{...period,bankOpening:5}),{code:'invalid-argument'});
    await assert.rejects(get(uid,{...period,from:'2026-11-31'}),{code:'report_period'});
  }
  config.enabled = false;
  await assert.rejects(get('finance'),{code:'module-disabled'});
  assert.equal(db.revision,0);
});

test('candidate projection includes only genuine receipts in Aruba, filters foreign and voided records and strips private facts', async () => {
  const p = {amountCents:1000,source:'demac-commercial',status:'recorded',invoiceId:'I',
    method:'transfer',currency:'AWG',receivedAt:'2026-12-08T03:59:59.999Z',reference:'B',customerName:'private'};
  const rows = await read('payments',[snap('P',p),snap('F',{...p,source:'external'}),snap('V',{...p,status:'voided'})]);
  assert.deepEqual(rows,[{id:'payments/P',kind:'receipt',date:period.to,amountCents:1000,reference:'B',method:'transfer',number:'I'}]);
  for (const invalid of [{id:'changed'},{currency:'USD'},{receivedAt:'2026-12-08T04:00:00Z'},{estimateId:'E'}])
    await assert.rejects(read('payments',[snap('P',{...p,...invalid})]),inconsistent);
});

test('the bank date controls confirmed transfers and purchases appear once as unconfirmed candidates', async () => {
  const transfer = {bankDate:period.from,coverageDate:'2026-11-30',amountCents:1500,bucket:'materials',
    status:'confirmed',reference:'TR',reason:'private'};
  const rows = await read('stockFundTransfers',[snap('S',transfer),snap('V',{...transfer,status:'void'})]);
  assert.deepEqual(rows,[{id:'stockFundTransfers/S',kind:'transfer',date:period.from,amountCents:-1500,
    reference:'TR',method:'transfer',number:'materials'}]);
  for (const invalid of [{id:'T'},{amountCents:'1'},{bucket:'other'},{status:'unknown'}])
    await assert.rejects(read('stockFundTransfers',[snap('S',{...transfer,...invalid})]),inconsistent);
  const expense = buildExpense(defaultAccounts(),{date:period.from,supplier:'Demo',reference:'F-1',currency:'AWG',expectedVersion:0,
    lines:[{description:'A',amountCents:1300,accountId:'fuel'},{description:'B',amountCents:700,accountId:'inventory-parts'}]},
    {id:'x',actorId:'fixture',at:'2026-12-01T15:00:00Z'});
  const purchases = await read('expenses',[snap('x',expense),snap('y',{status:'void'})]);
  assert.deepEqual(purchases,[{id:'expenses/x',kind:'expense',date:period.from,amountCents:-2000,reference:'F-1',method:'',number:'Demo'}]);
  await assert.rejects(read('expenses',[snap('x',{...expense,totalCents:1800})]),inconsistent);
});
