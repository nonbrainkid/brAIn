import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { googleConnectionCommand } from '../src/google-commands.js';
import { joinReplyLines, linkedLine, safeReplyUrl, telegramLinkEntities, titleLinkLine, validReplyLinks } from '../src/reply-links.js';
import { TelegramBot } from '../src/telegram.js';
import { renderWhatsAppReply } from '../src/whatsapp-pilot.js';

const googleAuthorize = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=fixture&state=s';
const notionAuthorize = 'https://api.notion.com/v1/oauth/authorize?client_id=fixture&state=s';

test('an OAuth link is only accepted for its own provider authorize endpoint, and record links are not accepted as OAuth', () => {
  assert.equal(safeReplyUrl(googleAuthorize, 'google-oauth'), googleAuthorize);
  assert.equal(safeReplyUrl(notionAuthorize, 'notion-oauth'), notionAuthorize);
  for (const bad of ['https://accounts.google.com/o/oauth2/v2/auth/../token', 'https://accounts.google.com/signin', 'http://accounts.google.com/o/oauth2/v2/auth',
    'https://accounts.google.com.evil.example/o/oauth2/v2/auth', 'https://accounts.google.com:444/o/oauth2/v2/auth', notionAuthorize, 'https://docs.google.com/o/oauth2/v2/auth']) {
    assert.equal(safeReplyUrl(bad, 'google-oauth'), undefined, bad);
  }
  for (const bad of ['https://api.notion.com/v1/pages', 'https://www.notion.so/v1/oauth/authorize', googleAuthorize]) {
    assert.equal(safeReplyUrl(bad, 'notion-oauth'), undefined, bad);
  }
  // The global record allowlist stays closed to sign-in hosts, and policies do not widen each other.
  assert.equal(safeReplyUrl(googleAuthorize), undefined);
  assert.equal(safeReplyUrl(notionAuthorize), undefined);
  assert.equal(safeReplyUrl('https://docs.google.com/document/d/x/edit', 'google-oauth'), undefined);
  assert.equal(safeReplyUrl('https://github.com/o/r/commit/' + 'a'.repeat(40), 'github-commit'), 'https://github.com/o/r/commit/' + 'a'.repeat(40));
  assert.equal(safeReplyUrl('https://github.com/o/r/issues/1', 'github-commit'), undefined);
  assert.equal(safeReplyUrl('https://github.com/o/r/commit/' + 'a'.repeat(40)), undefined);
});

test('span validation uses each link policy and Telegram entities never carry the policy field', () => {
  const text = 'Connect';
  assert.deepEqual(validReplyLinks(text, [{ offset: 0, length: 7, url: googleAuthorize }]), []);
  assert.deepEqual(validReplyLinks(text, [{ offset: 0, length: 7, url: googleAuthorize, policy: 'notion-oauth' }]), []);
  assert.equal(validReplyLinks(text, [{ offset: 0, length: 7, url: googleAuthorize, policy: 'google-oauth' }]).length, 1);
  assert.deepEqual(telegramLinkEntities(text, [{ offset: 0, length: 7, url: googleAuthorize, policy: 'google-oauth' }]),
    [{ type: 'text_link', offset: 0, length: 7, url: googleAuthorize }]);
});

test('linked line helpers drop invalid URLs instead of printing them', () => {
  assert.deepEqual(linkedLine('a ', 'open', ' b', 'https://example.test/x'), { text: 'a open b' });
  const ok = linkedLine('a\n', 'Open', '', 'https://docs.google.com/document/d/x/edit');
  assert.deepEqual(ok.links, [{ offset: 2, length: 4, url: 'https://docs.google.com/document/d/x/edit', policy: 'record' }]);
  assert.equal(titleLinkLine('x · ', 'Title', '', 'https://example.test/x'), 'x · Title');
  const joined = joinReplyLines(['first 🚀', titleLinkLine('Booked · ', 'Demo', '', 'https://calendar.google.com/calendar/event?eid=1'), 'last']);
  assert.equal(joined.text, 'first 🚀\nBooked · Demo\nlast');
  assert.equal(joined.text.slice(joined.links![0]!.offset, joined.links![0]!.offset + joined.links![0]!.length), 'Demo');
});

