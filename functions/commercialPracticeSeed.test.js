'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { practiceSeed } = require('./commercialPracticeSeed');
const { createPracticeDomain } = require('./commercialPracticeDomain');
const { PracticeStore } = require('./commercialPracticeStore');
const { summarizeReplenishment } = require('./commercialReplenishmentSummary');

const date = '2026-12-16';
const period = { from: date, to: date };
const party = { customerId: 'demo-client', propertyId: 'site', date };

function fixture() {
  const db = new PracticeStore(practiceSeed(date));
  const run = createPracticeDomain({ db, day: date });
  const call = (action, data, requestId = randomUUID()) => run('commercial', { action, data, requestId });
  const inventory = (action, data = {}) => run('inventory', { action, data: { requestId: randomUUID(), ...data } });
  const stock = async id => (await inventory('get_snapshot')).items.find(row => row.id === id);
  async function invoice(lines) {
    const data = { ...party, lines };
    const { quote } = await call('quote_document', data);
    return (await call('create_invoice', { ...data, quoteToken: quote.quoteToken })).document;
  }
  async function report(action, data = period) {
    let cursor = null, stamp;
    const pages = [];
    do {
      const page = await call(action, { ...data, cursor, limit: 1 });
      stamp ||= page.asOf;
      assert.equal(page.asOf, stamp);
      pages.push(page);
      cursor = page.nextCursor;
      assert.ok(pages.length < 30, 'report cursor must advance');
    } while (cursor);
    return pages;
  }
  return { run, call, inventory, stock, invoice, report };
}

test('sample records are independent, serializable and identified as practice with no active contacts', () => {
  for (const bad of [undefined, '2026-02-29', 'not-a-date']) assert.throws(() => practiceSeed(bad), RangeError);
  const source = practiceSeed('2027-01-01');
  assert.deepEqual(JSON.parse(JSON.stringify(source)), source);
  assert.equal(source['commercialWorkspaces/DEMAC/config/stockReplenishmentOpening'].date, '2026-12-01');
  for (const row of Object.values(source)) {
    if (row.name) assert.match(row.name, /^PRUEBA · /);
    assert.ok(!row.email && !row.phone);
  }
  source['commercialProductStock/wire'].rolls[0].remaining = 0;
  assert.equal(practiceSeed('2027-01-01')['commercialProductStock/wire'].rolls[0].remaining, 50);
});

test('appointment invoice keeps its one existing receipt and cannot be billed twice', async () => {
  const { call, report } = fixture();
  const { source } = await call('get_appointment_source', { appointmentId: 'visit' });
  assert.deepEqual([source.totalCents, source.receivedCents], [25000, 5000]);
  const data = { appointmentId: 'visit', date, expectedChargeVersion: source.chargeVersion };
  const { document } = await call('create_appointment_invoice', data);
  await assert.rejects(call('create_appointment_invoice', data), { code: 'appointment_already_invoiced' });
  const { receipts, paymentSummary } = await call('get_document', { id: document.id });
  assert.deepEqual(receipts.map(r => r.id), ['deposit']);
  assert.equal(paymentSummary.balanceCents, 20000);
  const cash = await report('get_cash_distribution');
  assert.deepEqual(cash.flatMap(p => p.unapplied), []);
  assert.equal(cash[0].rows[0].cashInPeriodCents, 5000);
});

test('sale, partial payment, physical delivery, accounting, bank and stock coverage reconcile', async () => {
  const { call, stock, invoice, report } = fixture();
  const { items } = await call('get_item_accounts', { catalogItemIds: ['split', 'service'] });
  const sale = await invoice(items.map(({ catalogItemId }) => ({ catalogItemId, quantity: 1 })));
  assert.deepEqual(sale.lines.map(line => line.accountId), items.map(item => item.accountId));
  assert.equal(sale.totalCents, 125000);
  const line = { invoiceId: sale.id, lineId: sale.lines[0].id };
  assert.equal((await stock('split')).balances['WH-MAIN'].reserved, 1);
  await assert.rejects(call('update_invoice_stock', { ...line, operation: 'reserve', locationId: 'WH-MAIN',
    expectedStockVersion: 0 }), { code: 'stock_version' });
  assert.equal((await stock('split')).companyOnHand, 5);
  await call('update_invoice_stock', { ...line, operation: 'deliver', recipient: 'PRUEBA', expectedStockVersion: 1 });
  assert.equal((await stock('split')).companyOnHand, 4);
  const payment = { invoiceId: sale.id, expectedVersion: 1, receivedDate: date,
    amount: '500', method: 'transfer', reference: 'PRUEBA-BANCO-1' };
  const { document } = await call('record_invoice_payment', payment);
  assert.equal(document.balanceCents, 75000);
  const distribution = (await report('get_cash_distribution'))[0].rows[0];
  assert.equal(distribution.status, 'complete');
  assert.equal(distribution.buckets.equipment.periodCents, 20000);
  assert.equal(Object.values(distribution.buckets).reduce((sum, row) => sum + row.periodCents, 0), 50000);
  const accounting = (await report('get_report')).flatMap(p => p.rows);
  assert.deepEqual(accounting.filter(r => r.kind === 'delivery').map(r => r.amountCents), [50000]);
  const bank = (await report('get_bank_reconciliation')).flatMap(p => p.entries);
  assert.deepEqual(bank.filter(r => r.method === 'transfer').map(r => r.amountCents), [50000]);
  const pages = await report('get_stock_replenishment');
  const funds = summarizeReplenishment(pages[0].opening, pages.flatMap(p => p.entries), pages.flatMap(p => p.warnings));
  assert.equal(funds.find(f => f.bucket === 'equipment').netDueCents, 50000);
  assert.equal((await fixture().stock('split')).companyOnHand, 5);
});

