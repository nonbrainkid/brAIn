import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { ActionJournal, type ActionData } from '../src/action-journal.js';
import type { Entry } from '../src/agent-contracts.js';
import type { ChannelEvent } from '../src/channels.js';

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;

test('retains a calendar schedule through an encrypted approval and dispatched write', { skip: !nativeUrl }, async () => {
  const schema = 'test_calendar_journal_' + randomUUID().replaceAll('-', '');
  const schemaOwner = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: '-c search_path=' + schema });
  try {
    await schemaOwner.query(`CREATE SCHEMA ${schema}`);
    await pool.query(await readFile('migrations/002_actions.sql', 'utf8'));
    await pool.query('ALTER TABLE notion_actions ADD COLUMN subject_key text');
    const journal = new ActionJournal(pool, Buffer.alloc(32, 16));
    const event: ChannelEvent = { provider: 'telegram', accountId: 'fixture-calendar', chatId: '42', senderId: '42',
      eventId: 'fixture-schedule', receivedAt: '2026-11-26T12:00:00.000Z', provenance: 'direct',
      input: { kind: 'text', text: 'Add these exams to my calendar' } };
    const calendarSchedule = { timezone: 'Asia/Almaty', overlapAcknowledged: true, reschedulePending: true };
    const draft: ActionData = { approval: 'pending', confirmBy: 600000, calendarSchedule,
      mutations: ['Database exam', 'Networking exam'].map((title) => ({ kind: 'create', input: {
        kind: 'meeting', title, body: 'One exam will be moved.', scheduledAt: '2026-12-23T03:00:00.000Z',
        durationMinutes: 120, privateEvent: true, calendarSchedule: true, destination: 'google:fixture',
      } })), results: [{ stage: 'prepared' }, { stage: 'prepared' }] };
    const prepared = await journal.prepare(event, draft);
    assert.deepEqual(prepared.calendarSchedule, calendarSchedule);
    assert.deepEqual(await journal.find(event), prepared);
    const dispatched = await journal.save(prepared, { ...draft, approval: 'accepted',
      results: [{ stage: 'dispatched' }, { stage: 'prepared' }] });
    assert.deepEqual(dispatched?.calendarSchedule, calendarSchedule);
    assert.deepEqual(dispatched?.mutations, draft.mutations);
    assert.deepEqual(await journal.get(event, prepared.id), dispatched);
  } finally {
    await pool.end();
    try { await schemaOwner.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await schemaOwner.end(); }
  }
});

test('forgetting scrubs a dispatched note and linked results without removing the batch or replay key', { skip: !nativeUrl }, async () => {
  const schema = 'test_note_journal_' + randomUUID().replaceAll('-', '');
  const schemaOwner = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: '-c search_path=' + schema });
  try {
    await schemaOwner.query(`CREATE SCHEMA ${schema}`);
    await pool.query(await readFile('migrations/002_actions.sql', 'utf8'));
    await pool.query('ALTER TABLE notion_actions ADD COLUMN subject_key text');
    const journal = new ActionJournal(pool, Buffer.alloc(32, 71));
    const noteId = randomUUID();
    const originalText = 'Private captured draft and transcript';
    const note: Entry = { kind: 'note', id: `brain:${noteId}`, body: originalText, status: 'open',
      title: 'Private title', scheduledAt: null };
    const task: Entry = { kind: 'task', id: 'fixture-task', body: null, status: 'open', title: 'Other item', scheduledAt: null };
    const event: ChannelEvent = { provider: 'telegram', accountId: 'fixture-account', chatId: '42', senderId: '42',
      eventId: 'fixture-capture', receivedAt: '2026-11-25T12:00:00.000Z', provenance: 'direct',
      input: { kind: 'text', text: originalText }, subjectKey: 'fixture-subject' };
    const capture: ActionData = { approval: 'accepted', confirmBy: 0, mutations: [
      { kind: 'create', input: { kind: 'note', title: note.title, body: note.body, scheduledAt: null,
        noteDraft: { title: note.title, body: originalText, source: originalText, transcript: originalText, format: 'audio', mode: 'verbatim' } } },
      { kind: 'create', input: { kind: 'task', title: task.title, body: null, scheduledAt: null } },
    ], results: [{ stage: 'dispatched' }, { stage: 'applied', after: task }] };
    const linked: ActionData = { approval: 'accepted', confirmBy: 0,
      mutations: [{ kind: 'change', before: note, changes: { body: 'Another private version' } }],
      results: [{ stage: 'applied', after: { ...note, body: 'Another private version' } }] };
    const unrelated: ActionData = { approval: 'accepted', confirmBy: 0,
      mutations: [{ kind: 'create', input: { kind: 'note', title: note.title, body: note.body, scheduledAt: null } }],
      results: [{ stage: 'applied', after: { ...note, id: `brain:${randomUUID()}` } }] };
    const captureAction = await journal.prepare(event, capture);
    const editEvent = { ...event, eventId: 'fixture-edit' };
    const linkedAction = await journal.prepare(editEvent, linked);
    const unrelatedEvent = { ...event, eventId: 'different-note' };
    const unrelatedAction = await journal.prepare(unrelatedEvent, unrelated);
    const otherEvent = { ...event, senderId: '43', chatId: '43', subjectKey: 'other-subject' };
    const otherAction = await journal.prepare(otherEvent, linked);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const sources = await journal.scrubSavedNote(client, event.subjectKey!, noteId, (operation) => operation === `${captureAction.id}:0`);
      assert.deepEqual(sources, [journal.captureSourceKey(event)]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    const redacted = { kind: 'create', input: { kind: 'note', title: 'Note removed', body: null, scheduledAt: null } };
    const savedCapture = await journal.find(event);
    const savedEdit = await journal.find(editEvent);
    assert.equal(savedCapture?.id, captureAction.id);
    assert.equal(savedCapture?.version, captureAction.version + 1);
    assert.deepEqual(savedCapture?.mutations, [redacted, capture.mutations[1]]);
    assert.deepEqual(savedCapture?.results, [{ stage: 'undone' }, capture.results[1]]);
    assert.equal(savedEdit?.version, linkedAction.version + 1);
    assert.deepEqual(savedEdit?.mutations, [redacted]);
    assert.deepEqual(savedEdit?.results, [{ stage: 'undone' }]);
    assert.equal(await journal.save(captureAction, capture), null);
    assert.deepEqual(await journal.prepare(event, capture), savedCapture);
    assert.deepEqual(await journal.find(unrelatedEvent), unrelatedAction);
    assert.deepEqual(await journal.find(otherEvent), otherAction);
  } finally {
    await pool.end();
    try { await schemaOwner.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await schemaOwner.end(); }
  }
});
