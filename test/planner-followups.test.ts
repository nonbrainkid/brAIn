import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { ActionData, Journal, JournalAction } from '../src/action-journal.js';
import type { ConversationTurn, Entry, EntryInput, Plan, PlannerInput, Workspace } from '../src/agent-contracts.js';
import { BrainAgent, type AgentAccount } from '../src/agent.js';
import { agentMessages } from '../src/agent-messages.js';
import type { ChannelEvent } from '../src/channels.js';
import type { Clarifications, PendingQuestion } from '../src/clarifications.js';
import type { Conversations } from '../src/conversation-memory.js';

// Stage 0 planner bugs from docs/SMART_PLANNER.md: silent voice and stale context (7), lost details (2), room and title (3).
const timezone = 'Asia/Almaty';
const start = Date.parse('2026-12-12T08:00:00.000Z');
const minutes = (value: number) => new Date(start + value * 60_000).toISOString();
const firstRequest = '23 декабря в 14:00 304 кабинет электроника группа до нас';
const followUp = 'добавь в расписание с номером кабинета чтобы я у другой группы взял инфу какие вопросы придут на файнал';
const title = 'Электроника: узнать у другой группы вопросы к файналу';
const scheduledAt = '2026-12-23T14:00:00+05:00';

function message(id: string, at: string, input: ChannelEvent['input'], extra: Partial<ChannelEvent> = {}): ChannelEvent {
  return { provider: 'telegram', accountId: 'followup-test', senderId: '501', chatId: '501', eventId: id, receivedAt: at,
    provenance: 'direct', input, ...extra };
}
const text = (id: string, at: string, words: string) => message(id, at, { kind: 'text', text: words });
const voice = (id: string, at: string, extra: Partial<ChannelEvent> = {}) =>
  message(id, at, { kind: 'voice', fileId: 'fixture-voice-' + id, durationSeconds: 18 }, extra);
const owner = (event: ChannelEvent) => JSON.stringify([event.provider, event.accountId, event.chatId, event.senderId]);

function fixture(account: Partial<AgentAccount> = {}) {
  const actions: JournalAction[] = [];
  const sources = new Map<string, string>();
  const journal: Journal = {
    find: async (event) => structuredClone(actions.find(({ id }) => id === sources.get(owner(event) + event.eventId)) ?? null),
    get: async (event, id) => structuredClone(actions.find((action) => action.id === id && action.ownerKey === owner(event)) ?? null),
    recent: async (event) => structuredClone(actions.filter((action) => action.ownerKey === owner(event)).reverse()),
    prepare: async (event, data) => {
      const action = { ...structuredClone(data), id: randomUUID(), ownerKey: owner(event), version: 0 };
      actions.push(action);
      sources.set(owner(event) + event.eventId, action.id);
      return structuredClone(action);
    },
    save: async (previous, data) => {
      const index = actions.findIndex(({ id, version }) => id === previous.id && version === previous.version);
      if (index === -1) return null;
      actions[index] = { ...structuredClone(data), id: previous.id, ownerKey: previous.ownerKey, version: previous.version + 1 };
      return structuredClone(actions[index]!);
    },
  };
  const exchanges: { eventId: string; turns: ConversationTurn[] }[] = [];
  const conversations: Conversations = {
    recent: async (event) => structuredClone(exchanges.filter(({ eventId }) => eventId !== event.eventId).slice(-6)
      .flatMap(({ turns }) => turns)),
    save: async (event, userText, replyText) => {
      exchanges.push({ eventId: event.eventId, turns: [{ role: 'user', text: userText, receivedAt: event.receivedAt },
        { role: 'assistant', text: replyText, receivedAt: event.receivedAt }] });
    },
    purge: async () => {},
  };
  let pending: (PendingQuestion & { eventId: string }) | null = null;
  const clarified = { claims: 0, releases: 0 };
  const clarifications: Clarifications = {
    claim: async (event) => {
      clarified.claims++;
      return pending ? { ...pending, sameRequest: pending.eventId === event.eventId } : null;
    },
    save: async (event, question, context) => {
      if (event.input.kind !== 'decision') pending = { input: event.input, receivedAt: event.receivedAt, question, sameRequest: false,
        eventId: event.eventId, ...context };
    },
    release: async () => { clarified.releases++; },
  };
  const created: { input: EntryInput; actionId: string }[] = [];
  const workspace: Workspace = {
    findByTitle: async () => [],
    findByAction: async (_kind, actionId) => {
      const found = created.find((write) => write.actionId === actionId);
      return found ? { ...structuredClone(found.input), id: 'created-' + actionId, status: 'open' } : null;
    },
    create: async (input, actionId) => {
      created.push({ input: structuredClone(input), actionId });
      return { ...structuredClone(input), id: 'created-' + actionId, status: 'open' } satisfies Entry;
    },
    get: async () => null,
    update: async () => assert.fail('No existing record changes in these scenarios'),
    archive: async () => assert.fail('No archive in these scenarios'),
    query: async () => assert.fail('No agenda query in these scenarios'),
  };
  const inputs: PlannerInput[] = [];
  const planner = { next: (async () => assert.fail('No planner call expected')) as (input: PlannerInput) => Promise<Plan> };
  const agent = new BrainAgent({ plan: async (input) => { inputs.push(input); return planner.next(input); } }, journal,
    () => start, clarifications, conversations);
  const fullAccount: AgentAccount = { workspace, timezone, ...account };
  return {
    actions, exchanges, created, inputs, planner, clarified, journal,
    get pending() { return pending; },
    set pending(value) { pending = value; },
    send: (event: ChannelEvent, overrides: Partial<AgentAccount> = {}) => agent.respond(event, { ...fullAccount, ...overrides },
      async (id) => ({ bytes: Buffer.from('fixture audio ' + id), mimeType: 'audio/ogg' })),
  };
}

