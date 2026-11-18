import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Journal, JournalAction } from '../src/action-journal.js';
import { BrainAgent, type AgentAccount, type AgentReply } from '../src/agent.js';
import { parsePlan, type ConversationTurn } from '../src/agent-contracts.js';
import { AssistantWorkspace } from '../src/assistant-workspace.js';
import type { ChannelEvent } from '../src/channels.js';
import { GoogleApi } from '../src/google-api.js';
import { supportsCompound } from '../src/schedule-intent.js';

const now = '2026-11-19T09:00:00.000Z';
const timeZone = 'Asia/Almaty';
const local = (time: string, day = '2026-11-20') => `${day}T${time}:00+05:00`;
const taskDay = (day: string) => `${day}T00:00:00.000Z`;
const taskProposal = (title: string, scheduledAt: string | null = null) => ({ kind: 'task', title, scheduledAt, body: null });
const meetingProposal = (title: string, time: string) => ({ kind: 'meeting', title, scheduledAt: local(time), body: null,
  timeEvidence: { source: 'current', quote: time } });

type RawRecord = {
  id: string;
  etag: string;
  status: string;
  summary?: string;
  title?: string;
  start?: { dateTime: string; timeZone?: string };
  end?: { dateTime: string; timeZone?: string };
  due?: string;
  notes?: string;
  organizer?: { self: boolean };
  recurringEventId?: string;
  originalStartTime?: { dateTime: string; timeZone?: string };
  recurrence?: string[];
};
type Write = { method: string; provider: 'calendar' | 'task'; id?: string; body?: Partial<RawRecord> };

