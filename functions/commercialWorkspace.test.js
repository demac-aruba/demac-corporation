'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TransactionalFirestore } = require('./test-support/transactionalFirestore');
const { createCommercialWorkspace } = require('./commercialWorkspace');
const { createCommercialWorkspaceHandler } = require('./commercialWorkspaceHttp');
const at = new Date('2026-12-07T18:00:00Z');
const base = 'commercialWorkspaces/DEMAC';
const sale = {
  customerId: 'walkin',
  date: '2026-12-07',
  lines: [{ catalogItemId: 'service', quantity: 1, accountId: 'labor-split' }],
};
const expenseInput = {
  date: '2026-12-07',
  supplier: 'Prueba',
  currency: 'AWG',
  reference: '445',
  expectedVersion: 0,
  lines: [{ accountId: 'fuel', description: 'Gasolina', amountCents: 5550 }],
};
const rejectCode = (p, code) => assert.rejects(p, (e) => e.code === code);

function fixture() {
  const db = new TransactionalFirestore({
    'users/office': { role: 'office', active: true },
    'users/finance': { role: 'finance', active: true },
    'users/auditor': { role: 'auditor', active: true },
    'users/driver': { role: 'technician', active: true },
    'users/former': { role: 'admin', active: false },
    'clients/walkin': { name: 'Cliente sintético' },
    'services/service': { name: 'Servicio', active: true, itemType: 'Servicio', basePrice: 125 },
  });
  const config = { enabled: true, startDate: '2026-12-01' };
  const workspace = createCommercialWorkspace({ db, getConfig: () => config, clock: () => at });
  const cmd = (action, data = {}, requestId, uid = 'office') =>
    workspace.execute(uid, { action, data, requestId });
  return { db, config, cmd };
}

test('module gate and provisioned role are checked again before reads and replay', async () => {
  const { db, config, cmd } = fixture();
  config.enabled = false;
  await rejectCode(cmd('list_accounts'), 'module-disabled');
  config.enabled = true;
  for (const uid of ['driver', 'former', 'missing'])
    await rejectCode(cmd('list_accounts', {}, undefined, uid), 'permission-denied');
  for (const action of ['archive_account', 'void_expense', 'get_report'])
    await rejectCode(cmd(action, {}, 'request-security-01'), 'permission-denied');
  assert.ok((await cmd('list_accounts', {}, undefined, 'auditor')).accounts.length);
  await rejectCode(cmd('save_expense', expenseInput, 'receipt-role-test', 'auditor'), 'permission-denied');
  await cmd('save_expense', expenseInput, 'receipt-role-test');
  db.write('users/office', { role: 'office', active: false });
  await rejectCode(cmd('save_expense', expenseInput, 'receipt-role-test'), 'permission-denied');
});

test('idempotent receipts and atomic concurrent numbering with isolated sales and stock', async () => {
  const { db, config, cmd } = fixture();
  const { quote } = await cmd('quote_document', sale);
  const input = { ...sale, quoteToken: quote.quoteToken };
  config.startDate = '2026-12-08';
  await rejectCode(cmd('create_invoice', input, 'request-sale-00001'), 'failed-precondition');
  assert.ok(![...db.store.keys()].some((k) => k.includes('/documents/') || k.includes('/counters/')));
  config.startDate = '2026-12-01';
  const [a, b, c] = await Promise.all([
    cmd('create_invoice', input, 'request-sale-00001'),
    cmd('create_invoice', input, 'request-sale-00001'),
    cmd('create_invoice', input, 'request-sale-00002'),
  ]);
  assert.deepEqual(a, b);
  assert.notEqual(a.document.number, c.document.number);
  assert.equal([...db.store.keys()].filter((k) => k.startsWith(base + '/documents/')).length, 2);
  assert.ok(![...db.store.keys()].some((k) => k.startsWith('payments/') || k.startsWith('inventoryMovements/')));
  await rejectCode(cmd('create_invoice', { ...input, terms: 'Otra' }, 'request-sale-00001'), 'already-exists');
  const first = await cmd('list_documents', { type: 'invoice', limit: 1 });
  const second = await cmd('list_documents', { type: 'invoice', limit: 1, cursor: first.nextCursor });
  assert.notEqual(first.documents[0].id, second.documents[0].id);
  assert.equal(second.nextCursor, null);
  const details = await cmd('get_document', { id: a.document.id });
  assert.equal(details.paymentSummary.balanceCents, 12500);
  assert.deepEqual(details.receipts, []);
});

