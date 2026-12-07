import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { deleteMeetingCoordination, MeetingCoordinationStore, type MeetingChange } from '../src/meeting-coordination-store.js';
import { privacySubject } from '../src/telegram-privacy.js';

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
const key = Buffer.alloc(32, 38);
const owner = { accountId: 'change-test-bot', senderId: '31' };
const guest = { ...owner, senderId: '32' };
const anotherBot = { ...owner, accountId: 'other-bot' };
const email = 'guest-change@example.test';
const etag = '"calendar-change-etag"';
const revisedEtag = '"calendar-revised-etag"';
const cancel = { kind: 'cancel' } as const;
const hour = 3_600_000;
const day = 24 * hour;

async function withStore(run: (store: MeetingCoordinationStore, pool: pg.Pool, migrate: () => Promise<void>) => Promise<void>) {
  const schema = `test_meeting_change_${randomUUID().replaceAll('-', '')}`;
  const db = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    await pool.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
    const migration = (name: string) => readFile(new URL(`../../migrations/${name}.sql`, import.meta.url), 'utf8');
    for (const name of ['022_meeting_coordination', '023_meeting_invitation']) await pool.query(await migration(name));
    const additive = await migration('024_meeting_change');
    await run(new MeetingCoordinationStore(pool, key), pool, async () => { await pool.query(additive); });
  } finally {
    await pool.end();
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.end();
  }
}

function slot(start: number, duration = hour) {
  return { start: new Date(start).toISOString(), end: new Date(start + duration).toISOString() };
}

function move(offset: number): MeetingChange {
  return { kind: 'move', ...slot(Date.now() + offset) };
}

async function book(store: MeetingCoordinationStore, firstStart = Date.now() + 3 * hour) {
  const receivedAt = new Date().toISOString();
  const firstSlot = slot(firstStart);
  const prepared = await store.prepare(owner, randomUUID(), {
    title: 'Project check-in', timezone: 'Asia/Almaty', calendarBinding: 'fixture-calendar',
    slots: [firstSlot], expiresAt: new Date(Date.now() + hour),
  }, receivedAt);
  assert.ok(prepared);
  assert.equal((await store.vote(guest, prepared.token, 0, receivedAt))?.selectedSlot, 0);
  assert.equal(await store.setInvitationAddress(guest, prepared.token, email, receivedAt), 'saved');
  assert.equal((await store.beginBooking(owner, prepared.id))?.claimed, true);
  const booked = await store.finishBooking(owner, prepared.id, { id: 'same-calendar-hold' });
  assert.ok(booked);
  return booked;
}

async function invite(store: MeetingCoordinationStore, startsAt?: number) {
  const booked = await book(store, startsAt);
  const preview = await store.prepareInvitation(owner, booked.id, booked.version, etag);
  const approval = preview?.invitation?.attempt?.approvalVersion;
  assert.ok(approval);
  assert.equal((await store.claimInvitation(owner, booked.id, approval))?.claimed, true);
  const invited = await store.finishInvitation(owner, booked.id, approval);
  assert.ok(invited);
  return invited;
}

