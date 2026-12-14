'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { planCommercialDocument } = require('./commercialDocuments');
const { defaultAccounts } = require('./commercialAccounting');

const root = 'commercialWorkspaces/DEMAC';
const customerId = 'customer-a';
const basic = { customerId, propertyId: 'site', date: '2026-12-07', dueDate: '2026-12-31', terms: 'Instalación incluida',
  lines: [{ catalogItemId: 'split', quantity: 1, accountId: 'residential-split' }, { catalogItemId: 'install', quantity: '1.5', accountId: 'labor-installation' }] };

function workspace() {
  const records = new Map(Object.entries({
    'clients/customer-a': { name: 'Cliente de ensayo' },
    'properties/site': { clientId: customerId, address: 'Ubicación de ensayo' },
    'services/split': { name: 'Split unit', itemType: 'Producto', basePrice: 1000, active: true },
    'services/install': { name: 'Instalación', itemType: 'Servicio', active: true, bookingCode: '12k_standard_installation', basePrice: 999 },
    'businessSettings/company-service-pricing-rules': { version: 5, standardInstallationAdinaDemac: [{ btu: 12000, price: 225 }] },
  }));
  const read = async path => structuredClone(records.get(path) ?? null);
  const run = async (action, data, options = {}) => {
    const plan = await planCommercialDocument({ action, data, now: '2026-12-08T02:59:00Z', actorId: 'office-test', read, ...options });
    for (const write of plan.writes) records.set(write.path, structuredClone(write.value));
    return plan.result;
  };
  async function create(action = 'create_estimate', data = basic) {
    const { quote } = await run('quote_document', data);
    return (await run(action, { ...data, quoteToken: quote.quoteToken })).document;
  }
  return { records, run, create };
}
const rejects = (promise, code) => assert.rejects(promise, error => error.code === code);

test('quotes cents, governed exact BTU, physical products and fractional labor, applies the selected leaf account', async () => {
  const { run, records } = workspace();
  const original = records.size;
  const { quote } = await run('quote_document', basic);
  assert.equal(records.size, original);
  assert.equal(quote.totalCents, 133750);
  assert.equal(quote.currency, 'AWG');
  assert.deepEqual(quote.lines.map(line => [line.kind, line.unitCents, line.quantity]), [['product', 100000, 1], ['service', 22500, 1.5]]);
  assert.equal(quote.lines[1].btu, 12000);
  assert.equal(quote.lines[1].account.path.at(-1).code, '4160');
  const again = await run('quote_document', basic, { now: '2026-12-08T03:00:00Z' });
  assert.equal(quote.quoteToken, again.quote.quoteToken);
});

test('rejects a stale price, account edit or changed customer-visible terms before issuing', async () => {
  const { records, run } = workspace();
  const { quote } = await run('quote_document', basic);
  records.get('services/split').basePrice++;
  await rejects(run('create_invoice', { ...basic, quoteToken: quote.quoteToken }), 'quote_changed');
  records.get('services/split').basePrice--;
  const accounts = defaultAccounts();
  accounts.find(account => account.id === 'residential-split').name = 'Renombrado';
  records.set(root + '/config/chart', { accounts });
  await rejects(run('create_invoice', { ...basic, quoteToken: quote.quoteToken }), 'quote_changed');
  records.delete(root + '/config/chart');
  await rejects(run('create_invoice', { ...basic, terms: 'Otros términos', quoteToken: quote.quoteToken }), 'quote_changed');
  assert.equal([...records.keys()].some(key => key.includes('/documents/')), false);
});

test('empty tariff remains unknown and simultaneous sends to a different customer/property cannot reuse the reviewed quote', async () => {
  const { records, run } = workspace();
  records.get('services/split').basePrice = null;
  await rejects(run('quote_document', basic), 'service_pricing_invalid');
  records.get('services/split').basePrice = 0;
  const { quote } = await run('quote_document', basic);
  assert.equal(quote.lines[0].totalCents, 0);
  records.set('clients/other', { name: 'Otra empresa' });
  await rejects(run('create_invoice', { ...basic, customerId: 'other', quoteToken: quote.quoteToken }), 'invalid_property');
  await rejects(run('create_invoice', { ...basic, customerId: 'other', propertyId: '', quoteToken: quote.quoteToken }), 'quote_changed');
});

test('acceptance freezes commercial content for conversion after catalog and accounts are edited or archived', async () => {
  const { records, create, run } = workspace();
  const estimate = await create();
  assert.equal(estimate.number, 'DEMAC-EST-2026-000001');
  await rejects(run('convert_estimate', { estimateId: estimate.id, expectedVersion: 1, date: basic.date }), 'invalid_transition');
  await rejects(run('approve_estimate', { estimateId: estimate.id, expectedVersion: 1 }), 'approval_required');
  const { document: approved } = await run('approve_estimate', { estimateId: estimate.id, expectedVersion: 1, approvalReference: 'Aprobación firmada A' });
  records.get('services/install').active = false;
  records.get('services/split').basePrice = 22;
  records.set(root + '/config/chart', { accounts: [] });
  const { document: invoice } = await run('convert_estimate', { estimateId: estimate.id, expectedVersion: 2, date: '2026-12-07' });
  assert.equal(invoice.id, 'DEMAC-INV-2026-000001');
  assert.equal(invoice.sourceEstimateVersion, approved.version);
  assert.deepEqual(invoice.lines, estimate.lines);
  assert.equal(invoice.totalCents, estimate.totalCents);
  assert.equal(invoice.balanceCents, estimate.totalCents);
  assert.equal(invoice.receivedCents, 0);
  assert.equal(records.get(root + '/documents/' + estimate.id).status, 'converted');
  await rejects(run('convert_estimate', { estimateId: estimate.id, expectedVersion: 2, date: basic.date }), 'version_conflict');
  await rejects(run('convert_estimate', { estimateId: estimate.id, expectedVersion: 3, date: basic.date }), 'invalid_transition');
});

