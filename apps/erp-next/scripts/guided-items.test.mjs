import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSync } from 'esbuild';
const built = buildSync({
  absWorkingDir: import.meta.dirname,
  entryPoints: ['../components/commercial/guided-items.ts'],
  bundle: true, write: false, format: 'esm', platform: 'browser',
});
const { applySelection, kabelgootKit, selection, selectionProblem, resolveSlots, offerSummary, supportTip, splitFloors, installationFloors } = await import(
  'data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].contents).toString('base64'));
const item = (id, name, itemType = 'Servicio') => ({id, name, itemType, active:true, description: 'Catalog description'});
const product = (id, name) => item(id, name, 'Producto');
const catalog = [
  item('s12','12K Split Standard Service Ground Floor'), item('s18','18K Split Standard Service Ground Floor'),
  item('c','Cassette Deep Cleaning'), item('r','Cassette Regular Maintenance'),
  product('a','Adina Optima 12K'), item('i','AC Installation'), product('b','Standard Bracket'),
  product('h','Heavy Duty Brackets'), product('v','Anti-Vibration Rubber Supports'),
  product('p','PVC Risers'), item('t','Workshop Anti-Corrosive Coating 12K'),
];
const start = {family:'sale'};
const sale = { ...selection(start, [], catalog), sizes:{12000:1}, qty:2, support:'standard',
  coating:'accepted', upgrade:'budget', installation:'none' };
const add = (v, rows = [], from = start) => applySelection(from, v, resolveSlots(v, catalog), rows);

test('one action adds mixed sizes, retains IDs, rejects missing locations and respects row limit', () => {
  const v = {...sale, family:'standard', multiple:true, sizes:{12000:2,18000:1}, location:'ground'};
  const rows = add(v);
  assert.deepEqual(rows.map(r => [r.catalogItemId, r.quantity, r.guided]), [['s12','2',undefined],['s18','1',undefined]]);
  assert.throws(() => add({...v,location:'second'}), /catalog/);
  assert.throws(() => add(v,Array(59).fill(rows[0])), /60-line/);
  assert.equal(add({...v,family:'cassette'})[0].catalogItemId,'c');
});
test('one ground floor entry matches a legacy service and competing IDs need an explicit selection', () => {
  assert.deepEqual(splitFloors, ['ground', 'second', 'third', 'roof']);
  assert.deepEqual(installationFloors, [...splitFloors, 'flat_roof']);
  const v = { ...selection({ family:'standard' }, [], []), sizes:{12000:1}, location:'ground' };
  const legacy = item('old', '12K BTU Split Unit Standard Service - First Floor');
  const [line] = applySelection({ family:'standard' }, v, resolveSlots(v, [legacy]), []);
  assert.equal(line.catalogItemId, 'old');
  assert.equal(line.description, 'Catalog description', 'the name already specifies the level');
  const both = [legacy, ...catalog];
  const ambiguous = resolveSlots(v, both);
  assert.deepEqual(ambiguous[0].matches.map(i => i.id), ['old','s12']);
  assert.equal(ambiguous[0].item, undefined);
  assert.match(selectionProblem(v, ambiguous), /catalog/);
  const chosen = resolveSlots({ ...v, picks: { split12000:'old' } }, both);
  assert.equal(chosen[0].item.id, 'old');
});

test('reopening legacy first floor groups preserves notes and location, copies use ground and moved groups lose old floor text', () => {
  const prior = add({ ...sale, installation:'standard', location:'first', picks:{ installation:'i' } });
  const install = prior.find(r => r.catalogItemId === 'i');
  install.description += '\nUse side entrance';
  assert.match(install.description, /First Floor/);
  const edit = { ...start, row:prior[0] };
  const reopened = selection(edit,prior,catalog);
  assert.equal(reopened.location, 'ground');
  const unchanged = add(reopened,prior,edit);
  assert.equal(unchanged[0].guided.location, 'first');
  assert.equal(unchanged.find(r => r.catalogItemId === 'i').description, install.description);
  const moved = add({ ...reopened, location:'second' },prior,edit);
  assert.equal(moved[0].guided.location, 'second');
  const description = moved.find(r => r.catalogItemId === 'i').description;
  assert.match(description, /Second Floor/);
  assert.doesNotMatch(description, /First Floor|Ground Floor/);
  assert.match(description, /Use side entrance/);
  const copy = { ...edit, copy:true };
  const copied = add({ ...selection(copy,prior,catalog), support:'none' },prior,copy);
  assert.equal(copied[prior.length].guided.location, 'ground');
  assert.match(copied.at(-1).description, /Ground Floor/);
  assert.equal(prior[0].guided.location, 'first');
});
test('accepted coating, objections and non-applicable upgrades count once per unit across conversion', () => {
  const rows = add(sale), other = add({...sale, support:'pvc', coating:'already_covered'});
  assert.deepEqual(rows.map(x=>x.catalogItemId), ['a','t','b']);
  assert.deepEqual(other.map(x=>x.catalogItemId), ['a','p']);
  const doc = rows => ({lines:rows.map(r=>({...r,quantity:Number(r.quantity)}))});
  const summary = offerSummary([doc(rows),{...doc(rows),sourceEstimateId:'e'},doc(other)]);
  assert.equal(summary.coating.accepted,2);
  assert.equal(summary.coating.already_covered,2);
  assert.equal(summary.upgrade.budget,2);
  assert.equal(summary.upgrade.not_applicable,2);
  assert.match(supportTip({...sale,sizes:{60000:1}}), /rubber/);
  assert.match(supportTip({...sale,location:'flat_roof'}), /rubber/);
});
test('edit changes the linked support once, copy does not assume consent or carry a discount', () => {
  const rows = add(sale);
  rows[0].discount = '5';
  const edit = { ...start, row:rows[0] };
  const saved = selection(edit,rows,catalog);
  assert.equal(saved.upgrade,'budget');
  const v = {...saved, support:'heavy', picks:{main:'a'}};
  const next = add(v,rows,edit);
  assert.equal(next[0].discount,'5');
  assert.deepEqual(next.map(x=>x.catalogItemId),['a','t','h']);
  assert.equal(next[0].guided.upgrade,'accepted');
  const copy = {...edit,copy:true};
  const dup = selection(copy,rows,catalog);
  assert.equal(dup.coating,'pending');
  assert.equal(dup.support,undefined);
  const combined = add({...dup, support:'none'},rows,copy);
  assert.notEqual(combined[3].guided.group,rows[0].guided.group);
  assert.equal(combined[3].discount,'');
});
test('generic tariffs require manual choice and keep job notes through location and installation changes', () => {
  const v = {...sale,installation:'standard',location:'ground'};
  assert.match(selectionProblem(v,resolveSlots(v,catalog)),/catalog/);
  const rows=add({...v,picks:{installation:'i'}});
  const install=rows.find(r=>r.catalogItemId==='i');
  install.description+='\nMeet at reception';
  const edit={...start,row:rows[0]};
  const revised=add({...selection(edit,rows,catalog),location:'roof',installation:'extended'},rows,edit);
  const text=revised.find(r=>r.catalogItemId==='i').description;
  assert.match(text,/Extended · Rooftop/);
  assert.match(text,/Meet at reception/);
  assert.doesNotMatch(text,/Ground Floor/);
});
test('an explicit floor mismatch cannot become a removal or an accessory, generic products are still usable', () => {
  const v = {...sale, installation:'standard', location:'ground', removal:1};
  const slots = resolveSlots(v, [...catalog, item('x','Removal of Split Unit – Rooftop'),
    product('y','Standard Bracket Rooftop'),item('z','Removal of Split Unit')]);
  assert.deepEqual(slots.find(s=>s.role==='removal').options.map(i=>i.id),['z']);
  assert.equal(slots.find(s=>s.role==='support').item.id,'b');
});
test('never charge a combined catalog item twice in an equipment group', () => {
  const v = {...sale,support:'heavy',conduit:1};
  const slots = resolveSlots(v, [...catalog.filter(i=>i.id!=='h'),product('hd','Heavy Duty Brackets + Kabelgoot')]);
  assert.throws(()=>applySelection(start,v,slots,[]),/different catalog item/);
});

test('piece quantities scale by equipment, preserve old ratios and discounts, and leave brackets 1:1', () => {
  const items = [...catalog, product('ac60', 'AC Unit 60K'), item('i60', 'Standard Installation 60K Rooftop'),
    item('t60', 'Anti Corrosive Coating - 60K BTU (5 Ton) - Workshop')];
  const install = { ...sale, sizes: {60000:1}, support:'rubber', installation:'standard', location:'roof' };
  const select = (v, from = start, rows = []) => applySelection(from, v, resolveSlots(v, items), rows);
  const existing = select(install);
  assert.deepEqual(existing.map(r => [r.catalogItemId, r.quantity]), [['ac60','2'],['t60','2'],['i60','2'],['v','8']]);
  existing[3].discount = '10';
  existing[3].discountMode = 'percent';
  const edit = { ...start, row: existing[0] };
  const reopened = selection(edit, existing, items);
  assert.equal(reopened.piecesPerUnit, 4);
  const updated = select({ ...reopened, qty:3 }, edit, existing);
  assert.deepEqual(updated[3], { ...existing[3], quantity:'12' });
  const legacy = existing.map(r => ({ ...r, quantity:'2' }));
  const openedLegacy = selection(edit, legacy, items);
  assert.equal(openedLegacy.piecesPerUnit, 1);
  assert.deepEqual(select(openedLegacy, edit, legacy), legacy);
  assert.equal(select({ ...install, family:'install', support:'pvc', piecesPerUnit:2 }).at(-1).quantity, '4');
  for (const support of ['standard','heavy']) {
    assert.equal(select({ ...install, support, piecesPerUnit:4 }).at(-1).quantity, '2');
  }
  for (const piecesPerUnit of [0, -1, 1.5, 500]) {
    assert.throws(() => select({ ...install, piecesPerUnit }), /quantity|pieces/);
  }
});

test('a prior 9K sale remains editable while a new copy requires a different size', () => {
  const items = [product('ac9', 'AC Unit 9K')];
  const v = { ...sale, sizes: {9000:1}, support:'none', coating:'not_applicable' };
  const rows = applySelection(start, v, resolveSlots(v, items), []);
  const edit = { ...start, row: rows[0] };
  assert.deepEqual(selection(edit, rows, items).sizes, {9000:1});
  const copy = selection({ ...edit, copy:true }, rows, items);
  assert.deepEqual(copy.sizes, {});
  assert.deepEqual(copy.picks, {});
  assert.equal(selectionProblem(copy, resolveSlots(copy, items)), 'Choose capacity');
});

test('three-meter box guidance only applies to the specific active kit sold in whole units', () => {
  const kit = { ...product('kit','Standard Kabelgoot Kit - 3 m'), inventoryUse:'material',
    inventoryUnit:'unit', sku:'KAB-KIT-3M' };
  const eligible = (items, picks = {}) => kabelgootKit(sale, resolveSlots({ ...sale, conduit:1, picks }, items)
    .find(s => s.role === 'conduit')?.item);
  const other = { ...kit, id:'other', sku:'KAB-OTHER' };
  assert.deepEqual(eligible([kit]), { boxes:0, canApply:false });
  const extended = { ...sale, installation:'extended' };
  assert.deepEqual(kabelgootKit(extended, kit), { boxes:4, canApply:true });
  assert.deepEqual(kabelgootKit({ ...extended, conduit:1 }, kit), { boxes:4, canApply:false });
  assert.equal(kabelgootKit({ ...extended, qty:500 }, kit).canApply, false);
  assert.ok(eligible([kit,other], { conduit:'kit' }));
  for (const items of [[other], [kit,other], [{ ...kit, active:false }], [{ ...kit, inventoryUnit:'m' }],
    [{ ...kit, inventoryUse:'equipment' }], [{ ...kit, itemType:'Servicio' }]]) assert.ok(!eligible(items));
});
