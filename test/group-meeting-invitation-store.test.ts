import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import pg from 'pg';
import { deleteGroupMeetings, GroupMeetingStore } from '../src/group-meeting-store.js';
import { privacySubject } from '../src/telegram-privacy.js';

const key = Buffer.alloc(32, 31);
const owner = { accountId: 'group-invitation-qa', senderId: '120' };
const first = { ...owner, senderId: '121' };
const second = { ...owner, senderId: '122' };
const third = { ...owner, senderId: '123' };
const stranger = { ...owner, senderId: '159' };
const etag = '"group-private-etag"';
const firstEmail = 'one@example.test';
const secondEmail = 'two@example.test';
const testedDatabase = process.env.BRAIN_TEST_DATABASE_URL;

async function isolate(url: string, run: (store: GroupMeetingStore, pool: pg.Pool) => Promise<void>) {
  const schema = `group_meeting_invite_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await pool.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
    for (const migration of ['041_group_meeting.sql', '042_group_meeting_invitation.sql', '042_group_meeting_invitation.sql']) {
      await pool.query(await readFile(new URL(`../../migrations/${migration}`, import.meta.url), 'utf8'));
    }
    await run(new GroupMeetingStore(pool, key), pool);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
}

async function booked(store: GroupMeetingStore, offsetMs = 60_000) {
  const now = Date.now();
  const at = (offset: number) => new Date(now - 60_000 + offset).toISOString();
  const start = now + offsetMs;
  const candidate = await store.prepare(owner, 'invite-fixture', {
    title: 'Invitation rehearsal', timezone: 'Asia/Almaty', calendarBinding: 'bound-google-fixture', size: 3,
    expiresAt: new Date(start), slots: [{ start: new Date(start).toISOString(), end: new Date(start + 900_000).toISOString() }],
  }, at(0));
  assert.ok(candidate);
  const [one, two, three] = candidate.tokens as [string, string, string];
  assert.equal(await store.setInvitationConsent(first, one, firstEmail, at(1)), 'unavailable');
  await Promise.all([store.vote(first, one, [0], at(2)), store.vote(second, two, [0], at(2)), store.vote(third, three, [0], at(2))]);
  assert.equal(await store.setInvitationConsent(first, one, firstEmail, at(3)), 'unavailable');
  const pending = await store.beginBooking(owner, candidate.id, 0, 4, at(4));
  assert.ok(pending);
  assert.equal(await store.setInvitationConsent(first, one, firstEmail, at(5)), 'unavailable');
  const proposal = await store.finishBooking(owner, candidate.id, pending.version, { id: 'exact-booking-id' });
  assert.equal(proposal?.state, 'booked');
  return { id: candidate.id, start, at, one, two, three };
}

if (testedDatabase) {
  test('native group invitation consent is private, monotonic and limited to a bound participant', async () => {
    await isolate(testedDatabase, async (store, pool) => {
      const { at, id, one, two, three } = await booked(store);
      assert.equal(await store.readInvitation(stranger, id), null);
      assert.equal(await store.readInvitation(first, id), null);
      assert.equal(await store.setInvitationConsent(owner, one, firstEmail, at(10)), 'unavailable');
      assert.equal(await store.setInvitationConsent(stranger, one, firstEmail, at(10)), 'unavailable');
      assert.equal(await store.setInvitationConsent(first, two, firstEmail, at(10)), 'unavailable');
      assert.equal(await store.setInvitationConsent({ ...first, accountId: 'different-bot' }, one, firstEmail, at(10)), 'unavailable');
      assert.equal(await store.setInvitationConsent(first, one, 'not an address', at(10)), 'unavailable');
      assert.equal(await store.setInvitationConsent(first, one, ' One@EXAMPLE.TEST ', at(10)), 'saved');
      assert.equal(await store.setInvitationConsent(second, two, firstEmail, at(11)), 'duplicate');
      assert.equal(await store.setInvitationConsent(second, two, secondEmail, at(11)), 'saved');
      assert.equal(await store.setInvitationConsent(third, three, 'Team.Name+calendar@GMAIL.COM', at(11)), 'saved');
      assert.equal(await store.setInvitationConsent(second, two, 'teamname@googlemail.com', at(12)), 'duplicate');
      assert.deepEqual((await store.readInvitation(owner, id))?.recipients, ['One@example.test', secondEmail, 'Team.Name+calendar@gmail.com']);
      assert.equal(await store.setInvitationConsent(third, three, null, at(12)), 'withdrawn');
      assert.equal(await store.setInvitationConsent(third, three, 'older@example.test', at(9)), 'unavailable');
      assert.deepEqual((await store.readInvitation(owner, id))?.recipients, ['One@example.test', secondEmail]);
      const before = (await store.readInvitation(owner, id))?.proposal.version;
      assert.equal(await store.setInvitationConsent(first, one, 'One@example.test', at(30)), 'saved');
      assert.equal(await store.setInvitationConsent(first, one, 'old@example.test', at(20)), 'unavailable');
      assert.equal((await store.readInvitation(owner, id))?.proposal.version, before);
      const view = await store.view(first, one);
      assert.equal(view?.invitationStatus, 'consented');
      assert.equal((await store.view(third, three))?.invitationStatus, undefined);
      assert.equal(JSON.stringify(view).includes('One@example.test'), false);
      assert.equal(JSON.stringify(view).includes(secondEmail), false);
      const { rows: seats } = await pool.query<{ sealed_invite_consent: Buffer }>('SELECT sealed_invite_consent FROM group_meeting_guests');
      assert.equal(seats.length, 3);
      assert.ok(seats.every(({ sealed_invite_consent: consent }) => consent.length > 32
        && !consent.includes(Buffer.from('One@example.test')) && !consent.includes(Buffer.from(secondEmail))));
    });
  });

  test('native group invitation preview is invalidated by changed consent and a claim freezes its exact recipients', async () => {
    await isolate(testedDatabase, async (store, pool) => {
      const { at, id, one, two, three } = await booked(store);
      await store.setInvitationConsent(first, one, firstEmail, at(10));
      await store.setInvitationConsent(second, two, secondEmail, at(10));
      const initial = (await store.readInvitation(owner, id))!;
      assert.equal(await store.prepareInvitation(owner, id, initial.proposal.version, '*'), null);
      const preview = (await store.prepareInvitation(owner, id, initial.proposal.version, etag))!;
      assert.deepEqual(preview.attempt?.recipients, [firstEmail, secondEmail]);
      assert.deepEqual(await store.prepareInvitation(owner, id, preview.proposal.version, etag), preview);
      assert.equal(await store.claimInvitation(stranger, id, preview.attempt!.approvalVersion, at(11)), null);
      assert.equal(await store.finishInvitation(owner, id, preview.attempt!.approvalVersion), null);
      assert.equal(await store.setInvitationConsent(second, two, null, at(12)), 'withdrawn');
      const revised = (await store.readInvitation(owner, id))!;
      assert.equal(revised.attempt, undefined);
      assert.deepEqual(revised.recipients, [firstEmail]);
      assert.equal(await store.claimInvitation(owner, id, preview.attempt!.approvalVersion, at(13)), null);
      const finalPreview = (await store.prepareInvitation(owner, id, revised.proposal.version, etag))!;
      const version = finalPreview.attempt!.approvalVersion;
      const results = await Promise.all([
        store.claimInvitation(owner, id, version, at(14)), store.claimInvitation(owner, id, version, at(14)),
      ]);
      assert.deepEqual(results.map((result) => result?.claimed).sort(), [false, true]);
      assert.ok(results.every((result) => result?.snapshot.attempt?.stage === 'dispatching'));
      assert.equal(await store.setInvitationConsent(first, one, null, at(15)), 'locked');
      assert.equal(await store.setInvitationConsent(third, three, 'late@example.test', at(15)), 'locked');
      assert.equal((await store.view(first, one))?.invitationStatus, 'dispatching');
      assert.equal((await store.view(second, two))?.invitationStatus, 'closed');
      const verified = await store.finishInvitation(owner, id, version);
      assert.equal(verified?.attempt?.stage, 'verified');
      assert.deepEqual(verified?.attempt?.recipients, [firstEmail]);
      assert.equal((await store.view(first, one))?.invitationStatus, 'recorded');
      assert.equal((await store.view(third, three))?.invitationStatus, 'closed');
      assert.deepEqual(await store.finishInvitation(owner, id, version), verified);
      assert.deepEqual(await store.claimInvitation(owner, id, version, at(16)), { snapshot: verified, claimed: false });
      await store.resetInvitation(owner, id, version);
      assert.deepEqual(await store.readInvitation(owner, id), verified);
      const { rows: [saved] } = await pool.query<{ sealed_invitation: Buffer }>('SELECT sealed_invitation FROM group_meetings WHERE id = $1', [id]);
      assert.equal(saved!.sealed_invitation.includes(Buffer.from(firstEmail)), false);
      assert.equal(saved!.sealed_invitation.includes(Buffer.from(etag)), false);
    });
  });

  test('native withdrawal races only one claim and a definitive reset requires fresh approval', async () => {
    await isolate(testedDatabase, async (store, pool) => {
      const { at, id, one, two } = await booked(store);
      await store.setInvitationConsent(first, one, firstEmail, at(10));
      await store.setInvitationConsent(second, two, secondEmail, at(10));
      const original = (await store.readInvitation(owner, id))!;
      const preview = (await store.prepareInvitation(owner, id, original.proposal.version, etag))!;
      const oldVersion = preview.attempt!.approvalVersion;
      const [claim, withdrawal] = await Promise.all([store.claimInvitation(owner, id, oldVersion, at(11)),
        store.setInvitationConsent(first, one, null, at(11))]);
      assert.equal(Boolean(claim?.claimed), withdrawal === 'locked');
      if (claim?.claimed) {
        await store.resetInvitation(owner, id, oldVersion + 1);
        assert.equal((await store.readInvitation(owner, id))?.attempt?.stage, 'dispatching');
        await store.resetInvitation(owner, id, oldVersion);
        assert.equal(await store.setInvitationConsent(first, one, null, at(12)), 'withdrawn');
      }
      assert.equal(await store.claimInvitation(owner, id, oldVersion, at(13)), null);
      const newer = (await store.readInvitation(owner, id))!;
      assert.deepEqual(newer.recipients, [secondEmail]);
      const confirmed = await store.prepareInvitation(owner, id, newer.proposal.version, '"newetag"');
      assert.notEqual(confirmed?.attempt?.approvalVersion, oldVersion);
      await deleteGroupMeetings(pool, privacySubject(key, 'telegram', second.accountId, second.senderId));
      assert.equal(await store.readInvitation(owner, id), null);
      assert.equal(await store.view(first, one), null);
      assert.equal((await pool.query('SELECT 1 FROM group_meeting_guests WHERE meeting_id = $1', [id])).rowCount, 0);
    });
  });

  test('native group invitation stops accepting consent and approval when the exact booked slot starts', async () => {
    await isolate(testedDatabase, async (store) => {
      const { at, id, one, start } = await booked(store, 2500);
      assert.equal(await store.setInvitationConsent(first, one, firstEmail, at(10)), 'saved');
      const ready = (await store.readInvitation(owner, id))!;
      const preview = await store.prepareInvitation(owner, id, ready.proposal.version, etag);
      assert.ok(preview?.attempt);
      await setTimeout(Math.max(0, start - Date.now() + 40));
      assert.equal(await store.claimInvitation(owner, id, preview.attempt.approvalVersion, at(11)), null);
      assert.equal(await store.setInvitationConsent(first, one, null, at(11)), 'unavailable');
      assert.equal(await store.prepareInvitation(owner, id, preview.proposal.version, etag), null);
    });
  });
}
