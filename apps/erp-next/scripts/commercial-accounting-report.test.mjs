import test from 'node:test';
import assert from 'node:assert/strict';
import {
  money,
  parseAmount,
  decimalCents,
  reportGroups,
  hierarchyTotals,
  accountantSummaryCsv,
  accountantCsv,
} from '../components/commercial/accounting-model.ts';

const period = { from: '2026-12-01', to: '2026-12-31', asOf: '2026-12-31T15:45:00Z' };
const totalAccount = { id: 'income', code: '4000', name: 'Ingresos' };
const services = { id: 'service', code: '4100', name: 'Servicios' };
const repair = { id: 'repair', code: '4110', name: 'Reparaciones' };
const row = {
  kind: 'invoice',
  date: '2026-12-03',
  documentId: 'doc',
  number: 'INV-1',
  lineId: 'ln1',
  party: '=TEST',
  amountCents: 12500,
  accountId: repair.id,
  accountName: repair.name,
  accountCode: repair.code,
  accountPath: 'Ingresos / Servicios / Reparaciones',
  accountHierarchy: [totalAccount, services, repair],
  description: 'Reparación, "exterior"',
  itemKind: 'service',
};

test('English report display keeps exact Afl amounts and preserves CSV categories', async () => {
  const { operatingStatementCsv } = await import('../components/commercial/accounting-model.ts');
  assert.equal(money(-1), 'Afl -0.01');
  assert.equal(money(123456), 'Afl 1,234.56');
  assert.equal(money(Number.MAX_SAFE_INTEGER), 'Afl 90,071,992,547,409.91');
  assert.equal(reportGroups([row]).statement.find(entry => entry.label === 'Operating Income').value, 12500);
  assert.ok(operatingStatementCsv([row], period).includes('"Resultado operativo",125.00'));
});

test('report totals count each event once and retain former account hierarchies', () => {
  const restored = {
    ...row,
    amountCents: 3000,
    accountHierarchy: [totalAccount, repair],
    accountPath: 'Ingresos / Reparaciones',
  };
  const cash = { ...row, kind: 'receipt', accountHierarchy: [], amountCents: 5000 };
  const inventory = { ...row, kind: 'inventory_purchase', amountCents: 9000 };
  const rows = [row, restored, cash, inventory];
  assert.deepEqual(reportGroups(rows).totals, {
    invoice: 15500,
    receipt: 5000,
    expense: 0,
    inventory_purchase: 9000,
  });
  const invoice = hierarchyTotals(rows).filter((g) => g.kind === 'invoice');
  assert.equal(invoice.find((g) => g.path === 'Ingresos').amountCents, 15500);
  assert.equal(invoice.find((g) => g.path === 'Ingresos / Reparaciones').amountCents, 3000);
  assert.equal(invoice.find((g) => g.path === 'Ingresos / Servicios / Reparaciones').amountCents, 12500);
  assert.match(accountantSummaryCsv(rows, period), /"Total por tipo","Cobro","","",50.00/);
  assert.throws(() => hierarchyTotals([{ ...row, accountHierarchy: [] }]));
});

test('CSV records cutoff and line identity, escapes spreadsheet cells, and keeps exact amounts', () => {
  const csv = accountantCsv([row], period);
  assert.equal(csv.charCodeAt(0), 0xfeff);
  assert.match(csv, /"doc","ln1","'=TEST"/);
  assert.ok(csv.includes('"Reparación, ""exterior"""'));
  assert.ok(csv.includes('"2026-12-31T15:45:00Z"'));
  assert.ok(csv.endsWith(',125.00'));
  assert.equal(parseAmount('1,09'), 109);
  assert.equal(parseAmount('0.0001'), null);
  assert.equal(parseAmount('0'), null);
  assert.equal(parseAmount('90071992547409.90'), 9007199254740990);
  assert.equal(decimalCents(9007199254740990), '90071992547409.90');
});