type Run = ReturnType<typeof fixture>;

/** The first request was refused (busy) and remembered in chat; nothing was written. */
async function refusedFirstRequest(run: Run, at = minutes(0), stage: 'rejected' | 'applied' = 'rejected') {
  const first = text('1', at, firstRequest);
  run.exchanges.push({ eventId: first.eventId, turns: [{ role: 'user', text: firstRequest, receivedAt: at },
    { role: 'assistant', text: '[Reply delivered]', receivedAt: at }] });
  const data: ActionData = { approval: 'accepted', confirmBy: start + 600_000, requestReceivedAt: at,
    mutations: [{ kind: 'create', input: { kind: 'meeting', title: 'электроника группа до нас', scheduledAt, body: null } }],
    results: [stage === 'rejected' ? { stage, blockedBy: 'busy' } : { stage }] };
  await run.journal.prepare(first, data);
}

const continuedMeeting: Plan = { kind: 'create', entry: { kind: 'meeting', title, scheduledAt, body: null, location: 'кабинет 304',
  timeEvidence: { source: 'continued', quote: '14:00', historyIndex: 0 } } };

test('a follow-up to a refused request keeps its date, time and room, and the room goes to the location field', async () => {
  const run = fixture({ language: 'ru' });
  await refusedFirstRequest(run);
  run.planner.next = async (input) => {
    assert.equal(input.conversation?.[0]?.text, firstRequest);
    return continuedMeeting;
  };
  const reply = await run.send(text('2', minutes(2), followUp));
  assert.equal(run.created.length, 1, reply.text);
  assert.equal(run.created[0]!.input.title, title);
  assert.equal(run.created[0]!.input.location, 'кабинет 304');
  assert.equal(run.created[0]!.input.scheduledAt, scheduledAt);
  assert.equal(run.pending, null);
});

test('a follow-up does not repeat a request that was already written, nor one from outside the active exchange', async () => {
  const written = fixture({ language: 'ru' });
  await refusedFirstRequest(written, minutes(0), 'applied');
  written.planner.next = async () => continuedMeeting;
  assert.equal((await written.send(text('2', minutes(2), followUp))).text, agentMessages('ru').meetingTimeNeeded(title));
  assert.equal(written.created.length, 0);

  const late = fixture({ language: 'ru' });
  await refusedFirstRequest(late, minutes(-61));
  late.planner.next = async () => continuedMeeting;
  assert.equal((await late.send(text('2', minutes(0), followUp))).text, agentMessages('ru').meetingTimeNeeded(title));
  assert.equal(late.created.length, 0);
});