test('rejects expired acceptance and uses the local Aruba date at midnight UTC', async () => {
  const { create, run } = workspace();
  const estimate = await create('create_estimate', { ...basic, date: '2026-12-01', dueDate: '2026-12-06' });
  await rejects(run('approve_estimate', { estimateId: estimate.id, expectedVersion: 1, approvalReference: 'Firma' }), 'expired_estimate');
  await rejects(run('quote_document', { ...basic, date: '2026-12-08' }), 'invalid_date');
  await rejects(run('quote_document', { ...basic, date: '2026-02-31' }), 'invalid_date');
});

test('independent estimate and invoice series refuse overwritten numbers and corrupted counters', async () => {
  const { records, create } = workspace();
  await create('create_invoice');
  await create();
  const second = await create('create_invoice');
  assert.equal(second.number, 'DEMAC-INV-2026-000002');
  records.delete(root + '/counters/INV-2026');
  await rejects(create('create_invoice'), 'number_conflict');
  records.set(root + '/counters/INV-2026', { last: -1 });
  await rejects(create('create_invoice'), 'invalid_counter');
});

test('rejects a parent, expense or inactive classification and fractional physical stock', async () => {
  const { records, run } = workspace();
  const line = basic.lines[0];
  for (const accountId of ['labor', 'fuel', 'not-configured']) {
    await assert.rejects(run('quote_document', { ...basic, lines: [{ ...line, accountId }] }));
  }
  await rejects(run('quote_document', { ...basic, lines: [{ ...line, quantity: 1.5 }] }), 'invalid_quantity');
  const accounts = defaultAccounts();
  accounts.find(account => account.id === 'residential-split').active = false;
  records.set(root + '/config/chart', { accounts });
  await assert.rejects(run('quote_document', basic));
});

test('receipt uses cents, Aruba date, immutable identity and source; no direct payment against an appointment-linked invoice', async () => {
  const { run, create, records } = workspace();
  const invoice = await create('create_invoice');
  const pay = { invoiceId: invoice.id, expectedVersion: 1, amount: '150.10', receivedDate: basic.date, method: 'pos', reference: 'POS-TEST', requestId: 'receipt-test' };
  await rejects(run('record_invoice_payment', { ...pay, reference: '' }), 'payment_reference');
  const { document, receipt } = await run('record_invoice_payment', pay);
  assert.equal(document.balanceCents, 118740);
  assert.equal(receipt.source, 'demac-commercial');
  assert.equal(receipt.receivedAt, '2026-12-07T04:00:00.000Z');
  assert.deepEqual(receipt.amount, { amount: 150.1, currency: 'AWG' });
  assert.equal([...records.keys()].filter(key => key.startsWith('payments/')).length, 1);
  await rejects(run('record_invoice_payment', pay), 'version_conflict');
  await rejects(run('record_invoice_payment', { ...pay, expectedVersion: 2, requestId: 'next-request', amount: '2000.00' }), 'payment_balance');
  const paid = await run('record_invoice_payment', { ...pay, expectedVersion: 2, requestId: 'next-request', amount: '1187.40' });
  assert.equal(paid.document.balanceCents, 0);
  records.get(root + '/documents/' + invoice.id).sourceAppointmentId = 'appointment-1';
  await rejects(run('record_invoice_payment', { ...pay, expectedVersion: 3, requestId: 'other' }), 'use_appointment_receipts');
});

