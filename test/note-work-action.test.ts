import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { ActionJournal, type ActionData, type Journal, type JournalAction } from '../src/action-journal.js';
import { NotionWorkspaceError, type Entry, type EntryInput, type Workspace } from '../src/agent-contracts.js';
import { BrainAgent, type AgentAccount } from '../src/agent.js';
import type { ChannelEvent } from '../src/channels.js';

const now = '2031-03-18T08:00:00.000Z';
const source = { noteId: '1ebf01bb-4980-4e88-9b41-ad631644fa3d', lastEditedAt: now };
const actionId = 'f31d76c1-f354-4842-843d-f1e4d580d854';
const zone = 'Asia/Almaty';
const entries: EntryInput[] = [
  { kind: 'task', title: 'Finish the slides', scheduledAt: '2031-03-21', body: null, destination: 'google:bound' },
  { kind: 'meeting', title: 'Finish the slides', scheduledAt: '2031-03-19T11:30:00.000Z', body: null,
    durationMinutes: 90, destination: 'google:bound', privateEvent: true },
];

const authored: ChannelEvent = { provider: 'telegram', accountId: 'note-work-fixture', eventId: 'authored',
  receivedAt: now, senderId: '42', chatId: '42', provenance: 'direct', input: { kind: 'text', text: '/note-work fixture' } };

function setup() {
  let note: Entry | null = { kind: 'note', status: 'open', id: `brain:${source.noteId}`, title: 'Private source', body: 'Do not copy private body',
    lastEditedAt: source.lastEditedAt, scheduledAt: null };
  let action: JournalAction | null = null;
  let busy = false;
  let availabilityUnavailable = false;
  let hideTask = false;
  let failTask = false;
  let rateLimitBlock = false;
  let changeDuringAvailability = false;
  const provider = new Map<string, Entry>();
  const writes: { key: string; input: EntryInput }[] = [];
  const reads: string[] = [];
  const archived: string[] = [];
  const applied: string[] = [];
  const workspace: Workspace = {
    async findByTitle() { return []; },
    async findByAction() { assert.fail('A note-work action requires the independent scoped verifier'); },
    async checkMeetingTime() {
      if (changeDuringAvailability) note = { ...note!, lastEditedAt: '2031-03-18T08:00:01.000Z' };
      if (availabilityUnavailable) return 'unavailable';
      return busy ? 'busy' : 'available';
    },
    async create(input, key) {
      assert.equal(provider.has(key), false, 'A dispatched create must not be repeated');
      writes.push({ key, input });
      if (rateLimitBlock && input.kind === 'meeting') throw new NotionWorkspaceError('unavailable');
      const entry: Entry = { ...input, id: `${input.kind === 'task' ? 'gtask' : 'gcal'}:bound:provider-${writes.length}`,
        status: 'open', lastEditedAt: 'provider-etag', storageLabel: input.kind === 'task' ? 'Google Tasks' : 'Google Calendar' };
      provider.set(key, entry);
      if (failTask && input.kind === 'task') throw new NotionWorkspaceError('unknown');
      return { ...entry, url: 'https://example.invalid/unverified-response' };
    },
    async verifyNoteWorkCreate(input, key) {
      reads.push(key);
      if (hideTask && input.kind === 'task') return null;
      return structuredClone(provider.get(key) ?? null);
    },
    async get(kind, id) {
      if (kind === 'note') return note?.id === id ? structuredClone(note) : null;
      return structuredClone([...provider.values()].find((entry) => entry.kind === kind && entry.id === id) ?? null);
    },
    async update() { assert.fail('Unexpected update'); },
    async archive(entry) {
      archived.push(entry.id);
      const found = [...provider].find(([, remote]) => remote.id === entry.id);
      assert.ok(found);
      provider.delete(found[0]);
    },
    async query() { return []; },
  };
  const scoped = (event: ChannelEvent) => event.accountId === JSON.stringify([authored.accountId, 'google-note-work'])
    && event.chatId === authored.chatId && event.senderId === authored.senderId;
  const journal: Journal = {
    async find(event) { return scoped(event) && event.eventId === authored.eventId ? structuredClone(action) : null; },
    async get(event, id) { return scoped(event) && id === actionId ? structuredClone(action) : null; },
    async prepare(event, data) {
      assert.equal(action, null);
      assert.ok(scoped(event));
      action = { ...data, id: actionId, ownerKey: 'fixture-owner', version: 0 };
      return structuredClone(action);
    },
    async save(previous, data) {
      assert.equal(previous.version, action?.version);
      action = { ...data, id: previous.id, ownerKey: previous.ownerKey, version: previous.version + 1 };
      return structuredClone(action);
    },
  };
  const agent = new BrainAgent({ plan: async () => assert.fail('Explicit note work never invokes a model') }, journal, () => Date.parse(now));
  const account: AgentAccount = { workspace, timezone: zone, workspaceKey: 'google-note-work', language: 'en',
    onWorkflowApplied: (at) => { applied.push(at); } };
  return {
    preview: (event = authored) => agent.proposeNoteWork(event, account, source, entries),
    click: (data = `c:${actionId}`, event: Partial<ChannelEvent> = {}) => agent.respond({
      ...authored, eventId: 'callback', input: { kind: 'decision', callbackId: 'cb', data }, ...event,
    }, account, async () => assert.fail('Unexpected media load')),
    writes, reads, archived, applied, get action() { return structuredClone(action); },
    hideTask: () => { hideTask = true; failTask = true; },
    showTask: () => { hideTask = false; },
    erasePin: () => { note = null; action!.noteWork = null; },
    changeZone: () => { account.timezone = 'UTC'; },
    changeDuringAvailability: () => { changeDuringAvailability = true; },
    setBusy: () => { busy = true; },
    availabilityUnavailable: (value: boolean) => { availabilityUnavailable = value; },
    rateLimitBlock: (value: boolean) => { rateLimitBlock = value; },
  };
}

