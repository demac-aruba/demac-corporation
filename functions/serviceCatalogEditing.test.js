'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {TransactionalFirestore}=require('./test-support/transactionalFirestore');
const {createServiceCatalogEditing}=require('./serviceCatalogEditing');
function fixture(seed={}, options={}) {
 const db=new TransactionalFirestore({'users/office':{active:true,role:'office',name:'Synthetic office'},'users/admin':{active:true,role:'admin'},'users/other':{active:true,role:'office'},'users/reader':{active:true,role:'technician'},...seed});
 const api=createServiceCatalogEditing({db,clock:()=>new Date('2026-10-12T12:00:00Z'), ...options});
 const call=(action,data={},uid='office')=>api.execute({action,data,uid});
 const save=(id,patch,expectedToken=null,uid='office')=>call('save_catalog_item',{id,patch,expectedToken},uid);
 return {db,call,save};
}
const service=(overrides={})=>({name:'Synthetic service',itemType:'Servicio',durationMinutes:60,basePrice:null,active:true,category:'Service',serviceDefinition:{version:1,bookingCode:'synthetic_service',duration:{minutes:60}},...overrides});
const rejects=(promise,code)=>assert.rejects(promise,e=>e.code===code);
const workshop = (patch = {}, definition = {}) => service({
  name: '12K BTU Split Unit Anti-Corrosive Coating - Workshop',
  featured: false, durationMinutes: 0,
  serviceDefinition: { version: 1, bookingCode: '12K Coating - Workshop', workshopOnly: true, duration: { minutes: 0 }, ...definition },
  ...patch,
});

test('workshop services require an explicit mode and consistent zero visit minutes', async () => {
  const { save, db } = fixture();
  const before = [...db.store];
  for (const invalid of [
    workshop({ itemType: 'Producto' }), workshop({ itemType: undefined }),
    workshop({ featured: true }), workshop({ featured: undefined }),
    workshop({}, { version: 2 }), workshop({}, { bookingCode: '---' }),
    ...['true', 1, null, {}].map(workshopOnly => workshop({}, { workshopOnly })),
  ]) await rejects(save('invalid', invalid), 'catalog_definition');
  for (const invalid of [
    workshop({ durationMinutes: undefined }), workshop({ durationMinutes: '0' }),
    workshop({}, { duration: { minutes: null } }), workshop({}, { duration: { minutes: 30 } }),
    workshop({ durationMinutes: 30 }, { duration: { minutes: 30 } }),
    workshop({}, { workshopOnly: false }), workshop({ serviceDefinition: undefined }),
    service({ durationMinutes: 0, serviceDefinition: { version: 1, bookingCode: 'visit', duration: { minutes: 0 } } }),
  ]) await rejects(save('invalid', invalid), 'catalog_duration');
  assert.deepEqual([...db.store], before);
  const normal = await save('normal', service({ name: workshop().name }));
  assert.equal(normal.item.durationMinutes, 60);
  assert.equal(normal.item.serviceDefinition.workshopOnly, undefined);
});

