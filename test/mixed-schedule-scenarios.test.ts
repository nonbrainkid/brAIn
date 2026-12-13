import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { workspaceEvent, type Journal, type JournalAction } from '../src/action-journal.js';
import { BrainAgent, type AgentAccount, type AgentReply } from '../src/agent.js';
import { parsePlan, type ConversationTurn } from '../src/agent-contracts.js';
import { AssistantWorkspace } from '../src/assistant-workspace.js';
import type { ChannelEvent } from '../src/channels.js';
import type { Clarifications, PendingQuestion } from '../src/clarifications.js';
import type { Conversations } from '../src/conversation-memory.js';
import { GoogleApi } from '../src/google-api.js';
import { googleTaskListCommand, recordGoogleTaskListRead } from '../src/google-commands.js';
import { supportsCompound } from '../src/schedule-intent.js';
import type { ExpandTaskQuery } from '../src/task-reference.js';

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
  location?: string;
  colorId?: string;
  visibility?: string;
  transparency?: 'opaque' | 'transparent';
  reminders?: { useDefault: boolean };
  extendedProperties?: { private?: Record<string, string>; shared?: Record<string, string> };
};
type Write = { method: string; provider: 'calendar' | 'task'; id?: string; body?: Partial<RawRecord> };

function generatedInstances(series: RawRecord): RawRecord[] {
  const rule = series.recurrence?.[0];
  const start = series.start;
  const end = series.end;
  if (!rule?.startsWith('RRULE:') || !start || !end) return [];
  const parts = new URLSearchParams(rule.slice(6).replaceAll(';', '&'));
  const frequency = parts.get('FREQ');
  assert.ok(frequency === 'WEEKLY' || frequency === 'DAILY', `Unexpected fixture RRULE ${rule}`);
  const duration = Date.parse(end.dateTime) - Date.parse(start.dateTime);
  const first = Date.parse(start.dateTime);
  const step = Number(parts.get('INTERVAL') ?? 1) * (frequency === 'WEEKLY' ? 7 : 1) * 86_400_000;
  const count = Number(parts.get('COUNT') ?? 100);
  const until = parts.get('UNTIL');
  const last = until ? Date.parse(until.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u, '$1-$2-$3T$4:$5:$6Z')) : Infinity;
  const result: RawRecord[] = [];
  for (let index = 0; index < count; index += 1) {
    const startTime = first + index * step;
    if (startTime > last) break;
    const instanceStart = { ...start, dateTime: new Date(startTime).toISOString() };
    const instanceEnd = { ...end, dateTime: new Date(startTime + duration).toISOString() };
    result.push({ id: `${series.id}_${startTime}`, etag: series.etag, status: 'confirmed', summary: series.summary,
      start: instanceStart, end: instanceEnd, organizer: series.organizer,
      originalStartTime: instanceStart, recurringEventId: series.id });
  }
  return result;
}

