'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { allocationPolicyRead, planAllocationSetting } = require('./commercialAllocationSettings');
const { planCommercialDocument } = require('./commercialDocuments');
const ROOT = 'commercialWorkspaces/DEMAC';
const initial = '2026-11-30T18:00:00.000Z';
const issued = '2026-12-04T16:00:00.000Z';
const later = '2026-12-10T10:00:00.000Z';
const policy = {
  taxBps: 700, profitBps: 1200, marketingBps: 500,
  unitEquipmentCostCents: 400000, unitMaterialsCostCents: 0, unitConsumablesCostCents: 0,
};
const labor = {
  taxBps: 700, profitBps: 2200, marketingBps: 1200,
  unitEquipmentCostCents: 0, unitMaterialsCostCents: 80000, unitConsumablesCostCents: 0,
};
const reason = 'Costos puestos en Aruba según comprobante de compra y distribución aprobada.';

function setup() {
  const db = new Map(Object.entries({
    'clients/demo': { name: 'Cliente de prueba', active: true },
    [ROOT + '/itemAccounts/split']: { catalogItemId: 'split', accountId: 'residential-split', version: 1 },
    [ROOT + '/itemAccounts/install']: { catalogItemId: 'install', accountId: 'labor-installation', version: 1 },
    [ROOT + '/presetAccounts/standard_service']: { presetId: 'standard_service', accountId: 'labor-split', version: 1 },
    'services/split': { name: 'Equipo', basePrice: 6000, active: true, itemType: 'Producto' },
    'services/install': { name: 'Instalación', basePrice: 3200, active: true, itemType: 'Servicio' },
  }));
  const read = async path => structuredClone(db.get(path) || null);
  const apply = (plan) => { for (const row of plan.writes) db.set(row.path, structuredClone(row.value)); return plan.result; };
  const invoke = async (action, data, now = initial) => apply(await planAllocationSetting({ action, data, read, now, actorId: 'finance' }));
  const query = async (action, data) => allocationPolicyRead({ action, data, read });
  const save = (target, values, expectedVersion = 0, now = initial) =>
    invoke('save_allocation_policy', { ...target, ...values, expectedVersion, reason }, now);
  const docAction = async (action, data, now = issued, opts = {}) =>
    apply(await planCommercialDocument({ action, data, now, actorId: 'office', read, ...opts }));
  const issue = async (type = 'invoice', date = '2026-12-04') => {
    const lines = [
      { catalogItemId: 'split', quantity: 1 },
      { catalogItemId: 'install', quantity: 1.25 },
    ];
    const data = { customerId: 'demo', date, lines };
    const { quote } = await docAction('quote_document', data);
    return (await docAction('create_' + type, { ...data, quoteToken: quote.quoteToken })).document;
  };
  return { db, read, invoke, query, save, issue, docAction };
}

test('all issued paths keep internal approved unit costs and rates separate from customer data; extending fractional labor rounds once', async () => {
  const w = setup();
  await w.save({ catalogItemId: 'split' }, policy);
  await w.save({ catalogItemId: 'install' }, labor);
  const est = await w.issue('estimate');
  assert.equal(await w.read(ROOT + '/allocationSnapshots/' + est.id), null);
  await w.docAction('approve_estimate', { estimateId: est.id, expectedVersion: 1, approvalReference: 'Aprobado' });
  const { document: converted } = await w.docAction('convert_estimate', { estimateId: est.id, expectedVersion: 2, date:'2026-12-04' });
  const direct = await w.issue();
  for (const invoice of [direct, converted]) {
    assert.equal(invoice.totalCents, 1000000);
    assert.ok(!JSON.stringify(invoice).includes('CostCents'));
    const { snapshot } = await w.query('get_invoice_allocation', { invoiceId: invoice.id });
    assert.equal(snapshot.capturedAt, issued);
    assert.equal(snapshot.source, 'issue');
    assert.deepEqual(snapshot.lines.map(l => [l.lineId, l.saleCents, l.equipmentCostCents, l.materialsCostCents]),
      [['line-1',600000,400000,0],['line-2',400000,0,100000]]);
  }
  assert.equal((await w.read(ROOT + '/allocationPolicies/item-split/revisions/1')).version, 1);
  await w.save({ catalogItemId:'split' }, { ...policy, unitEquipmentCostCents:460000 }, 1, later);
  const {invoice,snapshot} = await w.query('get_invoice_allocation', {invoiceId:direct.id});
  assert.equal(invoice.lines[0].policy.unitEquipmentCostCents, 460000);
  assert.equal(invoice.lines[0].frozenLine.equipmentCostCents, 400000);
  assert.equal(snapshot.lines[0].equipmentCostCents, 400000);
});

