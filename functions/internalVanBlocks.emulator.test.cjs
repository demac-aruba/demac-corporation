'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { beforeEach, after, test } = require('node:test');
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { createBookingAuthority } = require('./bookingAuthorityFirestore');
const { createSchedulingProvider } = require('./bookingAuthoritySchedulingProvider');
const { createOfficeBookingAuthorityFacade } = require('./officeBookingAuthorityFacade');
const { supportCapacityLock } = require('./bookingAdhocSupport');
const { seedRecords } = require('./test-support/manualMoveSynthetic.cjs');

const project = 'demo-demac-charges';
const host = process.env.FIRESTORE_EMULATOR_HOST;
if (process.env.GCLOUD_PROJECT !== project || !/^127\.0\.0\.1:\d+$/.test(host || '') || process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  throw new Error('Run this suite against the isolated demo-demac-charges loopback emulator without credentials.');
}
const app = initializeApp({projectId: project}, 'internal-block-contention');
const db = getFirestore(app);
const date = '2027-02-08'; // Monday on the injected booking clock.
const vanId = 'VAN-2';
const actor = {id: 'demo-office', source: 'office-scheduling'};
const context = {channel: 'office', requiredPrimaryVanId: vanId};
const booking = createBookingAuthority({db, availabilityProvider: createSchedulingProvider({db}), clock: () => new Date(date + 'T12:00:00Z')});
const office = createOfficeBookingAuthorityFacade({db, verifyIdToken: async uid => ({uid})});

function call(action, data, uid = actor.id) {
  return office.handle({method: 'POST', headers: {authorization: 'Bearer ' + uid}, body: {action, data}});
}

function block() {
  return {blockId: randomUUID(), date, vanId, start: '13:30', count: 2, reason: 'Uso interno'};
}

function check(time = '14:30') {
  return booking.checkAvailability({
    request: {customerId: 'DEMO-CUSTOMER', propertyId: 'DEMO-PROPERTY',
      workLines: [{id: 'line-1', presetId: 'standard_service', serviceId: 'SYNTHETIC-SERVICE', quantity: 1}],
      constraints: {requestedDate: date, requestedTime: time}},
    actor, context,
  });
}

function reserve(offer) {
  const option = offer.options.find(o => o.time === '14:30' && o.assignments[0].vanId === vanId);
  assert.ok(option, JSON.stringify(offer));
  return booking.createAppointment({offerId: offer.offer.id, offerVersion: offer.offer.version,
    optionId: option.id, idempotencyKey: randomUUID(), actor, context});
}

async function list() {
  const response = await call('list_internal_blocks', {start: date, end: date});
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.blocks.map(b => b.slot).sort();
}

async function lock(time) {
  return (await db.collection('bookingCapacityLocks').doc(supportCapacityLock(date, vanId, time).id).get()).data();
}

beforeEach(async () => {
  const response = await fetch('http://' + host + '/emulator/v1/projects/' + project + '/databases/(default)/documents', {method: 'DELETE'});
  assert.equal(response.ok, true);
  const batch = db.batch();
  for (const [path, value] of Object.entries(seedRecords(date))) batch.set(db.doc(path), value);
  await batch.commit();
});
after(async () => { await db.terminate(); await deleteApp(app); });

test('the public office action and normal booking contend for the same canonical lock without a partially saved block', async () => {
  const data = block();
  const offer = await check();
  const [internal, customer] = await Promise.allSettled([call('create_internal_block', data), reserve(offer)]);
  assert.equal(internal.status, 'fulfilled');
  const internalWon = internal.value.status === 200;
  assert.notEqual(internalWon, customer.status === 'fulfilled', JSON.stringify([internal,customer]));

  const target = await lock('14:30');
  assert.equal(target.active, true);
  if (internalWon) {
    assert.ok(['slot_conflict', 'availability_changed'].includes(customer.reason.code), String(customer.reason));
    assert.equal(target.blockId, data.blockId);
    assert.equal((await lock('13:30')).blockId, data.blockId);
    assert.deepEqual(await list(), ['13:30', '14:30']);
    assert.equal((await db.collection('appointments').where('primaryVanId','==',vanId).get()).size, 0);
  } else {
    assert.ok([400,409].includes(internal.value.status), JSON.stringify(internal.value.body));
    assert.ok(target.appointmentId);
    assert.equal(await lock('13:30'), undefined);
    assert.deepEqual(await list(), []);
    assert.equal((await db.collection('appointments').where('primaryVanId','==',vanId).get()).size, 1);
  }
});

test('a released internal spot can be booked; delayed release cannot affect its new owner', async () => {
  const data = block();
  assert.equal((await call('create_internal_block', data, 'demo-technician')).status, 403);
  assert.deepEqual(await list(), []);
  const created = await call('create_internal_block', data);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.deepEqual(await list(), ['13:30', '14:30']);
  const blockedOffer = await check();
  assert.equal(blockedOffer.options.some(o => o.time === '14:30' && o.assignments[0].vanId === vanId), false);
  const release = () => call('release_internal_block', {blockId: data.blockId});
  assert.equal((await release()).status, 200);
  await reserve(await check());
  const customer = await lock('14:30');
  assert.ok(customer.appointmentId);
  assert.equal((await release()).status, 200);
  assert.deepEqual(await list(), []);
  assert.deepEqual(await lock('14:30'), customer);
  const overlap = await call('create_internal_block', block());
  assert.ok([400,409].includes(overlap.status), JSON.stringify(overlap));
  assert.deepEqual(await list(), []);
  assert.notEqual((await lock('13:30'))?.active, true);
  assert.deepEqual(await lock('14:30'), customer);
});
