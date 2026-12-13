import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import type { ChannelEvent } from '../src/channels.js';
import { whatsappCloudAccountId } from '../src/config.js';
import { Inbox } from '../src/inbox.js';
import { makeHttp } from '../src/webhook.js';

const phoneNumberId = '106540352242922';
const cloud = { accountId: whatsappCloudAccountId(phoneNumberId), phoneNumberId,
  appSecret: 'f0e1d2c3b4a5968778695a4b3c2d1e0f', verifyToken: 'verify-token-0123456789' };
const telegram = { accountId: 'brain-test', secret: 'webhook_test' };

function body(messages: unknown[], statuses: unknown[] = []): Buffer {
  return Buffer.from(JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: '1', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { display_phone_number: '15550783881', phone_number_id: phoneNumberId },
    contacts: [{ profile: { name: 'Synthetic' }, wa_id: '77011234512', user_id: 'KZ.5551234' }],
    ...(messages.length ? { messages } : {}), ...(statuses.length ? { statuses } : {}),
  } }] }] }));
}
const text = (id: string, value = 'Синтетическое сообщение') =>
  ({ from: '77011234512', from_user_id: 'KZ.5551234', id, timestamp: '1796000000', type: 'text', text: { body: value } });
const signed = (raw: Buffer, secret = cloud.appSecret) =>
  ({ 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}` });

test('flag off: the WhatsApp route does not exist and Telegram ingress is unchanged', async (t) => {
  const received: ChannelEvent[] = [];
  const app = makeHttp({ ...telegram, enqueue: async (event) => { received.push(event); } });
  t.after(() => app.close());
  const raw = body([text('wamid.OFF')]);
  assert.equal((await app.inject({ method: 'POST', url: '/webhooks/whatsapp', headers: signed(raw), payload: raw })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=x&hub.challenge=1' })).statusCode, 404);
  const update = { update_id: 1, message: { message_id: 1, date: 1_795_000_000, chat: { id: 42, type: 'private' },
    from: { id: 42, is_bot: false, first_name: 'Test' }, text: 'hello' } };
  const telegramResult = await app.inject({ method: 'POST', url: '/webhooks/telegram',
    headers: { 'x-telegram-bot-api-secret-token': telegram.secret }, payload: update });
  assert.equal(telegramResult.statusCode, 204);
  assert.deepEqual(received.map(({ provider }) => provider), ['telegram']);
});

test('GET verification echoes hub.challenge for the verify token and refuses anything else', async (t) => {
  const app = makeHttp({ ...telegram, whatsappCloud: cloud, enqueue: async () => undefined });
  t.after(() => app.close());
  const ok = await app.inject({ method: 'GET', url: `/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${cloud.verifyToken}&hub.challenge=1158201444` });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body, '1158201444');
  assert.match(String(ok.headers['content-type']), /^text\/plain/u);
  const wrong = await app.inject({ method: 'GET', url: '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong-token-000000000&hub.challenge=1' });
  assert.equal(wrong.statusCode, 403);
  assert.equal(wrong.body, '');
  assert.equal((await app.inject({ method: 'GET', url: '/webhooks/whatsapp' })).statusCode, 403);
});

test('POST checks X-Hub-Signature-256 over the raw bytes before parsing and enqueues only verified messages', async (t) => {
  const received: ChannelEvent[] = [];
  const log = t.mock.method(console, 'log', () => undefined);
  const app = makeHttp({ ...telegram, whatsappCloud: cloud, enqueue: async (event) => { received.push(event); } });
  t.after(() => app.close());
  const raw = body([text('wamid.ONE')]);
  const post = (payload: Buffer | string, headers: Record<string, string>) => app.inject({ method: 'POST', url: '/webhooks/whatsapp', headers, payload });

  assert.equal((await post(raw, { 'content-type': 'application/json' })).statusCode, 401, 'missing signature');
  assert.equal((await post(raw, signed(raw, 'another-app-secret-0000000000'))).statusCode, 401, 'wrong secret');
  const tampered = Buffer.from(raw.toString('utf8').replace('Синтетическое', 'Подменённое'));
  assert.equal((await post(tampered, signed(raw))).statusCode, 401, 'body changed after signing');
  const garbage = Buffer.from('{not json');
  assert.equal((await post(garbage, { 'content-type': 'text/plain', 'x-hub-signature-256': signed(garbage)['x-hub-signature-256'] })).statusCode, 400);
  assert.deepEqual(received, []);

  // Any content type is accepted as raw bytes, so a charset or a missing header cannot bypass the signature.
  const accepted = await post(raw, { ...signed(raw), 'content-type': 'application/json; charset=utf-8' });
  assert.equal(accepted.statusCode, 200);
  assert.deepEqual(received.map(({ provider, accountId, eventId, senderId }) => ({ provider, accountId, eventId, senderId })),
    [{ provider: 'whatsapp', accountId: cloud.accountId, eventId: 'wamid.ONE', senderId: 'KZ.5551234' }]);

  const statuses = body([], [{ id: 'wamid.S', status: 'read', timestamp: '1796000001', recipient_id: '77011234512' }]);
  assert.equal((await post(statuses, signed(statuses))).statusCode, 200);
  assert.equal(received.length, 1, 'status callbacks are not enqueued');
  const logged = log.mock.calls.map((call) => String(call.arguments[0])).join('\n');
  assert.match(logged, /1 status update\(s\), 0 ignored/u);
  assert.doesNotMatch(logged, /77011234512|KZ\.5551234|Синтетическое/u, 'no phone number, user id or body in logs');
});

test('flag on: the raw-body WhatsApp scope leaves Telegram JSON ingress and its secret check unchanged', async (t) => {
  const received: ChannelEvent[] = [];
  const app = makeHttp({ ...telegram, whatsappCloud: cloud, enqueue: async (event) => { received.push(event); } });
  t.after(() => app.close());
  const update = { update_id: 2, message: { message_id: 2, date: 1_795_000_000, chat: { id: 43, type: 'private' },
    from: { id: 43, is_bot: false, first_name: 'Test' }, text: 'hello' } };
  assert.equal((await app.inject({ method: 'POST', url: '/webhooks/telegram', payload: update })).statusCode, 401);
  const accepted = await app.inject({ method: 'POST', url: '/webhooks/telegram',
    headers: { 'x-telegram-bot-api-secret-token': telegram.secret }, payload: update });
  assert.equal(accepted.statusCode, 204);
  assert.deepEqual(received.map(({ provider, senderId }) => [provider, senderId]), [['telegram', '43']]);
});

test('POST answers 503 so Meta retries when the inbox is unavailable', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const app = makeHttp({ ...telegram, whatsappCloud: cloud, enqueue: async () => { throw new Error('database unavailable'); } });
  t.after(() => app.close());
  const raw = body([text('wamid.DOWN')]);
  assert.equal((await app.inject({ method: 'POST', url: '/webhooks/whatsapp', headers: signed(raw), payload: raw })).statusCode, 503);
});

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;

test('a redelivered message id is stored once (Meta retries webhooks for up to 7 days)', { skip: !nativeUrl }, async (t) => {
  const schema = `test_whatsapp_webhook_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await pool.query(await readFile(new URL('../../migrations/001_inbox.sql', import.meta.url), 'utf8'));
    const inbox = new Inbox(pool, randomBytes(32));
    const app = makeHttp({ ...telegram, whatsappCloud: cloud, enqueue: (event) => inbox.enqueue(event) });
    t.after(() => app.close());
    const first = body([text('wamid.DUP'), text('wamid.DUP')]);
    const again = body([text('wamid.DUP', 'Повтор той же доставки'), text('wamid.NEXT')]);
    for (const raw of [first, again, first]) {
      assert.equal((await app.inject({ method: 'POST', url: '/webhooks/whatsapp', headers: signed(raw), payload: raw })).statusCode, 200);
    }
    const { rows } = await pool.query('SELECT provider, account_id, event_id FROM ingress_inbox ORDER BY id');
    assert.deepEqual(rows, [
      { provider: 'whatsapp', account_id: cloud.accountId, event_id: 'wamid.DUP' },
      { provider: 'whatsapp', account_id: cloud.accountId, event_id: 'wamid.NEXT' },
    ]);
    const job = await inbox.claim({ provider: 'whatsapp', accountId: cloud.accountId });
    assert.equal(job?.event.input.kind === 'text' ? job.event.input.text : null, 'Синтетическое сообщение');
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});