test('the Google connect link is a tappable label on Telegram and keeps the URL after the label elsewhere', async () => {
  const sent: Record<string, unknown>[] = [];
  const bot = new TelegramBot('12345:fake_token', async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true, result: { message_id: 7, chat: { id: 5, type: 'private' } } });
  });
  const event: ChannelEvent = { provider: 'telegram', accountId: 'bot', senderId: '5', chatId: '5', eventId: '1', receivedAt: new Date(0).toISOString(),
    provenance: 'direct', input: { kind: 'text', text: '/google' } };
  const reply = async (url: string) => (await googleConnectionCommand(event, {
    onboarding: { begin: async () => ({ kind: 'authorize', url }), confirm: async () => assert.fail('No confirmation'), disconnect: async () => assert.fail('No disconnect') },
    isActive: async () => true, checkLease: async () => undefined,
  }))!;
  const good = await reply(googleAuthorize);
  assert.doesNotMatch(good.text, /https?:/u);
  await bot.sendText('5', good.text, good.buttons, good.links);
  const entities = sent[0]!.entities as { type: string; offset: number; length: number; url: string }[];
  assert.equal(entities.length, 1);
  assert.equal(entities[0]!.url, googleAuthorize);
  assert.equal(good.text.slice(entities[0]!.offset), 'Подключить Google');
  assert.equal('parse_mode' in sent[0]!, false);
  assert.ok(renderWhatsAppReply(good).endsWith(`Подключить Google ${googleAuthorize}`));
  for (const bad of ['https://evil.example/o/oauth2/v2/auth', 'https://accounts.google.com/o/oauth2/v2/revoke']) {
    const refused = await reply(bad);
    assert.equal(refused.links, undefined);
    assert.doesNotMatch(refused.text, /https?:|Подключить Google/u);
  }
});

test('a reminder sent through the Telegram bot carries the task entity and keeps the seen button', async () => {
  const bodies: Record<string, unknown>[] = [];
  const bot = new TelegramBot('12345:fake_token', async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true, result: { message_id: 7, chat: { id: 5, type: 'private' } } });
  });
  const text = 'Напоминаю: Сдать отчёт 🚀\nОткрыть задачу';
  const url = 'https://tasks.google.com/task/abc?sa=6';
  await bot.sendText('5', text, [{ text: 'Прочитано', data: 'ra:id:sig' }], [{ offset: text.indexOf('Открыть'), length: 'Открыть задачу'.length, url }]);
  const body = bodies[0]!;
  assert.deepEqual(body.reply_markup, { inline_keyboard: [[{ text: 'Прочитано', callback_data: 'ra:id:sig' }]] });
  assert.deepEqual(body.entities, [{ type: 'text_link', offset: text.indexOf('Открыть'), length: 14, url }]);
  assert.equal('parse_mode' in body, false);
});

test('proactive reminders pass links to Telegram as entities and append the URL after the label on WhatsApp', async () => {
  const { ChannelNotifier } = await import('../src/channel-notify.js');
  const { WhatsAppButtonBinder } = await import('../src/whatsapp-cloud.js');
  const url = 'https://tasks.google.com/task/abc?sa=6';
  const text = 'Напоминаю: Сдать отчёт\nОткрыть задачу';
  const links = [{ offset: text.indexOf('Открыть'), length: 'Открыть задачу'.length, url }];
  const telegramSent: { chatId: string; text: string; links?: unknown }[] = [];
  const whatsappSent: { kind: string; body: string }[] = [];
  const now = new Date('2026-12-08T10:00:00Z');
  const routes = new Map<string, unknown>([
    ['100', { channel: 'whatsapp', identityKey: 'a', address: { phone: '77011234512' }, lastInboundAt: new Date('2026-12-08T09:00:00Z'), telegramFallback: true }],
  ]);
  const notifier = new ChannelNotifier({ sendText: async (chatId, body, _buttons, sentLinks) => { telegramSent.push({ chatId, text: body, links: sentLinks }); } }, {
    accounts: { notificationRoute: async (senderId: string) => (routes.get(senderId) ?? { channel: 'telegram' }) as never, setMenu: async () => undefined },
    sender: { send: async (_to, message) => { whatsappSent.push({ kind: message.kind, body: message.kind === 'text' ? message.text : message.body }); return 'wamid.out'; } },
    binder: new WhatsAppButtonBinder(Buffer.alloc(32, 7)), language: async () => undefined, now: () => now,
  });
  await notifier.sendText('99', text, [{ text: 'Прочитано', data: 'ra:x:y' }], links);
  assert.deepEqual(telegramSent, [{ chatId: '99', text, links }]);
  await notifier.sendText('100', text, [], links);
  assert.equal(whatsappSent.length, 1);
  assert.ok(whatsappSent[0]!.body.endsWith(`Открыть задачу ${url}`));
});
