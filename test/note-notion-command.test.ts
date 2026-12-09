import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { JobLeaseLostError } from '../src/job-lease.js';
import { NotionPublicationError } from '../src/note-notion-api.js';
import { noteNotionCommand } from '../src/note-notion-command.js';
import type { NotionPublishOperation } from '../src/note-notion-store.js';
import type { NoteExportSnapshot, SecondBrainNote } from '../src/second-brain.js';
import { SubscriptionInactiveError } from '../src/subscriptions.js';

const first = 'f6109043-33a5-4fca-97c5-3270a4724a23';
const second = 'a3720667-a4c8-465c-a009-d7892dfa8ed6';
const revision = '2026-11-25T10:00:01.000Z';
const firstNote: SecondBrainNote = {
  id: first, title: 'Подготовка к Expo', body: 'Собрать слайды и записать демо.', tags: ['Экспо', 'демо'],
  source: 'Не отправлять исходник.', transcript: 'Не отправлять расшифровку.', originalRequest: 'Не отправлять запрос.',
  format: 'audio', mode: 'clean', status: 'open', receivedAt: revision, lastEditedAt: revision,
};
const secondNote = { ...firstNote, id: second, title: 'Запись демо', body: 'Нужны тестовые записи.', tags: ['демо'] };
const pair: NoteExportSnapshot = { notes: [firstNote, secondNote], links: [{ from: first, to: second }, { from: second, to: first }] };
const request = `/note-notion ${first} ${second}`;

function event(input: ChannelEvent['input'], overrides: Partial<ChannelEvent> = {}): ChannelEvent {
  return { provider: 'telegram', accountId: 'test', eventId: '42', chatId: '123', senderId: '123',
    receivedAt: revision, provenance: 'direct', input, ...overrides };
}

const message = (text: string, overrides: Partial<ChannelEvent> = {}) => event({ kind: 'text', text }, overrides);
const callback = (data: string, overrides: Partial<ChannelEvent> = {}) => event({ kind: 'decision', data, callbackId: 'c' }, overrides);

type Options = Parameters<typeof noteNotionCommand>[1];
type Publication = NonNullable<Awaited<ReturnType<Options['connect']>>>;
type Publisher = Publication['publisher'];
type Page = NonNullable<Awaited<ReturnType<Publisher['read']>>>;
type Method = keyof Publisher;

