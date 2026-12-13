import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { deleteMeetingCoordination, MeetingCoordinationStore } from '../src/meeting-coordination-store.js';
import { privacySubject } from '../src/telegram-privacy.js';

const key = Buffer.alloc(32, 27);
const organizer = { accountId: 'invitation-pilot', senderId: '20' };
const guest = { ...organizer, senderId: '21' };
const anotherGuest = { ...guest, senderId: '22' };
const anotherBot = { ...guest, accountId: 'other-bot' };
const email = 'guest@example.test';
const laterEmail = 'new-address@example.test';
const etag = '"google-held-version-123"';
const newEtag = '"google-held-version-456"';
const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
const receivedAt = new Date(Date.now() - 5000).toISOString();
const later = new Date(Date.now() - 1000).toISOString();

async function withStore(run: (
  store: MeetingCoordinationStore, pool: pg.Pool, migrateInvitation: () => Promise<void>,
) => Promise<void>): Promise<void> {
  const schema = `test_meeting_invitation_${randomUUID().replaceAll('-', '')}`;
  const db = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    await pool.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
    const migration = (name: string) => readFile(new URL(`../../migrations/${name}.sql`, import.meta.url), 'utf8');
    await pool.query(await migration('022_meeting_coordination'));
    const additive = await Promise.all(['023_meeting_invitation', '024_meeting_change'].map(migration));
    await run(new MeetingCoordinationStore(pool, key), pool, async () => {
      for (const sql of additive) await pool.query(sql);
    });
  } finally {
    await pool.end();
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.end();
  }
}

async function propose(store: MeetingCoordinationStore, source = 'test-invitation') {
  const now = Date.now();
  const proposal = await store.prepare(organizer, source, {
    title: 'Planning meeting', timezone: 'Asia/Almaty', calendarBinding: 'fixture-primary-calendar',
    slots: [{ start: new Date(now + 3_600_000).toISOString(), end: new Date(now + 5_400_000).toISOString() }],
    expiresAt: new Date(now + 7_200_000),
  }, receivedAt);
  assert.ok(proposal);
  return proposal;
}

async function hold(store: MeetingCoordinationStore, id: string) {
  assert.equal((await store.beginBooking(organizer, id))?.claimed, true);
  const booked = await store.finishBooking(organizer, id, { id: 'fixture-private-hold' });
  assert.ok(booked);
  return booked;
}

async function ready(store: MeetingCoordinationStore) {
  const proposal = await propose(store);
  assert.equal((await store.vote(guest, proposal.token, 0, receivedAt))?.selectedSlot, 0);
  assert.equal(await store.setInvitationAddress(guest, proposal.token, email, receivedAt), 'saved');
  return hold(store, proposal.id);
}