test('only approved estimates accept advances including full payment, with independent annual PAY series', async () => {
  const { run, create, records } = workspace();
  const estimate = await create();
  const pay = { estimateId: estimate.id, expectedVersion: 1, amount: '900.00',
    method: 'pos', reference: 'PAY-TEST', receivedDate: basic.date, requestId: 'first' };
  await rejects(run('record_estimate_payment', pay), 'invalid_transition');
  const { document: approved } = await run('approve_estimate', {
    estimateId: estimate.id, expectedVersion: 1, approvalReference: 'Aceptado',
  });
  const first = await run('record_estimate_payment', { ...pay, expectedVersion: approved.version });
  assert.equal(first.receipt.number, 'DEMAC-PAY-2026-000001');
  assert.equal(first.document.balanceCents, 43750);
  const next = { ...pay, amount: '437.50', expectedVersion: first.document.version, requestId: 'second' };
  records.delete(root + '/counters/PAY-2026');
  await rejects(run('record_estimate_payment', next), 'number_conflict');
  records.set(root + '/counters/PAY-2026', { last: 999999 });
  await rejects(run('record_estimate_payment', next), 'invalid_counter');
  const nextYear = { now: '2027-01-01T13:00:00Z' };
  const second = await run('record_estimate_payment', { ...next, receivedDate: '2027-01-01' }, nextYear);
  assert.equal(second.receipt.number, 'DEMAC-PAY-2027-000001');
  assert.equal(second.document.balanceCents, 0);
  assert.equal(records.get(root + '/paymentNumbers/' + second.receipt.number).receiptId, second.receipt.id);
  const { document: invoice } = await run('convert_estimate', {
    estimateId: estimate.id, expectedVersion: second.document.version, date: '2027-01-01',
  }, nextYear);
  assert.equal(invoice.balanceCents, 0);
  assert.equal(invoice.receivedCents, invoice.totalCents);
  assert.equal(invoice.sourceEstimateId, estimate.id);
  assert.equal(invoice.number, 'DEMAC-INV-2027-000001');
  assert.equal([...records.keys()].filter(k => k.startsWith('payments/')).length, 2);
});

function appointmentFixture() {
  const closure = { appointmentId: 'appointment-1', customerId, propertyId: 'site', chargeVersion: 5, lines: [
    { id: 'actual-labor', catalogItemId: 'install', description: 'Reparación aprobada', quantity: 1, unitCents: 13500, totalCents: 13500 },
    { id: 'original-preset', catalogItemId: '', kind: 'service', presetId: 'standard_service', label: 'Servicio estándar', quantity: 1, unitCents: 12500, totalCents: 12500 },
  ], totalCents: 26000, receipts: [{ id: 'old-receipt', amountCents: 5000, date: basic.date, method: 'cash', reference: '' }], receivedCents: 5000 };
  const data = { appointmentId: 'appointment-1', expectedChargeVersion: 5, date: basic.date, lineAccounts: [
    { lineId: 'actual-labor', accountId: 'labor-repair' }, { lineId: 'original-preset', accountId: 'labor-split' },
  ] };
  return { closure, data, options: { readAppointmentForInvoice: async () => closure } };
}

test('appointment invoicing snapshots its historical lines and receipts once without applying or creating new payments', async () => {
  const { run, records } = workspace();
  const { closure, data, options } = appointmentFixture();
  const { document } = await run('create_appointment_invoice', data, options);
  assert.equal(document.totalCents, 26000);
  assert.equal(document.receivedCentsAtIssue, 5000);
  assert.deepEqual(document.receiptsAtIssue, closure.receipts);
  assert.equal(document.lines[0].unitCents, 13500);
  assert.equal(document.lines[1].catalogItemId, '');
  assert.equal(document.lines[1].kind, 'service');
  assert.equal(document.balanceCents, undefined);
  assert.equal([...records.keys()].filter(key => key.startsWith('payments/')).length, 0);
  await rejects(run('create_appointment_invoice', data, options), 'appointment_already_invoiced');
});

test('appointment classification, exact version and line totals fail closed before numbering', async () => {
  const { run, records } = workspace();
  const { closure, data, options } = appointmentFixture();
  await rejects(run('create_appointment_invoice', { ...data, expectedChargeVersion: 4 }, options), 'invalid_closure');
  await rejects(run('create_appointment_invoice', { ...data, lineAccounts: [data.lineAccounts[0], data.lineAccounts[0]] }, options), 'invalid_lines');
  closure.lines[1].presetId = 'unrecognized';
  await rejects(run('create_appointment_invoice', data, options), 'invalid_closure');
  closure.lines[1].presetId = 'standard_service';
  closure.totalCents = 1;
  await rejects(run('create_appointment_invoice', data, options), 'invalid_closure');
  assert(!records.has(root + '/counters/INV-2026'));
});

test('editing an unapproved estimate saves the exact previous version and preserves its official number and issuer', async () => {
  const { records, create, run } = workspace();
  const original = await create();
  const patch = { ...basic, estimateId: original.id, expectedVersion: 1, lines: [basic.lines[0]], dueDate: '2027-01-07' };
  const { quote } = await run('quote_document', patch);
  const request = { ...patch, quoteToken: quote.quoteToken };
  const { document } = await run('update_estimate', request, { actorId: 'reviewer' });
  assert.equal(document.number, original.number);
  assert.equal(document.version, 2);
  assert.equal(document.createdBy, original.createdBy);
  assert.equal(document.updatedBy, 'reviewer');
  assert.equal(document.totalCents, 100000);
  assert.deepEqual(records.get(root + '/documents/' + original.id + '/revisions/1'), original);
  await rejects(run('update_estimate', request), 'version_conflict');
  await rejects(run('update_estimate', { ...request, expectedVersion: 2, date: '2026-12-01' }), 'estimate_identity');
  await run('approve_estimate', { estimateId: original.id, expectedVersion: 2, approvalReference: 'Firma V2' });
  await rejects(run('update_estimate', { ...request, expectedVersion: 3 }), 'invalid_transition');
});