test('partial and old invoices remain collectible, known policy stays locked, new defaults never fill historical data implicitly', async () => {
  const w = setup();
  await w.save({ catalogItemId:'split' }, policy);
  const invoice = await w.issue();
  assert.equal(await w.read(ROOT+'/allocationSnapshots/'+invoice.id),null);
  await w.docAction('record_invoice_payment', { invoiceId: invoice.id, expectedVersion:1, amount:'5000.00', method:'cash',
    receivedDate:'2026-12-04', requestId:'native-test-1234' });
  await assert.rejects(w.save({ catalogItemId:'split' }, {...policy,taxBps:800},1,later),{code:'invalid-argument'});
  await w.save({ catalogItemId:'split' }, {...policy,marketingBps:800},1,later);
  await w.save({ catalogItemId:'install' },labor,0,later);
  const { invoice: editable, snapshot }=await w.query('get_invoice_allocation',{invoiceId:invoice.id});
  assert.equal(snapshot,null);
  assert.equal(editable.lines[0].frozenLine.taxBps,700);
  assert.equal(editable.lines[1].frozenLine,null);
  const rows=[editable.lines[0].frozenLine, {lineId:'line-2',taxBps:700,profitBps:2200,marketingBps:1200,
    equipmentCostCents:0,materialsCostCents:100000,consumablesCostCents:0}];
  const freeze=(lines, explanation=reason)=>w.invoke('freeze_invoice_allocation',{invoiceId:invoice.id,reason:explanation,lines},later);
  await assert.rejects(freeze([{...rows[0],taxBps:800},rows[1]]),e=>e.code==='failed-precondition');
  await assert.rejects(freeze([rows[0],{...rows[1],taxBps:800}]),{code:'invalid-argument'});
  await assert.rejects(freeze([rows[0],rows[0]]),e=>e.code==='invalid-argument');
  await assert.rejects(freeze([rows[0],{...rows[1],saleCents:10000000}]),e=>e.code==='invalid-argument');
  await assert.rejects(freeze(rows,''),e=>e.code==='invalid-argument');
  const fixed=await freeze(rows);
  assert.equal(fixed.snapshot.source,'finance_confirmation');
  assert.equal(fixed.snapshot.capturedBy,'finance');
  assert.equal(fixed.snapshot.reason,reason);
  assert.equal(fixed.snapshot.lines[1].materialsCostCents,100000);
  await assert.rejects(freeze(rows),e=>e.code==='already-exists');
  const prior=structuredClone(invoice);
  prior.id='DEMAC-INV-2026-000055'; prior.number=prior.id;
  w.db.set(ROOT+'/documents/'+prior.id,prior);
  const legacy=await w.query('get_invoice_allocation',{invoiceId:prior.id});
  assert.ok(legacy.invoice.lines.every(l=>l.frozenLine===null));
});