test('native additive migration preserves old rows and scopes consent to a guest who accepted a slot', { skip: !nativeUrl }, async () => {
  await withStore(async (store, pool, migrate) => {
    const legacy = await propose(store, 'old-before-migration');
    const vote = await store.vote(guest, legacy.token, 0, receivedAt);
    const legacyHold = await hold(store, legacy.id);
    await migrate();
    await migrate();
    assert.deepEqual(await store.get(organizer, legacy.id), legacyHold);
    assert.deepEqual(await store.findByRequest(organizer, 'old-before-migration'), legacyHold);
    assert.equal(await store.prepareInvitation(organizer, legacy.id, legacyHold.version, etag), null);
    assert.equal(await store.setInvitationAddress(organizer, legacy.token, email, receivedAt), 'unavailable');
    assert.equal(await store.setInvitationAddress(anotherGuest, legacy.token, email, receivedAt), 'unavailable');
    assert.equal(await store.setInvitationAddress(anotherBot, legacy.token, email, receivedAt), 'unavailable');
    assert.equal(await store.setInvitationAddress(guest, legacy.token, 'incorrect-email', receivedAt), 'unavailable');
    assert.equal(await store.setInvitationAddress(guest, legacy.token, email, later), 'saved');
    const current = await store.get(organizer, legacy.id);
    assert.equal(current?.version, legacyHold.version + 1);
    assert.deepEqual(current?.invitation, { email });
    assert.equal(await store.setInvitationAddress(guest, legacy.token, email, later), 'saved');
    assert.deepEqual(await store.get(organizer, legacy.id), current);
    assert.equal(await store.get(guest, legacy.id), null);
    assert.equal(await store.view(guest, legacy.token), null);
    assert.equal(vote?.selectedSlot, 0);

    const pending = await propose(store, 'guest-still-unbound');
    assert.equal(await store.setInvitationAddress(guest, pending.token, email, receivedAt), 'unavailable');
    const declined = await propose(store, 'guest-passed');
    assert.equal((await store.vote(guest, declined.token, null, receivedAt))?.selectedSlot, null);
    assert.equal(await store.setInvitationAddress(guest, declined.token, email, receivedAt), 'unavailable');
    const cancelled = await propose(store, 'owner-cancelled');
    assert.ok(await store.vote(guest, cancelled.token, 0, receivedAt));
    assert.equal(await store.setInvitationAddress(guest, cancelled.token, email, receivedAt), 'saved');
    assert.deepEqual(await store.view(guest, cancelled.token), {
      title: cancelled.title, timezone: cancelled.timezone, slots: cancelled.slots,
      expiresAt: cancelled.expiresAt, state: 'answered', selectedSlot: 0,
    });
    assert.ok(await store.cancel(organizer, cancelled.id));
    assert.equal(await store.setInvitationAddress(guest, cancelled.token, email, later), 'unavailable');
    const { rows: [raw] } = await pool.query<{ sealed_invitation: Buffer }>('SELECT sealed_invitation FROM meeting_coordination WHERE id = $1', [legacy.id]);
    assert.ok(raw?.sealed_invitation.length);
    assert.equal(raw.sealed_invitation.includes(Buffer.from(email)), false);
  });
});

test('native invitation previews are encrypted, replayable and fenced by consent and Calendar revision', { skip: !nativeUrl }, async () => {
  await withStore(async (store, pool, migrate) => {
    await migrate();
    const booked = await ready(store);
    assert.equal(await store.prepareInvitation(guest, booked.id, booked.version, etag), null);
    assert.equal(await store.prepareInvitation(organizer, booked.id, booked.version, '*'), null);
    assert.equal(await store.prepareInvitation(organizer, booked.id, booked.version, `${etag},${newEtag}`), null);
    const [preview, replay] = await Promise.all([
      store.prepareInvitation(organizer, booked.id, booked.version, etag),
      store.prepareInvitation(organizer, booked.id, booked.version, etag),
    ]);
    const approved = preview?.invitation?.attempt;
    assert.ok(preview && approved);
    assert.deepEqual(preview, replay);
    assert.deepEqual(approved, { id: approved.id, approvalVersion: booked.version + 1, stage: 'preview', etag });
    assert.deepEqual(await store.prepareInvitation(organizer, booked.id, preview.version, etag), preview);
    assert.equal(await store.finishInvitation(organizer, booked.id, approved.approvalVersion), null);
    const { rows: [raw] } = await pool.query<{ sealed_invitation: Buffer }>('SELECT sealed_invitation FROM meeting_coordination WHERE id = $1', [booked.id]);
    assert.ok(raw?.sealed_invitation.length);
    for (const secret of [email, etag, approved.id, 'preview', receivedAt]) {
      assert.equal(raw.sealed_invitation.includes(Buffer.from(secret)), false);
    }

    const revised = await store.prepareInvitation(organizer, booked.id, preview.version, newEtag);
    const newAttempt = revised?.invitation?.attempt;
    assert.ok(revised && newAttempt);
    assert.notEqual(newAttempt.id, approved.id);
    assert.equal(await store.claimInvitation(organizer, booked.id, approved.approvalVersion), null);
    assert.equal(await store.setInvitationAddress(guest, booked.token, laterEmail, later), 'saved');
    assert.equal(await store.setInvitationAddress(guest, booked.token, email, receivedAt), 'unavailable');
    assert.equal(await store.claimInvitation(organizer, booked.id, newAttempt.approvalVersion), null);
    assert.equal(await store.prepareInvitation(organizer, booked.id, revised.version, newEtag), null);
    const changed = await store.get(organizer, booked.id);
    assert.ok(changed);
    assert.deepEqual(changed.invitation, { email: laterEmail });
    const fresh = await store.prepareInvitation(organizer, booked.id, changed.version, newEtag);
    assert.equal(fresh?.invitation?.email, laterEmail);
    assert.notEqual(fresh?.invitation?.attempt?.id, newAttempt.id);
  });
});

