import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { deleteEventSourcing, EventSourcingStore, type EventBriefInput } from '../src/event-sourcing-store.js';
import { deleteEventSuppliers, EventSupplierStore, lockSupplierQuoteSource, type SupplierContact } from '../src/event-supplier-store.js';
import { privacySubject } from '../src/telegram-privacy.js';

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
const key = Buffer.alloc(32, 63);
const owner = { accountId: 'supplier-native-bot', senderId: '8711' };
const supplier = { ...owner, senderId: '8712' };
const stranger = { ...owner, senderId: '8713' };
const scopeKey = '8'.repeat(64);
const hour = 3_600_000;

type Fixture = { store: EventSupplierStore; briefs: EventSourcingStore; pool: pg.Pool; now: Date };

async function withStore(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const schema = `test_event_supplier_${randomUUID().replaceAll('-', '')}`;
  const db = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    await pool.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
    await pool.query(await readFile(new URL('../../migrations/025_event_sourcing.sql', import.meta.url), 'utf8'));
    const migration = await readFile(new URL('../../migrations/026_event_supplier.sql', import.meta.url), 'utf8');
    await pool.query(migration);
    await pool.query(migration);
    await run({ store: new EventSupplierStore(pool, key), briefs: new EventSourcingStore(pool, key), pool, now: new Date() });
  } finally {
    await pool.end();
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.end();
  }
}

function briefInput(now: Date): EventBriefInput {
  const start = now.getTime() + 50 * hour;
  return { title: 'Database rehearsal brief', city: 'Almaty', timezone: 'Asia/Almaty', role: 'photographer',
    start: new Date(start).toISOString(), end: new Date(start + hour).toISOString(), replyBy: new Date(start - 2 * hour).toISOString(),
    budgetKzt: 90_000, deliverables: 'A set of event photographs' };
}

async function prepareGrant(fixture: Fixture, source = 'invite-source', limit = 2) {
  const { store, briefs, now } = fixture;
  const brief = await briefs.create(owner, `brief-${source}`, briefInput(now), now.toISOString());
  assert.ok(brief);
  const input = { briefId: brief.id, briefVersion: brief.version, leadId: 'source-1', leadName: 'Fixture photographer',
    scopeKey, capMinor: 8_900_000, limit, expiresAt: new Date(now.getTime() + 48 * hour) };
  const contact = await store.create(owner, source, input, now.toISOString());
  assert.ok(contact);
  return { contact, brief, input };
}

async function bind(fixture: Fixture, contact: SupplierContact): Promise<SupplierContact> {
  const { store, now } = fixture;
  const joined = await store.join(supplier, contact.token, now.toISOString());
  assert.ok(joined?.code);
  const bound = await store.bind(owner, contact.id, joined.code);
  assert.ok(bound);
  return bound;
}

function request(briefVersion: number) {
  return { kind: 'request' as const, text: 'Please quote for Saturday evening.\nTwo edited photos.', briefVersion, scopeKey };
}