test('policies approved after the effective invoice date cannot apply automatically, and native presets use a dedicated namespace', async () => {
  const w=setup();
  await w.save({catalogItemId:'split'},policy,0,issued);
  await w.save({catalogItemId:'install'},labor,0,issued);
  const backdated=await w.issue('invoice','2026-12-03');
  assert.equal((await w.read(ROOT+'/allocationPending/'+backdated.id)).lines.length,0);
  await w.save({presetId:'standard_service'},labor);
  const closure={appointmentId:'booking',chargeVersion:2,customerId:'demo',propertyId:'',totalCents:60000,receivedCents:0,receipts:[],
    lines:[{id:'labor',catalogItemId:'',presetId:'standard_service',kind:'service',quantity:1,unitCents:60000,totalCents:60000,label:'Servicio'}]};
  const {document}=await w.docAction('create_appointment_invoice',{date:'2026-12-04',appointmentId:'booking',expectedChargeVersion:2},
    issued,{readAppointmentForInvoice:async()=>closure});
  assert.equal(document.lines[0].accountId,'labor-split');
  assert.equal((await w.read(ROOT+'/allocationSnapshots/'+document.id)).lines[0].materialsCostCents,80000);
  const invalid=(data)=>w.invoke('save_allocation_policy',{...policy,expectedVersion:0,reason,...data});
  await assert.rejects(invalid({presetId:'no_such_preset'}),e=>e.code==='invalid-argument');
  await assert.rejects(invalid({catalogItemId:'missing'}),e=>e.code==='failed-precondition');
  await assert.rejects(invalid({catalogItemId:'split',presetId:'standard_service'}),e=>e.code==='invalid-argument');
  await assert.rejects(invalid({catalogItemId:'split'}),e=>e.code==='aborted');
  await assert.rejects(invalid({presetId:'deep_cleaning',unitConsumablesCostCents:undefined}),e=>e.code==='invalid-argument');
  await assert.rejects(invalid({presetId:'deep_cleaning',profitBps:9000,marketingBps:2000}),e=>e.code==='invalid-argument');
});

test('issuing a free invoice with an approved nonzero cost preserves its internal evidence for reconciliation', async () => {
  const w=setup();
  w.db.get('services/split').basePrice=0;
  w.db.get('services/install').basePrice=0;
  await w.save({catalogItemId:'split'},policy);
  await w.save({catalogItemId:'install'},labor);
  const invoice=await w.issue();
  assert.equal(invoice.totalCents,0);
  const form=await w.query('get_invoice_allocation',{invoiceId:invoice.id});
  assert.equal(form.pendingReason,'no_cash_base');
  assert.equal(form.snapshot,null);
  assert.equal(form.invoice.lines[0].frozenLine.equipmentCostCents,400000);
});

test('Finance preserves an explicit operations rate throughout item registration, partial capture and future price changes', async () => {
  const w = setup();
  const item = {catalogItemId:'split'};
  const v1 = await w.save(item, policy);
  assert.equal(v1.policy.operationsBps, undefined);
  const v2 = await w.save(item, {...policy,operationsBps:1500}, 1);
  assert.equal(v2.policy.operationsBps,1500);
  assert.equal((await w.query('get_allocation_policy', item)).policy.operationsBps,1500);
  const invoice = await w.issue();
  const pending = await w.query('get_invoice_allocation',{invoiceId:invoice.id});
  const split = pending.invoice.lines[0].frozenLine;
  assert.equal(split.operationsBps,1500);
  await assert.rejects(w.save(item, policy, 2), {code:'failed-precondition'});
  await assert.rejects(w.save(item, {...policy,operationsBps:8000}, 2), {code:'invalid-argument'});
  await w.save(item, {...policy,operationsBps:0},2,later);
  const install = {lineId:'line-2',taxBps:700,profitBps:2200,marketingBps:1200,operationsBps:1200,
    equipmentCostCents:0,materialsCostCents:100000,consumablesCostCents:0};
  const freeze = firstLine => w.invoke('freeze_invoice_allocation',{invoiceId:invoice.id,reason,lines:[firstLine,install]},later);
  const missing = {...split};
  delete missing.operationsBps;
  await assert.rejects(freeze(missing), {code:'failed-precondition'});
  await assert.rejects(freeze({...split,operationsBps:0}), {code:'failed-precondition'});
  const {snapshot} = await freeze(split);
  assert.equal(snapshot.version,2);
  assert.deepEqual(snapshot.lines.map(l => l.operationsBps),[1500,1200]);
  assert.equal((await w.query('get_allocation_policy', item)).policy.operationsBps,0);
  assert.equal(JSON.stringify(invoice).includes('operationsBps'), false);
});