test('native invitation has one dispatch claimant and a durable proof after expiry', { skip: !nativeUrl }, async () => {
  await withStore(async (store, pool, migrate) => {
    await migrate();
    const booked = await ready(store);
    const preview = await store.prepareInvitation(organizer, booked.id, booked.version, etag);
    const approved = preview?.invitation?.attempt;
    assert.ok(approved);
    const { approvalVersion } = approved;
    assert.equal(await store.claimInvitation(anotherGuest, booked.id, approvalVersion), null);
    const claims = await Promise.all(Array.from({ length: 4 }, () => store.claimInvitation(organizer, booked.id, approvalVersion)));
    assert.equal(claims.filter((claim) => claim?.claimed).length, 1);
    assert.ok(claims.every((claim) => claim?.proposal.version === approvalVersion + 1
      && claim.proposal.invitation?.attempt?.stage === 'dispatching'));
    assert.equal(await store.setInvitationAddress(guest, booked.token, null, later), 'locked');
    assert.equal(await store.setInvitationAddress(guest, booked.token, laterEmail, later), 'locked');
    await store.resetInvitation(organizer, booked.id, approvalVersion - 1);
    await pool.query("UPDATE meeting_coordination SET expires_at = statement_timestamp() - interval '1 second' WHERE id = $1", [booked.id]);
    assert.equal((await store.claimInvitation(organizer, booked.id, approvalVersion))?.claimed, false);
    assert.equal(await store.finishInvitation(guest, booked.id, approvalVersion), null);
    const receipt = await store.finishInvitation(organizer, booked.id, approvalVersion);
    assert.ok(receipt);
    assert.equal(receipt.version, approvalVersion + 2);
    assert.deepEqual(receipt.invitation?.attempt, { ...approved, stage: 'verified' });
    assert.deepEqual(await store.finishInvitation(organizer, booked.id, approvalVersion), receipt);
    await store.resetInvitation(organizer, booked.id, approvalVersion);
    assert.deepEqual(await store.claimInvitation(organizer, booked.id, approvalVersion), { proposal: receipt, claimed: false });
  });
});

