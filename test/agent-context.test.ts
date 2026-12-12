import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { workspaceEvent, type ActionData, type Journal, type JournalAction } from '../src/action-journal.js';
import type { ConversationTurn, Entry, MemorySearch, Plan, Planner, PlannerInput, Workspace } from '../src/agent-contracts.js';
import { BrainAgent, type AgentReply } from '../src/agent.js';
import type { ChannelEvent } from '../src/channels.js';
import type { Clarifications, PendingQuestion } from '../src/clarifications.js';
import type { Conversations } from '../src/conversation-memory.js';

const now = '2026-11-17T09:00:00.000Z';
const rescheduledAt = '2026-11-18T16:00:00+05:00';
const bogdan: Entry = { id: randomUUID(), kind: 'person', title: 'Богдан', aliases: ['Бодя'], body: null,
  scheduledAt: null, status: 'open', url: 'https://www.notion.so/' + randomUUID() };
const meeting: Entry = { id: randomUUID(), kind: 'meeting', title: 'Разбор проекта с Богданом', peopleIds: [bogdan.id],
  body: 'Обсудить план проекта', scheduledAt: '2026-11-19T11:00:00+05:00', status: 'open',
  url: 'https://www.notion.so/' + randomUUID() };
const otherMeeting: Entry = { ...meeting, id: randomUUID(), title: 'Встреча с другим человеком', peopleIds: [] };

function event(id: string, input: ChannelEvent['input']): ChannelEvent {
  return { provider: 'telegram', accountId: 'context-test', senderId: '123', chatId: '123', eventId: id,
    receivedAt: new Date(Date.parse(now) + Number(id) * 1000).toISOString(), provenance: 'direct', input };
}

const textEvent = (id: string, text: string) => event(id, { kind: 'text', text });
const voiceEvent = (id: string) => event(id, { kind: 'voice', fileId: 'opaque-voice-' + id, durationSeconds: 4 });
const owner = (message: ChannelEvent) => JSON.stringify([message.provider, message.accountId, message.chatId, message.senderId]);

