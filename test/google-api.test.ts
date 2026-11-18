import assert from 'node:assert/strict';
import test from 'node:test';
import { GoogleApi, GoogleApiError } from '../src/google-api.js';
import { JobLeaseLostError } from '../src/job-lease.js';

const start = '2026-11-20T15:00:00+05:00';
const end = '2026-11-20T16:00:00+05:00';
const baseEvent = {
  id: 'event1', summary: 'Demo session', start: { dateTime: start }, end: { dateTime: end },
  etag: '"version1"', organizer: { self: true }, status: 'confirmed',
};
const noteId = 'braintestdoc';
const mimeType = 'application/vnd.google-apps.document';
const file = { id: noteId, name: 'Fresh note', mimeType, trashed: false, appProperties: { brAInNote: '1' } };
const docBody = { documentId: noteId, revisionId: 'rev1', body: { content: [
  { endIndex: 1 },
  { endIndex: 5, paragraph: { elements: [{ textRun: { content: 'xyz\n' } }] } },
] } };

test('Calendar paginates within a bounded window and accepts both all-day and timed events', async () => {
  let calls = 0;
  const api = new GoogleApi({
    accessToken: async () => 'demo',
    request: async (input) => {
      const url = new URL(String(input));
      assert.equal(url.pathname, '/calendar/v3/calendars/primary/events');
      assert.equal(url.searchParams.get('singleEvents'), 'true');
      assert.equal(url.searchParams.get('timeMin'), start);
      assert.equal(url.searchParams.get('timeMax'), end);
      calls++;
      if (calls === 1) return Response.json({ items: [baseEvent], nextPageToken: 'next' });
      assert.equal(url.searchParams.get('pageToken'), 'next');
      return Response.json({ items: [{ ...baseEvent, id: 'event2', start: { date: '2026-11-20' }, end: { date: '2026-11-21' } }] });
    },
  });
  const result = await api.listEvents({ timeMin: start, timeMax: end, limit: 2 });
  assert.deepEqual(result.map((event) => [event.id, event.start]), [['event1', start], ['event2', '2026-11-20']]);
  assert.equal(calls, 2);
});

test('Calendar retries an authenticated create with the same event ID and recovers a duplicate by owner marker', async () => {
  let calls = 0;
  let refreshes = 0;
  let checks = 0;
  let eventId = '';
  const api = new GoogleApi({
    binding: 'grant-1',
    accessToken: async (rejected) => {
      if (!rejected) return 'oldToken';
      assert.equal(rejected, 'oldToken');
      refreshes++;
      return 'newToken';
    },
    beforeDispatch: async () => { checks++; },
    request: async (input, init) => {
      calls++;
      const url = new URL(String(input));
      const token = new Headers(init?.headers).get('authorization');
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        assert.match(body.id, /^[a-f0-9]{64}$/u);
        assert.equal(body.id, body.extendedProperties.private.brAInOperation);
        assert.equal(url.searchParams.get('sendUpdates'), 'none');
        if (calls === 1) {
          eventId = body.id;
          assert.equal(token, 'Bearer oldToken');
          return new Response(null, { status: 401 });
        }
        assert.equal(token, 'Bearer newToken');
        assert.equal(body.id, eventId);
        return new Response(null, { status: 409 });
      }
      assert.ok(url.pathname.endsWith(eventId));
      return Response.json({ ...baseEvent, id: eventId, extendedProperties: { private: { brAInOperation: eventId } } });
    },
  });
  const created = await api.createEvent({ title: baseEvent.summary, start, end }, 'operation-1');
  assert.equal(created.id, eventId);
  assert.equal((await api.findEventByOperation('operation-1'))?.id, eventId);
  assert.deepEqual([calls, checks, refreshes], [4, 4, 1]);
});

test('Calendar preserves concurrency control and declines shared or changed calendar events', async () => {
  let source: object = baseEvent;
  let writes = 0;
  const api = new GoogleApi({
    accessToken: async () => 'demo',
    request: async (_, init) => {
      if (!init?.method) return Response.json(source);
      writes++;
      assert.equal(init.method, 'PATCH');
      assert.equal(new Headers(init.headers).get('if-match'), '"version1"');
      assert.deepEqual(JSON.parse(String(init.body)), { summary: 'New title' });
      return Response.json({ ...source, summary: 'New title' });
    },
  });
  assert.equal((await api.updateEvent('event1', { title: 'New title' }, '"version1"')).title, 'New title');
  await assert.rejects(api.updateEvent('event1', { title: 'Wrong version' }, '"version0"'), error('stale', 412));
  source = { ...baseEvent, attendees: [{ self: false }] };
  await assert.rejects(api.deleteEvent('event1'), error('read-only', 403));
  source = { ...baseEvent, recurringEventId: 'series1' };
  await assert.rejects(api.deleteEvent('event1'), error('read-only', 403));
  assert.equal(writes, 1);
});

