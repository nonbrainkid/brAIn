import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { deleteMeetingCoordination, MeetingCoordinationStore, type MeetingGuestStatus } from '../src/meeting-coordination-store.js';
import { privacySubject } from '../src/telegram-privacy.js';

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
const key = Buffer.alloc(32, 67);
const owner = { accountId: 'guest-status-fixture', senderId: '101' };
const guest = { ...owner, senderId: '202' };
const title = 'Project check-in';
const timezone = 'Asia/Almaty';
const hour = 3_600_000;
const etag = '"calendar-fixture-revision"';

async function withStore(run: (store: MeetingCoordinationStore, pool: pg.Pool) => Promise<void>) {
  const schema = `test_meeting_guest_status_${randomUUID().replaceAll('-', '')}`;
  const db = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    await pool.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
    for (const name of ['022_meeting_coordination', '023_meeting_invitation', '024_meeting_change']) {
      await pool.query(await readFile(new URL(`../../migrations/${name}.sql`, import.meta.url), 'utf8'));
    }
    await run(new MeetingCoordinationStore(pool, key), pool);
  } finally {
    await pool.end();
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.end();
  }
}

function slot(start: number) {
  return { start: new Date(start).toISOString(), end: new Date(start + hour).toISOString() };
}

async function propose(store: MeetingCoordinationStore) {
  const now = Date.now();
  const first = slot(now + 3 * hour);
  const proposal = await store.prepare(owner, randomUUID(), {
    title, timezone, calendarBinding: 'private-calendar-binding', slots: [first, slot(now + 5 * hour)],
    expiresAt: new Date(now + hour),
  }, new Date(now).toISOString());
  assert.ok(proposal);
  return { ...proposal, first };
}

function expectStatus(state: MeetingGuestStatus['state'], verifiedSlot?: MeetingGuestStatus['slot']): MeetingGuestStatus {
  return { title, timezone, state, ...(verifiedSlot ? { slot: verifiedSlot } : {}) };
}

test('native guest status follows verified lifecycle and exposes only the last verified slot', { skip: !nativeUrl }, async () => {
  await withStore(async (store, pool) => {
    const { id, token, first } = await propose(store);
    const status = () => store.guestStatus(guest, token);
    const receivedAt = new Date().toISOString();
    assert.equal(await status(), null);
    assert.equal((await store.vote(guest, token, 0, receivedAt))?.selectedSlot, 0);
    assert.equal(await status(), null);
    assert.equal((await store.beginBooking(owner, id))?.claimed, true);
    assert.deepEqual(await status(), expectStatus('reservation-pending'));

    const booking = await store.finishBooking(owner, id, { id: 'private-hold-id', url: 'https://calendar.example.test/private' });
    assert.ok(booking);
    assert.deepEqual(await status(), expectStatus('reserved', first));
    assert.equal(await store.view(guest, token), null);
    assert.equal(await store.vote(guest, token, 0, receivedAt), null);
    assert.equal(await store.guestStatus(owner, token), null);
    assert.equal(await store.guestStatus({ ...guest, senderId: '303' }, token), null);
    assert.equal(await store.guestStatus({ ...guest, accountId: 'other-bot' }, token), null);
    assert.equal(await store.guestStatus(guest, 'invalid'), null);

    assert.equal(await store.setInvitationAddress(guest, token, 'guest@example.test', receivedAt), 'saved');
    const current = await store.get(owner, id);
    assert.ok(current);
    const invite = (await store.prepareInvitation(owner, id, current.version, etag))?.invitation?.attempt?.approvalVersion;
    assert.ok(invite);
    assert.deepEqual(await status(), expectStatus('reserved', first));
    assert.equal((await store.claimInvitation(owner, id, invite))?.claimed, true);
    assert.deepEqual(await status(), expectStatus('invitation-pending', first));
    const invited = await store.finishInvitation(owner, id, invite);
    assert.ok(invited);
    assert.deepEqual(await status(), expectStatus('invitation-recorded', first));

    await pool.query("UPDATE meeting_coordination SET expires_at = statement_timestamp() - interval '8 days' WHERE id = $1", [id]);
    await store.purge();
    assert.deepEqual(await status(), expectStatus('invitation-recorded', first));
    assert.equal(await store.setInvitationAddress(guest, token, null, receivedAt), 'unavailable');

    const movedSlot = slot(Date.now() + 7 * hour);
    const move = (await store.prepareMeetingChange(owner, id, invited.version, etag, { kind: 'move', ...movedSlot }))
      ?.meetingChange?.attempt?.approvalVersion;
    assert.ok(move);
    assert.deepEqual(await status(), expectStatus('invitation-recorded', first));
    assert.equal((await store.claimMeetingChange(owner, id, move))?.claimed, true);
    assert.deepEqual(await status(), expectStatus('change-pending', first));
    const moved = await store.finishMeetingChange(owner, id, move);
    assert.ok(moved);
    const beforeRead = await store.get(owner, id);
    assert.deepEqual(await status(), expectStatus('moved', movedSlot));
    assert.deepEqual(await status(), expectStatus('moved', movedSlot));
    assert.deepEqual(await store.get(owner, id), beforeRead);

    const cancel = (await store.prepareMeetingChange(owner, id, moved.version, etag, { kind: 'cancel' }))
      ?.meetingChange?.attempt?.approvalVersion;
    assert.ok(cancel);
    assert.equal((await store.claimMeetingChange(owner, id, cancel))?.claimed, true);
    assert.deepEqual(await status(), expectStatus('change-pending', movedSlot));
    assert.ok(await store.finishMeetingChange(owner, id, cancel));
    assert.deepEqual(await status(), expectStatus('meeting-cancelled'));

    await deleteMeetingCoordination(pool, privacySubject(key, 'telegram', guest.accountId, guest.senderId));
    assert.equal(await status(), null);
    assert.equal(await store.get(owner, id), null);
  });
});

test('native guest status reveals expired or cancelled proposals only to a bound participant and within retention', { skip: !nativeUrl }, async () => {
  await withStore(async (store, pool) => {
    const receivedAt = new Date().toISOString();
    const unbound = await propose(store);
    assert.ok(await store.cancel(owner, unbound.id));
    assert.equal(await store.guestStatus(guest, unbound.token), null);

    const cancelled = await propose(store);
    assert.ok(await store.vote(guest, cancelled.token, null, receivedAt));
    assert.ok(await store.cancel(owner, cancelled.id));
    assert.deepEqual(await store.guestStatus(guest, cancelled.token), expectStatus('proposal-cancelled'));
    assert.equal(await store.guestStatus({ ...guest, senderId: '303' }, cancelled.token), null);

    const expired = await propose(store);
    assert.ok(await store.vote(guest, expired.token, 0, receivedAt));
    await pool.query("UPDATE meeting_coordination SET expires_at = statement_timestamp() - interval '1 second' WHERE id = $1", [expired.id]);
    assert.equal(await store.view(guest, expired.token), null);
    assert.deepEqual(await store.guestStatus(guest, expired.token), expectStatus('proposal-expired'));

    await pool.query("UPDATE meeting_coordination SET expires_at = statement_timestamp() - interval '8 days' WHERE id = $1", [expired.id]);
    assert.equal(await store.guestStatus(guest, expired.token), null);
    assert.ok(await store.get(owner, expired.id));
    await store.purge();
    assert.equal(await store.get(owner, expired.id), null);
  });
});
