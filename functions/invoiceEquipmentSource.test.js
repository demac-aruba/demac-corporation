'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { invoiceEquipmentSources } = require('./invoiceEquipmentSource');

const group = '03a645e0-0f1b-49ee-93d2-d8171de7b86b';
const unit = { id: 'unit', kind: 'product', inventoryUse: 'equipment', quantity: 1, btu: 12000,
  guided: { group, role: 'main', capacity: 12000, installation: 'standard', coating: 'pending' } };
const install = { id: 'new', kind: 'service', quantity: 1, btu: 12000,
  label: 'Standard Installation', guided: { group, role: 'installation' } };
const standalone = { ...install, id: 'existing', guided: {
  group: '92c00fa3-9bf7-478e-99c0-154abeef2a89', role: 'main', capacity: 12000, installation: 'standard',
} };

test('dispatch suggestions distinguish identical installations using saved groups, not relative position', () => {
  const invoice = { lines: [install, { id: 'bracket', kind: 'product', guided: { group, role: 'support' } },
    standalone, unit, { ...install, id: 'manual', guided: undefined }] };
  const original = structuredClone(invoice);
  const expected = new Map([['new', 'demac'], ['existing', 'customer']]);
  assert.deepEqual(invoiceEquipmentSources(invoice), expected);
  assert.deepEqual(invoice, original);
  assert.deepEqual(invoiceEquipmentSources({ lines: invoice.lines.reverse() }), expected);
});

test('guided extended, multi-unit and different capacities stay independent', () => {
  const lines = [{ ...unit, quantity: 2 }, { ...install, quantity: 2 },
    { ...standalone, btu: 18000, guided: { ...standalone.guided, capacity: 18000, installation: 'extended' } }];
  assert.deepEqual(invoiceEquipmentSources({ lines }), new Map([['new', 'demac'], ['existing', 'customer']]));
});

test('credits leave the affected equipment source for review, without reassigning it to another installation', () => {
  for (const lineId of ['new', 'unit']) {
    const adjustments = [{ type: 'credit_note', lines: [{ lineId, amountCents: 1 }] }];
    assert.deepEqual(invoiceEquipmentSources({ lines: [unit, install, standalone], adjustments }),
      new Map([['existing', 'customer']]));
  }
});

test('manual lines, orphaned or conflicting groups and non-equipment products make no suggestion', () => {
  for (const lines of [
    [install], [unit], [{ ...standalone, guided: undefined }], [unit, { ...install, quantity: 2 }],
    [unit, { ...install, btu: 18000 }], [{ ...unit, inventoryUse: 'material' }, install],
    [unit, install, { ...install, id: 'another' }], [unit, install, { ...unit, id: 'duplicate' }],
    [unit, install, { ...standalone, id: install.id }],
    [{ ...standalone, guided: { ...standalone.guided, installation: 'none' } }],
  ]) assert.equal(invoiceEquipmentSources({ lines }).size, 0);
});
