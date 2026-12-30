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
  lines: [{ catalogItemId: 'service', quantity: 1 }],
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

function fixture(mapped = true) {
  const db = new TransactionalFirestore({
    'users/office': { role: 'office', active: true },
    'users/finance': { role: 'finance', active: true },
    'users/auditor': { role: 'auditor', active: true },
    'users/driver': { role: 'technician', active: true },
    'users/former': { role: 'admin', active: false },
    ...(mapped ? { [base + '/itemAccounts/service']: {catalogItemId:'service', accountId:'labor-split', version:1} } : {}),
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
  for (const action of ['archive_account', 'void_expense', 'get_report', 'get_bank_reconciliation', 'get_opening_review', 'issue_credit_note', 'record_invoice_refund'])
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
      number: 'DEMAC-PAY-2026-000001',
      date: '2026-12-07',
      amountCents: 2500,
      method: 'transfer',
      reference: 'T-101',
      status: 'recorded',
    },
  ]);
  assert.deepEqual(paymentSummary, { receivedCents: 2500, balanceCents: 10000 });
});

async function approvedEstimate(cmd) {
  const data = { ...sale, date: '2026-12-01' };
  const { quote } = await cmd('quote_document', data);
  const issued = await cmd('create_estimate', { ...data, quoteToken: quote.quoteToken }, 'issue-estimate-001');
  const estimateId = issued.document.id;
  return (await cmd('approve_estimate', {
    estimateId, expectedVersion: 1, approvalReference: 'Prueba firmada',
  }, 'approve-estimate-001')).document;
}

