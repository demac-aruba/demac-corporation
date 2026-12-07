import assert from 'node:assert/strict';
import test from 'node:test';
import type { AuthPrincipal } from '../lib/security';
import type { LiveConversation } from '../lib/browser-communications';

test('operator intent survives a delayed Firestore read, a claim and a media upload across reconnection', async t => {
  for (const key of ['API_KEY', 'PROJECT_ID', 'STORAGE_BUCKET', 'AUTH_DOMAIN', 'MESSAGING_SENDER_ID', 'APP_ID']) {
    process.env['NEXT_PUBLIC_FIREBASE_' + key] = 'demo-send-origin';
  }
  process.env.NEXT_PUBLIC_ISOLATED_PREVIEW = 'false';
  const session = { uid: 'office', email: 'fixture@example.invalid', idToken: 'synthetic', refreshToken: 'unused',
    expiresAt: Date.now() + 3600_000 };
  Object.defineProperty(globalThis, 'window', { configurable: true,
    value: { sessionStorage: { getItem: () => JSON.stringify(session) } } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });

  const { startWhatsAppSend, claimConversation, queueWhatsAppMedia, queueWhatsAppText } = await import('../lib/browser-communications');
  const conversation = { id: 'demo-chat', chatJid: 'demo@s.whatsapp.net' } as LiveConversation;
  const operator: AuthPrincipal = { userId: 'office', displayName: 'Fixture', role: 'office_operator', active: true, capabilities: new Set() };
  const cutoff = Date.parse('2026-12-07T09:00:00-04:00');
  let now = 100;
  let latency = 2000;
  let readTime: string | undefined = new Date(cutoff + 1000).toISOString();
  const events: string[] = [];
  const origins: number[] = [];
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer synthetic');
    const url = new URL(String(input));
    if (url.pathname.endsWith('/documents:batchGet')) {
      events.push('read');
      now += latency;
      const { documents, mask } = JSON.parse(String(init?.body));
      assert.deepEqual(mask.fieldPaths, ['id']);
      assert.match(documents[0], /\/communicationConversations\/demo-chat$/);
      return Response.json([{ found: { name: documents[0] }, readTime }]);
    }
    if (url.pathname.endsWith('/wacliOutboundMediaUpload')) {
      events.push('upload');
      now += 60_000;
      return Response.json({ url: 'https://example.invalid/synthetic', fileName: 'test.png' });
    }
    assert.equal(init?.method, 'PATCH');
    const { fields } = JSON.parse(String(init?.body));
    if (url.pathname.includes('/whatsappOutboundQueue/')) {
      events.push('queue');
      origins.push(Number(fields.sourceOccurredAtMs.integerValue));
      assert.equal(fields.createdAt.timestampValue, new Date(origins.at(-1)!).toISOString());
    } else {
      assert.match(url.pathname, /\/communicationConversations\/demo-chat$/);
      events.push('claim');
      now += 400;
    }
    return Response.json({ name: url.pathname, fields });
  });

  const oldIntent = await startWhatsAppSend(conversation.id, now);
  assert.equal(oldIntent, cutoff - 1000);
  await claimConversation(conversation.id, operator);
  await queueWhatsAppMedia(conversation, new File(['test'], 'test.png', { type: 'image/png' }), '', operator, 'wacli', oldIntent);
  assert.deepEqual(events, ['read', 'claim', 'upload', 'queue']);
  assert.deepEqual(origins, [cutoff - 1000]);

  latency = 5.2;
  const newIntent = await startWhatsAppSend(conversation.id, now);
  assert.equal(newIntent, cutoff + 994);
  await queueWhatsAppText(conversation, 'fresh', operator, 'wacli', newIntent);
  assert.deepEqual(origins, [cutoff - 1000, cutoff + 994]);

  for (readTime of [undefined, 'invalid-time']) {
    await assert.rejects(startWhatsAppSend(conversation.id, now), /confirm the server time/);
  }
  readTime = new Date(cutoff).toISOString();
  for (const startedAt of [NaN, Infinity, now + 60_000]) {
    await assert.rejects(startWhatsAppSend(conversation.id, startedAt), /verify when/);
  }
  assert.equal(origins.length, 2);
});
