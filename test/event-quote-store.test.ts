import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { quoteScopeKey, type EventQuoteInput } from '../src/event-quote-terms.js';
import {
  deleteEventSourcing, EventSourcingStore, type EventBriefInput, type EventLead,
} from '../src/event-sourcing-store.js';
import { deleteEventSuppliers, EventSupplierStore } from '../src/event-supplier-store.js';
import { privacySubject } from '../src/telegram-privacy.js';

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
const key = Buffer.alloc(32, 61);
const owner = { accountId: 'quote-test-bot', senderId: '8631' };
const other = { ...owner, senderId: '8632' };
const lead: EventLead = { id: 'photographer-one', name: 'Fixture photographer', sourceUrl: 'https://example.test/quotes',
  sourceKind: 'owner', observedOn: '2026-11-24' };
const hour = 3_600_000;

async function withStore(run: (store: EventSourcingStore, pool: pg.Pool) => Promise<void>): Promise<void> {
  const schema = `test_event_quote_${randomUUID().replaceAll('-', '')}`;
  const db = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    await pool.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
    const migration = await readFile(new URL('../../migrations/025_event_sourcing.sql', import.meta.url), 'utf8');
    await pool.query(migration);
    await run(new EventSourcingStore(pool, key), pool);
  } finally {
    await pool.end();
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.end();
  }
}

function briefInput(now: Date): EventBriefInput {
  const from = now.getTime() + 48 * hour;
  return { title: 'Event quote fixture', city: 'Almaty', timezone: 'Asia/Almaty', role: 'photographer',
    start: new Date(from).toISOString(), end: new Date(from + 2 * hour).toISOString(),
    replyBy: new Date(from - hour).toISOString(), budgetKzt: 88_000, deliverables: '30 edited photos' };
}

function quoteInput(now: Date): EventQuoteInput {
  return { leadId: lead.id, amountMinor: 8_300_025, depositMinor: 1_250_000, coverageMinutes: 120,
    expiresAt: new Date(now.getTime() + 6 * hour).toISOString(), taxes: 'included', travel: 'included', scope: 'matches',
    deliverables: '30 edited photos', cancellation: 'Refund up to 24 hours before the event',
    evidence: 'Fixture reply\n\tThe total is 83,000.25 KZT.\nPlease confirm before dinner. ', evidenceKind: 'selected-forward' };
}

async function prepare(store: EventSourcingStore, now: Date) {
  const original = await store.create(owner, 'quote-brief-source', briefInput(now), now.toISOString());
  assert.ok(original);
  assert.ok(!Object.hasOwn(original, 'quotes'));
  const brief = await store.addLeads(owner, original.id, original.version, [lead]);
  assert.ok(brief);
  return brief;
}

test('native quote storage is owner-scoped, encrypted, and compatible with the original brief payload', { skip: !nativeUrl }, async () => {
  await withStore(async (store, pool) => {
    const now = new Date();
    const brief = await prepare(store, now);
    const input = quoteInput(now);
    assert.equal(await store.recordQuote(other, brief.id, brief.version, 'actor', input, now.toISOString()), null);
    assert.equal(await store.recordQuote({ ...owner, accountId: 'other-bot' }, brief.id, brief.version, 'bot', input, now.toISOString()), null);
    assert.equal(await store.recordQuote(owner, brief.id, brief.version, 'unknown-lead', { ...input, leadId: 'absent-lead' }, now.toISOString()), null);
    assert.equal(await store.recordQuote(owner, brief.id, brief.version, 'bad-deposit', { ...input, depositMinor: input.amountMinor + 1 }, now.toISOString()), null);
    assert.equal(await store.recordQuote(owner, brief.id, brief.version, 'expired-source', input, new Date(now.getTime() - 8 * 24 * hour).toISOString()), null);
    const saved = await store.recordQuote(owner, brief.id, brief.version, 'retained-source', input, now.toISOString());
    assert.ok(saved);
    assert.deepEqual(saved.quote, {
      ...input, id: saved.quote.id, observedAt: now.toISOString(), scopeKey: quoteScopeKey(brief),
    });
    assert.equal(saved.brief.version, brief.version + 1);
    assert.deepEqual((await store.get(owner, brief.id))?.quotes, [saved.quote]);
    assert.deepEqual((await store.list(owner))[0]?.quotes, [saved.quote]);
    const { rows: [raw] } = await pool.query<{ sealed_payload: Buffer }>('SELECT sealed_payload FROM event_sourcing_briefs WHERE id = $1', [brief.id]);
    assert.ok(raw);
    for (const field of [input.evidence!, input.cancellation!, saved.quote.id, saved.quote.scopeKey, 'retained-source']) {
      assert.equal(raw.sealed_payload.includes(Buffer.from(field)), false);
    }
  });
});

