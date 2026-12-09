import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Journal, JournalAction } from '../src/action-journal.js';
import { parsePlan, type ConversationTurn, type Entry, type EntryChanges, type PlannerInput, type Workspace } from '../src/agent-contracts.js';
import { BrainAgent, type AgentAccount, type AgentReply } from '../src/agent.js';
import { AssistantWorkspace, mergeAgendaDuplicates } from '../src/assistant-workspace.js';
import type { ChannelEvent } from '../src/channels.js';
import type { Clarifications, PendingQuestion } from '../src/clarifications.js';
import type { Conversations } from '../src/conversation-memory.js';
import { GoogleApi } from '../src/google-api.js';
import { recordGoogleTaskListRead } from '../src/google-commands.js';
import { contextualNamedCompletion, contextualTaskRequest } from '../src/google-task-context.js';
import { candidateAnswer, completionReference, completionScope, rankCompletionCandidates } from '../src/task-completion.js';
import { TaskQueryUnavailableError } from '../src/task-reference.js';
import { spokenAgentReply } from '../src/voice-live.js';
import { renderWhatsAppCloudReply } from '../src/whatsapp-cloud.js';

// The reported chat: 2026-12-09 15:05 in Asia/Almaty. All titles and IDs are fictitious.
const now = '2026-12-09T10:05:00.000Z';
const timeZone = 'Asia/Almaty';
const lab = 'lab work fundamentals of electronics';
const today = { kind: 'query', query: { query: 'agenda', start: '2026-12-09T00:00:00+05:00', end: '2026-12-10T00:00:00+05:00' } };
const twoDays = { kind: 'query', query: { query: 'agenda', start: '2026-12-09T00:00:00+05:00', end: '2026-12-11T00:00:00+05:00' } };

type RawTask = { id: string; title: string; status: string; due?: string; etag: string; completed?: string };
type RawEvent = { id: string; summary: string; status: string; etag: string; organizer: { self: boolean };
  start: { dateTime: string; timeZone: string }; end: { dateTime: string; timeZone: string } };
type Write = { method: string; path: string; ifMatch: string | null; body: Record<string, unknown> };

type Proposal = unknown | ((input: PlannerInput) => Promise<unknown>);
type Ranker = (reference: string, titles: readonly string[]) => Promise<number[]>;

/** A legacy Notion task store: its memory search returns every record, as the real fallback did for an unrelated query. */
function legacyStore() {
  const records = new Map<string, Entry>();
  const writes: Array<{ id: string; changes: EntryChanges }> = [];
  const copy = (entry: Entry) => structuredClone(entry);
  const workspace: Workspace = {
    async searchMemory() { return [...records.values()].map(copy); },
    async listOpenTasks() { return [...records.values()].filter((entry) => entry.status === 'open').map(copy); },
    async findByTitle(kind, title) { return [...records.values()].filter((entry) => entry.kind === kind && entry.title === title).map(copy); },
    async findByAction() { return null; },
    async create() { throw new Error('No Notion record should be created'); },
    async get(kind, id) {
      const entry = records.get(id);
      return entry?.kind === kind ? copy(entry) : null;
    },
    async update(entry, changes) {
      writes.push({ id: entry.id, changes });
      const updated = { ...records.get(entry.id)!, ...changes };
      records.set(entry.id, updated);
      return copy(updated);
    },
    async archive() { throw new Error('No Notion record should be archived'); },
    async query() { return []; },
  };
  return { records, writes, workspace };
}