test('a bare «14:00» answer to the time question completes the request with the date stated before', async () => {
  const run = fixture({ language: 'ru' });
  await refusedFirstRequest(run);
  // The model could not justify a clock for the follow-up, so brAIn asks for one.
  run.planner.next = async () => ({ kind: 'create', entry: { kind: 'meeting', title, scheduledAt, body: null, location: 'кабинет 304',
    timeEvidence: { source: 'user-history', quote: '14:00', historyIndex: 0, referenceQuote: 'с номером кабинета' } } });
  assert.equal((await run.send(text('2', minutes(2), followUp))).text, agentMessages('ru').meetingTimeNeeded(title));
  assert.ok(run.pending);
  run.planner.next = async (input) => {
    assert.equal(input.earlierTurn?.content.kind === 'text' && input.earlierTurn.content.text, followUp);
    assert.deepEqual(input.conversation?.filter(({ role }) => role === 'user').map(({ text: words }) => words), [firstRequest, followUp]);
    return { kind: 'create', entry: { kind: 'meeting', title, scheduledAt, body: null, location: 'кабинет 304',
      timeEvidence: { source: 'current', quote: '14:00' } } };
  };
  await run.send(text('3', minutes(3), '14:00'));
  assert.deepEqual(run.created.map(({ input }) => [input.title, input.scheduledAt, input.location]), [[title, scheduledAt, 'кабинет 304']]);
});

test('“add it to exactly that time” uses the most recent time the author stated, never an older one', async () => {
  const run = fixture({ language: 'en' });
  await refusedFirstRequest(run);
  run.exchanges.push({ eventId: '3', turns: [{ role: 'user', text: '14:00', receivedAt: minutes(3) },
    { role: 'assistant', text: '[Reply delivered]', receivedAt: minutes(3) }] });
  const thatTime = (historyIndex: number, quote: string, at: string): Plan => ({ kind: 'create', entry: { kind: 'meeting', title,
    scheduledAt: at, body: null, location: 'кабинет 304',
    timeEvidence: { source: 'user-history', quote, historyIndex, referenceQuote: 'to exactly that time' } } });
  run.planner.next = async () => thatTime(2, '14:00', scheduledAt);
  await run.send(text('4', minutes(4), 'add it to exactly that time please'));
  assert.deepEqual(run.created.map(({ input }) => input.scheduledAt), [scheduledAt]);

  const changed = fixture({ language: 'en' });
  await refusedFirstRequest(changed);
  changed.exchanges.push({ eventId: '3', turns: [{ role: 'user', text: 'no, 16:00', receivedAt: minutes(3) },
    { role: 'assistant', text: '[Reply delivered]', receivedAt: minutes(3) }] });
  changed.planner.next = async () => thatTime(0, '14:00', scheduledAt);
  assert.equal((await changed.send(text('4', minutes(4), 'add it to exactly that time please'))).text,
    agentMessages('en').meetingTimeNeeded(title));
  assert.equal(changed.created.length, 0);
});

