'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Script } = require('node:vm');
const { reconcileAckGateway, reconcileAckBundle } = require('./whatsapp-reconnect-ack-compat.cjs');
const { prepareSource } = require('./whatsapp-reconnect-source-plan.cjs');

const root = path.join(__dirname, '..');
const gateway = 'whatsappWacliGateway.js';
const bundle = 'whatsappReferenceBundle.js';
const dispatch = 'whatsappReconnectDispatch.js';
const read = (commit, file = gateway) => execFileSync('git', ['show', commit + ':functions/' + file], { cwd: root });
// This main-line commit contains the identical 0f7155ef production gateway.
const legacy = '20a9747eb1a8af3508dd5dce27898c377deaec69';
const base = '8dbf5cb03e5ad39833f7ae6791a5e9ccdf796f1d';
const reviewed = 'dd1b4705fb27522179341ef7fa1fba3b8da54520';
const current = read(legacy);
const original = read(base);
const approved = read(reviewed);

test('October ACK gateway receives the reviewed handler and its dependencies while preserving sibling handlers', () => {
  const prepared = reconcileAckGateway({ current, original, approved });
  assert.ok(reconcileAckGateway({ current: prepared, original, approved }).equals(prepared));
  const live = current.toString('utf8');
  const next = prepared.toString('utf8');
  const reviewed = approved.toString('utf8');
  new Script(next);
  const start = 'exports.wacliOutboundAck =';
  const end = 'exports.appendCommunicationInternalNote =';
  assert.equal(next.slice(next.indexOf(start), next.indexOf(end)), reviewed.slice(reviewed.indexOf(start), reviewed.indexOf(end)));
  assert.equal(next.slice(next.indexOf(end)), live.slice(live.indexOf(end)));
  assert.equal(next.slice(next.indexOf('\n') + 1, next.indexOf('function outboundLockRef(')), live.slice(0, live.indexOf(start)));
  assert.match(next.split('\n')[0], /discardedByDispatch, discardClaim, UNCERTAIN_DELIVERY/);
  assert.doesNotMatch(next, /function authorizeOutboundSend\(/);
});

test('unrecognized live and reviewed ACK bytes fail closed', () => {
  const modified = source => Buffer.concat([source, Buffer.from('\n')]);
  assert.throws(() => reconcileAckGateway({ current: modified(current), original, approved }), /Unresolved deployed source drift/);
  assert.throws(() => reconcileAckGateway({ current, original: modified(original), approved }), /Unrecognized reconnect ACK base/);
  assert.throws(() => reconcileAckGateway({ current, original, approved: modified(approved) }), /Unrecognized reconnect ACK revision/);
});

test('all three bundle helpers reachable from the reviewed ACK already match in the live bundle', () => {
  const liveBundle = read(legacy, bundle);
  const nextBundle = read(reviewed, bundle);
  const before = read(base, bundle);
  const pinned = { current: liveBundle, original: before, approved: nextBundle };
  assert.equal(reconcileAckBundle(pinned), liveBundle);
  const helpers = bytes => {
    const text = bytes.toString();
    return text.slice(text.indexOf('function currentBundlePart('), text.indexOf('async function dependencyReady('));
  };
  assert.equal(helpers(liveBundle), helpers(nextBundle));
  const handler = approved.toString().split('exports.wacliOutboundAck =')[1].split('exports.appendCommunicationInternalNote =')[0];
  assert.match(handler, /currentBundlePart\(current\)/);
  assert.match(handler, /bundleAcknowledgement\(current, messageId\)/);
  assert.match(handler, /bundleFailure\(current\)/);
  assert.doesNotMatch(handler, /dependencyReady/);
  for (const key of ['current', 'original', 'approved']) {
    assert.throws(() => reconcileAckBundle({ ...pinned, [key]: Buffer.concat([pinned[key], Buffer.from('\n')]) }),
      /Unresolved deployed source drift in whatsappReferenceBundle.js/);
  }
});

test('stages the exact live ACK gateway and bundle twice without changing the bundle or extending the exception to Poll', t => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'reconnect-ack-package-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const live = path.join(work, 'running');
  const first = path.join(work, 'first');
  const second = path.join(work, 'second');
  fs.mkdirSync(live);
  fs.writeFileSync(path.join(live, 'package.json'), JSON.stringify({ main: 'index.js' }));
  fs.writeFileSync(path.join(live, 'index.js'), "module.exports = require('./whatsappWacliGateway');\n");
  fs.writeFileSync(path.join(live, gateway), current);
  fs.writeFileSync(path.join(live, bundle), read(legacy, bundle));
  const args = { name: 'wacliOutboundAck', root, base, reviewed };
  assert.deepEqual(prepareSource({ ...args, source: live, candidate: first }), {
    changed: [gateway, dispatch], alreadyApplied: [bundle],
  });
  assert.deepEqual(prepareSource({ ...args, source: first, candidate: second }), {
    changed: [], alreadyApplied: [gateway, bundle, dispatch],
  });
  assert.ok(fs.readFileSync(path.join(second, bundle)).equals(read(legacy, bundle)));
  assert.ok(fs.readFileSync(path.join(second, gateway)).equals(reconcileAckGateway({ current, original, approved })));
  assert.ok(fs.readFileSync(path.join(second, dispatch)).equals(read(reviewed, dispatch)));

  fs.writeFileSync(path.join(live, gateway), approved);
  assert.throws(() => prepareSource({ ...args, name: 'wacliOutboundPoll', source: live, candidate: path.join(work, 'poll') }),
    /Unresolved deployed source drift in whatsappReferenceBundle.js/);
});