test('installation add-ons keep a separate price and code, with no visit time or mode switch', async () => {
  const { save, db } = fixture();
  const definition = {
    version: 1, bookingCode: 'old_ac_removal_ground_floor', includedInInstallation: true, duration: { minutes: 0 },
  };
  const removal = service({
    name: 'Old AC Removal - Ground Floor', basePrice: 75, featured: false, durationMinutes: 0,
    serviceDefinition: definition,
  });
  const before = [...db.store];
  for (const serviceDefinition of [
    { ...definition, workshopOnly: true },
    ...['true', 1, null, {}].map(includedInInstallation => ({ ...definition, includedInInstallation })),
  ]) await rejects(save('invalid', { ...removal, serviceDefinition }, null, 'admin'), 'catalog_definition');
  for (const patch of [{ itemType: 'Producto' }, { featured: true }, { featured: undefined }])
    await rejects(save('invalid', { ...removal, ...patch }, null, 'admin'), 'catalog_definition');
  for (const patch of [
    { durationMinutes: '0' }, { durationMinutes: 30 },
    { serviceDefinition: { ...definition, duration: { minutes: 30 } } },
    { serviceDefinition: { ...definition, includedInInstallation: false } },
  ]) await rejects(save('invalid', { ...removal, ...patch }, null, 'admin'), 'catalog_duration');
  await rejects(save('removal', removal), 'permission_denied');
  assert.deepEqual([...db.store], before);
  const normal = (await save('normal', service())).item;
  const created = (await save('removal', removal, null, 'admin')).item;
  assert.equal((await save('removal', removal, null, 'admin')).replayed, true);
  assert.equal(created.basePrice, 75);
  assert.deepEqual(created.serviceDefinition, definition);
  const stored = [...db.store];
  await rejects(save('normal', removal, normal.catalogToken, 'admin'), 'catalog_definition');
  await rejects(save('coat', workshop({}, { bookingCode: definition.bookingCode })), 'catalog_code_conflict');
  for (const patch of [workshop(), service(), { serviceDefinition: null }, { featured: true }])
    await rejects(save('removal', patch, created.catalogToken, 'admin'), 'catalog_definition');
  assert.deepEqual([...db.store], stored);
  const edited = (await save('removal', { basePrice: 80 }, created.catalogToken, 'admin')).item;
  assert.equal(edited.basePrice, 80);
  assert.deepEqual(edited.serviceDefinition, definition);
  assert.equal(edited.durationMinutes, 0);
});

test('workshop mode survives partial edits and cannot replace a historical service or be removed by an older editor', async () => {
  const { save, call, db } = fixture({ 'services/legacy': service({ serviceDefinition: undefined }) });
  const legacy = (await call('list_managed_catalog')).items[0];
  const normal = (await save('normal', service())).item;
  for (const item of [legacy, normal])
    await rejects(save(item.id, workshop(), item.catalogToken, 'admin'), 'catalog_definition');
  const created = (await save('coat', workshop())).item;
  const before = [...db.store];
  for (const patch of [service(), workshop({}, { workshopOnly: false }), { featured: true }, { serviceDefinition: null }])
    await rejects(save('coat', patch, created.catalogToken, 'admin'), 'catalog_definition');
  await rejects(save('coat', { durationMinutes: 60 }, created.catalogToken), 'catalog_duration');
  assert.deepEqual([...db.store], before);
  const edited = (await save('coat', { description: 'Updated details' }, created.catalogToken)).item;
  await rejects(save('coat', { description: 'Stale' }, created.catalogToken, 'other'), 'catalog_conflict');
  assert.deepEqual(edited.serviceDefinition, created.serviceDefinition);
  assert.equal(edited.durationMinutes, 0);
  const full = (await save('coat', workshop({ name: 'Updated workshop service' }), edited.catalogToken)).item;
  assert.equal(full.serviceDefinition.workshopOnly, true);
  assert.equal(full.serviceDefinition.duration.minutes, 0);
});

test('active workshop and scheduled services share one code claim, including pre-claim records', async () => {
  const code = '12k_coating_workshop';
  const visit = service({ serviceDefinition: { ...service().serviceDefinition, bookingCode: code } });
  const { save, db } = fixture();
  const first = (await save('coat', workshop())).item;
  assert.equal(first.serviceDefinition.bookingCode, code);
  const claims = () => [...db.store].filter(([key]) => key.includes('/codeClaims/')).map(([, value]) => value);
  assert.deepEqual(claims(), [{ serviceId: 'coat', bookingCode: code }]);
  await rejects(save('other', workshop()), 'catalog_code_conflict');
  await rejects(save('visit', visit), 'catalog_code_conflict');
  const inactive = (await save('coat', { active: false }, first.catalogToken)).item;
  assert.deepEqual(claims(), []);
  await save('visit', visit);
  await rejects(save('coat', { active: true }, inactive.catalogToken), 'catalog_code_conflict');
  assert.deepEqual(claims(), [{ serviceId: 'visit', bookingCode: code }]);
  await rejects(fixture({ 'services/preclaim': workshop({}, { bookingCode: code }) }).save('visit', visit), 'catalog_code_conflict');
});