function fixture(planner: Planner, searches: (search: MemorySearch) => Entry[] = () => [meeting]) {
  const actions = new Map<string, JournalAction>();
  const sourceActions = new Map<string, string>();
  const journal: Journal = {
    find: async (message) => {
      const id = sourceActions.get(owner(message) + message.eventId);
      return id ? structuredClone(actions.get(id) ?? null) : null;
    },
    get: async (message, id) => {
      const action = actions.get(id);
      return action?.ownerKey === owner(message) ? structuredClone(action) : null;
    },
    recent: async (message) => [...actions.values()].filter((action) => action.ownerKey === owner(message))
      .reverse().map((action) => structuredClone(action)),
    prepare: async (message, data) => {
      const action = { ...structuredClone(data), id: randomUUID(), ownerKey: owner(message), version: 0 };
      actions.set(action.id, action);
      sourceActions.set(owner(message) + message.eventId, action.id);
      return structuredClone(action);
    },
    save: async (previous, data) => {
      if (actions.get(previous.id)?.version !== previous.version) return null;
      const action = { ...structuredClone(data), id: previous.id, ownerKey: previous.ownerKey, version: previous.version + 1 };
      actions.set(action.id, action);
      return structuredClone(action);
    },
  };
  const exchanges = new Map<string, Map<string, ConversationTurn[]>>();
  const saves: { message: ChannelEvent; userText: string; replyText: string }[] = [];
  const conversations: Conversations = {
    recent: async (message) => [...(exchanges.get(owner(message)) ?? [])]
      .filter(([id]) => id !== message.eventId).slice(-6).flatMap(([, turns]) => structuredClone(turns)),
    save: async (message, userText, replyText) => {
      saves.push({ message, userText, replyText });
      const stored = exchanges.get(owner(message)) ?? new Map<string, ConversationTurn[]>();
      if (!stored.has(message.eventId)) stored.set(message.eventId, [
        { role: 'user', text: userText, receivedAt: message.receivedAt },
        { role: 'assistant', text: replyText, receivedAt: message.receivedAt },
      ]);
      exchanges.set(owner(message), stored);
    },
    purge: async () => {},
  };
  const questions = new Map<string, PendingQuestion & { eventId: string }>();
  const clarifications: Clarifications = {
    claim: async (message) => {
      const question = questions.get(owner(message));
      return question ? { ...question, sameRequest: question.eventId === message.eventId } : null;
    },
    save: async (message, question) => {
      assert.notEqual(message.input.kind, 'decision');
      if (message.input.kind !== 'decision') questions.set(owner(message), {
        input: message.input, receivedAt: message.receivedAt, question, eventId: message.eventId, sameRequest: false,
      });
    },
  };
  const entries = new Map([bogdan, meeting, otherMeeting].map((entry) => [entry.id, structuredClone(entry)]));
  const writes: { id: string; changes: unknown }[] = [];
  const reads: string[] = [];
  const memorySearches: MemorySearch[] = [];
  const workspace: Workspace = {
    searchMemory: async (search) => { memorySearches.push(search); return structuredClone(searches(search)); },
    findByTitle: async () => assert.fail('A retrieved target must resolve by its supplied ID'),
    findByAction: async () => null,
    get: async (kind, id) => {
      reads.push(id);
      const entry = entries.get(id);
      return entry?.kind === kind ? structuredClone(entry) : null;
    },
    update: async (entry, changes) => {
      assert.deepEqual(entries.get(entry.id), entry);
      const updated = { ...entry, ...changes };
      entries.set(entry.id, updated);
      writes.push({ id: entry.id, changes });
      return structuredClone(updated);
    },
    create: async () => assert.fail('Contextual rescheduling must preserve the existing page'),
    archive: async () => assert.fail('This scenario does not archive pages'),
    query: async () => assert.fail('The model must use supplied memory search'),
  };
  const agent = new BrainAgent(planner, journal, () => Date.parse(now), clarifications, conversations);
  const account = { workspace, timezone: 'Asia/Almaty', workspaceKey: 'tenant-sources', subjectKey: 'subject', supportsPeople: true };
  const voiceLoads: string[] = [];
  return {
    saves, conversations, questions, workspace, entries, writes, reads, memorySearches, voiceLoads, account,
    send: (message: ChannelEvent) => agent.respond(message, account, async (id) => {
      voiceLoads.push(id);
      return { bytes: Buffer.from('fixture audio for ' + id), mimeType: 'audio/ogg' };
    }),
  };
}

async function resolveBogdan(input: PlannerInput) {
  assert.ok(input.searchMemory);
  const people = await input.searchMemory({ query: 'Бодя', kinds: ['person'] });
  assert.deepEqual(people[0]?.aliases, ['Бодя']);
  const matches = await input.searchMemory({ query: '', kinds: ['meeting'], personId: people[0]!.id });
  assert.equal(matches[0]?.title, meeting.title);
  return matches[0]!;
}

test('a memory-enabled planner cannot fall back to a title lookup by omitting the retrieved target ID', async () => {
  const proposals: Plan[] = [
    { kind: 'update', recordKind: 'meeting', title: meeting.title, scheduledAt: rescheduledAt },
    { kind: 'edit', recordKind: 'meeting', title: meeting.title, changes: { title: 'Replacement title' } },
    { kind: 'cancel', recordKind: 'meeting', title: meeting.title },
    { kind: 'complete', recordKind: 'task', title: 'Synthetic task' },
  ];
  for (const proposal of proposals) {
    const run = fixture({ plan: async (input) => {
      await input.searchMemory!({ query: 'Бод', kinds: ['meeting'] });
      return proposal;
    } });
    const reply = await run.send(textEvent('1', 'Change the synthetic record'));
    assert.equal(reply.buttons, undefined);
    assert.equal(run.memorySearches.length, 1);
    assert.deepEqual(run.reads, []);
    assert.deepEqual(run.writes, []);
  }
});