function fixture(useClarifications = false) {
  const events = new Map<string, RawRecord>();
  const exceptions = new Set<string>();
  const tasks = new Map<string, RawRecord>();
  const writes: Write[] = [];
  const availabilityReads: { timeMin: string | null; timeMax: string | null; fields: string }[] = [];
  let version = 0;
  const nextVersion = () => `"v${++version}"`;
  let beforeRead: ((read: Pick<Write, 'provider' | 'id'>) => number | undefined) | undefined;
  let beforeWrite: ((write: Write) => number | undefined) | undefined;
  let afterWrite: ((write: Write) => number | undefined) | undefined;
  const provider: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/tasks/v1/users/@me/lists') {
      return Response.json({ items: [{ id: '@default', title: 'Fixture tasks' }] });
    }
    const instancesMatch = /^\/calendar\/v3\/calendars\/primary\/events\/([^/]+)\/instances$/u.exec(url.pathname);
    if (instancesMatch) {
      assert.equal(init?.method ?? 'GET', 'GET');
      const id = decodeURIComponent(instancesMatch[1]!);
      const failure = beforeRead?.({ provider: 'calendar', id });
      if (failure) return new Response(null, { status: failure });
      const series = events.get(id);
      if (!series) return new Response(null, { status: 404 });
      const min = Date.parse(url.searchParams.get('timeMin') ?? '');
      const max = Date.parse(url.searchParams.get('timeMax') ?? '');
      const originalStart = Date.parse(url.searchParams.get('originalStart') ?? '');
      const knownInstances = new Map([...events.values()].filter((item) => item.recurringEventId === id)
        .map((item) => [Date.parse(item.originalStartTime?.dateTime ?? ''), item]));
      const items = generatedInstances(series)
        .map((entry) => knownInstances.get(Date.parse(entry.originalStartTime!.dateTime)) ?? entry)
        .filter((entry) => (url.searchParams.get('showDeleted') === 'true' || entry.status !== 'cancelled')
          && (!Number.isFinite(min) || Date.parse(entry.end?.dateTime ?? '') >= min)
          && (!Number.isFinite(max) || Date.parse(entry.start?.dateTime ?? '') < max)
          && (!Number.isFinite(originalStart) || Date.parse(entry.originalStartTime?.dateTime ?? '') === originalStart));
      const offset = Number(url.searchParams.get('pageToken') ?? 0);
      const limit = Number(url.searchParams.get('maxResults') ?? 250);
      return Response.json({ items: items.slice(offset, offset + limit),
        ...(offset + limit < items.length ? { nextPageToken: String(offset + limit) } : {}) });
    }
    const route = /^\/(?:calendar\/v3\/calendars\/primary\/events|tasks\/v1\/lists\/[^/]+\/tasks)(?:\/([^/]+))?$/u.exec(url.pathname);
    if (!route) return new Response(null, { status: 404 });
    const target = url.pathname.startsWith('/calendar/') ? 'calendar' : 'task';
    const records = target === 'calendar' ? events : tasks;
    const id = route[1] === undefined ? undefined : decodeURIComponent(route[1]);
    const current = id === undefined ? undefined : records.get(id);
    const method = init?.method ?? 'GET';
    if (method === 'GET') {
      const fields = url.searchParams.get('fields') ?? '';
      const availability = target === 'calendar' && id === undefined && fields.includes('start(date,dateTime)');
      if (availability) availabilityReads.push({ timeMin: url.searchParams.get('timeMin'), timeMax: url.searchParams.get('timeMax'), fields });
      const failure = beforeRead?.({ provider: target, id });
      if (failure) return new Response(null, { status: failure });
      if (id !== undefined) return current ? Response.json(current) : new Response(null, { status: 404 });
      const items = [...records.values()].filter((item) => {
        if (target === 'task') return url.searchParams.get('showCompleted') === 'true' || item.status !== 'completed';
        const min = Date.parse(url.searchParams.get('timeMin') ?? '');
        const max = Date.parse(url.searchParams.get('timeMax') ?? '');
        const q = url.searchParams.get('q')?.toLowerCase();
        const expand = url.searchParams.get('singleEvents') === 'true';
        return (url.searchParams.get('showDeleted') === 'true' || item.status !== 'cancelled')
          && (expand ? !item.recurrence : !item.recurringEventId || exceptions.has(item.id))
          && (!Number.isFinite(min) || Date.parse(item.end?.dateTime ?? '') > min)
          && (!Number.isFinite(max) || Date.parse(item.start?.dateTime ?? '') < max)
          && (!q || item.summary?.toLowerCase().includes(q));
      });
      if (availability) {
        assert.doesNotMatch(fields, /summary|description|location|email/u);
        const includesVersion = fields.includes('items(id,etag,');
        return Response.json({ accessRole: 'owner', timeZone, items: items.map(({ id, etag, status, transparency, start, end }) =>
          ({ id, ...(includesVersion ? { etag } : {}), status, transparency, start: start && { dateTime: start.dateTime },
            end: end && { dateTime: end.dateTime } })) });
      }
      const projected = /items\(([^()]+)\)/u.exec(fields)?.[1]?.split(',');
      return Response.json({ items: projected
        ? items.map((item) => Object.fromEntries(Object.entries(item).filter(([name]) => projected.includes(name)))) : items });
    }
    const body = init?.body ? JSON.parse(String(init.body)) as Partial<RawRecord> : undefined;
    const request: Write = { method, provider: target, id: id ?? body?.id, body };
    writes.push(request);
    const earlyFailure = beforeWrite?.(request);
    if (earlyFailure) return new Response(null, { status: earlyFailure });
    if (method === 'POST') {
      const createId = body?.id ?? `task-${version + 1}`;
      if (target === 'calendar' && records.has(createId)) return new Response(null, { status: 409 });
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
      if (body?.extendedProperties?.private) {
        updated.extendedProperties = { ...current.extendedProperties, ...body.extendedProperties,
          private: { ...current.extendedProperties?.private, ...body.extendedProperties.private } };
      }
      if (updated.due === null) delete updated.due;
      records.set(id, updated);
      if (updated.recurringEventId) exceptions.add(id);
      const lateFailure = afterWrite?.(request);
      return lateFailure ? new Response(null, { status: lateFailure }) : Response.json(updated);
    }
    if (method === 'DELETE') {
      records.delete(id);
      const lateFailure = afterWrite?.(request);
      if (lateFailure) return new Response(null, { status: lateFailure });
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
  const questions = new Map<string, PendingQuestion>();
  const clarifications: Clarifications = {
    async claim(event) {
      const saved = questions.get(owner(event));
      questions.delete(owner(event));
      return saved ?? null;
    },
    async save(event, question, context) {
      assert.notEqual(event.input.kind, 'decision');
      if (event.input.kind !== 'decision') questions.set(owner(event), {
        input: event.input, receivedAt: event.receivedAt, question, sameRequest: false, ...context,
      });
    },
  };
  const proposals = new Map<string, unknown>();
  const plannerCalls: string[] = [];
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
  const agent = new BrainAgent({ async plan({ content }) {
    assert.equal(content.kind, 'text');
    assert.ok(proposals.has(content.text), `No planner call expected for ${content.text}`);
    plannerCalls.push(content.text);
    return parsePlan(proposals.get(content.text));
  } }, journal, () => Date.parse(now), useClarifications ? clarifications : undefined, memory);
  const account: AgentAccount = { workspace, timezone: timeZone, workspaceKey: 'isolated-test',
    prepareCreate: async (entry) => workspace.destination(entry) };
  let sequence = 0;
  let elapsed = 0;
  const channelEvent = (input: ChannelEvent['input'], sender = '1'): ChannelEvent => {
    const eventId = (++sequence).toString();
    return { provider: 'telegram', accountId: 'fake-bot', chatId: sender, senderId: sender, eventId,
      receivedAt: new Date(Date.parse(now) + elapsed + sequence * 1000).toISOString(), provenance: 'direct', input };
  };
  const persistDeliveredTaskReply = (event: ChannelEvent, reply: AgentReply) =>
    recordGoogleTaskListRead(memory, event, 'fixture-owner', 'isolated-test', reply.taskList);
  const respond = async (event: ChannelEvent) => {
    const reply = await agent.respond(event, account, async () => assert.fail('No audio expected'));
    if (reply.taskList) await persistDeliveredTaskReply(event, reply);
    return reply;
  };
  async function findTaskList(text: string, expand?: ExpandTaskQuery, accepted = true) {
    const event = channelEvent({ kind: 'text', text });
    const reply = await googleTaskListCommand(event, api, expand);
    assert.ok(reply, `No task list reply for ${text}`);
    if (accepted) await persistDeliveredTaskReply(event, reply);
    return reply;
  }
  return { api, writes, availabilityReads, states, tasks, events, plannerCalls, respond,
    calendarTextEvent: (text: string) => channelEvent({ kind: 'text', text }),
    saveQuestion: (event: ChannelEvent, question: string) => clarifications.save(workspaceEvent(event, account.workspaceKey), question),
    showTaskList: (accepted = true) => findTaskList('/tasks', undefined, accepted),
    findTaskList,
    advanceBy(ms: number) { elapsed += ms; },
    sendFrom(text: string, sender: string) { return respond(channelEvent({ kind: 'text', text }, sender)); },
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
    seedException(item: RawRecord & { recurringEventId: string }) {
      events.set(item.id, item);
      exceptions.add(item.id);
    },
    failBeforeRead(hook: typeof beforeRead) { beforeRead = hook; },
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
        assert.match(moved.text, /Google Calendar.*17:15/);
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

const finals = [
  { title: 'История искусств и дизайна', day: '2026-12-18', start: '08:00', end: '10:00' },
  { title: 'Основы фотографии', day: '2026-12-19', start: '11:00', end: '13:00' },
  { title: 'Архитектура и урбанистика', day: '2026-12-20', start: '14:00', end: '16:00' },
  { title: 'Введение в киноведение', day: '2026-12-23', start: '08:00', end: '10:00' },
  { title: 'Основы композиции', day: '2026-12-23', start: '08:00', end: '10:00' },
] as const;
const finalsRequest = [
  `18 дек (пт), ${finals[0].title}: 08:00-10:00`,
  `19 дек (сб), ${finals[1].title}: 11:00-13:00`,
  `20 дек (вс), ${finals[2].title}: 14:00-16:00`,
  `23 дек (ср), ${finals[3].title}:`,
  '08:00-10:00',
  `23 дек (ср), ${finals[4].title}: 08:00-10:00`,
  '',
  'расписание файналов, будь добр добавь в расписание то что в это время файналы',
  '',
  'еще так как две сессии в одно время одну из них перенесут, еще не сказали когда, но держи в голове это',
].join('\n');

test('an explicitly requested exam roster keeps all five ranges and warns about the unresolved overlap before approval', async () => {
  const run = fixture(true);
  const message = run.calendarTextEvent(finalsRequest);
  const preview = await run.respond(message);
  assert.equal(run.writes.length, 0);
  assert.deepEqual(run.plannerCalls, []);
  assert.match(preview.text, /подтверди/i);
  assert.match(preview.text, /перенос|перенес/iu);
  for (const { title, start, end } of finals) {
    const line = preview.text.split('\n').find((item) => item.includes(title));
    assert.ok(line?.includes(start) && line.includes(end), `Missing full preview interval for ${title}`);
  }
  assert.deepEqual(await run.respond(message), preview);
  assert.match((await run.choose(preview, 'c', undefined, '2')).text, /button is no longer available|кнопка|доступ/iu);
  assert.equal(run.writes.length, 0);

  const receipt = await run.choose(preview, 'c');
  assert.equal(receipt.buttons?.length, finals.length);
  assert.equal(run.writes.length, finals.length);
  assert.equal(run.events.size, finals.length);
  for (const [index, { title, day, start, end }] of finals.entries()) {
    const write = run.writes[index]!;
    assert.equal(write.method, 'POST');
    assert.equal(write.provider, 'calendar');
    assert.ok(write.id);
    assert.deepEqual(write.body?.reminders, { useDefault: false });
    assert.equal(Object.hasOwn(write.body ?? {}, 'attendees'), false);
    const readback = await run.api.getEvent(write.id);
    assert.ok(readback);
    assert.ok(readback.title.includes(title));
    assert.equal(readback.visibility, 'private');
    assert.equal(readback.etag, run.events.get(write.id)?.etag);
    assert.equal(Date.parse(readback.start), Date.parse(local(start, day)));
    assert.equal(Date.parse(readback.end), Date.parse(local(end, day)));
    if (day === '2026-12-23') assert.match(readback.description ?? '', /перенос|перенес/iu);
  }
  assert.equal(run.tasks.size, 0);
  assert.deepEqual(await run.choose(preview, 'c'), receipt);
  assert.deepEqual(await run.respond(message), receipt);
  assert.equal(run.writes.length, finals.length);
});

test('an unrelated Calendar event still blocks an overlap, including after a same-roster event is verified', async () => {
  for (const addedAfterSibling of [false, true]) {
    const run = fixture();
    const preview = await run.send(finalsRequest);
    const addConflict = () => run.seedEvent('private-existing', 'Private appointment', '09:30', '10:30', {
      start: { dateTime: local('09:30', '2026-12-23'), timeZone }, end: { dateTime: local('10:30', '2026-12-23'), timeZone },
    });
    let appointment: RawRecord | undefined;
    if (addedAfterSibling) {
      run.failBeforeRead(({ provider, id }) => {
        if (provider === 'calendar' && id === undefined && run.writes.length === 4) appointment ??= addConflict();
        return undefined;
      });
    } else appointment = addConflict();
    const receipt = await run.choose(preview, 'c');
    assert.doesNotMatch(receipt.text, /Private appointment|private-existing/u);
    assert.deepEqual(run.writes.map(({ body }) => finals.findIndex(({ title }) => body?.summary?.includes(title))),
      addedAfterSibling ? [0, 1, 2, 3] : [0, 1, 2]);
    assert.ok(appointment);
    assert.equal((await run.api.getEvent(appointment.id))?.etag, appointment.etag);
  }
});

test('a changed provider version is not exempt as a same-roster overlap', async () => {
  const run = fixture();
  const preview = await run.send(finalsRequest);
  run.failBeforeRead(({ provider, id }) => {
    if (provider !== 'calendar' || id !== undefined) return undefined;
    const sibling = [...run.events.values()].find(({ summary }) => summary?.includes(finals[3].title));
    if (sibling) run.events.set(sibling.id, { ...sibling, etag: '"changed-after-write"' });
    return undefined;
  });
  await run.choose(preview, 'c');
  assert.deepEqual(run.writes.map(({ body }) => finals.findIndex(({ title }) => body?.summary?.includes(title))), [0, 1, 2, 3]);
  const fourth = run.writes[3]?.id;
  assert.ok(fourth);
  assert.equal((await run.api.getEvent(fourth))?.etag, '"changed-after-write"');
  assert.match(run.availabilityReads.at(-1)?.fields ?? '', /items\(id,etag,/u);
});

test('a shared-slot entry waits for independent readback of its earlier sibling without a repeat write', async () => {
  const run = fixture();
  const preview = await run.send(finalsRequest);
  run.failBeforeRead(({ provider, id }) => provider === 'calendar' && id && run.events.get(id)?.summary?.includes(finals[3].title)
    ? 404 : undefined);
  const pending = await run.choose(preview, 'c');
  assert.deepEqual(run.writes.map(({ body }) => finals.findIndex(({ title }) => body?.summary?.includes(title))), [0, 1, 2, 3]);
  const committedId = run.writes[3]!.id;
  assert.ok(committedId);
  assert.equal(pending.buttons?.filter(({ data }) => data.startsWith('u:')).length, 3);
  run.failBeforeRead(undefined);
  const receipt = await run.choose(pending, 'c');
  assert.equal(receipt.buttons?.filter(({ data }) => data.startsWith('u:')).length, finals.length);
  assert.equal(run.writes.length, finals.length);
  assert.equal(run.writes.filter(({ id }) => id === committedId).length, 1);
  for (const { id } of run.writes.slice(-2)) {
    const event = await run.api.getEvent(id!);
    assert.ok(event);
    assert.equal(Date.parse(event.start), Date.parse(local('08:00', '2026-12-23')));
    assert.equal(Date.parse(event.end), Date.parse(local('10:00', '2026-12-23')));
  }
});

test('invalid or missing date and time in a roster block the whole write', async () => {
  // A weekday that disagrees with its date is a review note, not a blocker: the preview flags it and nothing is written yet.
  const mismatch = fixture(true);
  const flagged = await mismatch.send(finalsRequest.replace('19 дек (сб)', '19 дек (чт)'));
  assert.match(flagged.text, /день недели[^\n]*19 дек \(чт\)/u);
  assert.ok(flagged.buttons?.some(({ data }) => data.startsWith('c:')));
  assert.deepEqual(mismatch.plannerCalls, []);
  assert.equal(mismatch.writes.length, 0);
  for (const invalid of [
    finalsRequest.replace('19 дек (сб)', '32 дек (сб)'),
    finalsRequest.replace('11:00-13:00', '11:00'),
    finalsRequest.replace('11:00-13:00', '13:00-11:00'),
    finalsRequest.replace('19 дек (сб)', '19 ноя (чт)').replace('11:00-13:00', '08:00-09:00'),
    finalsRequest.replace(/\n\nеще так как[^\n]*$/u, ''),
  ]) {
    const run = fixture(true);
    const reply = await run.send(invalid);
    assert.equal(reply.buttons, undefined);
    assert.deepEqual(run.plannerCalls, []);
    assert.equal(run.writes.length, 0);
    assert.equal(run.states.size, 0);
  }
});

test('pasted exam rows with no previous request cannot authorize new events', async () => {
  const run = fixture(true);
  const bareRows = finalsRequest.split('\n\n', 1)[0]!;
  const reply = await run.send(bareRows, { kind: 'clarify', question: 'Хочешь добавить эти даты в календарь?' });
  assert.equal(reply.buttons, undefined);
  assert.equal(run.writes.length, 0);
  assert.equal(run.states.size, 0);
});

test('a short answer or the unchanged list can recover a pending explicit schedule request', async () => {
  const bareRows = finalsRequest.split('\n\n', 1)[0]!;
  for (const followup of ['в сообщении указано', bareRows]) {
    const run = fixture(true);
    await run.saveQuestion(run.calendarTextEvent(finalsRequest), 'На какое точное время назначить первый экзамен?');
    const preview = await run.send(followup);
    assert.equal(run.writes.length, 0);
    assert.deepEqual(run.plannerCalls, []);
    assert.match(preview.text, /перенесут/iu);
    for (const { title, day, start, end } of finals) {
      const line = preview.text.split('\n').find((item) => item.includes(title));
      assert.ok(line?.includes(day) && line.includes(start) && line.includes(end));
    }
    assert.ok(preview.buttons?.some(({ data }) => data.startsWith('c:')));
  }

  const run = fixture(true);
  await run.saveQuestion(run.calendarTextEvent(finalsRequest), 'На какое точное время назначить первый экзамен?');
  const edited = bareRows.replace('08:00-10:00', '08:30-10:00');
  const reply = await run.send(edited, { kind: 'clarify', question: 'Подтверди, какое расписание добавить.' });
  assert.equal(reply.buttons, undefined);
  assert.equal(run.writes.length, 0);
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
  assert.match(followup.text, /Google Calendar.*17:15/);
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

test('a personal meeting creation checks its complete default duration without exposing the conflicting event', async () => {
  const run = fixture();
  const privateHold = run.seedEvent('private-hold', 'Private appointment', '15:45', '16:00');
  run.seedEvent('transparent-hold', 'Optional placeholder', '16:20', '17:30', { transparency: 'transparent' });
  const blocked = await run.send('Schedule a meeting "Planning sync" November 20 at 15:00',
    { kind: 'create', entry: meetingProposal('Planning sync', '15:00') });
  // The busy time is not refused: it is offered as “Add anyway”, and nothing is written before the author agrees.
  assert.match(blocked.text, /overlaps something already in your primary Google Calendar/u);
  assert.match(blocked.text, /Planning sync/u);
  assert.deepEqual(blocked.buttons?.map(({ text }) => text), ['Add anyway', 'Cancel']);
  assert.doesNotMatch(blocked.text, /Private appointment|private-hold/u);
  assert.equal(run.writes.length, 0);
  assert.deepEqual(run.availabilityReads.map(({ timeMin, timeMax }) => [timeMin, timeMax]),
    [[new Date(local('15:00')).toISOString(), new Date(local('16:00')).toISOString()]]);

  const created = await run.send('Schedule a meeting "Planning sync" November 20 at 16:00',
    { kind: 'create', entry: meetingProposal('Planning sync', '16:00') });
  assert.match(created.text, /Planning sync.*Google Calendar/u);
  assert.equal(run.writes.length, 1);
  const [write] = run.writes;
  assert.ok(write?.id && write.method === 'POST');
  const saved = await run.api.getEvent(write.id);
  assert.ok(saved);
  assert.equal(Date.parse(saved.start), Date.parse(local('16:00')));
  assert.equal(Date.parse(saved.end), Date.parse(local('17:00')));
  assert.equal((await run.api.getEvent(privateHold.id))?.etag, privateHold.etag);
});

test('a personal move excludes only the current event and verifies the preserved duration by ID', async () => {
  const run = fixture();
  const original = run.seedEvent('moving-meeting', 'Planning sync', '15:00', '15:45');
  const adjacent = run.seedEvent('adjacent-meeting', 'Another commitment', '16:00', '17:00');
  const moved = await run.send('Move the meeting titled "Planning sync" to November 20 at 15:15', moveEvent('Planning sync', '15:15'));
  assert.match(moved.text, /Planning sync.*Google Calendar/u);
  assert.deepEqual(run.writes.map(({ method, id }) => [method, id]), [['PATCH', original.id]]);
  assert.equal(run.availabilityReads.length, 1);
  const [read] = run.availabilityReads;
  assert.equal(read?.timeMin, new Date(local('15:15')).toISOString());
  assert.equal(read?.timeMax, new Date(local('16:00')).toISOString());
  assert.match(read?.fields ?? '', /items\(id,etag,/u);
  const saved = await run.api.getEvent(original.id);
  assert.ok(saved);
  assert.equal(Date.parse(saved.start), Date.parse(local('15:15')));
  assert.equal(Date.parse(saved.end), Date.parse(local('16:00')));
  assert.equal((await run.api.getEvent(adjacent.id))?.etag, adjacent.etag);
});

test('an unavailable personal Calendar check gives a retryable reply without creating an event', async () => {
  const run = fixture();
  run.failBeforeRead(({ provider, id }) => provider === 'calendar' && id === undefined ? 503 : undefined);
  const request = 'Schedule a meeting "Planning sync" November 20 at 15:00';
  const plan = { kind: 'create', entry: meetingProposal('Planning sync', '15:00') };
  const unavailable = await run.send(request, plan);
  assert.match(unavailable.text, /I couldn’t check your primary Google Calendar/u);
  assert.match(unavailable.text, /Planning sync/u);
  assert.equal(run.writes.length, 0);
  run.failBeforeRead(undefined);
  assert.match((await run.send(request, plan)).text, /Planning sync.*Google Calendar/u);
  assert.equal(run.writes.length, 1);
});

test('a late Calendar conflict skips the reviewed move while its task sibling applies once', async () => {
  const run = fixture();
  const meeting = run.seedEvent('planning-sync', 'Planning sync', '15:00', '15:45');
  const task = run.seedTask('draft-update', 'Draft update', '2026-11-20');
  const unrelated = run.seedTask('other-task', 'Other draft', '2026-11-22');
  const request = compound([
    { quote: 'Move the meeting titled "Planning sync" to November 20, 2026 at 16:30', operation: moveEvent('Planning sync', '16:30') },
    { quote: 'Move the task titled "Draft update" to November 21, 2026', operation: moveTask('Draft update', local('00:00', '2026-11-21')) },
  ]);
  const proposal = await run.send(request.text, request.proposal);
  assert.match(proposal.text, /Confirm these changes/u);
  assert.equal(run.writes.length, 0);
  const conflict = run.seedEvent('late-conflict', 'Private appointment', '17:00', '17:30');
  const receipt = await run.choose(proposal, 'c');
  assert.match(receipt.text, /overlaps something already in your primary Google Calendar/u);
  assert.match(receipt.text, /Planning sync/u);
  assert.match(receipt.text, /Moved “Draft update” in Google Tasks to/u);
  assert.doesNotMatch(receipt.text, /Private appointment|late-conflict/u);
  // The task has its undo button; the busy move waits for “Add anyway” or “Cancel”.
  assert.equal(receipt.buttons?.length, 3);
  assert.deepEqual(run.writes.map(({ method, provider, id }) => [method, provider, id]), [['PATCH', 'task', task.id]]);
  const untouched = await run.api.getEvent(meeting.id);
  assert.equal(untouched?.etag, meeting.etag);
  assert.equal(Date.parse(untouched!.start), Date.parse(local('15:00')));
  assert.equal((await run.api.getTask(task.id))?.due, '2026-11-21');
  assert.equal((await run.api.getTask(unrelated.id))?.due, '2026-11-22');
  assert.equal((await run.api.getEvent(conflict.id))?.etag, conflict.etag);

  // Pressing the old confirm button again checks the time afresh. While it is still busy nothing changes.
  assert.equal((await run.choose(proposal, 'c')).text, receipt.text);
  assert.equal(run.writes.length, 1);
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
  assert.match(reply.text, /Moved “Design review” in Google Calendar to/);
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

test('finds a task by its note, then uses only the shown Google ID on confirmation', async () => {
  const run = fixture();
  run.seedTask('permit', 'Upload the file', undefined, 'Роутинг: курсовой отчёт о сетях');
  run.seedTask('other', 'Review next project', undefined, 'Other relevant details');
  const read = await run.send('таск про курсовой отчёт сделан');
  assert.match(read.text, /Upload the file/u);
  assert.equal(run.plannerCalls.length, 0);
  assert.equal(run.writes.length, 0);
  await run.choose(read, 'c');
  assert.equal(run.writes.length, 1);
  assert.equal(run.writes[0]?.id, 'permit');
  assert.equal((await run.api.getTask('other'))?.status, 'needsAction');
});

const keySearch = 'Где у меня таск, чтобы забрать ключи от офиса?';
const translateKeySearch: ExpandTaskQuery = async (reference) => {
  assert.match(reference, /ключи от офиса/u);
  assert.doesNotMatch(reference, /envelope|studio|key-pickup/u);
  return ['collect the office keys'];
};

test('a natural cross-language task search finds a purpose in notes and a pronoun moves only that Google task', async () => {
  const run = fixture();
  const task = run.seedTask('key-pickup', 'Open the envelope', '2026-11-22', 'Collect the office keys from the front desk.');
  run.seedTask('visitor-pass', 'Call the supervisor', '2026-11-23', 'Ask the office manager for the visitor pass.');
  const result = await run.findTaskList(keySearch, translateKeySearch);
  assert.match(result.text, /1\. Open the envelope/u);
  assert.doesNotMatch(result.text, /Call the supervisor|front desk/u);
  assert.equal(result.taskList?.length, 1);
  assert.equal(result.taskList?.[0]?.id, 'gtask:isolated-binding:key-pickup');
  assert.equal(result.taskList?.[0]?.etag, task.etag);
  assert.deepEqual(run.writes, []);

  run.advanceBy(9 * 60_000);
  run.tasks.set(task.id, { ...task, due: taskDay('2026-11-24'), etag: '"external-deadline-change"' });
  const deadline = await run.send('А когда у неё срок?');
  assert.match(deadline.text, /Open the envelope/u);
  assert.match(deadline.text, /Google Tasks/u);
  assert.match(deadline.text, /24\s+нояб|2026-11-24|24[.]11[.]2026/u);
  assert.deepEqual(run.writes, []);

  run.advanceBy(2 * 60_000);
  const move = await run.send('Перенеси её на завтра');
  assert.match(move.text, /Open the envelope/u);
  assert.deepEqual(run.writes, []);
  await run.choose(move, 'c');
  assert.deepEqual(run.writes.map(({ method, provider, id }) => [method, provider, id]), [['PATCH', 'task', task.id]]);
  assert.equal((await run.api.getTask(task.id))?.due, '2026-11-20');
  assert.equal((await run.api.getTask('visitor-pass'))?.due, '2026-11-23');
  assert.deepEqual(run.plannerCalls, []);
});

test('ambiguous task descriptions require an explicit choice before a versioned provider write', async () => {
  const run = fixture();
  run.seedTask('envelope', 'Open the envelope', '2026-11-22', 'Collect the office keys for the main office.');
  run.seedTask('studio', 'Check the studio', '2026-11-23', 'Collect the office keys for the studio.');
  const result = await run.findTaskList(keySearch, translateKeySearch);
  assert.match(result.text, /1\. Open the envelope.*\n2\. Check the studio/u);
  assert.equal(result.taskList?.length, 2);

  const ambiguous = await run.send('Перенеси её на завтра');
  assert.match(ambiguous.text, /номер/u);
  assert.equal(ambiguous.buttons, undefined);
  assert.deepEqual(run.writes, []);
  assert.equal(run.states.size, 0);

  const move = await run.send('Перенеси вторую на завтра');
  assert.match(move.text, /Check the studio/u);
  assert.doesNotMatch(move.text, /Open the envelope/u);
  assert.deepEqual(run.writes, []);
  await run.choose(move, 'c');
  assert.deepEqual(run.writes.map(({ id }) => id), ['studio']);
  assert.equal((await run.api.getTask('studio'))?.due, '2026-11-20');
  assert.equal((await run.api.getTask('envelope'))?.due, '2026-11-22');
});

test('an ambiguous follow-up does not extend the original task selection window', async () => {
  const run = fixture();
  run.seedTask('envelope', 'Open the envelope', '2026-11-22', 'Collect the office keys for the main office.');
  run.seedTask('studio', 'Check the studio', '2026-11-23', 'Collect the office keys for the studio.');
  await run.findTaskList(keySearch, translateKeySearch);
  run.advanceBy(9 * 60_000);
  assert.match((await run.send('Перенеси её на завтра')).text, /номер/u);
  run.advanceBy(2 * 60_000);
  const expired = await run.send('Перенеси первую на завтра');
  assert.match(expired.text, /\/tasks/u);
  assert.equal(expired.buttons, undefined);
  assert.deepEqual(run.writes, []);
  assert.equal(run.states.size, 0);
});

test('an accepted numbered task list resolves a short move to the exact shown version', async () => {
  const run = fixture();
  run.seedTask('first', 'Upload the file', '2026-11-21');
  run.seedTask('second', 'Talk to a mentor', '2026-11-22');
  const listing = await run.showTaskList();
  assert.match(listing.text, /1\. Upload the file.*\n2\. Talk to a mentor/u);
  const preview = await run.send('Перенеси вторую на завтра');
  assert.match(preview.text, /Talk to a mentor/u);
  assert.doesNotMatch(preview.text, /Upload the file/u);
  assert.equal(run.writes.length, 0);
  await run.choose(preview, 'c');
  assert.equal(run.writes[0]?.id, 'second');
  assert.equal((await run.api.getTask('second'))?.due, '2026-11-20');
  assert.equal(run.plannerCalls.length, 0);
});

test('an ambiguous pronoun, an undelivered list, a stale version, and another chat cannot select a task', async () => {
  const run = fixture();
  const first = run.seedTask('first', 'Upload the file');
  run.seedTask('second', 'Talk to a mentor');
  await run.showTaskList(false);
  assert.match((await run.send('Закрой первую')).text, /\/tasks/u);
  await run.showTaskList();
  assert.match((await run.sendFrom('Закрой первую', '502')).text, /\/tasks/u);
  assert.match((await run.send('Закрой её')).text, /номер/u);
  await run.showTaskList();
  run.tasks.set('first', { ...first, etag: '"changed-outside-brain"' });
  const stale = await run.send('Закрой первую');
  assert.match(stale.text, /\/tasks/u);
  assert.equal(stale.buttons, undefined);
  assert.equal(run.states.size, 0);
  assert.equal(run.writes.length, 0);
  assert.equal(run.plannerCalls.length, 0);
});

test('a singular follow-up can resolve the task created in the immediately preceding turn', async () => {
  const run = fixture();
  await run.send('Добавь таск «Подготовить слайды»', { kind: 'create', entry: taskProposal('Подготовить слайды') });
  assert.equal(run.writes.length, 1);
  const preview = await run.send('Закрой его');
  assert.match(preview.text, /Подготовить слайды/u);
  assert.equal(run.writes.length, 1);
  await run.choose(preview, 'c');
  assert.equal(run.writes.length, 2);
  assert.equal(run.writes[0]?.id ?? [...run.tasks.keys()][0], run.writes[1]?.id);
  assert.equal(run.plannerCalls.length, 1);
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
  assert.match(receipt.text, /Moved “Design review” in Google Calendar to/);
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

test('daily meeting cancellation keeps the English Calendar title and weekly exclusion through short replies', async () => {
  const run = fixture(true);
  const title = 'Daily Meeting Narxoz Incubator';
  run.seedEvent('daily-a', title, '17:00', '18:00');
  run.seedEvent('daily-b', title, '17:00', '18:00', {
    start: { dateTime: local('17:00', '2026-11-21') }, end: { dateTime: local('18:00', '2026-11-21') },
  });
  run.seedEvent('weekly', `Weekly ${title}`, '15:00', '16:00');
  run.seedEvent('adjacent-name', `${title} extra`, '18:00', '19:00');
  run.seedEvent('other-topic', 'Daily Meeting Narxoz Library', '16:00', '17:00');
  const initial = await run.send('убери все дейли митинги нархоз инкубатор из расписания, но еженедельные встречи оставь');
  assert.match(initial.text, /Нашёл в Google Calendar/u);
  assert.match(initial.text, /Daily Meeting Narxoz Incubator/u);
  assert.match(initial.text, /За какой период/u);
  assert.doesNotMatch(initial.text, /Weekly|Library/u);
  assert.equal(initial.buttons, undefined);
  const english = await run.send('на английском проверь названия');
  assert.match(english.text, /Daily Meeting Narxoz Incubator/u);
  const repeated = await run.send('удали все ивенты с нархоз инкубатор в название');
  assert.doesNotMatch(repeated.text, /Weekly|Library/u);
  const protectedTitle = await run.send(`Weekly ${title}`);
  assert.match(protectedTitle.text, /нет среди подходящих встреч/u);
  assert.equal(protectedTitle.buttons, undefined);
  const exact = await run.send('daily meeting narxoz incubator');
  assert.match(exact.text, /Daily Meeting Narxoz Incubator/u);
  assert.doesNotMatch(exact.text, /extra|Weekly|Library/u);
  const approval = await run.send('с 2026-11-20 по 2026-11-21');
  assert.match(approval.text, /Подтвердить изменения/u);
  assert.equal((approval.text.match(/Daily Meeting Narxoz Incubator/gu) ?? []).length, 2);
  assert.doesNotMatch(approval.text, /extra|Weekly|Library/u);
  assert.equal(run.writes.length, 0);
  await run.choose(approval, 'c', undefined, 'another-owner');
  assert.equal(run.writes.length, 0);
  await run.choose(approval, 'c');
  await run.choose(approval, 'c');
  assert.deepEqual(run.writes.map(({ id, body }) => [id, body?.status]), [['daily-a', 'cancelled'], ['daily-b', 'cancelled']]);
  assert.equal((await run.api.getEvent('daily-a'))?.status, 'cancelled');
  assert.equal((await run.api.getEvent('daily-b'))?.status, 'cancelled');
  assert.equal((await run.api.getEvent('weekly'))?.status, 'confirmed');
  assert.equal((await run.api.getEvent('adjacent-name'))?.status, 'confirmed');
  assert.deepEqual(run.plannerCalls, []);
});

test('bounded cancellation shows restricted matches and refuses a stale authorized record', async () => {
  const run = fixture(true);
  const title = 'Daily Meeting Narxoz Incubator';
  run.seedEvent('owned', title, '17:00', '18:00');
  run.seedEvent('recurring', title, '17:00', '18:00', {
    recurringEventId: 'daily-master', originalStartTime: { dateTime: local('17:00'), timeZone },
  });
  run.seedEvent('external', title, '19:00', '20:00', { organizer: { self: false } });
  const unsafe = await run.send('Cancel all daily meetings for Narxoz Incubator from 2026-11-20 through 2027-01-01, keep weekly meetings');
  assert.equal(unsafe.buttons, undefined);
  assert.match(unsafe.text, /Which meetings/u);
  const approval = await run.send('Cancel all daily meetings for Narxoz Incubator on 2026-11-20, keep weekly meetings');
  assert.match(approval.text, /Review and cancel recurring or restricted meetings in Google Calendar/u);
  run.seedEvent('owned', title, '18:00', '19:00');
  await run.choose(approval, 'c');
  assert.deepEqual(run.writes, []);
});

const seriesTitle = 'Weekly synthetic sync';
const seriesTimeZone = 'Asia/Tokyo';
const originalSeriesDay = '2026-11-06';
const seriesTime = (clock: string) => `${originalSeriesDay}T${clock}:00+09:00`;
const entireSeriesRequest = `Move the entire series "${seriesTitle}" to 16:30`;
const futureSeriesRequest = `Move this and following occurrences of "${seriesTitle}" from 2026-11-20 to 16:30`;

function seedSeries(run: ReturnType<typeof fixture>, id = 'weekly-series', extra: Partial<RawRecord> = {}) {
  return run.seedEvent(id, seriesTitle, '10:00', '10:30', {
    start: { dateTime: seriesTime('10:00'), timeZone: seriesTimeZone },
    end: { dateTime: seriesTime('10:30'), timeZone: seriesTimeZone },
    recurrence: ['RRULE:FREQ=WEEKLY'],
    ...extra,
  });
}

for (const [request, earlierDates] of [
  [entireSeriesRequest, /past|earlier|previous/iu],
  [`Перенеси всю серию «${seriesTitle}» на 16:30`, /прошл|прошедш|прошлых|предыдущ/iu],
  [`«${seriesTitle}» сериясының барлық қайталауын 16:30-ға ауыстыр`, /өткен|бұрын|алдыңғы/iu],
] as const) {
  test(`whole-series request previews local scope before moving one master and supporting Undo (${request})`, async () => {
    const run = fixture();
    const master = seedSeries(run, undefined, { extendedProperties: { private: { anotherApp: 'fixture-value' } } });
    const unrelated = run.seedEvent('unrelated', seriesTitle, '14:00', '14:45');
    const preview = await run.send(request);
    assert.deepEqual(run.plannerCalls, []);
    assert.equal(run.writes.length, 0);
    assert.match(preview.text, /Weekly synthetic sync/);
    assert.match(preview.text, /10:00/);
    assert.match(preview.text, /16:30/);
    assert.match(preview.text, /Asia\/Tokyo/);
    assert.match(preview.text, earlierDates);
    await run.choose(preview, 'c', undefined, '2');
    assert.equal(run.writes.length, 0);

    const receipt = await run.choose(preview, 'c');
    const changed = await run.api.getEvent(master.id);
    assert.ok(changed);
    assert.equal(changed.id, master.id);
    assert.equal(Date.parse(changed.start), Date.parse(seriesTime('16:30')));
    assert.equal(Date.parse(changed.end), Date.parse(seriesTime('17:00')));
    assert.notEqual(changed.etag, master.etag);
    assert.deepEqual(run.events.get(master.id)?.recurrence, master.recurrence);
    assert.equal(run.events.get(master.id)?.extendedProperties?.private?.anotherApp, 'fixture-value');
    assert.deepEqual(run.writes.map(({ method, id }) => [method, id]), [['PATCH', master.id]]);
    assert.deepEqual(run.events.get(unrelated.id), unrelated);

    await run.choose(receipt, 'u', 0);
    const restored = await run.api.getEvent(master.id);
    assert.ok(restored);
    assert.equal(Date.parse(restored.start), Date.parse(seriesTime('10:00')));
    assert.equal(Date.parse(restored.end), Date.parse(seriesTime('10:30')));
    assert.deepEqual(run.events.get(master.id)?.recurrence, master.recurrence);
    assert.deepEqual(run.writes.map(({ method, id }) => [method, id]), [['PATCH', master.id], ['PATCH', master.id]]);
    await run.choose(receipt, 'u', 0);
    assert.equal(run.writes.length, 2);
  });
}

test('declining a series preview or presenting a stale master prevents the confirmed patch', async () => {
  const run = fixture();
  const master = seedSeries(run);
  const declined = await run.send(entireSeriesRequest);
  await run.choose(declined, 'd');
  await run.choose(declined, 'c');
  assert.equal(run.writes.length, 0);

  const stale = await run.send(entireSeriesRequest);
  const updated = seedSeries(run, master.id, { start: { dateTime: seriesTime('11:30'), timeZone: seriesTimeZone },
    end: { dateTime: seriesTime('12:00'), timeZone: seriesTimeZone } });
  const receipt = await run.choose(stale, 'c');
  assert.ok(!receipt.buttons?.some((button) => button.data.startsWith('u:')));
  assert.equal(run.writes.length, 0);
  assert.deepEqual(run.events.get(master.id), updated);

  const preview = await run.send(entireSeriesRequest);
  // The lookup URL is still the confirmed ID, but the provider sends a different identity at dispatch time.
  run.events.set(master.id, { ...updated, id: 'unrelated-provider-id' });
  await run.choose(preview, 'c');
  assert.equal(run.writes.length, 0);
});

test('a future-only move, ambiguous time and ambiguous exact master produce no proposal or write', async () => {
  const run = fixture();
  const master = seedSeries(run);
  run.seedEvent('generated-occurrence', seriesTitle, '10:00', '10:30', {
    recurringEventId: master.id, originalStartTime: { dateTime: local('10:00'), timeZone },
  });
  for (const request of [
    `Move "${seriesTitle}" to 16:30 for this and following occurrences`,
    `${entireSeriesRequest} or 17:30`,
  ]) {
    const response = await run.send(request, moveEvent(seriesTitle, '16:30'));
    assert.equal(response.buttons, undefined);
    assert.equal(run.writes.length, 0);
  }
  seedSeries(run, 'other-master-with-same-title');
  const ambiguous = await run.send(entireSeriesRequest);
  assert.equal(ambiguous.buttons, undefined);
  assert.equal(run.writes.length, 0);
  assert.deepEqual(run.events.get(master.id), master);
});

test('a cancelled or renamed exception prevents a whole-series move', async () => {
  for (const status of ['cancelled', 'confirmed']) {
    const run = fixture();
    const master = seedSeries(run);
    run.seedException({ id: 'exception', status, etag: '"exception-etag"', recurringEventId: master.id,
      originalStartTime: { dateTime: local('10:00', '2026-11-13'), timeZone: seriesTimeZone },
      ...(status === 'confirmed' ? { summary: 'Renamed instance', start: { dateTime: local('12:00'), timeZone } } : {}),
    });
    const reply = await run.send(entireSeriesRequest);
    assert.equal(reply.buttons, undefined);
    assert.equal(run.writes.length, 0);
  }
});

test('a mixed series and task move uses the authored clock, preserves a confirmed sibling and reconciles lost response', async () => {
  const run = fixture();
  const master = seedSeries(run);
  const task = run.seedTask('report', 'Read report', '2026-11-20');
  const request = compound([
    { quote: entireSeriesRequest, operation: moveEvent(seriesTitle, '20:25') },
    { quote: 'Move the task titled "Read report" to November 22, 2026',
      operation: moveTask('Read report', local('00:00', '2026-11-22')) },
  ]);
  const preview = await run.send(request.text, request.proposal);
  assert.match(preview.text, /16:30/);
  assert.doesNotMatch(preview.text, /20:25/);
  assert.equal(run.writes.length, 0);
  run.failAfterWrite(({ id }) => {
    if (id !== master.id) return;
    run.failBeforeRead((read) => read.id === master.id ? 503 : undefined);
    return 503;
  });
  const partial = await run.choose(preview, 'c');
  assert.equal(partial.buttons?.length, 1);
  assert.deepEqual([...run.states.values()][0]?.results.map(({ stage }) => stage), ['dispatched', 'applied']);
  assert.equal((await run.api.getTask(task.id))?.due, '2026-11-22');
  run.failBeforeRead(undefined);
  run.failAfterWrite(undefined);
  const receipt = await run.choose(preview, 'c');
  assert.equal(receipt.buttons?.length, 2);
  assert.deepEqual(run.writes.map(({ method, id }) => [method, id]), [['PATCH', master.id], ['PATCH', task.id]]);
  assert.equal(Date.parse((await run.api.getEvent(master.id))!.start), Date.parse(seriesTime('16:30')));
  assert.equal((await run.api.getTask(task.id))?.due, '2026-11-22');
  await run.choose(receipt, 'u', 0);
  assert.equal(Date.parse((await run.api.getEvent(master.id))!.start), Date.parse(seriesTime('10:00')));
  assert.equal((await run.api.getTask(task.id))?.due, '2026-11-22');
});

test('an entire-series move and one move on that series need separate confirmations', async () => {
  const run = fixture();
  const master = seedSeries(run);
  run.seedEvent('same-series-instance', seriesTitle, '10:00', '10:30', {
    recurringEventId: master.id, originalStartTime: { dateTime: local('10:00'), timeZone },
  });
  const request = compound([
    { quote: entireSeriesRequest, operation: moveEvent(seriesTitle, '16:30') },
    { quote: `Move the meeting "${seriesTitle}" from November 20, 2026 to 17:00`,
      operation: moveEvent(seriesTitle, '17:00', undefined, '2026-11-20') },
  ]);
  const reply = await run.send(request.text, request.proposal);
  assert.match(reply.text, /both a series and one of its occurrences/u);
  assert.equal(reply.buttons, undefined);
  assert.equal(run.writes.length, 0);
});

for (const request of [futureSeriesRequest,
  `Перенеси этот и следующие повторы «${seriesTitle}» с 2026-11-20 на 16:30`,
  `«${seriesTitle}» сериясын 2026-11-20 күнінен бастап 16:30-ға ауыстыр`]) {
  test(`a dated future-only split uses confirmation, preserves COUNT and supports Undo (${request})`, async () => {
    const run = fixture();
    const original = seedSeries(run, undefined, { recurrence: ['RRULE:FREQ=WEEKLY;COUNT=5'], location: 'Fixture room',
      colorId: '3', reminders: { useDefault: false }, extendedProperties: { shared: { preserved: 'yes' } } });
    const before = generatedInstances(original).map(({ start }) => start!.dateTime);
    const preview = await run.send(request);
    assert.deepEqual(run.plannerCalls, []);
    assert.match(preview.text, /2026-11-20/);
    assert.match(preview.text, /10:00 → 16:30 · Asia\/Tokyo/);
    assert.equal(run.writes.length, 0);
    await run.choose(preview, 'c', undefined, '2');
    assert.equal(run.writes.length, 0);
    const receipt = await run.choose(preview, 'c');
    const futureId = run.writes[1]?.id;
    assert.ok(futureId && futureId !== original.id);
    const trimmed = run.events.get(original.id)!;
    const future = run.events.get(futureId)!;
    assert.deepEqual(generatedInstances(trimmed).map(({ start }) => start!.dateTime), before.slice(0, 2));
    assert.deepEqual(generatedInstances(future).map(({ start, end }) => [start!.dateTime, end!.dateTime]),
      before.slice(2).map((start) => [new Date(Date.parse(start) + 6.5 * 3_600_000).toISOString(),
        new Date(Date.parse(start) + 7 * 3_600_000).toISOString()]));
    assert.deepEqual(future.recurrence, ['RRULE:FREQ=WEEKLY;COUNT=3']);
    assert.equal(future.location, original.location);
    assert.equal(future.colorId, original.colorId);
    assert.deepEqual(future.reminders, original.reminders);
    assert.deepEqual(future.extendedProperties?.shared, original.extendedProperties?.shared);
    assert.deepEqual(run.writes.map(({ method, id }) => [method, id]), [['PATCH', original.id], ['POST', futureId]]);
    await run.choose(preview, 'c');
    assert.equal(run.writes.length, 2);
    await run.choose(receipt, 'u', 0);
    assert.deepEqual(run.writes.map(({ method, id }) => [method, id]),
      [['PATCH', original.id], ['POST', futureId], ['DELETE', futureId], ['PATCH', original.id]]);
    assert.deepEqual(generatedInstances(run.events.get(original.id)!).map(({ start }) => start!.dateTime), before);
    assert.equal(run.events.has(futureId), false);
  });
}

test('future split reconciles lost trim and create responses while completing an independent task', async () => {
  const run = fixture();
  const original = seedSeries(run);
  const task = run.seedTask('report', 'Read report', '2026-11-20');
  const request = compound([
    { quote: futureSeriesRequest, operation: moveEvent(seriesTitle, '20:25') },
    { quote: 'Move the task titled "Read report" to November 22, 2026', operation: moveTask('Read report', local('00:00', '2026-11-22')) },
  ]);
  const preview = await run.send(request.text, request.proposal);
  assert.match(preview.text, /16:30/);
  assert.doesNotMatch(preview.text, /20:25/);
  run.failAfterWrite(({ provider, method, id }) => {
    if (provider !== 'calendar') return;
    if (method === 'POST') run.failBeforeRead((read) => read.id === id ? 503 : undefined);
    return 503;
  });
  const partial = await run.choose(preview, 'c');
  assert.match(partial.text, /replacement is unverified/);
  assert.equal(partial.buttons?.find(({ data }) => data.startsWith('c:'))?.text, 'Check Calendar');
  assert.equal((await run.api.getTask(task.id))?.due, '2026-11-22');
  assert.match(run.events.get(original.id)!.recurrence![0]!, /UNTIL=20261120T005959Z/u);
  assert.equal(run.writes.length, 3);
  run.failBeforeRead(undefined);
  run.failAfterWrite(undefined);
  const receipt = await run.choose(partial, 'c');
  assert.ok(receipt.buttons?.some(({ data }) => data.startsWith('u:') && data.endsWith(':0')));
  assert.equal(run.writes.length, 3);
});

test('a known rejected future series offers a guarded restore of the original rule', async () => {
  const run = fixture();
  const original = seedSeries(run);
  const preview = await run.send(futureSeriesRequest);
  run.failBeforeWrite(({ method }) => {
    if (method !== 'POST') return;
    run.failBeforeRead((read) => read.id === original.id ? 503 : undefined);
    return 403;
  });
  const partial = await run.choose(preview, 'c');
  assert.equal(partial.buttons?.[0]?.text, 'Restore series');
  assert.match(partial.text, /rejected the replacement/u);
  run.failBeforeRead(undefined);
  await run.choose(partial, 'u', 0);
  assert.deepEqual(run.events.get(original.id)?.recurrence, original.recurrence);
  assert.deepEqual(run.writes.map(({ method }) => method), ['PATCH', 'POST', 'PATCH']);
});

test('undo resumes after losing the replacement deletion result', async () => {
  const run = fixture();
  const original = seedSeries(run);
  const receipt = await run.choose(await run.send(futureSeriesRequest), 'c');
  const futureId = run.writes[1]!.id!;
  run.failAfterWrite(({ method }) => {
    if (method !== 'DELETE') return;
    run.failBeforeRead((read) => read.id === original.id ? 503 : undefined);
    return 503;
  });
  const progress = await run.choose(receipt, 'u', 0);
  assert.equal(progress.buttons?.[0]?.text, 'Check restore');
  assert.equal(run.events.has(futureId), false);
  const unavailable = await run.choose(progress, 'u', 0);
  assert.equal(unavailable.buttons?.[0]?.text, 'Check restore');
  run.failBeforeRead(undefined);
  await run.choose(unavailable, 'u', 0);
  assert.deepEqual(run.events.get(original.id)?.recurrence, original.recurrence);
  assert.deepEqual(run.writes.map(({ method }) => method), ['PATCH', 'POST', 'DELETE', 'PATCH']);
});

test('a definitive rate limit after the trim resumes creation under the original future ID', async () => {
  const run = fixture();
  const original = seedSeries(run);
  const preview = await run.send(futureSeriesRequest);
  run.failBeforeWrite(({ method }) => method === 'POST' ? 429 : undefined);
  await assert.rejects(run.choose(preview, 'c'), /operation unavailable/);
  const futureId = run.writes[1]?.id;
  assert.ok(futureId && !run.events.has(futureId));
  assert.match(run.events.get(original.id)!.recurrence![0]!, /UNTIL=/);
  run.failBeforeWrite(undefined);
  const receipt = await run.choose(preview, 'c');
  assert.ok(receipt.buttons?.some(({ data }) => data.startsWith('u:')));
  assert.deepEqual(run.writes.map(({ method, id }) => [method, id]), [['PATCH', original.id], ['POST', futureId], ['POST', futureId]]);
});

test('future-series approval stops after a master changes, and dates without an occurrence produce no preview', async () => {
  const run = fixture();
  seedSeries(run);
  const unavailable = await run.send(futureSeriesRequest.replace('2026-11-20', '2026-11-21'));
  assert.equal(unavailable.buttons, undefined);
  const preview = await run.send(futureSeriesRequest);
  seedSeries(run, undefined, { location: 'Changed after preview' });
  const receipt = await run.choose(preview, 'c');
  assert.equal(receipt.buttons?.length ?? 0, 0);
  assert.equal(run.writes.length, 0);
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