function fixture(options: { legacy?: boolean } = {}) {
  const tasks = new Map<string, RawTask>();
  const events = new Map<string, RawEvent>();
  const writes: Write[] = [];
  let version = 0;
  const nextVersion = () => `"v${++version}"`;
  const provider: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    if (url.pathname === '/tasks/v1/users/@me/lists') return Response.json({ items: [{ id: 'my-tasks', title: 'Мои задачи' }] });
    if (url.pathname === '/calendar/v3/calendars/primary/events' && method === 'GET') {
      const min = Date.parse(url.searchParams.get('timeMin') ?? '');
      const max = Date.parse(url.searchParams.get('timeMax') ?? '');
      return Response.json({ items: [...events.values()].filter((item) => Date.parse(item.end.dateTime) > min
        && Date.parse(item.start.dateTime) < max) });
    }
    const route = /^\/tasks\/v1\/lists\/my-tasks\/tasks(?:\/([^/]+))?$/u.exec(url.pathname);
    if (!route) return new Response(null, { status: 404 });
    const id = route[1] === undefined ? undefined : decodeURIComponent(route[1]);
    if (method === 'GET') {
      if (id !== undefined) return tasks.has(id) ? Response.json(tasks.get(id)) : new Response(null, { status: 404 });
      const completed = url.searchParams.get('showCompleted') === 'true';
      return Response.json({ items: [...tasks.values()].filter((item) => completed || item.status !== 'completed') });
    }
    const current = id === undefined ? undefined : tasks.get(id);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const ifMatch = new Headers(init?.headers).get('if-match');
    writes.push({ method, path: url.pathname, ifMatch, body });
    if (method !== 'PATCH' || !current) return new Response(null, { status: 405 });
    if (ifMatch !== current.etag) return new Response(null, { status: 412 });
    const updated = { ...current, ...body, etag: nextVersion() } as RawTask;
    tasks.set(current.id, updated);
    return Response.json(updated);
  };
  const api = new GoogleApi({ accessToken: async () => 'test-token', request: provider, binding: 'fixture-binding' });
  const legacy = options.legacy ? legacyStore() : undefined;
  const workspace = new AssistantWorkspace({ now, timezone: timeZone, google: api, ...(legacy ? { notion: legacy.workspace } : {}) });
  const states = new Map<string, JournalAction>();
  const sources = new Map<string, string>();
  const owner = (event: ChannelEvent) => JSON.stringify([event.accountId, event.chatId, event.senderId]);
  const journal: Journal = {
    async find(event) { return structuredClone(states.get(sources.get(`${owner(event)}:${event.eventId}`) ?? '') ?? null); },
    async get(event, id) {
      const action = states.get(id);
      return structuredClone(action?.ownerKey === owner(event) ? action : null);
    },
    async recent(event) {
      return [...states.values()].filter((action) => action.ownerKey === owner(event)).reverse().map((action) => structuredClone(action));
    },
    async prepare(event, data) {
      const action = { ...structuredClone(data), id: randomUUID(), ownerKey: owner(event), version: 1 };
      states.set(action.id, action);
      sources.set(`${owner(event)}:${event.eventId}`, action.id);
      return structuredClone(action);
    },
    async save(prior, data) {
      if (states.get(prior.id)?.version !== prior.version) return null;
      const action = { ...structuredClone(data), id: prior.id, ownerKey: prior.ownerKey, version: prior.version + 1 };
      states.set(action.id, action);
      return structuredClone(action);
    },
  };
  const exchanges = new Map<string, Map<string, ConversationTurn[]>>();
  const memory: Conversations = {
    async recent(event) {
      return [...(exchanges.get(owner(event)) ?? [])].filter(([id]) => id !== event.eventId).slice(-6).flatMap(([, turns]) => turns);
    },
    async save(event, userText, replyText, taskList) {
      const entries = exchanges.get(owner(event)) ?? new Map<string, ConversationTurn[]>();
      if (!entries.has(event.eventId)) entries.set(event.eventId, [
        { role: 'user', text: userText, receivedAt: event.receivedAt },
        { role: 'assistant', text: replyText, receivedAt: event.receivedAt, ...(taskList ? { taskList } : {}) },
      ]);
      exchanges.set(owner(event), entries);
    },
    async purge() {},
  };
  const questions = new Map<string, PendingQuestion>();
  const clarifications: Clarifications = {
    async claim(event) {
      const saved = questions.get(owner(event));
      questions.delete(owner(event));
      return saved ?? null;
    },
    async save(event, question) {
      if (event.input.kind !== 'decision') questions.set(owner(event), { input: event.input, receivedAt: event.receivedAt, question, sameRequest: false });
    },
  };
  const proposals = new Map<string, Proposal>();
  const plannerCalls: string[] = [];
  const expansions: string[] = [];
  const rankings: Array<{ reference: string; titles: readonly string[] }> = [];
  let ranker: Ranker | undefined;
  let clock = Date.parse(now);
  const agent = new BrainAgent({ async plan(input) {
    const { content } = input;
    assert.equal(content.kind, 'text');
    plannerCalls.push(content.text);
    assert.ok(proposals.has(content.text), `No planner call expected for ${content.text}`);
    const proposal = proposals.get(content.text);
    return parsePlan(typeof proposal === 'function' ? await proposal(input) : proposal);
  } }, journal, () => clock, clarifications, memory);
  const account: AgentAccount = { workspace, timezone: timeZone, workspaceKey: 'fixture-workspace',
    expandTaskQuery: async (reference) => {
      expansions.push(reference);
      return reference === 'лабу по электронике' ? ['lab work electronics'] : [];
    },
    rankTaskCandidates: async (reference, titles) => {
      rankings.push({ reference, titles });
      // Without a model, ranking is unavailable and brAIn uses its own order.
      if (!ranker) throw new TaskQueryUnavailableError();
      return ranker(reference, titles);
    } };
  let sequence = 0;
  const channelEvent = (input: ChannelEvent['input'], sender = '1', voice: boolean | 'whatsapp' = false): ChannelEvent => ({
    provider: 'telegram', accountId: 'fake-bot', chatId: sender, senderId: sender, eventId: String(++sequence),
    receivedAt: new Date(Date.parse(now) + sequence * 20_000).toISOString(), provenance: 'direct', input,
    ...(voice === 'whatsapp' ? { channel: 'whatsapp' as const }
      : voice ? { channel: 'voice' as const, voiceSession: { id: 'fixture-call', seq: sequence } } : {}),
  });
  const respond = async (event: ChannelEvent) => {
    const reply = await agent.respond(event, account, async () => assert.fail('No audio expected'));
    // As in the worker: a delivered list is recorded with its task references once Telegram accepts the reply.
    if (reply.taskList) await recordGoogleTaskListRead(memory, event, 'fixture-owner', 'fixture-workspace', reply.taskList);
    return reply;
  };
  return {
    api, tasks, events, writes, plannerCalls, expansions, states, rankings, legacy,
    rank(next: Ranker | undefined) { ranker = next; },
    advance(milliseconds: number) { clock += milliseconds; },
    async send(text: string, proposal?: Proposal, sender?: string) {
      if (proposal !== undefined) proposals.set(text, proposal);
      return respond(channelEvent({ kind: 'text', text }, sender));
    },
    /** A turn of a live call: the worker speaks the answer and never sends it to Telegram. */
    async speak(text: string, proposal?: Proposal) {
      if (proposal !== undefined) proposals.set(text, proposal);
      return respond(channelEvent({ kind: 'text', text }, undefined, true));
    },
    /** A WhatsApp Cloud message as the worker passes it on: the owner's canonical Telegram identity, marked for WhatsApp. */
    async whatsapp(text: string, proposal?: Proposal) {
      if (proposal !== undefined) proposals.set(text, proposal);
      return respond(channelEvent({ kind: 'text', text }, undefined, 'whatsapp'));
    },
    async whatsappChoose(reply: AgentReply, prefix: 'tc' | 'tn') {
      const button = reply.buttons?.find((item) => item.data.startsWith(`${prefix}:`));
      assert.ok(button, `The ${prefix} button was missing: ${reply.text}`);
      return respond(channelEvent({ kind: 'decision', data: button.data, callbackId: 'fixture-action' }, undefined, 'whatsapp'));
    },
    async choose(reply: AgentReply, prefix: 'c' | 'd' | 'u' | 'tc' | 'tn', position?: number, sender?: string) {
      const button = reply.buttons?.find((item) => item.data.startsWith(`${prefix}:`)
        && (position === undefined || item.data.endsWith(`:${position}`)));
      assert.ok(button, `The ${prefix} button was missing: ${reply.text}`);
      return respond(channelEvent({ kind: 'decision', data: button.data, callbackId: 'fixture-action' }, sender));
    },
    async press(data: string, sender?: string) {
      return respond(channelEvent({ kind: 'decision', data, callbackId: 'fixture-action' }, sender));
    },
    seedTask(id: string, title: string, day?: string) {
      const item: RawTask = { id, title, status: 'needsAction', ...(day ? { due: `${day}T00:00:00.000Z` } : {}), etag: nextVersion() };
      tasks.set(id, item);
      return item;
    },
    seedEvent(id: string, title: string, start: string, end: string) {
      const item: RawEvent = { id, summary: title, status: 'confirmed', organizer: { self: true }, etag: nextVersion(),
        start: { dateTime: start, timeZone }, end: { dateTime: end, timeZone } };
      events.set(id, item);
      return item;
    },
  };
}

