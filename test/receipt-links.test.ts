import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { ActionData, Journal, JournalAction } from '../src/action-journal.js';
import type { Entry, EntryInput, Plan, RecordKind, Workspace } from '../src/agent-contracts.js';
import { BrainAgent, composeReceipt, type AgentReply, type ReceiptLine } from '../src/agent.js';
import { agentMessages } from '../src/agent-messages.js';
import type { ChannelEvent } from '../src/channels.js';
import { inlineReplyLinks, safeReplyUrl, telegramLinkEntities, validReplyLinks } from '../src/reply-links.js';
import { TelegramBot } from '../src/telegram.js';
import { renderWhatsAppReply } from '../src/whatsapp-pilot.js';

const receivedAt = '2026-12-09T09:00:00.000Z';
const timezone = 'Asia/Almaty';
const titles = ['История искусств и дизайна, ауд. 301', 'Основы фотографии, ауд. 210',
  '📚 Лекция «Алгоритмы» 🚀', 'Seminar “Crypto” ✨', 'Лаб. работа №5'];
const calendarUrl = (n: number) => `https://www.google.com/calendar/event?eid=${'X'.repeat(140)}${n}`;

class MemoryJournal implements Journal {
  readonly actions = new Map<string, JournalAction>();
  readonly sources = new Map<string, string>();
  #owner(event: ChannelEvent) { return JSON.stringify([event.provider, event.accountId, event.chatId, event.senderId]); }
  async find(event: ChannelEvent) {
    const id = this.sources.get(JSON.stringify([this.#owner(event), event.eventId]));
    return id ? this.get(event, id) : null;
  }
  async get(event: ChannelEvent, id: string) {
    const action = this.actions.get(id);
    return action?.ownerKey === this.#owner(event) ? structuredClone(action) : null;
  }
  async prepare(event: ChannelEvent, data: ActionData) {
    const ownerKey = this.#owner(event);
    const source = JSON.stringify([ownerKey, event.eventId]);
    const existing = this.sources.get(source);
    if (existing) return structuredClone(this.actions.get(existing)!);
    const action = { ...data, id: randomUUID(), ownerKey, version: 0 };
    this.actions.set(action.id, structuredClone(action));
    this.sources.set(source, action.id);
    return structuredClone(action);
  }
  async save(action: JournalAction, replacement: ActionData) {
    const current = this.actions.get(action.id);
    if (!current || current.version !== action.version) return null;
    const saved = { ...replacement, id: action.id, ownerKey: action.ownerKey, version: action.version + 1 };
    this.actions.set(saved.id, structuredClone(saved));
    return structuredClone(saved);
  }
}

function setup(urlFor: (n: number) => string | undefined = calendarUrl, storage: 'Google Calendar' | 'Google Tasks' = 'Google Calendar') {
  const entries = new Map<string, Entry>();
  const byAction = new Map<string, string>();
  let creates = 0;
  const workspace: Workspace = {
    async findByTitle() { return []; },
    async findByAction(_kind: RecordKind, actionId: string) { const id = byAction.get(actionId); return id ? structuredClone(entries.get(id) ?? null) : null; },
    async create(input: EntryInput, actionId: string) {
      creates += 1;
      const url = urlFor(creates);
      const entry: Entry = { ...input, id: `gcal:b:${creates}`, status: 'open', storageLabel: storage, lastEditedAt: `etag-${creates}`,
        ...(url ? { url } : {}) };
      entries.set(entry.id, entry);
      byAction.set(actionId, entry.id);
      return structuredClone(entry);
    },
    async get(kind: RecordKind, id: string) { const entry = entries.get(id); return entry?.kind === kind ? structuredClone(entry) : null; },
    async update() { assert.fail('unexpected update'); },
    async archive() { assert.fail('unexpected archive'); },
    async query() { assert.fail('unexpected query'); },
  };
  return { workspace, journal: new MemoryJournal() };
}

function event(eventId: string, input: ChannelEvent['input'] = { kind: 'text', text: 'Add classes at 08:00' }, provider: 'telegram' | 'whatsapp' = 'telegram'): ChannelEvent {
  return { provider, accountId: 'links', chatId: 'chat-1', senderId: 'user-1', eventId, receivedAt, provenance: 'direct', input };
}

async function run(language: 'ru' | 'kk' | 'en', count: number, urlFor?: (n: number) => string | undefined,
  options: { storage?: 'Google Calendar' | 'Google Tasks'; kind?: 'meeting' | 'task'; list?: string[] } = {}): Promise<AgentReply> {
  const { workspace, journal } = setup(urlFor, options.storage);
  const list = options.list ?? titles;
  const kind = options.kind ?? 'meeting';
  const entries: EntryInput[] = Array.from({ length: count }, (_, index) => kind === 'task'
    ? { kind: 'task', title: list[index % list.length]!, scheduledAt: `2026-12-${18 + index}`, body: null }
    : { kind: 'meeting', title: list[index % list.length]!, scheduledAt: `2026-12-${18 + index}T08:00:00+05:00`, durationMinutes: 120, body: null,
      timeEvidence: { source: 'current', quote: '08:00' } });
  const plan: Plan = count === 1 ? { kind: 'create', entry: entries[0]! } : { kind: 'batch', entries };
  const agent = new BrainAgent({ plan: async () => plan }, journal, () => Date.parse(receivedAt));
  const account = { workspace, timezone, language, isActive: async () => true };
  const respond = (message: ChannelEvent) => agent.respond(message, account, async () => ({ bytes: Buffer.from('OggS'), mimeType: 'audio/ogg' }));
  let reply = await respond(event('first'));
  const confirm = reply.buttons?.find(({ data }) => data.startsWith('c:'));
  if (confirm) reply = await respond(event('confirm', { kind: 'decision', callbackId: 'confirm', data: confirm.data }));
  return reply;
}

function linkedTexts(reply: AgentReply): string[] {
  return (reply.links ?? []).map(({ offset, length }) => reply.text.slice(offset, offset + length));
}

test('five created events become a header with one linked bullet each and no raw URL (RU)', async () => {
  const reply = await run('ru', 5);
  const lines = reply.text.split('\n');
  assert.equal(lines[0], 'Добавил в Google Календарь 5 событий:');
  assert.match(lines[1]!, /^• пт, 18 дек\.?, 08:00–10:00 — История искусств и дизайна, ауд\. 301$/u);
  assert.equal(lines.filter((line) => line.startsWith('• ')).length, 5);
  assert.doesNotMatch(reply.text, /https?:|google\.com/u);
  assert.deepEqual(linkedTexts(reply), titles);
  assert.deepEqual(reply.links!.map(({ url }) => url), [1, 2, 3, 4, 5].map(calendarUrl));
  assert.equal(reply.buttons!.filter(({ data }) => data.startsWith('u:')).length, 5);
  assert.deepEqual(telegramLinkEntities(reply.text, reply.links).map(({ type }) => type), Array(5).fill('text_link'));
});

test('English and Kazakh headers use the same compact layout', async () => {
  const en = await run('en', 5);
  assert.equal(en.text.split('\n')[0], 'Added 5 events to Google Calendar:');
  assert.deepEqual(linkedTexts(en), titles);
  assert.doesNotMatch(en.text, /https?:/u);
  const kk = await run('kk', 3);
  assert.equal(kk.text.split('\n')[0], 'Google Calendar күнтізбесіне 3 оқиға қостым:');
  assert.deepEqual(linkedTexts(kk), titles.slice(0, 3));
});

test('Google Tasks batches are listed the same way', async () => {
  const reply = await run('en', 2, (n) => `https://tasks.google.com/task/${n}`, { storage: 'Google Tasks', kind: 'task' });
  assert.equal(reply.text.split('\n')[0], 'Added 2 tasks to Google Tasks:');
  assert.deepEqual(linkedTexts(reply), titles.slice(0, 2));
});

test('a single event keeps its sentence and links the title', async () => {
  for (const [language, prefix] of [['ru', 'Добавил в Google Calendar «'], ['en', 'Added “'], ['kk', '«']] as const) {
    const reply = await run(language, 1);
    assert.ok(reply.text.startsWith(prefix), reply.text);
    assert.doesNotMatch(reply.text, /https?:/u);
    assert.deepEqual(linkedTexts(reply), [titles[0]]);
    assert.equal(reply.links![0]!.url, calendarUrl(1));
  }
});

test('an invalid or non-allowed URL never becomes a link, but its line stays', async () => {
  const urls = [calendarUrl(1), 'http://www.google.com/calendar/event?eid=1', 'https://evil.example/calendar', 'javascript:alert(1)',
    'https://user:pw@www.google.com/calendar/event?eid=5'];
  const reply = await run('en', 5, (n) => urls[n - 1]);
  assert.equal(reply.text.split('\n').filter((line) => line.startsWith('• ')).length, 5);
  assert.deepEqual(reply.links!.map(({ url }) => url), [calendarUrl(1)]);
  assert.deepEqual(linkedTexts(reply), [titles[0]]);
  const none = await run('ru', 1, () => 'https://evil.example/x');
  assert.equal(none.links, undefined);
  assert.doesNotMatch(none.text, /https?:/u);
});

test('very long lists stay under the Telegram text limit', () => {
  const long = 'Очень длинное название лекции '.repeat(6).trim();
  const lines = Array.from({ length: 40 }, (_, index): ReceiptLine => ({ text: long,
    item: { group: 'event', title: long, when: `пт, ${index + 1} дек., 08:00–10:00`, url: calendarUrl(index), extras: [] },
    link: { start: 0, end: long.length, url: calendarUrl(index) } }));
  const { lines: composed, links } = composeReceipt(lines, agentMessages('en'));
  const text = composed.join('\n');
  assert.ok(text.length < 4096, String(text.length));
  assert.match(text, /…and \d+ more\.$/u);
  assert.ok(links.length < 40 && links.length <= 100);
  assert.equal(telegramLinkEntities(text, links).length, links.length);
  for (const { offset, length } of links) assert.equal(text.slice(offset, offset + length), long);
});

test('Telegram sends links as text_link entities with UTF-16 offsets and keeps the text plain', async () => {
  const text = '📚 Первая «лекция»\nВторая 🚀 встреча';
  const first = '📚 Первая «лекция»';
  const links = [{ offset: 0, length: first.length, url: 'https://www.google.com/calendar/event?eid=a' },
    { offset: text.indexOf('Вторая'), length: 'Вторая 🚀 встреча'.length, url: 'https://calendar.google.com/calendar/event?eid=b' }];
  const bodies: Record<string, unknown>[] = [];
  const bot = new TelegramBot('12345:fake_token', async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true, result: { message_id: 7, chat: { id: 5, type: 'private' } } });
  });
  await bot.sendText('5', text, [], links);
  await bot.sendTextWithReceipt('5', text, [{ text: 'Undo', data: 'u:1' }], links);
  for (const body of bodies) {
    assert.equal(body.text, text);
    assert.equal('parse_mode' in body, false);
    const entities = body.entities as { type: string; offset: number; length: number; url: string }[];
    assert.deepEqual(entities.map(({ type, url }) => [type, url]), links.map(({ url }) => ['text_link', url]));
    assert.equal(text.slice(entities[0]!.offset, entities[0]!.offset + entities[0]!.length), first);
    assert.equal(text.slice(entities[1]!.offset, entities[1]!.offset + entities[1]!.length), 'Вторая 🚀 встреча');
  }
  await bot.sendText('5', 'plain', [], [{ offset: 0, length: 5, url: 'http://www.google.com/x' }]);
  assert.equal('entities' in bodies.at(-1)!, false);
});