test('native supplier grants are encrypted, bot and owner scoped, and bind only with the joined supplier code', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { store, pool, now } = fixture;
    const { contact, input } = await prepareGrant(fixture);
    const sameTime = now.toISOString();
    assert.equal(await store.create(stranger, 'foreign-parent', input, sameTime), null);
    assert.equal(await store.create(owner, 'stale-parent', { ...input, briefVersion: input.briefVersion + 1 }, sameTime), null);
    assert.equal(await store.create(owner, 'extended-grant', { ...input, expiresAt: new Date(now.getTime() + 8 * 24 * hour) }, sameTime), null);
    assert.equal(await store.create(owner, 'above-limit', { ...input, limit: 4 }, sameTime), null);
    assert.deepEqual(await store.create(owner, 'invite-source', { ...input, capMinor: 100 }, sameTime), contact);
    assert.equal(await store.get(stranger, contact.id), null);
    assert.equal(await store.get({ ...owner, accountId: 'another-bot' }, contact.id), null);
    assert.equal(await store.view(owner, contact.token), null);
    assert.equal(await store.view({ ...supplier, accountId: 'another-bot' }, contact.token), null);
    assert.deepEqual(await store.view(supplier, contact.token), { id: contact.id, leadName: contact.leadName,
      expiresAt: contact.expiresAt, state: 'invited', limit: 2 });
    assert.equal(await store.prepare(owner, contact.id, request(input.briefVersion)), null);

    const races = await Promise.all([store.join(supplier, contact.token, sameTime), store.join(stranger, contact.token, sameTime)]);
    assert.equal(races.filter(Boolean).length, 1);
    const [winner, loser] = races[0] ? [supplier, stranger] : [stranger, supplier];
    const joined = races[0] ?? races[1];
    assert.ok(joined?.code && /^[A-F0-9]{8}$/u.test(joined.code));
    assert.deepEqual(await store.join(winner, contact.token, sameTime), joined);
    assert.equal(await store.view(loser, contact.token), null);
    assert.equal(await store.recordReply(winner, contact.token, 'before-bound', 'Early reply', sameTime), false);
    const organizer = await store.get(owner, contact.id);
    assert.ok(organizer);
    assert.equal(organizer.recipientId, undefined);
    assert.ok(!Object.hasOwn(organizer, 'code'));
    const wrongCode = `${joined.code[0] === '0' ? '1' : '0'}${joined.code.slice(1)}`;
    assert.equal(await store.bind(owner, contact.id, wrongCode), null);
    assert.equal(await store.bind(loser, contact.id, joined.code), null);
    const verified = await store.bind(owner, contact.id, joined.code.toLowerCase());
    assert.ok(verified);
    assert.equal(verified.recipientId, winner.senderId);
    assert.deepEqual(await store.bind(owner, contact.id, joined.code), verified);
    assert.equal(await store.bind(owner, contact.id, wrongCode), null);
    assert.equal((await store.view(winner, contact.token))?.code, undefined);
    assert.equal(await store.recordReply(loser, contact.token, 'wrong-actor', 'Permission mismatch', sameTime), false);

    const reply = 'Evidence from our team.\nWe can supply two edited photos.';
    assert.equal(await store.recordReply(winner, contact.token, 'reply-event', reply, sameTime), true);
    assert.equal(await store.recordReply(winner, contact.token, 'reply-event', 'Replayed text must be ignored', sameTime), true);
    assert.deepEqual((await store.get(owner, contact.id))?.replies, [{ text: reply, observedAt: sameTime }]);
    const { rows: [raw] } = await pool.query<{ sealed_payload: Buffer; token_key: Buffer; recipient_subject_key: string }>(
      'SELECT sealed_payload, token_key, recipient_subject_key FROM event_supplier_contacts WHERE id = $1', [contact.id]);
    assert.ok(raw);
    for (const value of [contact.token, contact.leadName, joined.code, reply, scopeKey]) assert.equal(raw.sealed_payload.includes(Buffer.from(value)), false);
    assert.equal(raw.token_key.length, 32);
    assert.notEqual(raw.recipient_subject_key, winner.senderId);
  });
});

