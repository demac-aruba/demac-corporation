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
  assert.throws(() => buildPolicyWrite(service,null,true), /costo de reposición/);
  assert.equal(buildPolicyWrite({ ...service, confirmedZeroCost: true },null,true).unitEquipmentCostCents, 0);
  assert.equal(buildPolicyWrite(service,null,false).profitBps, 3000);
  assert.throws(() => policyValues({ ...material, marketing:'100' }), /100 %/);
});
