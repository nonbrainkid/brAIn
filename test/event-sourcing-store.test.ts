import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import {
  canonicalEventLeadUrl, deleteEventSourcing, EventSourcingStore, type EventBriefInput, type EventLead,
} from '../src/event-sourcing-store.js';
import { privacySubject } from '../src/telegram-privacy.js';

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
const key = Buffer.alloc(32, 41);
const owner = { accountId: 'sourcing-test-bot', senderId: '40' };
const anotherOwner = { ...owner, senderId: '41' };
const anotherBot = { ...owner, accountId: 'other-sourcing-bot' };
const hour = 3_600_000;
const day = 24 * hour;

async function withStore(run: (store: EventSourcingStore, pool: pg.Pool) => Promise<void>): Promise<void> {
  const schema = `test_event_sourcing_${randomUUID().replaceAll('-', '')}`;
  const db = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    await pool.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
    const migration = await readFile(new URL('../../migrations/025_event_sourcing.sql', import.meta.url), 'utf8');
    const bookingMigration = await readFile(new URL('../../migrations/027_event_booking.sql', import.meta.url), 'utf8');
    await pool.query(migration);
    await pool.query(migration);
    await pool.query(bookingMigration);
    await run(new EventSourcingStore(pool, key), pool);
  } finally {
    await pool.end();
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.end();
  }
}

function brief(): EventBriefInput {
  const now = Date.now();
  return {
    title: 'Founder meetup photos', city: 'Almaty', timezone: 'Asia/Almaty', role: 'photographer',
    start: new Date(now + day).toISOString(), end: new Date(now + day + 2 * hour).toISOString(),
    replyBy: new Date(now + 12 * hour).toISOString(), budgetKzt: 60_000, deliverables: '40 edited photos and portraits',
  };
}

function ownerLead(index: number): EventLead {
  return { id: `owner-${index.toString(16).padStart(16, '0')}`, name: `Owner source ${index}`,
    sourceUrl: `https://example.test/owner-source-${index}`, sourceKind: 'owner', observedOn: '2026-11-21' };
}

function portfolio(index: number, city = 'Алматы'): EventLead {
  return { id: `source-${index}`, name: `Portfolio source ${index}`,
    sourceUrl: `https://example.test/portfolio-${index}`, sourceKind: 'portfolio',
    observedOn: '2026-11-21', evidence: 'Published event photography portfolio', city };
}

test('event source URL canonicalization limits links to uncredentialed HTTPS', () => {
  assert.equal(canonicalEventLeadUrl('https://EXAMPLE.test:443/portfolio#events'), 'https://example.test/portfolio#events');
  assert.equal(canonicalEventLeadUrl('http://example.test'), null);
  assert.equal(canonicalEventLeadUrl('https://name:secret@example.test/'), null);
  assert.equal(canonicalEventLeadUrl('https://example.test/' + 'a'.repeat(240)), null);
  assert.equal(canonicalEventLeadUrl('https://example.test/\nportfolio'), null);
});

test('native brief creation is replayable, encrypted, owner-scoped and bot-scoped', { skip: !nativeUrl }, async () => {
  await withStore(async (store, pool) => {
    const input = brief();
    const sentAt = new Date().toISOString();
    const [created, replay] = await Promise.all([
      store.create(owner, 'source-event-one', input, sentAt),
      store.create(owner, 'source-event-one', { ...input, title: 'Different title from the same message' }, sentAt),
    ]);
    assert.ok(created && replay);
    assert.deepEqual(created, replay);
    assert.equal(created.version, 1);
    assert.deepEqual(created.leads, []);
    assert.equal(await store.get(anotherOwner, created.id), null);
    assert.equal(await store.get(anotherBot, created.id), null);
    assert.deepEqual(await store.list(anotherOwner), []);
    assert.deepEqual(await store.list(anotherBot), []);
    const other = await store.create(anotherBot, 'source-event-one', input, sentAt);
    assert.ok(other && other.id !== created.id);
    assert.deepEqual(await store.list(owner), [created]);
    const lead = ownerLead(1);
    const saved = await store.addLeads(owner, created.id, created.version, [lead]);
    assert.ok(saved);
    const { rows: [raw] } = await pool.query<{ sealed_payload: Buffer; source_key: Buffer; expires_at: Date }>(
      'SELECT sealed_payload, source_key, expires_at FROM event_sourcing_briefs WHERE id = $1', [created.id]);
    assert.ok(raw);
    assert.equal(raw.source_key.length, 32);
    assert.notDeepEqual(raw.source_key, Buffer.from('source-event-one'));
    assert.ok(raw.expires_at.getTime() >= Date.parse(saved.end) + 30 * day);
    assert.equal(raw.expires_at.getUTCHours(), 0);
    for (const value of [saved.title, saved.start, saved.replyBy, saved.deliverables, lead.name, lead.sourceUrl]) {
      assert.equal(raw.sealed_payload.includes(Buffer.from(value)), false);
    }
    await pool.query('UPDATE event_sourcing_briefs SET sealed_payload = $2 WHERE id = $1', [other.id, raw.sealed_payload]);
    await assert.rejects(store.get(anotherBot, other.id));
  });
});