test('native quote review binds a supplier reply to the current brief and leaves original text in the contact', { skip: !nativeUrl }, async () => {
  await withStore(async (store, pool) => {
    await pool.query(await readFile(new URL('../../migrations/026_event_supplier.sql', import.meta.url), 'utf8'));
    const suppliers = new EventSupplierStore(pool, key);
    const now = new Date();
    const at = now.toISOString();
    const brief = await prepare(store, now);
    const grant = await suppliers.create(owner, 'owner-contact', { briefId: brief.id, briefVersion: brief.version,
      leadId: lead.id, leadName: lead.name, scopeKey: quoteScopeKey(brief), capMinor: 8_800_000, limit: 3,
      expiresAt: new Date(now.getTime() + hour),
    }, at);
    assert.ok(grant);
    const joined = await suppliers.join(other, grant.token, at);
    assert.ok(joined?.code);
    assert.ok(await suppliers.bind(owner, grant.id, joined.code));
    const reviewed = (revision: number): EventQuoteInput => ({
      ...quoteInput(now), evidence: undefined, evidenceKind: 'supplier-reply', supplierReply: { contactId: grant.id, revision },
    });
    assert.equal(await store.recordQuote(owner, brief.id, brief.version, 'no-reply', reviewed(1), at), null);
    assert.ok(await suppliers.recordReply(other, grant.token, 'reply-a', 'Private response at old price', at));
    assert.ok(await suppliers.recordReply(other, grant.token, 'reply-b', 'Private response at new price', at));
    assert.equal(await store.recordQuote(owner, brief.id, brief.version, 'stale-revision', reviewed(1), at), null);
    const saved = await store.recordQuote(owner, brief.id, brief.version, 'current-revision', reviewed(2), at);
    assert.ok(saved);
    assert.deepEqual(saved.quote.supplierReply, { contactId: grant.id, revision: 2 });
    assert.ok(!Object.hasOwn(saved.quote, 'evidence') || saved.quote.evidence === undefined);
    assert.ok(!JSON.stringify(saved.brief).includes('Private response'));
    assert.equal((await suppliers.get(owner, grant.id))?.replies[1]?.text, 'Private response at new price');
    await deleteEventSuppliers(pool, privacySubject(key, 'telegram', other.accountId, other.senderId));
    assert.equal(await suppliers.get(owner, grant.id), null);
    const persisted = await store.get(owner, brief.id);
    assert.equal(persisted?.quotes?.length, 1);
    assert.ok(!JSON.stringify(persisted).includes('Private response'));
    assert.equal(await store.recordQuote(owner, brief.id, saved.brief.version, 'erased-source', reviewed(2), at), null);
  });
});

test('native concurrent replay identifies the original quote and late evidence keeps its chronological position', { skip: !nativeUrl }, async () => {
  await withStore(async (store) => {
    const now = new Date();
    const brief = await prepare(store, now);
    const input = quoteInput(now);
    const [first, replay] = await Promise.all([
      store.recordQuote(owner, brief.id, brief.version, 'same-event', input, now.toISOString()),
      store.recordQuote(owner, brief.id, brief.version, 'same-event', { ...input, amountMinor: 9_200_025 }, now.toISOString()),
    ]);
    assert.ok(first);
    assert.deepEqual(replay, first);
    assert.equal(first.brief.quotes?.length, 1);
    const prior = await store.recordQuote(owner, brief.id, first.brief.version, 'older-provider-evidence', {
      ...input, amountMinor: 8_100_000,
    }, new Date(now.getTime() - hour).toISOString());
    assert.ok(prior);
    assert.deepEqual(prior.brief.quotes, [prior.quote, first.quote]);
    for (const source of ['same-event', 'older-provider-evidence']) {
      const recovered = await store.recordQuote(owner, brief.id, brief.version, source, input, now.toISOString());
      assert.equal(recovered?.quote.id, source === 'same-event' ? first.quote.id : prior.quote.id);
      assert.equal(recovered?.brief.version, prior.brief.version);
    }
    assert.equal(await store.recordQuote(owner, brief.id, brief.version, 'another-event', input, now.toISOString()), null);
  });
});