function fixture() {
  const events = new Map<string, RawRecord>();
  const tasks = new Map<string, RawRecord>();
  const writes: Write[] = [];
  let version = 0;
  const nextVersion = () => `"v${++version}"`;
  let beforeWrite: ((write: Write) => number | undefined) | undefined;
  let afterWrite: ((write: Write) => number | undefined) | undefined;
  const provider: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const route = /^\/(?:calendar\/v3\/calendars\/primary\/events|tasks\/v1\/lists\/[^/]+\/tasks)(?:\/([^/]+))?$/u.exec(url.pathname);
    if (!route) return new Response(null, { status: 404 });
    const target = url.pathname.startsWith('/calendar/') ? 'calendar' : 'task';
    const records = target === 'calendar' ? events : tasks;
    const id = route[1] === undefined ? undefined : decodeURIComponent(route[1]);
    const current = id === undefined ? undefined : records.get(id);
    const method = init?.method ?? 'GET';
    if (method === 'GET') {
      if (id !== undefined) return current ? Response.json(current) : new Response(null, { status: 404 });
      const items = [...records.values()].filter((item) => {
        if (target === 'task') return url.searchParams.get('showCompleted') === 'true' || item.status !== 'completed';
        const min = Date.parse(url.searchParams.get('timeMin') ?? '');
        const max = Date.parse(url.searchParams.get('timeMax') ?? '');
        const q = url.searchParams.get('q')?.toLowerCase();
        return item.status !== 'cancelled' && !(item.recurrence && url.searchParams.get('singleEvents') === 'true')
          && Date.parse(item.start?.dateTime ?? '') >= min && Date.parse(item.start?.dateTime ?? '') < max
          && (!q || item.summary?.toLowerCase().includes(q));
      });
      return Response.json({ items });
    }
    const body = init?.body ? JSON.parse(String(init.body)) as Partial<RawRecord> : undefined;
    const request: Write = { method, provider: target, id: id ?? body?.id, body };
    writes.push(request);
    const earlyFailure = beforeWrite?.(request);
    if (earlyFailure) return new Response(null, { status: earlyFailure });
    if (method === 'POST') {
      const createId = body?.id ?? `task-${version + 1}`;
      const created: RawRecord = { status: target === 'calendar' ? 'confirmed' : 'needsAction',
        ...(target === 'calendar' ? { organizer: { self: true } } : {}), ...body, id: createId, etag: nextVersion() };
      if (created.due === null) delete created.due;
      records.set(createId, created);
      const lateFailure = afterWrite?.(request);
      return lateFailure ? new Response(null, { status: lateFailure }) : Response.json(created);
    }
    if (!current || id === undefined) return new Response(null, { status: 404 });
    if (new Headers(init?.headers).get('if-match') !== current.etag) return new Response(null, { status: 412 });
    if (method === 'PATCH') {
      const updated: RawRecord = { ...current, ...body, etag: nextVersion() };
      if (updated.due === null) delete updated.due;
      records.set(id, updated);
      const lateFailure = afterWrite?.(request);
      return lateFailure ? new Response(null, { status: lateFailure }) : Response.json(updated);
    }
    if (method === 'DELETE') {
      records.delete(id);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 405 });
  };

  const api = new GoogleApi({ accessToken: async () => 'test-token', request: provider, binding: 'isolated-binding' });
  const workspace = new AssistantWorkspace({ now, timezone: timeZone, google: api });
  const states = new Map<string, JournalAction>();
  const sources = new Map<string, string>();
  const owner = (event: ChannelEvent) => JSON.stringify([event.accountId, event.chatId, event.senderId]);
  const source = (event: ChannelEvent) => `${owner(event)}:${event.eventId}`;
  const journal: Journal = {
    async find(event) { return structuredClone(states.get(sources.get(source(event)) ?? '') ?? null); },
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
      sources.set(source(event), action.id);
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
  const proposals = new Map<string, unknown>();
  const plannerCalls: string[] = [];
  const agent = new BrainAgent({ async plan({ content }) {
    assert.equal(content.kind, 'text');
    assert.ok(proposals.has(content.text), `No planner call expected for ${content.text}`);
    plannerCalls.push(content.text);
    return parsePlan(proposals.get(content.text));
  } }, journal, () => Date.parse(now), undefined, {
    async recent(event) {
      return [...(exchanges.get(owner(event)) ?? [])].filter(([id]) => id !== event.eventId).slice(-6).flatMap(([, turns]) => turns);
    },
    async save(event, userText, replyText) {
      const entries = exchanges.get(owner(event)) ?? new Map<string, ConversationTurn[]>();
      if (!entries.has(event.eventId)) entries.set(event.eventId, [
        { role: 'user', text: userText, receivedAt: event.receivedAt },
        { role: 'assistant', text: replyText, receivedAt: event.receivedAt },
      ]);
      exchanges.set(owner(event), entries);
    },
    async purge() {},
  });
  const account: AgentAccount = { workspace, timezone: timeZone, workspaceKey: 'isolated-test',
    prepareCreate: async (entry) => workspace.destination(entry) };
  let sequence = 0;
  const channelEvent = (input: ChannelEvent['input'], sender = '1'): ChannelEvent => {
    const eventId = (++sequence).toString();
    return { provider: 'telegram', accountId: 'fake-bot', chatId: sender, senderId: sender, eventId,
      receivedAt: new Date(Date.parse(now) + sequence * 1000).toISOString(), provenance: 'direct', input };
  };
  const respond = (event: ChannelEvent) => agent.respond(event, account, async () => assert.fail('No audio expected'));
  return { api, writes, states, tasks, events, plannerCalls,
    async send(text: string, proposal?: unknown) {
      if (proposal !== undefined) proposals.set(text, proposal);
      return respond(channelEvent({ kind: 'text', text }));
    },
    async choose(reply: AgentReply, prefix: string, position?: number, sender?: string) {
      const button = reply.buttons?.find((item) => item.data.startsWith(`${prefix}:`)
        && (position === undefined || item.data.endsWith(`:${position}`)));
      assert.ok(button, `The ${prefix} decision button was missing: ${reply.text}`);
      return respond(channelEvent({ kind: 'decision', data: button.data, callbackId: 'fixture-action' }, sender));
    },
    seedTask(id: string, title: string, due?: string, notes?: string) {
      const item = { id, title, notes, status: 'needsAction', ...(due ? { due: taskDay(due) } : {}), etag: nextVersion() };
      tasks.set(id, item);
      return item;
    },
    seedEvent(id: string, title: string, time: string, end: string, extra: Partial<RawRecord> = {}) {
      const item = { id, summary: title, status: 'confirmed', organizer: { self: true },
        start: { dateTime: local(time), timeZone }, end: { dateTime: local(end), timeZone }, etag: nextVersion(), ...extra };
      events.set(id, item);
      return item;
    },
    failBeforeWrite(hook: typeof beforeWrite) { beforeWrite = hook; },
    failAfterWrite(hook: typeof afterWrite) { afterWrite = hook; },
  };
}

for (const order of [['task', 'meeting'], ['meeting', 'task']] as const) {
  test(`separate ${order.join(' then ')} creation and moves preserve provider IDs and day semantics`, async () => {
    const run = fixture();
    for (const kind of order) {
      if (kind === 'meeting') {
        assert.match((await run.send('Schedule a meeting "Synthetic sync" November 20 at 15:00',
          { kind: 'create', entry: meetingProposal('Synthetic sync', '15:00') })).text, /Google Calendar/);
      } else {
        assert.match((await run.send('Add task "Synthetic draft" due November 20',
          { kind: 'create', entry: taskProposal('Synthetic draft', local('00:00')) })).text, /Google Tasks/);
      }
    }
    const [event] = run.events.values();
    const [task] = run.tasks.values();
    assert.ok(event?.start && event.end && task);
    const orderReversed = [...order].reverse();
    for (const kind of orderReversed) {
      if (kind === 'meeting') {
        const moved = await run.send('Move the meeting titled "Synthetic sync" to November 20 at 17:15',
          { kind: 'update', recordKind: 'meeting', title: 'Synthetic sync', scheduledAt: local('17:15') });
        assert.match(moved.text, /17:15.*Google Calendar/);
        const current = await run.api.getEvent(event.id);
        assert.ok(current);
        assert.equal(Date.parse(current.start), Date.parse(local('17:15')));
        assert.equal(Date.parse(current.end) - Date.parse(current.start), Date.parse(event.end.dateTime) - Date.parse(event.start.dateTime));
        await run.choose(moved, 'u', 0);
        assert.equal(Date.parse((await run.api.getEvent(event.id))!.start), Date.parse(event.start.dateTime));
      } else {
        const moved = await run.send('Move task "Synthetic draft" to November 21',
          { kind: 'update', recordKind: 'task', title: 'Synthetic draft', scheduledAt: local('00:00', '2026-11-21') });
        assert.match(moved.text, /Google Tasks/);
        assert.equal((await run.api.getTask(task.id))?.due, '2026-11-21');
        await run.choose(moved, 'u', 0);
        assert.equal((await run.api.getTask(task.id))?.due, '2026-11-20');
      }
    }
    assert.deepEqual([...run.events.keys()], [event.id]);
    assert.deepEqual([...run.tasks.keys()], [task.id]);
  });
}