test('uniqueness uses the booking consumer identity for versionless and fallback legacy definitions',async()=>{
 for(const legacy of [service({serviceDefinition:{bookingCode:'synthetic_service',duration:{minutes:60}}}),service({bookingCode:'synthetic_service',serviceDefinition:{}}),service({serviceDefinition:{}})]) {
  const {save}=fixture({'services/synthetic_service':legacy});await rejects(save('new',service()),'catalog_code_conflict');
 }
});
test('catalog reads are read-only; current active roles are checked on every mutation and retry',async()=>{
 const {db,call,save}=fixture();const before=[...db.store];await call('list_managed_catalog',{},'reader');assert.deepEqual([...db.store],before);
 for(const uid of ['reader','missing'])await rejects(save('one',service(),null,uid),'permission_denied');
 await save('one',service());db.write('users/office',{active:false,role:'office'});await rejects(save('one',service()),'permission_denied');
});
test('empty stays unpriced, explicit zero stays zero; corrupt/coerced prices are rejected atomically',async()=>{
 for(const price of [null,0,125.25]) {const {save}=fixture();const {item}=await save('one',service({basePrice:price}),null,'admin');assert.equal(item.basePrice,price);}
 for(const price of ['', ' ', false, [], {}, -1, 1.001, '125', 1000001]) {const {save,db}=fixture();const before=[...db.store];await rejects(save('one',service({basePrice:price})),'catalog_price');assert.deepEqual([...db.store],before);}
});
test('concurrent creates cannot claim the same booking identity',async()=>{
 const {save,db}=fixture();const results=await Promise.allSettled([save('one',service()),save('two',service(),null,'other')]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.find(r=>r.status==='rejected').reason.code,'catalog_code_conflict');
 assert.equal([...db.store.keys()].filter(k=>/^services\/[^/]+$/.test(k)).length,1);
});
test('legacy duplicates fail closed and renaming/deactivating releases only the owner claim',async()=>{
 const {save,call,db}=fixture({'services/legacy':service()});await rejects(save('one',service()),'catalog_code_conflict');
 const legacy=(await call('list_managed_catalog')).items[0];const updated=(await save('legacy',{active:false},legacy.catalogToken)).item;
 const fresh=(await save('one',service())).item;assert.equal(fresh.active,true);
 await rejects(save('legacy',{active:true},updated.catalogToken),'catalog_code_conflict');assert.equal(db.read('services/legacy').active,false);
});
test('two stale editors cannot overwrite, unknown fields and creation metadata survive, payload identity is server-owned',async()=>{
 const old={...service(),custom:{preserve:true},createdAt:'2020-01-01',createdById:'original'};
 const {call,save,db}=fixture({'services/one':old});const opened=(await call('list_managed_catalog')).items[0];
 const results=await Promise.allSettled([save('one',{name:'First',createdById:'forged',custom:'discard'},opened.catalogToken),save('one',{description:'Other'},opened.catalogToken,'other')]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.find(r=>r.status==='rejected').reason.code,'catalog_conflict');
 const item=db.read('services/one');assert.deepEqual(item.custom,old.custom);assert.equal(item.createdById,'original');assert.equal(item.createdAt,'2020-01-01');
});
test('exact retry survives response loss without duplicate items or audit; changed payload does not replay',async()=>{
 const {save,db}=fixture();const first=await save('one',service());const retry=await save('one',service());assert.equal(retry.replayed,true);assert.deepEqual(retry.item,first.item);
 await rejects(save('one',service({basePrice:126})),'catalog_replay');assert.equal([...db.store.keys()].filter(k=>k.includes('/catalogEvents/')).length,1);
 const patch={description:'Edited'};await save('one',patch,first.item.catalogToken);assert.equal((await save('one',patch,first.item.catalogToken)).replayed,true);
});
test('tokens include old records without revision and detect external changes; stale retry cannot adopt a fresh token',async()=>{
 const {call,save,db}=fixture({'services/one':service()});const old=(await call('list_managed_catalog')).items[0];db.write('services/one',{...service(),basePrice:150});
 await rejects(save('one',{description:'Stale'},old.catalogToken),'catalog_conflict');assert.equal(db.read('services/one').basePrice,150);
});
test('type, currency, invalid tiers and mismatched duration are protected; unknown pricing fields survive',async()=>{
 const {save}=fixture();const first=await save('one',service({pricingDefinition:{version:1,mode:'fixed',currency:'AWG',future:{preserve:true}}}),null,'admin');
 for(const patch of [{itemType:'Producto'},{pricingDefinition:{version:1,mode:'fixed',currency:'USD'}},{pricingDefinition:{version:1,mode:'tiered_btu',currency:'AWG',tiers:[{amount:null}]}},{serviceDefinition:{version:1,bookingCode:'changed',duration:{minutes:90}}}]) await assert.rejects(save('one',patch,first.item.catalogToken,'admin'));
 const edited=await save('one',{pricingDefinition:{version:1,mode:'per_unit',currency:'AWG'}},first.item.catalogToken,'admin');assert.deepEqual(edited.item.pricingDefinition.future,{preserve:true});
});
test('deletion keeps role/linked work guards, exact retry and audit; direct unsafe recreations cannot replace history',async()=>{
 const {save,call,db}=fixture();const {item}=await save('one',service());
 const request={id:'one',expectedToken:item.catalogToken};await rejects(call('delete_catalog_item',request),'permission_denied');
 db.write('workOrders/linked',{serviceId:'one'});await rejects(call('delete_catalog_item',request,'admin'),'catalog_linked');db.store.delete('workOrders/linked');
 assert.equal((await call('delete_catalog_item',request,'admin')).item,null);assert.equal((await call('delete_catalog_item',request,'admin')).replayed,true);
 assert.equal(db.read('services/one'),undefined);assert.equal([...db.store.keys()].filter(k=>k.includes('/catalogEvents/')).length,2);
 await rejects(save('one',service(),null,'other'),'catalog_identity_retired');
});
test('partial duration patches and ambiguous or invalid BTU prices cannot corrupt definitions',async()=>{
 const {save}=fixture();const {item}=await save('one',service());
 for(const patch of [{durationMinutes:90},{serviceDefinition:null},{pricingDefinition:null},{pricingDefinition:{version:1,mode:'tiered_btu',currency:'AWG',tiers:[{minBtu:9000,maxBtu:18000,amount:125},{minBtu:18000,maxBtu:24000,amount:135}]}},{pricingDefinition:{version:1,mode:'tiered_btu',currency:'AWG',tiers:[{amount:1.001}]}},{pricingDefinition:{version:1,mode:'tiered_btu',currency:'AWG',tiers:[{minBtu:24000,maxBtu:9000,amount:100}]}}]) await assert.rejects(save('one',patch,item.catalogToken));
 const updated=await save('one',{durationMinutes:90,serviceDefinition:{version:1,bookingCode:'synthetic_service',duration:{minutes:90}}},item.catalogToken);assert.equal(updated.item.durationMinutes,90);
});
test('catalog pages preserve more than 1000 records and legacy uniqueness scans all pages',async()=>{
 const seed=Object.fromEntries(Array.from({length:1003},(_,i)=>[`services/item-${String(i).padStart(4,'0')}`,service({serviceDefinition:{version:1,bookingCode:`code_${i}`,duration:{minutes:60}}})]));
 const {call,save}=fixture(seed);let cursor=null,items=[];
 do{const page=await call('list_managed_catalog',{cursor});assert.ok(page.items.length<=200);items.push(...page.items);cursor=page.nextCursor;}while(cursor);
 assert.equal(items.length,1003);assert.equal(new Set(items.map(item=>item.id)).size,1003);
 await rejects(save('new',service({serviceDefinition:{version:1,bookingCode:'code_1002',duration:{minutes:60}}})),'catalog_code_conflict');
 assert.equal((await save('new',service())).success,true);
});