test('only an explicit residual catalog decision clears a target; zero remains a distinct historical plan', async () => {
  const w = setup();
  const item = {catalogItemId:'split'};
  const prior = await w.save(item, {...policy,operationsBps:1500});
  assert.equal(prior.policy.operationsBps, 1500);
  await w.save({catalogItemId:'install'},labor);
  const issuedWithTarget = await w.issue();
  const targetSnapshot = (await w.query('get_invoice_allocation',{invoiceId:issuedWithTarget.id})).snapshot;
  assert.equal(targetSnapshot.version,2);
  assert.equal(targetSnapshot.lines[0].operationsBps,1500);
  await assert.rejects(w.save(item,policy,1),{code:'failed-precondition'});
  const residual = await w.save(item,{...policy,operationsBps:null},1);
  assert.equal(Object.hasOwn(residual.policy,'operationsBps'),false);
  assert.equal((await w.read(ROOT+'/allocationPolicies/item-split/revisions/1')).operationsBps,1500);
  assert.equal(Object.hasOwn(await w.read(ROOT+'/allocationPolicies/item-split/revisions/2'),'operationsBps'),false);
  const issuedResidual = await w.issue();
  const residualSnapshot = (await w.query('get_invoice_allocation',{invoiceId:issuedResidual.id})).snapshot;
  assert.equal(residualSnapshot.version,1);
  assert.equal(Object.hasOwn(residualSnapshot.lines[0],'operationsBps'),false);
  await w.save(item,{...policy,operationsBps:0},2);
  const zero = await w.issue();
  const zeroSnapshot = (await w.query('get_invoice_allocation',{invoiceId:zero.id})).snapshot;
  assert.equal(zeroSnapshot.version,2);
  assert.equal(zeroSnapshot.lines[0].operationsBps,0);
  assert.deepEqual((await w.query('get_invoice_allocation',{invoiceId:issuedWithTarget.id})).snapshot,targetSnapshot);
  assert.deepEqual((await w.query('get_invoice_allocation',{invoiceId:issuedResidual.id})).snapshot,residualSnapshot);
  w.db.get(ROOT+'/allocationPolicies/item-split').operationsBps=null;
  await assert.rejects(w.query('get_allocation_policy',item), {code:'invalid-argument'});
});

test('catalog writes omit per-item tax and legacy item taxes cannot change new invoice or preset terms', async () => {
  const w = setup();
  const item = { catalogItemId: 'split' };
  const { taxBps: priorTax, ...editable } = policy;
  const saved = await w.save(item, editable);
  assert.equal(saved.policy.taxBps, 700);
  const path = ROOT + '/allocationPolicies/item-split';
  assert.equal(Object.hasOwn(await w.read(path), 'taxBps'), false);
  assert.equal(Object.hasOwn(await w.read(path + '/revisions/1'), 'taxBps'), false);
  await assert.rejects(w.save({presetId:'standard_service'}, {...labor, taxBps:0}), {code:'invalid-argument'});
  w.db.get(path).taxBps = 250;
  await w.save({catalogItemId:'install'}, labor);
  const invoice = await w.issue();
  const snapshot = (await w.query('get_invoice_allocation', {invoiceId:invoice.id})).snapshot;
  assert.deepEqual(snapshot.lines.map(line=>line.taxBps), [700, 700]);
  assert.deepEqual(snapshot.lines.map(line=>line.marketingBps), [500, 1200]);

  // A former lower tax could have left the targets just under their old limit.
  Object.assign(w.db.get(path), {taxBps:0, profitBps:8900, marketingBps:600});
  assert.equal((await w.query('get_allocation_policy', item)).policy.taxBps, 700);
  assert.deepEqual((await w.query('get_invoice_allocation', {invoiceId:invoice.id})).snapshot, snapshot);
  const blocked = await w.issue();
  const detail = (await w.query('get_invoice_allocation', {invoiceId:blocked.id})).invoice;
  assert.equal(detail.lines[0].frozenLine, null);
  assert.equal(detail.lines[1].frozenLine.taxBps, 700);
  await w.save(item, editable, 1);
  assert.equal((await w.read(path)).version, 2);
});