test('two explicit creation clauses never execute when the planner drops either one', async () => {
  const run = fixture();
  const task = taskProposal('Draft brief');
  const meeting = meetingProposal('Team retro', '18:30');
  const text = 'Add a task titled "Draft brief"; add a meeting titled "Team retro" on November 20, 2026 at 18:30';
  for (const entry of [task, meeting]) {
    const reply = await run.send(text, { kind: 'create', entry });
    assert.equal(reply.buttons, undefined);
    assert.equal(run.writes.length, 0);
  }
  const preview = await run.send(text, { kind: 'batch', entries: [task, meeting] });
  assert.equal(run.writes.length, 0);
  await run.choose(preview, 'c');
  assert.equal(run.writes.length, 2);
});

test('a five-record mixed create waits for owner confirmation, prevents duplicate replay, and undoes one item by ID', async () => {
  const run = fixture();
  const entries = [taskProposal('Draft one'), meetingProposal('Design check', '15:00'), taskProposal('Draft two'),
    meetingProposal('Test review', '17:00'), taskProposal('Draft three')];
  const proposal = await run.send('Add tasks Draft one, Draft two and Draft three, a Design check Nov 20 at 15:00 and Test review Nov 20 at 17:00',
    { kind: 'batch', entries });
  assert.equal(run.writes.length, 0);
  assert.match(proposal.text, /Confirm these changes/);
  assert.match((await run.choose(proposal, 'c', undefined, '2')).text, /button is no longer available/);
  assert.equal(run.writes.length, 0);
  const receipt = await run.choose(proposal, 'c');
  assert.deepEqual(run.writes.map(({ provider }) => provider), ['task', 'calendar', 'task', 'calendar', 'task']);
  assert.equal(receipt.buttons?.length, 5);
  await run.choose(proposal, 'c');
  assert.equal(run.writes.length, 5);
  await run.choose(receipt, 'u', 4);
  assert.deepEqual([...run.tasks.values()].map((item) => item.title), ['Draft one', 'Draft two']);
  assert.equal(run.events.size, 2);
  assert.match((await run.choose(receipt, 'u', 4)).text, /already undone/i);
  assert.equal(run.writes.length, 6);
});

test('a mixed create resumes after a rate limit without repeating applied writes', async () => {
  const run = fixture();
  const entries = [meetingProposal('Design check', '15:00'), taskProposal('Prepare follow-up'), taskProposal('Read memo')];
  const proposal = await run.send('Add meeting Design check Nov 20 at 15:00 and tasks Prepare follow-up and Read memo', { kind: 'batch', entries });
  run.failBeforeWrite(({ body }) => body?.title === 'Prepare follow-up' ? 429 : undefined);
  await assert.rejects(run.choose(proposal, 'c'), /operation unavailable/);
  assert.equal(run.events.size, 1);
  assert.equal(run.tasks.size, 0);
  assert.deepEqual([...run.states.values()][0]?.results.map(({ stage }) => stage), ['applied', 'prepared', 'prepared']);
  run.failBeforeWrite(undefined);
  const applied = await run.choose(proposal, 'c');
  assert.equal(applied.buttons?.length, 3);
  assert.deepEqual(run.writes.map(({ body }) => body?.title ?? body?.summary), ['Design check', 'Prepare follow-up', 'Prepare follow-up', 'Read memo']);
  assert.equal(run.events.size, 1);
  assert.equal(run.tasks.size, 2);
});

test('a short time follow-up only moves the recently named meeting and preserves the unrelated task', async () => {
  const run = fixture();
  run.seedTask('same-name-task', 'Synthetic sync', '2026-11-22');
  run.seedEvent('event-fixture', 'Synthetic sync', '15:00', '15:45');
  await run.send('Move meeting "Synthetic sync" to 16:30',
    { kind: 'update', recordKind: 'meeting', title: 'Synthetic sync', scheduledAt: local('16:30') });
  const followup = await run.send('Перенеси её на 17:15');
  assert.match(followup.text, /17:15.*Google Calendar/);
  assert.deepEqual(run.writes.map(({ provider, id }) => [provider, id]), [['calendar', 'event-fixture'], ['calendar', 'event-fixture']]);
  assert.equal(Date.parse((await run.api.getEvent('event-fixture'))!.end), Date.parse(local('18:00')));
  assert.equal((await run.api.getTask('same-name-task'))?.due, '2026-11-22');
  assert.equal(run.plannerCalls.length, 1);
});

