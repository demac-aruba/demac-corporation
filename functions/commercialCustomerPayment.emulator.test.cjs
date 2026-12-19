'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Firestore } = require('@google-cloud/firestore');
const { createCommercialWorkspace } = require('./commercialWorkspace');

test('customer payment transactions, bank pages and group reversal in the local Firestore emulator', async () => {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/, 'Local emulator required');
  const db = new Firestore({ projectId: 'demo-groups-' + randomUUID().slice(0,8) });
  const date = '2026-12-19', root = 'commercialWorkspaces/DEMAC/';
  const seed = {
    'users/office': { active: true, role: 'office' }, 'users/finance': { active: true, role: 'finance' },
    'clients/demo': { name:'Synthetic account', active:true },
    'services/maintenance': { itemType:'Servicio', name:'Maintenance', active:true, basePrice:125 },
    [root+'itemAccounts/maintenance']: { catalogItemId:'maintenance', version:1, accountId:'labor-split' },
  };
  try {
    await Promise.all(Object.entries(seed).map(([path,data]) => db.doc(path).set(data)));
    const api = createCommercialWorkspace({ db, clock: () => new Date(date+'T18:00:00Z'),
      getConfig: () => ({ enabled:true, startDate:date }) });
    const call = (action,data,uid='office',requestId=randomUUID()) => api.execute(uid,{action,data,requestId});
    const input = { customerId:'demo', date, lines:[{ catalogItemId:'maintenance', quantity:1 }] };
    const { quote } = await call('quote_document', input);
    for (let i=0;i<2;i++) await call('create_invoice',{ ...input, quoteToken:quote.quoteToken });
    const list = async () => (await call('list_open_invoices',{customerId:'demo'})).invoices;
    const invoices = await list();
    const payment = { customerId:'demo', amount:'200.01', receivedDate:date, method:'transfer', reference:'DEMO-GROUP',
      allocations:invoices.map((row,i) => ({ invoiceId:row.invoiceId, expectedVersion:row.version, amount:i ? '75.01':'125' })) };
    const key = randomUUID(), post = () => call('record_customer_payment', payment, 'office', key);
    const [a,b] = await Promise.all([post(),post()]);
    assert.deepEqual(a,b);
    assert.equal((await db.collection('payments').get()).size,2);
    assert.deepEqual((await list()).map(r => r.balanceCents),[4999]);
    let cursor=null; const entries=[];
    do {
      const page = await call('get_bank_reconciliation',{from:date,to:date,limit:1,cursor},'finance');
      entries.push(...page.entries);
      cursor = page.nextCursor;
    } while (cursor);
    assert.equal(entries.length,2);
    assert.equal(entries[0].group.id,entries[1].group.id);
    assert.equal(entries[0].group.totalCents,20001);
    const groupId=a.paymentGroup.id;
    const {paymentGroup} = await call('get_customer_payment',{groupId},'finance');
    const undo={groupId,versions:paymentGroup.allocations.map(part=>part.version),reason:'Incorrect registration'};
    await assert.rejects(call('void_customer_payment',undo),{code:'permission-denied'});
    await call('void_customer_payment',undo,'finance');
    assert.deepEqual((await list()).map(r => r.balanceCents),[12500,12500]);
    for (const part of paymentGroup.allocations) {
      const {changes} = await call('get_payment_history',{documentId:part.invoiceId,receiptId:part.receiptId},'finance');
      assert.equal(changes.length,1);
      assert.equal(changes[0].reason,undo.reason);
    }
    // Historical appointment receipts predate the native payment workflow.
    // Validate actual Firestore projection and ID cursor beyond the first page.
    const batch = db.batch();
    for (let i=0;i<=250;i++) batch.set(db.doc('payments/legacy-'+String(i).padStart(3,'0')), {
      customerId:'demo', method:'transfer', status:'recorded', source:'appointment-operational',
      reference:i===250 ? '  demo-group  ' : 'history-'+i,
    });
    await batch.commit();
    const reopened = await list();
    const repeat = { ...payment, allocations:payment.allocations.map((item,i) =>
      ({ ...item, expectedVersion:reopened[i].version })) };
    await assert.rejects(call('record_customer_payment',repeat),{code:'payment_duplicate'});
    assert.deepEqual(await list(),reopened);

  } finally {
    await db.terminate();
  }
});
