'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { test } = require('node:test');
const { Script } = require('node:vm');
const { reconcileAckGateway } = require('./whatsapp-reconnect-ack-compat.cjs');

const root = path.join(__dirname, '..');
const read = commit => execFileSync('git', ['show', commit + ':functions/whatsappWacliGateway.js'], { cwd: root });
// This main-line commit contains the identical 0f7155ef production gateway.
const current = read('20a9747eb1a8af3508dd5dce27898c377deaec69');
const original = read('8dbf5cb03e5ad39833f7ae6791a5e9ccdf796f1d');
const approved = read('dd1b4705fb27522179341ef7fa1fba3b8da54520');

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