test('native approval claims reserve one effect, enforce contact limits, and hold unresolved outcomes', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { store, now } = fixture;
    const { contact, brief } = await prepareGrant(fixture);
    const bound = await bind(fixture, contact);
    const draft = request(brief.version);
    assert.equal(await store.prepare(owner, contact.id, { ...draft, scopeKey: 'a'.repeat(64) }), null);
    assert.equal(await store.prepare(owner, contact.id, { ...draft, quoteId: randomUUID() }), null);
    assert.equal(await store.prepare(owner, contact.id, { ...draft, kind: 'counter', quoteId: randomUUID(), amountMinor: bound.capMinor + 1 }), null);
    assert.equal(await store.prepare(owner, contact.id, { ...draft, kind: 'counter', quoteId: randomUUID() }), null);
    const first = await store.prepare(owner, contact.id, draft);
    assert.ok(first);
    assert.deepEqual(await store.prepare(owner, contact.id, draft), first);
    const counter = await store.prepare(owner, contact.id, { ...draft, kind: 'counter', text: 'Could you do the same terms at 85,000 KZT?',
      quoteId: randomUUID(), amountMinor: 8_500_000 });
    assert.ok(counter);
    const races = await Promise.all([
      store.claim(owner, contact.id, first.attempt.id, brief.version),
      store.claim(owner, contact.id, first.attempt.id, brief.version),
    ]);
    assert.equal(races.filter((value) => value?.claimed).length, 1);
    assert.equal(races.filter((value) => value && !value.claimed).length, 1);
    assert.ok(races.every((value) => value?.attempt.state === 'sending'));
    assert.equal(await store.claim(owner, contact.id, counter.attempt.id, brief.version), null);
    assert.equal(await store.claim(stranger, contact.id, first.attempt.id, brief.version), null);
    assert.equal(await store.finish(stranger, contact.id, first.attempt.id, { state: 'sent', messageId: 800 }), null);
    const sent = await store.finish(owner, contact.id, first.attempt.id, { state: 'sent', messageId: 801 });
    assert.equal(sent?.attempts[0]?.messageId, 801);
    assert.equal((await store.finish(owner, contact.id, first.attempt.id, { state: 'unknown' }))?.attempts[0]?.state, 'sent');
    assert.equal((await store.claim(owner, contact.id, first.attempt.id, brief.version))?.claimed, false);
    assert.equal((await store.claim(owner, contact.id, counter.attempt.id, brief.version))?.claimed, true);
    assert.equal((await store.finish(owner, contact.id, counter.attempt.id, { state: 'unknown' }))?.attempts.at(-1)?.state, 'unknown');
    assert.equal((await store.claim(owner, contact.id, counter.attempt.id, brief.version))?.claimed, false);
    assert.equal(await store.prepare(owner, contact.id, { ...draft, text: 'Duplicate external follow-up' }), null);
    assert.equal(await store.recordReply(supplier, contact.token, 'supplier-inbound', 'I can review this draft.', now.toISOString()), true);
    assert.equal(await store.stop(supplier, contact.token), true);
    assert.equal(await store.stop(supplier, contact.token), true);
    const stopped = await store.get(owner, contact.id);
    assert.equal(stopped?.state, 'revoked');
    assert.equal(stopped?.recipientId, undefined);
    assert.equal(await store.claim(owner, contact.id, counter.attempt.id, brief.version), null);
    assert.equal(await store.join(supplier, contact.token, now.toISOString()), null);
    assert.equal(await store.recordReply(supplier, contact.token, 'supplier-late', 'Late reply', now.toISOString()), false);
  });
});