function fixture(initial: NoteExportSnapshot | null = pair) {
  let current = initial;
  let guard: () => Promise<void> = async () => {};
  const requests: Method[] = [];
  const claims = new Map<string, string>();
  const pages = new Map<string, Page>();
  const remoteLinks = new Set<string>();
  const writes: unknown[] = [];
  let connectionCount = 0;
  let snapshotReads = 0;
  let schema: Awaited<ReturnType<Publisher['schema']>> = 'ready';
  let connected = true;
  let before: (method: Method) => void = () => {};
  let after: (method: Method) => void = () => {};

  const marker = (op: NotionPublishOperation) => [op.subject, op.sourceId, op.from.id, op.to?.id].join('|');
  async function dispatch(operation: Method) {
    before(operation);
    await guard();
    requests.push(operation);
  }
  const publisher: Publisher = {
    schema: async () => { await dispatch('schema'); return schema; },
    prepare: async () => { await dispatch('prepare'); schema = 'ready'; },
    find: async (key) => { await dispatch('find'); return pages.get(key) ?? null; },
    read: async (id) => { await dispatch('read'); return [...pages.values()].find((candidate) => candidate.id === id) ?? null; },
    create: async (key, copy) => {
      await dispatch('create');
      const id = 'page-' + (pages.size + 1);
      writes.push(copy);
      pages.set(key, { id, url: 'https://app.notion.com/p/' + id, marker: key, ...copy, tags: [...copy.tags].reverse() });
      after('create');
    },
    hasLink: async (from, to) => { await dispatch('hasLink'); return remoteLinks.has(`${from}:${to}`); },
    appendLink: async (from, to) => { await dispatch('appendLink'); remoteLinks.add(`${from}:${to}`); after('appendLink'); },
  };
  const options: Options = {
    subject: 'fixture-owner',
    store: { exportNotes: async (subject, ids) => {
      assert.equal(subject, 'fixture-owner');
      snapshotReads++;
      if (!current || ids.some((id) => !current?.notes.some((note) => note.id === id))) return null;
      return { notes: current.notes.filter(({ id }) => ids.includes(id)), links: current.links.filter(({ from, to }) => ids.includes(from) && ids.includes(to)) };
    } },
    publication: {
      marker,
      claim: async (op, verify) => {
        await verify({ query: () => { throw new Error('Unexpected query'); } });
        const key = marker(op);
        if (claims.has(key)) return { kind: 'pending' };
        const claimId = 'fixture-claim-' + claims.size;
        claims.set(key, claimId);
        return { kind: 'claimed', claimId };
      },
      release: async (op, id) => { if (claims.get(marker(op)) === id) claims.delete(marker(op)); },
    },
    checkAccess: async () => {}, verifyJob: async () => {},
    connect: async (beforeDispatch) => {
      connectionCount++;
      guard = beforeDispatch;
      return connected ? { sourceId: 'fixture-source', publisher } : null;
    },
  };
  return { options, pages, claims, requests, writes, remoteLinks,
    get connectionCount() { return connectionCount; }, get snapshotReads() { return snapshotReads; },
    setCurrent: (value: NoteExportSnapshot | null) => { current = value; },
    setSchema: (value: Awaited<ReturnType<Publisher['schema']>>) => { schema = value; },
    disconnect: () => { connected = false; },
    before: (hook: typeof before) => { before = hook; }, after: (hook: typeof after) => { after = hook; },
  };
}

test('publication requires a direct private command with a unique explicit selection', async () => {
  const f = fixture();
  assert.equal(await noteNotionCommand(message(request, { chatId: 'different' }), f.options), null);
  assert.equal(await noteNotionCommand(message(request, { provider: 'whatsapp' }), f.options), null);
  assert.equal(await noteNotionCommand(callback(`n:p:${first}`, { provenance: 'forwarded' }), f.options), null);
  assert.equal(await noteNotionCommand(message('/note notion is separate'), f.options), null);
  assert.match((await noteNotionCommand(message(request, { provenance: 'forwarded' }), f.options))!.text, /напрямую/u);
  for (const text of ['/note-notion', `/note-notion ${first} ${first.toUpperCase()}`, `/note-notion ${first} --original`]) {
    assert.match((await noteNotionCommand(message(text), f.options))!.text, /Выбери до 4/u);
  }
  assert.equal(f.snapshotReads, 0);
  assert.equal(f.connectionCount, 0);
  const unavailable = fixture(null);
  assert.match((await noteNotionCommand(message(request), unavailable.options))!.text, /недоступны/u);
  assert.equal(unavailable.connectionCount, 0);
});

test('setting up Tags requires a separate explicit request', async () => {
  const f = fixture();
  f.setSchema('missing');
  const needsSetup = await noteNotionCommand(message(request), f.options);
  assert.match(needsSetup!.text, /\/note-notion-setup/u);
  assert.deepEqual(f.requests, ['schema']);
  assert.match((await noteNotionCommand(message('/note-notion-setup@FixtureBot'), f.options))!.text, /Поле Tags готово/u);
  assert.deepEqual(f.requests, ['schema', 'prepare']);
  f.disconnect();
  assert.match((await noteNotionCommand(message('/note-notion-setup'), f.options))!.text, /\/connect/u);
  assert.deepEqual(f.requests, ['schema', 'prepare']);
});

