import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NotionWorkspaceError, type Entry, type Workspace } from '../src/agent-contracts.js';
import { notePlanning } from '../src/assistant-notes.js';
import { AssistantWorkspace, type NoteVault } from '../src/assistant-workspace.js';
import type { ChannelEvent } from '../src/channels.js';
import { GoogleApiError, type GoogleEvent, type GoogleTask, type GoogleWorkspace } from '../src/google-api.js';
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
