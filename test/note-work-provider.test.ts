import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NotionWorkspaceError, type EntryInput, type Workspace } from '../src/agent-contracts.js';
import { AssistantWorkspace } from '../src/assistant-workspace.js';
import { GoogleApi, type GoogleWriteJournal } from '../src/google-api.js';

const timezone = 'Asia/Almaty';
const now = '2026-11-25T07:30:00Z';
const binding = 'pilot-owner';
const title = 'Prepare slides';
const day = '2026-11-28';
const block: EntryInput = { kind: 'meeting', title, body: null, scheduledAt: '2026-11-26T10:30:00+05:00',
  durationMinutes: 45, privateEvent: true, destination: `google:${binding}` };
const task: EntryInput = { kind: 'task', title, body: null, scheduledAt: day, destination: `google:${binding}` };

test('a sourced work block is private with Google reminders disabled and requires exact provider proof', async () => {
  let event: Record<string, unknown> = {};
  let persisted: Record<string, unknown> = {};
  let operationId: string;
  const seen: string[] = [];
  const workspace = new AssistantWorkspace({ now, timezone, google: new GoogleApi({ binding,
    accessToken: async () => 'fixture',
    request: async (request, init) => {
      const url = new URL(String(request));
      assert.equal(url.origin, 'https://www.googleapis.com');
      if (init?.method === 'POST') {
        assert.equal(url.pathname, '/calendar/v3/calendars/primary/events');
        assert.equal(url.searchParams.get('sendUpdates'), 'none');
        const body = JSON.parse(String(init.body));
        operationId = body.id;
        assert.match(operationId, /^[a-f0-9]{64}$/u);
        assert.deepEqual(body, {
          summary: title, start: { dateTime: block.scheduledAt, timeZone: timezone },
          end: { dateTime: '2026-11-26T06:15:00.000Z', timeZone: timezone }, visibility: 'private',
          reminders: { useDefault: false },
          id: operationId, extendedProperties: { private: { brAInOperation: operationId } },
        });
        persisted = { ...body, organizer: { self: true }, etag: '"calendar-create"', status: 'confirmed' };
        event = { ...persisted, etag: '"calendar-read"' };
        seen.push('create');
        return Response.json(persisted);
      }
      assert.equal(init?.method ?? 'GET', 'GET');
      assert.equal(url.pathname, `/calendar/v3/calendars/primary/events/${operationId}`);
      seen.push('exact read');
      return Response.json(event);
    },
  }) });
  assert.equal((await workspace.create(block, 'action:1')).lastEditedAt, '"calendar-create"');
  assert.deepEqual(seen, ['create']);
  const verified = await workspace.verifyNoteWorkCreate(block, 'action:1');
  assert.equal(verified?.id, `gcal:${binding}:${persisted.id}`);
  assert.equal(verified?.lastEditedAt, '"calendar-read"');
  assert.deepEqual(seen, ['create', 'exact read']);
  event = { ...persisted, reminders: { useDefault: false, overrides: [] } };
  assert.equal((await workspace.verifyNoteWorkCreate(block, 'action:1'))?.id, verified?.id);

  for (const altered of [
    { ...persisted, id: 'other-id' },
    { ...persisted, extendedProperties: { private: { brAInOperation: 'other-marker' } } },
    { ...persisted, summary: 'Different title' },
    { ...persisted, end: { dateTime: '2026-11-26T06:45:00Z', timeZone: timezone } },
    { ...persisted, visibility: 'public' },
    { ...persisted, organizer: { self: false } },
    { ...persisted, attendees: [{ self: true }] },
    { ...persisted, attendeesOmitted: true },
    { ...persisted, description: 'Unapproved text' },
    { ...persisted, status: 'tentative' },
    { ...persisted, reminders: undefined },
    { ...persisted, reminders: { useDefault: true, overrides: [] } },
    { ...persisted, reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 10 }] } },
    { ...persisted, reminders: { useDefault: false, overrides: null } },
  ]) {
    event = altered;
    assert.equal(await workspace.verifyNoteWorkCreate(block, 'action:1'), null);
  }
  assert.equal(seen.filter((kind) => kind === 'create').length, 1);
});

