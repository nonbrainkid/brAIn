import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Journal, JournalAction } from '../src/action-journal.js';
import { parsePlan, type ConversationTurn, type Entry } from '../src/agent-contracts.js';
import { BrainAgent, type AgentAccount, type AgentReply } from '../src/agent.js';
import { AssistantWorkspace, mergeAgendaDuplicates } from '../src/assistant-workspace.js';
import type { ChannelEvent } from '../src/channels.js';
import type { Clarifications, PendingQuestion } from '../src/clarifications.js';
import type { Conversations } from '../src/conversation-memory.js';
import { GoogleApi } from '../src/google-api.js';
import { recordGoogleTaskListRead } from '../src/google-commands.js';
import { contextualNamedCompletion, contextualTaskRequest } from '../src/google-task-context.js';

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

function fixture() {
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
  const workspace = new AssistantWorkspace({ now, timezone: timeZone, google: api });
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
  const proposals = new Map<string, unknown>();
  const plannerCalls: string[] = [];
  const expansions: string[] = [];
  const agent = new BrainAgent({ async plan({ content }) {
    assert.equal(content.kind, 'text');
    plannerCalls.push(content.text);
    assert.ok(proposals.has(content.text), `No planner call expected for ${content.text}`);
    return parsePlan(proposals.get(content.text));
  } }, journal, () => Date.parse(now), clarifications, memory);
  const account: AgentAccount = { workspace, timezone: timeZone, workspaceKey: 'fixture-workspace',
    expandTaskQuery: async (reference) => {
      expansions.push(reference);
      return reference === 'лабу по электронике' ? ['lab work electronics'] : [];
    } };
  let sequence = 0;
  const channelEvent = (input: ChannelEvent['input'], sender = '1', voice = false): ChannelEvent => ({
    provider: 'telegram', accountId: 'fake-bot', chatId: sender, senderId: sender, eventId: String(++sequence),
    receivedAt: new Date(Date.parse(now) + sequence * 20_000).toISOString(), provenance: 'direct', input,
    ...(voice ? { channel: 'voice' as const, voiceSession: { id: 'fixture-call', seq: sequence } } : {}),
  });
  const respond = async (event: ChannelEvent) => {
    const reply = await agent.respond(event, account, async () => assert.fail('No audio expected'));
    // As in the worker: a delivered list is recorded with its task references once Telegram accepts the reply.
    if (reply.taskList) await recordGoogleTaskListRead(memory, event, 'fixture-owner', 'fixture-workspace', reply.taskList);
    return reply;
  };
  return {
    api, tasks, events, writes, plannerCalls, expansions, states,
    async send(text: string, proposal?: unknown, sender?: string) {
      if (proposal !== undefined) proposals.set(text, proposal);
      return respond(channelEvent({ kind: 'text', text }, sender));
    },
    /** A turn of a live call: the worker speaks the answer and never sends it to Telegram. */
    async speak(text: string, proposal?: unknown) {
      if (proposal !== undefined) proposals.set(text, proposal);
      return respond(channelEvent({ kind: 'text', text }, undefined, true));
    },
    async choose(reply: AgentReply, prefix: 'c' | 'd' | 'u', position?: number) {
      const button = reply.buttons?.find((item) => item.data.startsWith(`${prefix}:`)
        && (position === undefined || item.data.endsWith(`:${position}`)));
      assert.ok(button, `The ${prefix} button was missing: ${reply.text}`);
      return respond(channelEvent({ kind: 'decision', data: button.data, callbackId: 'fixture-action' }));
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
function reportedAccount() {
  const run = fixture();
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
  // The name fits both lines, so brAIn asks; a line number keeps the preview it always had.
  assert.equal((await run.send('я сделал лабу')).text, 'Какая задача из списка? Повтори запрос с её номером.');
  assert.equal(run.writes.length, 0);
  const preview = await run.send('отметь вторую выполненной');
  assert.match(preview.text, /Завершить lab work fundamentals of electronics · чт, 10 дек\./u);
  await run.choose(preview, 'c');
  assert.equal(run.tasks.get('lab-thu')?.status, 'completed');
  assert.equal(run.tasks.get('lab-wed')?.status, 'needsAction');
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
    ['я сделал лабу', russian], ['Отметь сделанной лабу по электронике', russian],
    ['орындалды деп белгіле', kazakh], ['оларды орындалды деп белгіле', kazakh],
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
  // The planner answered this change request with the agenda query, as Gemini did for «отметь их сделанными» without a list.
  const reply = await run.send('Отметь вчерашние сделанными', today);
  assert.deepEqual(run.plannerCalls, ['Отметь вчерашние сделанными']);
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
