import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import type { GoogleConnectionCompletion } from '../src/google-oauth.js';
import { makeHttp } from '../src/webhook.js';

const telegramUpdate = {
  update_id: 314,
  message: {
    message_id: 10, date: 1_795_000_000, chat: { id: 42, type: 'private' },
    from: { id: 42, is_bot: false, first_name: 'Test' }, text: 'Add a call Friday at 15:00',
  },
};
const headers = { 'x-telegram-bot-api-secret-token': 'webhook_test' };

test('Telegram ingress verifies the secret and awaits durable enqueue before acknowledging', async (t) => {
  let markEnqueued!: (event: ChannelEvent) => void;
  let releaseEnqueue!: () => void;
  const received = new Promise<ChannelEvent>((resolve) => { markEnqueued = resolve; });
  const pendingCommit = new Promise<void>((resolve) => { releaseEnqueue = resolve; });
  const app = makeHttp({
    accountId: 'brain-test', secret: headers['x-telegram-bot-api-secret-token'], botId: '123',
    enqueue: async (event) => { markEnqueued(event); await pendingCommit; },
  });
  t.after(() => app.close());

  const missingSecret = await app.inject({ method: 'POST', url: '/webhooks/telegram', payload: telegramUpdate });
  assert.equal(missingSecret.statusCode, 401);

  let acknowledged = false;
  const delivery = app.inject({ method: 'POST', url: '/webhooks/telegram', headers, payload: telegramUpdate })
    .then((result) => { acknowledged = true; return result; });
  try {
    const event = await received;
    assert.equal(event.accountId, 'brain-test');
    assert.equal(event.eventId, '123:314');
    assert.equal(acknowledged, false);
  } finally {
    releaseEnqueue();
  }
  assert.equal((await delivery).statusCode, 204);
});

test('Telegram ingress returns a retryable response when the inbox is unavailable', async (t) => {
  const log = t.mock.method(console, 'error', () => undefined);
  const app = makeHttp({
    accountId: 'brain-test', secret: headers['x-telegram-bot-api-secret-token'],
    enqueue: async () => { throw new Error('database unavailable'); },
  });
  t.after(() => app.close());
  const result = await app.inject({ method: 'POST', url: '/webhooks/telegram', headers, payload: telegramUpdate });
  assert.equal(result.statusCode, 503);
  assert.equal(log.mock.callCount(), 1);
});

test('Notion callback returns only the Telegram proof and can run without a webhook secret', async (t) => {
  const completed: string[][] = [];
  const cancelled: string[] = [];
  const notifications: unknown[] = [];
  const confirmation = { kind: 'fresh' as const, identity: { accountId: 'brain-test', senderId: '42' }, confirmationCode: '1234567890abcdef' };
  const app = makeHttp({ accountId: 'brain-test', enqueue: async () => assert.fail('Must not enqueue'), notion: {
    complete: async (state, code) => { completed.push([state, code]); return confirmation; },
    notify: async (value) => { notifications.push(value); },
    cancel: async (state) => { cancelled.push(state); },
  } });
  t.after(() => app.close());

  const response = await app.inject('/oauth/notion/callback?state=opaque-state&code=notion-private-code');
  assert.equal(response.statusCode, 200);
  assert.match(response.body, /\/connect 1234567890abcdef/);
  assert.doesNotMatch(response.body, /opaque-state|notion-private-code/);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['referrer-policy'], 'no-referrer');
  assert.equal(response.headers['content-security-policy'], "default-src 'none'; frame-ancestors 'none'");
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.deepEqual(notifications, [confirmation]);
  assert.deepEqual(completed, [['opaque-state', 'notion-private-code']]);
  const error = await app.inject('/oauth/notion/callback?state=cancel-state&error=denied&error_description=private');
  assert.equal(error.statusCode, 400);
  assert.doesNotMatch(error.body, /private|cancel-state/);
  assert.deepEqual(cancelled, ['cancel-state']);
  assert.equal((await app.inject('/oauth/notion/callback?state=one&state=two&code=ambiguous')).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/webhooks/telegram', payload: telegramUpdate })).statusCode, 404);
});

