import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { deleteMeetingCoordination, MeetingCoordinationStore, type MeetingCoordinationCreate } from '../src/meeting-coordination-store.js';
import { privacySubject } from '../src/telegram-privacy.js';

const key = Buffer.alloc(32, 17);
const organizer = { accountId: 'pilot-bot', senderId: '10' };
const guest = { ...organizer, senderId: '11' };
const otherGuest = { ...guest, senderId: '12' };
const anotherBot = { ...guest, accountId: 'other-bot' };
const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;

function request(): MeetingCoordinationCreate {
  const minute = 60_000;
  const now = Date.now();
  return { title: 'Private thesis review', timezone: 'Asia/Almaty', calendarBinding: 'workspace-opaque-binding',
    expiresAt: new Date(now + 180 * minute), slots: [60, 120].map((offset) => ({
      start: new Date(now + offset * minute).toISOString(), end: new Date(now + (offset + 30) * minute).toISOString(),
    })) };
}

async function withStore(url: string, run: (store: MeetingCoordinationStore, pool: pg.Pool) => Promise<void>): Promise<void> {
  const schema = `test_meeting_coordination_${randomUUID().replaceAll('-', '')}`;
  const db = new pg.Pool({ connectionString: url });
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    await pool.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
    const migration = await readFile(new URL('../../migrations/022_meeting_coordination.sql', import.meta.url), 'utf8');
    await pool.query(migration);
    await pool.query(migration);
    for (const name of ['023_meeting_invitation', '024_meeting_change']) {
      await pool.query(await readFile(new URL(`../../migrations/${name}.sql`, import.meta.url), 'utf8'));
    }
    await run(new MeetingCoordinationStore(pool, key), pool);
  } finally {
    await pool.end();
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.end();
  }
}

