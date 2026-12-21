import assert from 'node:assert/strict';
import test from 'node:test';
import { catalogCapacity } from '../../../functions/appointmentCharges.js';
import { planCommercialDocument } from '../../../functions/commercialDocuments.js';
import { matrixPricingKind } from '../../../functions/servicePricingAuthority.js';
import { needsCapacity, requiresCompanyPrice } from '../lib/catalog-price-mode.ts';

const service = {
  id: 'split', itemType: 'Servicio', name: '12K BTU Split Unit Standard Service - First Floor',
  sku: '12K_STANDARD', basePrice: 125, pricingDefinition: { mode: 'fixed' },
  serviceDefinition: { bookingCode: '12k_btu_split_unit_standard_service_first_floor' },
};

test('ordinary catalog lines never ask for BTU just because a service definition exists', () => {
  for (const mode of ['fixed', 'per_unit', 'quote', undefined]) {
    const item = { ...service, pricingDefinition: { mode } };
    assert.equal(requiresCompanyPrice(item), false);
    assert.equal(needsCapacity(item), false);
  }
  assert.equal(needsCapacity({ itemType: 'Producto', basePrice: 100 }), false);
});

test('generic tariffs and tiers still require BTU, even with a capacity in the name or SKU', () => {
  for (const fields of [
    { pricingDefinition: { mode: 'tiered_btu' } },
    { pricingRuleKind: 'standard_service' },
    { pricingDefinition: { mode: 'fixed', ruleKind: 'standard_installation' } },
    { serviceDefinition: { pricingRuleKind: 'deep_cleaning' } },
    { serviceDefinition: { bookingCode: 'Standard Service' }, bookingCode: '12K_STANDARD' },
    { serviceDefinition: { bookingCode: '48K_STANDARD' }, pricingRuleKind: 'standard_service' },
  ]) {
    const item = { ...service, ...fields };
    assert.equal(catalogCapacity(item), null);
    assert.equal(requiresCompanyPrice(item), Boolean(matrixPricingKind(item)));
    assert.equal(needsCapacity(item), true);
  }
});

test('specific booking codes match the commercial writer across all company tariffs', () => {
  for (const size of [9, 12, 18, 24, 36]) {
    for (const kind of ['standard', 'Stándard service', 'deep-cleaning', 'standard_installation']) {
      const bookingCode = ` ${size}K ${kind} `;
      for (const item of [{ bookingCode }, { serviceDefinition: { bookingCode }, pricingDefinition: { mode: 'tiered_btu' } }]) {
        assert.equal(catalogCapacity(item), size * 1000);
        assert.ok(matrixPricingKind(item));
        assert.equal(requiresCompanyPrice(item), true);
        assert.equal(needsCapacity(item), false);
      }
    }
  }
});

test('without a BTU input the writer quotes fixed services and resolves specific matrix prices', async () => {
  const records = {
    'clients/buyer': { name: 'Test customer' },
    'commercialWorkspaces/DEMAC/itemAccounts/split': { catalogItemId: 'split', accountId: 'labor-split', version: 1 },
    'businessSettings/company-service-pricing-rules': { standardServiceSplit: [{ btu: 12000, price: 135 }] },
  };
  for (const [item, btu, cents] of [
    [service, null, 12500],
    [{ ...service, serviceDefinition: { bookingCode: '12k_standard' } }, 12000, 13500],
  ]) {
    records['services/split'] = item;
    const { result, writes } = await planCommercialDocument({
      action: 'quote_document', actorId: 'test', now: '2026-12-21T16:00:00Z', read: async path => records[path] ?? null,
      data: { customerId: 'buyer', date: '2026-12-21', lines: [{ catalogItemId: 'split', quantity: '1' }] },
    });
    assert.deepEqual(writes, []);
    assert.equal(result.quote.lines[0].btu, btu);
    assert.equal(result.quote.totalCents, cents);
  }
});
