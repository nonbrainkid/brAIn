import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { deleteGroupMeetings, GroupMeetingStore, type GroupMeetingCreate } from '../src/group-meeting-store.js';
import { privacySubject } from '../src/telegram-privacy.js';

const key = Buffer.alloc(32, 21);
const organizer = { accountId: 'group-qa-bot', senderId: '70' };
const guests = Array.from({ length: 3 }, (_, index) => ({ ...organizer, senderId: String(71 + index) }));
const [first, second, third] = [guests[0]!, guests[1]!, guests[2]!];
const stranger = { ...organizer, senderId: '79' };
const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;

function request(): GroupMeetingCreate {
  const now = Date.now();
  const minute = 60_000;
  return { title: 'Group thesis defense rehearsal', timezone: 'Asia/Almaty', calendarBinding: 'group-calendar-binding',
    size: 3, expiresAt: new Date(now + 180 * minute), slots: [60, 90, 120].map((offset) => ({
      start: new Date(now + offset * minute).toISOString(), end: new Date(now + (offset + 15) * minute).toISOString(),
    })) };
}

async function withStore(url: string, run: (store: GroupMeetingStore, pool: pg.Pool) => Promise<void>): Promise<void> {
  const schema = `test_group_meeting_${randomUUID().replaceAll('-', '')}`;
  const db = new pg.Pool({ connectionString: url });
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    await pool.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
    const migration = await readFile(new URL('../../migrations/041_group_meeting.sql', import.meta.url), 'utf8');
    await pool.query(migration);
    await pool.query(migration);
    await run(new GroupMeetingStore(pool, key), pool);
  } finally {
    await pool.end();
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.end();
  }
}

