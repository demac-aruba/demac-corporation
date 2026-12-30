import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSync } from 'esbuild';

const built = buildSync({
  stdin: { contents: "export * from '../lib/invoice-visit-allocation';", resolveDir: import.meta.dirname },
  bundle: true, write: false, format: 'esm', platform: 'browser',
});
const { invoiceEquipmentRows, invoiceSplitPreview, invoiceSupportIds, invoiceWorkDescription, invoiceTechnicianInstructions, matchesInvoiceAllocation } =
  await import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].contents).toString('base64'));

const support = { vanId: 'b', starts: ['09:30', '10:30'] };
const install = { label: '12K installation · Ground Floor', quantity: 1, durationMinutesPerUnit: 120 };
const lines = [{ ...install, id: 'first' }, { ...install, id: 'second' }];
const materials = ['1 × AC', '2 × bracket', '2 × kit', '1 × coating', '2 × removal'];

test('repeat services render as a quantity without merging the authority lines or adding material workload', () => {
  assert.equal(invoiceWorkDescription(lines), '2 × 12K installation · Ground Floor');
  assert.deepEqual(invoiceTechnicianInstructions('INV-TEST', { lines, materials }).split('\n'), ['Invoice: INV-TEST', ...materials]);
  assert.deepEqual(invoiceSplitPreview({ lines, materials }, support), [
    'Primary · 1 × 12K installation · Ground Floor',
    'Support · 1 × 12K installation · Ground Floor',
  ]);
  assert.deepEqual(lines.map(line => [line.id, line.quantity]), [['first', 1], ['second', 1]]);
  const mixed = [install, { ...install, label: '18K installation · Rooftop', durationMinutesPerUnit: 180 }];
  assert.deepEqual(invoiceSplitPreview({ lines: mixed, materials: [] },
    { starts: ['08:30', '09:30', '10:30'] }), [
    'Primary · 1 × 12K installation · Ground Floor', 'Support · 1 × 18K installation · Rooftop',
  ]);
});

test('only complete, distinct, authority-issued slot IDs on the selected support van are eligible', () => {
  const slots = support.starts.map((time, i) => ({ id: 'choice' + i, vanId: 'b', time, slots: 1 }));
  assert.deepEqual(invoiceSupportIds(support, [{ ...slots[0], id: 'wrong', vanId: 'c' }, ...slots]), ['choice0', 'choice1']);
  assert.equal(invoiceSupportIds(support, slots.slice(1)), null);
  assert.equal(invoiceSupportIds(support, [slots[0], { ...slots[1], id: slots[0].id }]), null);
});

test('two spots cannot cover four unless both matching vans are validated together', () => {
  const a = { role: 'primary', vanId: 'a', slots: 2, time: '09:30' };
  const b = { role: 'support', vanId: 'b', slots: 2, time: '09:30' };
  const fits = (assignments, helper) => matchesInvoiceAllocation({ time: '09:30', assignments }, 4, helper);
  assert.equal(fits([a]), false);
  assert.equal(fits([{ ...a, slots: 4 }]), true);
  assert.equal(fits([a, b]), false);
  assert.equal(fits([a, b], support), true);
  assert.equal(fits([a, { ...b, vanId: 'c' }], support), false);
  assert.equal(fits([{ ...a, slots: 3 }, { ...b, slots: 1 }], support), false);
  assert.equal(fits([a, { ...b, time: '10:30' }], support), false);
  assert.equal(fits([{ ...a, slots: 4 }], support), false);
});

test('each installation belongs to the selected van even with a shared invoice line', () => {
  const installation = { ...install, installation: true, id: 'line' };
  const two = invoiceEquipmentRows({ workToken: 'a', lines: [{ ...installation, quantity: 2 }] },
    { ...support, vanName: 'Van 1' }, 'Van 3');
  assert.deepEqual(two.map(row => [row.van, row.unit, row.source]), [['Van 3',1,undefined],['Van 1',2,undefined]]);
  assert.notEqual(two[0].key, two[1].key);
  const mixed = invoiceEquipmentRows({ workToken: 'b', lines: [
    { ...installation, equipmentSource: 'demac' },
    { ...installation, id: 'second', label: '18K installation', equipmentSource: 'customer' },
  ] }, { ...support, vanName: 'Van 4' }, 'Van 1');
  assert.deepEqual(mixed.map(row => [row.van, row.label, row.source]),
    [['Van 1', install.label, 'demac'], ['Van 4', '18K installation', 'customer']]);
  assert.notEqual(two[0].key, mixed[0].key);
});
