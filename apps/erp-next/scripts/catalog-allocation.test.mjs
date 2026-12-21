import { buildSync } from 'esbuild';
import test, { after, before, mock } from 'node:test';
import assert from 'node:assert/strict';
import { buildPolicyWrite, catalogPricePreview, draftFromPolicy, policyValues } from '../lib/catalog-allocation.ts';

before(() => mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-07T16:00:00Z') }));
after(() => mock.timers.reset());

const material = { ...draftFromPolicy(), materials: '38', marketing: '10', profit: '30',
  operationsMode: 'target', operations: '15', reason: 'Factura proveedor MUESTRA' };
test('a material uses its three commercial rates, global tax, net landed cost and final-price adjustment', () => {
  const rule = policyValues(material);
  assert.equal(catalogPricePreview(rule, '').suggestedCents, 10000);
  assert.deepEqual(catalogPricePreview(rule, '100').breakdown, {
    price: 10000, tax: 700, profit: 3000, marketing: 1000, available: 1500, target: 1500, difference: 0,
  });
  const lower = catalogPricePreview(rule,'90');
  assert.equal(lower.breakdown.difference, -380);
  assert.equal(catalogPricePreview({ ...rule, unitMaterialsCostCents: 1002 }, '').suggestedCents, 2638);
  const imported = policyValues({ ...material, materials: '413.10', profit: '20' });
  assert.equal(catalogPricePreview(imported, '').suggestedCents, 86063);
  assert.deepEqual(catalogPricePreview(imported, '860.63').breakdown, {
    price: 86063, tax: 6024, profit: 17213, marketing: 8606, available: 12910, target: 12909, difference: 1,
  });
});
test('previous item tax never becomes a tax override in the catalog or pricing preview', () => {
  const oldPolicy = { ...policyValues(material), taxBps: 2300, version: 4 };
  const draft = draftFromPolicy(oldPolicy);
  assert.equal(Object.hasOwn(draft, 'tax'), false);
  assert.equal(buildPolicyWrite(draft, oldPolicy), undefined);
  const write = buildPolicyWrite({ ...draft, marketing: '5', reason: 'Ajustar marketing' }, oldPolicy);
  assert.equal(write.marketingBps, 500);
  assert.equal(Object.hasOwn(write, 'taxBps'), false);
  assert.equal(catalogPricePreview(oldPolicy, '100').breakdown.tax, 700);
});
test('residual, explicit zero and unknown cost retain separate meanings', () => {
  const legacy = { ...policyValues(material), operationsBps: undefined, version: 2 };
  const residual = draftFromPolicy(legacy);
  assert.equal(residual.operationsMode, 'residual');
  assert.equal(buildPolicyWrite(residual, legacy), undefined);
  const zero = { ...residual, operationsMode: 'target', operations: '0', reason: 'Confirmado' };
  assert.equal(buildPolicyWrite(zero, legacy).operationsBps, 0);
  assert.equal(draftFromPolicy({ ...legacy, operationsBps: 0 }).operationsMode, 'target');
  assert.equal(buildPolicyWrite({ ...residual, reason: 'Cambiar a saldo' }, { ...legacy, operationsBps: 0 }).operationsBps, null);
  const service = { ...material, materials: '0' };
  assert.equal(catalogPricePreview(policyValues(service), '125').suggestedCents, null);
  assert.throws(() => buildPolicyWrite(service,null,true), /replacement cost/);
  assert.equal(buildPolicyWrite({ ...service, confirmedZeroCost: true },null,true).unitEquipmentCostCents, 0);
  assert.equal(buildPolicyWrite(service,null,false).profitBps, 3000);
  assert.throws(() => policyValues({ ...material, marketing:'100' }), /100%/);
});

test('a service saves just its rates and assigns the entire balance after tax to operations', () => {
  const draft = { ...draftFromPolicy(), profit: '25', marketing: '10' };
  const write = buildPolicyWrite(draft, null, false);
  assert.equal(write.expectedVersion, 0);
  assert.equal(write.operationsBps, null);
  assert.equal(Object.hasOwn(write, 'taxBps'), false);
  assert.equal(write.unitEquipmentCostCents + write.unitMaterialsCostCents + write.unitConsumablesCostCents, 0);
  assert.match(write.reason, /25.00%.*10.00%.*remaining balance/);
  assert.deepEqual(buildPolicyWrite(draft, null, false), write);
  assert.deepEqual(catalogPricePreview(write, '195').breakdown, {
    price: 19500, profit: 4875, tax: 1365, marketing: 1950, available: 11310, target: null, difference: null,
  });
  const saved = { ...write, version: 1 };
  assert.equal(buildPolicyWrite(draftFromPolicy(saved), saved, false), undefined);
  const edit = { ...draftFromPolicy(saved), marketing: '12,5', operationsMode: 'target', operations: '50' };
  const change = buildPolicyWrite(edit, saved, false);
  assert.equal(change.expectedVersion, 1);
  assert.equal(change.operationsBps, 5000);
  assert.match(change.reason, /12.50%.*50.00% target/);
  assert.equal(buildPolicyWrite({ ...edit, reason: 'Adjusted targets' }, saved, false).reason, 'Adjusted targets');
  assert.throws(() => buildPolicyWrite({ ...edit, operations: '60' }, saved, false), /100%/);
  assert.throws(() => buildPolicyWrite({ ...draft, marketing: '' }, null, false), /marketing/);
  assert.throws(() => buildPolicyWrite({ ...draft, reason: 'a'.repeat(501) }, null, false), /500/);
});

test('a product still needs cost confirmation and a documented reason', () => {
  const draft = { ...draftFromPolicy(), profit: '25', marketing: '10' };
  assert.throws(() => buildPolicyWrite(draft, null, true), /replacement cost/);
  assert.throws(() => buildPolicyWrite({ ...draft, confirmedZeroCost: true }, null, true), /cost source/);
  assert.throws(() => buildPolicyWrite({ ...draft, equipment: '99' }, null, true), /cost source/);
  assert.equal(buildPolicyWrite({ ...draft, equipment: '99', reason: 'Supplier invoice' }, null, true).unitEquipmentCostCents, 9900);
});

test('legacy service costs are preserved until explicitly removed', () => {
  const previous = { ...policyValues(material), unitEquipmentCostCents: 1800, version: 5 };
  const draft = draftFromPolicy(previous);
  assert.equal(buildPolicyWrite(draft, previous, false), undefined);
  const edit = { ...draft, profit: '28', reason: 'Change profit reserve' };
  assert.equal(buildPolicyWrite(edit, previous, false).unitEquipmentCostCents, 1800);
  assert.equal(buildPolicyWrite(edit, previous, false).unitMaterialsCostCents, 3800);
  assert.throws(() => buildPolicyWrite({ ...edit, equipment: '0' }, previous, false), /existing service costs/);
  assert.throws(() => buildPolicyWrite(edit, null, false), /existing service costs/);
  const withSupplies = { ...previous, unitConsumablesCostCents: 500 };
  assert.throws(() => buildPolicyWrite({ ...draftFromPolicy(withSupplies), marketing: '1' }, withSupplies, false), /supplies/);
  const cleared = { ...draft, equipment: '0', materials: '0', consumables: '0' };
  assert.throws(() => buildPolicyWrite(cleared, previous, false), /Confirm removal/);
  const removed = buildPolicyWrite({ ...cleared, removeServiceCosts: true }, withSupplies, false);
  assert.equal(removed.unitEquipmentCostCents + removed.unitMaterialsCostCents + removed.unitConsumablesCostCents, 0);
  assert.equal(removed.expectedVersion, previous.version);
  assert.match(removed.reason, /Removed previous service costs/);
});

const { outputFiles } = buildSync({
  absWorkingDir: import.meta.dirname, entryPoints: ['../lib/catalog-breakdown.ts'],
  bundle: true, write: false, format: 'esm', platform: 'browser', define: { 'process.env': '{}' },
});
const { catalogBreakdown } = await import('data:text/javascript;base64,' +
  Buffer.from(outputFiles[0].contents).toString('base64'));
const item = { id: 'deep', itemType: 'Servicio', basePrice: 195 };
const approved = { ...policyValues({ ...draftFromPolicy(), profit: '25', marketing: '10' }),
  catalogItemId: item.id, taxBps: 700, version: 1 };

test('the saved summary matches sale reserves and keeps historic service supplies out of new allocations', () => {
  const summary = catalogBreakdown(item, { ...approved, unitConsumablesCostCents: 800 });
  assert.deepEqual(summary.rows.map(row => [row.id, row.bps, row.cents]), [
    ['profit', 2500, 4875], ['tax', 700, 1365], ['marketing', 1000, 1950], ['operations', 5800, 11310],
  ]);
  const product = catalogBreakdown({ ...item, itemType: 'Producto' }, { ...approved,
    unitEquipmentCostCents: 4000, unitMaterialsCostCents: 2000, unitConsumablesCostCents: 1000, operationsBps: 3000 });
  assert.equal(product.rows.find(row=>row.id==='replacement').cents, 7000);
  assert.equal(product.rows.at(-1).cents, 4310);
  assert.equal(product.amounts.difference, -1540);
  assert.equal(product.rows.reduce((sum,row)=>sum + row.cents,0), 19500);
});

test('unknown and BTU prices never reuse a stale catalog amount, while explicit zero is preserved', () => {
  for (const fields of [{ basePrice: null }, { pricingDefinition: { mode:'quote' } }, { serviceDefinition: { bookingCode:'12k_standard' } },
    { pricingRuleKind:'deep_cleaning' }, { pricingDefinition:{ mode:'tiered_btu' } }]) {
    const info = catalogBreakdown({ ...item, ...fields }, approved);
    assert.equal(info.amounts, null);
    assert.equal(info.rows.at(-1).bps, 5800);
    assert.ok(info.rows.every(row=>row.cents === null));
  }
  assert.equal(catalogBreakdown({ ...item, basePrice:0 }, approved).amounts.available, 0);
  for (const fields of [{ taxBps:2300 }, { catalogItemId:'another' }, { unitEquipmentCostCents:undefined }])
    assert.throws(() => catalogBreakdown(item,{ ...approved, ...fields }));
});