test('an immediate Google Calendar follow-up preserves the selected day and skips provider data in the model', async () => {
  const googleMeeting: Entry = { kind: 'meeting', id: 'gcal:grant-one:test-event', storageLabel: 'Google Calendar',
    title: 'Weekly project sync', scheduledAt: '2026-11-19T11:00:00+05:00', body: null, status: 'open', lastEditedAt: 'etag-one' };
  let modelCalls = 0;
  const run = fixture({ plan: async () => {
    modelCalls++;
    return { kind: 'update', recordKind: 'meeting', title: googleMeeting.title, scheduledAt: '2026-11-19T16:00:00+05:00' };
  } });
  run.entries.set(googleMeeting.id, googleMeeting);
  run.workspace.findExact = async (_kind, title, source) => {
    assert.equal(title, googleMeeting.title);
    assert.match(source, /Weekly project sync/);
    return [run.entries.get(googleMeeting.id)!];
  };
  const reply = await run.send(textEvent('1', 'Move "Weekly project sync" to November 19 at 16:00.'));
  assert.match(reply.text, /Google Calendar/);
  const followup = await run.send(textEvent('2', 'Перенеси её на 17:15'));
  assert.match(followup.text, /17:15/);
  assert.equal(modelCalls, 1);
  assert.deepEqual(run.writes, [
    { id: googleMeeting.id, changes: { scheduledAt: '2026-11-19T16:00:00+05:00' } },
    { id: googleMeeting.id, changes: { scheduledAt: '2026-11-19T12:15:00.000Z' } },
  ]);
});

test('an exact quoted target cannot be replaced by a planner-proposed Notion record', async () => {
  const title = 'brAIn Google QA Event 20261120 R7Q4';
  const googleMeeting: Entry = { kind: 'meeting', id: 'gcal:fixture:requested-event', storageLabel: 'Google Calendar',
    title, scheduledAt: '2026-11-20T15:00:00+05:00', body: null, status: 'open' };
  let guessedTitle = otherMeeting.title;
  const run = fixture({ plan: async (input) => {
    assert.equal(input.searchMemory, undefined);
    return { kind: 'update', recordKind: 'meeting', title: guessedTitle, targetId: otherMeeting.id,
      scheduledAt: '2026-11-20T16:30:00+05:00' };
  } });
  run.entries.set(googleMeeting.id, googleMeeting);
  run.workspace.findExact = async (kind, requested) => {
    assert.equal(kind, 'meeting');
    assert.equal(requested, title);
    return [run.entries.get(googleMeeting.id)!];
  };
  const request = `Move the meeting titled "${title}" to November 20, 2026 at 16:30.`;
  assert.equal((await run.send(textEvent('21', request))).buttons, undefined);
  assert.deepEqual(run.writes, []);
  guessedTitle = title;
  assert.match((await run.send(textEvent('22', request))).text, /Google Calendar/);
  assert.deepEqual(run.writes, [{ id: googleMeeting.id, changes: { scheduledAt: '2026-11-20T16:30:00+05:00' } }]);
  assert.deepEqual(run.entries.get(otherMeeting.id), otherMeeting);
});

test('a short connected Calendar follow-up without a proven target asks instead of guessing a workspace record', async () => {
  const run = fixture({ plan: async () => assert.fail('An unbound follow-up cannot guess a target from memory') });
  run.workspace.findExact = async () => assert.fail('No exact title was supplied');
  const reply = await run.send(textEvent('1', 'Перенеси её на 17:15'));
  assert.match(reply.text, /точное название встречи/);
  assert.deepEqual(run.writes, []);
  assert.deepEqual(run.memorySearches, []);
});

function undoEvent(id: string, reply: AgentReply) {
  const data = reply.buttons?.find((button) => button.data.startsWith('u:'))?.data;
  assert.ok(data, 'Expected a real Undo action callback');
  return event(id, { kind: 'decision', callbackId: 'callback-' + id, data });
}

