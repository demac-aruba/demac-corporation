'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');

// The October booking-reference production audit verified the ACK service against
// 0f7155ef. Its shared gateway predates changes deployed separately to Poll.
const legacy = '48c93a8457b16582076267ce289fd1f34e75aef1041eabeb975460b51e0fc65e';
const base = 'ea3a4a4308c5f0da11acf40af4cd1326c62a031e2503fec71d2f0dd11bda2ef3';
const reviewed = '8f0d72c16e9d1819b93d6b88a2de1e7455476133ae565d8b24177a50f2079628';
const candidate = '3241a317df9510972e47cbfe3ba61ff0f4f63d44ed6c31730d5805301a84b5f6';
const ackStart = 'exports.wacliOutboundAck = onRequest(';
const ackEnd = 'exports.appendCommunicationInternalNote = onDocumentCreated(';
const ackImports = "const { discardedByDispatch, discardClaim, UNCERTAIN_DELIVERY } = require('./whatsappReconnectDispatch');\n";
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function reconcileAckGateway({ current, original, approved }) {
  assert.equal(hash(original), base, 'Unrecognized reconnect ACK base');
  assert.equal(hash(approved), reviewed, 'Unrecognized reconnect ACK revision');
  const liveHash = hash(current);
  if (liveHash === candidate) return current;
  assert.equal(liveHash, legacy, 'Unresolved deployed source drift in whatsappWacliGateway.js for wacliOutboundAck');

  const live = current.toString('utf8');
  const before = original.toString('utf8');
  const after = approved.toString('utf8');
  const handler = source => source.slice(source.indexOf(ackStart), source.indexOf(ackEnd));
  assert.equal(handler(live), handler(before), 'Existing ACK differs from the reviewed starting point');
  const lockHelper = after.slice(after.indexOf('function outboundLockRef(record) {'), after.indexOf('async function authorizeOutboundSend('));
  const result = Buffer.from(ackImports + live.slice(0, live.indexOf(ackStart)) +
    lockHelper + handler(after) + live.slice(live.indexOf(ackEnd)));
  assert.equal(hash(result), candidate, 'ACK compatibility candidate verification failed');
  return result;
}

module.exports = { reconcileAckGateway };
