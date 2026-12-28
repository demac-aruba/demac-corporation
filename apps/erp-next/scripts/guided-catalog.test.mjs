import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSync } from 'esbuild';

const browser = buildSync({
  absWorkingDir: import.meta.dirname,
  entryPoints: ['../components/commercial/guided-catalog.ts'],
  bundle: true, write: false, format: 'esm', platform: 'browser',
});
const { guidedMatches, guidedAlternatives, isGuidedEquipment, itemCapacity } = await import('data:text/javascript;base64,' +
  Buffer.from(browser.outputFiles[0].contents).toString('base64'));

const service = (id, name, extra) => ({ id, name, itemType: 'Servicio', active: true, basePrice: null, ...extra });
const product = (id, name, extra) => service(id, name, { itemType: 'Producto', ...extra });
const ids = (items, kind, filters) => guidedMatches(items, { kind, ...filters }).map(item => item.id);

test('five split capacities and five distinct locations retain the original records and prices', () => {
  const floors = { first: 'First Floor', ground: 'Ground Floor', second: '2nd floor', third: 'Tercer piso', roof: 'Rooftop' };
  const sizes = [9, 12, 18, 24, 36];
  const catalog = Object.freeze(['standard', 'deep'].flatMap(kind => sizes.flatMap(size =>
    Object.entries(floors).map(([location, floor]) => Object.freeze(service(
      [kind, size, location].join('-'),
      size + 'K BTU Split Unit ' + (kind === 'standard' ? 'Standard Service' : 'Premium Deep Cleaning') + ' - ' + floor,
      { basePrice: size === 9 ? 0 : null },
    ))))));
  for (const item of catalog) {
    const [kind, size, location] = item.id.split('-');
    const result = guidedMatches(catalog, { kind, btu: Number(size) * 1000, location });
    assert.equal(result.length, 1);
    assert.equal(result[0], item);
  }
});

test('no substitution for missing or conflicting floors, capacities, types or booking codes', () => {
  const name = '12K Split Standard Service';
  const items = [
    service('one', name, { serviceDefinition: { bookingCode: '12k_standard_service_first_floor' } }),
    service('two', name + ' · First floor', { sku: '12KFSSF' }),
    service('unspecified', name, { description: 'First floor' }),
    service('wrong', name + ' · Ground Floor'),
    service('conflict', name + ' · First floor', { bookingCode: '18k_standard' }),
    service('conflict2', name + ' · First floor', { bookingCode: '12k_deep_cleaning' }),
    service('both', name + ' · First Floor / Ground Floor'),
    service('inactive', name + ' · First floor', { active: false }),
    service('', name + ' · First floor'), product('part', name + ' · First floor'),
  ];
  assert.deepEqual(ids(items, 'standard', { btu: 12000, location: 'first' }), ['one', 'two']);
  assert.deepEqual(ids(items, 'standard', { btu: 12000, location: 'ground' }), ['wrong']);
  assert.deepEqual(ids(items, 'standard', { btu: 12000, location: 'second' }), []);
  assert.deepEqual(ids(items, 'standard', { btu: 0 }), []);
  assert.equal(itemCapacity(items[4]), undefined);
});

test('differentiate explicit ranges, grouped sizes, company rules and ambiguous tier coverage', () => {
  const range = service('range', '9K–24K BTU Split Unit Deep Cleaning', { serviceDefinition: { bookingCode: '9k_24k_btu_split_unit_deep_cleaning' } });
  const list = service('list', '12K \\ 24K BTU Air Conditioning Split Unit - Premium Deep Cleaning Services.');
  const matrix = service('matrix', 'Deep Cleaning', { bookingCode: 'deep_cleaning' });
  const tier = service('tier', 'Split Deep Cleaning', { pricingDefinition: {
    mode: 'tiered_btu', tiers: [{ minBtu: 12000, maxBtu: 24000 }, { minBtu: 24000, maxBtu: 36000 }],
  } });
  const items = [range, list, matrix, tier, service('unknown', 'Split Deep Cleaning')];
  assert.deepEqual(ids(items, 'deep', { btu: 12000 }), ['range', 'list', 'matrix', 'tier']);
  assert.deepEqual(ids(items, 'deep', { btu: 18000 }), ['range', 'matrix', 'tier']);
  assert.deepEqual(ids(items, 'deep', { btu: 24000 }), ['range', 'list', 'matrix']);
  assert.deepEqual(ids(items, 'deep', { btu: 36000 }), ['matrix', 'tier']);
  for (const item of items) assert.equal(itemCapacity(item), undefined);
});

test('commercial services are scoped to one equipment family and Deep Cleaning only', () => {
  const units = { cassette: 'Cassette', floor_ceiling: 'Piso-techo', air_handler: 'Air Handler' };
  const items = Object.entries(units).flatMap(([id, label]) =>
    ['Deep Cleaning', 'Standard Service', 'Regular Maintenance', 'Installation'].map(job => service(id + job, label + ' ' + job)));
  items.push(service('ambiguous', 'Cassette / Air Handler Deep Cleaning'), service('packaged', 'Packaged Unit Deep Cleaning'));
  for (const kind of Object.keys(units)) assert.deepEqual(ids(items, kind), [kind + 'Deep Cleaning']);
  for (const kind of ['deep', 'standard']) assert.deepEqual(ids(items, kind), []);
});