test('native brief mutations use one versioned write and validate scope and terms', { skip: !nativeUrl }, async () => {
  await withStore(async (store) => {
    const input = brief();
    const sentAt = new Date().toISOString();
    assert.equal(await store.create(owner, 'inverted-deadline', { ...input, replyBy: input.start }, sentAt), null);
    assert.equal(await store.create(owner, 'invalid-timezone', { ...input, timezone: 'Unknown/Nowhere' }, sentAt), null);
    assert.equal(await store.create(owner, 'too-long', { ...input, end: new Date(Date.parse(input.start) + 13 * hour).toISOString() }, sentAt), null);
    assert.equal(await store.create(owner, 'fractional-budget', { ...input, budgetKzt: 55.9 }, sentAt), null);
    const created = await store.create(owner, 'valid', input, sentAt);
    assert.ok(created);
    assert.equal(await store.update(anotherOwner, created.id, created.version, { ...input, title: 'Wrong actor' }), null);
    assert.equal(await store.addLeads(anotherBot, created.id, created.version, [ownerLead(2)]), null);
    const [updated, added] = await Promise.all([
      store.update(owner, created.id, created.version, { ...input, budgetKzt: 75_000 }),
      store.addLeads(owner, created.id, created.version, [ownerLead(2)]),
    ]);
    const live = await store.get(owner, created.id);
    assert.ok(live);
    assert.equal([updated, added].filter(Boolean).length, 1);
    assert.deepEqual(live, updated ?? added);
    assert.equal(live.version, 2);
    assert.equal(await store.update(owner, created.id, created.version, input), null);
    assert.equal(await store.delete(owner, created.id, created.version), false);
    if (live.leads.length) {
      assert.equal(await store.removeLead(anotherOwner, live.id, live.version, live.leads[0]!.id), null);
      assert.deepEqual((await store.removeLead(owner, live.id, live.version, live.leads[0]!.id))?.leads, []);
    }
  });
});

test('native shortlist deduplicates, retains city aliases and preserves owner links on city edit', { skip: !nativeUrl }, async () => {
  await withStore(async (store) => {
    const input = brief();
    const created = await store.create(owner, 'city-edit', input, new Date().toISOString());
    assert.ok(created);
    const lead = portfolio(1);
    const link = ownerLead(1);
    const absentCity = { ...portfolio(2), city: undefined };
    const saved = await store.addLeads(owner, created.id, created.version, [
      lead, { ...lead, id: 'duplicate-url', sourceUrl: `${lead.sourceUrl}#events` },
      { ...lead, sourceUrl: 'https://example.test/duplicate-id' }, absentCity, portfolio(3, 'Astana'), link,
    ]);
    assert.ok(saved);
    assert.deepEqual(saved.leads, [lead, link]);
    assert.deepEqual(await store.addLeads(owner, saved.id, saved.version, [lead, link]), saved);
    assert.equal(await store.addLeads(owner, saved.id, saved.version, [{ ...link, sourceUrl: 'https://user:pass@example.test' }]), null);
    const alias = await store.update(owner, saved.id, saved.version, { ...input, city: 'Алма-Ата' });
    assert.ok(alias);
    assert.deepEqual(alias.leads, [lead, link]);
    const moved = await store.update(owner, alias.id, alias.version, { ...input, city: 'Astana' });
    assert.ok(moved);
    assert.deepEqual(moved.leads, [link]);
    assert.equal(await store.removeLead(owner, moved.id, moved.version, 'source-1'), null);
    const removed = await store.removeLead(owner, moved.id, moved.version, link.id);
    assert.deepEqual(removed?.leads, []);
    assert.equal(removed?.version, moved.version + 1);
  });
});