test('duplicate recurring instances appear in agenda but a title-only move cannot guess which occurrence to change', async () => {
  const run = fixture();
  run.seedEvent('weekly-review-1', 'Weekly synthetic review', '10:00', '10:45', {
    recurringEventId: 'weekly-review', originalStartTime: { dateTime: local('10:00') },
  });
  run.seedEvent('weekly-review-2', 'Weekly synthetic review', '18:00', '18:45', {
    recurringEventId: 'weekly-review', originalStartTime: { dateTime: local('18:00') },
  });
  run.seedEvent('weekly-review', 'Weekly synthetic review', '10:00', '10:45', { recurrence: ['RRULE:FREQ=WEEKLY'] });
  const agenda = await run.send('Show agenda for Nov 20', { kind: 'query', query: { query: 'agenda', start: local('00:00'), end: local('23:59') } });
  assert.equal((agenda.text.match(/Weekly synthetic review/g) ?? []).length, 2);
  const move = await run.send('Move meeting "Weekly synthetic review" to 19:00',
    { kind: 'update', recordKind: 'meeting', title: 'Weekly synthetic review', scheduledAt: local('19:00') });
  assert.match(move.text, /several records|which/i);
  assert.equal(run.writes.length, 0);
  assert.equal(run.states.size, 0);
});

function compound(steps: { quote: string; operation: unknown }[]) {
  return { text: steps.map(({ quote }) => quote).join('; '), proposal: { kind: 'compound', steps } };
}

const moveTask = (title: string, scheduledAt: string) => ({ kind: 'update', recordKind: 'task', title, scheduledAt });
const moveEvent = (title: string, time: string, destinationDay?: string, occurrenceDay?: string) => ({
  kind: 'update', recordKind: 'meeting', title, scheduledAt: local(time, destinationDay),
  ...(occurrenceDay ? { occurrenceDay } : {}), timeEvidence: { source: 'current', quote: time },
});

for (const direction of ['forward', 'reverse'] as const) {
  test(`eight mixed actions in ${direction} order require confirmation and route each edit to its provider`, async () => {
    const run = fixture();
    run.seedTask('compile', 'Compile data', '2026-11-20');
    run.seedTask('read', 'Read memo', '2026-11-22');
    run.seedTask('pitch', 'Original pitch', '2026-11-21', 'Keep context');
    run.seedTask('send', 'Send deck', '2026-11-21');
    run.seedEvent('review', 'Design review', '15:00', '15:45');
    run.seedEvent('sync', 'Team sync', '09:00', '09:30');
    run.seedTask('same-title-only', 'Design review', '2026-11-24');
    const steps = [
      { quote: 'Move the task titled "Compile data" to November 21, 2026', operation: moveTask('Compile data', local('00:00', '2026-11-21')) },
      { quote: 'Complete the task titled "Read memo"', operation: { kind: 'complete', recordKind: 'task', title: 'Read memo' } },
      { quote: 'Rename the task titled "Original pitch" to "Updated pitch"',
        operation: { kind: 'edit', recordKind: 'task', title: 'Original pitch', changes: { title: 'Updated pitch' } } },
      { quote: 'Move the meeting titled "Design review" to November 20, 2026 at 16:00', operation: moveEvent('Design review', '16:00') },
      { quote: 'Add a task titled "Call advisor"', operation: { kind: 'create', entry: taskProposal('Call advisor') } },
      { quote: 'Add a meeting titled "Team retro" on November 20, 2026 at 18:30',
        operation: { kind: 'create', entry: meetingProposal('Team retro', '18:30') } },
      { quote: 'Move the meeting titled "Team sync" to November 20, 2026 at 10:00', operation: moveEvent('Team sync', '10:00') },
      { quote: 'Move the task titled "Send deck" to November 23, 2026', operation: moveTask('Send deck', local('00:00', '2026-11-23')) },
    ];
    if (direction === 'reverse') steps.reverse();
    const request = compound(steps);
    const preview = await run.send(request.text, request.proposal);
    assert.match(preview.text, /Confirm these changes/);
    assert.equal(run.writes.length, 0);
    const reply = await run.choose(preview, 'c');
    assert.equal(reply.buttons?.length, 8);
    assert.equal(run.writes.length, 8);
    const labels = run.writes.map(({ method, id, body }) => method === 'POST' ? body?.title ?? body?.summary : id);
    const expected = ['compile', 'read', 'pitch', 'review', 'Call advisor', 'Team retro', 'sync', 'send'];
    assert.deepEqual(labels, direction === 'forward' ? expected : expected.reverse());
    assert.equal((await run.api.getTask('compile'))?.due, '2026-11-21');
    assert.equal((await run.api.getTask('read'))?.status, 'completed');
    assert.equal((await run.api.getTask('pitch'))?.title, 'Updated pitch');
    assert.equal((await run.api.getTask('pitch'))?.notes, 'Keep context');
    assert.equal((await run.api.getTask('same-title-only'))?.due, '2026-11-24');
    assert.equal(Date.parse((await run.api.getEvent('review'))!.end), Date.parse(local('16:45')));
    assert.equal(Date.parse((await run.api.getEvent('sync'))!.end), Date.parse(local('10:30')));
    await run.choose(reply, 'u', 7);
    assert.equal((await run.api.getTask(direction === 'forward' ? 'send' : 'compile'))?.due,
      direction === 'forward' ? '2026-11-21' : '2026-11-20');
    assert.equal(run.writes.length, 9);
  });
}