test('native migration preserves earlier proposals and backfills legacy invitation retention once', { skip: !nativeUrl }, async () => {
  await withStore(async (store, pool, migrate) => {
    const heldBefore024 = await book(store);
    const preview = await store.prepareInvitation(owner, heldBefore024.id, heldBefore024.version, etag);
    const approval = preview?.invitation?.attempt?.approvalVersion;
    assert.ok(approval);
    assert.equal((await store.claimInvitation(owner, heldBefore024.id, approval))?.claimed, true);
    const oldDispatch = await store.get(owner, heldBefore024.id);
    await migrate();
    assert.deepEqual(await store.get(owner, heldBefore024.id), oldDispatch);
    assert.ok(await store.finishInvitation(owner, heldBefore024.id, approval));

    // Simulate a verified invitation written by the pre-journal release.
    await pool.query('ALTER TABLE meeting_coordination DROP COLUMN sealed_meeting_change, DROP COLUMN meeting_change_retain_until');
    const legacyInvite = await store.get(owner, heldBefore024.id);
    assert.equal(legacyInvite?.invitation?.attempt?.stage, 'verified');
    await migrate();
    const laterHold = await book(store);
    await migrate();
    assert.deepEqual(await store.get(owner, heldBefore024.id), legacyInvite);
    const { rows } = await pool.query<{ id: string; retained: boolean }>(`
      SELECT id, meeting_change_retain_until IS NOT NULL AS retained FROM meeting_coordination WHERE id = ANY($1)
    `, [[heldBefore024.id, laterHold.id]]);
    assert.equal(rows.find((row) => row.id === heldBefore024.id)?.retained, true);
    assert.equal(rows.find((row) => row.id === laterHold.id)?.retained, false);
    assert.equal(await store.prepareMeetingChange(owner, laterHold.id, laterHold.version, etag, cancel), null);
    assert.equal((await store.prepareMeetingChange(owner, heldBefore024.id, legacyInvite!.version, revisedEtag, cancel))?.meetingChange?.attempt?.stage, 'preview');
  });
});

test('native change previews bind organizer, Calendar revision, latest endpoints and approval version', { skip: !nativeUrl }, async () => {
  await withStore(async (store, pool, migrate) => {
    await migrate();
    const invited = await invite(store);
    const change = { kind: 'move', ...slot(Date.now() + 14 * day) } as const;
    assert.equal(await store.prepareMeetingChange(guest, invited.id, invited.version, etag, change), null);
    assert.equal(await store.prepareMeetingChange(anotherBot, invited.id, invited.version, etag, change), null);
    assert.equal(await store.prepareMeetingChange(owner, invited.id, invited.version, '*', change), null);
    assert.equal(await store.prepareMeetingChange(owner, invited.id, invited.version, etag,
      { kind: 'move', ...invited.slots[0]! }), null);
    assert.equal(await store.prepareMeetingChange(owner, invited.id, invited.version, etag,
      { kind: 'move', ...slot(Date.now() + hour, 2 * hour) }), null);
    assert.equal(await store.prepareMeetingChange(owner, invited.id, invited.version, etag, move(-hour)), null);
    assert.equal(await store.prepareMeetingChange(owner, invited.id, invited.version, etag, move(17 * day)), null);

    const [preview, replay] = await Promise.all([
      store.prepareMeetingChange(owner, invited.id, invited.version, etag, change),
      store.prepareMeetingChange(owner, invited.id, invited.version, etag, change),
    ]);
    const attempt = preview?.meetingChange?.attempt;
    assert.ok(preview && attempt);
    assert.deepEqual(preview, replay);
    assert.deepEqual(attempt, { id: attempt.id, change, from: invited.slots[0], etag, stage: 'preview', approvalVersion: preview.version });
    assert.equal(await store.finishMeetingChange(owner, invited.id, attempt.approvalVersion), null);
    const { rows: [storage] } = await pool.query<{ sealed_meeting_change: Buffer }>(
      'SELECT sealed_meeting_change FROM meeting_coordination WHERE id = $1', [invited.id]);
    assert.ok(storage?.sealed_meeting_change.length);
    for (const secret of [etag, attempt.id, attempt.from.start, change.start, change.end]) {
      assert.equal(storage.sealed_meeting_change.includes(Buffer.from(secret)), false);
    }
    const revised = await store.prepareMeetingChange(owner, invited.id, preview.version, revisedEtag, change);
    assert.ok(revised?.meetingChange?.attempt);
    assert.notEqual(revised.meetingChange.attempt.id, attempt.id);
    assert.equal(await store.claimMeetingChange(owner, invited.id, attempt.approvalVersion), null);
    assert.equal(await store.prepareMeetingChange(owner, invited.id, preview.version, etag, cancel), null);
  });
});

