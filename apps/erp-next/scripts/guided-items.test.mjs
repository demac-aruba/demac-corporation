import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSync } from 'esbuild';
const built = buildSync({
  absWorkingDir: import.meta.dirname,
  entryPoints: ['../components/commercial/guided-items.ts'],
  bundle: true, write: false, format: 'esm', platform: 'browser',
});
const { applySelection, selection, selectionProblem, resolveSlots, offerSummary, supportTip } = await import(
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
  assert.throws(() => add({...v,location:'first'}), /catalog/);
  assert.throws(() => add(v,Array(59).fill(rows[0])), /60-line/);
  assert.equal(add({...v,family:'cassette'})[0].catalogItemId,'c');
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
