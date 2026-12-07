'use strict';

const assert = require('node:assert/strict');
const { NAMES } = require('./whatsapp-monitor-deploy.cjs');

const project = 'projects/demac-corporation';
const functionsPath = project + '/locations/us-central1/functions/';
const inventoryPath = project + '/locations/-/functions';
const inventoryFields = 'functions(name,buildConfig(entryPoint),labels),nextPageToken,unreachable';
const normalized = name => name.replace(/[-_]/g, '').toLowerCase();
const monitorIds = new Set(NAMES.map(normalized));

// These three functions only read messaging activity. No queue authority is eligible.
// A missing resource and an unreadable resource require different release decisions.
async function discoverAbsentMonitors({ read, operations }) {
  const absent = new Set();
  for (const name of NAMES) {
    const resource = functionsPath + name;
    try {
      const fn = await read(resource + '?fields=name');
      assert.equal(fn.name, resource, name + ': unexpected monitor identity');
    } catch (error) {
      if (error.httpStatus !== 404 || error.rpcStatus !== 'NOT_FOUND') throw error;
      absent.add(name);
    }
  }
  if (!absent.size) return absent;
  assert.equal(absent.size, NAMES.length, 'Partial WhatsApp monitor deployment requires review');

  // Verify every page and region. IDs or entry points with alternative spelling,
  // or a monitor under an unexpected ID, cannot be silently bypassed.
  const found = new Set();
  const observedGateways = new Set();
  const tokens = new Set();
  let token;
  do {
    const query = new URLSearchParams({ pageSize: '1000', fields: inventoryFields });
    if (token) query.set('pageToken', token);
    const page = await read(inventoryPath + '?' + query);
    assert.ok(Array.isArray(page.unreachable ?? []) && !page.unreachable?.length, 'Monitor inventory contains unreachable regions');
    assert.ok(Array.isArray(page.functions ?? []), 'Malformed Cloud Functions inventory');
    for (const fn of page.functions ?? []) {
      const resource = fn.name;
      assert.match(resource, /^projects\/demac-corporation\/locations\/[\w-]+\/functions\/[\w-]+$/, 'Unexpected inventory resource');
      const id = resource.split('/').pop();
      if (resource === functionsPath + 'wacliOutboundPoll' || resource === functionsPath + 'wacliOutboundAck') {
        observedGateways.add(id);
      }
      const entryPoint = fn.buildConfig?.entryPoint || '';
      if (!monitorIds.has(normalized(id)) && !monitorIds.has(normalized(entryPoint)) && fn.labels?.['deployment-codebase'] !== 'messaging-monitor') continue;
      assert.ok(NAMES.includes(id) && resource === functionsPath + id && entryPoint === id, 'Unexpected monitor identity in Cloud Functions inventory');
      assert.ok(!found.has(id), 'Duplicate monitor in Cloud Functions inventory');
      found.add(id);
    }
    token = page.nextPageToken;
    if (token) {
      assert.ok(typeof token === 'string' && !tokens.has(token), 'Invalid monitor inventory page token');
      tokens.add(token);
    }
  } while (token);
  assert.equal(observedGateways.size, 2, 'Inventory does not include both mandatory WhatsApp gateways');
  for (const name of NAMES) {
    assert.equal(found.has(name), !absent.has(name), name + ': monitor inventory and direct lookup disagree');
  }

  for (const operation of await operations()) {
    if (operation.done) continue;
    const target = operation.metadata?.target;
    assert.equal(typeof target, 'string', 'Unidentified Cloud Functions operation in progress');
    const id = target.split('/').pop();
    const entry = operation.metadata?.requestResource?.buildConfig?.entryPoint || '';
    assert.ok(!monitorIds.has(normalized(id)) && !monitorIds.has(normalized(entry)),
      'Monitor deployment operation is in progress');
  }
  return absent;
}

module.exports = { discoverAbsentMonitors, inventoryPath };