test('a compound stale record is reported and an independent sibling still moves once', async () => {
  const run = fixture();
  const initial = run.seedTask('compile', 'Compile data', '2026-11-20');
  run.seedEvent('review', 'Design review', '15:00', '15:45');
  const request = compound([
    { quote: 'Move the task titled "Compile data" to November 21, 2026', operation: moveTask('Compile data', local('00:00', '2026-11-21')) },
    { quote: 'Move the meeting titled "Design review" to November 20, 2026 at 16:00', operation: moveEvent('Design review', '16:00') },
  ]);
  const preview = await run.send(request.text, request.proposal);
  run.tasks.set(initial.id, { ...initial, etag: 'external-edit' });
  const reply = await run.choose(preview, 'c');
  assert.match(reply.text, /changed.*Compile data|Compile data.*changed/i);
  assert.match(reply.text, /Updated.*Design review/);
  assert.equal(reply.buttons?.length, 1);
  assert.equal((await run.api.getTask(initial.id))?.due, '2026-11-20');
  assert.deepEqual(run.writes.map(({ id }) => id), ['review']);
  await run.choose(reply, 'u', 1);
  assert.equal(Date.parse((await run.api.getEvent('review'))!.start), Date.parse(local('15:00')));
  assert.deepEqual(run.writes.map(({ id }) => id), ['review', 'review']);
});

test('an ambiguous sibling or duplicate target blocks a mixed update before confirmation', async () => {
  for (const caseName of ['ambiguous', 'duplicate'] as const) {
    const run = fixture();
    run.seedTask('compile-a', 'Compile data', '2026-11-20');
    if (caseName === 'ambiguous') run.seedTask('compile-b', 'Compile data', '2026-11-20');
    run.seedEvent('review', 'Design review', '15:00', '15:45');
    const request = compound([
      { quote: 'Move the meeting titled "Design review" to November 20, 2026 at 16:00', operation: moveEvent('Design review', '16:00') },
      { quote: 'Move the task titled "Compile data" to November 21, 2026', operation: moveTask('Compile data', local('00:00', '2026-11-21')) },
      ...(caseName === 'duplicate' ? [{ quote: 'Move the task titled "Compile data" to November 22, 2026',
        operation: moveTask('Compile data', local('00:00', '2026-11-22')) }] : []),
    ]);
    const reply = await run.send(request.text, request.proposal);
    assert.equal(reply.buttons, undefined, caseName);
    assert.equal(run.states.size, 0, caseName);
    assert.equal(run.writes.length, 0, caseName);
  }
});

test('a compound quote cannot turn a requested move into a new duplicate', async () => {
  const run = fixture();
  run.seedTask('compile-a', 'Compile data', '2026-11-20');
  run.seedEvent('review', 'Design review', '15:00', '15:45');
  const request = compound([
    { quote: 'Move the task titled "Compile data" to November 21, 2026', operation: { kind: 'create', entry: taskProposal('Compile data') } },
    { quote: 'Move the meeting titled "Design review" to November 20, 2026 at 16:00', operation: moveEvent('Design review', '16:00') },
  ]);
  const reply = await run.send(request.text, request.proposal);
  assert.equal(reply.buttons, undefined);
  assert.equal(run.states.size, 0);
  assert.equal(run.writes.length, 0);
});

test('one shared move clause covers every explicitly named task before changing any of them', async () => {
  const run = fixture();
  const titles = ['Draft memo', 'Read report', 'Call advisor'];
  for (const [index, title] of titles.entries()) run.seedTask(`existing-${index}`, title, '2026-11-20');
  const quote = 'Move the tasks titled "Draft memo", "Read report" and "Call advisor" to November 26, 2026';
  const proposals = titles.map((title) => ({ quote, operation: moveTask(title, local('00:00', '2026-11-26')) }));
  const partial = parsePlan({ kind: 'compound', steps: proposals.slice(0, 2) });
  assert.ok(partial.kind === 'compound');
  assert.equal(supportsCompound(partial.steps, quote), false);
  const missing = await run.send(quote.replace('Call advisor', 'Missing task'));
  assert.equal(missing.buttons, undefined);
  const unclearMark = await run.send('Mark the tasks titled "Draft memo" and "Read report"');
  assert.equal(unclearMark.buttons, undefined);
  const preview = await run.send(quote);
  assert.equal(run.plannerCalls.length, 0);
  assert.equal(run.writes.length, 0);
  await run.choose(preview, 'c');
  assert.deepEqual(run.writes.map(({ id }) => id), titles.map((_, index) => `existing-${index}`));
  assert.deepEqual([...run.tasks.values()].map(({ due }) => due), titles.map(() => taskDay('2026-11-26')));
});