test('Google Tasks uses date-only due values, enforces task limits and allows completion', async () => {
  const stored = { id: 'task1', title: 'Study', status: 'needsAction', due: '2026-11-20T00:00:00.000Z', etag: '"version1"' };
  let calls = 0;
  const api = new GoogleApi({
    accessToken: async () => 'demo',
    request: async (input, init) => {
      calls++;
      const url = new URL(String(input));
      assert.ok(url.pathname.startsWith('/tasks/v1/lists/%40default/tasks'));
      if (init?.method === 'POST') {
        assert.deepEqual(JSON.parse(String(init.body)), { title: 'Study', due: stored.due });
        return Response.json(stored);
      }
      if (init?.method === 'PATCH') {
        assert.equal(new Headers(init.headers).get('if-match'), '"version1"');
        assert.deepEqual(JSON.parse(String(init.body)), { status: 'completed' });
        return Response.json({ ...stored, status: 'completed' });
      }
      return Response.json(stored);
    },
  });
  const task = await api.createTask({ title: 'Study', due: '2026-11-20' });
  assert.deepEqual([task.listId, task.due], ['@default', '2026-11-20']);
  assert.equal((await api.updateTask('task1', { status: 'completed' })).status, 'completed');
  await assert.rejects(api.createTask({ title: 'Bad date', due: start }), error('invalid', 400));
  await assert.rejects(api.getTask('..'), error('invalid', 400));
  assert.equal(calls, 3);
});

test('Google Docs captures text with Drive metadata in one call and limits reads to app-created notes', async () => {
  const noteText = 'Мысль из голоса\nВторая строка';
  let uploads = 0;
  let docsReads = 0;
  const api = new GoogleApi({
    accessToken: async () => 'demo',
    request: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/upload/drive/v3/files') {
        uploads++;
        assert.equal(init?.method, 'POST');
        assert.equal(url.searchParams.get('uploadType'), 'multipart');
        assert.match(new Headers(init?.headers).get('content-type')!, /^multipart\/related; boundary=/u);
        assert.ok(String(init?.body).includes('"brAInNote":"1"'));
        assert.ok(String(init?.body).includes(noteText));
        return Response.json(file);
      }
      if (url.hostname === 'docs.googleapis.com') {
        docsReads++;
        return Response.json(docBody);
      }
      if (url.pathname.endsWith('/files')) {
        const escaped = "quote\\'\\\\slash";
        assert.ok(url.searchParams.get('q')?.includes(escaped));
        return Response.json({ files: [file, { ...file, id: 'foreign', appProperties: {} }] });
      }
      if (url.pathname.endsWith('/foreign')) return Response.json({ ...file, id: 'foreign', appProperties: {} });
      return Response.json(file);
    },
  });
  assert.equal((await api.createNote({ title: file.name, body: noteText })).body, noteText);
  assert.deepEqual((await api.listNotes({ query: "quote'\\slash" })).map((note) => note.id), [noteId]);
  assert.equal(await api.getNote('foreign'), null);
  assert.ok((await api.getNote(noteId))?.url.endsWith(`/${noteId}/edit`));
  assert.deepEqual([uploads, docsReads], [1, 1]);
});

test('Google Docs applies the write revision and blocks a stale edit before sending it', async () => {
  let writes = 0;
  const api = new GoogleApi({
    accessToken: async () => 'demo',
    request: async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname !== 'docs.googleapis.com') return Response.json(file);
      if (init?.method !== 'POST') return Response.json(docBody);
      writes++;
      assert.deepEqual(JSON.parse(String(init.body)), {
        writeControl: { requiredRevisionId: 'rev1' },
        requests: [
          { deleteContentRange: { range: { startIndex: 1, endIndex: 4 } } },
          { insertText: { location: { index: 1 }, text: 'new copy' } },
        ],
      });
      return Response.json({});
    },
  });
  await assert.rejects(api.updateNote(noteId, { body: 'old copy' }, 'rev0'), error('stale', 412));
  await api.updateNote(noteId, { body: 'new copy' }, 'rev1');
  assert.equal(writes, 1);
});

test('a lost lease prevents the request and propagates intact', async () => {
  const api = new GoogleApi({
    accessToken: async () => 'demo',
    beforeDispatch: async () => { throw new JobLeaseLostError(); },
    request: async () => assert.fail('request should not be dispatched'),
  });
  await assert.rejects(api.createEvent({ title: 'Should not create', start, end }, 'job1'), JobLeaseLostError);
});

function error(reason: GoogleApiError['reason'], status: number) {
  return (value: unknown) => value instanceof GoogleApiError && value.reason === reason && value.status === status;
}
