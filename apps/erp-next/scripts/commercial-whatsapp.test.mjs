import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';

const app = buildSync({
  absWorkingDir: import.meta.dirname, bundle: true, platform: 'browser', format: 'esm', write: false,
  stdin: { resolveDir: import.meta.dirname, contents: `
    export * from '../components/commercial/document-whatsapp';
    export { encodeFirestoreFields, decodeFirestoreFields } from '../lib/firebase/firestore-rest';
    export { startWhatsAppSend } from '../lib/browser-communications';` },
  define: { 'process.env': JSON.stringify(Object.fromEntries(
    ['API_KEY', 'PROJECT_ID', 'STORAGE_BUCKET', 'AUTH_DOMAIN', 'MESSAGING_SENDER_ID', 'APP_ID']
      .map(k => ['NEXT_PUBLIC_FIREBASE_' + k, 'demo-only']))) },
});
const { canShareDocument, loadDocumentRecipient, queueDocumentPdf, startWhatsAppSend, encodeFirestoreFields, decodeFirestoreFields } =
  await import('data:text/javascript;base64,' + Buffer.from(app.outputFiles[0].contents).toString('base64'));

function setup(t) {
  const principal = { active: true, userId: 'office', displayName: 'Fixture', role: 'office_operator',
    capabilities: new Set(['communications.reply']) };
  const session = { uid: 'office', email: 'office@example.invalid', idToken: 'fixture', refreshToken: 'unused',
    expiresAt: Date.now() + 3600_000 };
  const cmd = { requestId: crypto.randomUUID(), customerId: 'client', recipient: '+2975550000', principal,
    file: new File(['%PDF-1.4\nfixture'], 'DEMAC-fixture.pdf', { type: 'application/pdf' }),
    caption: 'Your invoice', startedAt: 100, recheckCopy: async () => {} };
  const customer = { active: true, whatsapp: '555-0000', phone: '555-0001' };
  const records = { 'clients/client': customer };
  const state = { now: 110, uploads: 0, writes: 0, readTime: '2026-01-01T01:00:00Z' };
  Object.defineProperty(globalThis, 'window', { configurable: true,
    value: { sessionStorage: { getItem: () => JSON.stringify(session) } } });
  t.after(() => Reflect.deleteProperty(globalThis, 'window'));
  t.mock.method(performance, 'now', () => state.now);
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = new URL(input);
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer fixture');
    if (url.pathname.endsWith('/wacliOutboundMediaUpload')) {
      assert.equal(init.method, 'POST');
      assert.equal(new Headers(init.headers).get('Content-Type'), 'application/pdf');
      assert.equal(init.body, cmd.file);
      state.uploads++;
      state.afterUpload?.();
      return Response.json({ url: 'https://example.invalid/document.pdf' });
    }
    assert.equal(url.hostname, 'firestore.googleapis.com');
    if (url.pathname.endsWith('/documents:batchGet')) {
      const { documents, mask } = JSON.parse(init.body);
      assert.deepEqual(mask.fieldPaths, ['id']);
      assert.match(documents[0], /\/(clients\/client|communicationConversations\/chat)$/);
      return Response.json([{ found: { name: documents[0] }, readTime: state.readTime }]);
    }
    const path = decodeURIComponent(url.pathname.split('/documents/')[1]);
    if (init.method === 'PATCH') {
      assert.equal(path, 'whatsappOutboundQueue/wa-commercial-' + cmd.requestId);
      assert.equal(url.searchParams.get('currentDocument.exists'), 'false');
      if (records[path]) return new Response(null, { status: 409 });
      state.writes++;
      const { fields } = JSON.parse(init.body);
      records[path] = decodeFirestoreFields(fields);
      if (state.loseAck) throw new TypeError('Connection interrupted');
      return Response.json({ name: url.pathname, fields });
    }
    const masks = url.searchParams.getAll('mask.fieldPaths');
    assert.ok(masks.length > 0 && !masks.includes('recentMessages') && !masks.includes('media.url'));
    if (state.hideReceipt && state.writes && path.startsWith('whatsappOutboundQueue/')) throw new TypeError('Offline');
    return records[path] ? Response.json({ name: path, fields: encodeFirestoreFields(records[path]) })
      : new Response(null, { status: 404 });
  });
  return { principal, cmd, customer, state, records, session, receipt: () => records['whatsappOutboundQueue/wa-commercial-' + cmd.requestId] };
}