test('equipment suggestions reject parts, supplies, inactive models and labor', () => {
  const models = [product('a', 'Adina Optima 12,000 BTU'), product('b', 'Adina Virtus 36.000 BTU R32 SEER 22'),
    product('c', 'Floor-ceiling 5-ton'), product('d', 'Air handler 60000BTU'), product('e', 'Split inverter 12K')];
  const others = [product('bracket', 'Standard Bracket for Split Unit 12K'), product('spare', 'Cassette filter 12K'),
    product('wire', '12K split', { inventoryUse: 'material' }), product('remote', 'Adina Optima remote control'),
    product('old', 'Adina Optima 12K', { active: false }), service('labor', 'Split Unit 12K')];
  assert.deepEqual(models.map(itemCapacity), [12000, 36000, 60000, 60000, 12000]);
  assert.deepEqual([...models, ...others].filter(isGuidedEquipment), models);
  assert.deepEqual(ids([...models, ...others], 'sale', { btu: 12000 }), ['a', 'e']);
  assert.deepEqual(ids(models, 'sale', { btu: 60000 }), ['c', 'd']);
  assert.equal(itemCapacity(product('unknown', 'SEER 21 220V R32', { sku: 'AD-12' })), undefined);
});

test('installation method and access are independent, including 5-ton equipment', () => {
  const items = [service('a', 'Instalación estándar 60K Rooftop'), service('b', '60,000 BTU Extended Installation - Roof top'),
    service('c', '60K Rooftop installation'), service('d', 'Back-to-back installation 9-18K · Planta Baja'),
    service('e', 'Extended Installation 60K - Second floor'), service('f', 'Standard / extended installation 60K Roof')];
  const filters = { btu: 60000, location: 'roof' };
  assert.deepEqual(ids(items, 'install', { ...filters, extended: false }), ['a']);
  assert.deepEqual(ids(items, 'install', { ...filters, extended: true }), ['b']);
  assert.deepEqual(ids(items, 'install', { btu: 12000, location: 'ground', extended: false }), ['d']);
});

test('workshop treatment and add-ons exclude lookalikes and incompatible sizes', () => {
  const items = [service('coating', 'Anti-corrosive coating · Workshop 12K'),
    service('onsite', 'Anti-corrosion coating On Site 12K'), service('unknown', 'Anticorrosivo 12K'),
    service('larger', 'Anticorrosivo en taller 18K'), product('spray', 'Workshop anti-corrosion spray 12K'),
    product('bracket', 'Standard brackets'), product('heavy', 'Brackets Heavy Duty'), product('unspecified', 'Bracket'),
    product('pvc', 'PVC risers'), product('pipe', 'PVC drain pipe'), product('rubber', 'Anti-vibration Rubber Supports'),
    product('conduit', 'Kabelgoot kit'), product('corner', 'Kabelgoot corner'), service('removal', 'Retiro de split existente'),
    service('other', 'Paint removal'), service('combo', 'AC Removal and Standard Installation')];
  for (const kind of ['coating', 'bracket', 'heavy', 'pvc', 'rubber', 'conduit', 'removal'])
    assert.deepEqual(ids(items, kind, { btu: 12000 }), [kind]);
});

const alternatives = (items, kind, filters) => guidedAlternatives(items, { kind, ...filters }).map(item => item.id);

test('manual fallback can fill omitted details but never override an explicit location, type or capacity', () => {
  const items = [
    service('exact', 'Standard Installation 18K - Ground floor'),
    service('first', 'Installation 18K - First floor'),
    service('extended', 'Extended installation 18K'),
    service('smaller', 'Installation 12K'),
    service('both', 'Extended / standard installation 18K'),
    service('floor', 'Standard installation 18K'),
    service('size', 'Standard installation Ground floor'),
    service('method', 'Installation 18K - Ground floor'),
    service('generic', 'Installation', { itemType: undefined }),
    service('std', 'Standard Service 18K'),
    service('stdother', 'Standard Service 18K - First floor'),
    service('deep', 'Deep Cleaning'),
    service('bad', 'Deep Cleaning 18K', { active: false }),
  ];
  const q = { btu: 18000, extended: false, location: 'ground' };
  assert.deepEqual(ids(items, 'install', q), ['exact']);
  assert.deepEqual(alternatives(items, 'install', q), ['floor', 'size', 'method', 'generic']);
  assert.deepEqual(alternatives(items, 'standard', q), ['std']);
  assert.deepEqual(alternatives(items, 'deep', q), ['deep']);
});