test('native photo and video briefs for the same event keep separate lead and editing scopes', { skip: !nativeUrl }, async () => {
  await withStore(async (store) => {
    const input = brief();
    const videoInput: EventBriefInput = { ...input, role: 'videographer', deliverables: 'Record all speakers and edit a highlight reel' };
    const sentAt = new Date().toISOString();
    const photo = await store.create(owner, 'photo-role', input, sentAt);
    const video = await store.create(owner, 'video-role', videoInput, sentAt);
    assert.ok(photo && video && photo.id !== video.id);

    const photoLead = portfolio(1);
    const videoLead: EventLead = { ...portfolio(2), role: 'videographer', evidence: 'Published conference video portfolio' };
    const link = ownerLead(1);
    const savedPhoto = await store.addLeads(owner, photo.id, photo.version, [videoLead, photoLead]);
    const savedVideo = await store.addLeads(owner, video.id, video.version, [
      photoLead, { ...videoLead, id: 'astana-source', city: 'Astana' }, videoLead, link,
    ]);
    assert.ok(savedPhoto && savedVideo);
    assert.deepEqual(savedPhoto.leads, [photoLead]);
    assert.equal(savedVideo.role, 'videographer');
    assert.deepEqual(savedVideo.leads, [videoLead, link]);
    assert.deepEqual(await store.get(owner, video.id), savedVideo);
    assert.equal(await store.update(owner, photo.id, savedPhoto.version, videoInput), null);
    assert.equal(await store.update(owner, video.id, savedVideo.version, input), null);
    assert.deepEqual(await store.get(owner, photo.id), savedPhoto);

    const edited = await store.update(owner, video.id, savedVideo.version, { ...videoInput, budgetKzt: 72_000 });
    assert.ok(edited);
    assert.equal(edited.role, 'videographer');
    assert.deepEqual(edited.leads, [videoLead, link]);
    const moved = await store.update(owner, video.id, edited.version, { ...videoInput, city: 'Astana' });
    assert.ok(moved);
    assert.deepEqual(moved.leads, [link]);
  });
});

test('native caps bound concurrent drafts and shortlist, and deleting a draft fences replay', { skip: !nativeUrl }, async () => {
  await withStore(async (store, pool) => {
    const input = brief();
    const sentAt = new Date().toISOString();
    const results = await Promise.all(Array.from({ length: 11 }, (_, index) => store.create(owner, `event-${index}`, input, sentAt)));
    assert.equal(results.filter(Boolean).length, 10);
    assert.equal((await store.list(owner)).length, 10);
    const created = results[0];
    assert.ok(created);
    assert.deepEqual(await store.create(owner, 'event-0', input, sentAt), created);
    const nearlyFull = await store.addLeads(owner, created.id, created.version, Array.from({ length: 7 }, (_, index) => ownerLead(index)));
    assert.ok(nearlyFull);
    const full = await store.addLeads(owner, nearlyFull.id, nearlyFull.version, [ownerLead(7), ownerLead(8)]);
    assert.ok(full);
    assert.equal(full.leads.length, 8);
    assert.deepEqual(await store.addLeads(owner, full.id, full.version, [ownerLead(9)]), full);
    assert.equal(await store.delete(anotherOwner, full.id, full.version), false);
    const deletes = await Promise.all([store.delete(owner, full.id, full.version), store.delete(owner, full.id, full.version)]);
    assert.equal(deletes.filter(Boolean).length, 1);
    assert.equal(await store.get(owner, full.id), null);
    const { rows: [tombstone] } = await pool.query<{ sealed_payload: Buffer | null }>(
      'SELECT sealed_payload FROM event_sourcing_briefs WHERE id = $1', [full.id]);
    assert.equal(tombstone?.sealed_payload, null);
    assert.equal(await store.create(owner, 'event-0', input, sentAt), null);
    assert.ok(await store.create(owner, 'different-event', input, sentAt));
  });
});

test('native retention and account erasure remove data and block old create events', { skip: !nativeUrl }, async () => {
  await withStore(async (store, pool) => {
    const input = brief();
    const sentAt = new Date(Date.now() - hour).toISOString();
    const expired = await store.create(owner, 'will-expire', input, sentAt);
    const active = await store.create(owner, 'will-erase', input, sentAt);
    assert.ok(expired && active);
    await pool.query("UPDATE event_sourcing_briefs SET expires_at = statement_timestamp() - interval '1 second' WHERE id = $1", [expired.id]);
    assert.equal(await store.get(owner, expired.id), null);
    assert.equal(await store.addLeads(owner, expired.id, expired.version, [ownerLead(1)]), null);
    await store.purge();
    const expiredRow = await pool.query('SELECT 1 FROM event_sourcing_briefs WHERE id = $1', [expired.id]);
    assert.equal(expiredRow.rowCount, 0);
    assert.equal(await store.create(owner, 'obsolete-event', input, new Date(Date.now() - 8 * day).toISOString()), null);

    const subject = privacySubject(key, 'telegram', owner.accountId, owner.senderId);
    const erased = await pool.connect();
    let replay: Promise<Awaited<ReturnType<EventSourcingStore['create']>>> | undefined;
    try {
      await erased.query('BEGIN');
      await erased.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [subject]);
      replay = store.create(owner, 'will-erase', input, sentAt);
      await deleteEventSourcing(erased, subject);
      await erased.query('INSERT INTO telegram_erased_subjects VALUES ($1, statement_timestamp())', [subject]);
      await erased.query('COMMIT');
    } catch (error) {
      await erased.query('ROLLBACK');
      throw error;
    } finally {
      erased.release();
    }
    assert.equal(await replay, null);
    assert.deepEqual(await store.list(owner), []);
    assert.equal(await store.update(owner, active.id, active.version, input), null);
    assert.ok(await store.create(owner, 'a-new-request', input, new Date(Date.now() + 1000).toISOString()));
  });
});