test('a failed Telegram confirmation delivery preserves the successful browser fallback', async (t) => {
  let cancelled = false;
  let completions = 0;
  let notifications = 0;
  const app = makeHttp({ accountId: 'brain-test', enqueue: async () => {}, notion: {
    complete: async () => ({ kind: completions++ === 0 ? 'fresh' : 'resumed', identity: { accountId: 'brain-test', senderId: '42' }, confirmationCode: 'abcdefghijklmnop' }),
    notify: () => { notifications += 1; throw new Error('synthetic Telegram failure with private details'); },
    cancel: async () => { cancelled = true; },
  } });
  t.after(() => app.close());
  const response = await app.inject('/oauth/notion/callback?state=opaque-state&code=private-provider-code');
  assert.equal(response.statusCode, 200);
  assert.match(response.body, /\/connect abcdefghijklmnop/);
  assert.match(response.body, /Подтвердить Notion/);
  assert.doesNotMatch(response.body, /new link|synthetic|private-provider-code|opaque-state/);
  const replay = await app.inject('/oauth/notion/callback?state=opaque-state&code=private-provider-code');
  assert.equal(replay.statusCode, 200);
  assert.equal(replay.body, response.body);
  assert.equal(notifications, 1);
  assert.equal(cancelled, false);
});

test('repeated successful OAuth callback GET recovers the same proof without pushing another Telegram button', async (t) => {
  let completions = 0;
  const notifications: unknown[] = [];
  const confirmation = { identity: { accountId: 'brain-test', senderId: '42' }, confirmationCode: 'abcdefghijklmnop' };
  const app = makeHttp({ accountId: 'brain-test', enqueue: async () => {}, notion: {
    complete: async () => ({ kind: completions++ === 0 ? 'fresh' : 'resumed', ...confirmation }),
    notify: async (value) => { notifications.push(value); }, cancel: async () => {},
  } });
  t.after(() => app.close());
  const first = await app.inject('/oauth/notion/callback?state=same-state&code=same-provider-code');
  const replay = await app.inject('/oauth/notion/callback?state=same-state&code=same-provider-code');
  assert.equal(first.statusCode, 200);
  assert.equal(replay.statusCode, 200);
  assert.equal(first.body, replay.body);
  assert.match(replay.body, /\/connect abcdefghijklmnop/);
  assert.deepEqual(notifications, [{ kind: 'fresh', ...confirmation }]);
});

test('Notion callbacks do not deliver or reveal proof for a different bot account or invalid private sender', async (t) => {
  for (const identity of [{ accountId: 'another-bot', senderId: '42' }, { accountId: 'brain-test', senderId: '-123' }]) {
    const app = makeHttp({ accountId: 'brain-test', enqueue: async () => {}, notion: {
      complete: async () => ({ kind: 'fresh', identity, confirmationCode: 'abcdefghijklmnop' }),
      notify: async () => assert.fail('Must not send to an unverified destination'), cancel: async () => {},
    } });
    t.after(() => app.close());
    const response = await app.inject('/oauth/notion/callback?state=opaque-state&code=private-provider-code');
    assert.equal(response.statusCode, 400);
    assert.doesNotMatch(response.body, /abcdefghijklmnop|private-provider-code|opaque-state/);
  }
});

const googleState = 's'.repeat(43);
const googleProviderCode = 'private-google-authorization-code';
const googleConfirmationCode = '1234567890abcdef';
const googleCallback = `/oauth/google/callback?state=${googleState}&code=${googleProviderCode}`;