test('link validation rejects bad hosts, overlaps, out-of-range spans and caps the count', () => {
  assert.equal(safeReplyUrl('https://www.notion.so/page'), 'https://www.notion.so/page');
  for (const bad of ['http://www.notion.so/x', 'https://notion.so.evil.example/x', 'https://www.google.com:8443/x', '', undefined, 'not a url',
    `https://www.google.com/${'a'.repeat(2100)}`]) assert.equal(safeReplyUrl(bad), undefined);
  const url = 'https://www.google.com/calendar/event?eid=1';
  assert.deepEqual(validReplyLinks('abcdef', [{ offset: 0, length: 4, url }, { offset: 2, length: 2, url }, { offset: 5, length: 5, url },
    { offset: 4, length: 1, url }]), [{ offset: 0, length: 4, url }, { offset: 4, length: 1, url }]);
  const text = 'x '.repeat(150);
  const many = Array.from({ length: 150 }, (_, index) => ({ offset: index * 2, length: 1, url }));
  assert.equal(telegramLinkEntities(text, many).length, 100);
  assert.deepEqual(telegramLinkEntities('x'.repeat(4097), [{ offset: 0, length: 1, url }]), []);
});

test('channels without entities get the URL after the linked text on the same line', async () => {
  const reply = await run('en', 2);
  const plain = inlineReplyLinks(reply.text, reply.links);
  const lines = plain.split('\n');
  assert.equal(lines.length, 3);
  assert.ok(lines[1]!.endsWith(` ${calendarUrl(1)}`));
  assert.ok(lines[2]!.endsWith(` ${calendarUrl(2)}`));
  const whatsapp = renderWhatsAppReply({ text: reply.text, links: reply.links, buttons: [] });
  assert.equal(whatsapp, plain);
  assert.equal(renderWhatsAppReply({ text: 'No links here' }), 'No links here');
});

test('editing a message keeps the link entities and sends no parse mode', async () => {
  const text = 'Готово: «Лекция 📚»';
  const url = 'https://calendar.google.com/calendar/event?eid=z';
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const bot = new TelegramBot('12345:fake_token', async (target, init) => {
    calls.push({ method: String(target).split('/').at(-1)!, body: JSON.parse(String(init?.body)) });
    return Response.json({ ok: true, result: true });
  });
  await bot.editText('5', 9, text, [{ text: 'Undo', data: 'u:1' }], [{ offset: text.indexOf('Лекция'), length: 'Лекция 📚'.length, url }]);
  assert.equal(calls[0]!.method, 'editMessageText');
  assert.equal('parse_mode' in calls[0]!.body, false);
  assert.deepEqual(calls[0]!.body.entities, [{ type: 'text_link', offset: text.indexOf('Лекция'), length: 'Лекция 📚'.length, url }]);
  await bot.editText('5', 9, text, [], [{ offset: 0, length: 4, url: 'https://evil.example/' }]);
  assert.equal('entities' in calls[1]!.body, false);
});
