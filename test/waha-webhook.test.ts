import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { makeWahaWebhook } from '../src/waha-webhook.js';

const secret = 'fixture-secret';
const timestamp = Math.floor(Date.now() / 1000);
const options = { session: 'default', accountId: 'waha:default', senderId: '12345@lid', secret, acceptedAt: timestamp * 1000 };
const event = {
  event: 'message',
  session: options.session,
  payload: {
    id: 'fixture-message',
    timestamp,
    from: options.senderId,
    fromMe: false,
    hasMedia: false,
    body: 'Встреча с Асаном',
    _data: { type: 'chat', isForwarded: false },
  },
};

function signed(payload: string) {
  return {
    method: 'POST' as const,
    url: '/webhooks/waha',
    headers: {
      'content-type': 'application/json',
      'x-webhook-hmac': createHmac('sha512', secret).update(payload).digest('hex'),
    },
    payload,
  };
}

test('verifies original bytes and acknowledges after the scoped event reaches the inbox', async (t) => {
  const received = Promise.withResolvers<ChannelEvent>();
  const committed = Promise.withResolvers<void>();
  const app = makeWahaWebhook({ ...options, enqueue: async (message) => {
    received.resolve(message);
    await committed.promise;
  } });
  t.after(() => app.close());
  const payload = signed(JSON.stringify(event, null, 2));
  assert.equal((await app.inject('/healthz')).statusCode, 200);
  assert.equal((await app.inject({ ...payload, payload: `${payload.payload}\n` })).statusCode, 401);
  const malformed = signed('{malformed');
  assert.equal((await app.inject({ ...malformed, headers: { 'content-type': 'application/json' } })).statusCode, 401);
  assert.equal((await app.inject(malformed)).statusCode, 204);

  let acknowledged = false;
  const delivery = app.inject(payload).then((response) => {
    acknowledged = true;
    return response;
  });
  try {
    const message = await Promise.race([received.promise, delivery.then(() => null)]);
    assert.deepEqual(message, {
      provider: 'whatsapp',
      accountId: options.accountId,
      eventId: event.payload.id,
      receivedAt: new Date(timestamp * 1000).toISOString(),
      chatId: options.senderId,
      senderId: options.senderId,
      provenance: 'direct',
      input: { kind: 'text', text: event.payload.body },
    });
    assert.equal(acknowledged, false);
  } finally {
    committed.resolve();
  }
  assert.equal((await delivery).statusCode, 204);
});

test('acknowledges unsupported authenticated content without putting it in the inbox', async (t) => {
  const deliveries: ChannelEvent[] = [];
  const app = makeWahaWebhook({ ...options, enqueue: async (message) => { deliveries.push(message); } });
  t.after(() => app.close());
  for (const input of [
    { ...event, session: 'other' },
    { ...event, event: 'message.any' },
    { ...event, payload: { ...event.payload, from: '123456@lid' } },
    { ...event, payload: { ...event.payload, from: '12345@g.us' } },
    { ...event, payload: { ...event.payload, fromMe: true } },
    { ...event, payload: { ...event.payload, hasMedia: true } },
    { ...event, payload: { ...event.payload, timestamp: timestamp - 1 } },
    { ...event, payload: { ...event.payload, timestamp: timestamp + 181 } },
  ]) {
    assert.equal((await app.inject(signed(JSON.stringify(input)))).statusCode, 204);
  }
  assert.deepEqual(deliveries, []);
});

test('drops an expired signed message even within the configured sandbox period', async (t) => {
  const app = makeWahaWebhook({ ...options, acceptedAt: (timestamp - 1800) * 1000,
    enqueue: async () => assert.fail('Expired message reached the inbox') });
  t.after(() => app.close());
  const expired = { ...event, payload: { ...event.payload, timestamp: timestamp - 901 } };
  assert.equal((await app.inject(signed(JSON.stringify(expired)))).statusCode, 204);
});

test('preserves untrusted provenance for quoted, forwarded and unknown-provenance text', async (t) => {
  const deliveries: ChannelEvent[] = [];
  const app = makeWahaWebhook({ ...options, enqueue: async (message) => { deliveries.push(message); } });
  t.after(() => app.close());
  for (const payload of [
    { ...event.payload, replyTo: { id: 'quoted' } },
    { ...event.payload, isForwarded: true },
    { ...event.payload, _data: { ...event.payload._data, forwardingScore: 1 } },
    { ...event.payload, _data: null },
  ]) {
    assert.equal((await app.inject(signed(JSON.stringify({ ...event, payload })))).statusCode, 204);
  }
  assert.deepEqual(deliveries.map(({ provenance }) => provenance), ['forwarded', 'forwarded', 'forwarded', 'forwarded']);
});

test('returns a redacted temporary failure when enqueue fails', async (t) => {
  const app = makeWahaWebhook({ ...options, enqueue: async () => { throw new Error('private database details'); } });
  t.after(() => app.close());
  const response = await app.inject(signed(JSON.stringify(event)));
  assert.equal(response.statusCode, 503);
  assert.equal(response.body, '');
});

test('GOWS webhook selection keeps the signature, identity, and current-time inbox boundaries', async (t) => {
  const deliveries: ChannelEvent[] = [];
  const app = makeWahaWebhook({ ...options, engine: 'GOWS', enqueue: async (message) => { deliveries.push(message); } });
  t.after(() => app.close());
  const payload = { ...event.payload, id: `false_${options.senderId}_GOWS`,
    _data: { Info: { Chat: options.senderId, ID: 'GOWS', IsFromMe: false, IsGroup: false,
      Timestamp: new Date(timestamp * 1000).toISOString() }, Message: { conversation: event.payload.body } } };
  const signedEvent = signed(JSON.stringify({ ...event, payload }));
  assert.equal((await app.inject({ ...signedEvent, headers: { 'content-type': 'application/json' } })).statusCode, 401);
  for (const patch of [{ from: '54321@lid' }, { timestamp: timestamp - 1 }, { timestamp: timestamp + 181 }]) {
    assert.equal((await app.inject(signed(JSON.stringify({ ...event, payload: { ...payload, ...patch } })))).statusCode, 204);
  }
  assert.equal(deliveries.length, 0);
  assert.equal((await app.inject(signedEvent)).statusCode, 204);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]?.accountId, options.accountId);
  assert.equal(deliveries[0]?.provenance, 'direct');
});