/** The owner's account: the lab task in Google Tasks (date-only via the API) and its 12:30 block in Google Calendar. */
function reportedAccount(options: { legacy?: boolean } = {}) {
  const run = fixture(options);
  run.seedTask('lab-task', lab, '2026-12-09');
  run.seedTask('repos-task', 'Собрать GitHub-репозитории', '2026-12-11');
  run.seedTask('endterm-task', 'endterm routing and switching', '2026-12-11');
  run.seedEvent('lab-block', lab, '2026-12-09T12:30:00+05:00', '2026-12-09T14:00:00+05:00');
  return run;
}

const labId = 'gtask:fixture-binding:my-tasks:lab-task';

test('the reported chat lists the lab once, completes that Google task at once, and can undo it', async () => {
  const run = reportedAccount();
  const listing = await run.send('таски на сегодня какие', today);
  assert.equal(listing.text, `• ${lab} · ср, 9 дек., 12:30`);
  assert.deepEqual(listing.taskList, [{ id: labId, etag: run.tasks.get('lab-task')!.etag }]);

  // «их» names exactly the one task on the list just shown, so it is completed without a preview, like an exact title.
  const receipt = await run.send('отметь их сделанными');
  assert.equal(receipt.text, `Отметил задачу «${lab}» выполненной в Google Tasks.`);
  assert.deepEqual(receipt.buttons?.map(({ text }) => text), ['Отменить изменение']);
  assert.deepEqual(run.plannerCalls, ['таски на сегодня какие']);
  assert.deepEqual(run.writes.map(({ method, path, body }) => ({ method, path, body })), [
    { method: 'PATCH', path: '/tasks/v1/lists/my-tasks/tasks/lab-task', body: { status: 'completed' } },
  ]);
  assert.equal(run.writes[0]?.ifMatch, '"v1"');
  assert.equal(run.tasks.get('lab-task')?.status, 'completed');
  assert.equal(run.tasks.get('repos-task')?.status, 'needsAction');
  assert.equal(run.tasks.get('endterm-task')?.status, 'needsAction');
  assert.equal(run.events.get('lab-block')?.status, 'confirmed');

  const undone = await run.choose(receipt, 'u', 0);
  assert.match(undone.text, /Отменил изменение: «lab work fundamentals of electronics»/u);
  assert.equal(run.tasks.get('lab-task')?.status, 'needsAction');
  assert.deepEqual(run.writes.at(-1)?.body, { status: 'needsAction' });
});

test('the agenda merges a Google task with its timed record but never different tasks or ambiguous groups', () => {
  const task = (id: string, title: string, day: string): Entry => ({ kind: 'task', id: `gtask:b:list:${id}`, title, scheduledAt: day,
    body: null, status: 'open', storageLabel: 'Google Tasks', lastEditedAt: `"${id}"`, url: `https://tasks.google.com/task/${id}` });
  const block = (id: string, title: string, start: string): Entry => ({ kind: 'meeting', id: `gcal:b:${id}`, title, scheduledAt: start,
    body: null, status: 'open', storageLabel: 'Google Calendar', lastEditedAt: `"${id}"`, url: `https://calendar.google.com/event?eid=${id}` });
  const labTask = task('lab', lab, '2026-12-09');
  const labBlock = block('lab', 'Lab work  Fundamentals of Electronics', '2026-12-09T12:30:00+05:00');

  assert.deepEqual(mergeAgendaDuplicates([labTask, labBlock], timeZone), [
    { ...labTask, scheduledAt: '2026-12-09T12:30:00+05:00', url: labBlock.url },
  ]);
  // The same Google task addressed through the default-list alias and through its list is one record.
  const created: Entry = { ...labTask, id: 'gtask:b:lab' };
  assert.deepEqual(mergeAgendaDuplicates([labTask, created], timeZone), [labTask]);
  assert.deepEqual(mergeAgendaDuplicates([labTask, { ...labTask }], timeZone), [labTask]);

  // Two genuinely different tasks with one title on different days stay separate; only the 12:30 day gets the clock.
  const nextLab = task('lab-next', lab, '2026-12-10');
  assert.deepEqual(mergeAgendaDuplicates([labTask, nextLab, labBlock], timeZone).map(({ id, scheduledAt }) => [id, scheduledAt]), [
    [labTask.id, '2026-12-09T12:30:00+05:00'], [nextLab.id, '2026-12-10'],
  ]);
  // Two same-day tasks, two blocks, a different title or an all-day block: nothing is merged.
  const twin = task('lab-twin', lab, '2026-12-09');
  assert.equal(mergeAgendaDuplicates([labTask, twin, labBlock], timeZone).length, 3);
  assert.equal(mergeAgendaDuplicates([labTask, labBlock, block('lab-2', lab, '2026-12-09T16:00:00+05:00')], timeZone).length, 3);
  assert.equal(mergeAgendaDuplicates([labTask, block('other', 'lab work fundamentals of electronics 2', '2026-12-09T12:30:00+05:00')], timeZone).length, 2);
  assert.equal(mergeAgendaDuplicates([labTask, { ...labBlock, scheduledAt: '2026-12-09' }], timeZone).length, 2);
});

test('two different Google tasks with one title on different days are listed and completed separately', async () => {
  const run = fixture();
  run.seedTask('lab-wed', lab, '2026-12-09');
  run.seedTask('lab-thu', lab, '2026-12-10');
  const listing = await run.send('таски на два дня', twoDays);
  assert.equal(listing.text, `• ${lab} · ср, 9 дек.\n• ${lab} · чт, 10 дек.`);
  // The name fits both lines and is not a title, so brAIn offers them one at a time, the earliest first.
  const offer = await run.send('я сделал лабу');
  assert.equal(offer.text, `Не нашёл точно «лабу». Отметить выполненной эту?\n• ${lab} · ср, 9 дек.`);
  assert.equal(run.writes.length, 0);
  const next = await run.choose(offer, 'tn');
  assert.equal(next.text, `Не нашёл точно «лабу». Отметить выполненной эту?\n• ${lab} · чт, 10 дек.`);
  await run.choose(next, 'tc');
  assert.equal(run.tasks.get('lab-thu')?.status, 'completed');
  assert.equal(run.tasks.get('lab-wed')?.status, 'needsAction');

  // A line number keeps the preview it always had.
  const numbered = fixture();
  numbered.seedTask('lab-wed', lab, '2026-12-09');
  numbered.seedTask('lab-thu', lab, '2026-12-10');
  await numbered.send('таски на два дня', twoDays);
  const preview = await numbered.send('отметь вторую выполненной');
  assert.match(preview.text, /Завершить lab work fundamentals of electronics · чт, 10 дек\./u);
  await numbered.choose(preview, 'c');
  assert.equal(numbered.tasks.get('lab-thu')?.status, 'completed');
  assert.equal(numbered.tasks.get('lab-wed')?.status, 'needsAction');
});