const withPolicy = 'save_catalog_item_with_policy';
const policyRoot = 'commercialWorkspaces/DEMAC/allocationPolicies/item-';
function itemRule(overrides = {}) {
  return { expectedVersion: 0, reason: 'Synthetic supplier invoice and approved margins',
    taxBps: 700, profitBps: 2000, marketingBps: 500, operationsBps: 1500,
    unitEquipmentCostCents: 8000, unitMaterialsCostCents: 0, unitConsumablesCostCents: 0, ...overrides };
}
function withRuleInput(id, overrides = {}) {
  return { id, expectedToken: null, patch: service({basePrice:125}), allocationPolicy: itemRule(), ...overrides };
}

test('workshop pricing and policy use the usual permissions, atomic save, audit and exact retry', async () => {
  const { db, save, call } = fixture({}, { commercialEnabled: () => true });
  const data = withRuleInput('coat', { patch: workshop({ basePrice: 125 }) });
  await rejects(call(withPolicy, data, 'office'), 'permission_denied');
  await rejects(save('coat', data.patch), 'permission_denied');
  await rejects(call(withPolicy, { ...data, patch: workshop({ durationMinutes: 60 }) }, 'admin'), 'catalog_duration');
  assert.equal(db.read(policyRoot + 'coat'), undefined);
  const { item } = await call(withPolicy, data, 'admin');
  assert.equal(item.basePrice, 125);
  assert.equal(db.read(policyRoot + 'coat').version, 1);
  assert.equal(db.read('services/coat').serviceDefinition.workshopOnly, true);
  assert.equal([...db.store.keys()].filter(key => key.includes('/catalogEvents/')).length, 1);
  const after = [...db.store];
  assert.equal((await call(withPolicy, data, 'admin')).replayed, true);
  await rejects(call(withPolicy, { ...data, patch: workshop({ basePrice: 0 }) }, 'admin'), 'catalog_replay');
  await rejects(save('coat', { basePrice: 0 }, item.catalogToken), 'permission_denied');
  await rejects(save('coat', workshop({ basePrice: 125 }, { bookingCode: '12k_standard_service' }), item.catalogToken), 'permission_denied');
  assert.deepEqual([...db.store], after);
  const { createAppointmentCharges } = require('./appointmentCharges');
  const { quote } = await createAppointmentCharges({ db }).execute({ action: 'quote_appointment_charges', uid: 'office',
    data: { lines: [{ id: 'line', serviceId: 'coat', label: item.name, quantity: 2 }] } });
  assert.equal(quote.totalCents, 25000);
  assert.deepEqual([...db.store], after);
});

