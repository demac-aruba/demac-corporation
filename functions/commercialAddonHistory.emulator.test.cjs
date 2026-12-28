'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Firestore } = require('@google-cloud/firestore');
const { createCommercialWorkspace } = require('./commercialWorkspace');

test('Firestore projects add-on decisions across pages and rechecks the requesting staff profile', async () => {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/, 'Local emulator required');
  const db = new Firestore({ projectId: 'demo-addons-' + randomUUID().slice(0, 8) });
  try {
    const seed = db.batch();
    const role = db.doc('users/operator');
    seed.set(role, { active: true, role: 'office' });
    seed.set(db.doc('users/former'), { active: false, name: 'Sample Operator' });
    const documents = db.collection('commercialWorkspaces/DEMAC/documents');
    for (let i = 0; i < 55; i++) {
      const number = 'EST-' + (100 + i);
      seed.set(documents.doc(number), {
        number, type: 'estimate', createdBy: 'former', date: '2026-12-01', customerName: 'Internal only',
        lines: [{ quantity: 2, guided: { role: 'main', coating: 'budget', upgrade: 'accepted' } }],
      });
    }
    await seed.commit();
    const service = createCommercialWorkspace({ db, getConfig: () => ({ enabled: true }) });
    const read = cursor => service.execute('operator', { action: 'get_addon_history', data: { cursor } });
    const first = await read();
    assert.equal(first.scanned, 50);
    assert.ok(first.nextCursor);
    const last = await read(first.nextCursor);
    assert.equal(last.scanned, 5);
    assert.equal(last.nextCursor, null);
    assert.equal(last.asOf, first.asOf);
    assert.equal(new Set([...first.documents, ...last.documents].map(row => row.number)).size, 55);
    assert.deepEqual(last.documents[0], {
      id: 'EST-150', number: 'EST-150', type: 'estimate', createdBy: 'former', date: '2026-12-01',
      operatorName: 'Sample Operator',
      lines: [{ quantity: 2, guided: { role: 'main', coating: 'budget', upgrade: 'accepted' } }],
    });
    await role.update({ active: false });
    await assert.rejects(read(first.nextCursor), { code: 'permission-denied' });
  } finally {
    await db.terminate();
  }
});