test('cash distribution sums period receipts once across invoices, isolates missing policy and includes advances', async () => {
  const { summarizeDistribution, destinationKeys } = await import('../components/commercial/cash-distribution-model.ts');
  const allocations = { tax: 35000, profit: 85000, marketing: 42500, equipment: 200000, materials: 50000, consumables: 0, operations: 87500 };
  const buckets = Object.fromEntries(destinationKeys.map(k => [k, {
    plannedCents: allocations[k] * 2, beforeCents: allocations[k], periodCents: allocations[k], throughCents: allocations[k] * 2, pendingCents: 0,
  }]));
  const row = { id: 'INV-A', receipts: [{ id: 'P2' }], accrualInPeriodCents: 0, cashInPeriodCents: 500000,
    outstandingCents: 0, allocatedCashInPeriodCents: 500000, status:'complete', buckets };
  const missing = { id:'INV-B', receipts: [{id:'P3'}], accrualInPeriodCents: 30000, cashInPeriodCents: 20000,
    outstandingCents: 10000, allocatedCashInPeriodCents: 0, status:'missing_policy', buckets: null };
  const advances = [{ id: 'P4', amountCents: 5000 }];
  const total = summarizeDistribution([row, missing], advances);
  assert.equal(total.cash, 525000);
  assert.equal(total.allocated, 500000);
  assert.equal(total.unallocated, 25000);
  assert.equal(total.unclassifiedAccrual, 30000);
  assert.equal(total.accruedByDestination.tax, 0);
  assert.equal(total.accruedReserves, 0);
  assert.equal(total.reserved, 412500);
  assert.equal(total.invoiced, 30000);
  assert.equal(total.outstanding, 10000);
  assert.equal(total.buckets.tax.periodCents, 35000);
  assert.equal(total.missing, 1);
  assert.throws(() => summarizeDistribution([row, row], []));
  assert.throws(() => summarizeDistribution([row], [{ id: 'P2', amountCents: 1 }]));
  assert.throws(() => summarizeDistribution([{ ...row, allocatedCashInPeriodCents: 490000 }], []));
});

test('weekly comparison assigns cash by receipt date and accrued by invoice date, including unpaid sales', async () => {
  const { summarizeDistribution, destinationKeys } = await import('../components/commercial/cash-distribution-model.ts');
  const source = (id, gross, accrued, cash, oldResponse = false) => ({
    id, receipts: cash ? [{ id: 'receipt-' + id }] : [], status: 'complete', accrualInPeriodCents: accrued,
    cashInPeriodCents: cash, allocatedCashInPeriodCents: cash, outstandingCents: gross - cash,
    buckets: Object.fromEntries(destinationKeys.map(key => {
      const rate = key === 'tax' ? 7 : key === 'operations' ? 93 : 0;
      return [key, { plannedCents: gross * rate / 100, beforeCents: 0, periodCents: cash * rate / 100,
        throughCents: cash * rate / 100, pendingCents: (gross - cash) * rate / 100,
        ...(oldResponse ? {} : { accrualInPeriodCents: accrued * rate / 100 }) }];
    })),
  });
  const old = source('old', 10000, 0, 4000), partial = source('partial', 20000, 20000, 10000);
  const unpaid = source('unpaid', 10000, 10000, 0, true);
  const totals = summarizeDistribution([old, partial, unpaid], []);
  assert.equal(totals.cash, 14000);
  assert.equal(totals.invoiced, 30000);
  assert.equal(totals.buckets.tax.periodCents, 980);
  assert.equal(totals.accruedByDestination.tax, 2100);
  assert.equal(totals.accruedReserves, 2100);
  assert.equal(totals.accruedByDestination.operations, 27900);
  assert.equal(totals.unclassifiedAccrual, 0);
  old.buckets.tax.accrualInPeriodCents = 700;
  assert.throws(() => summarizeDistribution([old], []), /amount invoiced/);
});

test('default dates span the last closed Monday to Saturday in Aruba', async () => {
  const { lastCompletedArubaWorkweek } = await import('../lib/aruba-date.ts');
  const week = { from: '2026-11-30', to: '2026-12-05' };
  assert.deepEqual(lastCompletedArubaWorkweek(new Date('2026-12-08T14:00:00Z')), week);
  assert.deepEqual(lastCompletedArubaWorkweek(new Date('2026-12-06T04:00:00Z')), week);
  assert.deepEqual(lastCompletedArubaWorkweek(new Date('2026-12-06T03:59:59Z')), { from: '2026-11-23', to: '2026-11-28' });
});

