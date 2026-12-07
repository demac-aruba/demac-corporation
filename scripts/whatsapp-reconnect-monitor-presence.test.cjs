'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { discoverAbsentMonitors, inventoryPath } = require('./whatsapp-reconnect-monitor-presence.cjs');
const { targets } = require('./whatsapp-reconnect-source-plan.cjs');

const prefix = 'projects/demac-corporation/locations/us-central1/functions/';
const names = ['whatsappMessagingMonitor', 'whatsappMessagingMonitorTick', 'whatsappMessagingObserveOrder'];
const missing = Object.assign(new Error('Cloud Function is absent'), { httpStatus: 404, rpcStatus: 'NOT_FOUND' });
const fn = name => ({ name: prefix + name, buildConfig: { entryPoint: name } });
const gateways = ['wacliOutboundPoll', 'wacliOutboundAck'].map(fn);

function inspect({ lookup = {}, pages = [{ functions: gateways }], running = [] } = {}) {
  const visited = { direct: [], pages: [], operations: 0 };
  async function read(resource) {
    const [path, query] = resource.split('?');
    const params = new URLSearchParams(query);
    if (path === inventoryPath) {
      assert.ok(params.get('fields').includes('unreachable'));
      const page = pages[visited.pages.length];
      visited.pages.push(params.get('pageToken'));
      if (page instanceof Error) throw page;
      return page;
    }
    const name = path.slice(prefix.length);
    assert.ok(names.includes(name) && path === prefix + name);
    assert.equal(params.get('fields'), 'name');
    visited.direct.push(name);
    const item = lookup[name] || missing;
    if (item instanceof Error) throw item;
    return item;
  }
  async function operations() { visited.operations++; return running; }
  return { result: discoverAbsentMonitors({ read, operations }), visited };
}

test('absence is limited to the three isolated monitor functions', async () => {
  const optional = Object.keys(targets).filter(name => targets[name].root === 'whatsappMonitor.js');
  const { result, visited } = inspect();
  assert.deepEqual([...await result], names);
  assert.deepEqual(visited.direct, optional);
  assert.equal(visited.operations, 1);
});

test('all deployed monitors follow mandatory source inspection without additional permission', async () => {
  const { result, visited } = inspect({ lookup: Object.fromEntries(names.map(name => [name, fn(name)])) });
  assert.deepEqual([...await result], []);
  assert.deepEqual(visited.pages, []);
  assert.equal(visited.operations, 0);
});

test('partial monitor deployments must be reviewed', async () => {
  await assert.rejects(inspect({ lookup: { [names[1]]: fn(names[1]) } }).result, /Partial WhatsApp monitor deployment/);
});

test('fully paginated inventory is required', async () => {
  const { result, visited } = inspect({ pages: [
    { functions: [gateways[0]], nextPageToken: 'next/+?page' }, { functions: [gateways[1]] },
  ] });
  assert.deepEqual([...await result], names);
  assert.deepEqual(visited.pages, [null, 'next/+?page']);
});

test('permission failures, ambiguous 404s, transient errors and inventory failures block', async () => {
  for (const [httpStatus, rpcStatus] of [[403, 'PERMISSION_DENIED'], [404, 'PERMISSION_DENIED'], [503, 'UNAVAILABLE'], [404, undefined]]) {
    const error = Object.assign(new Error('Cloud lookup failed'), { httpStatus, rpcStatus });
    await assert.rejects(inspect({ lookup: { [names[0]]: error } }).result, error);
  }
  await assert.rejects(inspect({ pages: [new Error('IAM denied')] }).result, /IAM denied/);
  await assert.rejects(inspect({ pages: [{ functions: gateways, unreachable: ['us-east1'] }] }).result, /unreachable/);
  await assert.rejects(inspect({ pages: [{ functions: gateways, nextPageToken: 'loop' }, { nextPageToken: 'loop' }] }).result, /page token/);
  await assert.rejects(inspect({ pages: [{ functions: [gateways[0]] }] }).result, /both mandatory/);
});

test('disagreement and alternate monitor IDs, entrypoints or regions cannot mask a live function', async () => {
  await assert.rejects(inspect({ pages: [{ functions: [...gateways, fn(names[1])] }] }).result, /disagree/);
  const alternate = [
    { ...fn('different'), buildConfig: { entryPoint: names[0] } },
    fn('whatsapp-messaging-monitor'), fn('whatsappmessagingmonitortick'),
    { ...fn('different'), labels: { 'deployment-codebase': 'messaging-monitor' } },
    { ...fn(names[1]), name: (prefix + names[1]).replace('us-central1', 'us-east1') },
  ];
  for (const unexpected of alternate) {
    await assert.rejects(inspect({ pages: [{ functions: [...gateways, unexpected] }] }).result, /Unexpected monitor identity/);
  }
});

test('concurrent monitor creation and unidentified operations block a negative result', async () => {
  await assert.rejects(inspect({ running: [{ metadata: { target: prefix + names[0] } }] }).result, /in progress/);
  await assert.rejects(inspect({ running: [{ metadata: {} }] }).result, /Unidentified/);
  assert.deepEqual([...await inspect({ running: [
    { done: true, metadata: { target: prefix + names[0] } },
    { metadata: { target: prefix + 'unrelated' } },
  ] }).result], names);
});
