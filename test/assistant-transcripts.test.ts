// Regression cases from two live Telegram transcripts (2026-12-08). The planner is a deterministic stand-in; no network.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { ActionData, Journal, JournalAction } from '../src/action-journal.js';
import type { ConversationTurn, Entry, EntryInput, Plan, Planner, PlannerInput, Workspace } from '../src/agent-contracts.js';
import { BrainAgent, type AgentAccount, type AgentReply } from '../src/agent.js';
import type { ChannelEvent } from '../src/channels.js';
import type { Clarifications, PendingQuestion } from '../src/clarifications.js';
import type { Conversations } from '../src/conversation-memory.js';

const now = '2026-12-08T10:00:00.000Z';
const rows = [
  '• 18 дек (пт), 08:00-10:00: История искусств и дизайна, ауд. 301',
  '• 19 дек (сб), 11:00-13:00: Основы фотографии, ауд. 210',
  '• 20 дек (вс), 14:00-16:00: Архитектура и урбанистика, ауд. 301',
  '• 23 дек (ср), 08:00-10:00: Введение в киноведение, ауд. 301',
  '• 23 дек (ср), 16:00-18:00: Основы композиции, ауд. 404',
].join('\n');
const starts = ['2026-12-18T08:00', '2026-12-19T11:00', '2026-12-20T14:00', '2026-12-23T08:00', '2026-12-23T16:00']
  .map((local) => Date.parse(`${local}:00+05:00`));
const owner = (message: ChannelEvent) => JSON.stringify([message.provider, message.accountId, message.chatId, message.senderId]);
const cyrillic = /[а-яё]/iu;

type Step = Plan | ((input: PlannerInput) => Plan);

function fixture(account: Partial<AgentAccount> = {}) {
  let sequence = 0;
  const actions = new Map<string, JournalAction>();
  const sources = new Map<string, string>();
  const journal: Journal = {
    find: async (message) => structuredClone(actions.get(sources.get(owner(message) + message.eventId) ?? '') ?? null),
    get: async (message, id) => {
      const action = actions.get(id);
      return action?.ownerKey === owner(message) ? structuredClone(action) : null;
    },
    recent: async (message) => [...actions.values()].filter((action) => action.ownerKey === owner(message)).reverse(),
    prepare: async (message, data: ActionData) => {
      const action = { ...structuredClone(data), id: randomUUID(), ownerKey: owner(message), version: 0 };
      actions.set(action.id, action);
      sources.set(owner(message) + message.eventId, action.id);
      return structuredClone(action);
    },
    save: async (previous, data) => {
      if (actions.get(previous.id)?.version !== previous.version) return null;
      const action = { ...structuredClone(data), id: previous.id, ownerKey: previous.ownerKey, version: previous.version + 1 };
      actions.set(action.id, action);
      return structuredClone(action);
    },
  };
  const turns: ConversationTurn[] = [];
  const conversations: Conversations = {
    recent: async () => structuredClone(turns.slice(-12)),
    save: async (message, userText, replyText) => {
      turns.push({ role: 'user', text: userText, receivedAt: message.receivedAt },
        { role: 'assistant', text: replyText, receivedAt: message.receivedAt });
    },
    purge: async () => {},
  };
  const pending = new Map<string, PendingQuestion & { eventId: string }>();
  const clarifications: Clarifications = {
    claim: async (message) => {
      const question = pending.get(owner(message));
      return question ? { ...structuredClone(question), sameRequest: question.eventId === message.eventId } : null;
    },
    save: async (message, question, context) => {
      if (message.input.kind === 'decision') return;
      pending.set(owner(message), { input: message.input, receivedAt: message.receivedAt, question, eventId: message.eventId,
        sameRequest: false, ...structuredClone(context) });
    },
    release: async () => {},
    discard: async (message) => { pending.delete(owner(message)); },
  };
  const steps: Step[] = [];
  const inputs: PlannerInput[] = [];
  const planner: Planner = {
    async plan(input) {
      inputs.push(input);
      const step = steps.shift();
      if (!step) assert.fail(`Unexpected planner call for ${JSON.stringify(input.content.kind === 'text' ? input.content.text : 'audio')}`);
      return typeof step === 'function' ? step(input) : step;
    },
  };
  const created: EntryInput[] = [];
  const byAction = new Map<string, Entry>();
  const queryResults: Entry[] = [];
  const workspace: Workspace = {
    findByTitle: async () => [],
    findByAction: async (_kind, actionId) => structuredClone(byAction.get(actionId) ?? null),
    create: async (input, actionId) => {
      created.push(structuredClone(input));
      const entry: Entry = { ...structuredClone(input), id: randomUUID(), status: 'open', url: 'https://www.notion.so/' + randomUUID() };
      byAction.set(actionId, entry);
      return structuredClone(entry);
    },
    get: async () => null,
    update: async () => assert.fail('These transcripts never change an existing record'),
    archive: async () => assert.fail('These transcripts never archive records'),
    query: async () => structuredClone(queryResults),
  };
  const reminders: Parameters<NonNullable<AgentAccount['scheduleReminder']>>[0][] = [];
  const agent = new BrainAgent(planner, journal, () => Date.parse(now) + 60_000, clarifications, conversations);
  const settings: AgentAccount = {
    workspace, timezone: 'Asia/Almaty', workspaceKey: 'notion-workspace', subjectKey: 'subject',
    connections: { google: false, notion: true },
    prepareCreate: async (entry) => entry,
    scheduleReminder: async (request) => { reminders.push(request); return true; },
    ...account,
  };
  const event = (input: ChannelEvent['input']): ChannelEvent => ({
    provider: 'telegram', accountId: 'transcript', senderId: '42', chatId: '42', eventId: String(++sequence),
    receivedAt: new Date(Date.parse(now) + sequence * 1000).toISOString(), provenance: 'direct', input,
  });
  const voice = async () => assert.fail('These transcripts are typed');
  return {
    steps, inputs, created, reminders, queryResults, pending,
    send: (text: string): Promise<AgentReply> => agent.respond(event({ kind: 'text', text }), settings, voice),
    press: (data: string): Promise<AgentReply> => agent.respond(event({ kind: 'decision', callbackId: randomUUID(), data }), settings, voice),
  };
}