// Several tasks at once are confirmed first, as every multi-record write is (write-policy.ts).
test('«их» completes every listed task after one confirmation, and numbered lines select a subset', async () => {
  const run = fixture();
  run.seedTask('report', 'Сдать отчёт по сетям', '2026-12-09');
  run.seedTask('slides', 'Подготовить слайды', '2026-12-09');
  run.seedTask('quiz', 'Пройти тест по физике', '2026-12-09');
  await run.send('таски на сегодня какие', today);
  const preview = await run.send('Отметь 1 и 3 выполненными');
  assert.equal(preview.text.split('\n').filter((line) => line.startsWith('• Завершить')).length, 2);
  assert.doesNotMatch(preview.text, /Подготовить слайды/u);
  const receipt = await run.choose(preview, 'c');
  assert.equal(run.writes.length, 2);
  assert.match(receipt.text, /Сдать отчёт по сетям/u);
  assert.equal(receipt.buttons?.filter(({ data }) => data.startsWith('u:')).length, 2);

  const again = fixture();
  again.seedTask('report', 'Сдать отчёт по сетям', '2026-12-09');
  again.seedTask('slides', 'Подготовить слайды', '2026-12-09');
  await again.send('таски на сегодня какие', today);
  const all = await again.send('отметь их сделанными');
  assert.match(all.text, /Сдать отчёт по сетям[\s\S]*Подготовить слайды|Подготовить слайды[\s\S]*Сдать отчёт по сетям/u);
  await again.choose(all, 'c');
  assert.deepEqual([...again.tasks.values()].map(({ status }) => status), ['completed', 'completed']);
});

test('an ambiguous «их» asks instead of guessing or listing again', async () => {
  // A list that also shows a meeting does not say which lines are meant.
  const run = fixture();
  run.seedTask('report', 'Сдать отчёт по сетям', '2026-12-09');
  run.seedEvent('consult', 'Консультация по проекту', '2026-12-09T16:00:00+05:00', '2026-12-09T17:00:00+05:00');
  const listing = await run.send('таски на сегодня какие', today);
  assert.deepEqual(listing.taskList?.map((item) => item?.id ?? null), ['gtask:fixture-binding:my-tasks:report', null]);
  const mixed = await run.send('отметь их сделанными');
  assert.match(mixed.text, /не только задачи Google Tasks/u);
  assert.equal(mixed.buttons, undefined);
  // The question keeps the list selectable for the corrected request.
  const preview = await run.send('отметь 1 выполненной');
  assert.match(preview.text, /Завершить Сдать отчёт по сетям/u);

  // Without any list on screen «их» has no referent.
  const empty = fixture();
  empty.seedTask('report', 'Сдать отчёт по сетям', '2026-12-09');
  const question = await empty.send('отметь их сделанными');
  assert.match(question.text, /Какие задачи\?/u);
  // Another chat cannot use this chat's list.
  const other = reportedAccount();
  await other.send('таски на сегодня какие', today);
  assert.match((await other.send('отметь их сделанными', undefined, '502')).text, /Какие задачи\?/u);
  // Only the corrected, numbered request prepared a change, and nothing is written before confirmation.
  assert.equal(run.states.size, 1);
  for (const item of [run, empty, other]) assert.equal(item.writes.length, 0);
  for (const item of [empty, other]) assert.equal(item.states.size, 0);
  assert.deepEqual(empty.plannerCalls, []);
});

test('Russian, Kazakh and English follow-ups complete only the listed lab task at once, with undo', async () => {
  const russian = /^Отметил задачу «lab work fundamentals of electronics» выполненной в Google Tasks\.$/u;
  const english = /^Marked “lab work fundamentals of electronics” as done in Google Tasks\.$/u;
  const kazakh = /lab work fundamentals of electronics[\s\S]*орындалды деп белгіледім/u;
  const phrases: Array<[string, RegExp]> = [
    ['mark it done', english], ['mark them as done', english], ['Выполнено', russian], ['отметь её выполненной', russian],
    ['отметь данный таск сделанными', russian], ['орындалды деп белгіле', kazakh], ['оларды орындалды деп белгіле', kazakh],
  ];
  for (const [phrase, receiptText] of phrases) {
    const run = reportedAccount();
    await run.send('таски на сегодня какие', today);
    const receipt = await run.send(phrase);
    assert.match(receipt.text, receiptText, phrase);
    assert.deepEqual(receipt.buttons?.map(({ data }) => data.split(':')[0]), ['u'], phrase);
    assert.deepEqual(run.writes.map(({ path, body }) => [path, body]), [['/tasks/v1/lists/my-tasks/tasks/lab-task', { status: 'completed' }]], phrase);
    assert.deepEqual(run.plannerCalls, ['таски на сегодня какие'], phrase);
  }
  // A name that is not the exact title is offered first, even right after the list.
  for (const phrase of ['я сделал лабу', 'Отметь сделанной лабу по электронике']) {
    const run = reportedAccount();
    await run.send('таски на сегодня какие', today);
    const offer = await run.send(phrase);
    assert.match(offer.text, /^Не нашёл точно «лабу(?: по электронике)?»\. Отметить выполненной эту\?\n• lab work fundamentals of electronics/u, phrase);
    assert.equal(run.writes.length, 0, phrase);
    const receipt = await run.choose(offer, 'tc');
    assert.match(receipt.text, russian, phrase);
    assert.deepEqual(run.writes.map(({ path, body }) => [path, body]), [['/tasks/v1/lists/my-tasks/tasks/lab-task', { status: 'completed' }]], phrase);
  }
});

test('a spoken agenda in a live call keeps no task list, so a later chat «их» asks which tasks', async () => {
  const run = reportedAccount();
  const spoken = await run.speak('таски на сегодня какие', today);
  assert.equal(spoken.text, `• ${lab} · ср, 9 дек., 12:30`);
  assert.equal(spoken.taskList, undefined);
  assert.match((await run.send('отметь их сделанными')).text, /Какие задачи\?/u);
  assert.equal(run.writes.length, 0);
});