test('direct receipt updates once, returns an actual receipt and the same amount independently of the request ID on read', async () => {
  const { cmd } = fixture();
  const { quote } = await cmd('quote_document', sale);
  const { document } = await cmd(
    'create_invoice',
    { ...sale, quoteToken: quote.quoteToken },
    'create-receipt-fixture',
  );
  const pay = {
    invoiceId: document.id,
    expectedVersion: document.version,
    amount: '25',
    method: 'transfer',
    reference: 'T-101',
    receivedDate: '2026-12-07',
  };
  const a = await cmd('record_invoice_payment', pay, 'receive-money-001');
  assert.deepEqual(a, await cmd('record_invoice_payment', pay, 'receive-money-001'));
  const { receipts, paymentSummary } = await cmd('get_document', { id: document.id });
  assert.deepEqual(receipts, [
    {
      id: a.receipt.id,
      date: '2026-12-07',
      amountCents: 2500,
      method: 'transfer',
      reference: 'T-101',
      status: 'recorded',
    },
  ]);
  assert.deepEqual(paymentSummary, { receivedCents: 2500, balanceCents: 10000 });
});

test('supplier evidence claims, correction version and historical expense snapshots', async () => {
  const { db, cmd } = fixture();
  const { expense } = await cmd('save_expense', expenseInput, 'expense-claim-one');
  await rejectCode(
    cmd('save_expense', { ...expenseInput, supplier: 'PRUEBA' }, 'expense-claim-two'),
    'already-exists',
  );
  const change = {
    ...expenseInput,
    id: expense.id,
    reference: '446',
    expectedVersion: 1,
    reason: 'Referencia corregida',
  };
  await rejectCode(cmd('save_expense', change, 'expense-correct-00'), 'permission-denied');
  const updated = await cmd('save_expense', change, 'expense-correct-01', 'finance');
  assert.equal(updated.expense.version, 2);
  await rejectCode(cmd('save_expense', change, 'expense-correct-02', 'finance'), 'aborted');
  const { expense: voided } = await cmd(
    'void_expense',
    { id: expense.id, expectedVersion: 2, reason: 'Registro equivocado' },
    'expense-void-003',
    'finance',
  );
  assert.equal(voided.status, 'void');
  assert.equal(db.read(base + '/expenses/' + expense.id + '/revisions/1').reference, '445');
  assert.equal(db.read(base + '/expenses/' + expense.id + '/revisions/2').reference, '446');
  assert.equal(db.read(base + '/expenses/' + expense.id + '/revisions/3').status, 'void');
});

test('default catalog account is validated, changed with CAS and tracked independently from invoices', async () => {
  const { db, cmd } = fixture();
  const saving = { catalogItemId: 'service', accountId: 'labor-split', expectedVersion: 0 };
  await rejectCode(cmd('save_item_account', saving, 'mapping-deny-001'), 'permission-denied');
  await rejectCode(
    cmd('save_item_account', { ...saving, accountId: 'labor' }, 'mapping-deny-002', 'finance'),
    'failed-precondition',
  );
  await rejectCode(
    cmd('save_item_account', { ...saving, accountId: 'fuel' }, 'mapping-deny-003', 'finance'),
    'failed-precondition',
  );
  const saved = await cmd('save_item_account', saving, 'mapping-save-001', 'finance');
  assert.equal(saved.item.version, 1);
  await rejectCode(cmd('save_item_account', saving, 'mapping-save-002', 'finance'), 'aborted');
  const read = await cmd('get_item_accounts', { catalogItemIds: ['service', 'service', 'missing'] });
  assert.deepEqual(read.items, [{ catalogItemId: 'service', accountId: 'labor-split', version: 1 }]);
  const prior = db.read(base + '/itemAccounts/service/revisions/1');
  assert.equal(prior.account.code, '4110');
  await rejectCode(cmd('get_item_accounts', { catalogItemIds: ['wrong/id'] }), 'invalid-argument');
});

