import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { deleteEventProviderListings, EventProviderListings, providerListingInputSchema, type ProviderListingInput } from '../src/event-provider-listings.js';
import { SubscriptionAccess } from '../src/subscriptions.js';
import { privacySubject } from '../src/telegram-privacy.js';

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
const key = Buffer.alloc(32, 45);
const supplier = { accountId: 'listing-fixture-bot', senderId: '741' };
const subject = (owner = supplier) => privacySubject(key, 'telegram', owner.accountId, owner.senderId);
const day = 86_400_000;
const input: ProviderListingInput = {
  role: 'photographer', city: 'Алматы', name: 'A fixture studio', sourceUrl: 'https://example.com/private-fixture-name',
};
const verify = async () => {};

function event(update: number, receivedAt = new Date().toISOString(), owner = supplier) {
  return { ...owner, eventId: `1234:${update}`, receivedAt };
}

async function withStore(run: (store: EventProviderListings, pool: pg.Pool) => Promise<void>): Promise<void> {
  const schema = `test_provider_listings_${randomUUID().replaceAll('-', '')}`;
  const db = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    await pool.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
    for (const filename of ['012_subscriptions', '045_event_provider_listings', '045_event_provider_listings', '048_telegram_stars']) {
      const migration = await readFile(new URL(`../../migrations/${filename}.sql`, import.meta.url), 'utf8');
      await pool.query(migration);
    }
    await run(new EventProviderListings(pool, key, new Set(['741', '742', '743', '744', '760', '770'])), pool);
  } finally {
    await pool.end();
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.end();
  }
}

test('provider listing inputs accept only the exact published fields and bare public HTTPS portfolio links', () => {
  const { sourceUrl } = providerListingInputSchema.parse({ ...input, sourceUrl: 'https://Example.COM/portfolio' });
  assert.equal(sourceUrl, 'https://example.com/portfolio');
  for (const url of [
    'http://example.com/portfolio', 'https://user:secret@example.com/portfolio', 'https://example.com:443/portfolio',
    'https://example.com:8443/portfolio', 'https://example.com/portfolio?token=private', 'https://example.com/portfolio?',
    'https://example.com/portfolio#anchor', 'https://example.com/portfolio#', 'https://localhost/portfolio',
    'https://directory.local/portfolio', 'https://127.0.0.1/portfolio', 'https://[::1]/portfolio', 'https://0x7f000001/portfolio',
    'https://example.com/portfolio\nprivate', 'https://example.com\\account', 'https://example.com/' + 'a'.repeat(240),
  ]) assert.equal(providerListingInputSchema.safeParse({ ...input, sourceUrl: url }).success, false, url);
  assert.equal(providerListingInputSchema.safeParse({ ...input, senderId: '12345' }).success, false);
  assert.equal(providerListingInputSchema.safeParse({ ...input, city: 'Almaty\u202E' }).success, false);
  assert.equal(providerListingInputSchema.safeParse({ ...input, role: 'booking-manager' }).success, false);
});

test('native opted-in listings encrypt source fields and match at most three by normalized city, role and bot', { skip: !nativeUrl }, async () => {
  await withStore(async (store, pool) => {
    const time = new Date().toISOString();
    for (const index of [1, 2, 3, 4]) {
      const owner = { ...supplier, senderId: String(740 + index) };
      assert.equal(await store.write(event(index, time, owner), { ...input, name: input.name + index }, verify), 'published');
    }
    assert.equal(await store.write(event(5, time, { ...supplier, senderId: '760' }), { ...input, role: 'av' }, verify), 'published');
    assert.equal(await store.write(event(6, time, { ...supplier, senderId: '770' }), { ...input, city: 'Astana' }, verify), 'published');
    const otherBot = { ...supplier, accountId: 'separate-listing-fixture-bot' };
    assert.equal(await store.write(event(7, time, otherBot), { ...input, name: 'Separate listing' }, verify), 'published');
    const listing = await store.get(supplier);
    assert.ok(listing);
    assert.deepEqual(listing, { ...input, name: input.name + '1', expiresAt: listing.expiresAt });
    assert.ok(Math.abs(Date.parse(listing.expiresAt) - Date.now() - 30 * day) < 60_000);
    const search = (accountId: string, city: string, role = input.role) => store.search(accountId, { city, role });
    assert.deepEqual((await search(supplier.accountId, 'г. Алматы, Казахстан')).map(({ name }) => name),
      [4, 3, 2].map((index) => input.name + index));
    assert.deepEqual((await search(otherBot.accountId, 'almaty')).map(({ name }) => name), ['Separate listing']);
    assert.deepEqual((await search(supplier.accountId, 'Astana')).map(({ name }) => name), [input.name]);
    assert.deepEqual((await search(supplier.accountId, 'Almaty', 'av')).map(({ name }) => name), [input.name]);
    assert.deepEqual(await search('unknown-listing-bot', 'Almaty'), []);
    assert.equal(await store.get({ ...supplier, senderId: '799' }), null);

    const { rows: [saved] } = await pool.query<{ scope_key: Buffer; sealed_payload: Buffer }>(
      'SELECT scope_key, sealed_payload FROM event_provider_listings WHERE owner_subject_key = $1', [subject()]);
    assert.ok(saved && saved.scope_key.length === 32);
    for (const value of [input.role, input.city, listing.name, input.sourceUrl, supplier.accountId]) {
      assert.equal(saved.scope_key.includes(Buffer.from(value)), false);
      assert.equal(saved.sealed_payload.includes(Buffer.from(value)), false);
    }
    await pool.query('UPDATE event_provider_listings SET sealed_payload = $2 WHERE owner_subject_key = $1',
      [subject(otherBot), saved.sealed_payload]);
    await assert.rejects(store.get(otherBot));
  });
});