test('copy verifies exact saved bodies and tags, then traverses the selected directed links once', async () => {
  const f = fixture();
  const sent = await noteNotionCommand(message(request), f.options);
  assert.match(sent!.text, /заметки 2\/2 · связи 2\/2/u);
  assert.doesNotMatch(sent!.text, /https?:/u);
  assert.deepEqual(sent!.links!.map((link) => [sent!.text.slice(link.offset, link.offset + link.length), link.url]),
    [[firstNote.title, 'https://app.notion.com/p/page-1'], [secondNote.title, 'https://app.notion.com/p/page-2']]);
  assert.deepEqual(f.writes, [firstNote, secondNote].map(({ title, body, tags }) => ({ title, body, tags })));
  assert.deepEqual(f.requests.filter((method) => method === 'create' || method === 'appendLink'), ['create', 'create', 'appendLink', 'appendLink']);
  assert.deepEqual([...f.remoteLinks], ['page-1:page-2', 'page-2:page-1']);
  const replay = await noteNotionCommand(message(request), f.options);
  assert.match(replay!.text, /заметки 2\/2 · связи 2\/2/u);
  assert.equal(f.requests.filter((method) => method === 'create' || method === 'appendLink').length, 4);
});

test('an apparent provider success is not confirmed if the independently read content differs', async () => {
  const f = fixture();
  f.after((method) => {
    if (method !== 'create') return;
    const firstPage = [...f.pages.values()][0]!;
    firstPage.body = 'Edited in Notion';
  });
  const result = await noteNotionCommand(message(request), f.options);
  assert.match(result!.text, /заметки 1\/2 · связи 0\/2/u);
  assert.match(result!.text, /оставил её без изменений/u);
  assert.equal(f.remoteLinks.size, 0);
});

test('a timeout after a write reconciles its page or link without replaying the mutation', async () => {
  const f = fixture();
  f.after((method) => { if (method === 'create' || method === 'appendLink') throw new NotionPublicationError('uncertain'); });
  assert.match((await noteNotionCommand(message(request), f.options))!.text, /заметки 2\/2 · связи 2\/2/u);
  assert.equal(f.claims.size, 4);
  assert.equal(f.writes.length, 2);
  assert.equal(f.remoteLinks.size, 2);
});

test('ambiguous absent writes keep the claim, while a definite rejection can be retried', async () => {
  const pending = fixture();
  let attempted = 0;
  pending.before((method) => { if (method === 'create') { attempted++; throw new NotionPublicationError('uncertain'); } });
  const command = callback(`n:p:${first}`);
  for (let index = 0; index < 2; index++) {
    const result = await noteNotionCommand(command, pending.options);
    assert.match(result!.text, /заметки 0\/1/u);
  }
  assert.equal(attempted, 1);
  assert.equal(pending.claims.size, 1);

  const retry = fixture();
  retry.before((method) => { if (method === 'create') throw new NotionPublicationError('definite'); });
  assert.match((await noteNotionCommand(command, retry.options))!.text, /отклонил запись/u);
  assert.equal(retry.claims.size, 0);
  retry.before(() => {});
  assert.match((await noteNotionCommand(command, retry.options))!.text, /заметки 1\/1/u);
  assert.equal(retry.writes.length, 1);
});

test('a changed snapshot at dispatch releases the reservation and writes no stale content', async () => {
  const f = fixture();
  f.before((method) => { if (method === 'create') f.setCurrent({ ...pair, links: [] }); });
  const result = await noteNotionCommand(message(request), f.options);
  assert.match(result!.text, /Заметки или связи изменились/u);
  assert.equal(f.writes.length, 0);
  assert.equal(f.claims.size, 0);
});

test('losing subscription access or the job lease at dispatch releases an unused reservation', async () => {
  for (const loss of [new JobLeaseLostError(), new SubscriptionInactiveError()]) {
    const f = fixture();
    f.before((method) => { if (method === 'create') throw loss; });
    await assert.rejects(noteNotionCommand(callback(`n:p:${first}`), f.options), (error) => error === loss);
    assert.equal(f.writes.length, 0);
    assert.equal(f.claims.size, 0);
    f.before(() => {});
    assert.match((await noteNotionCommand(callback(`n:p:${first}`), f.options))!.text, /заметки 1\/1/u);
  }
});