test('native quote history preserves original scope through updates and fences a stale writer', { skip: !nativeUrl }, async () => {
  await withStore(async (store) => {
    const now = new Date();
    const brief = await prepare(store, now);
    const input = quoteInput(now);
    const saved = await store.recordQuote(owner, brief.id, brief.version, 'initial-quote', input, now.toISOString());
    assert.ok(saved);
    const titleAndBudget = { ...briefInput(now), title: 'Renamed event', budgetKzt: 95_000, city: 'Алматы' };
    const renamed = await store.update(owner, brief.id, saved.brief.version, titleAndBudget);
    assert.ok(renamed);
    assert.equal(quoteScopeKey(renamed), saved.quote.scopeKey);

    const changedScope = { ...titleAndBudget, deliverables: '45 edited images and group portraits' };
    const [revised, duplicateCapture] = await Promise.all([
      store.update(owner, brief.id, renamed.version, changedScope),
      store.recordQuote(owner, brief.id, renamed.version, 'raced-quote', input, now.toISOString()),
    ]);
    assert.equal([revised, duplicateCapture].filter(Boolean).length, 1);
    const changed = revised ?? await store.update(owner, brief.id, duplicateCapture!.brief.version, changedScope);
    assert.ok(changed);
    assert.notEqual(quoteScopeKey(changed), saved.quote.scopeKey);
    assert.deepEqual(changed.quotes?.[0], saved.quote);
    const current = await store.recordQuote(owner, brief.id, changed.version, 'current-scope', {
      ...input, deliverables: changed.deliverables,
    }, now.toISOString());
    assert.ok(current);
    assert.equal(current.quote.scopeKey, quoteScopeKey(changed));
    assert.deepEqual(current.brief.quotes?.[0], saved.quote);
    const unlinked = await store.removeLead(owner, brief.id, current.brief.version, lead.id);
    assert.ok(unlinked);
    assert.deepEqual(unlinked.leads, []);
    assert.deepEqual(unlinked.quotes, current.brief.quotes);
    assert.equal(await store.recordQuote(owner, brief.id, unlinked.version, 'removed-lead', input, now.toISOString()), null);
  });
});

test('native quote removal clears original evidence and fences replay, and both erasure paths remove history', { skip: !nativeUrl }, async () => {
  await withStore(async (store, pool) => {
    const now = new Date();
    const brief = await prepare(store, now);
    const input = quoteInput(now);
    const saved = await store.recordQuote(owner, brief.id, brief.version, 'erase-quote-source', input, now.toISOString());
    assert.ok(saved);
    assert.equal(await store.removeQuote(other, brief.id, saved.brief.version, saved.quote.id), null);
    assert.equal(await store.removeQuote(owner, brief.id, brief.version, saved.quote.id), null);
    const removed = await store.removeQuote(owner, brief.id, saved.brief.version, saved.quote.id.toUpperCase());
    assert.ok(removed);
    assert.ok(!removed.quotes);
    assert.equal(await store.recordQuote(owner, brief.id, removed.version, 'erase-quote-source', input, now.toISOString()), null);
    assert.equal(await store.removeQuote(owner, brief.id, removed.version, saved.quote.id), null);

    const retained = await store.recordQuote(owner, brief.id, removed.version, 'new-reply', input, now.toISOString());
    assert.ok(retained);
    assert.ok(await store.delete(owner, brief.id, retained.brief.version));
    const { rows: [deleted] } = await pool.query<{ sealed_payload: Buffer | null }>('SELECT sealed_payload FROM event_sourcing_briefs WHERE id = $1', [brief.id]);
    assert.equal(deleted?.sealed_payload, null);
    assert.equal(await store.recordQuote(owner, brief.id, retained.brief.version, 'new-reply', input, now.toISOString()), null);

    const second = await store.create(owner, 'second-event', briefInput(now), now.toISOString());
    assert.ok(second);
    const scoped = await store.addLeads(owner, second.id, second.version, [lead]);
    assert.ok(scoped);
    const secondQuote = await store.recordQuote(owner, second.id, scoped.version, 'new-reply', input, now.toISOString());
    assert.ok(secondQuote);
    assert.notEqual(secondQuote.quote.id, retained.quote.id);
    await deleteEventSourcing(pool, privacySubject(key, 'telegram', owner.accountId, owner.senderId));
    assert.equal((await pool.query('SELECT 1 FROM event_sourcing_briefs')).rowCount, 0);
    assert.equal(await store.recordQuote(owner, second.id, scoped.version, 'new-reply', input, now.toISOString()), null);
  });
});

test('native quote history fills its bounded capacity without dropping prior evidence', { skip: !nativeUrl }, async () => {
  await withStore(async (store) => {
    const now = new Date();
    let brief = await prepare(store, now);
    const input = quoteInput(now);
    for (let version = 1; version <= 24; version++) {
      const saved = await store.recordQuote(owner, brief.id, brief.version, `offer-v${version}`, input, now.toISOString());
      assert.ok(saved);
      brief = saved.brief;
    }
    assert.equal(brief.quotes?.length, 24);
    assert.equal(await store.recordQuote(owner, brief.id, brief.version, 'new-offer', input, now.toISOString()), null);
    const earliest = brief.quotes?.[0];
    assert.ok(earliest);
    const removed = await store.removeQuote(owner, brief.id, brief.version, earliest.id);
    assert.ok(removed);
    const replaced = await store.recordQuote(owner, brief.id, removed.version, 'new-offer', input, now.toISOString());
    assert.ok(replaced);
    assert.equal(replaced.brief.quotes?.length, 24);
    assert.equal(await store.recordQuote(owner, brief.id, replaced.brief.version, 'offer-v1', input, now.toISOString()), null);
  });
});