test('Google callback returns a protected chat proof and preserves it after a Telegram delivery failure or replay', async (t) => {
  const identity = { provider: 'telegram' as const, accountId: 'brain-test', senderId: '42' };
  const notifications: GoogleConnectionCompletion[] = [];
  let completions = 0;
  const app = makeHttp({ accountId: 'brain-test', enqueue: async () => assert.fail('Must not enqueue'), google: {
    complete: async (state, code) => {
      assert.equal(state, googleState);
      assert.equal(code, googleProviderCode);
      return { kind: completions++ === 0 ? 'fresh' : 'resumed', identity, confirmationCode: googleConfirmationCode };
    },
    notify: async (confirmation) => { notifications.push(confirmation); throw new Error('Synthetic private delivery error'); },
    cancel: async () => assert.fail('Must not cancel successful consent'),
  } });
  t.after(() => app.close());

  const response = await app.inject(googleCallback);
  assert.equal(response.statusCode, 200);
  assert.match(response.body, /\/google 1234567890abcdef/u);
  assert.ok(!response.body.includes(googleState));
  assert.ok(!response.body.includes(googleProviderCode));
  assert.doesNotMatch(response.body, /Synthetic private delivery error/u);
  assert.match(response.headers['content-type'] ?? '', /^text\/plain/u);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['referrer-policy'], 'no-referrer');
  assert.equal(response.headers['content-security-policy'], "default-src 'none'; frame-ancestors 'none'");
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  const replay = await app.inject(googleCallback);
  assert.equal(replay.statusCode, 200);
  assert.equal(replay.body, response.body);
  assert.deepEqual(notifications, [{ kind: 'fresh', identity, confirmationCode: googleConfirmationCode }]);
});

test('Google callback rejects malformed query data and cancels an explicitly denied consent without echoing details', async (t) => {
  const cancellations: string[] = [];
  let exchanges = 0;
  const app = makeHttp({ accountId: 'brain-test', enqueue: async () => {}, google: {
    complete: async () => { exchanges++; throw new Error('Malformed payload made it to the exchanger'); },
    cancel: async (state) => { cancellations.push(state); },
  } });
  t.after(() => app.close());

  for (const path of [`${googleCallback}&state=${googleState}`, '/oauth/google/callback?state=too-short&code=secret',
    `/oauth/google/callback?state=${googleState}&code=`, `${googleCallback}&code=duplicate`]) {
    assert.equal((await app.inject(path)).statusCode, 400);
  }
  assert.deepEqual(cancellations, []);
  const denied = await app.inject(`/oauth/google/callback?state=${googleState}&error=access_denied&error_description=private-reason`);
  assert.equal(denied.statusCode, 400);
  assert.doesNotMatch(denied.body, /private-reason|access_denied/u);
  assert.ok(!denied.body.includes(googleState));
  assert.deepEqual(cancellations, [googleState]);
  assert.equal(exchanges, 0);
});

test('Google callback withholds a Telegram proof from another bot and uses manual confirmation for WhatsApp', async (t) => {
  let result: GoogleConnectionCompletion = {
    kind: 'fresh', identity: { accountId: 'another-bot', senderId: '42' }, confirmationCode: googleConfirmationCode,
  };
  const notifications: GoogleConnectionCompletion[] = [];
  const app = makeHttp({ accountId: 'brain-test', enqueue: async () => {}, google: {
    complete: async () => result,
    notify: async (confirmation) => { notifications.push(confirmation); },
    cancel: async () => {},
  } });
  t.after(() => app.close());

  for (const identity of [result.identity, { accountId: 'brain-test', senderId: '-12' }]) {
    result = { ...result, identity };
    const response = await app.inject(googleCallback);
    assert.equal(response.statusCode, 400);
    assert.ok(!response.body.includes(googleConfirmationCode));
  }
  result = { ...result, identity: { provider: 'whatsapp', accountId: 'waha:fixture', senderId: 'synthetic@lid' } };
  const whatsapp = await app.inject(googleCallback);
  assert.equal(whatsapp.statusCode, 200);
  assert.match(whatsapp.body, /\/google 1234567890abcdef/u);
  assert.deepEqual(notifications, []);
});
