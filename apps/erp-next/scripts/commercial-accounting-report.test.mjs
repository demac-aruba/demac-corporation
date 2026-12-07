import test from 'node:test';
import assert from 'node:assert/strict';
import {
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
  assert.equal(total.reserved, 412500);
  assert.equal(total.invoiced, 30000);
  assert.equal(total.outstanding, 10000);
  assert.equal(total.buckets.tax.periodCents, 35000);
  assert.equal(total.missing, 1);
  assert.throws(() => summarizeDistribution([row, row], []));
  assert.throws(() => summarizeDistribution([row], [{ id: 'P2', amountCents: 1 }]));
  assert.throws(() => summarizeDistribution([{ ...row, allocatedCashInPeriodCents: 490000 }], []));
});