test('a heard nickname and short voice follow-up use chat and Notion context to move the existing meeting and undo it', async () => {
  const firstWords = 'перенеси встречу с Бодей';
  const secondWords = 'завтра в четыре дня';
  const question = 'На какой день и время перенести встречу с Богданом?';
  let plans = 0;
  const run = fixture({ plan: async (input): Promise<Plan> => {
    assert.equal(input.content.kind, 'audio');
    assert.ok(input.reportTranscript);
    plans++;
    if (plans === 1) {
      assert.deepEqual(input.conversation, []);
      assert.equal(input.content.kind === 'audio' && Buffer.from(input.content.bytes).toString(), 'fixture audio for opaque-voice-1');
      await input.reportTranscript(firstWords);
      const selected = await resolveBogdan(input);
      assert.equal(selected.peopleIds?.[0], bogdan.id);
      return { kind: 'clarify', question };
    }
    assert.deepEqual(input.conversation?.map(({ role, text }) => ({ role, text })),
      [{ role: 'user', text: firstWords }, { role: 'assistant', text: question }]);
    assert.equal(input.content.kind === 'audio' && Buffer.from(input.content.bytes).toString(), 'fixture audio for opaque-voice-2');
    assert.equal(input.earlierTurn?.question, question);
    await input.reportTranscript(secondWords);
    const selected = await resolveBogdan(input);
    return { kind: 'update', recordKind: 'meeting', title: selected.title, targetId: selected.id, scheduledAt: rescheduledAt };
  } }, (search) => search.kinds?.includes('person') ? [bogdan] : search.personId === bogdan.id ? [meeting] : []);
  const first = await run.send(voiceEvent('1'));
  assert.equal(first.text, question);
  assert.equal(run.writes.length, 0);
  const moved = await run.send(voiceEvent('2'));
  assert.match(moved.text, /Разбор проекта с Богданом/);
  assert.equal(run.entries.get(meeting.id)?.scheduledAt, rescheduledAt);
  assert.equal(run.entries.get(meeting.id)?.title, meeting.title);
  assert.equal(run.entries.get(otherMeeting.id)?.scheduledAt, otherMeeting.scheduledAt);
  assert.deepEqual(run.writes, [{ id: meeting.id, changes: { scheduledAt: rescheduledAt } }]);
  assert.ok(run.reads.filter((id) => id === meeting.id).length >= 2, 'Selected record is reread before mutation');
  assert.deepEqual(run.saves.map(({ userText }) => userText), [firstWords, secondWords]);
  assert.equal(JSON.stringify(run.saves.map(({ userText }) => userText)).includes('opaque-voice'), false);
  assert.equal(run.saves[0]?.message.accountId, workspaceEvent(voiceEvent('1'), run.account.workspaceKey).accountId);
  const undone = await run.send(undoEvent('3', moved));
  assert.match(undone.text, /Разбор проекта с Богданом/);
  assert.equal(run.entries.get(meeting.id)?.scheduledAt, meeting.scheduledAt);
  assert.equal(run.writes.length, 2);
  assert.equal(plans, 2);
});

test('unretrieved, invented and wrong-kind target IDs cannot dispatch a write', async () => {
  for (const target of [randomUUID(), otherMeeting.id, bogdan.id]) {
    const run = fixture({ plan: async (input): Promise<Plan> => {
      const results = await input.searchMemory!({ query: 'Разбор', kinds: ['meeting'] });
      assert.equal(results[0]!.id, meeting.id);
      if (target === bogdan.id) await input.searchMemory!({ query: 'Бодя', kinds: ['person'] });
      return { kind: 'update', recordKind: 'meeting', title: meeting.title, targetId: target, scheduledAt: rescheduledAt };
    } }, (search) => search.kinds?.includes('person') ? [bogdan] : [meeting]);
    const reply = await run.send(textEvent('1', 'Перенеси эту встречу на завтра в 16:00'));
    assert.doesNotMatch(reply.text, /^Updated|^Перенесено/u);
    assert.equal(run.writes.length, 0);
    assert.deepEqual(run.reads, []);
  }
});

