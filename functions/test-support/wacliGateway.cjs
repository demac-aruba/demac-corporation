const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const path = require('node:path');
const { response } = require('./referenceDb.cjs');
function gateway(db, { env = { GCLOUD_PROJECT: 'demo-references' }, firestore, logger = firestore ? console : { info() {}, warn() {}, error() {} }, resolveProjectId = async () => 'demo-references' } = {}) {
  const filename = path.join(__dirname, '..', 'whatsappWacliGateway.js');
  const localRequire = createRequire(filename);
  const exported = {};
  const mocks = {
    'firebase-admin/firestore': firestore ? { ...firestore, getFirestore: () => db } : { getFirestore: () => db, FieldValue: { serverTimestamp: () => new Date().toISOString(), increment: n => n }, Timestamp: { fromMillis: ms => ({ toMillis: () => ms }) } },
    'firebase-admin/storage': { getStorage: () => ({ bucket: () => ({ storage: { getProjectId: resolveProjectId }, file: () => ({ download: async () => [Buffer.from('private-reference')] }) }) }) },
    'firebase-functions/logger': logger,
    'firebase-functions/params': { defineSecret: () => ({ value: () => 'synthetic-bridge-token' }) },
    'firebase-functions/v2/firestore': { onDocumentCreated: (_options, fn) => fn },
    'firebase-functions/v2/https': { onRequest: (_options, fn) => fn },
  };
  // Execute the CommonJS wrapper in this realm. Firestore validates prototypes of
  // objects passed to transactions and intentionally rejects foreign-realm objects.
  const compile = vm.compileFunction(fs.readFileSync(filename, 'utf8'),
    ['require', 'exports', 'module', 'process', '__filename', '__dirname'], { filename });
  compile(name => mocks[name] || localRequire(name), exported, { exports: exported }, { env }, filename, path.dirname(filename));
  async function call(name, body = {}, query = {}, authorization = 'Bearer synthetic-bridge-token') {
    const res = response();
    await exported[name]({ method: name === 'wacliBookingReferenceMedia' ? 'GET' : 'POST', body, query, get: key => key === 'authorization' ? authorization : '' }, res);
    assert.notEqual(res.statusCode, 500, JSON.stringify(res.body));
    return res;
  }
  return { call, poll: async () => (await call('wacliOutboundPoll')).body.command,
    ack: async (command, sent = true) => call('wacliOutboundAck', { queueId: command.queueId, claimToken: command.claimToken, sent, messageId: sent ? `msg-${command.claimToken}` : '', error: 'Synthetic temporary error' }) };
}
module.exports = { gateway };
