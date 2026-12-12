import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import pg from 'pg';
import { deleteGroupMeetings, GroupMeetingStore } from '../src/group-meeting-store.js';
import { privacySubject } from '../src/telegram-privacy.js';

const key = Buffer.alloc(32, 41);
const owner = { accountId: 'group-calendar-change-qa', senderId: '210' };
const first = { ...owner, senderId: '211' };
const second = { ...owner, senderId: '212' };
const stranger = { ...owner, senderId: '219' };
const invitedEmail = 'guest@example.test';
const durationMs = 900_000;
const dayMs = 86_400_000;
const fixedEtag = '"calendar-change-private-etag"';
const testedDatabase = process.env.BRAIN_TEST_DATABASE_URL;

async function isolate(url: string, run: (store: GroupMeetingStore, pool: pg.Pool) => Promise<void>) {
  const schema = `group_calendar_change_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await pool.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
    for (const migration of ['041_group_meeting.sql', '042_group_meeting_invitation.sql',
      '043_group_meeting_calendar_change.sql', '043_group_meeting_calendar_change.sql']) {
      await pool.query(await readFile(new URL(`../../migrations/${migration}`, import.meta.url), 'utf8'));
    }
    await run(new GroupMeetingStore(pool, key), pool);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
}

function interval(start: number, duration = durationMs) {
  return { start: new Date(start).toISOString(), end: new Date(start + duration).toISOString() };
}

async function booked(store: GroupMeetingStore) {
  const now = Date.now();
  const receivedAt = new Date(now - 60_000).toISOString();
  const original = interval(now + 30 * 60_000);
  const poll = await store.prepare(owner, 'calendar-change-fixture', {
    title: 'Group calendar change', timezone: 'Asia/Almaty', calendarBinding: 'bound-calendar-fixture', size: 2,
    expiresAt: new Date(original.start), slots: [original],
  }, receivedAt);
  assert.ok(poll);
  const [one, two] = poll.tokens as [string, string];
  await Promise.all([store.vote(first, one, [0], receivedAt), store.vote(second, two, [0], receivedAt)]);
  const pending = await store.beginBooking(owner, poll.id, 0, 3, receivedAt);
  assert.ok(pending);
  const proposal = await store.finishBooking(owner, poll.id, pending.version, { id: 'immutable-calendar-hold' });
  assert.equal(proposal?.state, 'booked');
  return { id: poll.id, one, two, original, receivedAt };
}

async function prepareInvitation(store: GroupMeetingStore, group: Awaited<ReturnType<typeof booked>>) {
  assert.equal(await store.setInvitationConsent(first, group.one, invitedEmail, group.receivedAt), 'saved');
  const ready = await store.readInvitation(owner, group.id);
  assert.ok(ready);
  const preview = await store.prepareInvitation(owner, group.id, ready.proposal.version, '"invitation-etag"');
  assert.ok(preview?.attempt);
  const approval = preview.attempt.approvalVersion;
  assert.equal((await store.claimInvitation(owner, group.id, approval, group.receivedAt))?.claimed, true);
  return approval;
}

async function verifiedInvitation(store: GroupMeetingStore) {
  const group = await booked(store);
  const approval = await prepareInvitation(store, group);
  const verified = await store.finishInvitation(owner, group.id, approval);
  assert.equal(verified?.attempt?.stage, 'verified');
  return { ...group, verified };
}

if (testedDatabase) {
  test('native calendar changes require a verified group invitation, owner scope and an eligible interval', async () => {
    await isolate(testedDatabase, async (store) => {
      const group = await booked(store);
      const { id, original, receivedAt } = group;
      const move = { kind: 'move', ...interval(Date.parse(original.start) + 60_000) } as const;
      const before = (await store.readInvitation(owner, id))!;
      assert.equal(await store.prepareCalendarChange(owner, id, before.proposal.version, fixedEtag, move), null);
      const invitationApproval = await prepareInvitation(store, group);
      const pending = (await store.readInvitation(owner, id))!;
      assert.equal(await store.prepareCalendarChange(owner, id, pending.proposal.version, fixedEtag, move), null);
      const verified = (await store.finishInvitation(owner, id, invitationApproval))!;
      const version = verified.proposal.version;
      assert.equal(await store.prepareCalendarChange(first, id, version, fixedEtag, move), null);
      assert.equal(await store.prepareCalendarChange(stranger, id, version, fixedEtag, move), null);
      assert.equal(await store.prepareCalendarChange({ ...owner, accountId: 'other-bot' }, id, version, fixedEtag, move), null);
      assert.equal(await store.prepareCalendarChange(owner, id, version, '*', move), null);
      assert.equal(await store.prepareCalendarChange(owner, id, version, fixedEtag, { kind: 'move', ...original }), null);
      assert.equal(await store.prepareCalendarChange(owner, id, version, fixedEtag,
        { kind: 'move', ...interval(Date.now() + 17 * dayMs) }), null);
      assert.equal(await store.prepareCalendarChange(owner, id, version, fixedEtag,
        { kind: 'move', ...interval(Date.parse(move.start), durationMs + 60_000) }), null);
      const prepared = (await store.prepareCalendarChange(owner, id, version, fixedEtag, move))!;
      const attempt = prepared.proposal.calendarChange?.attempt;
      assert.equal(attempt?.stage, 'preview');
      assert.deepEqual(attempt?.from, original);
      assert.deepEqual(attempt?.change, move);
      assert.equal(await store.claimCalendarChange(first, id, attempt!.approvalVersion, receivedAt), null);
      assert.equal(await store.finishCalendarChange(owner, id, attempt!.approvalVersion), null);
    });
  });

  test('native group move claims once, preserves the verified interval on pending and reset, and extends retention', async () => {
    await isolate(testedDatabase, async (store, pool) => {
      const { id, one, two, original, receivedAt, verified } = await verifiedInvitation(store);
      const version = verified!.proposal.version;
      const moved = interval(Date.parse(original.start) + 2 * dayMs);
      const firstMove = { kind: 'move', ...moved } as const;
      const firstPreview = (await store.prepareCalendarChange(owner, id, version, fixedEtag, firstMove))!;
      const firstVersion = firstPreview.proposal.calendarChange!.attempt!.approvalVersion;
      assert.deepEqual(await store.prepareCalendarChange(owner, id, version, fixedEtag, firstMove), firstPreview);
      const replacement = (await store.prepareCalendarChange(owner, id, firstPreview.proposal.version, '"next-etag"', firstMove))!;
      const replacementVersion = replacement.proposal.calendarChange!.attempt!.approvalVersion;
      assert.equal(await store.claimCalendarChange(owner, id, firstVersion, receivedAt), null);
      const claims = await Promise.all([store.claimCalendarChange(owner, id, replacementVersion, receivedAt),
        store.claimCalendarChange(owner, id, replacementVersion, receivedAt)]);
      assert.deepEqual(claims.map((result) => result?.claimed).sort(), [false, true]);
      const pending = claims[0]!.snapshot;
      assert.equal(await store.prepareCalendarChange(owner, id, pending.proposal.version, '"new-etag"', { kind: 'cancel' }), null);
      for (const [guest, token] of [[first, one], [second, two]] as const) {
        const view = await store.view(guest, token);
        assert.equal(view?.changePending, true);
        assert.equal(view?.currentSlot, undefined);
        assert.deepEqual(view?.slots[view.selectedSlot!], original);
        for (const privateValue of [moved.start, invitedEmail, 'next-etag', 'immutable-calendar-hold']) {
          assert.equal(JSON.stringify(view).includes(privateValue), false);
        }
      }
      const confirmed = (await store.finishCalendarChange(owner, id, replacementVersion))!;
      assert.deepEqual(confirmed.proposal.calendarChange?.current, moved);
      assert.equal(confirmed.proposal.booking?.id, 'immutable-calendar-hold');
      assert.deepEqual(confirmed.attempt?.recipients, [invitedEmail]);
      assert.deepEqual(await store.finishCalendarChange(owner, id, replacementVersion), confirmed);
      assert.deepEqual(await store.claimCalendarChange(owner, id, replacementVersion, receivedAt), { snapshot: confirmed, claimed: false });
      const retained = (await pool.query<{ retain_until: Date }>('SELECT retain_until FROM group_meetings WHERE id = $1', [id])).rows[0]!;
      assert.equal(retained.retain_until.getTime(), Date.parse(moved.end) + 7 * dayMs);
      const encrypted = (await pool.query<{ sealed_calendar_change: Buffer }>(
        'SELECT sealed_calendar_change FROM group_meetings WHERE id = $1', [id])).rows[0]!.sealed_calendar_change;
      assert.equal(encrypted.includes(Buffer.from(moved.start)), false);
      assert.equal(encrypted.includes(Buffer.from('next-etag')), false);

      const movedAgain = interval(Date.parse(moved.start) + 60_000);
      const fresh = (await store.prepareCalendarChange(owner, id, confirmed.proposal.version, '"third-etag"',
        { kind: 'move', ...movedAgain }))!;
      const freshVersion = fresh.proposal.calendarChange!.attempt!.approvalVersion;
      assert.deepEqual(fresh.proposal.calendarChange?.attempt?.from, moved);
      await store.claimCalendarChange(owner, id, freshVersion, receivedAt);
      assert.deepEqual((await store.view(first, one))?.currentSlot, moved);
      assert.equal((await store.view(first, one))?.changePending, true);
      await store.resetCalendarChange(owner, id, replacementVersion);
      assert.equal((await store.readInvitation(owner, id))?.proposal.calendarChange?.attempt?.stage, 'dispatching');
      await store.resetCalendarChange(owner, id, freshVersion);
      assert.equal(await store.claimCalendarChange(owner, id, freshVersion, receivedAt), null);
      assert.deepEqual((await store.view(first, one))?.currentSlot, moved);
      assert.equal((await store.view(first, one))?.changePending, undefined);
    });
  });

  test('native group change approval expires at the proposed start and verified cancellation is terminal', async () => {
    await isolate(testedDatabase, async (store, pool) => {
      const { id, one, two, receivedAt, verified } = await verifiedInvitation(store);
      const timing = interval(Date.now() + 2_000);
      const soon = (await store.prepareCalendarChange(owner, id, verified!.proposal.version, fixedEtag, { kind: 'move', ...timing }))!;
      assert.ok(soon?.proposal.calendarChange?.attempt);
      await setTimeout(Math.max(0, Date.parse(timing.start) - Date.now() + 40));
      assert.equal(await store.claimCalendarChange(owner, id, soon.proposal.calendarChange.attempt.approvalVersion, receivedAt), null);
      const cancellation = (await store.prepareCalendarChange(owner, id, soon.proposal.version, fixedEtag, { kind: 'cancel' }))!;
      const version = cancellation.proposal.calendarChange!.attempt!.approvalVersion;
      assert.equal((await store.claimCalendarChange(owner, id, version, receivedAt))?.claimed, true);
      assert.equal((await store.view(second, two))?.changePending, true);
      assert.equal((await store.view(second, two))?.calendarCancelled, undefined);
      const cancelled = (await store.finishCalendarChange(owner, id, version))!;
      assert.deepEqual(cancelled.proposal.calendarChange?.current, { cancelled: true });
      assert.equal((await store.view(first, one))?.calendarCancelled, true);
      assert.equal((await store.view(second, two))?.changePending, undefined);
      assert.equal(await store.prepareCalendarChange(owner, id, cancelled.proposal.version, fixedEtag, { kind: 'cancel' }), null);
      assert.deepEqual(await store.claimCalendarChange(owner, id, version, receivedAt), { snapshot: cancelled, claimed: false });
      await store.resetCalendarChange(owner, id, version);
      assert.deepEqual(await store.readInvitation(owner, id), cancelled);
      await deleteGroupMeetings(pool, privacySubject(key, 'telegram', second.accountId, second.senderId));
      assert.equal(await store.readInvitation(owner, id), null);
      assert.equal(await store.view(first, one), null);
    });
  });
}