test('previously captured historical lines and stamped pending invoice rate survive confirmation', async () => {
  const w = setup();
  await w.save({ catalogItemId: 'split' }, policy);
  const invoice = await w.issue();
  const pending = w.db.get(ROOT + '/allocationPending/' + invoice.id);
  assert.equal(pending.taxBps, 700);
  // Simulate persisted historical invoices predating the current configured rate.
  pending.lines[0].taxBps = 450;
  pending.taxBps = 600;
  const detail = (await w.query('get_invoice_allocation', {invoiceId:invoice.id})).invoice;
  assert.equal(detail.taxBps, 600);
  assert.equal(detail.lines[0].frozenLine.taxBps, 450);
  const {taxBps, ...first} = detail.lines[0].frozenLine;
  const second = {lineId:'line-2', profitBps:2000, marketingBps:1000,
    equipmentCostCents:0, materialsCostCents:0, consumablesCostCents:0};
  const confirm = (rows) => w.invoke('freeze_invoice_allocation',{invoiceId:invoice.id, reason, lines:rows}, later);
  await assert.rejects(confirm([first, {...second,taxBps:700}]), {code:'invalid-argument'});
  await assert.rejects(confirm([{...first,taxBps:600}, second]), {code:'failed-precondition'});
  const confirmed = await confirm([first, second]);
  assert.deepEqual(confirmed.snapshot.lines.map(line=>line.taxBps), [450,600]);
});

test('the global business-date helper follows Aruba midnight and rejects invalid calendar dates', () => {
  const { salesTaxBpsOn, arubaDate } = require('./commercialSalesTax');
  assert.equal(arubaDate(new Date('2026-12-08T03:59:59.999Z')), '2026-12-07');
  assert.equal(arubaDate(new Date('2026-12-08T04:00:00.000Z')), '2026-12-08');
  assert.equal(salesTaxBpsOn('2026-12-07'), 700);
  assert.throws(()=>salesTaxBpsOn('2026-02-30'), RangeError);
});

test('discount approval verifies cost and protects advances against catalog changes or mismatched conversion', async () => {
  const w = setup();
  const sku = {catalogItemId:'split'};
  const data = { customerId:'demo', date:'2026-12-04',
    lines:[{...sku, quantity:1, discountCents:100000}] };
  const quote = () => w.docAction('quote_document', data, issued, {canDiscount:true});
  await assert.rejects(quote(), {code:'failed-precondition'});
  await w.save(sku, policy);
  const approved = await quote();
  const {document: estimate} = await w.docAction('create_estimate', {...data, quoteToken:approved.quote.quoteToken},
    issued, {canDiscount:true});
  const approve = () => w.docAction('approve_estimate', {estimateId:estimate.id, expectedVersion:1, approvalReference:'Autorizado'});
  await w.save(sku, {...policy, unitEquipmentCostCents:465001}, 1, issued);
  await assert.rejects(quote(), {code:'allocation_policy'});
  await assert.rejects(approve(), {code:'allocation_policy'});
  assert.equal((await w.read(ROOT+'/documents/'+estimate.id)).status, 'issued');
  await w.save(sku, {...policy, unitEquipmentCostCents:425000}, 2, issued);
  const approval = await approve();
  assert.doesNotMatch(JSON.stringify(approval), /CostCents|Bps|policies/);
  await w.docAction('record_estimate_payment', {estimateId:estimate.id, expectedVersion:2,
    requestId:'advance-example', amount:'3000', method:'cash', receivedDate:data.date});
  await w.save(sku, {...policy, unitEquipmentCostCents:500000}, 3, issued);
  const convert = () => w.docAction('convert_estimate', {estimateId:estimate.id, expectedVersion:3, date:data.date});
  const path = ROOT+'/allocationPending/'+estimate.id;
  const frozen = await w.read(path);
  w.db.delete(path);
  await assert.rejects(convert(), {code:'failed-precondition'});
  w.db.set(path, {...frozen, basis:'wrong-basis'});
  await assert.rejects(convert(), {code:'failed-precondition'});
  w.db.set(path, {...frozen, policies:[{...frozen.policies[0], catalogItemId:'install'}]});
  await assert.rejects(convert(), {code:'failed-precondition'});
  w.db.set(path, {...frozen, policies:[{...frozen.policies[0], unitEquipmentCostCents:400000}]});
  await assert.rejects(convert(), {code:'failed-precondition'});
  assert.equal(await w.read(ROOT+'/counters/INV-2026'), null);
  w.db.set(path, frozen);
  const {document} = await convert();
  assert.equal(document.totalCents, 500000);
  assert.equal(document.balanceCents, 200000);
  assert.equal(document.lines[0].unitCents,600000);
  assert.doesNotMatch(JSON.stringify(document), /CostCents|Bps/);
  const saved = (await w.query('get_invoice_allocation',{invoiceId:document.id})).snapshot;
  assert.equal(saved.version, 3);
  assert.equal(saved.lines[0].equipmentCostCents,425000);
  assert.equal(saved.lines[0].discountCents,100000);
  await w.save(sku, {...policy, profitBps:2000}, 4, later);
  assert.deepEqual((await w.query('get_invoice_allocation',{invoiceId:document.id})).snapshot, saved);
});