const confirm = (reply: AgentReply) => {
  const data = reply.buttons?.find((button) => button.data.startsWith('c:'))?.data;
  assert.ok(data, reply.text);
  return data;
};

test('transcript 1: «что ты умеешь» gets a short assistant answer with natural examples, not commands', async () => {
  const run = fixture();
  const reply = await run.send('что ты умеешь');
  assert.doesNotMatch(reply.text, /(^|\s)\/[a-z]/u);
  assert.match(reply.text, /Что у меня сегодня/u);
  assert.match(reply.text, /Подключите Google/u);
  assert.ok(reply.text.split('\n').length <= 8);
  assert.deepEqual(reply.buttons?.map(({ data }) => data), ['g:connect']);
  assert.equal(run.inputs.length, 0);
  const english = await run.send('What can you do?');
  assert.match(english.text, /What do I have today/u);
  assert.doesNotMatch(english.text, cyrillic);
});

test('transcript 1: a dated list with «напомни за день до них» is one preview, then events and a reminder a day before each', async () => {
  const run = fixture();
  const preview = await run.send(`составь мне расписание сессий и напомни за день до них\n${rows}`);
  assert.equal(run.inputs.length, 0, 'the times are in the list, so no question and no model call');
  assert.doesNotMatch(preview.text, /точное время|На какое/u);
  for (const title of ['История искусств', 'Основы фотографии', 'Архитектура', 'киноведение', 'Основы композиции']) {
    assert.match(preview.text, new RegExp(title, 'u'));
  }
  assert.match(preview.text, /Google не подключён, поэтому добавлю это в Notion/u);
  assert.match(preview.text, /напомню здесь за день до начала каждого/u);
  assert.equal(run.created.length, 0);

  const receipt = await run.press(confirm(preview));
  assert.deepEqual(run.created.map(({ scheduledAt }) => Date.parse(scheduledAt!)), starts);
  assert.deepEqual(run.created.map(({ durationMinutes }) => durationMinutes), [120, 120, 120, 120, 120]);
  assert.deepEqual(run.reminders.map(({ at }) => at.getTime()), starts.map((start) => start - 86_400_000));
  assert.ok(run.reminders.every(({ language, timezone, message }) => language === 'ru' && timezone === 'Asia/Almaty' && message.length <= 240));
  assert.match(run.reminders[0]!.message, /История искусств/u);
  assert.match(receipt.text, /Напомню за день до каждого из 5 событий/u);

  // A repeated tap returns the same reminders instead of adding new ones.
  await run.press(confirm(preview));
  assert.equal(run.created.length, 5);
  assert.deepEqual(new Set(run.reminders.map(({ key }) => key)).size, 5);
});