test('commercial alternatives allow plain labels only within the requested commercial family', () => {
  const catalog = [
    service('cassette', 'Cassette'), service('air_handler', 'AHU Service', { itemType: undefined }),
    service('floor_ceiling', 'Floor Ceiling'), product('unit', 'Floor Ceiling'),
    service('regular', 'Regular Cassette'), service('standard', 'AHU Estándar'), service('basic', 'Floor Ceiling Basic'),
    service('repair', 'Cassette Repair'), service('installation', 'AHU installation'),
    service('combo', 'Floor Ceiling / Cassette'), service('exact', 'Cassette Deep Cleaning'),
  ];
  for (const kind of ['cassette', 'air_handler', 'floor_ceiling']) assert.deepEqual(alternatives(catalog, kind), [kind]);
});

test('ambiguous accessory labels need explicit selection and never substitute on-site coating or heavy brackets', () => {
  const catalog = [
    service('coating', 'Anticorrosivo 12K'), service('larger', 'Anticorrosivo 24K'),
    service('site', 'Anti-corrosion on site'), service('site2', 'Anticorrosivo en el sitio'),
    product('bracket', 'Bracket'), product('heavy', 'Bracket Heavy Duty 12K'),
    product('rubber', 'Rubber supports'), product('other', 'Anti-vibration rubber tape'),
    service('pvc', 'PVC riser', { itemType: undefined }), service('conduit', 'Kabelgoot kit'),
    product('sale', 'Model Z', { category: 'Equipos' }), product('bad', 'Model Z 18K', { category: 'Equipos' }),
    product('cable', 'Cable 20 m', { category: 'Equipment' }), service('labor', 'Adina Optima 12K'),
  ];
  for (const kind of ['sale', 'bracket', 'rubber', 'pvc', 'coating', 'conduit']) {
    assert.deepEqual(ids(catalog, kind, { btu: 12000 }), []);
    assert.deepEqual(alternatives(catalog, kind, { btu: 12000 }), [kind]);
  }
  assert.deepEqual(alternatives(catalog, 'heavy'), []);
});

test('a category, SKU or pricing rule can disqualify a misleading display name', () => {
  const catalog = [
    service('commercial', 'Cassette', { category: 'Regular service' }),
    service('commercial2', 'Standard Service', { category: 'Cassette' }),
    service('standard', 'Cassette Deep Cleaning', { sku: 'CAS-STD' }),
    service('matrix', 'Cassette Deep Cleaning', { bookingCode: 'deep_cleaning' }),
    service('wrong', 'Standard Service 12K', { pricingRuleKind: 'deep_cleaning' }),
    service('wrong2', 'Instalación extendida 12K', { pricingDefinition: { ruleKind: 'standard_installation' } }),
    product('heavy', 'Bracket', { sku: 'BR-HD' }),
    service('onsite', 'Anti-Corrosion', { sku: 'ACC-ON-SITE' }),
  ];
  for (const kind of ['cassette', 'standard', 'install', 'bracket', 'coating']) {
    const query = { kind, extended: kind === 'install' };
    assert.deepEqual(guidedMatches(catalog, query), []);
    assert.deepEqual(guidedAlternatives(catalog, query), []);
  }
});

test('a capacity never confirms the commercial equipment family for installation, support or removal', () => {
  for (const unit of ['Cassette', 'Floor-Ceiling', 'Air handler', 'AHU', 'Packaged Unit', 'VRF', 'Commercial']) {
    const items = [service('removal', 'Removal of AC Unit – ' + unit),
      service('install', '60K Standard Installation Rooftop - ' + unit),
      product('heavy', 'Heavy Duty Brackets for ' + unit)];
    for (const kind of ['removal', 'install', 'heavy']) {
      const filters = kind === 'install' ? { btu: 60000, location: 'roof', extended: false } : { btu: 12000 };
      assert.deepEqual(ids(items, kind, filters), []);
      assert.deepEqual(alternatives(items, kind, filters), [kind]);
    }
  }
});

test('mixed supports are never attributed to either choice or a Heavy Duty upgrade', () => {
  const items = [product('pvc', 'Heavy Duty Brackets with PVC Risers'),
    product('rubber', 'Anti-vibration rubber supports plus standard brackets'),
    product('both', 'PVC risers and anti-vibration rubber supports'),
    product('brackets', 'Standard / Heavy Duty Brackets')];
  for (const kind of ['bracket', 'heavy', 'rubber', 'pvc']) {
    assert.deepEqual(ids(items, kind), []);
    assert.deepEqual(alternatives(items, kind), []);
  }
});

test('commercial regular, Standard and mixed service labels are excluded even as manual choices', () => {
  for (const [kind, unit] of [['cassette', 'Cassette'], ['floor_ceiling', 'Floor Ceiling'], ['air_handler', 'Air Handler']]) {
    const items = ['Regular', 'Standard', 'Standard Service', 'Standard / Deep Cleaning', 'Regular Maintenance']
      .map(job => service(job, unit + ' ' + job));
    for (const target of [kind, 'standard', 'deep']) {
      assert.deepEqual(ids(items, target), []);
      assert.deepEqual(alternatives(items, target), []);
    }
  }
});