test('a compound clause cannot stage the replacement title or a different record type as the mutation target', async () => {
  const second = { quote: 'Add a task titled "Read report"', operation: { kind: 'create', entry: taskProposal('Read report') } };
  const wrongTarget = [
    { quote: 'Rename the task titled "Original pitch" to "Updated pitch"', operation: {
      kind: 'edit', recordKind: 'task', title: 'Updated pitch', changes: { title: 'Original pitch' },
    } },
    { quote: 'Move the task titled "Original pitch" to November 20, 2026 at 16:00', operation: moveEvent('Original pitch', '16:00') },
  ];
  for (const first of wrongTarget) {
    const run = fixture();
    run.seedTask('old-task', 'Original pitch', '2026-11-20');
    run.seedTask('new-title-task', 'Updated pitch', '2026-11-20');
    run.seedEvent('same-title-meeting', 'Original pitch', '15:00', '15:45');
    const request = compound([first, second]);
    const reply = await run.send(request.text, request.proposal);
    assert.equal(reply.buttons, undefined, first.quote);
    assert.equal(run.states.size, 0, first.quote);
    assert.equal(run.writes.length, 0, first.quote);
  }
});

test('a compound meeting creation cannot use a different authored date merely because the clock matches', async () => {
  const run = fixture();
  const request = compound([
    { quote: 'Add a meeting titled "Team retro" on November 20, 2026 at 18:30', operation: { kind: 'create', entry: {
      ...meetingProposal('Team retro', '18:30'), scheduledAt: local('18:30', '2026-11-21'),
    } } },
    { quote: 'Add a task titled "Read report"', operation: { kind: 'create', entry: taskProposal('Read report') } },
  ]);
  const reply = await run.send(request.text, request.proposal);
  assert.equal(reply.buttons, undefined);
  assert.equal(run.states.size, 0);
  assert.equal(run.writes.length, 0);
});

test('a request with a colloquial task reference replaces one Google task in place and allows Undo', async () => {
  const run = fixture();
  const title = 'запитчиться перед компаниями про продвижение в тестовом проекте';
  const original = run.seedTask('pitch', title, '2026-11-21', 'Synthetic context to recover');
  const other = run.seedTask('untouched', 'созвон с участниками тестового проекта', '2026-11-23');
  const preview = await run.send('убери таск про питч перед компания в тестовом проекте, стартап идея поменялась вместо нее сделай задание про 10 холодных звонков');
  assert.equal(run.plannerCalls.length, 0);
  assert.match(preview.text, /10 холодных звонков/);
  assert.ok(preview.text.includes(title));
  assert.doesNotMatch(preview.text, /Добавить/);
  assert.equal(run.writes.length, 0);
  const receipt = await run.choose(preview, 'c');
  assert.deepEqual(run.writes.map(({ method, provider, id }) => [method, provider, id]), [['PATCH', 'task', original.id]]);
  assert.equal((await run.api.getTask(original.id))?.title, '10 холодных звонков');
  assert.deepEqual([...run.tasks.keys()], [original.id, other.id]);
  assert.deepEqual(run.tasks.get(other.id), other);
  await run.choose(receipt, 'u', 0);
  const restored = await run.api.getTask(original.id);
  assert.equal(restored?.title, title);
  assert.equal(restored?.due, '2026-11-21');
  assert.equal(restored?.notes, original.notes);
});

test('a replacement reference matching two Google tasks does not stage either target', async () => {
  const run = fixture();
  run.seedTask('pitch-a', 'запитчиться перед компаниями про продукт A');
  run.seedTask('pitch-b', 'запитчиться перед компаниями про продукт B');
  const reply = await run.send('убери таск про питч перед компания, вместо нее сделай задание про 10 холодных звонков');
  assert.equal(run.plannerCalls.length, 0);
  assert.match(reply.text, /текущее.*название|несколько|точное/i);
  assert.equal(reply.buttons, undefined);
  assert.equal(run.writes.length, 0);
  assert.equal(run.states.size, 0);
});

test('a short ambiguous time follow-up after a two-record batch performs no extra write', async () => {
  const run = fixture();
  const preview = await run.send('Add meetings Design check Nov 20 at 15:00 and Test review Nov 20 at 17:00',
    { kind: 'batch', entries: [meetingProposal('Design check', '15:00'), meetingProposal('Test review', '17:00')] });
  await run.choose(preview, 'c');
  const snapshot = structuredClone(run.events);
  const reply = await run.send('Перенеси её на 18:45');
  assert.match(reply.text, /точное название встречи/i);
  assert.equal(reply.buttons, undefined);
  assert.equal(run.writes.length, 2);
  assert.equal(run.plannerCalls.length, 1);
  assert.deepEqual(run.events, snapshot);
});

