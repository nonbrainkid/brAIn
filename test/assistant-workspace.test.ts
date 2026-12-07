import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NotionWorkspaceError, type Entry, type MemorySearch, type Workspace } from '../src/agent-contracts.js';
import { notePlanning } from '../src/assistant-notes.js';
import { AssistantWorkspace, type NoteVault } from '../src/assistant-workspace.js';
import type { ChannelEvent } from '../src/channels.js';
import { GoogleApiError, maxTasksPerListForLookup, type GoogleEvent, type GoogleTask, type GoogleWorkspace } from '../src/google-api.js';
import { JobLeaseLostError } from '../src/job-lease.js';
import type { NoteDraft, SecondBrainNote } from '../src/second-brain.js';

const now = '2026-11-18T10:00:00Z';
const timezone = 'Asia/Almaty';
const day = '2026-11-20';
const connection = 'original-connection';
const event: GoogleEvent = {
  id: 'calendar-event', title: 'Синк с Алёной', start: `${day}T10:00:00+05:00`, end: `${day}T10:45:00+05:00`, etag: 'version-1',
};
const task: GoogleTask = {
  id: 'tasks-item', listId: '@default', title: 'Send invoice', status: 'needsAction', due: day, etag: 'version-1',
};

test('note translations keep the owner and original date scope and leave other sources on the primary query', async () => {
  const calls: MemorySearch[] = [];
  const direct = Array.from({ length: 12 }, (_, i): Entry => ({
    id: 'original-' + i, kind: 'note', title: 'Сверка СМВ-42', body: null, scheduledAt: null, status: 'open',
  }));
  const translated: Entry = { ...direct[0]!, id: 'translated', title: 'Calibration receipt СМВ-42' };
  const store = { search: async (subject: string, search: MemorySearch) => {
    assert.equal(subject, 'owner-scope');
    calls.push(search);
    return search.query === 'Calibration receipt СМВ-42' ? [direct[0]!, translated] : direct;
  } } as NoteVault['store'];
  const base = { query: 'Сверка СМВ‑42', kinds: ['note'],
    start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' } satisfies MemorySearch;
  const legacy = notion({ searchMemory: async (search: MemorySearch) => {
    assert.ok(!search.alternateQueries);
    assert.equal(search.query, base.query);
    return [];
  } });
  const workspace = new AssistantWorkspace({ vault: { subject: 'owner-scope', store }, notion: legacy, timezone, now });
  const result = await workspace.searchMemory({ ...base, alternateQueries: [
    'Calibration receipt СМВ-42', 'Calibration receipt СМВ-43', ' calibration receipt СМВ-42 ',
  ] });
  assert.deepEqual(calls, [base, { ...base, query: 'Calibration receipt СМВ-42' }]);
  assert.deepEqual(result.slice(0, 8).map(({ id }) => id), direct.slice(0, 8).map(({ id }) => 'brain:' + id));
  assert.equal(result.at(8)?.id, 'brain:translated');
  assert.equal(result.length, 12);
  assert.equal(new Set(result.map(({ id }) => id)).size, result.length);

  calls.length = 0;
  await workspace.searchMemory({ ...base, kinds: ['task', 'note'], alternateQueries: ['Calibration receipt СМВ-42'] });
  assert.deepEqual(calls, [{ ...base, kinds: ['task', 'note'] }]);
});

async function unexpected(): Promise<never> {
  assert.fail('Unexpected call to the workspace adapter');
}

function google(overrides: Partial<GoogleWorkspace> = {}): GoogleWorkspace {
  return {
    binding: connection, listEvents: unexpected, createEvent: unexpected, getEvent: unexpected,
    findEventByOperation: unexpected, updateEvent: unexpected, deleteEvent: unexpected,
    listTaskLists: unexpected, listTasks: unexpected, createTask: unexpected, getTask: unexpected,
    findTaskByOperation: unexpected, updateTask: unexpected, deleteTask: unexpected,
    listNotes: unexpected, createNote: unexpected, getNote: unexpected, findNoteByOperation: unexpected,
    updateNote: unexpected, deleteNote: unexpected,
    ...overrides,
  };
}

function notion(overrides: Partial<Workspace> = {}): Workspace {
  return {
    findByTitle: unexpected, findByAction: unexpected, create: unexpected, get: unexpected, update: unexpected,
    archive: unexpected, query: unexpected, ...overrides,
  };
}

const isConflict = (err: unknown) => err instanceof NotionWorkspaceError && err.code === 'conflict';

test('calendar creation and rescheduling use the same provider, preserve duration, and reconcile the action ID', async () => {
  let current: GoogleEvent = event;
  const workspace = new AssistantWorkspace({ now, timezone, notion: notion(), google: google({
    async createEvent(input, operationId) {
      assert.deepEqual(input, {
        title: event.title, start: event.start, end: '2026-11-20T05:45:00.000Z', timeZone: timezone,
      });
      assert.equal(operationId, 'create-calendar-event');
      return current;
    },
    async findEventByOperation(actionId) {
      assert.equal(actionId, 'create-calendar-event');
      return current;
    },
    async getEvent(id) {
      assert.equal(id, event.id);
      return current;
    },
    async updateEvent(id, patch, etag) {
      assert.equal(id, event.id);
      assert.equal(etag, current.etag);
      const nextStart = etag === 'version-1' ? `${day}T18:00:00+05:00` : event.start;
      const nextEnd = etag === 'version-1' ? '2026-11-20T13:45:00.000Z' : '2026-11-20T05:45:00.000Z';
      assert.deepEqual(patch, { start: nextStart, end: nextEnd });
      current = { ...current, start: nextStart, end: nextEnd, etag: `${etag}-next` };
      return current;
    },
  }) });

  const destination = workspace.destination({ kind: 'meeting', title: event.title, body: null, scheduledAt: event.start, durationMinutes: 45 });
  const created = await workspace.create(destination, 'create-calendar-event');
  assert.equal(created.id, `gcal:${connection}:${event.id}`);
  assert.equal(created.storageLabel, 'Google Calendar');
  assert.deepEqual(await workspace.findByAction('meeting', 'create-calendar-event', destination), created);
  const moved = await workspace.update(created, { scheduledAt: `${day}T18:00:00+05:00` });
  const restored = await workspace.update(moved, { scheduledAt: created.scheduledAt });
  assert.equal(restored.id, created.id);
  assert.equal(restored.scheduledAt, event.start);
});

test('personal meeting availability uses the write duration and scopes an overlapping move to its current version', async () => {
  const movedStart = `${day}T10:15:00+05:00`;
  const before: Entry = { kind: 'meeting', id: `gcal:${connection}:${event.id}`, title: event.title, scheduledAt: event.start,
    body: null, status: 'open', storageLabel: 'Google Calendar', lastEditedAt: event.etag };
  const calls: Parameters<NonNullable<GoogleWorkspace['readPrimaryBusy']>>[] = [];
  const workspace = new AssistantWorkspace({ now, timezone, google: google({
    async getEvent(id) {
      assert.equal(id, event.id);
      return event;
    },
    async readPrimaryBusy(...args) {
      calls.push(args);
      return args[2] ? [] : [{ start: event.start, end: event.end }];
    },
  }) });
  const input = workspace.destination({ kind: 'meeting', title: event.title, scheduledAt: event.start, body: null });
  assert.equal(await workspace.checkMeetingTime({ input }), 'busy');
  assert.equal(await workspace.checkMeetingTime({ input: { ...input, durationMinutes: 25 } }), 'busy');
  assert.equal(await workspace.checkMeetingTime({ before, scheduledAt: movedStart }), 'available');
  assert.deepEqual(calls, [
    [event.start, '2026-11-20T06:00:00.000Z', undefined],
    [event.start, '2026-11-20T05:25:00.000Z', undefined],
    [movedStart, '2026-11-20T06:00:00.000Z', { id: event.id, etag: event.etag }],
  ]);
});

test('personal meeting availability fails closed on provider gaps and does not handle stale or unlinked targets', async () => {
  const before: Entry = { kind: 'meeting', id: `gcal:${connection}:${event.id}`, title: event.title, scheduledAt: event.start,
    body: null, status: 'open', storageLabel: 'Google Calendar', lastEditedAt: event.etag };
  const change = { before, scheduledAt: `${day}T15:00:00+05:00` };
  let failure: Error | undefined;
  const workspace = new AssistantWorkspace({ now, timezone, google: google({
    async getEvent() { return event; },
    async readPrimaryBusy() {
      if (failure) throw failure;
      assert.fail('Missing or stale records must not request an exclusion');
    },
  }) });
  assert.equal(await workspace.checkMeetingTime({ ...change, before: { ...before, lastEditedAt: 'older' } }), 'conflict');
  assert.equal(await workspace.checkMeetingTime({ ...change, before: { ...before, id: `gcal:other-account:${event.id}` } }), 'conflict');
  assert.equal(await workspace.checkMeetingTime({ ...change, before: { ...before, id: `gseries:${connection}:${event.id}` } }), 'unavailable');
  const notSupported = new AssistantWorkspace({ now, timezone, google: google() });
  assert.equal(await notSupported.checkMeetingTime(change), 'unavailable');
  for (const error of [new GoogleApiError(502, 'uncertain'), new GoogleApiError(403), new GoogleApiError(429)]) {
    failure = error;
    assert.equal(await workspace.checkMeetingTime(change), 'unavailable');
  }
  for (const error of [new GoogleApiError(412, 'stale'), new GoogleApiError(401, 'unlinked')]) {
    failure = error;
    assert.equal(await workspace.checkMeetingTime(change), 'conflict');
  }
  failure = new JobLeaseLostError();
  await assert.rejects(workspace.checkMeetingTime(change), (error: unknown) => error === failure);
});

test('a dated occurrence lookup uses the current local start and preserves exact-title collisions', async () => {
  const originalStart = '2026-11-18T22:15:00Z';
  const currentStart = '2026-11-19T22:15:00Z';
  const currentEnd = '2026-11-19T23:00:00Z';
  const receipt = { seriesId: 'parent-series', originalStart };
  let occurrence: GoogleEvent = { ...event, id: 'instance-moved', start: currentStart, end: currentEnd, recurring: receipt };
  const otherOccurrence: GoogleEvent = { ...occurrence, id: 'instance-neighbour', start: '2026-11-20T23:30:00Z' };
  const oneOff: GoogleEvent = { ...event, id: 'exact-one-off' };
  let lists = 0;
  const workspace = new AssistantWorkspace({ now, timezone, google: google({
    async listEvents(options) {
      lists++;
      assert.deepEqual(options, {
        timeMin: '2026-11-19T00:00:00.000Z', timeMax: '2026-11-22T00:00:00.000Z',
        limit: 100, requireComplete: true,
      });
      return [occurrence, otherOccurrence, oneOff, { ...oneOff, id: 'cancelled', status: 'cancelled' },
        { ...oneOff, id: 'inexact', title: `Старый ${oneOff.title}` }];
    },
    async getEvent(id) {
      assert.equal(id, occurrence.id);
      return occurrence;
    },
    async updateEvent(id, patch, etag, permit) {
      assert.equal(id, occurrence.id);
      assert.equal(etag, occurrence.etag);
      assert.deepEqual(permit, receipt);
      assert.deepEqual(patch, { start: '2026-11-21T14:00:00+05:00', end: '2026-11-21T09:45:00.000Z' });
      occurrence = { ...occurrence, ...patch, etag: 'version-2' };
      return occurrence;
    },
  }) });
  assert.deepEqual(await workspace.findOccurrence!('синк с аленой', '2026-02-30'), []);
  assert.equal(lists, 0);
  const matches = await workspace.findOccurrence!('синк с аленой', day);
  assert.deepEqual(matches.map((match) => [match.id, match.recurring]), [
    [`gcal:${connection}:${occurrence.id}`, receipt], [`gcal:${connection}:${oneOff.id}`, undefined],
  ]);
  const moved = await workspace.update(matches[0]!, { scheduledAt: '2026-11-21T14:00:00+05:00' });
  assert.equal(moved.scheduledAt, '2026-11-21T14:00:00+05:00');
  assert.deepEqual(moved.recurring, receipt);
  await assert.rejects(workspace.update(matches[0]!, { scheduledAt: '2026-11-22T14:00:00+05:00' }), isConflict);
});

test('occurrence cancellation searches only the connected day and pins moved occurrence identity', async () => {
  const recurring = { seriesId: 'weekly', originalStart: '2026-11-19T05:00:00Z' };
  const moved: GoogleEvent = { ...event, id: 'moved', recurring };
  const target = { ...recurring, id: moved.id, start: moved.start, etag: moved.etag };
  let cancelled = false;
  const workspace = new AssistantWorkspace({ now, timezone, notion: notion(), google: google({
    async listEvents(options) {
      assert.deepEqual(options, { timeMin: '2026-11-19T19:00:00.000Z', timeMax: '2026-11-20T19:00:00.000Z',
        limit: 100, requireComplete: true });
      return [event, moved, { ...moved, id: 'outside-day', start: '2026-11-20T19:10:00Z' },
        { ...event, id: 'longer-title', title: event.title + ' twice' }];
    },
    occurrenceCancellations: {
      async inspect(pinned) {
        assert.deepEqual(pinned, target);
        return cancelled ? 'cancelled' : 'eligible';
      },
      async cancel(pinned) {
        assert.deepEqual(pinned, target);
        cancelled = true;
      },
    },
  }) });
  const cancellation = workspace.recurringOccurrenceCancellation!;
  const matches = await cancellation.find(event.title, day);
  assert.deepEqual(matches.map(({ id }) => id), [`gcal:${connection}:${event.id}`, `gcal:${connection}:moved`]);
  assert.equal(await cancellation.inspect(matches[0]!), 'unavailable');
  const before = matches[1]!;
  assert.equal(await cancellation.inspect(before), 'eligible');
  await assert.rejects(cancellation.cancel({ ...before, id: 'gcal:foreign:moved' }), isConflict);
  await cancellation.cancel(before);
  assert.equal(await cancellation.inspect(before), 'cancelled');
});

test('occurrence cancellation lists one complete local range and retains standalone title collisions', async () => {
  const recurring = { seriesId: 'weekly', originalStart: '2026-11-19T13:00:00Z' };
  const first = { ...event, id: 'first-after-midnight', start: '2026-11-19T19:00:00Z',
    end: '2026-11-19T19:45:00Z', recurring };
  const last = { ...event, id: 'last-before-midnight', start: '2026-12-20T18:59:00Z',
    end: '2026-12-20T19:44:00Z', recurring: { ...recurring, originalStart: '2026-12-21T01:00:00Z' } };
  let lists = 0;
  const workspace = new AssistantWorkspace({ now, timezone, notion: notion(), google: google({
    async listEvents(options) {
      lists++;
      assert.deepEqual(options, { timeMin: '2026-11-19T19:00:00.000Z', timeMax: '2026-12-20T19:00:00.000Z',
        limit: 100, requireComplete: true });
      return [
        first,
        { ...event, id: 'same-date-standalone' },
        { ...first, id: 'prior-overlap', start: '2026-11-19T18:59:00Z', recurring: { ...recurring, originalStart: event.start } },
        { ...last, id: 'next-day', start: '2026-12-20T19:00:00Z', recurring: { ...recurring, originalStart: last.start } },
        { ...event, id: 'other-title', title: event.title + ' extended' },
        { ...event, id: 'cancelled', status: 'cancelled' },
        last,
      ];
    },
    occurrenceCancellations: { inspect: unexpected, cancel: unexpected },
  }) });
  const cancellation = workspace.recurringOccurrenceCancellation!;
  const matches = await cancellation.find(event.title, day, '2026-12-20');
  assert.deepEqual(matches.map(({ id, recurring: identity }) => [id, identity]), [
    [`gcal:${connection}:${first.id}`, first.recurring],
    [`gcal:${connection}:same-date-standalone`, undefined],
    [`gcal:${connection}:${last.id}`, last.recurring],
  ]);
  assert.equal(lists, 1);
  for (const lastDay of ['2026-12-21', '2026-11-19', '2026-11-31']) {
    await assert.rejects(cancellation.find(event.title, day, lastDay),
      (error: unknown) => error instanceof NotionWorkspaceError && error.code === 'rejected');
  }
  assert.equal(lists, 1);
});

test('occurrence cancellation rejects duplicate IDs and an incomplete Calendar range', async () => {
  let complete = false;
  const workspace = new AssistantWorkspace({ now, timezone, google: google({
    async listEvents() {
      if (!complete) throw new GoogleApiError(409, 'uncertain');
      return [event, { ...event, title: 'Different title under the same ID' }];
    },
    occurrenceCancellations: { inspect: unexpected, cancel: unexpected },
  }) });
  const cancellation = workspace.recurringOccurrenceCancellation!;
  await assert.rejects(cancellation.find(event.title, day, '2026-11-23'), isConflict);
  complete = true;
  await assert.rejects(cancellation.find(event.title, day, '2026-11-23'), isConflict);
});

test('a dated title lookup retains same-day matches across Calendar and bound Notion', async () => {
  const legacy: Entry = { kind: 'meeting', id: 'notion-match', title: event.title, body: null, scheduledAt: event.start, status: 'open' };
  let googleEvents: GoogleEvent[] = [event];
  const workspace = new AssistantWorkspace({ now, timezone, google: google({ async listEvents() { return googleEvents; } }),
    notion: notion({ async findByTitle(kind, title) {
      assert.equal(kind, 'meeting');
      assert.equal(title, legacy.title);
      return [legacy, { ...legacy, id: 'past', scheduledAt: '2026-11-19T10:00:00+05:00' }, { ...legacy, id: 'no-date', scheduledAt: null }];
    } }),
  });
  assert.deepEqual((await workspace.findOccurrence!(event.title, day)).map(({ id }) => id), [`gcal:${connection}:${event.id}`, legacy.id]);
  googleEvents = [];
  assert.deepEqual(await workspace.findOccurrence!(event.title, day), [legacy]);
});

test('the scoped Google Tasks reference finds a unique open title and never reads other providers', async () => {
  const workspace = new AssistantWorkspace({ now, timezone, notion: notion(), google: google({
    async listTaskLists() { return [{ id: '@default', title: 'Default' }]; },
    async listTasks(listId, options) {
      assert.equal(listId, '@default');
      assert.deepEqual(options, { limit: maxTasksPerListForLookup, requireComplete: true });
      return [task, { ...task, id: 'completed-copy', status: 'completed' }, { ...task, id: 'similar', title: 'Send refund' }];
    },
  }) });
  assert.deepEqual((await workspace.findTaskReference!('Send invoice')).map(({ id }) => id), [`gtask:${connection}:${task.id}`]);
  assert.deepEqual(await workspace.findTaskReference!('Completely unrelated'), []);
});

test('task targets preserve named lists through reread, revision-safe completion, inverse, and deletion', async () => {
  const list = { id: 'extra-list', title: 'Projects' };
  let current: GoogleTask = { ...task, listId: list.id };
  const neighbour: GoogleTask = { ...task, title: 'Separate task with the same ID' };
  const workspace = new AssistantWorkspace({ now, timezone, google: google({
    async listTaskLists() { return [{ id: '@default', title: 'Default' }, list]; },
    async listTasks(id) { return id === list.id ? [current] : [neighbour]; },
    async getTask(id, listId) {
      assert.equal(id, task.id);
      return listId === list.id ? current : neighbour;
    },
    async updateTask(id, changes, listId, etag) {
      assert.deepEqual([id, listId, etag], [current.id, list.id, current.etag]);
      assert.ok(changes.status);
      current = { ...current, status: changes.status, etag: `${etag}-next` };
      return current;
    },
    async deleteTask(id, listId, etag) {
      assert.deepEqual([id, listId, etag], [current.id, list.id, current.etag]);
    },
  }) });
  const [target] = await workspace.findGoogleTaskTargets!(task.title, 'exact');
  assert.equal(target?.id, `gtask:${connection}:${list.id}:${task.id}`);
  assert.deepEqual(await workspace.get('task', target!.id), target);
  assert.equal((await workspace.get('task', `gtask:${connection}:${task.id}`))?.title, neighbour.title);
  const updated = await workspace.update(target!, { status: 'done' });
  assert.equal(updated.status, 'done');
  const restored = await workspace.update(updated, { status: 'open' });
  assert.deepEqual([restored.id, restored.status], [target!.id, 'open']);
  await workspace.archive(restored);
});

test('exact completed task takes precedence over an open partial reference and open list collisions are retained', async () => {
  const completed: GoogleTask = { ...task, id: 'closed', status: 'completed' };
  const related = { ...task, id: 'related', title: 'Send invoice to the organizer' };
  const extra = { id: 'extra-list', title: 'Projects' };
  let extras = [related];
  const workspace = new AssistantWorkspace({ now, timezone, google: google({
    async listTaskLists() { return [{ id: '@default', title: 'Default' }, extra]; },
    async listTasks(id, options) { return id === extra.id ? extras.map((entry) => ({ ...entry, listId: extra.id }))
      : options?.showCompleted ? [completed] : []; },
  }) });
  assert.deepEqual((await workspace.findGoogleTaskTargets!(task.title, 'reference', true)).map(({ status }) => status), ['done']);
  assert.deepEqual((await workspace.findGoogleTaskTargets!(task.title, 'reference')).map(({ title }) => title), [related.title]);
  extras = [task, { ...task, id: 'duplicate' }];
  assert.equal((await workspace.findGoogleTaskTargets!(task.title, 'exact', true)).length, 2);
});

test('task resolution refuses a partial search when another Google list cannot be fully scanned', async () => {
  const workspace = new AssistantWorkspace({ now, timezone, google: google({
    async listTaskLists() { return [{ id: 'visible', title: 'Visible' }, { id: 'limited', title: 'Limited' }]; },
    async listTasks(listId) {
      if (listId === 'limited') throw new GoogleApiError(409, 'uncertain');
      return [task];
    },
  }) });
  await assert.rejects(workspace.findGoogleTaskTargets!(task.title, 'exact'), isConflict);
});

test('completed task descriptions remain available without a model lookup', async () => {
  const worksheet: GoogleTask = {
    ...task, id: 'closed-lab', title: 'Upload worksheet', notes: 'OIB lab evidence', status: 'completed',
  };
  const workspace = new AssistantWorkspace({ now, timezone, google: google({
    async listTaskLists() { return [{ id: '@default', title: 'Default' }]; },
    async listTasks(_id, options) { return options?.showCompleted ? [task, worksheet] : [task]; },
  }) });
  const matches = await workspace.findGoogleTaskTargets!('лабораторную по ОИБ', 'reference', true,
    async () => assert.fail('A grounded completed match must not require a model'));
  assert.deepEqual(matches.map(({ title, status }) => ({ title, status })), [{ title: worksheet.title, status: 'done' }]);
});

test('task creation, completion and its inverse keep the due day across timezones', async () => {
  let current: GoogleTask = task;
  const workspace = new AssistantWorkspace({ now, timezone, notion: notion({ async query() { return []; } }), google: google({
    async createTask(input, listId, actionId) {
      assert.deepEqual(input, { title: task.title, due: day, notes: null });
      assert.equal(listId, undefined);
      assert.equal(actionId, 'new-task');
      return current;
    },
    async updateTask(id, patch, listId, etag) {
      assert.equal(id, current.id);
      assert.equal(listId, undefined);
      assert.equal(etag, current.etag);
      const status = current.status === 'needsAction' ? 'completed' : 'needsAction';
      assert.deepEqual(patch, { status });
      current = { ...current, status, etag: `${etag}-next` };
      return current;
    },
    async listTaskLists() { return [{ id: '@default', title: 'Default' }]; },
    async listTasks() { return [current]; },
  }) });

  const input = workspace.destination({
    kind: 'task', title: task.title, body: null, scheduledAt: '2026-11-19T23:00:00Z',
  });
  const saved = await workspace.create(input, 'new-task');
  assert.equal(saved.scheduledAt, day);
  assert.equal(saved.storageLabel, 'Google Tasks');
  assert.deepEqual(await workspace.query({ query: 'overdue', before: `${day}T23:00:00+05:00` }), []);
  assert.equal((await workspace.query({ query: 'overdue', before: '2026-11-21T09:00:00+05:00' }))[0]!.id, saved.id);
  const completed = await workspace.update(saved, { status: 'done' });
  assert.equal(completed.status, 'done');
  const undone = await workspace.update(completed, { status: 'open' });
  assert.equal(undone.id, saved.id);
  assert.equal(undone.scheduledAt, day);
  assert.equal(undone.status, 'open');
});

test('the Google task creation route preserves an explicit due day omitted by the planner', async () => {
  const workspace = new AssistantWorkspace({ now, timezone, google: google({
    async createTask(input) {
      assert.equal(input.due, day);
      return task;
    },
  }) });
  const userText = 'Add a task titled "Send invoice" due November 20, 2026.';
  const original = { kind: 'task' as const, title: task.title, scheduledAt: null, body: null };
  const originalEvent: ChannelEvent = {
    provider: 'telegram', accountId: 'test-bot', senderId: '42', chatId: '42', eventId: 'test-due',
    receivedAt: now, provenance: 'direct', input: { kind: 'text', text: userText },
  };
  const options = notePlanning(originalEvent, {
    store: { style: unexpected, setStyle: unexpected, recall: unexpected, get: unexpected }, subject: 'test', writer: null, workspace,
  });
  const request = { receivedAt: now, single: true, content: { kind: 'text' as const, text: userText } };
  const staged = await options.prepareCreate!(original, request);
  assert.ok(!('question' in staged));
  assert.equal(staged.scheduledAt, day);
  assert.equal((await workspace.create(staged, 'create-fixed-task')).scheduledAt, day);
  const conflicting = await options.prepareCreate!(original, { ...request, content: {
    kind: 'text', text: 'Add a task titled "Send invoice" due November 20, 2026, or November 21, 2026.',
  } });
  assert.deepEqual(conflicting, { question: 'What exact date is the task due?' });
});

test('disconnection and reconnection cannot redirect an approved action or Undo to a different Google or Notion account', async () => {
  const original = new AssistantWorkspace({ now, timezone, google: google() });
  const proposed = original.destination({ kind: 'meeting', title: event.title, scheduledAt: event.start, body: null });
  const prior: Entry = { id: `gcal:${connection}:${event.id}`, status: 'open', kind: 'meeting',
    title: event.title, scheduledAt: event.start, body: null, lastEditedAt: event.etag };

  for (const next of [undefined, google({ binding: 'different-connection' })]) {
    const workspace = new AssistantWorkspace({ now, timezone, google: next, notion: notion() });
    assert.equal(await workspace.get(prior.kind, prior.id), null);
    await assert.rejects(workspace.findByAction(prior.kind, 'old-action', proposed), isConflict);
    await assert.rejects(workspace.create(proposed, 'old-action'), isConflict);
    await assert.rejects(workspace.update(prior, { title: 'Renamed event' }), isConflict);
    await assert.rejects(workspace.archive(prior), isConflict);
  }
});

test('a note survives a Docs failure, attaches after reconciliation, and preserves a later Docs edit during Undo', async () => {
  const draft: NoteDraft = {
    title: 'Budget thought', source: 'Um, we can save seven.', body: 'We can save seven.', format: 'audio',
    mode: 'clean', transcript: 'Add a note, um, we can save seven.',
  };
  const document = { id: 'doc1', title: draft.title, body: draft.body, url: 'https://docs.google.com/document/d/doc1/edit' };
  let note: SecondBrainNote | undefined;
  let doc = { ...document };
  let mirrorAttempts = 0;
  let trashed = false;
  const subject = 'notes-for-sender';
  const vault: NoteVault = { subject, store: {
    async create(owner, operationId, input) {
      assert.equal(owner, subject);
      assert.equal(operationId, 'save-audio-note');
      assert.deepEqual(input, draft);
      assert.equal(note, undefined);
      note = { ...input, id: '7f9d7e10-c4c2-4d3a-a8ba-899a356449a3', status: 'open', receivedAt: now, lastEditedAt: now };
      return note;
    },
    async findByOperation(owner, operationId) {
      assert.equal(owner, subject);
      assert.equal(operationId, 'save-audio-note');
      return note ?? null;
    },
    async attachDocument(owner, id, item) {
      assert.equal(owner, subject);
      assert.ok(note);
      assert.equal(id, note.id);
      assert.equal(item.binding, connection);
      note = { ...note, documentId: item.id, documentBinding: item.binding, url: item.url };
      return note;
    },
    async get(owner, id) {
      assert.equal(owner, subject);
      return note?.id === id ? note : null;
    },
    async update(owner, id, patch, expectedEditedAt) {
      assert.equal(owner, subject);
      assert.ok(note);
      assert.equal(id, note.id);
      assert.equal(expectedEditedAt, note.lastEditedAt);
      note = { ...note, ...patch };
      return note;
    },
    search: unexpected,
  } };
  const workspace = new AssistantWorkspace({ now, timezone, vault, notion: notion(), google: google({
    async createNote(payload, operationId) {
      assert.equal(operationId, note?.id);
      assert.deepEqual(payload, { title: draft.title, body: draft.body });
      if (++mirrorAttempts === 1) throw new GoogleApiError(503);
      return document;
    },
    async getNote(id) {
      assert.equal(id, document.id);
      return doc;
    },
    async deleteNote(id) {
      assert.equal(id, document.id);
      trashed = true;
    },
  }) });

  const destination = workspace.destination({
    kind: 'note', title: draft.title, body: draft.body, scheduledAt: null, noteDraft: draft,
  });
  const local = await workspace.create(destination, 'save-audio-note');
  assert.equal(local.noteSyncPending, true);
  assert.equal(local.url, undefined);
  assert.equal(note?.source, draft.source);
  assert.equal(note?.transcript, draft.transcript);

  const mirrored = await workspace.findByAction('note', 'save-audio-note', destination);
  assert.ok(mirrored);
  assert.equal(mirrored.id, local.id);
  assert.equal(mirrored.url, document.url);
  assert.equal(mirrored.noteSyncPending, false);

  doc = { ...doc, body: 'Later direct edit.' };
  await assert.rejects(workspace.archive(mirrored), isConflict);
  assert.equal(trashed, false);
  assert.equal(note?.status, 'open');
  doc = { ...document };
  await workspace.archive(mirrored);
  assert.equal(trashed, true);
  assert.equal(note?.status, 'cancelled');
  assert.equal(await workspace.get('note', local.id), null);
});

test('default grounding limits model memory to local and Notion data while exact title lookup can query Google', async () => {
  let googleReads = 0;
  const noteLink = 'https://docs.google.com/document/d/example/edit';
  const previous = (kind: 'note' | 'task', id: string): Entry => ({
    kind, id, title: id, body: null, scheduledAt: null, status: 'open',
  });
  const vault: NoteVault = { subject: 'one-user', store: {
    create: unexpected, get: unexpected, findByOperation: unexpected, update: unexpected, attachDocument: unexpected,
    async search(owner, search) {
      assert.equal(owner, 'one-user');
      assert.equal(search.query, '');
      return Array.from({ length: 20 }, (_, i) => ({ ...previous('note', String(i)), url: noteLink }));
    },
  } };
  const legacy = notion({
    async searchMemory() { return Array.from({ length: 40 }, (_, i) => previous('task', `notion-${i}`)); },
    async findByTitle() { return []; },
  });
  const remote = google({
    async listEvents() { googleReads++; return [event]; },
    async listTaskLists() { return [{ id: '@default', title: 'Default' }]; },
    async listTasks() { googleReads++; return [task]; },
  });
  const args = { now, timezone, notion: legacy, vault, google: remote };
  const workspace = new AssistantWorkspace(args);
  const memory = await workspace.searchMemory({ query: '' });
  assert.equal(memory.length, 40);
  assert.equal(memory.filter((record) => record.id.startsWith('brain:')).length, 12);
  assert.ok(memory.every((record) => record.url === undefined && record.storageLabel === undefined));
  assert.equal(googleReads, 0);
  assert.deepEqual(await workspace.findExact?.('meeting', event.title, 'Перенеси её на 18:00'), []);
  assert.deepEqual(await workspace.findExact?.('meeting', event.title, 'Перенеси Синк с Аленойшей'), []);
  assert.equal(googleReads, 0);
  const matched = await workspace.findExact?.('meeting', event.title, 'Перенеси «СИНК С АЛЕНОЙ» на 18:00');
  assert.deepEqual(matched?.map(({ id }) => id), [`gcal:${connection}:${event.id}`]);
  assert.equal(googleReads, 1);

  const optedIn = new AssistantWorkspace({ ...args, googleAiGrounding: true });
  const expanded = await optedIn.searchMemory({ query: '' });
  assert.equal(expanded.length, 40);
  assert.ok(expanded.some((record) => record.storageLabel === 'Google Calendar'));
  assert.ok(expanded.some((record) => record.storageLabel === 'Google Tasks'));
  assert.ok(expanded.some((record) => record.url === noteLink));
});