test('native retry checks the exact live brief version, defers rate limits, and never reclaims a definitive rejection', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { store, briefs, now } = fixture;
    const { contact, brief } = await prepareGrant(fixture);
    await bind(fixture, contact);
    const draft = request(brief.version);
    const original = await store.prepare(owner, contact.id, draft);
    assert.ok(original);
    assert.equal((await store.claim(owner, contact.id, original.attempt.id, brief.version))?.claimed, true);
    const later = new Date(now.getTime() + hour).toISOString();
    const delayed = await store.finish(owner, contact.id, original.attempt.id, { state: 'retryable', retryAt: later });
    assert.equal(delayed?.attempts[0]?.retryAt, later);
    assert.equal((await store.claim(owner, contact.id, original.attempt.id, brief.version))?.claimed, false);
    const edited = await briefs.update(owner, brief.id, brief.version, { ...briefInput(now), budgetKzt: 80_000 });
    assert.ok(edited);
    assert.equal(await store.claim(owner, contact.id, original.attempt.id, brief.version), null);
    assert.equal(await store.claim(owner, contact.id, original.attempt.id, edited.version), null);
    assert.equal(await store.prepare(owner, contact.id, draft), null);

    const current = await store.prepare(owner, contact.id, request(edited.version));
    assert.ok(current);
    assert.equal((await store.claim(owner, contact.id, current.attempt.id, edited.version))?.claimed, true);
    const due = new Date(now.getTime() - 1000).toISOString();
    await store.finish(owner, contact.id, current.attempt.id, { state: 'retryable', retryAt: due });
    assert.equal((await store.claim(owner, contact.id, current.attempt.id, edited.version))?.claimed, true);
    assert.equal((await store.finish(owner, contact.id, current.attempt.id, { state: 'rejected' }))?.attempts.at(-1)?.state, 'rejected');
    assert.equal((await store.claim(owner, contact.id, current.attempt.id, edited.version))?.claimed, false);
    const next = await store.prepare(owner, contact.id, { ...request(edited.version), text: 'Different approved scope details' });
    assert.ok(next);
    assert.equal((await store.claim(owner, contact.id, next.attempt.id, edited.version))?.claimed, true);
    assert.equal(await store.revoke(owner, contact.id), true);
    const completed = await store.finish(owner, contact.id, next.attempt.id, { state: 'sent', messageId: 901 });
    assert.equal(completed?.state, 'revoked');
    assert.equal(completed?.recipientId, undefined);
    assert.equal(completed?.attempts.at(-1)?.state, 'sent');
  });
});

test('native commercial attempts bind the current reply revision and overflow closes the contact for new sends', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { store, pool, now } = fixture;
    const { contact, brief } = await prepareGrant(fixture);
    await bind(fixture, contact);
    const ownerSubjectKey = privacySubject(key, 'telegram', owner.accountId, owner.senderId);
    const recipientSubjectKey = privacySubject(key, 'telegram', supplier.accountId, supplier.senderId);
    const source = { contactId: contact.id, ownerSubjectKey, briefId: brief.id, recipientSubjectKey };
    const readSource = async (input = source) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT id FROM event_sourcing_briefs WHERE id = $1 FOR SHARE', [brief.id]);
        return await lockSupplierQuoteSource(client, key, input);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    };
    assert.deepEqual(await readSource(), { expiresAt: contact.expiresAt, leadId: contact.leadId, scopeKey, replyRevision: 0 });
    assert.equal(await readSource({ ...source, recipientSubjectKey: 'other' }), null);
    assert.equal(await readSource({ ...source, ownerSubjectKey: 'other' }), null);
    assert.equal(await readSource({ ...source, briefId: randomUUID() }), null);

    const draft = { ...request(brief.version), kind: 'counter' as const, quoteId: randomUUID(), amountMinor: 7_000_000 };
    const legacy = await store.prepare(owner, contact.id, draft);
    assert.ok(legacy && legacy.attempt.replyRevision === undefined);
    const stamp = now.toISOString();
    assert.equal(await store.recordReply(supplier, contact.token, 'newer', 'Revised price', stamp), true);
    assert.equal(await store.recordReply(supplier, contact.token, 'newer', 'Replay text must not replace the original', stamp), true);
    assert.equal(await store.claim(owner, contact.id, legacy.attempt.id, brief.version), null);
    assert.equal(await store.prepare(owner, contact.id, draft), null);
    assert.equal((await readSource())?.replyRevision, 1);

    const pending = await store.prepare(owner, contact.id, { ...draft, kind: 'booking', replyRevision: 1 });
    assert.ok(pending);
    const older = new Date(now.getTime() - 60_000).toISOString();
    assert.equal(await store.recordReply(supplier, contact.token, 'late', 'Delayed message with changed conditions', older), true);
    assert.deepEqual((await store.get(owner, contact.id))?.replies, [
      { text: 'Revised price', observedAt: stamp },
      { text: 'Delayed message with changed conditions', observedAt: older },
    ]);
    assert.equal((await readSource())?.replyRevision, 2);
    assert.equal(await store.claim(owner, contact.id, pending.attempt.id, brief.version), null);
    const refreshed = await store.prepare(owner, contact.id, { ...draft, replyRevision: 2 });
    assert.ok(refreshed && refreshed.attempt.id !== legacy.attempt.id);
    assert.equal((await store.claim(owner, contact.id, refreshed.attempt.id, brief.version))?.claimed, true);
    await store.finish(owner, contact.id, refreshed.attempt.id, { state: 'sent', messageId: 302 });

    for (let i = 3; i <= 24; i += 1) {
      assert.equal(await store.recordReply(supplier, contact.token, `reply-${i}`, `Supplier reply ${i}`, stamp), true);
    }
    const last = await store.prepare(owner, contact.id, { ...draft, replyRevision: 24 });
    assert.ok(last);
    assert.equal(await store.recordReply(supplier, contact.token, 'overflow', 'Another price change', stamp), false);
    assert.equal(await store.recordReply(supplier, contact.token, 'reply-24', 'Known duplicate', stamp), true);
    assert.equal((await store.get(owner, contact.id))?.replies.length, 24);
    assert.equal((await store.get(owner, contact.id))?.replyOverflow, true);
    assert.equal(await readSource(), null);
    assert.equal(await store.claim(owner, contact.id, last.attempt.id, brief.version), null);
    assert.equal(await store.prepare(owner, contact.id, { ...draft, replyRevision: 24 }), null);
    assert.equal(await store.prepare(owner, contact.id, request(brief.version)), null);
  });
});