test('native invitation resets and withdrawals invalidate approval and erasure clears consent', { skip: !nativeUrl }, async () => {
  await withStore(async (store, pool, migrate) => {
    await migrate();
    const booked = await ready(store);
    const preview = await store.prepareInvitation(organizer, booked.id, booked.version, etag);
    const approved = preview?.invitation?.attempt;
    assert.ok(approved);
    assert.equal((await store.claimInvitation(organizer, booked.id, approved.approvalVersion))?.claimed, true);
    await store.resetInvitation(guest, booked.id, approved.approvalVersion);
    assert.equal((await store.get(organizer, booked.id))?.invitation?.attempt?.stage, 'dispatching');
    await store.resetInvitation(organizer, booked.id, approved.approvalVersion);
    const reset = await store.get(organizer, booked.id);
    assert.ok(reset);
    assert.deepEqual(reset.invitation, { email });
    assert.equal(await store.claimInvitation(organizer, booked.id, approved.approvalVersion), null);
    const fresh = await store.prepareInvitation(organizer, booked.id, reset.version, etag);
    assert.ok(fresh?.invitation?.attempt);
    assert.notEqual(fresh.invitation.attempt.id, approved.id);

    assert.equal(await store.setInvitationAddress(guest, booked.token, null, later), 'withdrawn');
    assert.equal(await store.claimInvitation(organizer, booked.id, fresh.invitation.attempt.approvalVersion), null);
    const withdrawn = await store.get(organizer, booked.id);
    assert.ok(withdrawn);
    assert.equal(withdrawn.invitation, undefined);
    assert.equal(await store.prepareInvitation(organizer, booked.id, withdrawn.version, etag), null);
    assert.equal(await store.setInvitationAddress(guest, booked.token, null, later), 'withdrawn');
    assert.equal(await store.setInvitationAddress(guest, booked.token, email, new Date().toISOString()), 'unavailable');
    assert.deepEqual(await store.get(organizer, booked.id), withdrawn);

    const subject = privacySubject(key, 'telegram', guest.accountId, guest.senderId);
    await deleteMeetingCoordination(pool, subject);
    await pool.query('INSERT INTO telegram_erased_subjects VALUES ($1, statement_timestamp())', [subject]);
    assert.equal(await store.get(organizer, booked.id), null);
    const another = await propose(store, 'after-guest-erasure');
    assert.equal(await store.vote(guest, another.token, 0, receivedAt), null);
    assert.ok(await store.vote(guest, another.token, 0, new Date(Date.now() + 1000).toISOString()));
    assert.equal(await store.setInvitationAddress(guest, another.token, email, receivedAt), 'unavailable');
  });
});

test('native concurrent withdrawal and approval produce one consistent outcome', { skip: !nativeUrl }, async () => {
  await withStore(async (store, _pool, migrate) => {
    await migrate();
    const booked = await ready(store);
    const preview = await store.prepareInvitation(organizer, booked.id, booked.version, etag);
    const approved = preview?.invitation?.attempt;
    assert.ok(approved);
    const [withdrawal, claim] = await Promise.all([
      store.setInvitationAddress(guest, booked.token, null, later),
      store.claimInvitation(organizer, booked.id, approved.approvalVersion),
    ]);
    if (withdrawal === 'withdrawn') {
      assert.equal(claim, null);
      assert.equal((await store.get(organizer, booked.id))?.invitation, undefined);
    } else {
      assert.equal(withdrawal, 'locked');
      assert.equal(claim?.claimed, true);
      assert.equal((await store.get(organizer, booked.id))?.invitation?.attempt?.stage, 'dispatching');
    }
  });
});

test('native invitation rejects an expired approval even when the hold remains live', { skip: !nativeUrl }, async () => {
  await withStore(async (store, pool, migrate) => {
    await migrate();
    const booked = await ready(store);
    await pool.query("UPDATE meeting_coordination SET expires_at = statement_timestamp() + interval '1 second' WHERE id = $1", [booked.id]);
    const preview = await store.prepareInvitation(organizer, booked.id, booked.version, etag);
    const approved = preview?.invitation?.attempt;
    assert.ok(preview && approved);
    await pool.query('UPDATE meeting_coordination SET expires_at = $2 WHERE id = $1', [booked.id, booked.expiresAt]);
    await pool.query('SELECT pg_sleep(1)');
    assert.equal(await store.claimInvitation(organizer, booked.id, approved.approvalVersion), null);
    const fresh = await store.prepareInvitation(organizer, booked.id, preview.version, etag);
    assert.ok(fresh?.invitation?.attempt);
    assert.notEqual(fresh.invitation.attempt.id, approved.id);
    assert.equal((await store.claimInvitation(organizer, booked.id, fresh.invitation.attempt.approvalVersion))?.claimed, true);
  });
});