test('native claim dispatches once and later moves and cancellation use the verified latest slot', { skip: !nativeUrl }, async () => {
  await withStore(async (store, _pool, migrate) => {
    await migrate();
    const invited = await invite(store);
    const change = { kind: 'move', ...slot(Date.now() + 4 * hour) } as const;
    const preview = await store.prepareMeetingChange(owner, invited.id, invited.version, etag, change);
    const first = preview?.meetingChange?.attempt;
    assert.ok(first);
    const approval = first.approvalVersion;
    assert.equal(await store.claimMeetingChange(guest, invited.id, approval), null);
    const claims = await Promise.all(Array.from({ length: 4 }, () => store.claimMeetingChange(owner, invited.id, approval)));
    assert.equal(claims.filter((claim) => claim?.claimed).length, 1);
    assert.ok(claims.every((claim) => claim?.proposal.meetingChange?.attempt?.stage === 'dispatching'));
    const dispatch = await store.get(owner, invited.id);
    assert.ok(dispatch);
    assert.equal(await store.prepareMeetingChange(owner, invited.id, dispatch.version, revisedEtag, cancel), null);
    const moved = await store.finishMeetingChange(owner, invited.id, approval);
    assert.ok(moved);
    const firstSlot = { start: change.start, end: change.end };
    assert.deepEqual(moved.meetingChange?.current, firstSlot);
    assert.deepEqual(moved.slots, invited.slots);
    assert.deepEqual(moved.booking, invited.booking);
    assert.deepEqual(moved.invitation, invited.invitation);
    assert.equal(moved.selectedSlot, invited.selectedSlot);
    assert.deepEqual(await store.finishMeetingChange(owner, invited.id, approval), moved);

    const nextChange = { kind: 'move', ...slot(Date.now() + 5 * hour) } as const;
    const next = await store.prepareMeetingChange(owner, invited.id, moved.version, revisedEtag, nextChange);
    assert.ok(next?.meetingChange?.attempt);
    assert.deepEqual(next.meetingChange.attempt.from, firstSlot);
    assert.equal(await store.claimMeetingChange(owner, invited.id, approval), null);
    const nextApproval = next.meetingChange.attempt.approvalVersion;
    assert.equal((await store.claimMeetingChange(owner, invited.id, nextApproval))?.claimed, true);
    const movedAgain = await store.finishMeetingChange(owner, invited.id, nextApproval);
    assert.ok(movedAgain);
    const cancellation = await store.prepareMeetingChange(owner, invited.id, movedAgain.version, '"cancel-etag"', cancel);
    assert.ok(cancellation?.meetingChange?.attempt);
    assert.deepEqual(cancellation.meetingChange.attempt.from, { start: nextChange.start, end: nextChange.end });
    const finalApproval = cancellation.meetingChange.attempt.approvalVersion;
    assert.equal((await store.claimMeetingChange(owner, invited.id, finalApproval))?.claimed, true);
    const cancelled = await store.finishMeetingChange(owner, invited.id, finalApproval);
    assert.ok(cancelled);
    assert.deepEqual(cancelled.meetingChange?.current, { cancelled: true });
    assert.equal(await store.prepareMeetingChange(owner, invited.id, cancelled.version, revisedEtag, move(6 * hour)), null);
    assert.deepEqual(await store.claimMeetingChange(owner, invited.id, finalApproval), { proposal: cancelled, claimed: false });
    assert.deepEqual(await store.finishMeetingChange(owner, invited.id, finalApproval), cancelled);
  });
});