if (nativeUrl) {
  test('native proposal replay is stable, owner-scoped and encrypted', async () => {
    await withStore(nativeUrl, async (store, pool) => {
      const input = request();
      const receivedAt = new Date().toISOString();
      const [proposal, replay] = await Promise.all([store.prepare(organizer, 'proposal-event', input, receivedAt),
        store.prepare(organizer, 'proposal-event', { ...input, title: 'Different replay title' }, receivedAt)]);
      assert.ok(proposal && replay);
      assert.deepEqual(proposal, replay);
      assert.match(proposal.token, /^[A-Za-z0-9_-]{32}$/u);
      assert.equal(proposal.state, 'open');
      assert.equal(proposal.version, 1);
      assert.equal(proposal.expiresAt.toISOString(), input.slots[0]?.start);
      assert.equal(proposal.selectedSlot, undefined);
      assert.equal(await store.get(guest, proposal.id), null);
      assert.deepEqual(await store.findByRequest(organizer, 'proposal-event'), proposal);
      assert.equal(await store.findByRequest(guest, 'proposal-event'), null);
      assert.equal(await store.cancel(guest, proposal.id), null);
      assert.equal(await store.view(organizer, proposal.token), null);
      assert.equal(await store.view(anotherBot, proposal.token), null);
      const view = await store.view(guest, proposal.token);
      assert.deepEqual(view, { title: proposal.title, timezone: input.timezone, slots: input.slots, expiresAt: proposal.expiresAt, state: 'open' });
      const { rows } = await pool.query('SELECT sealed_payload, token_hash, source_key FROM meeting_coordination');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].token_hash.length, 32);
      assert.notDeepEqual(rows[0].token_hash, Buffer.from(proposal.token));
      for (const sensitive of [proposal.title, proposal.token, input.calendarBinding, input.slots[0]!.start]) {
        assert.equal(rows[0].sealed_payload.includes(Buffer.from(sensitive)), false);
      }
      await assert.rejects(store.prepare(organizer, 'bad-slots', { ...input, slots: [...input.slots, ...input.slots] }, receivedAt));
      const cancelled = await store.cancel(organizer, proposal.id);
      assert.equal(cancelled?.state, 'cancelled');
      assert.equal(cancelled?.version, 2);
      assert.deepEqual(await store.cancel(organizer, proposal.id), cancelled);
      assert.equal(await store.view(guest, proposal.token), null);
      assert.equal(await store.vote(guest, proposal.token, 0, receivedAt), null);
    });
  });

  test('native first vote binds one guest, counts one version and preserves explicit decline', async () => {
    await withStore(nativeUrl, async (store) => {
      const receivedAt = new Date().toISOString();
      const proposal = await store.prepare(organizer, 'voted', request(), receivedAt);
      assert.ok(proposal);
      assert.equal(await store.vote(guest, proposal.token, 2, receivedAt), null);
      assert.equal(await store.vote(organizer, proposal.token, 0, receivedAt), null);
      const actors = [guest, otherGuest];
      const results = await Promise.all(actors.map((actor, index) => store.vote(actor, proposal.token, index, receivedAt)));
      assert.equal(results.filter(Boolean).length, 1);
      const winner = results.findIndex(Boolean);
      assert.equal(results[winner]?.selectedSlot, winner);
      assert.equal((await store.get(organizer, proposal.id))?.version, 2);
      assert.equal(await store.view(actors[1 - winner]!, proposal.token), null);
      assert.deepEqual(await store.vote(actors[winner]!, proposal.token, winner, receivedAt), results[winner]);
      assert.equal(await store.vote(actors[winner]!, proposal.token, null, receivedAt), null);
      assert.equal((await store.get(organizer, proposal.id))?.version, 2);
      const declined = await store.prepare(organizer, 'declined', request(), receivedAt);
      assert.ok(declined);
      assert.equal((await store.vote(guest, declined.token, null, receivedAt))?.selectedSlot, null);
      assert.equal(await store.beginBooking(organizer, declined.id), null);
    });
  });

  test('native booking has one dispatch claim, can reset, and seals its verified receipt', async () => {
    await withStore(nativeUrl, async (store, pool) => {
      const receivedAt = new Date().toISOString();
      const proposal = await store.prepare(organizer, 'booked', request(), receivedAt);
      assert.ok(proposal);
      assert.equal(await store.beginBooking(organizer, proposal.id), null);
      await store.vote(guest, proposal.token, 1, receivedAt);
      assert.equal(await store.beginBooking(guest, proposal.id), null);
      const starts = await Promise.all([store.beginBooking(organizer, proposal.id), store.beginBooking(organizer, proposal.id)]);
      assert.equal(starts.filter((start) => start?.claimed).length, 1);
      assert.ok(starts.every((start) => start?.proposal.state === 'booking' && start.proposal.version === 3));
      assert.equal(await store.cancel(organizer, proposal.id), null);
      assert.equal(await store.view(guest, proposal.token), null);
      await store.resetBooking(organizer, proposal.id);
      assert.equal((await store.get(organizer, proposal.id))?.version, 4);
      assert.equal((await store.beginBooking(organizer, proposal.id))?.claimed, true);
      const event = { id: 'verified-google-event', url: 'https://calendar.google.com/calendar/event?test' };
      assert.equal(await store.finishBooking(guest, proposal.id, event), null);
      const booked = await store.finishBooking(organizer, proposal.id, event);
      assert.equal(booked?.state, 'booked');
      assert.equal(booked?.version, 6);
      assert.deepEqual(booked?.booking, event);
      assert.deepEqual(await store.finishBooking(organizer, proposal.id, event), booked);
      assert.equal(await store.finishBooking(organizer, proposal.id, { id: 'other-event' }), null);
      await store.resetBooking(organizer, proposal.id);
      assert.deepEqual(await store.beginBooking(organizer, proposal.id), { proposal: booked, claimed: false });
      const { rows } = await pool.query('SELECT sealed_booking FROM meeting_coordination WHERE id = $1', [proposal.id]);
      assert.equal(rows[0].sealed_booking.includes(Buffer.from(event.id)), false);
    });
  });

  test('native proposal access expires, purge respects retention, and erasure revokes links and stale inbox requests', async () => {
    await withStore(nativeUrl, async (store, pool) => {
      const receivedAt = new Date().toISOString();
      const expired = await store.prepare(organizer, 'soon-expired', request(), receivedAt);
      const erasedOwner = await store.prepare(organizer, 'erase-owner', request(), receivedAt);
      assert.ok(expired && erasedOwner);
      await pool.query("UPDATE meeting_coordination SET expires_at = statement_timestamp() - interval '1 second' WHERE id = $1", [expired.id]);
      assert.equal((await store.get(organizer, expired.id))?.state, 'expired');
      assert.equal((await store.findByRequest(organizer, 'soon-expired'))?.state, 'expired');
      assert.equal(await store.view(guest, expired.token), null);
      assert.equal(await store.vote(guest, expired.token, 0, receivedAt), null);
      await store.purge();
      assert.ok(await store.get(organizer, expired.id));
      await pool.query("UPDATE meeting_coordination SET expires_at = statement_timestamp() - interval '8 days' WHERE id = $1", [expired.id]);
      await store.purge();
      assert.equal(await store.get(organizer, expired.id), null);

      const ownerSubject = privacySubject(key, 'telegram', organizer.accountId, organizer.senderId);
      await deleteMeetingCoordination(pool, ownerSubject);
      await pool.query('INSERT INTO telegram_erased_subjects VALUES ($1, statement_timestamp())', [ownerSubject]);
      assert.equal(await store.view(guest, erasedOwner.token), null);
      assert.equal(await store.prepare(organizer, 'erase-owner', request(), receivedAt), null);

      const anotherOrganizer = { ...organizer, senderId: '13' };
      const erasedGuest = await store.prepare(anotherOrganizer, 'erase-guest', request(), receivedAt);
      const unbound = await store.prepare(anotherOrganizer, 'unbound-proposal', request(), receivedAt);
      assert.ok(erasedGuest && unbound);
      await store.vote(guest, erasedGuest.token, 0, receivedAt);
      const guestSubject = privacySubject(key, 'telegram', guest.accountId, guest.senderId);
      await deleteMeetingCoordination(pool, guestSubject);
      await pool.query('INSERT INTO telegram_erased_subjects VALUES ($1, statement_timestamp())', [guestSubject]);
      assert.equal(await store.get(anotherOrganizer, erasedGuest.id), null);
      assert.equal(await store.vote(guest, unbound.token, 0, receivedAt), null);
      assert.ok(await store.view(otherGuest, unbound.token));
    });
  });
}
