import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { ReferenceDb } from '../../../functions/test-support/referenceDb.cjs';
import { gateway } from '../../../functions/test-support/wacliGateway.cjs';

// Exercise the installed functions without starting an HTTP listener or wacli.
const source = readFileSync(new URL('../deploy/server-v2.mjs', import.meta.url), 'utf8');
function load(names, context) {
  for (const name of names) {
    const start = source.indexOf('async function ' + name + '(');
    const end = source.indexOf('\n}', start);
    assert.ok(start >= 0 && end > start, name);
    runInNewContext(source.slice(start, end + 2), context);
  }
  return context;
}

const payload = { queueId: 'fixture', claimToken: 'test-claim', sent: true, messageId: 'fixture-message' };
function inbox(ack, reply) {
  const raw = JSON.stringify(ack);
  const calls = [];
  const removed = [];
  const context = load(['postFirebaseJson', 'flushOutboundAcks'], {
    path, AbortSignal, BRIDGE_TOKEN: 'fixture', OUTBOUND_ACK_DIR: '/fixture', OUTBOUND_ACK_URL: 'ack',
    lastOutboundAckAt: null, lastOutboundError: null,
    fs: {
      mkdir: async () => {},
      readdir: async () => removed.length ? [] : ['ack.json'],
      readFile: async () => raw,
      unlink: async file => { removed.push(file); },
    },
    fetch: async (url, request) => {
      assert.equal(url, 'ack');
      assert.equal(request.method, 'POST');
      assert.equal(request.body, raw);
      calls.push(request.body);
      return reply(JSON.parse(request.body), calls.length);
    },
  });
  return { context, calls, removed, flush: context.flushOutboundAcks };
}

test('truncated, negative and mismatched receipts preserve the exact ACK for the next cycle', async () => {
  for (const invalid of [
    () => new Response('{"ok":true,"sent":'),
    () => new Response(null, { status: 204 }),
    () => Response.json({ ok: true, sent: true }, { status: 503 }),
    () => ({ ok: true, json: async () => { throw new Error('body timeout'); } }),
    ...[null, {}, { ok: true }, { ok: false, sent: true }, { ok: true, sent: false },
      { ok: true, alreadyAcknowledged: true }, { ok: true, alreadyAcknowledged: true, messageId: ' ' },
      { ok: true, alreadyAcknowledged: true, messageId: 'prior', sent: false },
    ].map(value => () => Response.json(value)),
  ]) {
    const f = inbox(payload, (_, n) => n === 1 ? invalid() : Response.json({ ok: true, sent: true, alreadyAcknowledged: true }));
    await assert.rejects(f.flush());
    assert.equal(f.context.lastOutboundAckAt, null);
    assert.deepEqual(f.removed, []);
    await f.flush();
    await f.flush();
    assert.deepEqual(f.calls, [JSON.stringify(payload), JSON.stringify(payload)]);
    assert.deepEqual(f.removed, ['/fixture/ack.json']);
    assert.ok(f.context.lastOutboundAckAt);
  }
});

test('gateway accepts late, duplicate, already sent and negative provider acknowledgements', async () => {
  for (const [sent, fields] of [
    [true, {}], [false, {}], [true, { status: 'sent' }],
    [false, { dispatchProtocol: 1, sendAuthorizedClaimToken: payload.claimToken }],
    [true, { status: 'cancelled', cancellationReason: 'before-whatsapp-reconnection', suppressedClaimToken: payload.claimToken }],
  ]) {
    for (const loseFirstReply of [false, true]) {
      const db = new ReferenceDb({
        'whatsappOutboundQueue/fixture': {
          status: 'processing', claimToken: payload.claimToken, provider: 'wacli', to: 'synthetic@g.us', ...fields,
        },
      });
      const { call } = gateway(db);
      const f = inbox({ ...payload, sent }, async (ack, n) => {
        const response = await call('wacliOutboundAck', ack);
        assert.equal(response.statusCode, 200);
        if (loseFirstReply && n === 1) return new Response('{"ok":');
        if (n === 2) assert.equal(response.body.alreadyAcknowledged, true);
        return Response.json(response.body);
      });
      if (loseFirstReply) {
        await assert.rejects(f.flush(), /did not confirm/);
        assert.deepEqual(f.removed, []);
      }
      await f.flush();
      assert.equal(f.calls.length, loseFirstReply ? 2 : 1);
      assert.deepEqual(f.removed, ['/fixture/ack.json']);
    }
  }
});

test('the legacy positive receipt cannot acknowledge a failed physical send', async () => {
  const f = inbox({ ...payload, sent: false }, () => Response.json({ ok: true, alreadyAcknowledged: true, messageId: 'previous' }));
  await assert.rejects(f.flush(), /did not confirm/);
  assert.deepEqual(f.removed, []);
});

test('all attachment commands bound their delegate to 90s with a 5s reply margin, text retains its own budget', async () => {
  const removed = [];
  const { sendItem } = load(['sendItem'], {
    SEND_TIMEOUT_MS: 60000, downloadOutboundMedia: async () => 'source',
    ensureVoiceOgg: async () => 'voice.ogg', fs: { unlink: async file => { removed.push(file); } },
  });
  for (const kind of ['voice', 'sticker', 'image', 'video', 'audio', 'document', null]) {
    let count = 0;
    const result = await sendItem({ to: 'fixture', text: 'demo', media: kind && { kind } }, async (args, deadline) => {
      count++;
      const subcommand = !kind ? 'text' : ['voice', 'sticker'].includes(kind) ? kind : 'file';
      assert.deepEqual([...args.slice(0, 4)], ['--timeout', kind ? '90s' : '60s', 'send', subcommand]);
      assert.equal(deadline, kind ? 95000 : 65000);
      return 'accepted';
    });
    assert.equal(count, 1);
    assert.equal(result, 'accepted');
  }
  assert.equal(removed.filter(file => file === 'source').length, 6);
  assert.equal(removed.filter(file => file === 'voice.ogg').length, 1);
});