test('period with mixed item targets retains historic residuals and counts the operations cash once', async () => {
  const { allocationColumns, destinationKeys, summarizeDistribution } = await import('../components/commercial/cash-distribution-model.ts');
  const amounts = n => ({ plannedCents: n * 2, beforeCents: 0, periodCents: n, throughCents: n, pendingCents: n });
  const invoice = (id, cash, operations) => ({
    id, receipts: [], status: 'complete', accrualInPeriodCents: cash * 2, outstandingCents: cash,
    cashInPeriodCents: cash, allocatedCashInPeriodCents: cash,
    buckets: Object.fromEntries(destinationKeys.map(key =>
      [key, amounts(key === 'operations' ? operations : key === 'materials' ? cash - operations : 0)])),
  });
  const material = invoice('material', 10000, 1200); // Explicit 15% target, cash is 300 short.
  material.operationsBreakdown = { target: amounts(1500), variance: amounts(-300), targetLineCount: 1, legacyLineCount: 0 };
  const legacy = invoice('historica', 5000, 850);
  const explicitZero = invoice('objetivo-cero', 1000, 90);
  explicitZero.operationsBreakdown = { target: amounts(0), variance: amounts(90), targetLineCount: 1, legacyLineCount: 0 };
  const totals = summarizeDistribution([material, legacy, explicitZero], []);
  assert.equal(totals.allocated, 16000);
  assert.equal(totals.buckets.operations.periodCents, 2140);
  assert.equal(totals.operationsBreakdown.target.periodCents, 1500);
  assert.equal(totals.operationsBreakdown.variance.periodCents, 640);
  assert.equal(totals.operationsBreakdown.includesResidualRules, true);
  for (const col of allocationColumns)
    assert.equal(totals.buckets.operations[col], totals.operationsBreakdown.target[col] + totals.operationsBreakdown.variance[col]);
  assert.equal(summarizeDistribution([legacy], []).operationsBreakdown, null);
  assert.deepEqual(summarizeDistribution([explicitZero], []).operationsBreakdown.target, amounts(0));
  assert.throws(() => summarizeDistribution([{ ...material, operationsBreakdown: {
    ...material.operationsBreakdown, variance: amounts(0),
  }}], []));
});

test('applying a previous advance discloses its destinations separately from current cash', async () => {
  const { summarizeDistribution, destinationKeys } = await import('../components/commercial/cash-distribution-model.ts');
  const amount = { tax: 4410, equipment: 42000, operations: 16590 };
  const bill = {
    id:'new', status:'complete', receipts:[], cashBeforeCents:63000, cashInPeriodCents:0,
    allocatedCashInPeriodCents:0, accrualInPeriodCents:90000, outstandingCents:27000,
    buckets:Object.fromEntries(destinationKeys.map(key => {
      const beforeCents = amount[key] || 0;
      const plannedCents = beforeCents * 10 / 7;
      return [key,{plannedCents,beforeCents,periodCents:0,throughCents:beforeCents,
        pendingCents:plannedCents-beforeCents,accrualInPeriodCents:plannedCents}];
    })),
  };
  const totals = summarizeDistribution([bill],[]);
  assert.equal(totals.cash,0);
  assert.equal(totals.reserved,0);
  assert.equal(totals.invoiced,90000);
  assert.equal(totals.priorAdvances.total,63000);
  assert.equal(totals.priorAdvances.byDestination.equipment,42000);
  assert.equal(totals.priorAdvances.byDestination.tax,4410);
  bill.accrualInPeriodCents=0;
  for (const bucket of Object.values(bill.buckets)) bucket.accrualInPeriodCents=0;
  assert.equal(summarizeDistribution([bill],[]).priorAdvances.total,0);
});

test('operating result handles discounts, credit, physical return, waste and a refund independently', async () => {
  const { operatingStatementCsv } = await import('../components/commercial/accounting-model.ts');
  const sale = { ...row, invoiceId:'doc', itemKind:'product', discountCents:20000, amountCents:180000 };
  const movement = (kind,id,amountCents) => ({
    ...row, kind, amountCents, invoiceId:'doc', documentId:id, movementId:id, accountHierarchy:[],
  });
  const rows = [
    sale,
    { ...row, kind:'credit_note', invoiceId:'doc', documentId:'CN', amountCents:-90000 },
    { ...row, kind:'receipt', amountCents:180000 },
    { ...row, kind:'refund', amountCents:-90000 },
    { ...row, kind:'expense', amountCents:10000 },
    { ...row, kind:'inventory_purchase', amountCents:30000 },
    movement('delivery','IM-1',120000), movement('return','IM-2',-60000), movement('loss','IM-3',60000),
  ];
  const result = reportGroups(rows);
  assert.equal(result.pending.size, 0);
  assert.equal(result.netSales, 90000);
  assert.equal(result.netCash, 90000);
  assert.equal(result.costs, 60000);
  assert.equal(result.gross, 30000);
  assert.equal(result.operating, -40000);
  const pnl = operatingStatementCsv(rows, period);
  assert.ok(pnl.includes('"Importe antes de descuentos",2000.00'));
  assert.ok(pnl.includes('"Descuentos en factura",-200.00'));
  assert.ok(pnl.includes('"Costo recuperado por devoluciones físicas",600.00'));
  assert.ok(pnl.includes('"Resultado operativo",-400.00'));
  assert.ok(accountantCsv(rows,period).includes(',200.00,1800.00'));
  assert.ok(accountantSummaryCsv(rows,period).includes('"Nota de crédito","","",-900.00'));
  assert.equal(hierarchyTotals(rows).find(group => group.kind === 'credit_note').amountCents, -90000);
  assert.throws(() => reportGroups([...rows, movement('delivery','IM-1',120000)]));
  assert.throws(() => reportGroups([...rows, movement('delivery','duplicate',120000)]));
  assert.throws(() => reportGroups([...rows, movement('return','bad',1)]));
  assert.throws(() => reportGroups([{...row,amountCents:Number.MAX_SAFE_INTEGER},row]));
});

