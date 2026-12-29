import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSync } from 'esbuild';

const built = buildSync({
  stdin: { contents: "export * from '../components/commercial/guided-basket'; export * from '../components/commercial/guided-items';",
    resolveDir: import.meta.dirname },
  bundle: true, write: false, format: 'esm', platform: 'browser',
});
const { applyGroups, putGroup, reviewGroups, selection, slotResolver, splitQuantity } = await import(
  'data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].contents).toString('base64'));

const service = (id, name, basePrice) => ({ id, name, basePrice, itemType: 'Servicio', active: true });
const catalog = [
  service('std', 'Standard Split Service 12K - Ground Floor', 125),
  service('deep', 'Split Deep Cleaning 9K–24K', 195),
  { ...service('ac', 'Adina Optima 12K', 699), itemType: 'Producto' },
  service('install1', 'Standard installation 12K - Ground Floor', 225),
  service('install2', 'Standard installation 12K - Second Floor', 250),
  service('coat', 'Workshop Anti-Corrosive coating 12K', 190),
];
const start = { family: 'standard' };
const review = (groups, items = catalog) => reviewGroups(groups, slotResolver(items), [], start);
const first = splitQuantity([], 'standard', 12000, 'ground', 2);

test('a shared catalog ID preserves separate floors and sizes, including manual picks through quantity edits', () => {
  let groups = first;
  for (const [size, floor] of [[12000, 'ground'], [12000, 'second'], [18000, 'roof']]) {
    groups = splitQuantity(groups, 'deep', size, floor, 1);
    const added = groups.at(-1);
    assert.equal(review(groups).problem.group.id, added.id);
    groups = putGroup(groups, { ...added, picks: { ['split' + size]: 'deep' } });
  }
  groups = splitQuantity(groups, 'deep', 12000, 'second', 3);
  const { entries, total, problem } = review(groups);
  assert.equal(problem, undefined);
  assert.equal(total, 122500);
  const rows = applyGroups(start, entries, []);
  assert.deepEqual(rows.map(r => [r.catalogItemId, r.quantity, r.description]), [
    ['std', '2', ''], ['deep', '1', '12K BTU · Ground Floor'],
    ['deep', '3', '12K BTU · Second Floor'], ['deep', '1', '18K BTU · Rooftop'],
  ]);
  assert.equal(new Set(rows.map(r => r.key)).size, 4);
  const less = putGroup(groups, { ...groups[1], qty: 0 });
  assert.deepEqual(less.map(g => g.qty), [2, 3, 1]);
  assert.deepEqual(splitQuantity(less, 'deep', 12000, 'second', 0).map(g => g.qty), [2, 1]);
});

test('same-size AC groups keep separate installation floors, quantities and coating decisions', () => {
  const base = { ...selection({ family: 'sale' }, [], []), sizes: { 12000: 1 }, installation: 'standard', support: 'none' };
  const a = { ...base, id: 'a', location: 'ground', coating: 'accepted', qty: 2 };
  const b = { ...base, id: 'b', location: 'second', coating: 'unwanted' };
  const { entries, problem, total } = review([...first, a, b]);
  assert.equal(problem, undefined);
  assert.equal(total, 342700);
  const rows = applyGroups(start, entries, []);
  assert.deepEqual(rows.map(r => [r.catalogItemId, r.quantity]), [
    ['std', '2'], ['ac', '2'], ['coat', '2'], ['install1', '2'], ['ac', '1'], ['install2', '1'],
  ]);
  assert.notEqual(rows[1].guided.group, rows[4].guided.group);
  assert.equal(rows[1].guided.group, rows[3].guided.group);
  assert.equal(rows[4].guided.group, rows[5].guided.group);
  assert.equal(rows[4].guided.coating, 'unwanted');
  assert.equal(rows[4].guided.location, 'second');
});

test('catalog refresh, a missing rate or the row limit cannot partially apply a selection', () => {
  const prior = Object.freeze({ key: 'old', quantity: '1', catalogItemId: 'other', description: 'Keep', discount: '2', btu: '' });
  const existing = Object.freeze(Array.from({ length: 59 }, (_, i) => ({ ...prior, key: String(i) })));
  const groups = splitQuantity(first, 'deep', 12000, 'ground', 1);
  const ready = putGroup(groups, { ...groups[1], picks: { split12000: 'deep' } });
  const { entries } = review(ready);
  assert.throws(() => applyGroups(start, entries, existing), /60-line/);
  assert.equal(applyGroups(start, entries, existing.slice(1)).length, 60);
  const after = review(ready, catalog.filter(i => i.id !== 'deep'));
  assert.equal(after.total, null);
  assert.throws(() => applyGroups(start, after.entries, [prior]), /catalog/);
  assert.throws(() => applyGroups({ ...start, row: prior }, entries, [prior]), /Review/);
  assert.equal(existing.length, 59);
  assert.equal(existing[0].description, 'Keep');
});

test('capacity found only in a SKU remains visible on otherwise identical service lines', () => {
  const items = [12, 18].map(size => ({ ...service('d' + size, 'Split Deep Cleaning', 195), sku: 'MD-' + size + 'K' }));
  let groups = [];
  for (const size of [12, 18]) {
    groups = splitQuantity(groups, 'deep', size * 1000, 'second', 1);
    groups = putGroup(groups, { ...groups.at(-1), picks: { ['split' + size * 1000]: 'd' + size } });
  }
  const { entries } = review(groups, items);
  assert.deepEqual(applyGroups(start, entries, []).map(r => r.description),
    ['12K BTU · Second Floor', '18K BTU · Second Floor']);
});

test('a single catalog name listing several sizes never hides the chosen size', () => {
  const items = [service('shared', '12K BTU / 24K BTU Split Unit Deep Cleaning - Second Floor', 195)];
  const groups = splitQuantity(splitQuantity([], 'deep', 12000, 'second', 1), 'deep', 24000, 'second', 1);
  const { entries } = review(groups, items);
  assert.deepEqual(applyGroups(start, entries, []).map(r => r.description), ['12K BTU', '24K BTU']);
});