test('«Перенеси обе на 26 ноября» moves the two just-created tasks and leaves an older task alone', async () => {
  const run = fixture();
  const other = run.seedTask('older-task', 'Older task', '2026-11-21');
  const preview = await run.send('Add tasks "Draft memo" and "Read report"',
    { kind: 'batch', entries: [taskProposal('Draft memo'), taskProposal('Read report')] });
  await run.choose(preview, 'c');
  const affected = [...run.tasks.values()].filter((task) => task.id !== other.id);
  assert.equal(affected.length, 2);
  const move = await run.send('Перенеси обе на 26 ноября');
  assert.match(move.text, /Draft memo/);
  assert.match(move.text, /Read report/);
  assert.doesNotMatch(move.text, /Older task/);
  assert.equal(run.writes.length, 2);
  assert.equal(run.plannerCalls.length, 1);
  const moved = await run.choose(move, 'c');
  assert.equal(moved.buttons?.length, 2);
  assert.deepEqual(run.writes.slice(-2).map(({ method, id }) => [method, id]), affected.map(({ id }) => ['PATCH', id]));
  for (const { id } of affected) assert.equal((await run.api.getTask(id))?.due, '2026-11-26');
  assert.deepEqual(run.tasks.get(other.id), other);
  await run.choose(moved, 'u', 1);
  assert.equal((await run.api.getTask(affected[0]!.id))?.due, '2026-11-26');
  assert.equal((await run.api.getTask(affected[1]!.id))?.due, undefined);
});

test('a time move and subsequent short completion use the same confirmed three-task group', async () => {
  const run = fixture();
  const tasks = [taskProposal('Draft memo'), taskProposal('Read report'), taskProposal('Call advisor')];
  const draft = await run.send('Add tasks "Draft memo", "Read report", and "Call advisor"', { kind: 'batch', entries: tasks });
  await run.choose(draft, 'c');
  const move = await run.send('Move all of them to November 26');
  await run.choose(move, 'c');
  const complete = await run.send('Complete all of them');
  assert.equal(run.writes.length, 6);
  const receipt = await run.choose(complete, 'c');
  assert.equal(run.plannerCalls.length, 1);
  assert.equal(run.writes.length, 9);
  const ids = [...run.tasks.keys()];
  assert.deepEqual(run.writes.slice(-3).map(({ id }) => id), ids);
  for (const id of ids) {
    const record = await run.api.getTask(id);
    assert.equal(record?.due, '2026-11-26');
    assert.equal(record?.status, 'completed');
  }
  await run.choose(receipt, 'u', 2);
  assert.equal((await run.api.getTask(ids[2]!))?.status, 'needsAction');
  assert.equal((await run.api.getTask(ids[2]!))?.due, '2026-11-26');
  assert.equal((await run.api.getTask(ids[1]!))?.status, 'completed');
});

test('an uncertain compound mutation is dispatched once and its successful sibling stays applied on retry', async () => {
  const run = fixture();
  run.seedTask('compile', 'Compile data', '2026-11-20');
  run.seedEvent('review', 'Design review', '15:00', '15:45');
  const request = compound([
    { quote: 'Move the task titled "Compile data" to November 21, 2026', operation: moveTask('Compile data', local('00:00', '2026-11-21')) },
    { quote: 'Move the meeting titled "Design review" to November 20, 2026 at 16:00', operation: moveEvent('Design review', '16:00') },
  ]);
  const preview = await run.send(request.text, request.proposal);
  run.failAfterWrite(({ id }) => id === 'compile' ? 503 : undefined);
  await run.choose(preview, 'c');
  run.failAfterWrite(undefined);
  const receipt = await run.choose(preview, 'c');
  assert.match(receipt.text, /Updated.*Design review/);
  assert.deepEqual(run.writes.map(({ id }) => id), ['compile', 'review']);
  assert.equal((await run.api.getTask('compile'))?.due, '2026-11-21');
  assert.equal(Date.parse((await run.api.getEvent('review'))!.start), Date.parse(local('16:00')));
});

test('A single recurring exception has a preview and an entire series cannot dispatch an instance change', async () => {
  const run = fixture();
  const instance = run.seedEvent('standup-20', 'Synthetic standup', '10:00', '10:45', {
    recurringEventId: 'standup-series', originalStartTime: { dateTime: local('10:00'), timeZone },
  });
  const operation = moveEvent('Synthetic standup', '10:30', '2026-11-21', '2026-11-20');
  const request = 'Move the meeting titled "Synthetic standup" from November 20, 2026 to November 21, 2026 at 10:30';
  const unsafe = await run.send(request + ' for all occurrences', operation);
  assert.equal(unsafe.buttons, undefined);
  assert.equal(run.writes.length, 0);
  const permitted = await run.send(request, operation);
  assert.equal(run.writes.length, 0);
  const applied = await run.choose(permitted, 'c');
  assert.deepEqual(run.writes.map(({ id }) => id), [instance.id]);
  await run.choose(applied, 'u', 0);
  assert.equal(Date.parse((await run.api.getEvent(instance.id))!.start), Date.parse(local('10:00')));
});