test('transcript 1: a reminder request without a lead time asks once, and the short answer completes the list', async () => {
  const run = fixture();
  const question = await run.send(`добавь это в календарь и напомни о них\n${rows}`);
  assert.match(question.text, /За сколько до каждого события напомнить/u);
  const preview = await run.send('за день');
  assert.equal(run.inputs.length, 0);
  assert.match(preview.text, /напомню здесь за день до начала каждого/u);
  assert.ok(preview.buttons?.some(({ data }) => data.startsWith('c:')));
});

test('transcript 2: “Add it to my schedule” with a Russian list replies in English and never asks for listed times', async () => {
  const run = fixture();
  const preview = await run.send(`Add it to my schedule\n${rows}`);
  assert.equal(run.inputs.length, 0);
  assert.doesNotMatch(preview.text, /На какое точное время/u);
  const ownLines = preview.text.split('\n').filter((line) => !line.startsWith('•'));
  assert.ok(ownLines.length > 0);
  for (const line of ownLines) assert.doesNotMatch(line, cyrillic, line);
  assert.match(preview.text, /Google isn’t connected, so these will go to Notion/u);
  assert.equal((preview.text.match(/^• /gmu) ?? []).length, 5);

  // Resending the same list is the same preview, not the same question again.
  const again = await run.send(`Add it to my schedule\n${rows}`);
  assert.doesNotMatch(again.text, /exact time|точное время/u);
  assert.ok(again.buttons?.some(({ data }) => data.startsWith('c:')));

  const unlinked = fixture({ connections: { google: false, notion: false } });
  const connect = await unlinked.send(`Add it to my schedule\n${rows}`);
  assert.match(connect.text, /connect Google/u);
  assert.doesNotMatch(connect.text, cyrillic);
  assert.deepEqual(connect.buttons?.map(({ data }) => data), ['g:connect']);
});

test('transcript 2: “8 am to 10 am” answers the pending question with the original request in context', async () => {
  const run = fixture();
  const original = 'Add the Probability lecture on Dec 18 and the Networks lecture on Dec 19 to my schedule';
  run.steps.push({ kind: 'clarify', question: 'What time do the lectures start and end?' });
  const question = await run.send(original);
  assert.equal(question.text, 'What time do the lectures start and end?');
  run.steps.push((input) => {
    assert.equal(input.content.kind === 'text' && input.content.text, '8 am to 10 am');
    assert.equal(input.earlierTurn?.content.kind === 'text' && input.earlierTurn.content.text, original);
    assert.equal(input.earlierTurn?.question, 'What time do the lectures start and end?');
    assert.equal(input.replyLanguage, 'en');
    // The model may answer with compound creates quoting the earlier request: they become one validated batch.
    return { kind: 'compound', steps: [
      { quote: 'Add the Probability lecture on Dec 18', operation: { kind: 'create', entry: { kind: 'meeting', title: 'Probability lecture',
        scheduledAt: '2026-12-18T08:00:00+05:00', body: null, timeEvidence: { source: 'current', quote: '8 am' } } } },
      { quote: 'the Networks lecture on Dec 19', operation: { kind: 'create', entry: { kind: 'meeting', title: 'Networks lecture',
        scheduledAt: '2026-12-19T08:00:00+05:00', body: null, timeEvidence: { source: 'current', quote: '8 am' } } } },
    ] };
  });
  const preview = await run.send('8 am to 10 am');
  assert.doesNotMatch(preview.text, /exact record title/u);
  assert.match(preview.text, /Probability lecture/u);
  assert.match(preview.text, /Networks lecture/u);
  assert.doesNotMatch(preview.text, cyrillic);
  assert.ok(preview.buttons?.some(({ data }) => data.startsWith('c:')));
  assert.equal(run.created.length, 0);

  // A compound step whose quoted day disagrees with its date is still refused, without the old canned reply.
  const guarded = fixture();
  guarded.steps.push({ kind: 'clarify', question: 'What time?' });
  await guarded.send(original);
  guarded.steps.push({ kind: 'compound', steps: [
    { quote: 'Add the Probability lecture on Dec 18', operation: { kind: 'create', entry: { kind: 'meeting', title: 'Probability lecture',
      scheduledAt: '2026-12-20T08:00:00+05:00', body: null, timeEvidence: { source: 'current', quote: '8 am' } } } },
    { quote: 'the Networks lecture on Dec 19', operation: { kind: 'create', entry: { kind: 'meeting', title: 'Networks lecture',
      scheduledAt: '2026-12-19T08:00:00+05:00', body: null, timeEvidence: { source: 'current', quote: '8 am' } } } },
  ] });
  const refused = await guarded.send('8 am to 10 am');
  assert.equal(refused.buttons?.some(({ data }) => data.startsWith('c:')) ?? false, false);
  assert.doesNotMatch(refused.text, /exact record title|точное название/u);
  assert.equal(guarded.created.length, 0);
});