test('a private authored plan previews the source and exact dates, then verifies both distinct writes', async () => {
  const f = setup();
  const preview = await f.preview();
  assert.equal(preview.text, ['Add this to your schedule?',
    '• the task “Finish the slides” in Google Tasks, due Friday 21 March',
    '• time for “Finish the slides” in Google Calendar: Wednesday 19 March, 16:30–18:00'].join('\n'));
  assert.doesNotMatch(preview.text, /\/note-show/u);
  assert.deepEqual(preview.buttons?.at(-1), { text: 'Source note', data: `n:s:${source.noteId}` });
  assert.equal(f.writes.length, 0);
  assert.deepEqual(f.action?.noteWork, { ...source, timezone: zone });

  await f.click(`c:${actionId}`, { senderId: '43' });
  assert.equal(f.writes.length, 0);
  const receipt = await f.click();
  assert.deepEqual(f.writes.map(({ key, input }) => [key, input.kind, input.body]), [[`${actionId}:0`, 'task', null], [`${actionId}:1`, 'meeting', null]]);
  assert.equal(f.writes[1]?.input.privateEvent, true);
  assert.deepEqual(f.reads, [`${actionId}:0`, `${actionId}:1`]);
  assert.match(receipt.text, new RegExp(`/note-work-remind ${actionId} 1 19:00`));
  assert.doesNotMatch(receipt.text, /unverified-response|private body/u);
  const replay = await f.click();
  assert.deepEqual(replay, receipt);
  assert.deepEqual(f.applied, [now]);
  assert.equal(f.writes.length, 2);
});

test('an edit during availability stops the next write while retaining the verified task receipt and Undo', async () => {
  const f = setup();
  await f.preview();
  f.changeDuringAvailability();
  const partial = await f.click();
  assert.equal(f.writes.length, 1);
  assert.equal(f.action?.results[1]?.blockedBy, 'note-changed');
  assert.match(partial.text, /source note or time zone changed/u);
  assert.ok(partial.buttons?.some(({ data }) => data === `u:${actionId}:0`));
  await f.click(`u:${actionId}:0`);
  assert.equal(f.archived.length, 1);
  assert.deepEqual(f.action?.noteWork, { ...source, timezone: zone });
});

test('changing the displayed time zone blocks new writes before dispatch', async () => {
  const f = setup();
  await f.preview();
  f.changeZone();
  const blocked = await f.click();
  assert.match(blocked.text, /time zone changed/u);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.action?.results.map(({ stage }) => stage), ['conflict', 'conflict']);
});

test('a lost task response is reconciled read-only after erasure, with no source link and with Undo', async () => {
  const f = setup();
  await f.preview();
  f.hideTask();
  f.setBusy();
  const pending = await f.click();
  assert.equal(f.action?.results[0]?.stage, 'dispatched');
  assert.equal(f.action?.results[1]?.blockedBy, 'busy');
  assert.ok(pending.buttons?.some(({ data }) => data === `c:${actionId}`));

  f.erasePin();
  f.showTask();
  const recovered = await f.click();
  assert.equal(f.action?.noteWork, null);
  assert.equal(f.action?.results[0]?.stage, 'applied');
  assert.equal(f.writes.length, 1);
  assert.doesNotMatch(recovered.text, /\/note-show/u);
  assert.ok(!recovered.buttons?.some(({ data }) => data.startsWith('n:s:')));
  assert.match(recovered.text, /\/note-work-remind/u);
  await f.click(`u:${actionId}:0`);
  assert.equal(f.archived.length, 1);
});

