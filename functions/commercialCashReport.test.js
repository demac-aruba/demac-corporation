'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Timestamp } = require('firebase-admin/firestore');
const { readCashDistributionReport } = require('./commercialCashReport');
const { buildAllocationSnapshot } = require('./commercialCashAllocation');
const { encodeCursor } = require('./commercialAccountantReport');

const from = '2026-11-30', to = '2026-12-05';
const period = { from, to };
const inv = (id, date, extra = {}) => ({
  id, number: id, customerId: 'client', propertyId: 'site', customerName: 'Cliente de prueba', currency: 'AWG',
  type: 'invoice', status: 'issued', lines: [{id: 'a', totalCents: 600000}, {id: 'b', totalCents: 400000}],
  totalCents: 1000000, date, ...extra,
});
const receipt = (id, date, amountCents, extra = {}) => ({
  id, date, amountCents, status: 'recorded', method: 'transfer', ...extra,
});
const storedReceipt = (id, date, amountCents, extra) => ({
  ...receipt(id, date, amountCents), receivedAt: date + 'T10:00:00.000Z',
  amount: {currency: 'AWG', amount: amountCents / 100}, currency: 'AWG', customerId: 'client', propertyId: 'site',
  verificationStatus: 'office_recorded', ...extra,
});
const policy = buildAllocationSnapshot([
  {lineId:'a',saleCents: 600000, taxBps: 700, profitBps: 1200, marketingBps: 500, equipmentCostCents: 400000, materialsCostCents: 100000, consumablesCostCents: 0},
  {lineId:'b',saleCents: 400000, taxBps: 700, profitBps: 2200, marketingBps: 1200, equipmentCostCents: 0, materialsCostCents: 0, consumablesCostCents: 0},
]);