test('only active operators with reply permission can share, and the CRM number must be unambiguous', async t => {
  const { principal, customer, state, session } = setup(t);
  for (const role of ['office_operator', 'operations', 'super_admin']) assert.ok(canShareDocument({ ...principal, role }));
  for (const changes of [{ role: 'finance' }, { role: 'sales' }, { active: false }, { capabilities: new Set() }]) {
    await assert.rejects(loadDocumentRecipient('client', { ...principal, ...changes }), /permission/);
  }
  assert.equal(await loadDocumentRecipient('client', principal), '+2975550000');
  customer.whatsapp = '+1 (202) 555-0100';
  assert.equal(await loadDocumentRecipient('client', principal), '+12025550100');
  for (const number of ['12025550100@g.us', '5550000 ext. 1', '+5550000', '297555', '000000000']) {
    customer.whatsapp = number;
    await assert.rejects(loadDocumentRecipient('client', principal), /number/);
  }
  customer.whatsapp = '';
  customer.phoneCountry = 'US';
  await assert.rejects(loadDocumentRecipient('client', principal), /number/);
  customer.phoneCountry = 'AW';
  assert.equal(await loadDocumentRecipient('client', principal), '+2975550001');
  customer.active = false;
  await assert.rejects(loadDocumentRecipient('client', principal), /active/);
  session.uid = 'changed';
  await assert.rejects(loadDocumentRecipient('client', principal), /session/);
  assert.equal(state.uploads, 0);
});

test('first contact queues a PDF with original intent time and no chat claim, repeated confirmation is idempotent', async t => {
  const { cmd, state, receipt, records } = setup(t);
  state.afterUpload = () => { state.now += 60_000; };
  await queueDocumentPdf(cmd);
  assert.equal(receipt().sourceOccurredAtMs, Date.parse(state.readTime) - 10);
  assert.equal(receipt().type, 'document');
  assert.equal(receipt().media.mimeType, 'application/pdf');
  assert.equal(receipt().media.fileName, cmd.file.name);
  assert.equal(receipt().createdByUserId, cmd.principal.userId);
  assert.equal(receipt().to, '2975550000');
  assert.equal(receipt().conversationId, '2975550000@s.whatsapp.net');
  assert.equal(receipt().status, 'queued');
  assert.equal(receipt().text, cmd.caption);
  await queueDocumentPdf(cmd);
  assert.deepEqual([state.uploads, state.writes, Object.keys(records).length], [1, 1, 2]);
  assert.equal(await startWhatsAppSend('chat', 100), Date.parse(state.readTime) - 60010);
});

test('invalid attachment, transport, time, conflicting chat and changed number all block before upload', async t => {
  const { cmd, records, state } = setup(t);
  await assert.rejects(queueDocumentPdf({ ...cmd, file: new File(['fake'], 'fake.pdf', { type: 'application/pdf' }) }), /PDF/);
  await assert.rejects(queueDocumentPdf({ ...cmd, recipient: '+2975550001' }), /changed/);
  await assert.rejects(queueDocumentPdf({ ...cmd, startedAt: 200 }), /verify/);
  for (const [key, value] of [
    ['businessSettings/communications', { whatsappProvider: 'meta' }],
    ['businessSettings/whatsapp', { transactionalOutboundEnabled: false }],
    ['businessSettings/whatsapp', { transactionalProvider: 'meta' }],
    ['communicationConversations/2975550000@s.whatsapp.net', { customerId: 'different' }],
    ['communicationConversations/2975550000@s.whatsapp.net', { ownerUserId: 'another-operator' }],
  ]) {
    records[key] = value;
    await assert.rejects(queueDocumentPdf(cmd), /settings|conversation/);
    delete records[key];
  }
  assert.deepEqual([state.uploads, state.writes], [0, 0]);
});

test('recipient and operator are rechecked after upload before creating a command', async t => {
  const { cmd, customer, session, state, records } = setup(t);
  const chat = records['communicationConversations/2975550000@s.whatsapp.net'] = { ownerUserId: cmd.principal.userId };
  state.afterUpload = () => { chat.ownerUserId = 'other'; };
  await assert.rejects(queueDocumentPdf(cmd), /assigned/);
  chat.ownerUserId = cmd.principal.userId;
  state.afterUpload = () => { customer.whatsapp = '5550002'; };
  await assert.rejects(queueDocumentPdf(cmd), /changed/);
  customer.whatsapp = '5550000';
  state.afterUpload = () => { session.uid = 'replacement'; };
  await assert.rejects(queueDocumentPdf(cmd), /session/);
  assert.deepEqual([state.uploads, state.writes], [3, 0]);
});

test('a lost response is recovered by ID without sending twice, including after an outage', async t => {
  const { cmd, state, receipt } = setup(t);
  state.loseAck = true;
  state.hideReceipt = true;
  await assert.rejects(queueDocumentPdf(cmd), /unknown/);
  state.hideReceipt = false;
  await queueDocumentPdf(cmd);
  await assert.rejects(queueDocumentPdf({ ...cmd, caption: 'Different document' }), /previous/);
  receipt().status = 'cancelled';
  await assert.rejects(queueDocumentPdf(cmd), /previous/);
  assert.deepEqual([state.uploads, state.writes], [1, 1]);
});