test('a definitive Calendar rate rejection preserves the verified task and allows an explicit retry of the block', async () => {
  const f = setup();
  await f.preview();
  f.rateLimitBlock(true);
  const partial = await f.click();
  assert.deepEqual(f.action?.results.map(({ stage }) => stage), ['applied', 'prepared']);
  assert.match(partial.text, /Google temporarily rejected this change/u);
  assert.match(partial.text, /\/note-work-remind/u);
  assert.ok(partial.buttons?.some(({ data }) => data === `u:${actionId}:0`));
  assert.ok(partial.buttons?.some(({ data }) => data === `c:${actionId}`));

  f.rateLimitBlock(false);
  const receipt = await f.click();
  assert.deepEqual(f.action?.results.map(({ stage }) => stage), ['applied', 'applied']);
  assert.deepEqual(f.writes.map(({ input }) => input.kind), ['task', 'meeting', 'meeting']);
  assert.match(receipt.text, /Blocked time in Google Calendar for “Finish the slides”: Wednesday 19 March, 16:30–18:00\./u);
});

test('unavailable Calendar preflight lets the same plan retry without another task or a premature block write', async () => {
  const f = setup();
  await f.preview();
  f.availabilityUnavailable(true);
  const partial = await f.click();
  assert.deepEqual(f.action?.results[1], { stage: 'prepared', blockedBy: 'availability-unavailable' });
  assert.match(partial.text, /Added the task “Finish the slides” to Google Tasks, due Friday 21 March\./u);
  assert.match(partial.text, /I couldn’t check whether this time is free in Google Calendar/u);
  assert.ok(partial.buttons?.some(({ data }) => data === `u:${actionId}:0`));
  const retry = partial.buttons?.find(({ text }) => text === 'Retry remaining changes');
  assert.equal(retry?.data, `c:${actionId}`);
  assert.deepEqual(await f.click(retry!.data), partial);
  assert.deepEqual(f.writes.map(({ input }) => input.kind), ['task']);
  assert.deepEqual(f.reads, [`${actionId}:0`]);

  f.availabilityUnavailable(false);
  const receipt = await f.click(retry!.data);
  assert.deepEqual(f.action?.results.map(({ stage }) => stage), ['applied', 'applied']);
  assert.deepEqual(f.writes.map(({ key, input }) => [key, input.kind]), [[`${actionId}:0`, 'task'], [`${actionId}:1`, 'meeting']]);
  assert.deepEqual(f.reads, [`${actionId}:0`, `${actionId}:1`]);
  assert.match(receipt.text, /Blocked time in Google Calendar for “Finish the slides”: Wednesday 19 March, 16:30–18:00\./u);
});

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;

test('the encrypted action journal removes the source pin but preserves applied provider receipts', { skip: !nativeUrl }, async () => {
  const schema = 'test_note_work_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: '-c search_path=' + schema });
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await pool.query(await readFile('migrations/002_actions.sql', 'utf8'));
    await pool.query('ALTER TABLE notion_actions ADD COLUMN subject_key text');
    const journal = new ActionJournal(pool, Buffer.alloc(32, 8));
    const event = { ...authored, subjectKey: 'fixture-owner' };
    const receipt: Entry = { ...entries[0]!, id: 'gtask:bound:saved-task', status: 'open', storageLabel: 'Google Tasks' };
    const data: ActionData = { approval: 'accepted', confirmBy: 0, noteWork: { ...source, timezone: zone },
      mutations: entries.map((input) => ({ kind: 'create', input })), results: [{ stage: 'applied', after: receipt }, { stage: 'prepared' }] };
    const action = await journal.prepare(event, data);
    assert.deepEqual(action.noteWork, data.noteWork);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      assert.deepEqual(await journal.scrubSavedNote(client, event.subjectKey, source.noteId, () => false), []);
      await client.query('COMMIT');
    } finally { client.release(); }
    const forgotten = await journal.get(event, action.id);
    assert.equal(forgotten?.noteWork, null);
    assert.deepEqual(forgotten?.results, data.results);
    assert.equal(await journal.save(action, data), null);
  } finally {
    await pool.end();
    try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await admin.end(); }
  }
});