test('combined save atomically creates and versions a private policy, preserving normal catalog and replay projections', async () => {
  const { db, call, save } = fixture({}, { commercialEnabled: () => true });
  const data = withRuleInput('combined'), path = policyRoot + data.id;
  const created = await call(withPolicy, data, 'admin');
  assert.equal(created.success, true);
  assert.equal(db.read(path).operationsBps, 1500);
  assert.equal(db.read(path).approvedBy, 'admin');
  assert.deepEqual(db.read(path + '/revisions/1'), db.read(path));
  const afterCreation = [...db.store];
  assert.equal((await call(withPolicy, data, 'admin')).replayed, true);
  await rejects(call(withPolicy, { ...data, allocationPolicy: itemRule({ marketingBps: 600 }) }, 'admin'), 'catalog_replay');
  assert.deepEqual([...db.store], afterCreation);
  const catalogAudit = [...db.store.entries()].find(([k]) => k.includes('/catalogEvents/'))[1];
  assert.equal(catalogAudit.allocationPolicyVersion, 1);
  const view = await call('list_managed_catalog', {}, 'reader');
  for (const projection of [view.items, db.read('services/combined'), catalogAudit.after, created.item]) {
    assert.doesNotMatch(JSON.stringify(projection), /[Cc]ostCents|Bps|supplier invoice/);
  }
  const edited = await save(data.id, { name: 'Normal office edit' }, created.item.catalogToken);
  assert.equal(db.read(path).version, 1);
  const revised = { ...data, expectedToken: edited.item.catalogToken, patch: { basePrice: 150 }, allocationPolicy: itemRule({expectedVersion: 1,operationsBps:null}) };
  await call(withPolicy, revised, 'admin');
  assert.equal(Object.hasOwn(db.read(path), 'operationsBps'), false);
  assert.equal(db.read(path + '/revisions/1').operationsBps, 1500);
  assert.equal(Object.hasOwn(db.read(path + '/revisions/2'), 'operationsBps'), false);
  assert.equal(db.read('services/combined').basePrice, 150);
});