test('answers link only to records returned by memory search and fabricated sources are refused', async () => {
  const answer = 'На встрече обсудим план проекта.';
  for (const sources of [[meeting.id], [randomUUID()], [meeting.id, otherMeeting.id]]) {
    const run = fixture({ plan: async (input): Promise<Plan> => {
      const results = await input.searchMemory!({ query: 'Богдан', kinds: ['meeting'] });
      assert.equal(results[0]!.body, meeting.body);
      return { kind: 'answer', text: answer, sourceIds: sources };
    } });
    const reply = await run.send(textEvent('1', 'О чём поговорим с Богданом?'));
    if (sources.length === 1 && sources[0] === meeting.id) {
      assert.equal(reply.text, answer + '\nИсточник · 1');
      assert.deepEqual(reply.links, [{ offset: answer.length + 1, length: 'Источник · 1'.length, url: meeting.url }]);
    }
    else {
      assert.equal(reply.text.includes(answer), false);
      assert.equal(reply.text.includes(meeting.url!), false);
    }
    assert.equal(run.writes.length, 0);
  }
});

test('a conversation can clarify across three short turns without asking the user to repeat the whole request', async () => {
  const questions = ['Кого перенести?', 'На какой день?', 'В какое время?'];
  const messages = ['Перенеси встречу', 'С Бодей', 'Завтра', 'В четыре дня'];
  let plans = 0;
  const run = fixture({ plan: async (input): Promise<Plan> => {
    assert.equal(input.content.kind, 'text');
    assert.equal(input.content.kind === 'text' && input.content.text, messages[plans]);
    assert.equal(input.conversation?.length, plans * 2);
    assert.deepEqual(input.conversation?.filter(({ role }) => role === 'user').map(({ text }) => text), messages.slice(0, plans));
    const position = plans++;
    if (position < questions.length) return { kind: 'clarify', question: questions[position]! };
    const results = await input.searchMemory!({ query: 'Богдан', kinds: ['meeting'] });
    return { kind: 'update', recordKind: 'meeting', title: results[0]!.title, targetId: results[0]!.id, scheduledAt: rescheduledAt };
  } });
  for (let i = 0; i < messages.length; i++) {
    const reply = await run.send(textEvent(String(i + 1), messages[i]!));
    if (i < questions.length) assert.equal(reply.text, questions[i]);
  }
  assert.equal(run.writes.length, 1);
  assert.equal(run.entries.get(meeting.id)?.scheduledAt, rescheduledAt);
  assert.equal(run.saves.length, 4);
});

test('memory result allowance is capped across searches so a later unadmitted ID cannot authorize an edit', async () => {
  const many = Array.from({ length: 40 }, (_, index) => ({ ...meeting, id: randomUUID(), title: 'Meeting ' + index }));
  const overflow = { ...meeting, id: randomUUID() };
  const run = fixture({ plan: async (input): Promise<Plan> => {
    assert.equal((await input.searchMemory!({ query: 'first', kinds: ['meeting'] })).length, 40);
    assert.deepEqual(await input.searchMemory!({ query: 'overflow', kinds: ['meeting'] }), []);
    return { kind: 'edit', recordKind: 'meeting', title: overflow.title, targetId: overflow.id, changes: { title: 'Invented edit' } };
  } }, ({ query }) => query === 'first' ? many : [overflow]);
  await run.send(textEvent('1', 'Переименуй встречу'));
  assert.equal(run.writes.length, 0);
});

test('a short date answer can reuse a clock heard in the linked earlier voice, but missing transcripts clarify', async () => {
  for (const rememberTranscript of [true, false]) {
    let plans = 0;
    const run = fixture({ plan: async (input): Promise<Plan> => {
      if (++plans === 1) {
        if (rememberTranscript) await input.reportTranscript?.('Book a new call at 15:00');
        return { kind: 'clarify', question: 'Which day?' };
      }
      return { kind: 'create', entry: { kind: 'meeting', title: 'New call', scheduledAt: '2026-11-18T15:00:00+05:00', body: null,
        timeEvidence: { source: 'earlier', quote: 'at 15:00' } } };
    } });
    let creates = 0;
    run.workspace.create = async (entry) => { creates++; return { ...entry, id: randomUUID(), status: 'open' }; };
    assert.equal((await run.send(voiceEvent('1'))).text, 'Which day?');
    const result = await run.send(textEvent('2', 'Tomorrow'));
    assert.equal(creates, rememberTranscript ? 1 : 0);
    assert.match(result.text, rememberTranscript ? /^Added/ : /What exact time/);
  }
});