test('native current update wins and an unpublished tombstone discards data and fences replay', { skip: !nativeUrl }, async () => {
  await withStore(async (store, pool) => {
    const time = new Date(Date.now() - 1_000).toISOString();
    const concurrent = await Promise.all([
      store.write(event(9, time), input, verify),
      store.write(event(9, time), input, verify),
    ]);
    assert.deepEqual(concurrent.sort(), ['published', 'stale']);
    const original = await store.get(supplier);
    assert.ok(original);
    assert.equal(await store.write(event(9, time), { ...input, name: 'Changed on replay' }, verify), 'stale');
    assert.deepEqual(await store.get(supplier), original);
    assert.equal(await store.write(event(10, time), null, verify), 'unpublished');
    assert.equal(await store.write(event(9, time), input, verify), 'stale');
    assert.equal(await store.write(event(10, time), input, verify), 'stale');
    assert.equal(await store.get(supplier), null);
    assert.deepEqual(await store.search(supplier.accountId, input), []);

    const { rows: [tombstone] } = await pool.query<{ scope_key: Buffer | null; sealed_payload: Buffer | null; expires_at: Date }>(
      'SELECT scope_key, sealed_payload, expires_at FROM event_provider_listings WHERE owner_subject_key = $1', [subject()]);
    assert.ok(tombstone);
    assert.equal(tombstone.scope_key, null);
    assert.equal(tombstone.sealed_payload, null);
    assert.ok(Math.abs(tombstone.expires_at.getTime() - Date.now() - 2 * day) < 60_000);
    assert.equal(await store.write({ ...event(2), eventId: '2' }, input, verify), 'published');
    assert.ok(await store.get(supplier));
  });
});

test('native listing operations respect erasure, expiry, revocation and job verification', { skip: !nativeUrl }, async () => {
  await withStore(async (store, pool) => {
    const time = new Date(Date.now() - 1_000).toISOString();
    await assert.rejects(store.write(event(1, time), input, async (db) => {
      assert.equal((await db.query('SELECT 1')).rowCount, 1);
      throw new Error('job lease lost');
    }), /job lease lost/u);
    assert.equal(await store.get(supplier), null);
    assert.equal(await store.write({ ...event(2, time), eventId: '1234:9007199254740992' }, input, verify), 'stale');
    assert.equal(await store.write(event(3, new Date(Date.now() - 2 * day).toISOString()), input, verify), 'stale');
    assert.equal(await store.write(event(4, new Date(Date.now() + day).toISOString()), input, verify), 'stale');

    assert.equal(await store.write(event(5, time), input, verify), 'published');
    assert.deepEqual((await store.search(supplier.accountId, input)).map(({ name }) => name), [input.name]);
    const noBootstrap = new EventProviderListings(pool, key);
    assert.deepEqual(await noBootstrap.search(supplier.accountId, input), []);
    const access = new SubscriptionAccess(pool, key);
    const entitlement = { ...supplier, provider: 'telegram' as const };
    await access.set(entitlement, false);
    assert.deepEqual(await store.search(supplier.accountId, input), []);
    assert.equal(await store.write(event(6, time), input, verify), 'stale');
    assert.equal(await store.write(event(7, time), null, verify), 'unpublished');
    await access.set(entitlement, true);
    assert.equal(await store.write(event(8, time), input, verify), 'published');
    assert.deepEqual((await noBootstrap.search(supplier.accountId, input)).map(({ name }) => name), [input.name]);

    await pool.query('UPDATE event_provider_listings SET expires_at = statement_timestamp() WHERE owner_subject_key = $1', [subject()]);
    assert.equal(await store.get(supplier), null);
    assert.deepEqual(await store.search(supplier.accountId, input), []);
    await store.purge();
    assert.equal((await pool.query('SELECT 1 FROM event_provider_listings')).rowCount, 0);
    assert.equal(await store.write(event(9, time), input, verify), 'published');

    await deleteEventProviderListings(pool, subject());
    await pool.query('INSERT INTO telegram_erased_subjects (subject_key, erased_at) VALUES ($1, statement_timestamp())', [subject()]);
    assert.equal(await store.get(supplier), null);
    assert.equal(await store.write(event(10, time), input, verify), 'stale');
    assert.equal((await pool.query('SELECT 1 FROM event_provider_listings')).rowCount, 0);
  });
});
