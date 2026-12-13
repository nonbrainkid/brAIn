import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { NotionOAuthError, type NotionConnectionStart } from '../src/notion-oauth.js';
import { notionConfirmationReply, telegramNotionCommand } from '../src/telegram-notion-commands.js';
import { parseTelegramUpdate, TelegramBot } from '../src/telegram.js';

const identity = { accountId: 'bot-a', senderId: '101' };
const code = 'abcdefghijklmnop';
function event(input: ChannelEvent['input'] = { kind: 'text', text: '/connect' }): ChannelEvent {
  return { provider: 'telegram', ...identity, chatId: identity.senderId, eventId: '9', receivedAt: '2026-11-18T00:00:00Z', provenance: 'direct', input };
}
const authorizeUrl = 'https://api.notion.com/v1/oauth/authorize?client_id=fixture&state=s';
function commandOptions(result: NotionConnectionStart = { kind: 'authorize', url: authorizeUrl }) {
  const calls: { begin: unknown[]; confirm: unknown[]; connected: unknown[]; leases: number } = { begin: [], confirm: [], connected: [], leases: 0 };
  const options = {
    accountId: identity.accountId,
    onboarding: {
      begin: async (owner: unknown) => { calls.begin.push(owner); return result; },
      confirm: async (...args: unknown[]) => { calls.confirm.push(args); },
    },
    manuallyLinked: () => false,
    manualSources: () => ['operator-reserved-source'],
    isActive: async () => true,
    checkLease: async () => { calls.leases += 1; },
    connected: async (owner: unknown) => { calls.connected.push(owner); return 'Asia/Qyzylorda'; },
  };
  return { options, calls };
}

test('connect reports connected/exchanging state and resends a pending confirmation without starting OAuth again', async () => {
  for (const [state, expected] of [
    [{ kind: 'connected' }, /already connected/],
    [{ kind: 'exchanging' }, /still being processed/],
    [{ kind: 'awaiting_confirmation', confirmationCode: code }, /authorization is ready/],
    [{ kind: 'awaiting_confirmation' }, /authorization page/],
    [{ kind: 'authorize', url: authorizeUrl }, /Connect Notion$/],
  ] as const) {
    const { options, calls } = commandOptions(state);
    const reply = await telegramNotionCommand(event(), options);
    assert.match(reply!.text, expected);
    assert.doesNotMatch(reply!.text, /https?:/u);
    assert.equal(reply!.links?.length ?? 0, state.kind === 'authorize' ? 1 : 0);
    if (state.kind === 'authorize') {
      const [link] = reply!.links!;
      assert.deepEqual([reply!.text.slice(link!.offset, link!.offset + link!.length), link!.url, link!.policy], ['Connect Notion', authorizeUrl, 'notion-oauth']);
    }
    assert.deepEqual(calls.begin, [identity]);
    assert.deepEqual(calls.confirm, []);
    if (state.kind === 'awaiting_confirmation' && 'confirmationCode' in state) {
      assert.deepEqual(reply!.buttons, [{ text: 'Подтвердить Notion', data: `nc:${code}` }]);
    }
  }
});

test('inline confirmation and the fallback command use the same owner-bound confirmation path', async () => {
  for (const input of [{ kind: 'text', text: `/connect ${code}` }, { kind: 'decision', callbackId: 'provider-id', data: `nc:${code}` }] as const) {
    const { options, calls } = commandOptions();
    const reply = await telegramNotionCommand(event(input), options);
    assert.match(reply!.text, /Notion connected.*Asia\/Qyzylorda/);
    assert.deepEqual(calls.confirm, [[identity, code, ['operator-reserved-source']]]);
    assert.deepEqual(calls.connected, [identity]);
    assert.equal(calls.leases, 2);
    assert.deepEqual(calls.begin, []);
  }
});