test('a discounted estimate validates mixed rounding and preserves even the regular terms at approval', async () => {
  const w = setup();
  w.db.get('services/split').basePrice = 0.05;
  w.db.get('services/install').basePrice = 0.04;
  await w.save({catalogItemId:'split'}, {...policy,unitEquipmentCostCents:4});
  const item = {catalogItemId:'install'};
  await w.save(item, {...labor,profitBps:0,marketingBps:0,unitMaterialsCostCents:4});
  const data = { customerId:'demo', date:'2026-12-04', lines:[
    {catalogItemId:'split', quantity:1, discountCents:1},
    {catalogItemId:'install', quantity:1},
  ] };
  const price = () => w.docAction('quote_document', data, issued, {canDiscount:true});
  await assert.rejects(price(), {code:'allocation_policy'});
  await w.save(item, {...labor,profitBps:0,marketingBps:0,unitMaterialsCostCents:3}, 1, issued);
  const {quote}=await price();
  const {document:estimate}=await w.docAction('create_estimate',{...data,quoteToken:quote.quoteToken},issued,{canDiscount:true});
  await w.docAction('approve_estimate',{estimateId:estimate.id,expectedVersion:1,approvalReference:'Autorizado'});
  await w.save(item, {...labor,profitBps:0,marketingBps:0,unitMaterialsCostCents:4},2,issued);
  const {document}=await w.docAction('convert_estimate',{estimateId:estimate.id,expectedVersion:2,date:data.date});
  const {snapshot}=await w.query('get_invoice_allocation',{invoiceId:document.id});
  assert.equal(snapshot.lines[1].materialsCostCents,3);
});

test('a known discounted line is immutable while a missing regular line awaits Finance classification', async () => {
  const w = setup();
  await w.save({catalogItemId:'install'}, labor);
  const data = { customerId:'demo', date:'2026-12-04', lines:[
    {catalogItemId:'install', quantity:1.25, discountCents:50000},
    {catalogItemId:'split', quantity:1},
  ] };
  const {quote} = await w.docAction('quote_document',data,issued,{canDiscount:true});
  const {document} = await w.docAction('create_invoice', {...data, quoteToken:quote.quoteToken},issued,{canDiscount:true});
  const {invoice}=await w.query('get_invoice_allocation',{invoiceId:document.id});
  const first = invoice.lines[0].frozenLine;
  assert.equal(first.discountCents,50000);
  assert.equal(first.saleCents,350000);
  assert.equal(first.materialsCostCents,100000);
  const complete = row => w.invoke('freeze_invoice_allocation', {invoiceId:document.id, reason, lines:[row,
    {lineId:'line-2', taxBps:700, profitBps:1000, marketingBps:300,
      equipmentCostCents:410000, materialsCostCents:0, consumablesCostCents:0}]},later);
  await assert.rejects(complete({...first, discountCents:100}), {code:'invalid-argument'});
  const {discountCents,...rates} = first;
  assert.equal((await complete(rates)).snapshot.lines[0].discountCents,discountCents);
});