test('a change request answered with a listing asks which record to change instead of repeating the list', async () => {
  const run = reportedAccount();
  // A day scope is read without the planner: nothing was due yesterday, so nothing changes.
  const yesterday = await run.send('Отметь вчерашние сделанными', today);
  assert.deepEqual(run.plannerCalls, []);
  assert.equal(yesterday.text, 'На вчера открытых задач нет.');
  // The planner answered this change request with the agenda query, as Gemini did for «отметь их сделанными» without a list.
  const reply = await run.send('Отметь всё, что было вчера', today);
  assert.deepEqual(run.plannerCalls, ['Отметь всё, что было вчера']);
  assert.equal(reply.text, 'Не понял, что именно изменить. Напишите, какую запись и что в ней поменять.');
  assert.equal(reply.taskList, undefined);
  assert.equal(run.writes.length, 0);
});

test('parses plural, numbered, bare and named completion follow-ups without touching other statements', () => {
  const parse = (text: string) => contextualTaskRequest(text, now, timeZone);
  for (const text of ['Отметь их сделанными', 'отметь их как выполненные', 'mark them done', 'Mark them as done', 'complete them',
    'оларды орындалды деп белгіле', 'Отметь сделанными', 'я их сделал', 'they’re done']) {
    assert.deepEqual(parse(text), { kind: 'complete', position: 'all', explicit: true }, text);
  }
  for (const text of ['mark it done', 'Выполнено', 'готово', 'орындалды деп белгіле', 'отметь выполненной']) {
    assert.deepEqual(parse(text), { kind: 'complete', position: 'only', explicit: false }, text);
  }
  assert.deepEqual(parse('Отметь все выполненными'), { kind: 'complete', position: 'all', explicit: false });
  assert.deepEqual(parse('отметь обе выполненными'), { kind: 'complete', position: 'both', explicit: false });
  assert.deepEqual(parse('Отметь 1 и 3 выполненными'), { kind: 'complete', position: [1, 3], explicit: true });
  assert.deepEqual(parse('mark first and second done'), { kind: 'complete', position: [1, 2], explicit: true });
  assert.deepEqual(parse('1 және 2 орындалды деп белгіле'), { kind: 'complete', position: [1, 2], explicit: true });
  assert.deepEqual(parse('перенеси их на завтра'), { kind: 'move', position: 'all', explicit: false, day: '2026-12-10' });
  for (const text of ['Обе сделаны', 'Отметь вчерашние сделанными', 'Я её не сделал', 'Это сделано?', 'отметь 1 и 1 выполненными']) {
    assert.equal(parse(text), null, text);
  }
  assert.equal(contextualNamedCompletion('Я сделал лабу'), 'лабу');
  assert.equal(contextualNamedCompletion('Отметь сделанной лабу по электронике'), 'лабу по электронике');
  assert.equal(contextualNamedCompletion('I finished the lab'), 'lab');
  for (const text of ['отметь их сделанными', 'Проверь, это сделано', 'Я её не сделал', 'покажи таски']) {
    assert.equal(contextualNamedCompletion(text), null, text);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// The second report (2026-12-09): completion always looks at every open task, completes an exact title or a day scope at
// once, and otherwise offers the most similar open tasks one at a time with «✅ Отметить эту» and «➡️ Следующая».

const endterm = 'endterm routing and switching';
const repos = 'Собираем GitHub-репозитории';
const algorithms = 'ендтерм по алгоритмам';
const algorithmsId = '0d9a3c1e-5b7f-4c2a-9e8d-6f1b2a3c4d5e';
const patchOf = (id: string) => ({ method: 'PATCH', path: `/tasks/v1/lists/my-tasks/tasks/${id}`, body: { status: 'completed' } });
const offerText = (reference: string, title: string, day: string) => `Не нашёл точно «${reference}». Отметить выполненной эту?\n• ${title} · ${day}`;

/** The owner's open tasks from the report, plus the legacy record the planner completed by mistake. */
function secondReport(options: { legacy?: boolean } = {}) {
  const run = fixture(options);
  run.seedTask('lab-task', lab, '2026-12-09');
  run.seedTask('endterm-task', endterm, '2026-12-11');
  run.seedTask('repos-task', repos, '2026-12-11');
  run.seedEvent('lab-block', lab, '2026-12-09T12:30:00+05:00', '2026-12-09T14:00:00+05:00');
  run.legacy?.records.set(algorithmsId, { kind: 'task', id: algorithmsId, title: algorithms, body: null, status: 'open',
    scheduledAt: '2026-12-11', lastEditedAt: '2026-12-01T08:00:00.000Z', url: 'https://example.invalid/legacy-task' });
  return run;
}

/** The planner's mistake: it searched memory, got the unrelated legacy record and proposed completing it. */
const proposeAlgorithms = async (input: PlannerInput) => {
  const found = await input.searchMemory?.({ query: 'лаба электроника', kinds: ['task'] }) ?? [];
  const target = found.find((entry) => entry.title === algorithms);
  assert.ok(target, 'The planner stub must see the legacy record, as Gemini did');
  return { kind: 'complete', recordKind: 'task', title: algorithms, targetId: target.id };
};

/** A ranking model that puts the lab first and the endterm second, by title only. */
const rankLabThenEndterm = async (_reference: string, titles: readonly string[]) => [titles.indexOf(lab), titles.indexOf(endterm)];

test('the second report: «сегодняшние таски» completes the one task due today at once, with undo', async () => {
  const run = secondReport({ legacy: true });
  const receipt = await run.send('отметь сегодняшние таски сделанными');
  assert.equal(receipt.text, `Отметил задачу «${lab}» выполненной в Google Tasks.`);
  assert.deepEqual(receipt.buttons?.map(({ text }) => text), ['Отменить изменение']);
  assert.deepEqual(run.plannerCalls, []);
  assert.deepEqual(run.writes.map(({ method, path, body }) => ({ method, path, body })), [patchOf('lab-task')]);
  assert.equal(run.writes[0]?.ifMatch, '"v1"');
  assert.equal(run.tasks.get('endterm-task')?.status, 'needsAction');
  assert.equal(run.tasks.get('repos-task')?.status, 'needsAction');
  assert.equal(run.events.get('lab-block')?.status, 'confirmed');
  assert.deepEqual(run.legacy?.writes, []);
  const undone = await run.choose(receipt, 'u', 0);
  assert.match(undone.text, /Отменил изменение: «lab work fundamentals of electronics»/u);
  assert.equal(run.tasks.get('lab-task')?.status, 'needsAction');

  // Nothing is due tomorrow; two tasks due on Friday are confirmed together, as every multi-record write is.
  assert.equal((await run.send('отметь завтрашние задачи выполненными')).text, 'На завтра открытых задач нет.');
  const friday = fixture();
  friday.seedTask('endterm-task', endterm, '2026-12-09');
  friday.seedTask('repos-task', repos, '2026-12-09');
  friday.seedTask('lab-task', lab, '2026-12-10');
  const preview = await friday.send('отметь сегодняшние таски сделанными');
  assert.equal(preview.text.split('\n').filter((line) => line.startsWith('• Завершить')).length, 2);
  assert.doesNotMatch(preview.text, /lab work/u);
  assert.equal(friday.writes.length, 0);
  await friday.choose(preview, 'c');
  assert.deepEqual(friday.writes.map(({ path }) => path).sort(), [patchOf('endterm-task').path, patchOf('repos-task').path]);
  assert.equal(friday.tasks.get('lab-task')?.status, 'needsAction');
});

test('the second report: «данный таск» after the list completes the lab task and never the planner’s pick', async () => {
  const run = secondReport({ legacy: true });
  const listing = await run.send('какие сегодня таски?', today);
  assert.equal(listing.text, `• ${lab} · ср, 9 дек., 12:30`);
  const receipt = await run.send('отметь данный таск сделанными', proposeAlgorithms);
  assert.equal(receipt.text, `Отметил задачу «${lab}» выполненной в Google Tasks.`);
  assert.deepEqual(run.plannerCalls, ['какие сегодня таски?']);
  assert.deepEqual(run.writes.map(({ method, path, body }) => ({ method, path, body })), [patchOf('lab-task')]);
  assert.deepEqual(run.legacy?.writes, []);
  assert.equal(run.legacy?.records.get(algorithmsId)?.status, 'open');

  // Without a list on screen «данный таск» points at nothing: brAIn asks and never reaches the planner.
  const unseen = secondReport({ legacy: true });
  const question = await unseen.send('отметь данный таск сделанными', proposeAlgorithms);
  assert.match(question.text, /^Открой актуальный список командой \/tasks/u);
  assert.deepEqual(unseen.plannerCalls, []);
  assert.equal(unseen.writes.length, 0);
  assert.deepEqual(unseen.legacy?.writes, []);
});

test('a planner target the author did not name is never written: the similar open tasks are offered instead', async () => {
  const run = secondReport({ legacy: true });
  const offer = await run.send('с лабой по электронике покончено', proposeAlgorithms);
  assert.deepEqual(run.plannerCalls, ['с лабой по электронике покончено']);
  assert.equal(offer.text, offerText('с лабой по электронике покончено', lab, 'ср, 9 дек.'));
  assert.equal(run.writes.length, 0);
  assert.deepEqual(run.legacy?.writes, []);
  const receipt = await run.choose(offer, 'tc');
  assert.equal(receipt.text, `Отметил задачу «${lab}» выполненной в Google Tasks.`);
  assert.deepEqual(run.writes.map(({ method, path, body }) => ({ method, path, body })), [patchOf('lab-task')]);
  assert.deepEqual(run.legacy?.writes, []);

  // A planner target that is the exact title the author wrote is still completed directly.
  const exact = secondReport({ legacy: true });
  const direct = await exact.send(`отметь задачу «${endterm}» выполненной`);
  assert.equal(direct.text, `Отметил задачу «${endterm}» выполненной в Google Tasks.`);
  assert.deepEqual(exact.writes.map(({ method, path, body }) => ({ method, path, body })), [patchOf('endterm-task')]);
  assert.deepEqual(exact.plannerCalls, []);
});

test('the second report: «лабку по электронике» offers the lab first, «Следующая» walks the candidates to the end', async () => {
  const run = secondReport({ legacy: true });
  run.rank(rankLabThenEndterm);
  const offer = await run.send('лабку по электронике отметь сделанным');
  assert.equal(offer.text, offerText('лабку по электронике', lab, 'ср, 9 дек.'));
  assert.deepEqual(offer.buttons?.map(({ text }) => text), ['✅ Отметить эту', '➡️ Следующая']);
  assert.ok(offer.buttons?.every(({ data }) => Buffer.byteLength(data) <= 64));
  assert.equal(offer.edit, undefined);
  assert.deepEqual(run.plannerCalls, []);
  // The model sees the author's words and the titles only: no IDs, notes or dates.
  assert.equal(run.rankings.length, 1);
  assert.equal(run.rankings[0]?.reference, 'лабку по электронике');
  assert.deepEqual([...run.rankings[0]!.titles].sort(), [algorithms, endterm, lab, repos].sort());

  const second = await run.choose(offer, 'tn');
  assert.equal(second.edit, true);
  assert.equal(second.text, offerText('лабку по электронике', endterm, 'пт, 11 дек.'));
  const end = await run.choose(second, 'tn');
  assert.equal(end.edit, true);
  assert.equal(end.text, 'Больше похожих задач нет. Все открытые задачи — /tasks.');
  assert.equal(end.buttons, undefined);
  assert.equal(run.writes.length, 0);
  assert.deepEqual(run.legacy?.writes, []);
});

test('«Отметить эту» completes exactly the candidate shown, edits the prompt into the receipt, and undo restores it', async () => {
  const run = secondReport();
  run.rank(rankLabThenEndterm);
  const offer = await run.send('лабку по электронике отметь сделанным');
  const second = await run.choose(offer, 'tn');
  const receipt = await run.choose(second, 'tc');
  assert.equal(receipt.edit, true);
  assert.equal(receipt.text, `Отметил задачу «${endterm}» выполненной в Google Tasks.`);
  assert.deepEqual(receipt.buttons?.map(({ text }) => text), ['Отменить изменение']);
  assert.deepEqual(run.writes.map(({ method, path, body }) => ({ method, path, body })), [patchOf('endterm-task')]);
  assert.equal(run.writes[0]?.ifMatch, '"v2"');
  assert.equal(run.tasks.get('lab-task')?.status, 'needsAction');
  const undone = await run.choose(receipt, 'u', 0);
  assert.match(undone.text, /Отменил изменение: «endterm routing and switching»/u);
  assert.equal(run.tasks.get('endterm-task')?.status, 'needsAction');

  // On the first candidate the lab itself is completed.
  const first = secondReport();
  const labReceipt = await first.choose(await first.send('лабку по электронике отметь сделанным'), 'tc');
  assert.equal(labReceipt.text, `Отметил задачу «${lab}» выполненной в Google Tasks.`);
  assert.deepEqual(first.writes.map(({ method, path, body }) => ({ method, path, body })), [patchOf('lab-task')]);
});

test('candidate buttons are bound to their owner and state, single-use, and expire after 30 minutes', async () => {
  const run = secondReport();
  run.rank(rankLabThenEndterm);
  const offer = await run.send('лабку по электронике отметь сделанным');
  const complete = offer.buttons!.find(({ data }) => data.startsWith('tc:'))!.data;
  const next = offer.buttons!.find(({ data }) => data.startsWith('tn:'))!.data;

  // Another person (or chat) pressing the same data, and a forged signature, are refused without any write.
  assert.equal((await run.press(complete, '502')).text, 'This button is no longer available.');
  const forged = `${complete.slice(0, -1)}${complete.endsWith('A') ? 'B' : 'A'}`;
  assert.equal((await run.press(forged)).text, 'Эта кнопка больше не действует.');
  assert.equal(run.writes.length, 0);

  // After «Следующая» the first prompt's buttons are stale; the current one completes once and cannot be replayed.
  const second = await run.press(next);
  assert.equal((await run.press(complete)).text, 'Эта кнопка больше не действует.');
  assert.equal((await run.press(next)).text, 'Эта кнопка больше не действует.');
  const current = second.buttons!.find(({ data }) => data.startsWith('tc:'))!.data;
  // An ordinary confirmation button cannot be pointed at a candidate session.
  const [, id] = current.split(':');
  assert.equal((await run.press(`c:${id}`)).text, 'Эта кнопка больше не действует.');
  assert.equal(run.writes.length, 0);
  assert.match((await run.press(current)).text, /^Отметил задачу «endterm routing and switching»/u);
  assert.equal((await run.press(current)).text, 'Эта кнопка больше не действует.');
  assert.deepEqual(run.writes.map(({ path }) => path), [patchOf('endterm-task').path]);

  const late = secondReport();
  const stale = await late.send('лабку по электронике отметь сделанным');
  late.advance(31 * 60_000);
  assert.equal((await late.choose(stale, 'tc')).text, 'Этот выбор устарел. Отправьте запрос ещё раз.');
  assert.equal((await late.choose(stale, 'tn')).text, 'Этот выбор устарел. Отправьте запрос ещё раз.');
  assert.equal(late.writes.length, 0);
});

test('a task completed or changed between the prompt and the press is left alone', async () => {
  const run = secondReport();
  const offer = await run.send('лабку по электронике отметь сделанным');
  const done = run.tasks.get('lab-task')!;
  run.tasks.set('lab-task', { ...done, status: 'completed', completed: now, etag: '"elsewhere"' });
  const reply = await run.choose(offer, 'tc');
  assert.equal(reply.edit, true);
  assert.equal(reply.text, `Задача «${lab}» уже выполнена или изменилась, поэтому я ничего не менял.`);
  assert.equal(run.writes.length, 0);
  assert.equal((await run.choose(offer, 'tc')).text, 'Эта кнопка больше не действует.');

  const renamed = secondReport();
  const prompt = await renamed.send('лабку по электронике отметь сделанным');
  renamed.tasks.set('lab-task', { ...renamed.tasks.get('lab-task')!, title: 'lab work fundamentals of electronics (draft)', etag: '"renamed"' });
  assert.match((await renamed.choose(prompt, 'tc')).text, /уже выполнена или изменилась/u);
  assert.equal(renamed.writes.length, 0);
});

test('without the ranking model, or with invalid model output, brAIn’s own ranking finds the lab task', async () => {
  const run = secondReport({ legacy: true });
  const offer = await run.send('лабку по электронике отметь сделанным');
  assert.equal(run.rankings.length, 1);
  assert.equal(offer.text, offerText('лабку по электронике', lab, 'ср, 9 дек.'));
  // The ranking found nothing else like it, so «Следующая» ends the walk.
  assert.equal((await run.choose(offer, 'tn')).text, 'Больше похожих задач нет. Все открытые задачи — /tasks.');

  const invalid = secondReport();
  invalid.rank(async (_reference, titles) => [99, -1, 1.5, titles.length]);
  const fallback = await invalid.send('лабку по электронике отметь сделанным');
  assert.equal(fallback.text, offerText('лабку по электронике', lab, 'ср, 9 дек.'));
  assert.equal(invalid.writes.length, 0);
});

test('typed answers «1» and «2» work like the two buttons', async () => {
  const run = secondReport();
  run.rank(rankLabThenEndterm);
  await run.send('лабку по электронике отметь сделанным');
  const second = await run.send('2');
  assert.equal(second.text, offerText('лабку по электронике', endterm, 'пт, 11 дек.'));
  assert.equal(second.edit, undefined);
  const receipt = await run.send('1');
  assert.equal(receipt.text, `Отметил задачу «${endterm}» выполненной в Google Tasks.`);
  assert.deepEqual(run.writes.map(({ path }) => path), [patchOf('endterm-task').path]);
});

test('Kazakh and English completions by scope and by similar name', async () => {
  const english = secondReport();
  const offer = await english.send('mark the electronics lab as done');
  assert.match(offer.text, /^I didn’t find “electronics lab” exactly\. Mark this one done\?\n• lab work fundamentals of electronics · /u);
  assert.deepEqual(offer.buttons?.map(({ text }) => text), ['✅ Mark this one', '➡️ Next']);
  assert.equal((await english.choose(offer, 'tn')).text, 'No more similar tasks. All open tasks: /tasks.');
  const todays = secondReport();
  assert.equal((await todays.send("mark today's tasks done")).text, `Marked “${lab}” as done in Google Tasks.`);
  assert.deepEqual(todays.writes.map(({ path }) => path), [patchOf('lab-task').path]);

  const kazakh = secondReport();
  const kazakhOffer = await kazakh.send('электроника зертханасын орындалды деп белгіле');
  assert.match(kazakhOffer.text, /^«электроника зертханасын» дәл табылмады\. Мынаны орындалды деп белгілейін бе\?\n• lab work fundamentals of electronics/u);
  assert.deepEqual(kazakhOffer.buttons?.map(({ text }) => text), ['✅ Осыны белгіле', '➡️ Келесісі']);
  const kazakhReceipt = await kazakh.choose(kazakhOffer, 'tc');
  assert.match(kazakhReceipt.text, /lab work fundamentals of electronics[\s\S]*орындалды деп белгіледім/u);
  assert.deepEqual(kazakh.writes.map(({ path }) => path), [patchOf('lab-task').path]);
  const kazakhToday = secondReport();
  assert.match((await kazakhToday.send('бүгінгі тапсырмаларды орындалды деп белгіле')).text, /орындалды деп белгіледім/u);
  assert.deepEqual(kazakhToday.writes.map(({ path }) => path), [patchOf('lab-task').path]);
});

test('parses day scopes, named completions and answers, and ranks across languages', () => {
  const scope = (text: string) => completionScope(text, now, timeZone);
  assert.deepEqual(scope('отметь сегодняшние таски сделанными'), { scope: 'today', from: '2026-12-09', through: '2026-12-09' });
  assert.deepEqual(scope('Отметь задачи на завтра выполненными'), { scope: 'tomorrow', from: '2026-12-10', through: '2026-12-10' });
  assert.deepEqual(scope('закрой просроченные задачи'), { scope: 'overdue', through: '2026-12-08' });
  assert.deepEqual(scope("mark today's tasks done"), { scope: 'today', from: '2026-12-09', through: '2026-12-09' });
  assert.deepEqual(scope('бүгінгі тапсырмаларды орындалды деп белгіле'), { scope: 'today', from: '2026-12-09', through: '2026-12-09' });
  for (const text of ['какие сегодня таски?', 'сегодняшние таски', 'отметь сегодняшние таски сделанными?', 'напомни про сегодняшние задачи']) {
    assert.equal(scope(text), null, text);
  }

  assert.deepEqual(completionReference('лабку по электронике отметь сделанным'), { reference: 'лабку по электронике' });
  assert.deepEqual(completionReference(`Отметь задачу «${lab}» выполненной`), { reference: lab });
  assert.deepEqual(completionReference('mark the electronics lab as done'), { reference: 'electronics lab' });
  assert.deepEqual(completionReference('я сделал лабу', true), { reference: 'лабу' });
  for (const text of ['отметь данный таск сделанными', 'отметь их сделанными', 'я сделал лабу', 'лабку по электронике сделать?']) {
    assert.equal(completionReference(text), null, text);
  }

  assert.equal(candidateAnswer('1'), 'complete');
  assert.equal(candidateAnswer('Следующая'), 'next');
  assert.equal(candidateAnswer('келесі'), 'next');
  assert.equal(candidateAnswer('ok, and the other one'), null);

  const pool = [lab, endterm, repos, algorithms].map((title, index): Entry => ({ kind: 'task', id: `t${index}`, title, body: null,
    status: 'open', scheduledAt: `2026-12-1${index}` }));
  const titles = (reference: string) => rankCompletionCandidates(reference, pool).map(({ title }) => title);
  assert.deepEqual(titles('лабку по электронике'), [lab]);
  assert.deepEqual(titles('электроника зертханасын'), [lab]);
  assert.deepEqual(titles('эндтерм по сетям'), [endterm, algorithms]);
  assert.deepEqual(titles('репозитории на гитхабе'), [repos]);
  assert.deepEqual(titles('алгосы'), [algorithms]);
  assert.deepEqual(titles('endterm routing and switchng'), [endterm, algorithms]);
  assert.deepEqual(titles('данный таск'), []);
  // Model indices come first; anything outside the titles is ignored.
  assert.deepEqual(rankCompletionCandidates('лабку', pool, [2, 0]).map(({ title }) => title), [repos, lab]);
});

test('a call and a WhatsApp chat get the numbered answers: «1» marks it, «2» shows the next one', async () => {
  const numbered = 'Ответьте «1» — отметить, «2» — следующая.';
  const call = secondReport();
  call.rank(rankLabThenEndterm);
  const spoken = await call.speak('лабку по электронике отметь сделанным');
  assert.equal(spoken.text, `${offerText('лабку по электронике', lab, 'ср, 9 дек.')}\n${numbered}`);
  // The voice line reads the prompt; its buttons go to Telegram, and nothing is confirmed by a bare «да» card.
  const speech = spokenAgentReply(spoken, 'ru');
  assert.equal(speech.pending, null);
  assert.equal(speech.telegram, true);
  assert.match(speech.speech, /Ответьте «1» — отметить, «2» — следующая\./u);
  const next = await call.speak('Два.');
  assert.equal(next.text, `${offerText('лабку по электронике', endterm, 'пт, 11 дек.')}\n${numbered}`);
  const done = await call.speak('один');
  assert.equal(done.text, `Отметил задачу «${endterm}» выполненной в Google Tasks.`);
  assert.deepEqual(call.writes.map(({ path }) => path), [patchOf('endterm-task').path]);

  const chat = secondReport();
  const offer = await chat.whatsapp('лабку по электронике отметь сделанным');
  assert.equal(offer.text, `${offerText('лабку по электронике', lab, 'ср, 9 дек.')}\n${numbered}`);
  // WhatsApp shows the same two choices as native reply buttons.
  const rendered = renderWhatsAppCloudReply(offer, (data) => `bound-${data.slice(0, 2)}`, 'ru');
  assert.deepEqual(rendered.messages.map((message) => message.kind), ['buttons']);
  const buttons = rendered.messages[0]?.kind === 'buttons' ? rendered.messages[0].buttons.map(({ title }) => title) : [];
  assert.deepEqual(buttons, ['✅ Отметить эту', '➡️ Следующая']);
  const receipt = await chat.whatsappChoose(offer, 'tc');
  assert.equal(receipt.text, `Отметил задачу «${lab}» выполненной в Google Tasks.`);
  assert.deepEqual(chat.writes.map(({ path }) => path), [patchOf('lab-task').path]);
  // A typed «1» after a different reply is not an answer to an old prompt.
  const stale = secondReport();
  await stale.whatsapp('лабку по электронике отметь сделанным');
  await stale.whatsapp('Отметь вчерашние сделанными');
  assert.notEqual((await stale.whatsapp('1', today)).text, `Отметил задачу «${lab}» выполненной в Google Tasks.`);
  assert.equal(stale.writes.length, 0);
});