test('a silent voice note gets “I couldn’t hear”, does nothing and keeps the pending question open', async () => {
  const run = fixture();
  // Yesterday's unanswered question and its topic are still in chat history.
  run.exchanges.push({ eventId: '0', turns: [{ role: 'user', text: 'электроника 304 кабинет', receivedAt: minutes(-22 * 60) },
    { role: 'assistant', text: 'What exact time should I use for «электроника 304 кабинет»?', receivedAt: minutes(-22 * 60) }] });
  run.pending = { input: { kind: 'text', text: 'Lab review on Friday' }, receivedAt: minutes(-5), question: 'What time?',
    sameRequest: false, eventId: 'earlier' };
  run.planner.next = async () => ({ kind: 'no-speech' });
  const reply = await run.send(voice('5', minutes(0), { languageHint: 'ru' }));
  assert.equal(reply.text, 'Не расслышал — в голосовом только тишина. Повторите, пожалуйста.');
  assert.equal(run.created.length, 0);
  assert.equal(run.actions.length, 0);
  assert.equal(run.clarified.releases, 1);
  assert.equal(run.exchanges.length, 1, 'silence is not remembered as a turn');

  // A planner that still reports a wordless transcript and a proposal from history is stopped the same way.
  const defensive = fixture({ language: 'en' });
  defensive.planner.next = async (input) => {
    await input.reportTranscript?.(' [silence] ');
    return continuedMeeting;
  };
  assert.equal((await defensive.send(voice('6', minutes(0)))).text, agentMessages('en').noSpeech);
  assert.equal(defensive.created.length, 0);
  assert.equal(defensive.exchanges.length, 0);
});

test('a voice reply to the “send the note text” prompt is the note: no history, no pending question, silence is an empty note', async () => {
  const prepared: { entry: EntryInput; transcript?: string; single: boolean }[] = [];
  const run = fixture({
    language: 'ru',
    prepareCreate: async (entry, source) => {
      prepared.push({ entry, transcript: source.transcript, single: source.single });
      return { ...entry, title: 'Идея для лабы', body: source.transcript ?? null, destination: 'brain' };
    },
  });
  await refusedFirstRequest(run);
  run.pending = { input: { kind: 'text', text: firstRequest }, receivedAt: minutes(0), question: 'Какое время?', sameRequest: false,
    eventId: '1' };
  const promptReply = { promptReply: { command: 'note' } };
  run.planner.next = async (input) => {
    assert.equal(input.conversation, undefined);
    assert.equal(input.earlierTurn, undefined);
    assert.equal(input.content.kind, 'audio');
    return { kind: 'no-speech' };
  };
  const claimsBefore = run.clarified.claims;
  assert.equal((await run.send(voice('7', minutes(2), promptReply))).text, agentMessages('ru').emptyNote);
  assert.equal(run.clarified.claims, claimsBefore, 'the pending question is not consumed');
  assert.equal(run.created.length, 0);
  assert.equal(prepared.length, 0);

  const heard = 'Спросить у другой группы, какие вопросы будут на файнале.';
  run.planner.next = async (input) => {
    await input.reportTranscript?.(heard);
    // Whatever the model proposes, the recording is saved as the note.
    return continuedMeeting;
  };
  await run.send(voice('8', minutes(3), promptReply));
  assert.deepEqual(prepared, [{ entry: { kind: 'note', title: heard, scheduledAt: null, body: null }, transcript: heard, single: true }]);
  assert.deepEqual(run.created.map(({ input }) => [input.kind, input.title, input.body]), [['note', 'Идея для лабы', heard]]);

  // A voice reply to another prompt asks for a typed answer and plans nothing.
  run.planner.next = async () => assert.fail('A voice reply to another prompt is not planned');
  assert.equal((await run.send(voice('9', minutes(4), { promptReply: { command: 'event_move', id: '322c609e' } }))).text,
    agentMessages('ru').promptNeedsText);
});

test('the Google event gets the room as its location, never inside the title', async () => {
  const { AssistantWorkspace } = await import('../src/assistant-workspace.js');
  const calls: unknown[] = [];
  const google = {
    binding: 'fixture-binding',
    createEvent: async (input: unknown) => {
      calls.push(input);
      return { id: 'event-1', title, start: scheduledAt, end: '2026-12-23T10:00:00.000Z', etag: 'v1' };
    },
  };
  const workspace = new AssistantWorkspace({ now: minutes(0), timezone,
    google: google as unknown as ConstructorParameters<typeof AssistantWorkspace>[0]['google'] });
  const destination = workspace.destination({ kind: 'meeting', title, scheduledAt, body: null, location: 'кабинет 304' });
  await workspace.create(destination, 'fixture-action');
  assert.deepEqual(calls, [{ title, start: scheduledAt, end: '2026-12-23T10:00:00.000Z', timeZone: timezone, location: 'кабинет 304' }]);
});