if (nativeUrl) {
  test('native group poll is owner-scoped, idempotent and encrypted with independent guest links', async () => {
    await withStore(nativeUrl, async (store, pool) => {
      const options = request();
      const at = new Date().toISOString();
      const [poll, replay] = await Promise.all([store.prepare(organizer, 'shared-poll', options, at),
        store.prepare(organizer, 'shared-poll', options, at)]);
      assert.ok(poll && replay);
      assert.deepEqual(replay, poll);
      assert.equal(poll.expiresAt.toISOString(), options.slots[0]!.start);
      assert.equal(new Set(poll.tokens).size, options.size);
      assert.ok(poll.tokens.every((token) => /^[A-Za-z0-9_-]{32}$/u.test(token)));
      assert.deepEqual(await store.findByRequest(organizer, 'shared-poll'), poll);
      assert.deepEqual(await store.get(organizer, poll.id), poll);
      assert.equal(await store.findByRequest(first, 'shared-poll'), null);
      assert.equal(await store.get(first, poll.id), null);
      assert.equal(await store.get(organizer, 'invalid-id'), null);
      assert.equal(await store.close(first, poll.id), null);
      assert.equal(await store.view(organizer, poll.tokens[0]!), null);
      assert.equal(await store.view({ ...first, accountId: 'another-bot' }, poll.tokens[0]!), null);
      assert.equal(await store.view(first, 'bad-token'), null);
      assert.deepEqual(await store.view(first, poll.tokens[0]!), {
        title: options.title, timezone: options.timezone, slots: options.slots, state: 'open',
      });

      const { rows: [row] } = await pool.query<{ sealed_payload: Buffer }>('SELECT sealed_payload FROM group_meetings');
      for (const sensitive of [...poll.tokens, poll.title, options.calendarBinding, options.slots[0]!.start]) {
        assert.equal(row!.sealed_payload.includes(Buffer.from(sensitive)), false);
      }
      const { rows: links } = await pool.query<{ token_hash: Buffer }>('SELECT token_hash FROM group_meeting_guests');
      assert.equal(links.length, 3);
      assert.ok(links.every(({ token_hash }) => token_hash.length === 32
        && !poll.tokens.some((token) => token_hash.equals(Buffer.from(token)))));
      await assert.rejects(store.prepare(organizer, 'small', { ...options, size: 0 }, at));
      await assert.rejects(store.prepare(organizer, 'duplicates', { ...options, slots: [options.slots[0]!, options.slots[0]!] }, at));
    });
  });

  test('native guest choices revise privately, reject a second seat, and never regress to an older submission', async () => {
    await withStore(nativeUrl, async (store, pool) => {
      const base = Date.now() - 15_000;
      const at = (offset: number) => new Date(base + offset).toISOString();
      const poll = await store.prepare(organizer, 'revise', request(), at(0));
      assert.ok(poll);
      const [one, two, three] = [poll.tokens[0]!, poll.tokens[1]!, poll.tokens[2]!];
      assert.equal(await store.vote(first, one, [0, 0], at(10)), null);
      assert.equal(await store.vote(first, one, [5], at(10)), null);
      assert.equal(await store.vote(organizer, one, [0], at(10)), null);
      const [a, b] = await Promise.all([store.vote(first, one, [2, 0], at(10)), store.vote(stranger, one, [1], at(10))]);
      assert.equal(Number(Boolean(a)) + Number(Boolean(b)), 1);
      const bound = a ? first : stranger;
      const unbound = a ? stranger : first;
      assert.equal(await store.view(unbound, one), null);
      assert.equal(await store.view(bound, two), null);
      assert.equal(await store.vote(bound, two, [0], at(15)), null);
      assert.equal((await store.get(organizer, poll.id))?.version, 2);
      assert.deepEqual((await store.vote(bound, one, [2, 1], at(20)))?.choices, [1, 2]);
      assert.deepEqual((await store.vote(bound, one, [1, 2], at(40)))?.choices, [1, 2]);
      assert.equal(await store.vote(bound, one, [0], at(30)), null);
      assert.deepEqual((await store.view(bound, one))?.choices, [1, 2]);
      assert.deepEqual((await store.vote(second, two, [], at(20)))?.choices, []);
      assert.deepEqual((await store.vote(third, three, [1], at(20)))?.choices, [1]);
      const aggregated = await store.get(organizer, poll.id);
      assert.deepEqual([aggregated?.version, aggregated?.replied, aggregated?.availableBySlot], [5, 3, [0, 2, 1]]);
      assert.equal(await store.beginBooking(organizer, poll.id, 1, 5, at(50)), null);
      const { rows: [sealed] } = await pool.query<{ sealed_vote: Buffer }>(`
        SELECT sealed_vote FROM group_meeting_guests WHERE meeting_id = $1 AND seat = 0
      `, [poll.id]);
      assert.ok(sealed?.sealed_vote && sealed.sealed_vote.length > Buffer.byteLength('[1,2]'));
      assert.equal(sealed.sealed_vote.includes(Buffer.from('[1,2]')), false);
    });
  });

  test('native group booking claims one consensus version and survives definitive reset and replay', async () => {
    await withStore(nativeUrl, async (store, pool) => {
      const base = Date.now() - 15_000;
      const at = (offset: number) => new Date(base + offset).toISOString();
      const poll = await store.prepare(organizer, 'book', request(), at(0));
      assert.ok(poll);
      await Promise.all(guests.map((guest, index) => store.vote(guest, poll.tokens[index]!, [1, 2], at(10))));
      assert.equal(await store.beginBooking(first, poll.id, 1, 4, at(20)), null);
      assert.equal(await store.beginBooking(organizer, poll.id, 1, 3, at(20)), null);
      const [raced, revised] = await Promise.all([
        store.beginBooking(organizer, poll.id, 1, 4, at(20)), store.vote(first, poll.tokens[0]!, [1], at(20)),
      ]);
      assert.equal(Number(Boolean(raced)) + Number(Boolean(revised)), 1);
      if (raced) await store.resetBooking(organizer, poll.id, raced.version);
      const current = await store.get(organizer, poll.id);
      assert.ok(current && current.state === 'open');
      const claims = await Promise.all([
        store.beginBooking(organizer, poll.id, 1, current.version, at(30)),
        store.beginBooking(organizer, poll.id, 1, current.version, at(30)),
      ]);
      assert.equal(claims.filter(Boolean).length, 1);
      const claim = claims.find(Boolean)!;
      assert.equal(claim.selectedSlot, 1);
      assert.equal(claim.state, 'booking');
      await store.resetBooking(organizer, poll.id, claim.version - 1);
      assert.equal((await store.get(organizer, poll.id))?.state, 'booking');
      assert.equal((await store.view(first, poll.tokens[0]!))?.selectedSlot, undefined);
      assert.equal(await store.vote(first, poll.tokens[0]!, [0], at(70)), null);
      assert.equal(await store.close(organizer, poll.id), null);
      const booking = { id: 'fixture-calendar-id', url: 'https://calendar.example.test/group-booking' };
      assert.equal(await store.finishBooking(organizer, poll.id, claim.version - 1, booking), null);
      const confirmed = await store.finishBooking(organizer, poll.id, claim.version, booking);
      assert.equal(confirmed?.state, 'booked');
      assert.deepEqual(confirmed?.booking, booking);
      assert.deepEqual(await store.finishBooking(organizer, poll.id, claim.version, booking), confirmed);
      assert.equal(await store.finishBooking(organizer, poll.id, claim.version, { id: 'different-id' }), null);
      assert.deepEqual(await store.view(second, poll.tokens[1]!), { title: poll.title, timezone: poll.timezone, slots: poll.slots,
        choices: [1, 2], selectedSlot: 1, state: 'booked' });
      assert.equal(await store.view(stranger, poll.tokens[1]!), null);
      const { rows: [sealed] } = await pool.query<{ sealed_booking: Buffer }>('SELECT sealed_booking FROM group_meetings WHERE id = $1', [poll.id]);
      assert.equal(sealed!.sealed_booking.includes(Buffer.from(booking.id)), false);
    });
  });

  test('native group poll expires, closes, purges and erases without affecting unrelated polls', async () => {
    await withStore(nativeUrl, async (store, pool) => {
      const at = new Date().toISOString();
      const expired = await store.prepare(organizer, 'expire', request(), at);
      const closing = await store.prepare(organizer, 'close', request(), at);
      const erased = await store.prepare(organizer, 'erase', request(), at);
      const other = await store.prepare(stranger, 'other', request(), at);
      assert.ok(expired && closing && erased && other);
      await store.vote(first, expired.tokens[0]!, [0], at);
      await store.vote(first, closing.tokens[0]!, [0], at);
      await store.vote(second, erased.tokens[0]!, [0], at);
      await pool.query("UPDATE group_meetings SET expires_at = now() - interval '1 second' WHERE id = $1", [expired.id]);
      assert.equal((await store.get(organizer, expired.id))?.state, 'expired');
      assert.equal((await store.view(first, expired.tokens[0]!))?.state, 'expired');
      assert.equal(await store.view(second, expired.tokens[1]!), null);
      assert.equal(await store.vote(second, expired.tokens[1]!, [0], at), null);
      assert.equal(await store.beginBooking(organizer, expired.id, 0, 2, at), null);
      const closed = await store.close(organizer, closing.id);
      assert.equal(closed?.state, 'cancelled');
      assert.deepEqual(await store.close(organizer, closing.id), closed);
      assert.equal((await store.view(first, closing.tokens[0]!))?.state, 'cancelled');
      assert.equal(await store.view(second, closing.tokens[1]!), null);
      assert.equal(await store.vote(first, closing.tokens[0]!, [1], at), null);
      const erasedSubject = privacySubject(key, 'telegram', second.accountId, second.senderId);
      await deleteGroupMeetings(pool, erasedSubject);
      await pool.query('INSERT INTO telegram_erased_subjects VALUES ($1, now())', [erasedSubject]);
      assert.equal(await store.get(organizer, erased.id), null);
      assert.equal(await store.view(second, erased.tokens[0]!), null);
      assert.equal(await store.prepare(second, 'past-owner', request(), at), null);
      assert.equal(await store.vote(second, other.tokens[1]!, [0], at), null);
      assert.equal((await store.get(stranger, other.id))?.version, 1);

      await pool.query("UPDATE group_meetings SET retain_until = now() WHERE id = $1", [expired.id]);
      await store.purge();
      assert.equal((await pool.query('SELECT seat FROM group_meeting_guests WHERE meeting_id = $1', [expired.id])).rowCount, 0);
      await deleteGroupMeetings(pool, privacySubject(key, 'telegram', organizer.accountId, organizer.senderId));
      assert.equal(await store.get(organizer, closing.id), null);
      assert.ok(await store.get(stranger, other.id));
    });
  });
}