// Narrow SDK stand-in; the real emulator suite exercises the read-time behavior and transactions.
function fixture({ invoices, histories = {}, payments = [], policies = {}, claims = {}, knownTotals = {} }) {
  const timestamp = Timestamp.fromMillis(Date.now());
  const transactions = [];
  const snap = (id, data) => ({ id, data: () => data, exists: data !== undefined });
  const documents = Object.fromEntries(invoices.map(rec => [rec.id, rec]));
  function collection(kind) {
    const query = { kind,
      doc: id => ({ kind, id }), where: () => query, orderBy: () => query,
      limit: n => (query.cap = n, query), startAfter: (...values) => (query.after = values.at(-1), query),
    };
    return query;
  }
  const tx = { get: async q => {
    if (q.id) {
      const values = { allocationSnapshots: policies, documents, appointmentInvoices: claims };
      return snap(q.id, values[q.kind]?.[q.id]);
    }
    const data = q.kind === 'documents' ? invoices : payments;
    const records = data.slice(q.after ? data.findIndex(r => r.id === q.after) + 1 : 0).slice(0, q.cap);
    return { docs: records.map(r => snap(r.id, r)), size: records.length, readTime: timestamp };
  } };
  return {
    root: { collection },
    db: { collection, runTransaction: async (fn, opts) => (transactions.push(opts), fn(tx)) }, transactions,
    invoicePayments: async (_db, _tx, i, options) => {
      assert.equal(options.includeAuditDates, true);
      const all = histories[i.id] || [];
      return { receipts: all, paymentSummary: { receivedCents: knownTotals[i.id] ??
        all.filter(r => r.status === 'recorded').reduce((n, r) => n+r.amountCents, 0) }, nextCursor: null };
    },
  };
}
async function collect(ctx, p = period) {
  const rows = [], unapplied = [];
  let cursor = null, time;
  do {
    const page = await readCashDistributionReport({ ...ctx, data: {...p, limit: 1, cursor} });
    time ||= page.asOf;
    assert.equal(page.asOf, time);
    rows.push(...page.rows); unapplied.push(...page.unapplied); cursor = page.nextCursor;
  } while(cursor);
  return { rows, unapplied };
}
test('Cash follows collections and Accrued follows issuance for each destination across report pages', async () => {
  const old = inv('OLD', '2026-11-28'), monday = inv('MON', from), saturday = inv('SAT', to);
  const sunday = inv('SUN', '2026-12-06');
  const ctx = fixture({
    invoices: [old, monday, saturday, sunday],
    histories: {
      OLD: [receipt('prior', '2026-11-28', 500000), receipt('remaining', from, 500000)],
      MON: [receipt('half', to, 500000), receipt('after', sunday.date, 500000)],
    },
    policies: Object.fromEntries([old, monday, saturday, sunday].map(i => [i.id, { ...policy, invoiceId: i.id }])),
  });
  const { rows } = await collect(ctx);
  const summary = (key, column) => rows.reduce((sum, row) => sum + row.buckets[key][column], 0);
  assert.deepEqual(rows.map(row => [row.id, row.cashInPeriodCents, row.accrualInPeriodCents]), [
    ['OLD', 500000, 0], ['MON', 500000, 1000000], ['SAT', 0, 1000000],
  ]);
  for (const [key, planned] of Object.entries({
    tax: 70000, profit: 160000, marketing: 78000, equipment: 400000, materials: 100000,
    consumables: 0, operations: 192000,
  })) {
    assert.equal(summary(key, 'periodCents'), planned, key + ' Cash');
    assert.equal(summary(key, 'accrualInPeriodCents'), 2 * planned, key + ' Accrued');
  }
});
test('two successive periods conserve the classified invoice, independent of its current paid balance', async () => {
  const i = inv('I-1', '2026-12-02');
  const ctx = fixture({invoices:[i], histories:{'I-1': [receipt('a', '2026-12-05', 500000),receipt('b','2026-12-16',500000)]},
    policies:{'I-1':{...policy, invoiceId: i.id}} });
  const first = (await collect(ctx)).rows[0];
  const second = (await collect(ctx,{from:'2026-12-14',to:'2026-12-19'})).rows[0];
  assert.deepEqual([first.accrualInPeriodCents, first.cashInPeriodCents, first.outstandingCents, first.buckets.operations.periodCents],
    [1000000,500000,500000,96000]);
  assert.deepEqual([second.accrualInPeriodCents,second.cashBeforeCents,second.cashInPeriodCents,second.outstandingCents],
    [0,500000,500000,0]);
  assert.deepEqual(second.receipts.map(r=>r.id),['b']);
  assert.equal(second.buckets.equipment.beforeCents,200000); assert.equal(second.buckets.equipment.periodCents,200000);
  assert.equal(ctx.transactions.filter(t=>t.readTime).length,2);
});
test('returns open older invoices and missing policy without inventing inventory costs, omits settled inactive invoices',async () => {
  const ctx=fixture({ invoices:[inv('old','2026-11-01'),inv('paid','2026-11-02'),inv('future','2026-12-10')],
    histories:{ paid:[receipt('pay','2026-11-03',1000000)] } });
  const {rows}=await collect(ctx);
  assert.deepEqual(rows.map(i=>i.id),['old']); assert.equal(rows[0].status,'missing_policy');
  assert.equal(rows[0].outstandingCents,1000000); assert.equal(rows[0].buckets,null);
});
test('orphaned deposits and receipts on future-issued invoices appear in cash once; linked receipts never appear twice',async () => {
  const linked = inv('native','2026-12-01');
  const future = inv('later','2026-12-10',{sourceAppointmentId:'appt'});
  const p1=storedReceipt('P1','2026-12-02',500,{source:'appointment-operational',appointmentId:'unlinked'});
  const p2=storedReceipt('P2','2026-12-02',1000,{source:'appointment-operational',appointmentId:'appt'});
  const p3=storedReceipt('P3','2026-12-02',250,{source:'demac-commercial',invoiceId:'native'});
  const ctx=fixture({invoices:[linked,future],payments:[p1,p2,p3],histories:{native:[p3]},claims:{appt:{invoiceId:'later'}}});
  const res=await collect(ctx);
  assert.deepEqual(res.rows.map(i=>i.id),['native']); assert.equal(res.rows[0].cashInPeriodCents,250);
  assert.deepEqual(res.unapplied.map(i=>[i.id,i.amountCents]),[['P1',500],['P2',1000]]);
});
test('restated historical receipts flag corrected, voided or backdated records for transfer reconciliation', async () => {
  const records=[
    receipt('correct','2026-12-02',100,{updatedAt:'2026-12-12T13:00:00Z'}),
    receipt('void','2026-12-03',100,{status:'voided',voidedAt:'2026-12-04T14:00:00Z'}),
    receipt('late','2026-12-01',230,{createdAt:'2026-12-08T18:00:00Z'}),
  ];
  const ctx=fixture({invoices:[inv('i','2026-11-25')],histories:{i:records}});
  const {rows}=await collect(ctx);
  assert.equal(rows[0].reconciliationWarnings.length,3);
  assert.equal(rows[0].cashInPeriodCents,330);
});
test('reports malformed claims or receipts explicitly and does not complete the partial result',async () => {
  const i=inv('native','2026-11-30');
  const mismatch=fixture({invoices:[i],knownTotals:{native:100}});
  await assert.rejects(collect(mismatch),{code:'report_reconciliation'});
  const bad=fixture({invoices:[i],payments:[storedReceipt('p','2026-12-01',1,
    {source:'appointment-operational',appointmentId:'wrong'})],claims:{wrong:{invoiceId:'native'}}});
  await assert.rejects(collect(bad),{code:'report_reconciliation'});
  const duplicate=fixture({invoices:[i],histories:{native:[receipt('same','2026-12-02',100),receipt('same','2026-12-02',100)]}});
  await assert.rejects(collect(duplicate),{code:'report_reconciliation'});
  const invalidPolicy=fixture({invoices:[i],policies:{native:{...policy,invoiceId:'another'}}});
  await assert.rejects(collect(invalidPolicy),{code:'report_reconciliation'});
});
test('rejects a cursor from the accountant export, another time range, or an expired read time',async () => {
  const ctx=fixture({invoices:[]});
  const first=await readCashDistributionReport({...ctx,data:period});
  const request=(cursor,overrides={})=>readCashDistributionReport({...ctx,data:{...period,cursor,...overrides}});
  await assert.rejects(request(encodeCursor(period,2,Timestamp.now())),{code:'report_cursor'});
  await assert.rejects(request(first.nextCursor,{from:'2026-11-28'}),{code:'report_cursor'});
  const expired=encodeCursor(period,2,Timestamp.fromMillis(Date.now()-2*3600*1000));
  await assert.rejects(request('cash-v1:'+expired),{code:'report_expired'});
});

