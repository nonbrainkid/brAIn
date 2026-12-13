import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Journal, JournalAction } from '../src/action-journal.js';
import type { ConversationTurn, Entry, EntryInput, Plan, PlannerInput, Workspace } from '../src/agent-contracts.js';
import { BrainAgent, type AgentAccount } from '../src/agent.js';
import { agentMessages } from '../src/agent-messages.js';
import type { ChannelEvent } from '../src/channels.js';
import type { Conversations } from '../src/conversation-memory.js';

// Stage 0 bug 1 from docs/SMART_PLANNER.md: a busy slot is offered as “Add anyway”, not refused.
const timezone = 'Asia/Almaty';
const start = Date.parse('2026-12-12T08:00:00.000Z');
const minutes = (value: number) => new Date(start + value * 60_000).toISOString();
const scheduledAt = '2026-12-23T14:00:00+05:00';
const request = 'Add a chat with the other group on 23 December at 14:00';

const event = (id: string, at: string, input: ChannelEvent['input']): ChannelEvent => ({ provider: 'telegram', accountId: 'overlap-test',
  senderId: '601', chatId: '601', eventId: id, receivedAt: at, provenance: 'direct', input });
const text = (id: string, at: string, words: string) => event(id, at, { kind: 'text', text: words });
const press = (id: string, at: string, data: string) => event(id, at, { kind: 'decision', callbackId: 'cb-' + id, data });
const owner = (item: ChannelEvent) => JSON.stringify([item.provider, item.accountId, item.chatId, item.senderId]);
const newMeeting: Plan = { kind: 'create', entry: { kind: 'meeting', title: 'Chat with the other group', scheduledAt, body: null,
  timeEvidence: { source: 'current', quote: '14:00' } } };

function fixture(language: 'en' | 'ru' | 'kk' = 'en', availability: 'busy' | 'available' = 'busy') {
  const actions: JournalAction[] = [];
  const sources = new Map<string, string>();
  const journal: Journal = {
    find: async (item) => structuredClone(actions.find(({ id }) => id === sources.get(owner(item) + item.eventId)) ?? null),
    get: async (item, id) => structuredClone(actions.find((action) => action.id === id && action.ownerKey === owner(item)) ?? null),
    recent: async (item) => structuredClone(actions.filter((action) => action.ownerKey === owner(item)).reverse()),
    prepare: async (item, data) => {
      const action = { ...structuredClone(data), id: randomUUID(), ownerKey: owner(item), version: 0 };
      actions.push(action);
      sources.set(owner(item) + item.eventId, action.id);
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
    recent: async (item) => structuredClone(exchanges.filter(({ eventId }) => eventId !== item.eventId).slice(-6).flatMap(({ turns }) => turns)),
    save: async (item, userText, replyText) => {
      exchanges.push({ eventId: item.eventId, turns: [{ role: 'user', text: userText, receivedAt: item.receivedAt },
        { role: 'assistant', text: replyText, receivedAt: item.receivedAt }] });
    },
    purge: async () => {},
  };
  const created: { input: EntryInput; actionId: string }[] = [];
  const checks: string[] = [];
  const workspace: Workspace = {
    checkMeetingTime: async () => { checks.push('check'); return availability; },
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
  const planner = { next: (async () => assert.fail('No planner call expected')) as (input: PlannerInput) => Promise<Plan> };
  const agent = new BrainAgent({ plan: async (input) => planner.next(input) }, journal, () => start, undefined, conversations);
  const account: AgentAccount = { workspace, timezone, language,
    prepareCreate: async (entry) => ({ ...entry, destination: 'google:fixture-binding' }) };
  return { actions, created, checks, planner,
    send: (item: ChannelEvent) => agent.respond(item, account, async () => assert.fail('No voice in these scenarios')) };
}

test('a busy meeting time is offered as “Add anyway” and “Cancel”, and nothing is written yet', async () => {
  for (const language of ['en', 'ru', 'kk'] as const) {
    const run = fixture(language);
    run.planner.next = async () => newMeeting;
    const reply = await run.send(text('1', minutes(0), request));
    const messages = agentMessages(language);
    assert.equal(reply.text, messages.meetingTimeOverlap('Chat with the other group'));
    assert.deepEqual(reply.buttons?.map(({ text: label }) => label), [messages.overlapAddButton, messages.overlapCancelButton]);
    assert.equal(run.created.length, 0);
    assert.equal(run.actions[0]!.overlapAllowed, undefined);
  }
  assert.deepEqual(agentMessages('ru').overlapAddButton, 'Всё равно добавить');
  assert.deepEqual(agentMessages('ru').overlapCancelButton, 'Отмена');
});

test('“Add anyway” writes the event once, journaled and undoable; “Cancel” writes nothing', async () => {
  const run = fixture('en');
  run.planner.next = async () => newMeeting;
  const preview = await run.send(text('1', minutes(0), request));
  const [add, cancel] = preview.buttons!;
  assert.match(add!.data, /^o:/u);
  const done = await run.send(press('2', minutes(1), add!.data));
  assert.equal(run.created.length, 1);
  assert.equal(run.created[0]!.input.scheduledAt, scheduledAt);
  assert.equal(run.actions[0]!.overlapAllowed, true);
  assert.equal(run.actions[0]!.results[0]!.stage, 'applied');
  assert.ok(done.buttons?.some(({ data }) => data === `u:${run.actions[0]!.id}:0`), 'the forced add has an undo button');
  // Pressing it twice does not write twice.
  await run.send(press('3', minutes(2), add!.data));
  assert.equal(run.created.length, 1);

  const declined = fixture('en');
  declined.planner.next = async () => newMeeting;
  const second = await declined.send(text('1', minutes(0), request));
  const reply = await declined.send(press('2', minutes(1), second.buttons![1]!.data));
  assert.equal(reply.text, agentMessages('en').declined);
  assert.equal(declined.created.length, 0);
  assert.equal(declined.actions[0]!.approval, 'declined');
  void cancel;
});

test('a free time is written at once, without any question', async () => {
  const run = fixture('en', 'available');
  run.planner.next = async () => newMeeting;
  await run.send(text('1', minutes(0), request));
  assert.equal(run.created.length, 1);
});

test('a follow-up while the busy preview waits does not start a second action', async () => {
  const run = fixture('en');
  run.planner.next = async () => newMeeting;
  await run.send(text('1', minutes(0), request));
  assert.equal(run.actions.length, 1);
  // “Add it to that time” would reuse 14:00 from chat, but the first request is still open on the preview.
  run.planner.next = async () => ({ kind: 'create', entry: { kind: 'meeting', title: 'Chat with the other group', scheduledAt, body: null,
    timeEvidence: { source: 'continued', quote: '14:00', historyIndex: 0 } } });
  const reply = await run.send(text('2', minutes(2), 'add it to that time please'));
  assert.equal(reply.text, agentMessages('en').meetingTimeNeeded('Chat with the other group'));
  assert.equal(run.actions.length, 1);
  assert.equal(run.created.length, 0);
});
