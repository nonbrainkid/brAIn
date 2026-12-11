import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { EventBookingIssueAlerts } from '../src/event-booking-issue-alerts.js';
import type { EventBooking } from '../src/event-booking-store.js';
import { TelegramBotApiError } from '../src/telegram.js';
import { privacySubject } from '../src/telegram-privacy.js';

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
const key = Buffer.alloc(32, 60);
const owner = { accountId: 'booking-issue-alert-fixture', senderId: '550061' };
const supplierId = '550062';
const unrelatedChat = { ...owner, senderId: '550063' };
const foreignAccount = { ...owner, accountId: 'another-bot' };
const allow = async () => true;
const rejectUnexpected = async () => { assert.fail('Telegram must not be called'); };
const sensitiveTitle = 'Private school activity';
const sensitiveReport = 'Contact the venue manager at their private number.';

type Fixture = {
  pool: pg.Pool;
  booking: EventBooking;
  issueId: string;
  consentId: string;
  row: (id?: string) => Promise<{ state: string; attempts: number; message_id: string | null; next_attempt_at: Date | null }>;
};

async function withAlert(run: (fixture: Fixture) => Promise<void>) {
  const schema = `test_issue_alert_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
  const now = new Date().toISOString();
  const id = randomUUID();
  const consentId = randomUUID();
  const issueId = randomUUID();
  const booking: EventBooking = { id, briefId: randomUUID(), briefVersion: 1, contactId: randomUUID(), recipientId: supplierId,
    supplierName: 'Private supplier name', quoteId: randomUUID(), eventTitle: sensitiveTitle, city: 'Almaty', timezone: 'Asia/Almaty',
    start: now, end: now, termsText: 'Private booking terms', calendarBinding: 'fixture-calendar', amountMinor: 54_000,
    scopeKey: 'a'.repeat(64), expiresAt: new Date(), ownerId: owner.senderId, state: 'confirmed', calendarState: 'verified',
    ready: true, delivered: false, complete: false,
    issues: [{ id: issueId, text: sensitiveReport, reportedBy: 'supplier', reportedAt: now }] };
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await pool.query(`CREATE TABLE event_bookings (
      id uuid PRIMARY KEY, owner_subject_key text NOT NULL, state text NOT NULL, retained_until timestamptz NOT NULL
    )`);
    await pool.query(await readFile(new URL('../../migrations/044_event_booking_issue_alerts.sql', import.meta.url), 'utf8'));
    await pool.query(`INSERT INTO event_bookings VALUES ($1, $2, 'confirmed', statement_timestamp() + interval '4 days')`,
      [id, privacySubject(key, 'telegram', owner.accountId, owner.senderId)]);
    await pool.query('INSERT INTO event_booking_issue_alert_preferences VALUES ($1, $2, true)', [id, consentId]);
    await pool.query('INSERT INTO event_booking_issue_alerts (booking_id, issue_id, consent_id) VALUES ($1, $2, $3)',
      [id, issueId, consentId]);
    await run({ pool, booking, issueId, consentId, row: async (which = issueId) =>
      (await pool.query('SELECT state, attempts, message_id, next_attempt_at FROM event_booking_issue_alerts WHERE booking_id = $1 AND issue_id = $2',
        [id, which])).rows[0] });
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
}

test('issue alert claims once and sends only a private report command to the opted-in owner', { skip: !nativeUrl }, async () => {
  await withAlert(async ({ pool, booking, issueId, row }) => {
    let reads = 0;
    const requests: { chatId: string; text: string }[] = [];
    const dispatch = new EventBookingIssueAlerts(pool, key, { get: async (identity, id) => {
      reads += 1;
      assert.deepEqual(identity, owner);
      assert.equal(id, booking.id);
      return booking;
    } });
    const delivery = { canSend: allow, send: async (chatId: string, text: string) => {
      requests.push({ chatId, text });
      return { messageId: 51 };
    } };
    await dispatch.dispatch({ ...owner, senderId: supplierId }, delivery);
    await dispatch.dispatch(unrelatedChat, delivery);
    await dispatch.dispatch(foreignAccount, delivery);
    assert.equal(reads, 0);
    await Promise.all(Array.from({ length: 8 }, () => dispatch.dispatch(owner, delivery)));
    await dispatch.dispatch(owner, delivery);
    assert.equal(reads, 1);
    assert.deepEqual(requests, [{ chatId: owner.senderId,
      text: `Your supplier reported an issue with the booking.\n/event_issue_view ${booking.id} ${issueId}` }]);
    assert.deepEqual(await row(), { state: 'sent', attempts: 1, message_id: '51', next_attempt_at: null });
  });
});

test('issue alert checks the consent generation again after reading the booking', { skip: !nativeUrl }, async () => {
  await withAlert(async ({ pool, booking, row }) => {
    const dispatch = new EventBookingIssueAlerts(pool, key, { get: async () => {
      await pool.query('UPDATE event_booking_issue_alert_preferences SET enabled = false WHERE booking_id = $1', [booking.id]);
      await pool.query('UPDATE event_booking_issue_alert_preferences SET enabled = true, consent_id = $2 WHERE booking_id = $1',
        [booking.id, randomUUID()]);
      return booking;
    } });
    await dispatch.dispatch(owner, { canSend: allow, send: rejectUnexpected });
    await dispatch.dispatch(owner, { canSend: allow, send: rejectUnexpected });
    assert.deepEqual(await row(), { state: 'suppressed', attempts: 1, message_id: null, next_attempt_at: null });
  });
});

test('issue alert releases a claim before dispatch if the booking changed, then withholds the resolved issue', { skip: !nativeUrl }, async () => {
  await withAlert(async ({ pool, booking, row }) => {
    let reads = 0;
    const dispatch = new EventBookingIssueAlerts(pool, key, { get: async () => {
      if (++reads === 1) {
        await pool.query('UPDATE event_bookings SET retained_until = retained_until + interval \'1 hour\' WHERE id = $1', [booking.id]);
        return booking;
      }
      return { ...booking, issues: booking.issues?.map((issue) => ({ ...issue, resolvedAt: new Date().toISOString() })) };
    } });
    await dispatch.dispatch(owner, { canSend: allow, send: rejectUnexpected });
    assert.equal((await row()).state, 'pending');
    assert.equal((await row()).attempts, 0);
    await dispatch.dispatch(owner, { canSend: allow, send: rejectUnexpected });
    assert.equal((await row()).state, 'suppressed');
  });
});

test('issue alert retries once after Telegram 429 and preserves uncertain sends', { skip: !nativeUrl }, async () => {
  await withAlert(async ({ pool, booking, issueId, consentId, row }) => {
    const dispatch = new EventBookingIssueAlerts(pool, key, { get: async () => booking });
    let attempts = 0;
    const send = async () => {
      ++attempts;
      throw new TelegramBotApiError('Fixture rate limit', 429, 60);
    };
    await dispatch.dispatch(owner, { canSend: allow, send });
    const rateLimited = await row();
    assert.equal(rateLimited.state, 'retryable');
    assert.equal(rateLimited.attempts, 1);
    assert.ok(rateLimited.next_attempt_at && rateLimited.next_attempt_at.getTime() > Date.now());
    await dispatch.dispatch(owner, { canSend: allow, send: rejectUnexpected });
    await pool.query(`UPDATE event_booking_issue_alerts SET next_attempt_at = statement_timestamp() - interval '1 second'
      WHERE booking_id = $1 AND issue_id = $2`, [booking.id, issueId]);
    await dispatch.dispatch(owner, { canSend: allow, send });
    assert.equal(attempts, 2);
    assert.deepEqual(await row(), { state: 'rejected', attempts: 2, message_id: null, next_attempt_at: null });

    const uncertainId = randomUUID();
    booking.issues?.push({ id: uncertainId, text: sensitiveReport, reportedBy: 'supplier' });
    await pool.query('INSERT INTO event_booking_issue_alerts (booking_id, issue_id, consent_id) VALUES ($1, $2, $3)',
      [booking.id, uncertainId, consentId]);
    await dispatch.dispatch(owner, { canSend: allow, send: async () => { throw new Error('Fixture lost acknowledgement'); } });
    assert.deepEqual(await row(uncertainId), { state: 'uncertain', attempts: 1, message_id: null, next_attempt_at: null });
    await dispatch.dispatch(owner, { canSend: allow, send: rejectUnexpected });
  });
});

test('issue alert releases an unsent claim when an entitlement check fails', { skip: !nativeUrl }, async () => {
  await withAlert(async ({ pool, booking, row }) => {
    const dispatch = new EventBookingIssueAlerts(pool, key, { get: async () => booking });
    let checks = 0;
    await assert.rejects(dispatch.dispatch(owner, { canSend: async () => {
      if (++checks === 3) throw new Error('Fixture access database unavailable');
      return true;
    }, send: rejectUnexpected }), /access database unavailable/u);
    assert.deepEqual(await row(), { state: 'pending', attempts: 0, message_id: null, next_attempt_at: null });
    await dispatch.dispatch(owner, { canSend: allow, send: async () => ({ messageId: 76 }) });
    assert.equal((await row()).state, 'sent');
  });
});
