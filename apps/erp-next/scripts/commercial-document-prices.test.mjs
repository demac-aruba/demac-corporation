import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSync } from 'esbuild';
import { planCommercialDocument } from '../../../functions/commercialDocuments.js';

const browser = buildSync({
  absWorkingDir: import.meta.dirname,
  entryPoints: ['../components/commercial/document-prices.ts'],
  bundle: true, write: false, format: 'esm', platform: 'browser',
});
const { catalogRateCents, priceLine } = await import('data:text/javascript;base64,' +
  Buffer.from(browser.outputFiles[0].contents).toString('base64'));
const base = { id: 'sku', active: true, name: 'Product', itemType: 'Producto', basePrice: 699 };
const row = { quantity: '1', btu: '', discount: '' };
const cable = { ...base, inventoryUnit: 'm', inventoryUse: 'material', basePrice: 1.25 };
const tier = { ...base, itemType: 'Servicio', pricingDefinition: { mode: 'tiered_btu', tiers: [
  { maxBtu: 12000, amount: 120 }, { minBtu: 12001, amount: 175 },
] } };

test('inline amounts agree with read-only commercial quotes and round milli-units once', async () => {
  for (const [item, quantity, btu] of [[base, '2'], [cable, '1.004'], [tier, '1.5', '12000'], [tier, '1', '12001']]) {
    const records = {
      'clients/buyer': { name: 'Test customer' },
      'commercialWorkspaces/DEMAC/itemAccounts/sku': { catalogItemId: 'sku', accountId: 'parts-sales', version: 1 },
      'services/sku': item,
    };
    const { result, writes } = await planCommercialDocument({
      action: 'quote_document', actorId: 'test', now: '2026-12-21T16:00:00Z', read: async path => records[path] ?? null,
      data: { customerId: 'buyer', date: '2026-12-21', lines: [{ catalogItemId: 'sku', quantity, btu }] },
    });
    assert.deepEqual(writes, []);
    const { unitCents, totalCents } = result.quote.lines[0];
    assert.deepEqual(priceLine(item, { ...row, quantity, btu }), { unitCents, discountCents: 0, totalCents });
  }
});

test('missing prices never become free or override company tariffs', () => {
  assert.equal(catalogRateCents({ ...base, basePrice: 0 }), 0);
  assert.equal(catalogRateCents(tier), null);
  for (const fields of [{ basePrice: null }, { active: false }, { bookingCode: '12K Standard Installation' },
    { pricingDefinition: { mode: 'quote' } }, { serviceDefinition: { pricingRuleKind: 'deep_cleaning' } },
    { pricingDefinition: { mode: 'tiered_btu', tiers: [{ amount: 1 }, { amount: 2 }] } }]) {
    assert.equal(catalogRateCents({ ...base, ...fields }, '12000'), null);
  }
});

test('line discount applies once and invalid quantities or discounts leave amounts pending', () => {
  assert.equal(priceLine(base, { ...row, quantity: '2', discount: '10.50' }).totalCents, 138750);
  assert.equal(priceLine(cable, { ...row, quantity: '1.0001' }).totalCents, null);
  for (const change of [{ quantity: '0' }, { quantity: '1.5' }, { discount: '700' }, { discount: '-1' }])
    assert.equal(priceLine(base, { ...row, ...change }).totalCents, null);
});