test('the two rolls count once, and a cut consumes only its identified roll', async () => {
  const { call, stock, invoice, report } = fixture();
  const opening = (await report('get_opening_review', { scope: 'stock' })).flatMap(p => p.rows);
  assert.equal(opening.filter(r => r.id === 'wire').reduce((sum, row) => sum + row.amount, 0), 150000);
  const sale = await invoice([{ catalogItemId: 'wire', quantity: 10 }]);
  const line = { invoiceId: sale.id, lineId: sale.lines[0].id };
  await call('update_invoice_stock', { ...line, operation: 'reserve', expectedStockVersion: 0,
    locationId: 'VAN-1', rollId: 'R-050' });
  const { stock: delivered } = await call('update_invoice_stock', { ...line, operation: 'deliver',
    expectedStockVersion: 1, recipient: 'PRUEBA' });
  assert.equal(delivered.rollRemaining, 40);
  const wire = await stock('wire');
  assert.equal(wire.companyOnHand, 140);
  assert.equal(wire.balances['WH-MAIN'].onHand, 100);
  const rows = (await report('get_report')).flatMap(p => p.rows);
  assert.equal(rows.find(r => r.kind === 'delivery').amountCents, 5000);
});

test('buying the existing model changes on-hand quantity only upon physical receipt', async () => {
  const { run, call, stock } = fixture();
  const catalog = await run('office', { action: 'list_managed_catalog' });
  const item = catalog.items.find(row => row.id === 'split');
  const { expense } = await call('save_supplier_bill', {
    date, supplier: 'PRUEBA · Proveedor', reference: 'PRUEBA-01', currency: 'AWG', wire: '0', generalImport: '0',
    lines: [{ itemId: item.id, name: item.name, sku: item.sku, isNew: false, expectedToken: item.catalogToken,
      expectedPolicyVersion: 1, use: item.inventoryUse, unit: item.inventoryUnit, quantity: '2', unitCost: '500',
      finalPrice: '1000', accountId: 'inventory-equipment', importOverride: null,
      marketing: '5', profit: '15', operations: '23' }],
  });
  assert.equal(expense.totalCents, 100000);
  assert.equal((await stock('split')).companyOnHand, 5);
  const receipt = { expenseId: expense.id, lineId: expense.lines[0].lineId, expectedExpenseVersion: 1,
    itemId: item.id, itemKind: 'product', locationId: 'WH-MAIN', quantity: 1 };
  const requestId = randomUUID();
  await call('receive_expense_stock', receipt, requestId);
  await call('receive_expense_stock', receipt, requestId);
  assert.equal((await stock('split')).companyOnHand, 6);
});

test('the introductory estimate can take a deposit and convert once, with the same remaining balance', async () => {
  const { call } = fixture();
  const data = { ...party, lines: [
    { catalogItemId: 'split', quantity: 1 },
    { catalogItemId: 'service', quantity: 1 },
  ] };
  const { quote } = await call('quote_document', data);
  const { document: estimate } = await call('create_estimate', { ...data, quoteToken: quote.quoteToken });
  const estimateId = estimate.id;
  const approved = await call('approve_estimate', { estimateId, expectedVersion: estimate.version,
    approvalReference: 'PRUEBA · Aprobada' });
  const payment = await call('record_estimate_payment', { estimateId, expectedVersion: approved.document.version,
    amount: '500', method: 'cash', receivedDate: date });
  const { document } = await call('convert_estimate', { estimateId, expectedVersion: payment.document.version, date });
  assert.equal(document.balanceCents, 75000);
  const result = await call('get_document', { id: document.id });
  assert.deepEqual(result.receipts.map(r => r.id), [payment.receipt.id]);
});

test('the warehouse can dispatch a whole roll and consume internal supplies without invoicing', async () => {
  const { call, inventory, stock } = fixture();
  const { transfer } = await inventory('create_transfer', {
    sourceLocationId: 'WH-MAIN', destinationLocationId: 'VAN-1', rollLineMode: 'individual', lines: [
      { itemKind: 'product', itemId: 'wire', rollId: 'R-100', quantity: 100 },
      { itemKind: 'material', itemId: 'tape', quantity: 2 },
    ],
  });
  const lines = transfer.lines.map(({ lineId, requestedQuantity }) => ({ lineId, quantity: requestedQuantity }));
  await inventory('pickup_transfer', { transferId: transfer.id, lines });
  assert.equal((await stock('wire')).inTransit, 100);
  await inventory('receive_transfer', { transferId: transfer.id, lines });
  assert.equal((await stock('wire')).balances['VAN-1'].onHand, 150);
  await inventory('issue_to_work_order', {
    itemKind: 'material', itemId: 'tape', workOrderId: 'OT-PRUEBA', locationId: 'VAN-1', quantity: 1,
  });
  assert.equal((await stock('tape')).companyOnHand, 11);
  assert.equal((await call('list_documents', { type: 'invoice' })).documents.length, 0);
});
