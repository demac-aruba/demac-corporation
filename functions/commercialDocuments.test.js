'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { planCommercialDocument } = require('./commercialDocuments');
const { defaultAccounts } = require('./commercialAccounting');

const root = 'commercialWorkspaces/DEMAC';
const customerId = 'customer-a';
const basic = { customerId, propertyId: 'site', date: '2026-12-07', dueDate: '2026-12-31', terms: 'Instalación incluida',
  lines: [{ catalogItemId: 'split', quantity: 1 }, { catalogItemId: 'install', quantity: '1.5' }] };

function workspace() {
  const records = new Map(Object.entries({
    'clients/customer-a': { name: 'Cliente de ensayo' },
    'properties/site': { clientId: customerId, address: 'Ubicación de ensayo' },
    [root + '/itemAccounts/split']: { catalogItemId: 'split', accountId: 'residential-split', version: 1 },
    [root + '/itemAccounts/install']: { catalogItemId: 'install', accountId: 'labor-installation', version: 1 },
    [root + '/presetAccounts/standard_service']: { presetId: 'standard_service', accountId: 'labor-split', version: 1 },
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
    { lineId: 'actual-labor', accountId: 'labor-installation' }, { lineId: 'original-preset', accountId: 'labor-split' },
  ] };
  return { closure, data, options: { readAppointmentForInvoice: async () => closure } };
}

test('appointment invoicing snapshots its historical lines and receipts once without applying or creating new payments', async () => {
  const { run, records } = workspace();
  const { closure, data, options } = appointmentFixture();
  const forged = structuredClone(data);
  forged.lineAccounts[0].accountId = 'residential-split';
  await rejects(run('create_appointment_invoice', forged, options), 'item_account_conflict');
  delete data.lineAccounts;
  records.delete(root + '/presetAccounts/standard_service');
  await rejects(run('create_appointment_invoice', data, options), 'item_account_required');
  assert.equal(records.has(root + '/counters/INV-2026'), false);
  records.set(root + '/presetAccounts/standard_service', { presetId: 'standard_service', accountId: 'labor-split', version: 1 });
  const { document } = await run('create_appointment_invoice', {...data, terms:'Net 7'}, options);
  assert.equal(document.dueDate, '2026-12-14');
  assert.deepEqual(document.lines.map(row => row.account.code), ['4160','4110']);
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

const finance = { canDiscount: true, actorId: 'finance-test' };
const creditInput = invoice => ({
  invoiceId: invoice.id, expectedVersion: invoice.version, reference: 'CORR 102', reason: 'Corrección de importe',
  amountCents: 10000, lines: [{ lineId: 'line-1', amountCents: 10000 }],
});
const refundInput = invoice => ({
  invoiceId: invoice.id, expectedVersion: invoice.version, reference: 'POS 120', reason: 'Reembolso confirmado',
  amountCents: 250, method: 'pos', executed: true,
});

test('finance credits preserve gross sale and immutable receipts, enforce net collections and limit reimbursements', async () => {
  const { records, create, run } = workspace();
  const invoice = await create('create_invoice');
  await rejects(run('issue_credit_note', creditInput(invoice)), 'permission-denied');
  const credit = await run('issue_credit_note', creditInput(invoice), finance);
  assert.equal(credit.adjustment.id, 'DEMAC-CN-2026-000001');
  assert.equal(credit.adjustment.date, '2026-12-07');
  assert.equal(credit.adjustment.createdBy, finance.actorId);
  assert.deepEqual(credit.adjustment.lines[0].account, invoice.lines[0].account);
  assert.equal(credit.document.balanceCents, 123750);
  assert.equal(credit.document.refundDueCents, 0);
  assert.deepEqual(credit.document.lines, invoice.lines);
  await rejects(run('issue_credit_note', creditInput(invoice), finance), 'version_conflict');
  await rejects(run('issue_credit_note', { ...creditInput(credit.document), reference: ' corr   102 ' }, finance), 'adjustment_duplicate');
  await rejects(run('record_invoice_refund', refundInput(credit.document), finance), 'refund_balance');
  const pay = { invoiceId: invoice.id, expectedVersion: 2, receivedDate: basic.date, amount: '1237.51', method: 'cash', requestId: 'p1' };
  await rejects(run('record_invoice_payment', pay), 'payment_balance');
  const paid = await run('record_invoice_payment', { ...pay, amount: '1237.50' });
  assert.equal(paid.document.balanceCents, 0);
  const input = { ...creditInput(paid.document), reference: 'CORR 103' };
  const next = await run('issue_credit_note', input, finance);
  assert.equal(next.document.balanceCents, 0);
  assert.equal(next.document.refundDueCents, 10000);
  const refund = refundInput(next.document);
  await rejects(run('record_invoice_refund', refund), 'permission-denied');
  await rejects(run('record_invoice_refund', { ...refund, executed: false }, finance), 'refund_evidence');
  await rejects(run('record_invoice_refund', { ...refund, method: 'other' }, finance), 'refund_evidence');
  await rejects(run('record_invoice_refund', { ...refund, amountCents: 10001 }, finance), 'refund_balance');
  const a = await run('record_invoice_refund', refund, finance);
  assert.equal(a.adjustment.id, 'DEMAC-REF-2026-000001');
  assert.equal(a.document.refundDueCents, 9750);
  const end = { ...refundInput(a.document), amountCents: 9750 };
  await rejects(run('record_invoice_refund', end, finance), 'adjustment_duplicate');
  const b = await run('record_invoice_refund', { ...end, reference: 'POS 121' }, finance);
  assert.equal(b.document.refundDueCents, 0);
  assert.equal(b.document.refundedCents, 10000);
  assert.equal(b.document.receivedCents, 123750);
  assert.equal(b.document.creditedCents, 20000);
  assert.equal(b.document.totalCents, invoice.totalCents);
  assert.equal(b.document.balanceCents, 0);
  assert.deepEqual(records.get('payments/' + paid.receipt.id), paid.receipt);
  assert.equal([...records.keys()].filter(k => k.startsWith('payments/')).length, 1);
  assert.equal([...records.keys()].filter(k => k.startsWith(root + '/adjustments/')).length, 4);
  await rejects(run('record_invoice_refund', { ...refundInput(b.document), reference: 'POS 122' }, finance), 'refund_balance');
});

test('credit evidence, line caps, stock reservations, protected dates and number collisions fail closed', async () => {
  const { records, create, run } = workspace();
  const invoice = await create('create_invoice');
  const input = creditInput(invoice);
  const issue = data => run('issue_credit_note', { ...input, ...data }, finance);
  await rejects(issue({ reason: ' ' }), 'adjustment_evidence');
  await rejects(issue({ reference: ' ' }), 'adjustment_evidence');
  await rejects(issue({ date: '2020-01-01' }), 'adjustment_input');
  await rejects(issue({ amountCents: 1.5 }), 'adjustment_input');
  await rejects(issue({ amountCents: 100 }), 'credit_total');
  await rejects(issue({ lines: [input.lines[0], input.lines[0]] }), 'credit_lines');
  await rejects(issue({ lines: [{ lineId: 'line-3', amountCents: 1 }] }), 'credit_lines');
  await rejects(issue({ lines: [{ lineId: 'line-1', amountCents: -1 }] }), 'credit_lines');
  const path = root + '/documents/' + invoice.id;
  const stockPath = path + '/fulfillments/line-1';
  records.set(stockPath, { invoiceId: invoice.id, lineId: 'line-1', status: 'reserved' });
  await rejects(issue({}), 'credit_reservation');
  records.get(stockPath).status = 'delivered';
  const first = await issue({});
  assert.equal(records.get(stockPath).status, 'delivered');
  const rest = { reference: 'CORR-104', expectedVersion: first.document.version, amountCents: 123750,
    lines: [{ lineId: 'line-1', amountCents: 90000 }, { lineId: 'line-2', amountCents: 33750 }] };
  await rejects(issue({ ...rest, lines: [{ lineId: 'line-1', amountCents: 90001 }] }), 'credit_lines');
  records.delete(root + '/counters/CN-2026');
  await rejects(issue(rest), 'number_conflict');
  records.set(root + '/counters/CN-2026', { last: 1 });
  const final = await issue(rest);
  assert.equal(final.document.balanceCents, 0);
  assert.equal(final.document.creditedCents, invoice.totalCents);
  assert.equal(final.document.refundDueCents, 0);
  records.get(path).adjustments[0].lines[0].amountCents--;
  await rejects(issue({ ...rest, expectedVersion: final.document.version }), 'failed-precondition');
  const { data, options } = appointmentFixture();
  const appointment = await run('create_appointment_invoice', data, options);
  await rejects(run('issue_credit_note', creditInput(appointment.document), finance), 'use_appointment_receipts');
});

test('an inconsistent accountant copy blocks subsequent credits and collections, and a fully credited line cannot reserve', async () => {
  const { processInvoiceStock } = require('./commercialOperations');
  const { records, create, run } = workspace();
  const invoice = await create('create_invoice');
  const data = { ...creditInput(invoice), amountCents: 100000, lines: [{ lineId: 'line-1', amountCents: 100000 }] };
  const { document, adjustment } = await run('issue_credit_note', data, finance);
  await rejects(processInvoiceStock({ invoice: document, input: { lineId: 'line-1', operation: 'reserve' } }), 'line_credited');
  records.get(root + '/adjustments/' + adjustment.id).reference = 'changed';
  await rejects(run('record_invoice_payment', { invoiceId: invoice.id, expectedVersion: 2, receivedDate: basic.date,
    amount: '10', method: 'cash', requestId: 'payment' }), 'failed-precondition');
  await rejects(run('issue_credit_note', { ...creditInput(document), reference: 'extra',
    lines: [{ lineId: 'line-2', amountCents: 10000 }] }, finance), 'failed-precondition');
});

test('physical returns are optional, bound to the delivery, quantity checked, cost private, one note per return movement', async () => {
  const { records, create, run } = workspace();
  const invoice = await create('create_invoice', { ...basic, lines: [{ ...basic.lines[0], quantity: 2 }, basic.lines[1]] });
  const path = root + '/documents/' + invoice.id;
  const movementId = 'IM-return-1';
  const detail = { lineId: 'line-1', amountCents: 10000, returnMovementId: movementId };
  const input = { ...creditInput(invoice), lines: [detail] };
  const issue = (patch = {}) => run('issue_credit_note', { ...input, ...patch }, finance);
  await rejects(issue(), 'credit_return');
  records.set(path + '/fulfillments/line-1', { invoiceId: invoice.id, lineId: 'line-1', status: 'delivered',
    productId: 'split', customerId, quantity: 2, movementId: 'IM-delivery' });
  const event = { movementId, type: 'customer_return', originalMovementId: 'IM-delivery', originalSaleId: invoice.id,
    itemId: 'split', itemKind: 'product', date: basic.date, occurredAt: basic.date + 'T22:00:00Z',
    quantity: 1, amountCents: -69000, costCents: -69000, destinationLocationId: 'WH-MAIN' };
  const save = (patch = {}) => records.set(root + '/stockReplenishmentEvents/' + movementId, { ...event, ...patch });
  save();
  await rejects(issue(), 'credit_return');
  const physical = { ...event, id: movementId, inspected: true };
  records.set('inventoryMovements/' + movementId, { ...physical, inspected: false });
  await rejects(issue(), 'credit_return');
  records.set('inventoryMovements/' + movementId, { ...physical, quantity: 2 });
  await rejects(issue(), 'credit_return');
  records.set('inventoryMovements/' + movementId, physical);
  for (const change of [{ originalMovementId: 'IM-other' }, { originalSaleId: 'other' }, { itemId: 'other' },
    { type: 'stock_damage' }, { quantity: 3 }, { quantity: 0.5 }, { quantity: 0 }, { quantity: '1' },
    { date:'2026-12-08', occurredAt:'2026-12-08T12:00:00Z' }]) {
    save(change);
    records.set('inventoryMovements/' + movementId, { ...physical, ...change });
    await rejects(issue(), 'credit_return');
  }
  save();
  records.set('inventoryMovements/' + movementId, physical);
  await rejects(issue({ lines: [{ ...detail, lineId: 'line-2' }] }), 'credit_return');
  await rejects(issue({ lines: [{ ...detail, returnedQuantity: 2 }] }), 'credit_lines');
  const result = await issue();
  assert.equal(result.adjustment.lines[0].returnMovementId, movementId);
  assert.equal(result.adjustment.lines[0].returnedQuantity, 1);
  assert.doesNotMatch(JSON.stringify(result), /costCents|69000/);
  assert.deepEqual(records.get(root + '/stockReplenishmentEvents/' + movementId), event);
  const next = { reference: 'CN-02', expectedVersion: 2 };
  await rejects(issue(next), 'credit_return');
  const secondId = 'IM-return-2';
  const secondLine = { ...detail, returnMovementId: secondId };
  records.set(root + '/stockReplenishmentEvents/' + secondId, { ...event, movementId: secondId, quantity: 2 });
  records.set('inventoryMovements/' + secondId, { ...physical, id: secondId, quantity: 2 });
  await rejects(issue({ ...next, lines: [secondLine] }), 'credit_return');
  records.get('inventoryMovements/' + secondId).quantity = 1;
  records.get('inventoryMovements/' + movementId).inspected = false;
  await rejects(run('record_invoice_payment', { invoiceId: invoice.id, expectedVersion: 2, receivedDate: basic.date,
    amount: '100', method: 'cash', requestId: 'payment-check' }), 'failed-precondition');
  records.get('inventoryMovements/' + movementId).inspected = true;
  records.get(root + '/stockReplenishmentEvents/' + secondId).quantity = 1;
  const last = await issue({ ...next, lines: [secondLine] });
  assert.deepEqual(last.document.adjustments.map(item => item.lines[0].returnedQuantity), [1, 1]);
});

test('service vs equipment use explicit income assignments without an operator selection or override', async () => {
  const { records, run, create } = workspace();
  records.set('services/service', { name: '12K BTU Split Unit Standard Service', itemType: 'Servicio', basePrice: 125 });
  const path = root + '/itemAccounts/service';
  const data = { ...basic, lines: [{ catalogItemId: 'service', quantity: 1 }, basic.lines[0]] };
  const override = { ...data, lines: [{ ...data.lines[0], accountId: 'residential-split' }, basic.lines[0]] };
  await assert.rejects(run('quote_document', override), e =>
    e.code === 'item_account_required' && e.message.includes('12K BTU Split Unit Standard Service'));
  for (const row of [
    { catalogItemId: 'split', accountId: 'labor-split', version: 1 },
    { catalogItemId: 'service', accountId: 'labor-split', version: 0 },
    ...['fuel', 'inventory-materials', 'labor', 'absent'].map(accountId => ({ catalogItemId: 'service', accountId, version: 1 })),
  ]) {
    records.set(path, row);
    await rejects(run('quote_document', data), 'item_account_required');
  }
  records.set(path, { catalogItemId: 'service', accountId: 'labor-split', version: 4 });
  const { quote } = await run('quote_document', data);
  assert.deepEqual(quote.lines.map(line => line.account.code), ['4110', '4211']);
  await rejects(run('quote_document', override), 'item_account_conflict');
  for (const action of ['create_invoice', 'create_estimate']) {
    await rejects(run(action, { ...override, quoteToken: quote.quoteToken }), 'item_account_conflict');
  }
  records.get(path).version++;
  await rejects(run('create_invoice', { ...data, quoteToken: quote.quoteToken }), 'quote_changed');
  assert.ok(![...records.keys()].some(k => k.includes('/counters/')));
  const invoice = await create('create_invoice', data);
  records.get(path).accountId = 'labor-commercial';
  records.get(path).version++;
  assert.equal((await create('create_estimate', data)).lines[0].account.code, '4120');
  assert.equal(records.get(root + '/documents/' + invoice.id).lines[0].account.code, '4110');
});

test('conversion checks the current customer and property while preserving the approved billing name and agreement', async () => {
  const { records, run, create } = workspace();
  const customer = records.get('clients/customer-a');
  Object.assign(customer, { billingName:'Billing entity', legalName:'Legal entity', company:'Company', name:'Receptionist' });
  const est = await create();
  assert.equal(est.customerName, 'Billing entity');
  await run('approve_estimate', { estimateId: est.id, expectedVersion: 1, approvalReference: 'Accepted' });
  const convert = () => run('convert_estimate', { estimateId: est.id, expectedVersion: 2, date: basic.date });
  customer.active = false;
  await rejects(convert(), 'invalid_customer');
  customer.active = true;
  records.get('properties/site').clientId = 'other';
  await rejects(convert(), 'invalid_property');
  assert.equal(records.get(root + '/documents/' + est.id).status, 'approved');
  assert.equal(records.has(root + '/counters/INV-2026'), false);
  records.get('properties/site').clientId = customerId;
  customer.billingName = ' ';
  assert.equal((await run('quote_document', basic)).quote.customerName, 'Legal entity');
  customer.legalName = '';
  assert.equal((await run('quote_document', basic)).quote.customerName, 'Company');
  const { document } = await convert();
  assert.equal(document.customerName, est.customerName);
  assert.deepEqual(document.lines, est.lines);
});

test('a damaged approved account snapshot is not treated as a manually classified legacy estimate', async () => {
  const { records, run, create } = workspace();
  const est = await create();
  await run('approve_estimate', { estimateId: est.id, expectedVersion: 1, approvalReference: 'Accepted' });
  const approved = records.get(root + '/documents/' + est.id);
  const line = approved.lines[0];
  for (const bad of [{ incomeMappingVersion: 0 }, { incomeMappingVersion: null }, { accountId: 'labor-split' }, { account: null }]) {
    approved.lines[0] = { ...line, ...bad };
    await rejects(run('convert_estimate', { estimateId: est.id, expectedVersion: 2, date: basic.date }), 'invalid_lines');
    assert.equal(approved.status, 'approved');
    assert.equal(records.has(root + '/counters/INV-2026'), false);
  }
});

test('legacy accepted estimates need a Finance mapping before conversion without changing the original or repricing', async () => {
  const { records, run, create } = workspace();
  const est = await create();
  await run('approve_estimate', { estimateId: est.id, expectedVersion: 1, approvalReference: 'Accepted' });
  const legacy = records.get(root + '/documents/' + est.id);
  delete legacy.lines[0].incomeMappingVersion;
  const mapping = root + '/itemAccounts/split';
  records.delete(mapping);
  const convert = () => run('convert_estimate', { estimateId: est.id, expectedVersion: 2, date: basic.date });
  await rejects(convert(), 'item_account_required');
  records.set(mapping, { catalogItemId: 'split', accountId: 'residential-other', version: 5 });
  records.get('services/split').basePrice = 2900;
  const { document } = await convert();
  assert.equal(document.lines[0].account.code, '4219');
  assert.equal(document.lines[0].incomeMappingVersion, 5);
  assert.equal(document.totalCents, est.totalCents);
  assert.equal(records.get(root + '/documents/' + est.id).lines[0].account.code, '4211');
});

test('calendar-day terms set invoice due dates, keep manual overrides and never set an estimate expiration', async () => {
  const { invoiceDueDate } = require('./commercialTerms');
  assert.equal(invoiceDueDate('2028-02-28',' NET 1 day '), '2028-02-29');
  assert.equal(invoiceDueDate('2026-12-31','Net30'), '2027-01-30');
  assert.equal(invoiceDueDate('2026-12-31','Due on receipt'), '2026-12-31');
  assert.equal(invoiceDueDate('2026-02-29','Net 30'), '');
  for (const terms of ['Net 30 or later','2% 10 Net 30', 'Net -1','Net 1.5','Net 3000', undefined]) {
    assert.equal(invoiceDueDate('2026-12-01',terms), '');
  }
  const { run, create } = workspace();
  const sale = {...basic, terms:'Net 30 days', dueDate:''};
  assert.equal((await create('create_invoice',sale)).dueDate, '2027-01-06');
  assert.equal((await create('create_invoice',{...sale,dueDate:'2026-12-09'})).dueDate, '2026-12-09');
  const est = await create('create_estimate',sale);
  assert.equal(est.dueDate, '');
  await run('approve_estimate',{estimateId:est.id,expectedVersion:1,approvalReference:'Approved'});
  const { document } = await run('convert_estimate', {estimateId:est.id,expectedVersion:2,date:'2026-12-15',terms:'Due on receipt'},
    {now:'2026-12-15T18:00:00Z'});
  assert.equal(document.dueDate,'2027-01-14');
});