test('approved estimate advances retain identity, date, method and number across conversion and invoice settlement', async () => {
  const { db, cmd } = fixture();
  const estimate = await approvedEstimate(cmd);
  const first = { estimateId: estimate.id, expectedVersion: estimate.version, amount: '90.40',
    method: 'pos', reference: 'SWIPE-1', receivedDate: '2026-12-02' };
  const record = () => cmd('record_estimate_payment', first, 'estimate-receipt-01');
  const [a, retry] = await Promise.all([record(), record()]);
  assert.deepEqual(a, retry);
  assert.equal(a.receipt.number, 'DEMAC-PAY-2026-000001');
  assert.equal(a.receipt.invoiceId, undefined);
  assert.equal(a.receipt.estimateId, estimate.id);
  assert.equal(a.document.balanceCents, 3460);
  await rejectCode(cmd('record_estimate_payment', first, 'estimate-stale-02'), 'version_conflict');
  await rejectCode(cmd('record_estimate_payment', { ...first, expectedVersion: a.document.version,
    amount: '10', reference: '  swipe-1 ' }, 'estimate-repeat-02'), 'payment_duplicate');
  await rejectCode(cmd('record_estimate_payment', { ...first, amount: '90' }, 'estimate-receipt-01'), 'already-exists');
  const b = await cmd('record_estimate_payment', { ...first, expectedVersion: a.document.version,
    amount: '9.60', method: 'transfer', reference: 'REF-2', receivedDate: '2026-12-04' }, 'estimate-receipt-02');
  assert.equal(b.receipt.number, 'DEMAC-PAY-2026-000002');
  const before = await cmd('get_document', { id: estimate.id });
  assert.deepEqual(before.paymentSummary, { receivedCents: 10000, balanceCents: 2500 });
  assert.equal(before.receipts.length, 2);
  assert.equal(before.receipts.find(r => r.id === a.receipt.id).date, '2026-12-02');
  assert.equal(before.receipts.find(r => r.id === b.receipt.id).method, 'transfer');
  const convert = () => cmd('convert_estimate', {
    estimateId: estimate.id, expectedVersion: b.document.version, date: '2026-12-07',
  }, 'estimate-convert-01');
  const [converted, replay] = await Promise.all([convert(), convert()]);
  assert.deepEqual(converted, replay);
  const invoice = converted.document;
  assert.equal(invoice.receivedCentsAtIssue, 10000);
  assert.equal(invoice.balanceCents, 2500);
  assert.deepEqual(db.read('payments/' + a.receipt.id), a.receipt);
  assert.deepEqual(db.read('payments/' + b.receipt.id), b.receipt);
  assert.deepEqual(await record(), a);
  assert.deepEqual((await cmd('get_document', { id: invoice.id })).receipts, before.receipts);
  await rejectCode(cmd('record_invoice_payment', { invoiceId: invoice.id, expectedVersion: invoice.version,
    amount: '9.60', method: 'transfer', reference: 'ref-2', receivedDate: '2026-12-07' },
    'invoice-repeat-transfer'), 'payment_duplicate');
  await rejectCode(cmd('record_estimate_payment', { ...first, expectedVersion: b.document.version + 1 },
    'estimate-payment-too-late'), 'invalid_transition');
  const final = await cmd('record_invoice_payment', { invoiceId: invoice.id, expectedVersion: invoice.version,
    amount: '25.00', method: 'cash', receivedDate: '2026-12-07' }, 'estimate-settlement-03');
  assert.equal(final.receipt.number, 'DEMAC-PAY-2026-000003');
  assert.equal(final.document.balanceCents, 0);
  const all = await cmd('get_document', { id: invoice.id });
  assert.deepEqual(all.paymentSummary, { receivedCents: 12500, balanceCents: 0 });
  assert.equal(all.receipts.length, 3);
  const pages = [];
  let cursor = null;
  do {
    const page = await cmd('list_invoice_payments', { invoiceId: invoice.id, cursor, limit: 1 });
    pages.push(...page.receipts);
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(pages, all.receipts);
  assert.deepEqual((await cmd('get_document', { id: estimate.id })).receipts, before.receipts);
  assert.equal([...db.store.keys()].filter(k => k.startsWith('payments/')).length, 3);
  const sourcePath = base + '/documents/' + estimate.id;
  db.write(sourcePath, { ...db.read(sourcePath), invoiceId: 'other' });
  assert.equal((await cmd('get_document', { id: invoice.id })).paymentSummary, null);
});

test('advance authorization, cutover, tamper and overpayment guards leave receipts and numbering intact', async () => {
  const { db, config, cmd } = fixture();
  const approved = await approvedEstimate(cmd);
  const data = { estimateId: approved.id, expectedVersion: approved.version, amount: '125',
    method: 'transfer', reference: 'BANK', receivedDate: '2026-12-02' };
  const pay = (patch, uid) => cmd('record_estimate_payment', { ...data, ...patch }, 'estimate-full-payment', uid);
  for (const uid of ['auditor', 'former', 'driver']) await rejectCode(pay({}, uid), 'permission-denied');
  await rejectCode(pay({ amount: '125.01' }), 'payment_balance');
  await rejectCode(pay({ receivedDate: '2026-11-30' }), 'failed-precondition');
  await rejectCode(pay({ receivedDate: '2026-12-08' }), 'payment_date');
  await rejectCode(pay({ reference: '' }), 'payment_reference');
  assert.equal(db.read(base + '/counters/PAY-2026'), undefined);
  const a = await pay({});
  assert.equal(a.receipt.number, 'DEMAC-PAY-2026-000001');
  assert.equal(a.document.balanceCents, 0);
  db.write('payments/' + a.receipt.id, { ...a.receipt, amountCents: 1, amount: { amount: 0.01, currency: 'AWG' } });
  await rejectCode(cmd('convert_estimate', { estimateId: approved.id, expectedVersion: a.document.version,
    date: '2026-12-07' }, 'inconsistent-advance'), 'failed-precondition');
  assert.equal(db.read(base + '/counters/INV-2026'), undefined);
  assert.equal(db.read(base + '/documents/' + approved.id).status, 'approved');
  config.enabled = false;
  await rejectCode(pay({}), 'module-disabled');
  config.enabled = true;
  db.write('users/office', { role: 'office', active: false });
  await rejectCode(pay({}), 'permission-denied');
});

test('many cash advances without references reconcile across pages and cannot race conversion', async () => {
  const { db, cmd } = fixture();
  let sale = await approvedEstimate(cmd);
  const advance = index => cmd('record_estimate_payment', {
    estimateId: sale.id, expectedVersion: sale.version, amount: '1.01', method: 'cash', receivedDate: '2026-12-03',
  }, 'cash-advance-' + index);
  for (let i = 0; i < 51; i++) sale = (await advance(i)).document;
  const detail = await cmd('get_document', { id: sale.id });
  assert.equal(detail.receipts.length, 50);
  assert.ok(detail.nextReceiptCursor);
  const next = await cmd('list_invoice_payments', { invoiceId: sale.id, cursor: detail.nextReceiptCursor });
  assert.equal(next.receipts.length, 1);
  assert.equal(next.nextCursor, null);
  const convert = () => cmd('convert_estimate', {
    estimateId: sale.id, expectedVersion: sale.version, date: '2026-12-07',
  }, 'convert-many-advances');
  const races = await Promise.allSettled([convert(), advance(51)]);
  assert.equal(races.filter(r => r.status === 'fulfilled').length, 1);
  assert.ok(['version_conflict', 'invalid_transition'].includes(races.find(r => r.status === 'rejected').reason.code));
  let invoice = races[0].value?.document;
  if (!invoice) {
    sale = races[1].value.document;
    invoice = (await convert()).document;
  }
  const count = [...db.store.keys()].filter(k => k.startsWith('payments/')).length;
  assert.equal(invoice.receivedCents, count * 101);
  assert.equal(invoice.balanceCents, invoice.totalCents - count * 101);
  assert.equal(db.read(base + '/counters/INV-2026').last, 1);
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
  const { db, cmd } = fixture(false);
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

test('Finance classifies preset and catalog IDs independently and rejects stale or ambiguous edits', async () => {
  const {db,cmd} = fixture();
  db.write('services/standard_service',{name:'Catalog item',active:true});
  const first = {presetId:'standard_service', accountId:'labor-split', expectedVersion:0};
  const save = (fields,id,uid='finance') => cmd('save_item_account',fields,id,uid);
  for (const uid of ['office','driver','auditor']) await rejectCode(save(first,'denied-preset-entry',uid),'permission-denied');
  for (const data of [{...first,presetId:'arbitrary'},{...first,catalogItemId:'service'}])
    await rejectCode(save(data,'ambiguous-account-id'),'invalid-argument');
  const saved = await save(first,'preset-assign-0001');
  assert.deepEqual(await save(first,'preset-assign-0001'),saved);
  await rejectCode(save(first,'preset-assign-0002'),'aborted');
  await save({catalogItemId:'standard_service', accountId:'residential-split',expectedVersion:0},'same-catalog-id-1');
  const preset = await cmd('get_item_accounts',{presetIds:['standard_service']});
  assert.deepEqual(preset.items,[{presetId:'standard_service',accountId:'labor-split',version:1}]);
  assert.equal(db.read(base+'/itemAccounts/standard_service').accountId,'residential-split');
  assert.equal(db.read(base+'/presetAccounts/standard_service/revisions/1').item.updatedBy,'finance');
});

async function directInvoice(cmd, input = sale, actor = 'office') {
  const { quote } = await cmd('quote_document', input, undefined, actor);
  return (await cmd('create_invoice', { ...input, quoteToken: quote.quoteToken }, 'issue-for-revision', actor)).document;
}

async function revisionInput(cmd, document, lines, actor = 'office') {
  const data = { ...sale, lines, invoiceId: document.id, expectedVersion: document.version };
  const { quote } = await cmd('quote_document', data, undefined, actor);
  return { ...data, quoteToken: quote.quoteToken };
}

const group = '46da1c3a-094a-459e-8bb5-b1aace0113ea';
function guidedLine(role, fields = {}, quantity = 2) {
  return { catalogItemId: role === 'main' ? 'unit' : 'service', quantity, guided: { group, role, ...fields } };
}
function guidedFixture() {
  const state = fixture();
  state.db.write('services/unit', { name: 'Test split', active: true, itemType: 'Producto', basePrice: 600 });
  state.db.write(base + '/itemAccounts/unit', { catalogItemId: 'unit', accountId: 'residential-split', version: 1 });
  const input = { ...sale, guidedVersion: 1, lines: [
    guidedLine('main', { coating: 'accepted', upgrade: 'budget', support: 'standard',
      capacity: 12000, location: 'first', installation: 'extended' }),
    guidedLine('coating'), guidedLine('support'), guidedLine('installation'),
    guidedLine('conduit', {}, 3.5), guidedLine('removal', {}, 1), ...sale.lines,
  ] };
  const quoted = async (data) => ({ ...data, quoteToken: (await state.cmd('quote_document', data)).quote.quoteToken });
  return { ...state, input, quoted };
}

test('guided answers survive estimate revisions and conversion without pricing, stock or customer text effects', async () => {
  const { cmd, db, input, quoted } = guidedFixture();
  const plain = input.lines.map(({ guided, ...line }) => line);
  const { quote } = await cmd('quote_document', { ...sale, lines: plain });
  const create = await quoted(input);
  const { document } = await cmd('create_estimate', create, 'guided-create-01');
  assert.equal(document.totalCents, quote.totalCents);
  assert.deepEqual(document.lines.map(({ guided, ...line }) => line), quote.lines);
  assert.deepEqual(document.lines.map(line => line.guided), input.lines.map(line => line.guided));
  assert.equal(document.createdBy, 'office');
  assert.equal(document.createdAt, at.toISOString());
  const path = base + '/documents/' + document.id;
  const update = await quoted({ ...input, estimateId: document.id, expectedVersion: 1, lines: [
    guidedLine('main', { support: 'heavy', upgrade: 'accepted', coating: 'unwanted', location: 'flat_roof' }),
    guidedLine('support'),
  ] });
  const altered = structuredClone(update);
  altered.lines[0].guided.coating = 'pending';
  await rejectCode(cmd('update_estimate', altered, 'guided-estimate-token'), 'quote_changed');
  await rejectCode(cmd('update_estimate', { ...update, guidedVersion: '1' }, 'guided-estimate-version'), 'guided_version_required');
  assert.equal(db.read(path + '/revisions/1'), undefined);
  const { document: edited } = await cmd('update_estimate', update, 'guided-revise-01', 'finance');
  assert.deepEqual(db.read(path + '/revisions/1'), document);
  assert.equal(edited.updatedBy, 'finance');
  assert.equal(edited.updatedAt, at.toISOString());
  assert.equal(edited.lines[0].guided.upgrade, 'accepted');
  assert.deepEqual((await cmd('get_document', { id: document.id })).document, edited);
  await cmd('approve_estimate', { estimateId: document.id, expectedVersion: 2, approvalReference: 'Test' }, 'guided-approve-01');
  db.write('services/unit', { ...db.read('services/unit'), basePrice: 900 });
  const convert = () => cmd('convert_estimate', {
    estimateId: document.id, expectedVersion: 3, date: sale.date,
  }, 'guided-convert-01');
  const [{ document: invoice }, replay] = await Promise.all([convert(), convert()]);
  assert.deepEqual(invoice, replay.document);
  assert.deepEqual(invoice.lines, edited.lines);
  assert.equal(invoice.sourceEstimateId, document.id);
  assert.equal(invoice.totalCents, edited.totalCents);
  assert.deepEqual((await cmd('list_documents', { type: 'invoice' })).documents[0].lines, edited.lines);
  assert.deepEqual((await cmd('list_documents', { type: 'estimate' })).documents[0].lines, edited.lines);
  assert.ok(![...db.store.keys()].some(k => k.startsWith('payments/') || k.startsWith('inventoryMovements/')));
});

test('guided invoice binds decisions to the quote, exact retry, actor, revision and current permissions', async () => {
  const { cmd, db, input, quoted } = guidedFixture();
  const original = await quoted(input);
  const changed = { ...input, lines: [guidedLine('main', { ...input.lines[0].guided, upgrade: 'pending' }),
    ...input.lines.slice(1)] };
  await rejectCode(cmd('create_invoice', { ...changed, quoteToken: original.quoteToken }, 'guided-stale-001'), 'quote_changed');
  await rejectCode(cmd('create_invoice', { ...original, guidedVersion: 2 }, 'guided-version-01'), 'guided_version_required');
  const { document } = await cmd('create_invoice', original, 'guided-invoice-01');
  assert.deepEqual((await cmd('create_invoice', original, 'guided-invoice-01')).document, document);
  await rejectCode(cmd('create_invoice', changed, 'guided-invoice-01'), 'already-exists');
  const id = document.id;
  const legacy = await revisionInput(cmd, document, input.lines.map(({ guided, ...line }) => line));
  await rejectCode(cmd('update_invoice', legacy, 'guided-legacy-edit'), 'guided_version_required');
  const updated = await quoted({ ...changed, invoiceId: id, expectedVersion: 1 });
  await rejectCode(cmd('update_invoice', { ...updated, quoteToken: original.quoteToken }, 'guided-edit-token'), 'quote_changed');
  await rejectCode(cmd('update_invoice', updated, 'guided-no-access', 'auditor'), 'permission-denied');
  const { document: edited } = await cmd('update_invoice', updated, 'guided-invoice-02');
  assert.equal(edited.totalCents, document.totalCents);
  assert.equal(edited.lines[0].guided.upgrade, 'pending');
  assert.deepEqual(db.read(base + '/documents/' + id + '/revisions/1'), document);
  assert.deepEqual((await cmd('get_document', { id })).document.lines, edited.lines);
  await rejectCode(cmd('update_invoice', updated, 'guided-invoice-03'), 'version_conflict');
  await rejectCode(cmd('get_document', { id }, undefined, 'driver'), 'permission-denied');
  db.write('users/office', { role: 'office', active: false });
  await rejectCode(cmd('create_invoice', original, 'guided-invoice-01'), 'permission-denied');
});

test('only PVC and rubber support lines allow multiple whole pieces per unit, priced by the catalog', async () => {
  const { cmd, db, quoted } = guidedFixture();
  for (const [kind, price] of [['rubber', 75], ['pvc', 18]]) {
    db.write('services/' + kind, { name: kind, active:true, itemType:'Producto',
      inventoryUse:'material', inventoryUnit:'unit', basePrice:price });
    db.write(base + '/itemAccounts/' + kind, { catalogItemId:kind, accountId:'parts-sales', version:1 });
    const data = (units, pieces) => ({ ...sale, guidedVersion:1, lines:[
      guidedLine('main', { support:kind, upgrade:'not_applicable', capacity:60000 }, units),
      { ...guidedLine('support', {}, pieces), catalogItemId:kind },
    ] });
    const input = await quoted(data(1, 4));
    await rejectCode(cmd('create_estimate', { ...data(1, 2), quoteToken:input.quoteToken },
      'stale-support-' + kind), 'quote_changed');
    const save = () => cmd('create_estimate', input, 'pieces-support-' + kind);
    const { document } = await save();
    assert.deepEqual(await save(), { document });
    assert.equal(document.lines[1].quantity, 4);
    assert.equal(document.lines[1].totalCents, price * 400);
    const revision = await quoted({ ...data(1, 1), estimateId:document.id, expectedVersion:1 });
    await rejectCode(cmd('update_estimate', revision, 'old-editor-' + kind), 'guided_version_required');
    const { document: revised } = await cmd('update_estimate', { ...revision, supportQuantityVersion:1 },
      'new-editor-' + kind);
    assert.equal(revised.lines[1].quantity, 1);
    assert.equal(db.read(base + '/documents/' + document.id + '/revisions/1').lines[1].quantity, 4);
    const { quote } = await cmd('quote_document', data(2, 8));
    assert.equal(quote.lines[1].totalCents, price * 800);
    for (const pieces of [1, 1.5, 3, 1000]) {
      await rejectCode(quoted(data(2, pieces)), 'invalid_guided_items');
    }
  }
  for (const [support, upgrade] of [['standard', 'budget'], ['heavy', 'accepted']]) {
    await rejectCode(quoted({ ...sale, guidedVersion:1, lines:[
      guidedLine('main', { support, upgrade }), guidedLine('support', {}, 8),
    ] }), 'invalid_guided_items');
  }
  for (const role of ['installation', 'coating']) {
    await rejectCode(quoted({ ...sale, guidedVersion:1, lines:[
      guidedLine('main', { support:'rubber', coating:'accepted', installation:'standard' }),
      guidedLine('support', {}, 8), guidedLine('coating', {}, role === 'coating' ? 8 : 2),
      guidedLine('installation', {}, role === 'installation' ? 8 : 2),
    ] }), 'invalid_guided_items');
  }
  assert.ok(![...db.store.keys()].some(k => k.startsWith('payments/') || k.startsWith('inventoryMovements/')));
});

test('guided groups are independent, bounded and cannot record contradictions or untrusted fields', async () => {
  const { cmd, input, db } = guidedFixture();
  const quote = (lines, guidedVersion = 1) => cmd('quote_document', { ...sale, lines, guidedVersion });
  const main = (answers = {}) => guidedLine('main', answers);
  const other = '7283f55a-9ea1-4d5a-91f6-30cc7494ba90';
  const support = guidedLine('support');
  const coating = guidedLine('coating');
  for (const kind of ['pvc', 'rubber']) {
    await quote([support, main({ support: kind, upgrade: 'not_applicable' }),
      main({ group: other, coating: 'already_covered', support: 'none' })]);
  }
  await quote([main({ support: 'none', coating: 'pending' })]);
  await quote([{ ...main({ installation: 'standard' }), catalogItemId: 'service' }]);
  await quote([main({ support: 'standard', upgrade: 'unwanted' }), support]);
  for (const lines of [
    [{ ...main(), guided: null }], [{ ...main(), guided: [] }], [main({ group: 'free text' })],
    [main({ role: 'unknown' })], [main({ price: 0 })], [main({ actorId: 'other' })],
    [main({ capacity: '12000' })], [main({ capacity: 15000 })], [main({ location: 'stairs' })],
    [main({ installation: 'unknown' })], [main({ installation: 'none' }), guidedLine('installation')],
    [main({ coating: 'other' })], [main({ support: 'custom' })], [main({ upgrade: 'not offered' })],
    [main({ coating: 'accepted' })], [main({ coating: 'budget' }), coating], [coating],
    [main(), main()], [main(), guidedLine('removal'), guidedLine('removal')],
    [main(), guidedLine('conduit', { support: 'none' })], [main(), guidedLine('installation', { group: other })],
    [main({ support: 'standard' }), support], [main({ support: 'standard', upgrade: 'accepted' }), support],
    [main({ support: 'heavy', upgrade: 'pending' }), support], [main({ support: 'heavy', upgrade: 'accepted' })],
    [main({ support: 'pvc', upgrade: 'budget' }), support], [main({ support: 'none' }), support],
    [main({ upgrade: 'accepted' })], [main({ coating: 'accepted' }), guidedLine('coating', {}, 1)],
    [main({ support: 'rubber' }), guidedLine('support', {}, 3)], [main(), guidedLine('installation', {}, 1)],
    [{ ...main(), catalogItemId: 'service', quantity: 1.5 }],
  ]) await rejectCode(quote(lines), 'invalid_guided_items');
  await rejectCode(quote(input.lines, 2), 'guided_version_required');
  await rejectCode(cmd('quote_document', { ...sale, lines: input.lines }), 'guided_version_required');
  assert.ok(![...db.store.keys()].some(k => k.includes('/commands/') || k.includes('/documents/')));
});

test('invoice revision keeps one number and prior evidence across duplicate clicks, changed input and stale writers', async () => {
  const { db, cmd } = fixture();
  const doc = await directInvoice(cmd);
  const id = doc.id;
  const path = base + '/documents/' + id;
  const allocation = base + '/allocationPending/' + id;
  const previous = db.read(allocation);
  assert.equal((await cmd('get_document', { id })).canEditInvoice, true);
  const changed = await revisionInput(cmd, doc, [{ catalogItemId:'service', quantity:2, description:'New scope' }]);
  const [a, b] = await Promise.all([1, 2].map(() => cmd('update_invoice', changed, 'revision-attempt-1')));
  assert.deepEqual(a, b);
  assert.equal(a.document.version, 2);
  assert.equal(a.document.number, doc.number);
  assert.equal(a.document.balanceCents, 25000);
  assert.notEqual(a.document.lines[0].id, doc.lines[0].id);
  assert.equal(a.document.updatedBy, 'office');
  assert.deepEqual(db.read(path + '/revisions/1'), doc);
  assert.deepEqual(db.read(base + '/allocationSnapshots/' + id + '/revisions/1').partial, previous);
  assert.equal(db.read(base + '/counters/INV-2026').last, 1);
  assert.equal((await cmd('list_documents', { type:'invoice' })).documents.length, 1);
  await rejectCode(cmd('update_invoice', { ...changed, terms:'Different' }, 'revision-attempt-1'), 'already-exists');
  await rejectCode(cmd('update_invoice', changed, 'revision-attempt-2'), 'version_conflict');
  const second = await revisionInput(cmd, a.document, sale.lines);
  const revised = await cmd('update_invoice', second, 'revision-attempt-3');
  assert.deepEqual(db.read(path + '/revisions/2'), a.document);
  assert.equal(revised.document.version, 3);
  assert.equal(revised.document.balanceCents, 12500);
  assert.equal((await cmd('get_document', { id })).paymentSummary.balanceCents, 12500);
  assert.equal((await cmd('update_invoice', changed, 'revision-attempt-1')).document.version, 2);
  assert.equal(db.read(path).version, 3, 'Replaying an earlier request cannot roll the invoice back');
});

test('invoice changes enforce identity, authorization, historical locks and canonical dependencies', async () => {
  const { db, cmd } = fixture();
  const doc = await directInvoice(cmd);
  const path = base + '/documents/' + doc.id;
  const change = await revisionInput(cmd, doc, sale.lines);
  const attempt = (extra = {}, user) => cmd('update_invoice', { ...change, ...extra }, 'blocked-revision-01', user);
  for (const user of ['auditor','driver','former']) await rejectCode(attempt({}, user), 'permission-denied');
  for (const extra of [{customerId:'other'}, {date:'2026-12-04'}, {propertyId:'other'}])
    await rejectCode(attempt(extra), 'invoice_identity');
  await rejectCode(attempt({quoteToken:'stale'}), 'quote_changed');
  await rejectCode(attempt({lines:[{ ...sale.lines[0], discountBps:500 }]}), 'invalid_discount');
  for (const extra of [{receivedCents:1}, {balanceCents:0}, {sourceEstimateId:'approved'}, {sourceAppointmentId:'scheduled'},
    {adjustments:[]}, {version:2}, {refundedCents:15}]) {
    db.write(path, { ...doc, ...extra });
    await rejectCode(attempt({expectedVersion:extra.version ?? 1}), 'invalid_transition');
  }
  db.write(path,doc);
  const snapshot = base + '/allocationSnapshots/' + doc.id;
  db.write(snapshot, { source:'finance_confirmation' });
  await rejectCode(attempt(), 'failed-precondition');
  assert.ok(!(await cmd('get_document', {id:doc.id})).canEditInvoice);
  db.store.delete(snapshot);
  db.write('payments/voided', { invoiceId:doc.id, status:'voided' });
  await rejectCode(attempt(), 'invalid_transition');
  db.store.delete('payments/voided');
  db.write(path + '/fulfillments/line-1', {status:'released'});
  await rejectCode(attempt(), 'invalid_transition');
  assert.deepEqual(db.read(path), doc);
  assert.equal(db.read(path + '/revisions/1'), undefined);
});

test('a receipt racing a revision commits once against the original version', async () => {
  const { cmd, db } = fixture();
  const doc = await directInvoice(cmd);
  const change = await revisionInput(cmd, doc, [{ catalogItemId:'service', quantity:2 }]);
  const pay = { invoiceId:doc.id, expectedVersion:1, amount:'20', method:'cash', receivedDate:sale.date };
  const results = await Promise.allSettled([cmd('record_invoice_payment', pay, 'racing-payment-001'),
    cmd('update_invoice', change, 'racing-revision-001')]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'version_conflict');
  const current = db.read(base + '/documents/' + doc.id);
  assert.equal(current.version, 2);
  if (current.receivedCents) {
    assert.equal(current.balanceCents, 10500);
    await rejectCode(cmd('update_invoice', {...change,expectedVersion:2}, 'revision-after-payment'), 'invalid_transition');
  } else assert.equal(current.balanceCents, 25000);
});

test('discounted revisions preserve verified basis points, private cost versions, and reject a stale stock reservation', async () => {
  const { db, cmd } = fixture();
  const policy = { catalogItemId:'service', expectedVersion:0, unitEquipmentCostCents:1250,
    unitMaterialsCostCents:0, unitConsumablesCostCents:0, marketingBps:1000, profitBps:2500, reason:'Original costs' };
  await cmd('save_allocation_policy', policy, 'policy-for-revision', 'finance');
  db.write('services/service', { basePrice:125, name:'Unit', active:true, itemType:'Producto' });
  const line = {catalogItemId:'service', quantity:1, discountCents:625, discountBps:500};
  const doc = await directInvoice(cmd,{...sale, lines:[line]},'finance');
  const frozen = base + '/allocationSnapshots/' + doc.id;
  const prior = db.read(frozen);
  assert.equal(doc.lines[0].discountBps, 500);
  await cmd('save_allocation_policy', { ...policy, expectedVersion:1, profitBps:2000, unitEquipmentCostCents:2500 },
    'policy-change-after-issue', 'finance');
  const change = await revisionInput(cmd, doc, [{...line, quantity:2, discountCents:1250}], 'finance');
  await rejectCode(cmd('update_invoice', await revisionInput(cmd, doc, sale.lines), 'stripped-discount'), 'permission-denied');
  await rejectCode(cmd('update_invoice', {...change, lines:[{...change.lines[0],discountBps:800}]},
    'wrong-percentage', 'finance'), 'invalid_discount');
  const { document } = await cmd('update_invoice', change, 'revision-discounted', 'finance');
  assert.equal(document.totalCents, 23750);
  assert.equal(document.lines[0].discountBps, 500);
  assert.equal(document.lines[0].discountCents, 1250);
  assert.equal(document.lines[0].profitBps, undefined);
  assert.equal(db.read(frozen).lines[0].equipmentCostCents, 2500);
  assert.equal(db.read(frozen).lines[0].profitBps, 2500);
  assert.equal(db.read(frozen).policyVersions[0].version,1);
  assert.deepEqual(db.read(frozen + '/revisions/1').snapshot, prior);
  await rejectCode(cmd('update_invoice_stock', { invoiceId:doc.id, lineId:doc.lines[0].id, operation:'reserve',
    expectedStockVersion:0, locationId:'WH-MAIN' }, 'stale-stock-reserve'), 'product_line_required');
});

test('a revision moves its active allocation atomically between partial and complete, retaining both versions', async () => {
  const { db, cmd } = fixture();
  const doc = await directInvoice(cmd);
  const frozen = base + '/allocationSnapshots/' + doc.id;
  const pending = base + '/allocationPending/' + doc.id;
  const first = db.read(pending);
  await cmd('save_allocation_policy', { catalogItemId:'service', expectedVersion:0, unitEquipmentCostCents:0,
    unitMaterialsCostCents:0, unitConsumablesCostCents:0, marketingBps:1000, profitBps:2500, reason:'Approved costs' },
    'confirmed-policy-new', 'finance');
  const change = await revisionInput(cmd, doc, [{catalogItemId:'service', quantity:2}]);
  const { document } = await cmd('update_invoice', change, 'revise-to-complete');
  assert.equal(db.read(pending), undefined);
  assert.equal(db.read(frozen).totalCents,25000);
  assert.deepEqual(db.read(frozen + '/revisions/1').partial, first);
  db.write('services/new', { name:'Added service', active:true, basePrice:100 });
  db.write(base + '/itemAccounts/new', { catalogItemId:'new', version:1, accountId:'labor-split' });
  const updated = await revisionInput(cmd, document, [...sale.lines, {catalogItemId:'new', quantity:1}]);
  const active = db.read(frozen);
  await cmd('update_invoice', updated, 'revise-to-partial');
  assert.equal(db.read(frozen), undefined);
  assert.deepEqual(db.read(frozen + '/revisions/2').snapshot, active);
  assert.equal(db.read(pending).lines[0].saleCents,12500);
});

function stockFixture() {
  const { cmd, db } = fixture();
  const warehouse = (id, onHand, patch = {}) => db.write('commercialProductStock/' + id, {
    productId: id, verifiedAt: at, balances: {
      'WH-MAIN': { onHand, reserved: 0 }, 'VAN-1': { onHand: 5, reserved: 1, minimum: 2, target: 4 },
    }, ...patch,
  });
  for (const id of ['split', 'bracket', 'kit', 'wire']) {
    db.write('services/' + id, { name:id, sku:'demo-' + id, itemType:'Producto', basePrice:45, active:true,
      inventoryUse:id === 'split' ? 'equipment' : 'material', inventoryUnit:id === 'wire' ? 'm' : 'unit' });
    db.write(base + '/itemAccounts/' + id, {
      catalogItemId:id, accountId:id === 'split' ? 'residential-split' : 'parts-sales', version:1,
    });
    warehouse(id, 2);
  }
  const stock = id => db.read('commercialProductStock/' + id).balances['WH-MAIN'];
  const quote = async ids => {
    const input = { ...sale, lines: ids.map(id => typeof id === 'string' ? { catalogItemId:id, quantity:1 } : id) };
    return { ...input, quoteToken: (await cmd('quote_document', input)).quote.quoteToken };
  };
  return { cmd, db, warehouse, stock, quote };
}

test('conversion holds each repeated product line once, excluding all service work, without issuing goods', async () => {
  const { cmd, db, stock, quote } = stockFixture();
  const input = await quote(['split', 'service', 'bracket', 'kit', 'service', 'bracket', 'kit']);
  const { document: estimate } = await cmd('create_estimate', input, 'estimate-creation');
  await cmd('approve_estimate', { estimateId:estimate.id, expectedVersion:1, approvalReference:'Approved demo' },
    'estimate-approval');
  assert.equal(stock('split').reserved, 0);
  const convert = () => cmd('convert_estimate', { estimateId:estimate.id, expectedVersion:2, date:sale.date },
    'approved-conversion');
  const [first, again] = await Promise.all([convert(), convert()]);
  assert.deepEqual(first, again);
  assert.deepEqual(first.stockReview, []);
  assert.deepEqual(first.stock.map(row => row.lineId), ['line-1', 'line-3', 'line-4', 'line-6', 'line-7']);
  assert.equal(new Set(first.stock.map(row => row.reservationId)).size, 5);
  assert.equal(new Set(first.stock.map(row => row.movementId)).size, 5);
  for (const row of first.stock) {
    assert.equal(row.status, 'reserved');
    assert.equal(row.locationId, 'WH-MAIN');
    assert.equal(row.invoiceId, first.document.id);
    assert.equal(db.read(base + '/invoiceStockReservations/' + row.reservationId).status, 'active');
    assert.equal(db.read('inventoryMovements/' + row.movementId).type, 'commercial_reservation_reserved');
  }
  for (const id of ['split', 'bracket', 'kit']) {
    assert.equal(stock(id).onHand, 2);
    assert.equal(stock(id).reserved, id === 'split' ? 1 : 2);
    assert.deepEqual(db.read('commercialProductStock/' + id).balances['VAN-1'], {onHand:5,reserved:1,minimum:2,target:4});
  }
  assert.equal((await cmd('get_document', {id:first.document.id})).stock.length, 5);
  assert.equal([...db.store.keys()].filter(k => k.startsWith('inventoryMovements/')).length, 5);
});

test('competing invoices cannot overclaim stock, and retries preserve receipt, delivery and release decisions', async () => {
  const { cmd, db, stock, quote } = stockFixture();
  const input = await quote(['kit', 'kit', 'kit']);
  const orders = await Promise.all(['one', 'two'].map(key => cmd('create_invoice', input, 'issue-parallel-' + key)));
  const winner = orders.find(order => order.stock.length === 2);
  const other = orders.find(order => order.stock.length === 0);
  assert.equal(winner.stockReview.length, 1);
  assert.equal(other.stockReview.length, 3);
  assert.equal(winner.stockReview[0].reason, 'insufficient_stock');
  assert.equal(stock('kit').reserved, 2);
  assert.ok(db.retries > 0);
  const invoiceId = winner.document.id;
  const change = (lineId, operation) => cmd('update_invoice_stock', { invoiceId, lineId,
    operation, expectedStockVersion:1, reason:'Use another location', recipient:'Demo' }, 'manual-action-' + lineId);
  await change('line-1', 'release');
  await change('line-2', 'deliver');
  assert.equal(stock('kit').onHand, 1);
  assert.equal(stock('kit').reserved, 0);
  const recover = () => cmd('reserve_invoice_products', {invoiceId, expectedVersion:1}, 'recover-shortage');
  const [a,b] = await Promise.all([recover(), recover()]);
  assert.deepEqual(a,b);
  assert.deepEqual(a.stock.map(item => item.status), ['released', 'delivered', 'reserved']);
  assert.deepEqual(a.stockReview, []);
  assert.equal((await cmd('get_document', {id:invoiceId})).stockReview, undefined);
  assert.equal(stock('kit').reserved, 1);
  assert.equal(stock('kit').onHand, 1);
  assert.equal([...db.store.keys()].filter(k => k.startsWith('inventoryMovements/')).length, 5);
});

test('warehouse shortages, verification, measured rolls and policy restrictions stay actionable without fake holds', async () => {
  const { cmd, db, warehouse, stock, quote } = stockFixture();
  warehouse('kit', 0);
  warehouse('bracket', 6, {verifiedAt:null});
  const input = await quote(['split', 'bracket', 'kit', {catalogItemId:'wire', quantity:1.25}]);
  const result = await cmd('create_invoice', input, 'mixed-inventory-lines');
  const invoiceId = result.document.id;
  const pending = () => cmd('get_document', {id:invoiceId});
  assert.deepEqual(result.stock.map(row => row.productId), ['split']);
  assert.deepEqual((await pending()).stockReview.map(line => line.reason),
    ['verify_stock', 'insufficient_stock', 'select_roll']);
  assert.equal(stock('wire').reserved, 0);
  assert.equal(stock('bracket').reserved, 0);
  assert.equal(db.read('commercialProductStock/kit').balances['VAN-1'].reserved, 1);
  const retry = {invoiceId, expectedVersion:1};
  warehouse('kit', 2);
  warehouse('bracket', 1);
  db.write('businessSettings/commercial-sales-reservation-policy', {active:false, mode:'manual_release'});
  const blocked = await cmd('reserve_invoice_products', retry, 'retry-policy-denied');
  assert.deepEqual(blocked.stockReview.map(line => line.reason), ['policy_disabled','policy_disabled','select_roll']);
  db.write('businessSettings/commercial-sales-reservation-policy', {active:true, mode:'manual_release'});
  db.write('services/bracket', {...db.read('services/bracket'), sku:'replacement'});
  const fresh = await cmd('reserve_invoice_products', retry, 'retry-after-receipt');
  assert.deepEqual(fresh.stock.map(row => row.productId), ['split', 'kit']);
  assert.deepEqual(fresh.stockReview.map(line => line.reason), ['review_product','select_roll']);
  assert.deepEqual((await pending()).stockReview, fresh.stockReview);
  assert.equal(stock('bracket').reserved, 0);
  assert.equal(stock('split').reserved, 1);
  assert.equal(stock('kit').reserved, 1);
});

test('stock authorization, stale attempts, credited lines, linked work orders and unknown failures fail closed', async () => {
  const { cmd, db, stock, quote } = stockFixture();
  const input = await quote(['split', 'kit']);
  const issued = await cmd('create_invoice', input, 'finance-issued-unreserved', 'finance');
  assert.deepEqual(issued.stockReview.map(r => r.reason), ['stock_permission', 'stock_permission']);
  assert.equal(stock('split').reserved, 0);
  const invoiceId = issued.document.id;
  const retry = {invoiceId, expectedVersion:1};
  await rejectCode(cmd('reserve_invoice_products', retry, 'retry-deny-finance', 'finance'), 'permission-denied');
  await rejectCode(cmd('reserve_invoice_products', {...retry, locationId:'VAN-1'}, 'retry-choose-source'), 'invalid-argument');
  const path = base + '/documents/' + invoiceId;
  db.write(path, { ...issued.document, sourceAppointmentId:'visit' });
  await rejectCode(cmd('reserve_invoice_products', retry, 'linked-visit-attempt'), 'failed-precondition');
  db.write(path, issued.document);
  await cmd('issue_credit_note', { ...retry, amountCents:100, reference:'test credit', reason:'price revision',
    lines:[{lineId:'line-1', amountCents:100}] }, 'partial-credit-first', 'finance');
  await rejectCode(cmd('reserve_invoice_products', retry, 'stale-visit-attempt'), 'version_conflict');
  const result = await cmd('reserve_invoice_products', {...retry, expectedVersion:2}, 'stock-correct-version');
  assert.deepEqual(result.stock.map(row => row.productId), ['kit']);
  assert.equal(stock('split').reserved, 0);
  assert.equal(stock('kit').reserved, 1);
  const before = structuredClone(db.store);
  const run = db.runTransaction.bind(db);
  db.runTransaction = work => run(tx => work({ ...tx, get(ref) {
    if (ref.path === 'commercialProductStock/kit') throw new Error('Test read failure');
    return tx.get(ref);
  } }));
  await assert.rejects(cmd('create_invoice', input, 'storage-test-failure'), /Test read failure/);
  assert.deepEqual(db.store, before);
});

test('eligible product revisions reserve the new quantities once and protect the invoice from later edits', async () => {
  const { cmd, stock } = stockFixture();
  const doc = await directInvoice(cmd);
  const change = await revisionInput(cmd, doc, [{catalogItemId:'kit',quantity:2}]);
  const updated = await cmd('update_invoice', change, 'updated-commercial-sale');
  assert.equal(stock('kit').reserved, 2);
  assert.equal(updated.stock[0].lineId, updated.document.lines[0].id);
  assert.equal(updated.stock[0].quantity, 2);
  const revision = await revisionInput(cmd, updated.document, sale.lines);
  await rejectCode(cmd('update_invoice', revision, 'ineligible-commercial-sale'), 'invalid_transition');
});

test('live appointment blocks invoice edits and cancellation restores edit eligibility without writing on read', async () => {
  const { hashKey } = require('./bookingAuthorityCore');
  const { cmd, db } = fixture();
  const doc = await directInvoice(cmd);
  const { id } = doc;
  const input = await revisionInput(cmd, doc, sale.lines);
  db.write('bookingIdempotency/invoice-' + hashKey(id, 40), { invoiceId:id, appointmentId:'demo-visit' });
  assert.ok((await cmd('get_document', {id})).bookingWarning);
  const appointment = {sourceInvoice:{id}, status:'confirmed'};
  db.write('appointments/demo-visit', appointment);
  const rev = db.revision;
  const read = await cmd('get_document', {id});
  assert.equal(read.bookedAppointmentId, 'demo-visit');
  assert.ok(!read.canEditInvoice);
  assert.equal(db.revision, rev);
  await rejectCode(cmd('update_invoice', input, 'linked-attempt-edit'), 'invalid_transition');
  db.write('appointments/demo-visit', {...appointment, status:'cancelled'});
  assert.equal((await cmd('get_document', {id})).canEditInvoice, true);
});
