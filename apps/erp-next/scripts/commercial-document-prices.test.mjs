import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSync } from 'esbuild';
import { readDraft, saveDraft, discardDraft } from '../components/commercial/document-drafts.ts';
import { planCommercialDocument } from '../../../functions/commercialDocuments.js';

const browser = buildSync({
  absWorkingDir: import.meta.dirname,
  entryPoints: ['../components/commercial/document-prices.ts'],
  bundle: true, write: false, format: 'esm', platform: 'browser',
});
const { catalogRateCents, priceLine, quotedDiscounts } = await import('data:text/javascript;base64,' +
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

const split = { ...base, itemType: 'Servicio', basePrice: 125, serviceDefinition: { version: 1 } };
const ten = { ...row, discountMode: 'percent', discount: '10' };

test('drafts read legacy amounts and keep percentages isolated from earlier clients', () => {
  const values = new Map();
  const storage = {
    getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
  const old = 'demac.erp.document-draft.v1.invoice.user';
  const legacy = { customerId: 'buyer', propertyId: '', date: '2026-12-21', term: 'Due on delivery',
    manualDueDate: '', notes: '', rows: [{ ...row, catalogItemId: 'split', description: '', discount: '10' }] };
  storage.setItem(old, JSON.stringify(legacy));
  const draft = readDraft(storage, 'user', 'invoice');
  assert.equal(priceLine(split, draft.rows[0]).totalCents, 11500);
  draft.rows[0].discountMode = 'percent';
  saveDraft(storage, 'user', 'invoice', draft);
  assert.equal(storage.getItem(old), null);
  assert.equal(readDraft(storage, 'user', 'estimate'), null);
  assert.equal(readDraft(storage, 'other', 'invoice'), null);
  assert.equal(priceLine(split, readDraft(storage, 'user', 'invoice').rows[0]).totalCents, 11250);
  draft.rows[0].discountMode = 'invalid';
  saveDraft(storage, 'user', 'invoice', draft);
  assert.throws(() => readDraft(storage, 'user', 'invoice'), /could not be read/);
  discardDraft(storage, 'user', 'invoice');
  assert.equal(values.size, 0);
});

test('percentage applies to the full rounded line, amount applies once and old drafts use Afl', () => {
  assert.deepEqual(priceLine(split, ten), { unitCents: 12500, discountCents: 1250, totalCents: 11250 });
  assert.equal(priceLine(split, { ...ten, quantity: '2' }).totalCents, 22500);
  assert.equal(priceLine(split, { ...ten, quantity: '2', discountMode: 'amount' }).totalCents, 24000);
  assert.equal(priceLine(split, { ...row, discount: '10', btu: 'bad hidden value' }).totalCents, 11500);
  assert.equal(priceLine(cable, { ...ten, quantity: '1.004' }).discountCents, 13);
  assert.equal(priceLine(cable, ten).discountCents, 13); // 12.5 cents rounds up
  assert.equal(priceLine(cable, { ...ten, quantity: '2' }).discountCents, 25);
  assert.equal(priceLine(split, { ...ten, discount: '12.50' }).discountCents, 1563);
});

test('percentages validate precision and bounds, withhold unresolved prices and allow zero', () => {
  for (const discount of ['100.01', '-1', '1.001', '1e2', 'Infinity', 'abc']) {
    assert.equal(priceLine(split, { ...ten, discount }).totalCents, null);
  }
  assert.equal(priceLine(split, { ...ten, discount: '100.00' }).totalCents, 0);
  assert.equal(priceLine(split, { ...ten, discount: '0' }).totalCents, 12500);
  assert.equal(priceLine(tier, ten).discountCents, null);
  assert.equal(priceLine(tier, { ...ten, discount: '' }).discountCents, 0);
  assert.equal(priceLine(tier, { ...ten, btu: '18000' }).discountCents, 1750);
});

test('mixed line types reconcile to the reviewed gross and reject missing or mismatched responses', () => {
  const rows = [{ ...ten, catalogItemId: 'split' }, { ...row, catalogItemId: 'sku', discount: '10' }];
  const first = { catalogItemId: 'split', quantity: 1, totalCents: 12500 };
  const second = { catalogItemId: 'sku', quantity: 1, totalCents: 5000, discountCents: 1000 };
  const sent = [{}, { discountCents: 1000 }];
  const quote = { quoteToken: 'review', lines: [first, second] };
  assert.deepEqual(quotedDiscounts(rows, sent, quote), [1250, 1000]);
  const updated = { ...first, totalCents: 11250, discountCents: 1250 };
  assert.deepEqual(quotedDiscounts(rows, [{ discountCents: 1250 }, sent[1]],
    { ...quote, lines: [updated, second] }), [1250, 1000]);
  for (const lines of [[second, first], [first], [updated, second], [{ ...first, quantity: 2 }, second]]) {
    assert.throws(() => quotedDiscounts(rows, sent, { ...quote, lines }), /unconfirmed/);
  }
  assert.throws(() => quotedDiscounts(rows, sent, { ...quote, quoteToken: '' }), /unconfirmed/);
});