test('plan changes keep immutable before/after evidence and role boundaries', async () => {
  const { db, cmd } = fixture();
  const data = {
    id: 'repair-extra',
    parentId: 'labor',
    code: '4170',
    name: 'Servicio especial',
    active: true,
    type: 'income',
    expectedVersion: 0,
  };
  const { account } = await cmd('save_account', data, 'account-create-1', 'finance');
  assert.equal(account.version, 1);
  const archive = { id: account.id, expectedVersion: 1 };
  await cmd('archive_account', archive, 'account-archive-1', 'finance');
  assert.equal(db.read(base + '/config/chart/revisions/2').previous.active, true);
  assert.equal(db.read(base + '/config/chart/revisions/2').account.active, false);
});

test('HTTP limits service to authenticated same-origin requests and masks internal errors', async () => {
  const { db } = fixture();
  const verified = [];
  const handler = createCommercialWorkspaceHandler({
    db,
    getConfig: () => ({ enabled: true, startDate: '2026-12-01' }),
    verifyIdToken: async (t, r) => {
      verified.push([t, r]);
      return { uid: 'office' };
    },
  });
  async function call(payload, { origin = 'https://demac-aruba.com', token = 'ok' } = {}) {
    const req = {
      method: 'POST',
      body: payload,
      get: (key) =>
        ({ origin, authorization: token ? 'Bearer ' + token : '', 'content-type': 'application/json' })[key],
    };
    const res = {
      statusCode: 200,
      set() {},
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(v) {
        this.body = v;
        return this;
      },
    };
    await handler(req, res);
    return res;
  }
  assert.equal((await call({ action: 'list_accounts' }, { origin: 'https://invalid.example' })).statusCode, 403);
  assert.equal((await call({ action: 'list_accounts' }, { token: null })).statusCode, 401);
  assert.equal((await call({ action: 'list_accounts', data: [] })).statusCode, 400);
  assert.equal((await call({ action: 'get_document', data: { id: 'no' } })).statusCode, 404);
  assert.deepEqual(verified.at(-1), ['ok', true]);
  const resp = await call({ action: 'quote_document', data: { ...sale, customerId: 'ghost' } });
  assert.equal(resp.statusCode, 400);
  assert.equal(resp.body.error.code, 'invalid_customer');
});

test('appointment invoice displays later receipts by Aruba date without reauthoring issued amounts', async () => {
  const { db, cmd } = fixture();
  const id = 'DEMAC-INV-2026-000075';
  const invoice = {
    id,
    type: 'invoice',
    number: id,
    status: 'issued',
    customerId: 'walkin',
    propertyId: 'p',
    sourceAppointmentId: 'apt',
    totalCents: 12500,
    receivedCentsAtIssue: 1000,
    receiptsAtIssue: [],
    version: 1,
  };
  db.write(base + '/documents/' + id, invoice);
  db.write('appointments/apt', {
    customerId: 'walkin',
    propertyId: 'p',
    jobCharges: {
      schemaVersion: 1,
      version: 4,
      receivedCents: 11000,
      paymentCount: 2,
      final: { totalCents: 12500 },
    },
  });
  for (const [n, amountCents] of [1000, 10000].entries()) {
    db.write('payments/p' + n, {
      source: 'appointment-operational',
      appointmentId: 'apt',
      customerId: 'walkin',
      propertyId: 'p',
      amountCents,
      amount: { amount: amountCents / 100, currency: 'AWG' },
      currency: 'AWG',
      status: 'recorded',
      method: 'cash',
      verificationStatus: 'office_recorded',
      receivedAt: '2026-12-08T02:00:00Z',
    });
  }
  const read = await cmd('get_document', { id });
  assert.deepEqual(read.paymentSummary, { receivedCents: 11000, balanceCents: 1500 });
  assert.equal(read.receipts[0].date, '2026-12-07');
  assert.deepEqual(db.read(base + '/documents/' + id), invoice);
  const receipt = db.read('payments/p1');
  db.write('payments/p1', { ...receipt, amountCents: 17645 });
  const mismatch = await cmd('get_document', { id });
  assert.equal(mismatch.document.number, id);
  assert.equal(mismatch.paymentSummary, null);
  assert.ok(mismatch.paymentWarning);
});