test('native reschedule retention survives guest expiry and covers a pending or verified future slot until purge or erasure', { skip: !nativeUrl }, async () => {
  await withStore(async (store, pool, migrate) => {
    await migrate();
    const invited = await invite(store);
    await pool.query("UPDATE meeting_coordination SET expires_at = statement_timestamp() - interval '8 days' WHERE id = $1", [invited.id]);
    await store.purge();
    assert.equal(await store.view(guest, invited.token), null);
    assert.equal(await store.setInvitationAddress(guest, invited.token, email, new Date().toISOString()), 'unavailable');
    const change = { kind: 'move', ...slot(Date.now() + 14 * day) } as const;
    const preview = await store.prepareMeetingChange(owner, invited.id, invited.version, etag, change);
    const approval = preview?.meetingChange?.attempt?.approvalVersion;
    assert.ok(approval);
    assert.equal((await store.claimMeetingChange(owner, invited.id, approval))?.claimed, true);
    await store.purge();
    const { rows: [retention] } = await pool.query<{ meeting_change_retain_until: Date }>(
      'SELECT meeting_change_retain_until FROM meeting_coordination WHERE id = $1', [invited.id]);
    assert.ok(retention && retention.meeting_change_retain_until.getTime() >= Date.parse(change.end) + 7 * day);
    assert.equal(retention.meeting_change_retain_until.getUTCHours(), 0);
    assert.equal((await store.finishMeetingChange(owner, invited.id, approval))?.meetingChange?.attempt?.stage, 'verified');
    await store.purge();
    assert.ok(await store.get(owner, invited.id));
    const subject = privacySubject(key, 'telegram', guest.accountId, guest.senderId);
    await deleteMeetingCoordination(pool, subject);
    assert.equal(await store.get(owner, invited.id), null);
    assert.equal(await store.finishMeetingChange(owner, invited.id, approval), null);

    const archived = await invite(store);
    await pool.query(`
      UPDATE meeting_coordination SET expires_at = statement_timestamp() - interval '8 days',
        meeting_change_retain_until = statement_timestamp() - interval '1 second' WHERE id = $1
    `, [archived.id]);
    assert.equal(await store.prepareMeetingChange(owner, archived.id, archived.version, etag, cancel), null);
    await store.purge();
    assert.equal(await store.get(owner, archived.id), null);
  });
});

test('native change resets allow a fresh approval and separate age limits for dispatch and readback', { skip: !nativeUrl }, async () => {
  await withStore(async (store, pool, migrate) => {
    await migrate();
    const invited = await invite(store);
    const resetPreview = await store.prepareMeetingChange(owner, invited.id, invited.version, etag, cancel);
    const resetApproval = resetPreview?.meetingChange?.attempt?.approvalVersion;
    assert.ok(resetApproval);
    assert.ok((await store.claimMeetingChange(owner, invited.id, resetApproval))?.claimed);
    await store.resetMeetingChange(guest, invited.id, resetApproval);
    await store.resetMeetingChange(owner, invited.id, resetApproval - 1);
    assert.equal((await store.get(owner, invited.id))?.meetingChange?.attempt?.stage, 'dispatching');
    await store.resetMeetingChange(owner, invited.id, resetApproval);
    const reset = await store.get(owner, invited.id);
    assert.ok(reset);
    assert.equal(reset.meetingChange, undefined);
    assert.equal(await store.claimMeetingChange(owner, invited.id, resetApproval), null);

    const verySoon = move(1000);
    const expiredPreview = await store.prepareMeetingChange(owner, invited.id, reset.version, etag, verySoon);
    const other = await invite(store);
    const otherPreview = await store.prepareMeetingChange(owner, other.id, other.version, etag, verySoon);
    assert.ok(expiredPreview?.meetingChange?.attempt && otherPreview?.meetingChange?.attempt);
    const inFlight = otherPreview.meetingChange.attempt.approvalVersion;
    assert.equal((await store.claimMeetingChange(owner, other.id, inFlight))?.claimed, true);
    await pool.query('SELECT pg_sleep(1)');
    assert.equal(await store.claimMeetingChange(owner, invited.id, expiredPreview.meetingChange.attempt.approvalVersion), null);
    assert.equal((await store.claimMeetingChange(owner, other.id, inFlight))?.claimed, false);
    assert.equal((await store.finishMeetingChange(owner, other.id, inFlight))?.meetingChange?.attempt?.stage, 'verified');
    assert.equal(await store.prepareMeetingChange(owner, other.id, otherPreview.version + 2, revisedEtag, cancel), null);
  });
});