test('combined operation checks both permissions, feature gate and policy validation before writing', async () => {
  let enabled = false;
  const { db, call } = fixture({ 'users/finance': {active:true,role:'finance'} }, {commercialEnabled: () => enabled});
  const initial = [...db.store], data = withRuleInput('sales');
  await rejects(call(withPolicy, data, 'admin'), 'module_disabled');
  enabled = true;
  for (const role of ['office', 'finance', 'reader']) await rejects(call(withPolicy, data, role), 'permission_denied');
  await rejects(call('save_catalog_item', data, 'admin'), 'catalog_policy_action');
  const partialRule = itemRule(); delete partialRule.operationsBps;
  await rejects(call(withPolicy, {...data,allocationPolicy:partialRule},'admin'), 'catalog_policy_input');
  await rejects(call(withPolicy, {...data,allocationPolicy:itemRule({profitBps:9000})},'admin'), 'invalid-argument');
  await rejects(call(withPolicy, {...data,allocationPolicy:itemRule({expectedVersion:1})},'admin'), 'aborted');
  assert.deepEqual([...db.store], initial);
  await call(withPolicy, data, 'admin');
  const material = { name: 'Synthetic pipe', itemType: 'Producto', active: true, durationMinutes: 0, basePrice: 45 };
  const residual = withRuleInput('material', { patch: material, allocationPolicy: itemRule({operationsBps:null}) });
  await call(withPolicy, residual, 'admin');
  assert.equal(Object.hasOwn(db.read(policyRoot + 'material'), 'operationsBps'), false);
  const zero = withRuleInput('sale-zero', { patch: material, allocationPolicy: itemRule({operationsBps:0}) });
  await call(withPolicy, zero, 'admin');
  assert.equal(db.read(policyRoot + 'sale-zero').operationsBps, 0);
  db.write('users/admin', {active:true,role:'office'});
  await rejects(call(withPolicy, data, 'admin'), 'permission_denied');
});

test('a finance-only policy change rejects stale combined editing without changing the sale price', async () => {
  const { db,call }=fixture({}, {commercialEnabled:()=>true});
  const data=withRuleInput('race');
  const created=await call(withPolicy,data,'admin');
  const path=policyRoot+data.id, old=db.read(path);
  db.write(path,{...old,version:2,marketingBps:400});
  const before=[...db.store];
  await rejects(call(withPolicy,{...data,expectedToken:created.item.catalogToken,patch:{basePrice:501},allocationPolicy:itemRule({expectedVersion:1})},'admin'),'aborted');
  assert.deepEqual([...db.store],before);
});
test('inventory units belong to physical catalog entries and cannot reinterpret counted stock', async () => {
  const product = { name: 'Copper pipe', itemType: 'Producto', durationMinutes: 0, basePrice: 25 };
  const { save, db } = fixture();
  const material = await save('copper', { ...product, inventoryUse: 'material', inventoryUnit: 'm' }, null, 'admin');
  assert.equal(material.item.inventoryUnit, 'm');
  await rejects(save('copper', { inventoryUnit: 'ft' }, material.item.catalogToken), 'catalog_unit');
  await rejects(save('copper', { inventoryUse: 'equipment' }, material.item.catalogToken), 'catalog_unit');
  await rejects(save('service-with-stock', service({ inventoryUse: 'material' })), 'catalog_type');
  const legacy = await save('split', product, null, 'admin');
  db.write('commercialProductStock/split', { balances: { 'WH-MAIN': { onHand: 3 } } });
  await rejects(save('split', { inventoryUse: 'material', inventoryUnit: 'm' }, legacy.item.catalogToken), 'catalog_unit');
  assert.equal((await save('split', { name: 'Split 12K' }, legacy.item.catalogToken)).item.name, 'Split 12K');
});
test('the standalone catalog enforces supplier SKU ownership and protects unreceived supplier items', async () => {
  const base = { name: 'Split 12K', itemType: 'Producto', durationMinutes: 0, sku: 'INV-12K' };
  const { save, db, call } = fixture();
  const { item } = await save('air', base);
  await rejects(save('second', { ...base, sku: 'inv-12k' }), 'already-exists');
  const changed = await save('air', { sku: 'INV-12K-REV2' }, item.catalogToken);
  assert.equal((await save('second', base)).success, true);
  db.write('services/air/catalogIdentity/current', { supplierLinked: true });
  await rejects(call('delete_catalog_item', { id: 'air', expectedToken: changed.item.catalogToken }, 'admin'), 'catalog_linked');
});