test('the same question is never sent twice: reworded with a cancel button, then set aside', async () => {
  const run = fixture();
  const ask = { kind: 'clarify', question: 'Which room should I book?' } as const;
  run.steps.push(ask, ask, ask);
  assert.equal((await run.send('Book a room for the demo')).text, ask.question);
  const second = await run.send('the big one');
  assert.notEqual(second.text, ask.question);
  assert.match(second.text, /Which room should I book\?/u);
  assert.deepEqual(second.buttons?.map(({ data }) => data), ['q:x']);
  // The planner saw the original request together with every answer so far.
  const third = await run.send('the one upstairs');
  assert.equal(run.inputs[2]?.earlierTurn?.content.kind === 'text' && run.inputs[2].earlierTurn.content.text,
    'Book a room for the demo\nthe big one');
  assert.match(third.text, /set this request aside/u);
  assert.equal(run.pending.size, 0);

  const cancel = fixture();
  cancel.steps.push(ask, ask);
  await cancel.send('Book a room for the demo');
  const reworded = await cancel.send('the big one');
  assert.match((await cancel.press(reworded.buttons![0]!.data)).text, /dropped that request/u);
  assert.equal(cancel.pending.size, 0);
});

test('«там написано» re-reads the original request instead of repeating the question', async () => {
  const run = fixture();
  run.steps.push({ kind: 'create', entry: { kind: 'meeting', title: 'Звонок с Асаном', scheduledAt: '2026-12-09T15:00:00+05:00', body: null } });
  const question = await run.send('Добавь звонок с Асаном завтра в 15:00');
  assert.match(question.text, /На какое точное время/u);
  run.steps.push((input) => {
    assert.match(input.earlierTurn?.content.kind === 'text' ? input.earlierTurn.content.text : '', /15:00/u);
    return { kind: 'create', entry: { kind: 'meeting', title: 'Звонок с Асаном', scheduledAt: '2026-12-09T15:00:00+05:00', body: null,
      timeEvidence: { source: 'earlier', quote: '15:00' } } };
  });
  const reply = await run.send('там написано');
  assert.doesNotMatch(reply.text, /На какое точное время/u);
  assert.match(reply.text, /Звонок с Асаном/u);
});

test('transcript 1: «что у меня сегодня» without Google says so and offers to connect instead of an empty Notion', async () => {
  const run = fixture();
  const agenda: Plan = { kind: 'query', query: { query: 'agenda', start: '2026-12-08T00:00:00+05:00', end: '2026-12-09T00:00:00+05:00' } };
  run.steps.push(agenda);
  const empty = await run.send('что у меня сегодня');
  assert.doesNotMatch(empty.text, /В Notion нет подходящих записей/u);
  assert.match(empty.text, /Google не подключён/u);
  assert.deepEqual(empty.buttons?.map(({ data }) => data), ['g:connect']);

  run.queryResults.push({ id: 'n1', kind: 'meeting', title: 'Консультация', scheduledAt: '2026-12-08T17:00:00+05:00', body: null, status: 'open' });
  run.steps.push(agenda);
  const listed = await run.send('что у меня сегодня?');
  assert.match(listed.text, /Консультация/u);
  assert.match(listed.text, /только из Notion/u);
});
