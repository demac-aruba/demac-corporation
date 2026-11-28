'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { TransactionalFirestore } = require('../functions/test-support/transactionalFirestore');

const serviceDate = '2026-10-13';
const fixedTime = new Date('2026-10-12T12:00:00Z');
const context = { channel: 'whatsapp', requestKey: 'synthetic-customer-offer' };
const actor = { source: 'demac-customer-agent', id: 'synthetic-customer-agent' };

function seed() {
  const documents = {
    'clients/customer': { id: 'customer', name: 'Synthetic customer', active: true },
    'properties/site': { id: 'site', clientId: 'customer', address: 'Synthetic Santa Cruz', operationalZone: 'Santa Cruz' },
    'businessSettings/business-calendar': { closedWeekdays: [0] },
    'staffProfiles/replacement': { id: 'replacement', name: 'Synthetic replacement', active: true, availability: 'Disponible', canDriveVan: true },
  };
  for (let i = 1; i <= 3; i++) {
    documents['vans/VAN-' + i] = { id: 'VAN-' + i, name: 'Van ' + i, active: true,
      status: 'Disponible', responsibleStaffId: 'driver' + i, crewRevision: 1 };
    documents['staffProfiles/driver' + i] = { id: 'driver' + i, name: 'Synthetic driver ' + i,
      active: true, availability: 'Disponible', canDriveVan: true };
  }
  return documents;
}

function request(presetId, quantity, requestedTime) {
  return { customerId: 'customer', propertyId: 'site', workLines: [{ id: 'work-1', presetId, quantity }],
    constraints: { requestedDate: serviceDate, requestedTime } };
}

function mutate(db, vanId, kind) {
  const key = 'vans/' + vanId;
  const van = db.read(key);
  if (kind === 'reassign') db.write(key, { ...van, responsibleStaffId: 'replacement', crewRevision: 2 });
  if (kind === 'deactivate') db.write(key, { ...van, active: false });
  if (kind === 'unavailable') db.write(key, { ...van, status: 'Sin personal' });
}

// Compare returned values and writes, retaining all business fields, IDs and timestamps.
// providerVersion is release metadata. Everything else must match.
function withoutProviderVersion(value) {
  if (Array.isArray(value)) return value.map(withoutProviderVersion);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'providerVersion')
    .map(([key, child]) => [key, withoutProviderVersion(child)]));
}

function runtime(dir) {
  return {
    createAuthority: require(path.join(dir, 'bookingAuthorityFirestore.js')).createBookingAuthority,
    createProvider: require(path.join(dir, 'bookingAuthoritySchedulingProvider.js')).createSchedulingProvider,
  };
}

async function scenario(runtime, bookingRequest, change, moment) {
  const db = new TransactionalFirestore(seed());
  const provider = runtime.createProvider({ db });
  let selectedVan;
  const revalidate = provider.revalidateSelection.bind(provider);
  provider.revalidateSelection = async input => {
    const result = await revalidate(input);
    if (moment === 'after-revalidation') mutate(db, selectedVan, change);
    return result;
  };
  const authority = runtime.createAuthority({ db, availabilityProvider: provider, clock: () => fixedTime,
    serverTimestamp: () => 'SYNTHETIC_SERVER_TIME' });
  const offer = await authority.checkAvailability({ request: bookingRequest, context, actor });
  const output = { offer };
  const option = offer.options[0];
  if (option) {
    assert.notEqual(option.workloadSupport, true);
    selectedVan = option.assignments[0].vanId;
    if (moment === 'before-confirm') mutate(db, selectedVan, change);
    const commit = { offerId: offer.offer.id, offerVersion: offer.offer.version, optionId: option.id,
      idempotencyKey: 'synthetic-customer-confirmation', context, actor };
    try {
      output.confirm = await authority.createAppointment(commit);
      output.replay = await authority.createAppointment(commit);
      assert.ok(output.confirm.success && output.replay.replayed);
    } catch (error) {
      if (!error.code || error.code.startsWith('ERR_')) throw error;
      output.rejection = { code: error.code, details: error.details || {} };
    }
  }
  output.documents = Array.from(db.store).sort(([a],[b]) => a.localeCompare(b));
  return output;
}

async function main() {
  const roots = process.argv.slice(2);
  assert.equal(roots.length, 2, 'Pass the baseline and candidate Functions package directories');
  const runtimes = roots.map(dir => runtime(path.resolve(dir)));
  let comparisons = 0, confirmed = 0, unavailable = 0, changed = 0;
  const compare = async (bookingRequest, change = 'none', moment = '') => {
    const [before, after] = await Promise.all(runtimes.map(instance => scenario(instance, bookingRequest, change, moment)));
    const label = [bookingRequest.workLines[0].presetId, bookingRequest.workLines[0].quantity,
      bookingRequest.constraints.requestedTime, change, moment].join(' ');
    try { assert.deepEqual(withoutProviderVersion(after), withoutProviderVersion(before)); }
    catch (error) { console.error('Customer booking parity mismatch:', label); throw error; }
    if (change === 'none' && before.offer.available) assert.ok(before.confirm?.success, label);
    if (before.confirm) confirmed++;
    if (!before.offer.available) unavailable++;
    if (change !== 'none') { assert.ok(before.offer.available, label); changed++; }
    comparisons++;
  };
  for (const preset of ['standard_service', 'deep_cleaning']) {
    for (const quantity of [1, 2, 5, 7, 8, 11]) {
      for (const time of ['08:30', '13:30', '15:30']) await compare(request(preset, quantity, time));
    }
  }
  for (const change of ['reassign','deactivate','unavailable']) {
    for (const moment of ['before-confirm', 'after-revalidation']) await compare(request('standard_service',1,'08:30'), change, moment);
  }
  assert.ok(confirmed > 0);
  console.log('CUSTOMER_BOOKING_PARITY_PASS', JSON.stringify({ comparisons, confirmed, unavailable, changed }));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