test('office and supervisors can maintain descriptions but cannot edit selling prices or acquire a tariff indirectly', async () => {
  for (const role of ['office', 'supervisor']) {
    const { db, save } = fixture({ ['users/' + role]: { active: true, role } });
    const before = [...db.store];
    for (const patch of [
      service({basePrice: 0}), service({basePrice: 150}),
      service({pricingDefinition: {version:1, mode:'tiered_btu', currency:'AWG', tiers:[{amount:1}]}}),
      service({serviceDefinition: {...service().serviceDefinition, bookingCode:'12k_standard_service'}}),
      service({serviceDefinition: {...service().serviceDefinition, pricingRuleKind:'deep_cleaning'}}),
      service({pricingDefinition: {version:1, mode:'fixed', currency:'AWG', ruleKind:'standard_service'}}),
    ]) await rejects(save('one', patch, null, role), 'permission_denied');
    assert.deepEqual([...db.store], before);
    const created = await save('one', service({basePrice:125}), null, 'admin');
    const version = created.item.catalogToken;
    const persisted = [...db.store];
    for (const patch of [{basePrice:0},{basePrice:null},{basePrice:1},
      {pricingDefinition:{version:1,mode:'quote',currency:'AWG'}},
      {serviceDefinition:{...service().serviceDefinition,bookingCode:'standard_installation'}}]) {
      await rejects(save('one', patch, version, role), 'permission_denied');
    }
    assert.deepEqual([...db.store], persisted);
    const updated = await save('one', {description:'Customer copy',basePrice:125,
      pricingDefinition:{version:1, mode:'fixed',currency:'AWG'}},version,role);
    assert.equal(updated.item.basePrice,125);
    assert.equal(updated.item.description,'Customer copy');
    const repriced = await save('one', {basePrice:150},updated.item.catalogToken,'admin');
    assert.equal(repriced.item.basePrice,150);
    db.write('users/admin',{active:true,role});
    await rejects(save('one',{basePrice:150},updated.item.catalogToken,'admin'),'permission_denied');
  }
});

test('a price cannot be changed by redirecting a matrix service to another capacity or tier', async () => {
  const source = service({serviceDefinition: {...service().serviceDefinition, bookingCode:'12k_standard_service'}});
  const { save, db } = fixture();
  const created = await save('one', source, null, 'admin');
  for (const code of ['9k_standard_service','deep_cleaning','something_else']) {
    await rejects(save('one',{serviceDefinition:{...source.serviceDefinition,bookingCode:code}},created.item.catalogToken),'permission_denied');
  }
  assert.equal(db.read('services/one').serviceDefinition.bookingCode, '12k_standard_service');
  const tiered = {version:1, mode:'tiered_btu',currency:'AWG',tiers:[{amount:150}]};
  const first = await save('two', service({pricingDefinition:tiered}), null, 'admin');
  await rejects(save('two',{pricingDefinition:{...tiered, tiers:[{amount:0}]}},first.item.catalogToken),'permission_denied');
  assert.equal((await save('two',{description:'Approved tier untouched'},first.item.catalogToken)).item.pricingDefinition.tiers[0].amount,150);
});