test('concurrent confirmations and a dropped response produce one create-only command', async t => {
  const { cmd, state } = setup(t);
  state.loseAck = true;
  await Promise.all([queueDocumentPdf(cmd), queueDocumentPdf(cmd)]);
  assert.equal(state.writes, 1);
});

test('checking the exact receipt distinguishes queuing from a gateway acknowledgement without sending again', async t => {
  const { cmd, state, receipt, records } = setup(t);
  const tracker = await queueDocumentPdf(cmd);
  assert.equal(tracker.initial, 'queued');
  assert.equal(await tracker.check(), 'queued');
  receipt().status = 'processing';
  assert.equal(await tracker.check(), 'processing');
  receipt().status = 'sent';
  assert.equal(await tracker.check(), 'unknown');
  receipt().lastAcknowledgedSent = true;
  receipt().messageId = 'ack';
  assert.equal(await tracker.check(), 'sent');
  assert.equal((await queueDocumentPdf(cmd)).initial, 'sent');
  delete records['whatsappOutboundQueue/wa-commercial-' + cmd.requestId];
  assert.equal(await tracker.check(), 'unknown');
  assert.deepEqual([state.uploads, state.writes], [1, 1]);
});

test('gateway failure, reconnection suppression and unconfirmed sends are not reported as successful', async t => {
  const { cmd, state, receipt, session } = setup(t);
  const tracker = await queueDocumentPdf(cmd);
  receipt().status = 'failed';
  assert.equal(await tracker.check(), 'failed');
  receipt().status = 'cancelled';
  receipt().cancellationReason = 'before-whatsapp-reconnection';
  assert.equal(await tracker.check(), 'cancelled');
  receipt().cancellationReason = 'whatsapp-delivery-unconfirmed';
  assert.equal(await tracker.check(), 'unknown');
  receipt().lateTransportAck = { sent: true };
  assert.equal(await tracker.check(), 'sent');
  receipt().clientId = 'another-customer';
  await assert.rejects(tracker.check(), /previous/);
  session.uid = 'another-operator';
  await assert.rejects(tracker.check(), /session/);
  assert.deepEqual([state.uploads, state.writes], [1, 1]);
});

test('timing out while the PDF uploads stops a late command before commit', async t => {
  const { cmd, state } = setup(t);
  const controller = new AbortController();
  state.afterUpload = () => controller.abort(Error('timeout'));
  await assert.rejects(queueDocumentPdf(cmd, controller.signal), /timeout/);
  assert.deepEqual([state.uploads, state.writes], [1, 0]);
});

test('validation overlaps independent reads but holds upload and enqueue until each copy check passes', async t => {
  const { cmd, state, receipt } = setup(t);
  const stages = [];
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const checked = [];
  cmd.onStage = stage => stages.push(stage);
  cmd.recheckCopy = async () => {
    checked.push(state.uploads);
    await (checked.length === 1 ? first : second).promise;
  };
  const pending = queueDocumentPdf(cmd);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(checked, [0]);
  assert.ok(fetch.mock.calls.some(({ arguments: [url] }) => String(url).includes('businessSettings/whatsapp')));
  assert.deepEqual([state.uploads, state.writes], [0, 0]);
  first.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(checked, [0, 1]);
  assert.deepEqual(stages, ['uploading', 'verifying']);
  assert.deepEqual([state.uploads, state.writes], [1, 0]);
  second.resolve();
  assert.equal((await pending).initial, 'queued');
  assert.deepEqual(stages, ['uploading', 'verifying', 'queueing']);
  assert.equal(receipt().status, 'queued');
  assert.equal(state.writes, 1);
});

test('a document changed before upload never leaves the browser', async t => {
  const { cmd, state } = setup(t);
  cmd.recheckCopy = async () => { throw Error('The document changed.'); };
  await assert.rejects(queueDocumentPdf(cmd), /document changed/);
  assert.deepEqual([state.uploads, state.writes], [0, 0]);
});

test('a revision made during PDF upload prevents queuing the older copy', async t => {
  const { cmd, state } = setup(t);
  let checks = 0;
  cmd.recheckCopy = async () => {
    if (++checks === 1) return assert.equal(state.uploads, 0);
    assert.equal(state.uploads, 1);
    throw Error('The document changed.');
  };
  await assert.rejects(queueDocumentPdf(cmd), /document changed/);
  assert.equal(checks, 2);
  assert.deepEqual([state.uploads, state.writes], [1, 0]);
});