test('ordinary events and other private events retain the calendar reminder defaults', async () => {
  const bodies: Record<string, unknown>[] = [];
  const google = new GoogleApi({ binding, accessToken: async () => 'fixture', request: async (_request, init) => {
    assert.equal(init?.method, 'POST');
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    return Response.json(body);
  } });
  const workspace = new AssistantWorkspace({ now, timezone, google });
  await workspace.create({ ...block, privateEvent: undefined }, 'ordinary-event');
  await google.createEvent({ title, start: block.scheduledAt!, end: '2026-11-26T06:15:00.000Z',
    timeZone: timezone, visibility: 'private' }, 'private-booking');
  assert.deepEqual(bodies.map((body) => [body.visibility, Object.hasOwn(body, 'reminders')]),
    [[undefined, false], ['private', false]]);
});

test('a sourced task is verified by its journaled remote ID in the default Google Tasks list', async () => {
  let operationKey: string | undefined;
  let savedTaskId: string | undefined;
  const journal: GoogleWriteJournal = {
    readResult: async (kind, key) => kind === 'task' && key === operationKey ? savedTaskId ?? null : null,
    create: async (kind, key, write) => {
      assert.equal(kind, 'task');
      const entry = await write();
      operationKey = key;
      savedTaskId = entry.id;
      return entry;
    },
  };
  const taskRecord = { id: 'workspace-task', title, due: `${day}T00:00:00.000Z`, status: 'needsAction', etag: '"task-create"' };
  let record: Record<string, unknown> = { ...taskRecord, etag: '"task-read"' };
  const seen: string[] = [];
  const workspace = new AssistantWorkspace({ now, timezone, google: new GoogleApi({ binding, journal,
    accessToken: async () => 'fixture',
    request: async (request, init) => {
      const url = new URL(String(request));
      assert.equal(url.origin, 'https://tasks.googleapis.com');
      if (init?.method === 'POST') {
        assert.equal(url.pathname, '/tasks/v1/lists/%40default/tasks');
        assert.deepEqual(JSON.parse(String(init.body)), { title, due: `${day}T00:00:00.000Z`, notes: '' });
        seen.push('create');
        return Response.json(taskRecord);
      }
      assert.equal(init?.method ?? 'GET', 'GET');
      assert.equal(url.pathname, `/tasks/v1/lists/%40default/tasks/${taskRecord.id}`);
      seen.push('exact read');
      return Response.json(record);
    },
  }) });
  assert.equal((await workspace.create(task, 'action:0')).lastEditedAt, '"task-create"');
  assert.equal(await workspace.verifyNoteWorkCreate(task, 'unknown-operation'), null);
  assert.deepEqual(seen, ['create']);
  const verified = await workspace.verifyNoteWorkCreate(task, 'action:0');
  assert.equal(verified?.id, `gtask:${binding}:${taskRecord.id}`);
  assert.equal(verified?.lastEditedAt, '"task-read"');
  assert.equal(verified?.scheduledAt, day);
  assert.deepEqual(seen, ['create', 'exact read']);

  for (const altered of [
    { ...taskRecord, id: 'another-task' },
    { ...taskRecord, due: '2026-11-29T00:00:00Z' },
    { ...taskRecord, title: 'Different title' },
    { ...taskRecord, status: 'completed' },
    { ...taskRecord, notes: 'Unapproved details' },
  ]) {
    record = altered;
    assert.equal(await workspace.verifyNoteWorkCreate(task, 'action:0'), null);
  }
  assert.equal(seen.filter((kind) => kind === 'create').length, 1);
});

test('sourced action verification pins the Google grant and a private block never falls back to Notion', async () => {
  const unexpected = async () => assert.fail('The wrong provider was called');
  const notion: Workspace = { create: unexpected, findByAction: unexpected, findByTitle: unexpected,
    get: unexpected, update: unexpected, archive: unexpected, query: unexpected };
  const workspace = new AssistantWorkspace({ now, timezone, notion, google: new GoogleApi({ binding: 'another-owner',
    accessToken: unexpected, request: unexpected,
  }) });
  await assert.rejects(workspace.verifyNoteWorkCreate(task, 'action:0'), { name: 'NotionWorkspaceError', code: 'conflict' });
  assert.equal(await workspace.verifyNoteWorkCreate({ ...task, destination: undefined }, 'action:0'), null);
  await assert.rejects(workspace.create({ ...block, destination: undefined }, 'action:1'),
    (error) => error instanceof NotionWorkspaceError && error.code === 'rejected');
  await assert.rejects(workspace.create({ ...block, body: 'Saved note transcript' }, 'action:1'),
    (error) => error instanceof NotionWorkspaceError && error.code === 'rejected');
});