test('dispatch replenishes general supplies once, including when a service has an old policy', async () => {
  const w = setup();
  const service={catalogItemId:'install'}, old={...labor, unitConsumablesCostCents:3000};
  await assert.rejects(w.save(service, old),{code:'invalid-argument'});
  await assert.rejects(w.save({presetId:'standard_service'},old),{code:'invalid-argument'});
  await w.save({catalogItemId:'split'},policy);
  const pending=await w.issue();
  const pendingLine = (await w.query('get_invoice_allocation',{invoiceId:pending.id})).invoice.lines[0].frozenLine;
  await assert.rejects(w.invoke('freeze_invoice_allocation', {invoiceId:pending.id, reason, lines:[pendingLine,
    {lineId:'line-2', profitBps:1000, marketingBps:500, equipmentCostCents:0,
      materialsCostCents:0, consumablesCostCents:100}]}, later), {code:'invalid-argument'});
  await w.save(service,labor);
  w.db.get(ROOT+'/allocationPolicies/item-install').unitConsumablesCostCents = 3000;
  const issued = await w.issue();
  const {snapshot}=await w.query('get_invoice_allocation',{invoiceId:issued.id});
  assert.equal(snapshot.lines[1].consumablesCostCents,0);
  assert.equal(snapshot.lines[1].materialsCostCents,100000);
  assert.equal(w.db.get(ROOT+'/allocationPolicies/item-install').unitConsumablesCostCents,3000);
});

test('legacy discount approval authenticates the original account before using a new sales mapping', async () => {
  const w = setup();
  await w.save({ catalogItemId: 'split' }, policy);
  const data = { customerId:'demo', date:'2026-12-04',
    lines:[{ catalogItemId:'split', quantity:1, discountCents:100000 }] };
  const {quote} = await w.docAction('quote_document', data, issued, {canDiscount:true});
  const {document} = await w.docAction('create_estimate', {...data, quoteToken:quote.quoteToken}, issued, {canDiscount:true});
  const path = ROOT+'/documents/'+document.id;
  delete w.db.get(path).lines[0].incomeMappingVersion;
  const estimateId = document.id;
  await w.docAction('approve_estimate', {estimateId, expectedVersion:1, approvalReference:'Approved'});
  await w.docAction('record_estimate_payment', {estimateId, expectedVersion:2,
    requestId:'legacy-advance', amount:'3000', method:'cash', receivedDate:data.date});
  w.db.set(ROOT+'/itemAccounts/split', {catalogItemId:'split',accountId:'residential-other',version:2});
  const convert = () => w.docAction('convert_estimate', {estimateId, expectedVersion:3, date:data.date});
  const original = await w.read(path);
  for (const change of [{accountId:'labor-repair'}, {discountCents:90000}, {quantity:3}, {unitCents:610000}]) {
    w.db.set(path, {...original,lines:[{...original.lines[0],...change}]});
    await assert.rejects(convert(), {code:'failed-precondition'});
    assert.equal(await w.read(ROOT+'/counters/INV-2026'), null);
  }
  w.db.set(path, original);
  const {document:invoice} = await convert();
  assert.equal(invoice.balanceCents, 200000);
  assert.equal(invoice.lines[0].accountId, 'residential-other');
  assert.equal(invoice.lines[0].discountCents, 100000);
  assert.equal((await w.read(path)).lines[0].accountId,'residential-split');
});
