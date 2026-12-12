import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { NotionPublicationStore, type NotionPublishOperation } from '../src/note-notion-store.js';
import { SecondBrain } from '../src/second-brain.js';

const firstSource = randomUUID();
const secondSource = randomUUID();
const owner = 'publication-test-owner';
const secondOwner = 'publication-test-second-owner';
const draft = { title: 'Проект Narxoz', body: 'Черновик презентации.', source: 'Эм, черновик презентации.',
  mode: 'clean', format: 'text' } as const;
const allow = async () => {};

test('Notion publication markers survive a rename and distinguish owners, destinations and edge directions', async () => {
  const pool = new pg.Pool();
  try {
    const key = randomBytes(32);
    const store = new NotionPublicationStore(pool, key);
    const recreated = new NotionPublicationStore(pool, key);
    const from = { id: randomUUID(), lastEditedAt: '2026-11-24T12:00:00.012Z' };
    const to = { id: randomUUID(), lastEditedAt: '2026-11-24T12:00:00.013Z' };
    const publication = { subject: owner, sourceId: firstSource, from };
    const marker = store.marker(publication);
    assert.match(marker, /^brain-note-copy:[a-f0-9]{64}$/u);
    assert.equal(recreated.marker({ ...publication, sourceId: firstSource.replaceAll('-', '').toUpperCase(),
      from: { id: from.id.toUpperCase(), lastEditedAt: to.lastEditedAt } }), marker);
    const otherMarkers = [
      { ...publication, subject: secondOwner }, { ...publication, sourceId: secondSource },
      { ...publication, from: to }, { ...publication, to }, { ...publication, from: to, to: from },
    ].map((operation) => store.marker(operation));
    assert.equal(new Set([marker, ...otherMarkers]).size, 6);
  } finally { await pool.end(); }
});

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
test('native Notion publication claims serialize, fence stale work and cascade from forgotten notes', { skip: !nativeUrl }, async () => {
  const schema = 'test_notion_publish_' + randomUUID().replaceAll('-', '');
  const schemaOwner = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: '-c search_path=' + schema });
  const setup = async (migration: string) => pool.query(await readFile(new URL('../../migrations/' + migration, import.meta.url), 'utf8'));
  try {
    await schemaOwner.query('CREATE SCHEMA ' + schema);
    await setup('006_notion_connections.sql');
    await setup('018_second_brain.sql');
    await setup('032_second_brain_forget.sql');
    await setup('037_second_brain_note_links.sql');
    await pool.query("INSERT INTO notion_connections (owner_key, sealed_credentials) VALUES ('legacy', $1)", [Buffer.from('fixture')]);
    await setup('039_note_notion_publish.sql');
    const getGeneration = async () => (await pool.query<{ generation: string }>(
      "SELECT generation FROM notion_connections WHERE owner_key = 'legacy'",
    )).rows[0]?.generation;
    const generation = await getGeneration();
    assert.ok(generation);
    await setup('039_note_notion_publish.sql');
    await pool.query("UPDATE notion_connections SET sealed_credentials = $1 WHERE owner_key = 'legacy'", [Buffer.from('refreshed')]);
    assert.equal(await getGeneration(), generation);
    await pool.query("DELETE FROM notion_connections WHERE owner_key = 'legacy'");
    await pool.query("INSERT INTO notion_connections (owner_key, sealed_credentials) VALUES ('legacy', $1)", [Buffer.from('reconnected')]);
    assert.notEqual(await getGeneration(), generation);

    await pool.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
    const key = randomBytes(32);
    const notes = new SecondBrain(pool, key);
    const store = new NotionPublicationStore(pool, key);
    const left = await notes.create(owner, 'left', draft);
    const right = await notes.create(owner, 'right', { ...draft, title: 'Бюджет' });
    const foreign = await notes.create(secondOwner, 'foreign', draft);
    const publication: NotionPublishOperation = { subject: owner, sourceId: firstSource, from: left };
    const edge = { ...publication, to: right };
    const reverse = { ...publication, from: right, to: left };
    assert.deepEqual(await store.claim({ ...publication, from: foreign }, allow), { kind: 'stale' });
    assert.deepEqual(await store.claim({ ...edge, to: foreign }, allow), { kind: 'stale' });
    assert.deepEqual(await store.claim({ ...edge, to: left }, allow), { kind: 'stale' });
    assert.deepEqual(await store.claim(edge, allow), { kind: 'stale' });

    const changedAt = new Date().toISOString();
    await notes.setNoteLink(owner, left.id, right.id, true, changedAt, allow);
    assert.deepEqual(await store.claim(reverse, allow), { kind: 'stale' });
    const edgeClaim = await store.claim(edge, allow);
    assert.equal(edgeClaim.kind, 'claimed');
    const lostJob = new Error('job no longer owned');
    await assert.rejects(store.claim(publication, async () => { throw lostJob; }), (error) => error === lostJob);
    const attempts = await Promise.all([store.claim(publication, allow), store.claim(publication, allow)]);
    const winner = attempts.find((attempt) => attempt.kind === 'claimed');
    assert.ok(winner);
    assert.deepEqual(attempts.map(({ kind }) => kind).sort(), ['claimed', 'pending']);

    await store.release(publication, randomUUID());
    assert.deepEqual(await store.claim(publication, allow), { kind: 'pending' });
    await store.release(publication, winner.claimId);
    const retry = await store.claim(publication, allow);
    assert.equal(retry.kind, 'claimed');
    await store.release(publication, winner.claimId);
    assert.deepEqual(await store.claim(publication, allow), { kind: 'pending' });

    const renamed = await notes.update(owner, left.id, { title: 'Проект Narxoz Expo' }, left.lastEditedAt);
    assert.ok(renamed);
    assert.deepEqual(await store.claim(publication, allow), { kind: 'stale' });
    assert.deepEqual(await store.claim({ ...publication, from: renamed }, allow), { kind: 'pending' });
    assert.deepEqual(await store.claim(edge, allow), { kind: 'stale' });
    await notes.setNoteLink(owner, left.id, right.id, false, changedAt, allow);
    assert.deepEqual(await store.claim({ ...edge, from: renamed }, allow), { kind: 'stale' });
    const archived = await notes.update(owner, right.id, { status: 'cancelled' }, right.lastEditedAt);
    assert.ok(archived);
    assert.deepEqual(await store.claim({ ...publication, from: archived }, allow), { kind: 'stale' });

    const confirm = await notes.beginForget(owner, right.id);
    assert.ok(confirm);
    assert.equal(await notes.confirmForget(owner, confirm.token, { verifyJob: allow, scrub: async () => [] }), 'forgotten');
    const { rows: retained } = await pool.query<{ from_note_id: string; to_note_id: string | null }>(`
      SELECT from_note_id, to_note_id FROM second_brain_notion_claims WHERE subject_key = $1
    `, [owner]);
    assert.deepEqual(retained, [{ from_note_id: left.id, to_note_id: null }]);
  } finally {
    await pool.end();
    await schemaOwner.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await schemaOwner.end();
  }
});