test('native consent and outreach are purged by either principal, parent erasure, or retention', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { store, pool, briefs, now } = fixture;
    const g1 = await prepareGrant(fixture, 'optout');
    await bind(fixture, g1.contact);
    const participant = privacySubject(key, 'telegram', supplier.accountId, supplier.senderId);
    const organizer = privacySubject(key, 'telegram', owner.accountId, owner.senderId);
    await deleteEventSuppliers(pool, participant);
    assert.equal(await store.get(owner, g1.contact.id), null);
    assert.equal(await store.view(supplier, g1.contact.token), null);

    const g2 = await prepareGrant(fixture, 'delete');
    assert.equal(await briefs.delete(owner, g2.brief.id, g2.brief.version), true);
    assert.equal(await store.get(owner, g2.contact.id), null);
    assert.equal(await store.view(supplier, g2.contact.token), null);

    const g3 = await prepareGrant(fixture, 'expired');
    const expire = "UPDATE event_supplier_contacts SET expires_at = statement_timestamp() - interval '1 minute' WHERE id = $1";
    await pool.query(expire, [g3.contact.id]);
    assert.equal(await store.join(supplier, g3.contact.token, now.toISOString()), null);
    assert.equal(await store.view(supplier, g3.contact.token), null);
    await store.purge();
    assert.ok(await store.get(owner, g3.contact.id));
    await pool.query("UPDATE event_supplier_contacts SET expires_at = statement_timestamp() - interval '8 days' WHERE id = $1", [g3.contact.id]);
    await store.purge();
    assert.equal(await store.get(owner, g3.contact.id), null);

    const g4 = await prepareGrant(fixture, 'erased-owner');
    await deleteEventSuppliers(pool, organizer);
    assert.equal(await store.get(owner, g4.contact.id), null);
    const g5 = await prepareGrant(fixture, 'parent-fk');
    await deleteEventSourcing(pool, organizer);
    assert.equal(await store.get(owner, g5.contact.id), null);
    assert.equal((await pool.query('SELECT id FROM event_supplier_contacts')).rowCount, 0);
  });
});