test('a Notion confirmation cannot cross bot, private-chat, provider, provenance or access boundaries', async () => {
  const decision = event({ kind: 'decision', callbackId: 'provider-id', data: `nc:${code}` });
  const invalidEvents: ChannelEvent[] = [
    { ...decision, accountId: 'bot-b' }, { ...decision, provider: 'whatsapp' },
    { ...decision, chatId: '-100123' }, { ...decision, chatId: '202' },
    { ...decision, senderId: '0', chatId: '0' }, { ...decision, provenance: 'forwarded' },
    { ...event(), provenance: 'forwarded' },
  ];
  for (const invalid of invalidEvents) {
    const { options, calls } = commandOptions();
    assert.match((await telegramNotionCommand(invalid, options))!.text, /not available/);
    assert.deepEqual(calls.confirm, []);
    assert.deepEqual(calls.begin, []);
    assert.deepEqual(calls.connected, []);
    assert.equal(calls.leases, 0);
  }
  for (const guard of ['inactive', 'manual'] as const) {
    const { options, calls } = commandOptions();
    options.isActive = async () => guard !== 'inactive';
    options.manuallyLinked = () => guard === 'manual';
    assert.match((await telegramNotionCommand(decision, options))!.text, guard === 'inactive' ? /inactive/ : /operator-managed/);
    assert.deepEqual(calls.confirm, []);
    assert.deepEqual(calls.begin, []);
  }
});

test('failed, expired and replayed confirmations do not run post-connect effects or imply a new authorization is necessary', async () => {
  for (const reason of ['invalid-code', 'overlap'] as const) {
    const { options, calls } = commandOptions();
    options.onboarding.confirm = async () => { throw new NotionOAuthError(reason); };
    const reply = await telegramNotionCommand(event({ kind: 'decision', callbackId: 'provider-id', data: `nc:${code}` }), options);
    assert.match(reply!.text, reason === 'overlap' ? /another account/ : /already used/);
    assert.doesNotMatch(reply!.text, /new link/);
    assert.deepEqual(calls.connected, []);
    assert.deepEqual(calls.begin, []);
  }
  const { options } = commandOptions();
  assert.equal(await telegramNotionCommand(event({ kind: 'text', text: 'Add a meeting' }), options), null);
  assert.equal(await telegramNotionCommand(event({ kind: 'decision', callbackId: 'id', data: 'np:other' }), options), null);
});

test('Telegram delivers the short Notion inline payload and rejects group/bot callbacks at ingress', async () => {
  const reply = notionConfirmationReply(code);
  assert.ok(Buffer.byteLength(reply.buttons![0]!.data) <= 64);
  const requests: unknown[] = [];
  const bot = new TelegramBot('synthetic-token', async (_url, init) => {
    requests.push(JSON.parse(String(init!.body)));
    return Response.json({ ok: true, result: {} });
  });
  await bot.sendText(identity.senderId, reply.text, reply.buttons);
  assert.equal(Reflect.get(requests[0] as object, 'chat_id'), identity.senderId);
  assert.deepEqual(Reflect.get(requests[0] as object, 'reply_markup'), {
    inline_keyboard: [[{ text: 'Подтвердить Notion', callback_data: `nc:${code}` }]],
  });
  for (const callback of [
    { from: { id: 101, is_bot: true }, message: { chat: { id: 101, type: 'private' } } },
    { from: { id: 101, is_bot: false }, message: { chat: { id: -100123, type: 'group' } } },
    { from: { id: 101, is_bot: false }, message: { chat: { id: 101, type: 'private' }, forward_origin: { type: 'user' } } },
  ]) assert.equal(parseTelegramUpdate({ update_id: 9, callback_query: { id: 'id', data: `nc:${code}`, ...callback } }, identity.accountId), null);
});

test('a Notion authorize link is only shown for the provider authorize endpoint, and never as raw text', async () => {
  for (const url of ['https://example.test/consent', 'https://api.notion.com/v1/pages', 'http://api.notion.com/v1/oauth/authorize',
    'https://api.notion.com:444/v1/oauth/authorize', 'https://app.notion.com/v1/oauth/authorize']) {
    const { options } = commandOptions({ kind: 'authorize', url });
    const reply = await telegramNotionCommand(event(), options);
    assert.equal(reply!.links, undefined);
    assert.doesNotMatch(reply!.text, /https?:|Connect Notion/u);
  }
});