test('missing delivery or valuation suppresses profit in the screen and printable export', async () => {
  const { operatingStatementCsv } = await import('../components/commercial/accounting-model.ts');
  const product = { ...row, itemKind:'product', invoiceId:'doc' };
  const missing = { ...row, movementId:'IM-1', kind:'review', amountCents:null, reviewReason:'Falta costo' };
  for (const pending of [product, missing]) {
    const result = reportGroups([pending]);
    assert.equal(result.pending.size,1);
    assert.equal(result.gross,null);
    assert.equal(result.operating,null);
    assert.match(operatingStatementCsv([pending],period), /"Resultado operativo",\r\n/);
    assert.ok(accountantCsv([pending],period).includes(result.pending.get(pending)));
  }
  const credit = { ...product, documentId:'CN-1', kind:'credit_note', amountCents:-product.amountCents };
  assert.equal(reportGroups([product,credit]).operating,0);
  assert.equal(reportGroups([credit]).netSales, -12500);
  assert.equal(reportGroups([{ ...row, kind:'refund', amountCents:-1500 }]).operating,0);
});

test('appointment invoice issues match the movement evidence once, including prior-period costs and fractional cuts', () => {
  const first = { date:'2026-11-30', movementId:'IM-0', quantity:0.101, workOrderId:'WO-1', priorPeriod:true, costCents:51 };
  const second = { date:'2026-12-02', movementId:'IM-1', quantity:1.002, workOrderId:'WO-2', priorPeriod:false, costCents:504 };
  const sale = { ...row, itemKind:'product', catalogItemId:'wire', invoiceId:'doc', appointmentId:'apt', quantity:1.103,
    workOrderIssues:[first,second] };
  const issued = { ...row, kind:'work_order', catalogItemId:'wire', itemKind:'product', movementId:'IM-1',
    reference:'WO-2', date:second.date, amountCents:504, quantity:1.002 };
  const summary = reportGroups([sale,issued]);
  assert.equal(summary.pending.size,0);
  assert.equal(summary.costs,504);
  assert.equal(summary.gross,11996);
  assert.equal(summary.operating,11996);
  assert.deepEqual(summary.workOrderCosts.get(sale),{costCents:555,priorCents:51});
  assert.equal(summary.matchedIssues.get('IM-1'),sale);
  const csv = accountantCsv([sale,issued],period);
  assert.ok(csv.includes('WO-1 / IM-0 / 2026-11-30 / 0.101 / 0.51'));
  assert.ok(csv.includes('"doc","apt","IM-1"'));
  assert.equal(reportGroups([sale,issued,{...row,kind:'refund',amountCents:-12500}]).gross,11996);
  for (const invalid of [
    [sale], [sale,issued,{...sale,lineId:'other'}], [sale,issued,{...issued,kind:'delivery',invoiceId:'doc',movementId:'duplicate'}],
    [sale,{...issued,catalogItemId:'other'}], [sale,{...issued,reference:'WO-1'}], [sale,{...issued,amountCents:505}],
    [{...sale,quantity:1.104},issued], [{...sale,workOrderIssues:[{...first,quantity:1.103,date:sale.date}]},issued],
  ]) assert.throws(()=>reportGroups(invalid));
  const problem={...sale,workOrderIssues:undefined,reviewReason:'Check units.'};
  assert.equal(reportGroups([problem,issued]).pending.get(problem),'Check units.');
  assert.equal(reportGroups([problem,issued]).gross,null);
});