test('a dated occurrence can move in the same request as a task while keeping the series and next occurrence intact', async () => {
  const run = fixture();
  run.seedTask('report', 'Read report', '2026-11-20');
  const pending = run.seedEvent('standup-20', 'Synthetic standup', '10:00', '10:45', {
    recurringEventId: 'standup-series', originalStartTime: { dateTime: local('10:00'), timeZone },
  });
  const next = run.seedEvent('standup-27', 'Synthetic standup', '10:00', '10:45', {
    recurringEventId: 'standup-series', originalStartTime: { dateTime: local('10:00', '2026-11-27'), timeZone },
    start: { dateTime: local('10:00', '2026-11-27'), timeZone }, end: { dateTime: local('10:45', '2026-11-27'), timeZone },
  });
  const series = run.seedEvent('standup-series', 'Synthetic standup', '10:00', '10:45', { recurrence: ['RRULE:FREQ=WEEKLY'] });
  const oldDay = '2026-11-20';
  const newDay = '2026-11-21';
  const request = compound([
    { quote: 'Move the meeting titled "Synthetic standup" from November 20, 2026 to November 21, 2026 at 10:30',
      operation: moveEvent('Synthetic standup', '10:30', newDay, oldDay) },
    { quote: 'Move the task titled "Read report" to November 22, 2026', operation: moveTask('Read report', local('00:00', '2026-11-22')) },
  ]);
  const preview = await run.send(request.text, request.proposal);
  assert.equal(run.writes.length, 0);
  const reply = await run.choose(preview, 'c');
  assert.equal(reply.buttons?.length, 2);
  assert.deepEqual(run.writes.map(({ id }) => id), [pending.id, 'report']);
  assert.equal(Date.parse((await run.api.getEvent(pending.id))!.end), Date.parse(local('11:15', newDay)));
  assert.equal((await run.api.getTask('report'))?.due, '2026-11-22');
  assert.deepEqual(run.events.get(next.id), next);
  assert.deepEqual(run.events.get(series.id), series);
  await run.choose(reply, 'u', 0);
  assert.equal(Date.parse((await run.api.getEvent(pending.id))!.start), Date.parse(local('10:00', oldDay)));
  assert.deepEqual(run.events.get(series.id), series);
  assert.equal((await run.api.getTask('report'))?.due, '2026-11-22');
});

test('two independently named dates from the same series can move in reverse chronological order', async () => {
  const run = fixture();
  const series = run.seedEvent('weekly-series', 'Weekly synthetic sync', '10:00', '10:30', { recurrence: ['RRULE:FREQ=WEEKLY'] });
  for (const day of ['2026-11-20', '2026-11-27', '2026-12-04']) {
    run.seedEvent(`instance-${day}`, 'Weekly synthetic sync', '10:00', '10:30', {
      recurringEventId: series.id, originalStartTime: { dateTime: local('10:00', day), timeZone },
      start: { dateTime: local('10:00', day), timeZone }, end: { dateTime: local('10:30', day), timeZone },
    });
  }
  const request = compound([
    { quote: 'Move the meeting titled "Weekly synthetic sync" from November 27, 2026 to November 28, 2026 at 09:30',
      operation: moveEvent('Weekly synthetic sync', '09:30', '2026-11-28', '2026-11-27') },
    { quote: 'Move the meeting titled "Weekly synthetic sync" from November 20, 2026 to November 21, 2026 at 13:30',
      operation: moveEvent('Weekly synthetic sync', '13:30', '2026-11-21', '2026-11-20') },
  ]);
  const preview = await run.send(request.text, request.proposal);
  assert.equal(run.writes.length, 0);
  const receipt = await run.choose(preview, 'c');
  assert.deepEqual(run.writes.map(({ id }) => id), ['instance-2026-11-27', 'instance-2026-11-20']);
  assert.equal(receipt.buttons?.length, 2);
  assert.equal(Date.parse((await run.api.getEvent('instance-2026-11-27'))!.start), Date.parse(local('09:30', '2026-11-28')));
  assert.equal(Date.parse((await run.api.getEvent('instance-2026-11-20'))!.end), Date.parse(local('14:00', '2026-11-21')));
  assert.equal(Date.parse((await run.api.getEvent('instance-2026-12-04'))!.start), Date.parse(local('10:00', '2026-12-04')));
  assert.deepEqual(run.events.get(series.id), series);
});

test('compound plan validation enforces eight steps and prohibits embedded queries', () => {
  const operation = { kind: 'create', entry: taskProposal('Task') };
  const steps = Array.from({ length: 9 }, (_, index) => ({ quote: `Add task number ${index + 1}`, operation }));
  assert.doesNotThrow(() => parsePlan({ kind: 'compound', steps: steps.slice(0, 8) }));
  assert.throws(() => parsePlan({ kind: 'compound', steps }), /Invalid planner output/);
  assert.throws(() => parsePlan({ kind: 'compound', steps: [steps[0], { quote: 'Show my tasks', operation: {
    kind: 'query', query: { query: 'overdue', before: now },
  } }] }), /Invalid planner output/);
});