test('a policy with the same gross but a different sale basis cannot distribute cash', async () => {
  const current=inv('I','2026-11-30');
  const lines=policy.lines.map(line=>({...line,lineId:line.lineId==='a'?'b':'a'}));
  const ctx=fixture({invoices:[current],policies:{I:{...policy,lines,invoiceId:'I'}}});
  const [row]=(await collect(ctx)).rows;
  assert.equal(row.status,'missing_policy'); assert.equal(row.policyIssue,'invalid'); assert.equal(row.buckets,null);
  assert.deepEqual(row.lineRules, []);
});

test('historical classification confirmed after a cutoff or after earlier payments requires reconciliation', async () => {
  const current=inv('I','2026-11-03');
  const paid=receipt('early','2026-11-20',1000000);
  const ctx=fixture({invoices:[current],histories:{I:[paid]},policies:{I:{...policy,invoiceId:'I',
    source:'finance_confirmation',capturedAt:'2026-12-07T15:00:00Z'}}});
  const [restated]=(await collect(ctx)).rows;
  assert.match(restated.reconciliationWarnings.join(' '),/después del cierre/);
  assert.equal(restated.cashInPeriodCents,0);
  const [confirmed]=(await collect(ctx,{from:'2026-12-07',to:'2026-12-13'})).rows;
  assert.match(confirmed.reconciliationWarnings.join(' '),/cobros anteriores/);
  assert.equal(confirmed.buckets.profit.periodCents,0);
});


test('returns only the approved rate and cost basis of each original sale line in invoice order', async () => {
  const invoice = inv('mixed','2026-12-03',{totalCents:120000,lines:[
    { id:'air',label:'Aire de muestra',sku:'AIR',totalCents:100000 },
    { id:'material',label:'Material de muestra',sku:'MAT',totalCents:20000 },
  ]});
  const snap = buildAllocationSnapshot([
    { lineId:'material',saleCents:20000,taxBps:700,marketingBps:1000,profitBps:3000,operationsBps:1500,
      equipmentCostCents:0,materialsCostCents:7600,consumablesCostCents:0 },
    { lineId:'air',saleCents:100000,taxBps:700,marketingBps:500,profitBps:2000,operationsBps:800,
      equipmentCostCents:60000,materialsCostCents:0,consumablesCostCents:0 },
  ]);
  const policy = {...snap,invoiceId:invoice.id,reason:'private catalog evidence'};
  const ctx = fixture({invoices:[invoice], histories:{mixed:[receipt('part','2026-12-05',60000)]},policies:{mixed:policy}});
  const [row] = (await collect(ctx)).rows;
  assert.equal(row.status,'complete');
  assert.deepEqual(row.lineRules.map(r=>[r.sku,r.saleCents,r.marketingBps,r.profitBps,r.operationsBps]), [
    ['AIR',100000,500,2000,800],['MAT',20000,1000,3000,1500],
  ]);
  assert.deepEqual([row.buckets.tax.periodCents,row.buckets.marketing.periodCents,row.buckets.profit.periodCents,
    row.buckets.equipment.periodCents,row.buckets.materials.periodCents,row.buckets.operations.periodCents],
    [4200,3500,13000,30000,3800,5500]);
  assert.ok(!JSON.stringify(row.lineRules).includes('private catalog evidence'));
});
