import { tap } from '../src/commands.js';
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import type { ChannelEvent } from '../src/channels.js';
import { eventBookingCancellationCommand } from '../src/event-booking-cancellation.js';
import { recoverBookingCalendarPreparations } from '../src/event-booking-calendar.js';
import { EventBookingReceipts } from '../src/event-booking-receipt.js';
import { bookingSlot, deleteEventBookings, EventBookingStore, openBookingIssueCount, type BookingInput, type EventBooking }
  from '../src/event-booking-store.js';
import { quoteScopeKey } from '../src/event-quote-terms.js';
import { EventSourcingStore, type EventBriefInput, type EventLead } from '../src/event-sourcing-store.js';
import { EventSupplierStore } from '../src/event-supplier-store.js';
import { TelegramBotApiError } from '../src/telegram.js';
import { privacySubject } from '../src/telegram-privacy.js';

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
const key = Buffer.alloc(32, 76);
const owner = { accountId: 'booking-native-bot', senderId: '8711' };
const supplier = { ...owner, senderId: '8712' };
const stranger = { ...owner, senderId: '8713' };
const alternate = { ...owner, senderId: '8714' };
const unrelatedBotSupplier = { ...supplier, accountId: 'unrelated-bot' };
const hour = 3_600_000;
const lead: EventLead = { id: 'supplier-one', name: 'Fixture photographer', sourceUrl: 'https://example.test/bookings',
  sourceKind: 'owner', observedOn: '2026-11-24' };

type Fixture = {
  bookings: EventBookingStore;
  briefs: EventSourcingStore;
  suppliers: EventSupplierStore;
  pool: pg.Pool;
  now: Date;
};

async function withStore(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const schema = `test_event_booking_${randomUUID().replaceAll('-', '')}`;
  const db = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    await pool.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
    const base = new URL('../../migrations/', import.meta.url);
    for (const filename of ['025_event_sourcing.sql', '026_event_supplier.sql', '027_event_booking.sql', '027_event_booking.sql']) {
      await pool.query(await readFile(new URL(filename, base), 'utf8'));
    }
    for (const filename of ['028_event_booking_calendar_prepare.sql', '029_event_booking_owner_receipt.sql',
      '030_event_booking_replacement.sql', '031_event_booking_execution.sql', '044_event_booking_issue_alerts.sql']) {
      const migration = await readFile(new URL(filename, base), 'utf8');
      await pool.query(migration);
      await pool.query(migration);
    }
    await run({ bookings: new EventBookingStore(pool, key), briefs: new EventSourcingStore(pool, key),
      suppliers: new EventSupplierStore(pool, key), pool, now: new Date() });
  } finally {
    await pool.end();
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.end();
  }
}

function briefInput(now: Date): EventBriefInput {
  const start = now.getTime() + 50 * hour;
  return { title: 'Booking verification fixture', city: 'Almaty', timezone: 'Asia/Almaty', role: 'photographer',
    start: new Date(start).toISOString(), end: new Date(start + hour).toISOString(),
    replyBy: new Date(start - 2 * hour).toISOString(), budgetKzt: 95_000, deliverables: '20 edited photographs' };
}

async function makeOfferInputs(fixture: Fixture, source: string) {
  const { briefs, suppliers, now } = fixture;
  const authoredAt = now.toISOString();
  const original = await briefs.create(owner, `brief-${source}`, briefInput(now), authoredAt);
  assert.ok(original);
  const scoped = await briefs.addLeads(owner, original.id, original.version, [lead]);
  assert.ok(scoped);
  const expiresAt = new Date(now.getTime() + 12 * hour);
  const record = await briefs.recordQuote(owner, scoped.id, scoped.version, `quote-${source}`, {
    leadId: lead.id, amountMinor: 8_200_025, depositMinor: 500_000, coverageMinutes: 60,
    expiresAt: expiresAt.toISOString(), taxes: 'included', travel: 'included', scope: 'matches',
    deliverables: scoped.deliverables, cancellation: 'Full refund until 48 hours before the event',
    evidence: 'Fixture quote for the native integration test.', evidenceKind: 'owner-pasted',
  }, authoredAt);
  assert.ok(record);
  const { brief, quote } = record;
  const contact = await suppliers.create(owner, `contact-${source}`, { briefId: brief.id, briefVersion: brief.version,
    leadId: lead.id, leadName: lead.name, scopeKey: quoteScopeKey(brief), capMinor: 9_000_000, limit: 2,
    expiresAt: new Date(now.getTime() + 24 * hour) }, authoredAt);
  assert.ok(contact);
  const joined = await suppliers.join(supplier, contact.token, authoredAt);
  assert.ok(joined?.code);
  const bound = await suppliers.bind(owner, contact.id, joined.code);
  assert.ok(bound?.recipientId);
  const input: BookingInput = { briefId: brief.id, briefVersion: brief.version, contactId: contact.id,
    recipientId: bound.recipientId, supplierName: lead.name, quoteId: quote.id, eventTitle: brief.title,
    city: brief.city, timezone: brief.timezone, start: brief.start, end: brief.end,
    termsText: 'One hour and 20 edited photographs.\nTotal 82,000.25 KZT. Deposit 5,000 KZT.',
    calendarBinding: 'fixture-google-binding', amountMinor: quote.amountMinor, scopeKey: quote.scopeKey, expiresAt };
  return { input, brief, bound };
}

async function confirmBooking(fixture: Fixture, input: BookingInput) {
  const preview = await fixture.bookings.prepare(owner, input);
  assert.equal(preview?.state, 'preview');
  assert.equal((await fixture.bookings.offer(owner, preview.id))?.state, 'offered');
  const confirmed = await fixture.bookings.decide(supplier, preview.id, 'accept');
  assert.equal(confirmed?.state, 'confirmed');
  return confirmed;
}

async function verifyBooking(fixture: Fixture, source: string) {
  const { input, brief } = await makeOfferInputs(fixture, source);
  const booked = await confirmBooking(fixture, input);
  const claim = await fixture.bookings.claimCalendar(owner, booked.id);
  assert.ok(claim?.token);
  assert.equal(await fixture.bookings.beginCalendarDispatch(owner, booked.id, claim.token), true);
  const verified = await fixture.bookings.finishCalendar(owner, booked.id, { id: `fixture-calendar-${source}` });
  assert.ok(verified);
  return { verified, brief };
}

function executionInput(booking: EventBooking, now: Date) {
  const expectedSlot = bookingSlot(booking);
  return { expectedSlot, prepDue: new Date(now.getTime() + 2 * hour).toISOString(),
    deliveryDue: new Date(Date.parse(expectedSlot.end) + hour).toISOString(), venueAccess: 'Collect pass at the North Door.' };
}

async function agreeExecution(bookings: EventBookingStore, id: string, input: ReturnType<typeof executionInput>) {
  const prepared = await bookings.prepareExecution(owner, id, input);
  const proposal = prepared?.execution?.proposal;
  assert.equal(proposal?.state, 'draft');
  assert.equal((await bookings.decideExecution(owner, id, proposal.id, 'share'))?.execution?.proposal?.state, 'shared');
  const accepted = await bookings.decideExecution(supplier, id, proposal.id, 'accept');
  assert.equal(accepted?.execution?.active?.id, proposal.id);
  assert.equal(accepted.execution.active.state, 'agreed');
  return accepted.execution.active;
}

async function makeReplacementInput(fixture: Fixture, original: EventBooking, recipient: typeof supplier,
  source: string): Promise<BookingInput> {
  const { briefs, suppliers, now } = fixture;
  const authoredAt = now.toISOString();
  const current = await briefs.get(owner, original.briefId);
  assert.ok(current);
  const replacementLead: EventLead = { ...lead, id: `lead-${source}`, name: `Fixture provider ${source}`,
    sourceUrl: `https://example.test/${source}` };
  const sourced = await briefs.addLeads(owner, current.id, current.version, [replacementLead]);
  assert.ok(sourced);
  const expiresAt = new Date(now.getTime() + 12 * hour);
  const quoted = await briefs.recordQuote(owner, sourced.id, sourced.version, `quote-${source}`, {
    leadId: replacementLead.id, amountMinor: 8_300_500, depositMinor: 500_000, coverageMinutes: 60,
    expiresAt: expiresAt.toISOString(), taxes: 'included', travel: 'included', scope: 'matches',
    deliverables: sourced.deliverables, cancellation: 'Full refund until 48 hours before the event',
    evidence: `Fixture quote for ${source}.`, evidenceKind: 'owner-pasted',
  }, authoredAt);
  assert.ok(quoted);
  const { brief, quote } = quoted;
  const contact = await suppliers.create(owner, `contact-${source}`, { briefId: brief.id, briefVersion: brief.version,
    leadId: replacementLead.id, leadName: replacementLead.name, scopeKey: quoteScopeKey(brief), capMinor: 9_000_000,
    limit: 2, expiresAt: new Date(now.getTime() + 24 * hour) }, authoredAt);
  assert.ok(contact);
  const joined = await suppliers.join(recipient, contact.token, authoredAt);
  assert.ok(joined?.code);
  const bound = await suppliers.bind(owner, contact.id, joined.code);
  assert.ok(bound?.recipientId);
  return { briefId: brief.id, briefVersion: brief.version, contactId: contact.id, recipientId: bound.recipientId,
    supplierName: replacementLead.name, quoteId: quote.id, eventTitle: brief.title, city: brief.city, timezone: brief.timezone,
    start: brief.start, end: brief.end, termsText: `One hour and 20 edited photographs from ${replacementLead.name}.`,
    calendarBinding: original.calendarBinding, amountMinor: quote.amountMinor, scopeKey: quote.scopeKey, expiresAt,
    replacesBookingId: original.id };
}

async function agreeCancellation(fixture: Fixture, id: string, recipient = supplier): Promise<string> {
  const { bookings } = fixture;
  const preview = await bookings.prepareCancellation(owner, id, '"reviewed-cancellation-version"');
  assert.ok(preview?.cancellation);
  const request = preview.cancellation.id;
  assert.ok(await bookings.offerCancellation(owner, id, request));
  assert.equal((await bookings.decideCancellation(recipient, id, request, 'accept'))?.cancellation?.state, 'accepted');
  return request;
}

async function readBookingPayload(fixture: Fixture, booking: EventBooking) {
  const { rows: [row] } = await fixture.pool.query<{
    id: string; brief_id: string; owner_subject_key: string; recipient_subject_key: string; sealed_payload: Buffer;
  }>('SELECT id, brief_id, owner_subject_key, recipient_subject_key, sealed_payload FROM event_bookings WHERE id = $1', [booking.id]);
  assert.ok(row);
  const sealKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn event booking content v1', 32));
  const scope = Buffer.from(JSON.stringify([row.id, row.owner_subject_key, row.recipient_subject_key, row.brief_id]));
  const encoded = row.sealed_payload;
  const decipher = createDecipheriv('aes-256-gcm', sealKey, encoded.subarray(0, 12)).setAAD(scope);
  decipher.setAuthTag(encoded.subarray(12, 28));
  const payload: Record<string, unknown> = JSON.parse(Buffer.concat([decipher.update(encoded.subarray(28)), decipher.final()]).toString('utf8'));
  return { payload, sealKey, scope };
}

async function rewriteBookingPayload(fixture: Fixture, booking: EventBooking, update: (payload: Record<string, unknown>) => unknown) {
  const { payload, sealKey, scope } = await readBookingPayload(fixture, booking);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', sealKey, nonce).setAAD(scope);
  const value = Buffer.concat([cipher.update(JSON.stringify(update(payload)), 'utf8'), cipher.final()]);
  const encrypted = Buffer.concat([nonce, cipher.getAuthTag(), value]);
  await fixture.pool.query('UPDATE event_bookings SET sealed_payload = $2 WHERE id = $1', [booking.id, encrypted]);
}

async function rewriteBookingChange(fixture: Fixture, booking: EventBooking, kind: 'cancellation' | 'reschedule' | 'currentSlot', fields: Record<string, string>) {
  await rewriteBookingPayload(fixture, booking, (payload) => ({ ...payload, [kind]: { ...(payload[kind] as object | undefined), ...fields } }));
}

async function expireBookingChange(fixture: Fixture, booking: EventBooking, kind: 'cancellation' | 'reschedule' = 'cancellation') {
  await rewriteBookingChange(fixture, booking, kind, { expiresAt: new Date(fixture.now.getTime() - hour).toISOString() });
}

test('native booking preserves one immutable two-party offer under replay and concurrent setup', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings, pool } = fixture;
    const { input } = await makeOfferInputs(fixture, 'agreement');
    assert.equal(await bookings.prepare(stranger, input), null);
    assert.equal(await bookings.prepare(owner, { ...input, recipientId: stranger.senderId }), null);
    assert.equal(await bookings.prepare(owner, { ...input, recipientId: owner.senderId }), null);
    const [preview, replay] = await Promise.all([bookings.prepare(owner, input), bookings.prepare(owner, { ...input })]);
    assert.ok(preview);
    assert.deepEqual(replay, preview);
    assert.equal(await bookings.prepare(owner, { ...input, termsText: 'Changed terms', amountMinor: input.amountMinor + 1 }), null);
    assert.equal(await bookings.guest(supplier, preview.id), null);
    assert.equal(await bookings.decide(supplier, preview.id, 'accept'), null);
    assert.equal(await bookings.claimCalendar(owner, preview.id), null);
    assert.equal(await bookings.get(supplier, preview.id), null);
    assert.equal(await bookings.offer(supplier, preview.id), null);
    assert.equal(await bookings.guest(unrelatedBotSupplier, preview.id), null);

    const offered = await bookings.offer(owner, preview.id);
    assert.ok(offered);
    assert.equal(offered.state, 'offered');
    assert.deepEqual(await bookings.guest(supplier, preview.id), offered);
    assert.deepEqual(await bookings.offer(owner, preview.id), offered);
    for (const unauthorized of [owner, stranger, unrelatedBotSupplier]) {
      assert.equal(await bookings.decide(unauthorized, preview.id, 'accept'), null);
    }
    const [accepted, duplicate] = await Promise.all([
      bookings.decide(supplier, preview.id, 'accept'), bookings.decide(supplier, preview.id, 'accept'),
    ]);
    assert.equal(accepted?.state, 'confirmed');
    assert.deepEqual(duplicate, accepted);
    assert.deepEqual(accepted, { ...offered, state: 'confirmed' });
    assert.deepEqual(await bookings.prepare(owner, input), accepted);
    assert.equal(await bookings.prepare(owner, { ...input, quoteId: randomUUID() }), null);
    assert.equal(await bookings.decide(supplier, preview.id, 'decline'), null);
    assert.equal(await bookings.withdraw(owner, preview.id), false);

    const { rows: [sealed] } = await pool.query<{ owner_subject_key: string; recipient_subject_key: string; sealed_payload: Buffer }>(
      'SELECT owner_subject_key, recipient_subject_key, sealed_payload FROM event_bookings WHERE id = $1', [preview.id]);
    assert.ok(sealed);
    assert.notEqual(sealed.owner_subject_key, owner.senderId);
    assert.notEqual(sealed.recipient_subject_key, supplier.senderId);
    for (const value of [input.termsText, input.supplierName, input.eventTitle, input.calendarBinding, input.quoteId]) {
      assert.equal(sealed.sealed_payload.includes(Buffer.from(value)), false);
    }
  });
});

test('native revisions, revocation, and expiry fence old supplier responses', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings, briefs, suppliers, pool, now } = fixture;
    const { input, brief, bound } = await makeOfferInputs(fixture, 'changes');
    const preview = await bookings.prepare(owner, input);
    assert.ok(preview);
    const edited = await briefs.update(owner, brief.id, brief.version, { ...briefInput(now), budgetKzt: 93_000 });
    assert.ok(edited);
    assert.equal(await bookings.offer(owner, preview.id), null);
    assert.equal(await bookings.prepare(owner, input), null);
    assert.equal(await bookings.withdraw(stranger, preview.id), false);
    assert.equal(await bookings.withdraw(owner, preview.id), true);
    assert.equal(await bookings.withdraw(owner, preview.id), true);
    assert.equal(await bookings.guest(supplier, preview.id), null);

    const revisedInput = { ...input, briefVersion: edited.version };
    const revised = await bookings.prepare(owner, revisedInput);
    assert.ok(revised);
    assert.notEqual(revised.id, preview.id);
    assert.equal((await bookings.offer(owner, revised.id))?.state, 'offered');
    await pool.query("UPDATE event_bookings SET expires_at = statement_timestamp() - interval '1 second' WHERE id = $1", [revised.id]);
    assert.equal(await bookings.guest(supplier, revised.id), null);
    assert.equal(await bookings.decide(supplier, revised.id, 'accept'), null);
    const replacement = await bookings.prepare(owner, revisedInput);
    assert.ok(replacement);
    assert.notEqual(replacement.id, revised.id);
    assert.equal((await bookings.get(owner, revised.id))?.state, 'withdrawn');
    assert.equal((await bookings.offer(owner, replacement.id))?.state, 'offered');
    assert.equal((await bookings.guest(supplier, replacement.id))?.state, 'offered');
    assert.equal(await suppliers.stop(supplier, bound.token), true);
    assert.equal(await bookings.guest(supplier, replacement.id), null);
    assert.equal(await bookings.offer(owner, replacement.id), null);
    assert.equal(await bookings.decide(supplier, replacement.id, 'accept'), null);
    assert.equal((await bookings.get(owner, replacement.id))?.state, 'offered');
  });
});

test('native reply revisions fence approval and guest acceptance while preserving accepted bookings and reply replays', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings, briefs, suppliers, now } = fixture;
    const { input, brief, bound } = await makeOfferInputs(fixture, 'reply-revision');
    const old = await bookings.prepare(owner, input);
    assert.ok(old);
    assert.deepEqual(await bookings.prepare(owner, { ...input, replyRevision: 0 }), old);
    const authoredAt = now.toISOString();
    assert.equal(await suppliers.recordReply(stranger, bound.token, 'wrong-supplier', 'Wrong identity', authoredAt), false);
    const reply = (source: string, text: string) => suppliers.recordReply(supplier, bound.token, source, text, authoredAt);
    assert.equal(await reply('latest-price', 'The current price is 83,000 KZT.'), true);
    assert.equal(await bookings.offer(owner, old.id), null);
    assert.equal(await bookings.prepare(owner, input), null);
    assert.equal(await bookings.withdraw(owner, old.id), true);

    const latestTerms = async (revision: number, version: number, source: string, amountMinor: number) => {
      const recorded = await briefs.recordQuote(owner, brief.id, version, source, {
        leadId: lead.id, amountMinor, depositMinor: 500_000, coverageMinutes: 60, expiresAt: input.expiresAt.toISOString(),
        taxes: 'included', travel: 'included', scope: 'matches', deliverables: brief.deliverables,
        cancellation: 'Full refund until 48 hours before the event', evidenceKind: 'supplier-reply',
        supplierReply: { contactId: bound.id, revision },
      }, authoredAt);
      assert.ok(recorded);
      return { ...input, quoteId: recorded.quote.id, briefVersion: recorded.brief.version, replyRevision: revision,
        amountMinor, termsText: `Latest total is ${amountMinor / 100} KZT` };
    };

    const reviewed = await latestTerms(1, input.briefVersion, 'reviewed-first-reply', 8_300_000);
    const stale = await bookings.prepare(owner, reviewed);
    assert.ok(stale);
    assert.equal((await bookings.offer(owner, stale.id))?.state, 'offered');
    assert.equal(await reply('latest-price', 'Duplicates do not replace the evidence text.'), true);
    assert.equal((await bookings.guest(supplier, stale.id))?.state, 'offered');
    assert.equal(await reply('late-revision', 'The total is now 84,000 KZT.'), true);
    assert.equal(await bookings.guest(supplier, stale.id), null);
    assert.equal(await bookings.decide(supplier, stale.id, 'accept'), null);
    assert.equal(await bookings.claimCalendar(owner, stale.id), null);
    assert.equal(await bookings.withdraw(owner, stale.id), true);

    const revised = await latestTerms(2, reviewed.briefVersion, 'reviewed-final-reply', 8_400_000);
    const accepted = await confirmBooking(fixture, revised);
    assert.equal(await reply('after-confirmed', 'Thanks, see you at the venue!'), true);
    assert.deepEqual(await bookings.guest(supplier, accepted.id), accepted);
    assert.deepEqual(await bookings.decide(supplier, accepted.id, 'accept'), accepted);
    assert.ok((await bookings.claimCalendar(owner, accepted.id))?.token);
  });
});

test('native acceptance and decline are mutually exclusive, and a winner stays fixed', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings } = fixture;
    const { input } = await makeOfferInputs(fixture, 'response-race');
    const preview = await bookings.prepare(owner, input);
    assert.ok(preview);
    assert.equal((await bookings.offer(owner, preview.id))?.state, 'offered');
    const responses = await Promise.all([
      bookings.decide(supplier, preview.id, 'accept'), bookings.decide(supplier, preview.id, 'decline'),
    ]);
    assert.equal(responses.filter(Boolean).length, 1);
    const winner = responses.find((response) => response !== null);
    assert.ok(winner?.state === 'confirmed' || winner?.state === 'declined');
    assert.deepEqual(await bookings.get(owner, preview.id), winner);
    const same = winner.state === 'confirmed' ? 'accept' : 'decline';
    const opposite = same === 'accept' ? 'decline' : 'accept';
    assert.deepEqual(await bookings.decide(supplier, preview.id, same), winner);
    assert.equal(await bookings.decide(supplier, preview.id, opposite), null);
  });
});

test('native Calendar claims serialize safely and checklist authority outlives an expired offer', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings, pool, suppliers } = fixture;
    const { input, bound } = await makeOfferInputs(fixture, 'progress');
    const booked = await confirmBooking(fixture, input);
    const record = { id: 'fixture-event', url: 'https://calendar.google.com/calendar/event?eid=fixture' };
    assert.equal(await bookings.finishCalendar(owner, booked.id, record), null);
    assert.equal(await bookings.claimCalendar(supplier, booked.id), null);
    const claims = await Promise.all([bookings.claimCalendar(owner, booked.id), bookings.claimCalendar(owner, booked.id)]);
    assert.equal(claims.filter((result) => result?.token).length, 1);
    assert.ok(claims.every((result) => result?.booking.calendarState === 'preparing'));
    const firstToken = claims.find((claim) => claim?.token)?.token;
    assert.ok(firstToken);
    await bookings.resetCalendar(stranger, booked.id, firstToken, 'preparing');
    assert.equal((await bookings.get(owner, booked.id))?.calendarState, 'preparing');
    await pool.query("UPDATE event_bookings SET calendar_claim_until = statement_timestamp() - interval '1 second' WHERE id = $1", [booked.id]);
    assert.equal(await bookings.beginCalendarDispatch(owner, booked.id, firstToken), false);
    const recovered = await bookings.claimCalendar(owner, booked.id);
    assert.ok(recovered?.token);
    assert.notEqual(recovered.token, firstToken);
    await bookings.resetCalendar(owner, booked.id, firstToken, 'preparing');
    assert.equal((await bookings.get(owner, booked.id))?.calendarState, 'preparing');
    assert.equal(await bookings.beginCalendarDispatch(owner, booked.id, firstToken), false);
    assert.equal(await bookings.beginCalendarDispatch(owner, booked.id, recovered.token), true);
    assert.equal(await bookings.beginCalendarDispatch(owner, booked.id, recovered.token), false);
    assert.equal((await bookings.claimCalendar(owner, booked.id))?.token, null);
    await bookings.resetCalendar(owner, booked.id, firstToken, 'writing');
    assert.equal((await bookings.get(owner, booked.id))?.calendarState, 'writing');
    await bookings.resetCalendar(owner, booked.id, recovered.token, 'writing');
    assert.equal((await bookings.get(owner, booked.id))?.calendarState, 'pending');
    const retry = await bookings.claimCalendar(owner, booked.id);
    assert.ok(retry?.token);
    assert.equal(await bookings.beginCalendarDispatch(owner, booked.id, retry.token), true);
    assert.equal(await bookings.finishCalendar(stranger, booked.id, record), null);
    const verified = await bookings.finishCalendar(owner, booked.id, record);
    assert.equal(verified?.calendarState, 'verified');
    assert.deepEqual(verified.calendar, record);
    assert.deepEqual(await bookings.finishCalendar(owner, booked.id, record), verified);
    assert.equal(await bookings.finishCalendar(owner, booked.id, { id: 'conflicting-event' }), null);
    await bookings.resetCalendar(owner, booked.id, retry.token, 'writing');
    assert.equal((await bookings.claimCalendar(owner, booked.id))?.token, null);

    await pool.query("UPDATE event_supplier_contacts SET expires_at = statement_timestamp() - interval '8 days' WHERE id = $1", [bound.id]);
    await pool.query("UPDATE event_bookings SET expires_at = statement_timestamp() - interval '1 day' WHERE id = $1", [booked.id]);
    await suppliers.purge();
    assert.equal(await suppliers.get(owner, bound.id), null);
    assert.equal((await bookings.guest(supplier, booked.id))?.state, 'confirmed');
    assert.equal(await bookings.progress(supplier, booked.id, 'ready'), null);
    assert.equal(await bookings.progress(owner, booked.id, 'delivered'), null);
    assert.equal(await bookings.progress(owner, booked.id, 'complete'), null);
    assert.equal((await bookings.progress(owner, booked.id, 'ready'))?.ready, true);
    assert.equal(await bookings.progress(owner, booked.id, 'complete'), null);
    assert.equal((await bookings.progress(supplier, booked.id, 'delivered'))?.delivered, true);
    assert.equal(await bookings.progress(supplier, booked.id, 'complete'), null);
    assert.equal(await bookings.reportIssue(stranger, booked.id, 'supplier', 'Unrelated issue', 'telegram:unrelated'), null);
    const issue = 'Supplier requests a delivery correction.';
    const reported = await bookings.reportIssue(supplier, booked.id, 'supplier', issue, 'telegram:delivery-correction');
    assert.ok(reported?.kind === 'saved');
    assert.equal(reported.issue.text, issue);
    assert.equal((await bookings.get(owner, booked.id))?.issue, issue);
    assert.deepEqual(await bookings.reportIssue(supplier, booked.id, 'supplier', issue, 'telegram:delivery-correction'), reported);
    assert.equal(await bookings.progress(owner, booked.id, 'complete'), null);
    assert.equal(await bookings.resolveIssue(supplier, booked.id, reported.issue.id), null);
    assert.equal(await bookings.resolveIssue(owner, booked.id, reported.issue.id), 'resolved');
    assert.equal((await bookings.get(owner, booked.id))?.issue, undefined);
    assert.equal((await bookings.progress(owner, booked.id, 'complete'))?.complete, true);
    assert.equal(await bookings.reportIssue(supplier, booked.id, 'supplier', 'A late replacement report.', 'telegram:late'), null);
    const replay = await bookings.reportIssue(supplier, booked.id, 'supplier', issue, 'telegram:delivery-correction');
    assert.ok(replay?.kind === 'saved' && replay.issue.resolvedAt);
    assert.equal(replay.issue.id, reported.issue.id);
  });
});

test('native booking reports retain exact private history under replay, concurrent updates and limits', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings, pool } = fixture;
    const { verified } = await verifyBooking(fixture, 'issue-history');
    const { id } = verified;
    const text = 'The venue changed its access instructions.';
    const source = 'telegram:history-first';
    const clock = async () => (await pool.query<{ observed_at: Date }>('SELECT clock_timestamp() AS observed_at'))
      .rows[0]!.observed_at.getTime();
    const before = await clock();
    const [first, retry] = await Promise.all([
      bookings.reportIssue(supplier, id, 'supplier', text, source),
      bookings.reportIssue(supplier, id, 'supplier', text, source),
    ]);
    const after = await clock();
    assert.ok(first?.kind === 'saved' && first.issue.reportedAt);
    assert.deepEqual(retry, first);
    assert.equal(first.issue.reportedBy, 'supplier');
    assert.ok(Date.parse(first.issue.reportedAt) >= before && Date.parse(first.issue.reportedAt) <= after);
    assert.equal(await bookings.reportIssue(supplier, id, 'owner', text, source), null);
    assert.equal(await bookings.reportIssue(owner, id, 'supplier', text, source), null);
    assert.equal(await bookings.reportIssue(unrelatedBotSupplier, id, 'supplier', text, source), null);
    assert.equal(await bookings.reportIssue(stranger, id, 'owner', text, source), null);
    assert.equal(await bookings.resolveIssue(supplier, id, first.issue.id), null);
    assert.equal(await bookings.resolveIssue(owner, id, randomUUID()), null);

    const [second, resolved] = await Promise.all([
      bookings.reportIssue(owner, id, 'owner', text, source),
      bookings.resolveIssue(owner, id, first.issue.id),
    ]);
    assert.ok(second?.kind === 'saved');
    assert.notEqual(second.issue.id, first.issue.id);
    assert.equal(second.issue.reportedBy, 'owner');
    assert.equal(resolved, 'resolved');
    const history = (await bookings.get(owner, id))?.issues;
    assert.ok(history?.[0]?.resolvedAt);
    assert.ok(Date.parse(history[0].resolvedAt) >= Date.parse(first.issue.reportedAt));
    assert.deepEqual(history[1], second.issue);
    assert.deepEqual((await bookings.guest(supplier, id))?.issues, history);
    assert.equal(await bookings.get(stranger, id), null);
    assert.equal(await bookings.guest(stranger, id), null);
    assert.equal(await bookings.resolveIssue(owner, id, first.issue.id), 'already-resolved');
    assert.deepEqual(await bookings.reportIssue(supplier, id, 'supplier', 'A replacement text for the same update.', source),
      { kind: 'saved', issue: history[0] });

    const wire = (await readBookingPayload(fixture, verified)).payload;
    assert.equal(wire.issue, text);
    assert.deepEqual(wire.issues, history);
    const sealed = (await pool.query<{ sealed_payload: Buffer }>('SELECT sealed_payload FROM event_bookings WHERE id = $1', [id]))
      .rows[0]!.sealed_payload;
    assert.equal(sealed.includes(Buffer.from(text)), false);

    const additions = await Promise.all(Array.from({ length: 5 }, (_unused, index) =>
      bookings.reportIssue(supplier, id, 'supplier', text, 'telegram:history-extra-' + index)));
    assert.equal(additions.filter((entry) => entry?.kind === 'saved').length, 4);
    assert.equal(additions.filter((entry) => entry?.kind === 'limit').length, 1);
    const open = (await bookings.get(owner, id))?.issues?.filter((entry) => !entry.resolvedAt);
    assert.equal(open?.length, 5);
    for (const entry of open ?? []) assert.equal(await bookings.resolveIssue(owner, id, entry.id), 'resolved');
    for (let index = 6; index < 25; index += 1) {
      const next = await bookings.reportIssue(owner, id, 'owner', text, 'telegram:history-retained-' + index);
      assert.ok(next?.kind === 'saved');
      assert.equal(await bookings.resolveIssue(owner, id, next.issue.id), 'resolved');
    }
    assert.deepEqual(await bookings.reportIssue(supplier, id, 'supplier', text, 'telegram:history-overflow'), { kind: 'limit' });
    assert.deepEqual(await bookings.reportIssue(supplier, id, 'supplier', text, source), { kind: 'saved', issue: history[0] });
    const exhausted = await bookings.get(owner, id);
    assert.ok(exhausted);
    assert.equal(exhausted.issues?.length, 25);
    assert.equal(openBookingIssueCount(exhausted), 0);
    assert.equal(exhausted.issue, undefined);
    assert.equal((await readBookingPayload(fixture, verified)).payload.issue, undefined);
  });
});

test('native legacy reports keep a stable review while blocking Calendar until exact resolution', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings } = fixture;
    const { input } = await makeOfferInputs(fixture, 'legacy-issue');
    const pending = await confirmBooking(fixture, input);
    const legacyText = 'The earlier booking contains this open problem.';
    await rewriteBookingPayload(fixture, pending, (payload) => ({ ...payload, issue: legacyText }));
    const legacy = (await bookings.get(owner, pending.id))?.issues?.[0];
    assert.ok(legacy);
    assert.deepEqual(legacy, { id: legacy.id, text: legacyText });
    assert.deepEqual((await bookings.guest(supplier, pending.id))?.issues, [legacy]);
    assert.equal(await bookings.claimCalendar(owner, pending.id), null);
    assert.equal(await bookings.resolveIssue(owner, pending.id, randomUUID()), null);
    assert.equal(await bookings.resolveIssue(owner, pending.id, legacy.id), 'resolved');
    const claim = await bookings.claimCalendar(owner, pending.id);
    assert.ok(claim?.token);
    const afterClaim = await bookings.reportIssue(supplier, pending.id, 'supplier', legacyText, 'telegram:after-claim');
    assert.ok(afterClaim?.kind === 'saved');
    assert.notEqual(afterClaim.issue.id, legacy.id);
    assert.equal(await bookings.resolveIssue(owner, pending.id, legacy.id), 'already-resolved');
    assert.equal(await bookings.beginCalendarDispatch(owner, pending.id, claim.token), false);
    assert.equal(await bookings.resolveIssue(owner, pending.id, afterClaim.issue.id), 'resolved');
    assert.equal(await bookings.beginCalendarDispatch(owner, pending.id, claim.token), true);
    assert.ok(await bookings.finishCalendar(owner, pending.id, { id: 'legacy-corrected-calendar' }));

    const cancelled = await agreeCancellation(fixture, pending.id);
    assert.ok((await bookings.claimCancellation(owner, pending.id, cancelled))?.claimed);
    assert.equal((await bookings.finishCancellation(owner, pending.id, cancelled))?.cancellation?.state, 'cancelled');
    assert.equal(await bookings.reportIssue(supplier, pending.id, 'supplier', legacyText, 'telegram:after-cancel'), null);
  });
});

test('native issue alert consent queues only future supplier reports in the same transaction', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings, pool } = fixture;
    const { verified: { id } } = await verifyBooking(fixture, 'issue-alert-consent');
    const report = async (source: string, role: 'owner' | 'supplier' = 'supplier') => {
      const result = await bookings.reportIssue(role === 'owner' ? owner : supplier, id, role, 'A private report.', source);
      assert.equal(result?.kind, 'saved');
      return result.issue.id;
    };
    const jobs = async () => (await pool.query<{ issue_id: string; consent_id: string; state: string; attempts: number }>(`
      SELECT issue_id, consent_id, state, attempts FROM event_booking_issue_alerts
      WHERE booking_id = $1 ORDER BY queued_at, issue_id
    `, [id])).rows;
    const consent = async () => (await pool.query<{ consent_id: string; enabled: boolean }>(`
      SELECT consent_id, enabled FROM event_booking_issue_alert_preferences WHERE booking_id = $1
    `, [id])).rows[0];

    assert.deepEqual(await bookings.issueAlertSettings(owner, id), { enabled: false });
    assert.deepEqual(await bookings.issueAlertSettings(owner, id, false), { enabled: false });
    assert.equal(await consent(), undefined);
    const previousReport = await report('before-opt-in');
    assert.deepEqual(await jobs(), []);
    for (const actor of [supplier, stranger, { ...owner, accountId: 'other-bot' }]) {
      assert.equal(await bookings.issueAlertSettings(actor, id), null);
      assert.equal(await bookings.issueAlertSettings(actor, id, true), null);
      assert.equal(await bookings.issueAlertSettings(actor, id, false), null);
    }
    assert.deepEqual(await bookings.issueAlertSettings(owner, id, true), { enabled: true });
    const firstConsent = await consent();
    assert.ok(firstConsent?.enabled);
    assert.deepEqual(await bookings.issueAlertSettings(owner, id, true), { enabled: true });
    assert.deepEqual(await consent(), firstConsent);
    assert.equal(await report('before-opt-in'), previousReport);
    await report('organizer-own-report', 'owner');
    assert.deepEqual(await jobs(), []);

    const [firstAlert, replay] = await Promise.all([report('supplier-opted-in'), report('supplier-opted-in')]);
    assert.equal(replay, firstAlert);
    assert.deepEqual(await jobs(), [{ issue_id: firstAlert, consent_id: firstConsent.consent_id, state: 'pending', attempts: 0 }]);
    assert.deepEqual(await bookings.issueAlertSettings(owner, id), { enabled: true, latest: 'pending' });
    await pool.query(`UPDATE event_booking_issue_alerts SET state = 'retryable', attempts = 1,
      next_attempt_at = statement_timestamp() + interval '10 minutes' WHERE booking_id = $1 AND issue_id = $2`, [id, firstAlert]);
    assert.deepEqual(await bookings.issueAlertSettings(owner, id, false), { enabled: false, latest: 'suppressed' });
    const revoked = await consent();
    assert.equal(revoked?.enabled, false);
    assert.notEqual(revoked?.consent_id, firstConsent.consent_id);
    assert.deepEqual(await bookings.issueAlertSettings(owner, id, false), { enabled: false, latest: 'suppressed' });
    assert.deepEqual(await consent(), revoked);
    assert.deepEqual(await bookings.issueAlertSettings(owner, id, true), { enabled: true, latest: 'suppressed' });
    const secondConsent = await consent();
    assert.ok(secondConsent?.enabled);
    assert.notEqual(secondConsent.consent_id, firstConsent.consent_id);
    assert.notEqual(secondConsent.consent_id, revoked?.consent_id);
    const secondAlert = await report('supplier-after-reenable');
    assert.deepEqual(await jobs(), [
      { issue_id: firstAlert, consent_id: firstConsent.consent_id, state: 'suppressed', attempts: 1 },
      { issue_id: secondAlert, consent_id: secondConsent.consent_id, state: 'pending', attempts: 0 },
    ]);
    assert.equal(await bookings.resolveIssue(owner, id, secondAlert), 'resolved');
    assert.equal((await jobs()).find(({ issue_id }) => issue_id === secondAlert)?.state, 'suppressed');

    // A failed outbox insert must roll back the encrypted report in the same transaction.
    await pool.query('ALTER TABLE event_booking_issue_alerts ADD CONSTRAINT test_reject_alerts CHECK (false) NOT VALID');
    const before = (await bookings.get(owner, id))?.issues;
    await assert.rejects(bookings.reportIssue(supplier, id, 'supplier', 'This insert must roll back.', 'alert-insert-failure'),
      { code: '23514', constraint: 'test_reject_alerts' });
    assert.deepEqual((await bookings.get(owner, id))?.issues, before);
    await pool.query('ALTER TABLE event_booking_issue_alerts DROP CONSTRAINT test_reject_alerts');
    const recovered = await report('alert-insert-failure');
    assert.equal((await jobs()).find(({ issue_id }) => issue_id === recovered)?.state, 'pending');

    for (const issue of (await bookings.get(owner, id))?.issues ?? []) {
      if (!issue.resolvedAt) assert.equal(await bookings.resolveIssue(owner, id, issue.id), 'resolved');
    }
    assert.ok(await bookings.progress(owner, id, 'ready'));
    assert.ok(await bookings.progress(supplier, id, 'delivered'));
    assert.equal((await bookings.progress(owner, id, 'complete'))?.complete, true);
    assert.equal(await bookings.issueAlertSettings(owner, id, true), null);
    assert.deepEqual(await bookings.issueAlertSettings(owner, id), { enabled: false, latest: 'suppressed' });
    assert.deepEqual(await bookings.issueAlertSettings(owner, id, false), { enabled: false, latest: 'suppressed' });
  });
});

test('native issue alert settings expose expiry and preserve an in-flight outcome through resolution', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings, pool } = fixture;
    const { verified: { id } } = await verifyBooking(fixture, 'issue-alert-expiry');
    assert.deepEqual(await bookings.issueAlertSettings(owner, id, true), { enabled: true });
    const earlier = await bookings.reportIssue(supplier, id, 'supplier', 'An older private report.', 'alert-expired');
    assert.equal(earlier?.kind, 'saved');
    await pool.query(`UPDATE event_booking_issue_alerts SET queued_at = statement_timestamp() - interval '25 hours'
      WHERE booking_id = $1 AND issue_id = $2`, [id, earlier.issue.id]);
    assert.deepEqual(await bookings.issueAlertSettings(owner, id), { enabled: true, latest: 'expired' });
    await pool.query(`UPDATE event_booking_issue_alerts SET state = 'sending', attempts = 1,
      updated_at = statement_timestamp() - interval '3 minutes' WHERE booking_id = $1 AND issue_id = $2`, [id, earlier.issue.id]);
    assert.deepEqual(await bookings.issueAlertSettings(owner, id), { enabled: true, latest: 'uncertain' });
    assert.equal(await bookings.resolveIssue(owner, id, earlier.issue.id), 'resolved');
    assert.deepEqual(await bookings.issueAlertSettings(owner, id), { enabled: true, latest: 'uncertain' });

    const recent = await bookings.reportIssue(supplier, id, 'supplier', 'A newer private report.', 'alert-before-cancel');
    assert.equal(recent?.kind, 'saved');
    const cancellation = await agreeCancellation(fixture, id);
    assert.ok(await bookings.finishCancellation(owner, id, cancellation, 'verified-existing'));
    assert.equal(await bookings.issueAlertSettings(owner, id, true), null);
    assert.deepEqual(await bookings.issueAlertSettings(owner, id), { enabled: false, latest: 'suppressed' });
    assert.deepEqual((await pool.query<{ state: string }>(`
      SELECT state FROM event_booking_issue_alerts WHERE booking_id = $1 ORDER BY queued_at
    `, [id])).rows, [{ state: 'sending' }, { state: 'suppressed' }]);

    await deleteEventBookings(pool, privacySubject(key, 'telegram', owner.accountId, supplier.senderId));
    assert.equal(await bookings.issueAlertSettings(owner, id), null);
    assert.equal((await pool.query('SELECT 1 FROM event_booking_issue_alert_preferences WHERE booking_id = $1', [id])).rowCount, 0);
    assert.equal((await pool.query('SELECT 1 FROM event_booking_issue_alerts WHERE booking_id = $1', [id])).rowCount, 0);
  });
});

test('native delivery pins the supplier reference and first database times to the private booking', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings, pool, now } = fixture;
    const { verified } = await verifyBooking(fixture, 'delivery-reference');
    const { id } = verified;
    const input = executionInput(verified, now);
    const agreed = await agreeExecution(bookings, id, input);
    const reference = 'https://Gallery.example.test/Q%2F7?access=A%2Bb&label=Preview#photo-2';
    const databaseNow = async () => (await pool.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now.getTime();
    const sealed = async () => (await pool.query<{ sealed_payload: Buffer }>(
      'SELECT sealed_payload FROM event_bookings WHERE id = $1', [id])).rows[0]!.sealed_payload;

    for (const actor of [owner, stranger, unrelatedBotSupplier]) {
      assert.equal(await bookings.progress(actor, id, 'delivered', reference), null);
    }
    for (const unsafe of ['http://gallery.example.test/preview', 'https://user:secret@gallery.example.test/preview',
      'https://gallery.example.test/with space', 'https://gallery.example.test\\preview']) {
      assert.equal(await bookings.progress(supplier, id, 'delivered', unsafe), null);
    }
    assert.equal((await bookings.get(owner, id))?.delivered, false);
    assert.ok(await bookings.progress(owner, id, 'ready'));

    const beforeReport = await databaseNow();
    const [first, replay] = await Promise.all([
      bookings.progress(supplier, id, 'delivered', reference),
      bookings.progress(supplier, id, 'delivered', reference),
    ]);
    const afterReport = await databaseNow();
    assert.ok(first?.delivery && first.delivered);
    assert.equal(first.delivery.reference, reference);
    const reportedAt = Date.parse(first.delivery.reportedAt);
    assert.ok(reportedAt >= beforeReport && reportedAt <= afterReport);
    assert.deepEqual(replay?.delivery, first.delivery);
    const reportedPayload = await sealed();
    assert.equal(reportedPayload.includes(Buffer.from(reference)), false);
    assert.deepEqual((await bookings.get(owner, id))?.delivery, first.delivery);
    assert.deepEqual((await bookings.guest(supplier, id))?.delivery, first.delivery);
    assert.equal(await bookings.get(stranger, id), null);
    assert.equal(await bookings.guest(unrelatedBotSupplier, id), null);
    assert.equal(await bookings.progress(supplier, id, 'delivered', 'https://gallery.example.test/replacement'), null);
    assert.deepEqual((await bookings.progress(supplier, id, 'delivered'))?.delivery, first.delivery);
    assert.deepEqual(await sealed(), reportedPayload);

    const draft = await bookings.prepareExecution(owner, id, {
      ...input, deliveryDue: new Date(Date.parse(input.deliveryDue) + hour).toISOString(),
    });
    const pendingPlan = draft?.execution?.proposal;
    assert.ok(pendingPlan);
    assert.notEqual(pendingPlan.deliveryDue, agreed.deliveryDue);
    for (const actor of [supplier, stranger, { ...owner, accountId: unrelatedBotSupplier.accountId }]) {
      assert.equal(await bookings.progress(actor, id, 'complete'), null);
    }
    const report = await bookings.reportIssue(supplier, id, 'supplier', 'Check access to the supplied gallery.', 'telegram:gallery-access');
    assert.ok(report?.kind === 'saved');
    assert.equal(await bookings.progress(owner, id, 'complete'), null);
    assert.equal((await bookings.get(owner, id))?.receipt, undefined);
    assert.equal(await bookings.resolveIssue(owner, id, report.issue.id), 'resolved');
    const beforeReceipt = await databaseNow();
    const completed = await bookings.progress(owner, id, 'complete');
    const afterReceipt = await databaseNow();
    assert.ok(completed?.receipt && completed.complete);
    assert.equal(completed.receipt.deliveryDue, agreed.deliveryDue);
    const acknowledgedAt = Date.parse(completed.receipt.acknowledgedAt);
    assert.ok(acknowledgedAt >= beforeReceipt && acknowledgedAt <= afterReceipt && acknowledgedAt >= reportedAt);
    const acknowledgedPayload = await sealed();
    assert.equal(acknowledgedPayload.includes(Buffer.from(completed.receipt.acknowledgedAt)), false);
    assert.deepEqual((await bookings.progress(owner, id, 'complete'))?.receipt, completed.receipt);
    assert.deepEqual((await bookings.guest(supplier, id))?.receipt, completed.receipt);
    assert.deepEqual(await sealed(), acknowledgedPayload);
  });
});

test('native receipt queue starts on consented acceptance and claims one correctly scoped Telegram send', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings, pool } = fixture;
    const receipts = new EventBookingReceipts(pool, key, bookings);
    const { input } = await makeOfferInputs(fixture, 'receipt');
    const preview = await bookings.prepare(owner, input);
    assert.ok(preview);
    assert.equal(await receipts.status(owner, preview.id), null);
    assert.equal((await bookings.offer(owner, preview.id))?.state, 'offered');
    assert.equal(await receipts.status(owner, preview.id), null);
    assert.equal((await bookings.decide(supplier, preview.id, 'accept'))?.state, 'confirmed');
    assert.equal(await receipts.status(owner, preview.id), 'pending');
    assert.equal(await receipts.status(supplier, preview.id), null);
    assert.equal(await receipts.status({ ...owner, accountId: unrelatedBotSupplier.accountId }, preview.id), null);
    const sent: Array<[string, string]> = [];
    const delivery = { canSend: async () => true, send: async (chatId: string, text: string) => {
      sent.push([chatId, text]);
      return { messageId: 120 };
    } };
    await receipts.dispatch(stranger, delivery, preview.id);
    await receipts.dispatch(supplier, delivery, preview.id);
    assert.equal(sent.length, 0);
    await Promise.all([receipts.dispatch(owner, delivery, preview.id), receipts.dispatch(owner, delivery)]);
    await bookings.decide(supplier, preview.id, 'accept');
    await receipts.dispatch(owner, delivery, preview.id);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.[0], owner.senderId);
    assert.match(sent[0]![1], /Booking confirmed by the supplier\.[\s\S]+Booking verification fixture/u);
    assert.match(sent[0]![1], new RegExp(`${tap('event_booking', preview.id)}`, 'u'));
    assert.doesNotMatch(sent[0]![1], /82,000|Deposit|Fixture photographer/u);
    assert.equal(await receipts.status(owner, preview.id), 'sent');
    const { rows } = await pool.query('SELECT attempts, message_id FROM event_booking_owner_receipts WHERE booking_id = $1', [preview.id]);
    assert.deepEqual(rows, [{ attempts: 1, message_id: '120' }]);
  });
});

test('native scheduler resumes an interrupted Calendar preparation on the original account', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings, pool } = fixture;
    const { input } = await makeOfferInputs(fixture, 'calendar-restart');
    const booked = await confirmBooking(fixture, input);
    const first = await bookings.claimCalendar(owner, booked.id);
    assert.ok(first?.token);
    let reads = 0;
    let writes = 0;
    const expected = { id: 'restarted-calendar-id', title: booked.eventTitle, status: 'confirmed' as const, visibility: 'private' as const,
      start: booked.start, end: booked.end, timeZone: booked.timezone };
    const options = { store: bookings, checkAccess: async () => {}, google: async () => ({
      binding: booked.calendarBinding,
      readPrimaryBusy: async () => { reads++; return []; },
      createEvent: async () => { writes++; return expected; },
      findEventByOperation: async () => writes === 1 ? expected : null,
    }) };
    await recoverBookingCalendarPreparations(owner, options);
    assert.equal(writes, 0);
    await pool.query("UPDATE event_bookings SET calendar_claim_until = statement_timestamp() - interval '1 second' WHERE id = $1", [booked.id]);
    await recoverBookingCalendarPreparations(stranger, options);
    assert.equal(writes, 0);
    await Promise.all([recoverBookingCalendarPreparations(owner, options), recoverBookingCalendarPreparations(owner, options)]);
    assert.deepEqual([reads, writes], [1, 1]);
    assert.equal(await bookings.beginCalendarDispatch(owner, booked.id, first.token), false);
    assert.equal((await bookings.get(owner, booked.id))?.calendar?.id, expected.id);
  });
});

test('installing the receipt queue leaves older confirmations untouched', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    await fixture.pool.query('ALTER TABLE event_bookings DISABLE TRIGGER event_booking_owner_receipt_queue');
    const input = await makeOfferInputs(fixture, 'historical-receipt');
    const legacy = await confirmBooking(fixture, input.input);
    const base = new URL('../../migrations/', import.meta.url);
    await fixture.pool.query(await readFile(new URL('029_event_booking_owner_receipt.sql', base), 'utf8'));
    const receipts = new EventBookingReceipts(fixture.pool, key, fixture.bookings);
    assert.equal(await receipts.status(owner, legacy.id), null);
    await receipts.dispatch(owner, { canSend: async () => true,
      send: async () => assert.fail('Migration replay must not send messages for historical bookings') });
  });
});

test('native receipt recovery retries definite rate limits and preserves uncertain attempts', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings, pool } = fixture;
    const receipts = new EventBookingReceipts(pool, key, bookings);
    const first = await makeOfferInputs(fixture, 'retry-receipt');
    const booked = await confirmBooking(fixture, first.input);
    let sends = 0;
    const throttled = { canSend: async () => true, send: async () => {
      sends++;
      throw new TelegramBotApiError('Fixture rate limit', 429, 30);
    } };
    await receipts.dispatch(owner, throttled, booked.id);
    await receipts.dispatch(owner, throttled, booked.id);
    assert.equal(sends, 1);
    assert.equal(await receipts.status(owner, booked.id), 'retryable');
    await pool.query("UPDATE event_booking_owner_receipts SET next_attempt_at = statement_timestamp() - interval '1 second' WHERE booking_id = $1", [booked.id]);
    await receipts.dispatch(owner, throttled, booked.id);
    await receipts.dispatch(owner, throttled, booked.id);
    assert.equal(sends, 2);
    assert.equal(await receipts.status(owner, booked.id), 'rejected');

    const second = await makeOfferInputs(fixture, 'uncertain-receipt');
    const uncertain = await confirmBooking(fixture, second.input);
    const lost = { canSend: async () => true, send: async () => {
      sends++;
      throw new Error('Simulated lost Telegram receipt');
    } };
    await receipts.dispatch(owner, lost, uncertain.id);
    await receipts.dispatch(owner, lost, uncertain.id);
    assert.equal(sends, 3);
    assert.equal(await receipts.status(owner, uncertain.id), 'uncertain');

    const third = await makeOfferInputs(fixture, 'stale-receipt');
    const stale = await confirmBooking(fixture, third.input);
    await pool.query(`UPDATE event_booking_owner_receipts SET state = 'sending', attempts = 1,
      updated_at = statement_timestamp() - interval '3 minutes' WHERE booking_id = $1`, [stale.id]);
    assert.equal(await receipts.status(owner, stale.id), 'uncertain');
    await receipts.dispatch(owner, throttled, stale.id);
    assert.equal(sends, 3);
  });
});

test('native receipt delivery stops on revocation and removes its queue on erasure', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings, briefs, pool } = fixture;
    const inputs = await makeOfferInputs(fixture, 'erased-receipt');
    const booked = await confirmBooking(fixture, inputs.input);
    const receipts = new EventBookingReceipts(pool, key, bookings);
    let checks = 0;
    await receipts.dispatch(owner, { canSend: async () => ++checks < 3,
      send: async () => assert.fail('No Telegram send after owner access was revoked') }, booked.id);
    assert.equal(await receipts.status(owner, booked.id), 'pending');
    checks = 0;
    await receipts.dispatch(owner, { canSend: async () => {
      if (++checks === 3) assert.equal(await briefs.delete(owner, inputs.brief.id, inputs.brief.version), true);
      return true;
    }, send: async () => assert.fail('No Telegram send after erasing the brief') }, booked.id);
    assert.equal(await receipts.status(owner, booked.id), null);
    assert.equal((await pool.query('SELECT 1 FROM event_booking_owner_receipts WHERE booking_id = $1', [booked.id])).rowCount, 0);
  });
});

test('native a booking issue blocks a fresh Calendar claim, and erasure removes the correct records', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings, briefs, pool } = fixture;
    const issueInputs = await makeOfferInputs(fixture, 'issue');
    const booked = await confirmBooking(fixture, issueInputs.input);
    const reported = await bookings.reportIssue(supplier, booked.id, 'supplier', 'Supplier requests an alternate time.', 'telegram:alternate-time');
    assert.ok(reported?.kind === 'saved');
    assert.equal((await bookings.get(owner, booked.id))?.issue, 'Supplier requests an alternate time.');
    assert.equal(await bookings.claimCalendar(owner, booked.id), null);
    assert.equal((await bookings.get(owner, booked.id))?.calendarState, 'pending');
    assert.equal(await briefs.delete(owner, issueInputs.brief.id, issueInputs.brief.version), true);
    assert.equal(await bookings.get(owner, booked.id), null);
    assert.equal(await bookings.guest(supplier, booked.id), null);

    const eraseInputs = await makeOfferInputs(fixture, 'erase');
    const toErase = await confirmBooking(fixture, eraseInputs.input);
    await deleteEventBookings(pool, privacySubject(key, 'telegram', stranger.accountId, stranger.senderId));
    assert.equal((await bookings.get(owner, toErase.id))?.state, 'confirmed');
    await deleteEventBookings(pool, privacySubject(key, 'telegram', supplier.accountId, supplier.senderId));
    assert.equal(await bookings.get(owner, toErase.id), null);
    assert.ok(await briefs.get(owner, eraseInputs.brief.id));

    const retainInputs = await makeOfferInputs(fixture, 'retention');
    const past = await confirmBooking(fixture, retainInputs.input);
    await pool.query("UPDATE event_sourcing_briefs SET expires_at = statement_timestamp() - interval '1 day' WHERE id = $1",
      [retainInputs.brief.id]);
    assert.equal(await briefs.get(owner, retainInputs.brief.id), null);
    await briefs.purge();
    assert.equal((await bookings.get(owner, past.id))?.state, 'confirmed');
    assert.equal((await pool.query('SELECT 1 FROM event_sourcing_briefs WHERE id = $1', [retainInputs.brief.id])).rowCount, 1);
    await pool.query(`UPDATE event_bookings SET expires_at = statement_timestamp() - interval '2 days',
      retained_until = statement_timestamp() - interval '1 day' WHERE id = $1`, [past.id]);
    assert.equal(await bookings.get(owner, past.id), null);
    await bookings.purge();
    assert.equal((await pool.query('SELECT 1 FROM event_bookings WHERE id = $1', [past.id])).rowCount, 0);
    await briefs.purge();
    assert.equal((await pool.query('SELECT 1 FROM event_sourcing_briefs WHERE id = $1', [retainInputs.brief.id])).rowCount, 0);
  });
});

test('native cancellation scopes one immutable approval and fences Calendar write retries', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings, pool } = fixture;
    const { verified } = await verifyBooking(fixture, 'cancel');
    const id = verified.id;
    const etag = '"fixture-version-1"';
    assert.equal(await bookings.prepareCancellation(stranger, id, etag), null);
    assert.equal(await bookings.prepareCancellation(supplier, id, etag), null);
    assert.equal(await bookings.prepareCancellation(owner, id, `${etag}\n`), null);
    const [preview, replay] = await Promise.all([
      bookings.prepareCancellation(owner, id, etag), bookings.prepareCancellation(owner, id, etag),
    ]);
    assert.ok(preview?.cancellation);
    assert.deepEqual(replay, preview);
    const request = preview.cancellation;
    assert.equal(request.etag, etag);
    assert.equal(request.state, 'preview');
    assert.ok(Date.parse(request.expiresAt) <= Date.parse(verified.start));
    assert.ok(Date.parse(request.expiresAt) - fixture.now.getTime() < 24 * hour + 60_000);
    assert.equal(await bookings.prepareCancellation(owner, id, '"fixture-version-2"'), null);
    assert.equal(await bookings.decideCancellation(supplier, id, request.id, 'accept'), null);
    assert.equal(await bookings.offerCancellation(supplier, id, request.id), null);
    assert.equal(await bookings.claimCancellation(owner, id, request.id), null);

    const offered = await bookings.offerCancellation(owner, id, request.id);
    assert.equal(offered?.cancellation?.state, 'offered');
    assert.deepEqual(await bookings.offerCancellation(owner, id, request.id), offered);
    for (const other of [owner, stranger, unrelatedBotSupplier]) {
      assert.equal(await bookings.decideCancellation(other, id, request.id, 'accept'), null);
    }
    const agreed = await bookings.decideCancellation(supplier, id, request.id, 'accept');
    assert.equal(agreed?.cancellation?.state, 'accepted');
    assert.equal(await bookings.decideCancellation(supplier, id, request.id, 'decline'), null);
    assert.deepEqual(await bookings.decideCancellation(supplier, id, request.id, 'accept'), agreed);
    assert.equal(await bookings.withdrawCancellation(owner, id, request.id), null);
    assert.equal(await bookings.finishCancellation(owner, id, request.id), null);
    assert.equal(await bookings.claimCancellation(supplier, id, request.id), null);
    assert.equal(await bookings.progress(owner, id, 'ready'), null);
    assert.equal(await bookings.progress(supplier, id, 'delivered'), null);

    assert.ok(agreed);
    await expireBookingChange(fixture, agreed);
    const attempts = await Promise.all([
      bookings.claimCancellation(owner, id, request.id), bookings.claimCancellation(owner, id, request.id),
    ]);
    assert.equal(attempts.filter((attempt) => attempt?.claimed).length, 1);
    assert.ok(attempts.every((attempt) => attempt?.booking.cancellation?.state === 'writing'));
    const token = attempts.find((attempt) => attempt?.claimed)?.token;
    assert.ok(token);
    assert.equal(Object.hasOwn((await bookings.get(owner, id))!.cancellation!, 'claimToken'), false);
    assert.equal(await bookings.resetCancellation(stranger, id, request.id, token), null);
    assert.equal(await bookings.resetCancellation(owner, id, request.id, randomUUID()), null);
    assert.equal((await bookings.resetCancellation(owner, id, request.id, token))?.cancellation?.state, 'accepted');
    const retry = await bookings.claimCancellation(owner, id, request.id);
    assert.ok(retry?.claimed && retry.token);
    assert.notEqual(retry.token, token);
    assert.equal(await bookings.resetCancellation(owner, id, request.id, token), null);
    assert.equal(await bookings.finishCancellation(supplier, id, request.id), null);
    const finished = await bookings.finishCancellation(owner, id, request.id);
    assert.equal(finished?.cancellation?.state, 'cancelled');
    assert.equal(finished?.termsText, verified.termsText);
    assert.deepEqual(await bookings.finishCancellation(owner, id, request.id), finished);
    assert.deepEqual(await bookings.claimCancellation(owner, id, request.id), { booking: finished, claimed: false, token: null });
    assert.equal(await bookings.prepareCancellation(owner, id, '"fixture-version-2"'), null);
    const { rows: [persisted] } = await pool.query<{ sealed_payload: Buffer }>('SELECT sealed_payload FROM event_bookings WHERE id = $1', [id]);
    assert.ok(persisted);
    assert.equal(persisted.sealed_payload.includes(Buffer.from(etag)), false);
  });
});

test('native cancellation expires, withdraws and rejects stale capabilities after replacement or erasure', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings, briefs } = fixture;
    const { verified, brief } = await verifyBooking(fixture, 'cancellation-expiry');
    const id = verified.id;
    const first = await bookings.prepareCancellation(owner, id, '"expired-version"');
    assert.ok(first?.cancellation);
    assert.equal((await bookings.offerCancellation(owner, id, first.cancellation.id))?.cancellation?.state, 'offered');
    await expireBookingChange(fixture, first);
    assert.equal(await bookings.decideCancellation(supplier, id, first.cancellation.id, 'accept'), null);

    const second = await bookings.prepareCancellation(owner, id, '"second-version"');
    assert.ok(second?.cancellation);
    assert.notEqual(second.cancellation.id, first.cancellation.id);
    assert.equal(await bookings.offerCancellation(owner, id, first.cancellation.id), null);
    const withdrawn = await bookings.withdrawCancellation(owner, id, second.cancellation.id);
    assert.equal(withdrawn?.cancellation?.state, 'withdrawn');
    assert.deepEqual(await bookings.withdrawCancellation(owner, id, second.cancellation.id), withdrawn);
    assert.equal(await bookings.offerCancellation(owner, id, second.cancellation.id), null);

    const third = await bookings.prepareCancellation(owner, id, '"third-version"');
    assert.ok(third?.cancellation);
    assert.ok(await bookings.offerCancellation(owner, id, third.cancellation.id));
    const declined = await bookings.decideCancellation(supplier, id, third.cancellation.id, 'decline');
    assert.equal(declined?.cancellation?.state, 'declined');
    assert.deepEqual(await bookings.decideCancellation(supplier, id, third.cancellation.id, 'decline'), declined);
    assert.equal(await bookings.decideCancellation(supplier, id, third.cancellation.id, 'accept'), null);
    assert.equal(await bookings.claimCancellation(owner, id, third.cancellation.id), null);
    assert.equal(await briefs.delete(owner, brief.id, brief.version), true);
    assert.equal(await bookings.get(owner, id), null);
    assert.equal(await bookings.guest(supplier, id), null);
    assert.equal(await bookings.decideCancellation(supplier, id, third.cancellation.id, 'accept'), null);
  });
});

test('native rescheduling preserves the initial agreement, fences replay and projects successive verified slots', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings, pool, now } = fixture;
    const { verified } = await verifyBooking(fixture, 'repeat-move');
    const id = verified.id;
    const initial = bookingSlot(verified);
    const firstSlot = { start: new Date(now.getTime() + 45 * 24 * hour).toISOString(), end: new Date(now.getTime() + (45 * 24 + 1) * hour).toISOString() };
    const first = { ...firstSlot, etag: '"original-version"', expectedSlot: initial };
    assert.equal(await bookings.prepareReschedule(supplier, id, first), null);
    assert.equal(await bookings.prepareReschedule(owner, id, { ...first, expectedSlot: firstSlot }), null);
    assert.equal(await bookings.prepareReschedule(owner, id, { ...first, end: initial.end }), null);
    assert.equal(await bookings.prepareReschedule(owner, id, { ...first, ...initial }), null);
    const [preview, replay] = await Promise.all([
      bookings.prepareReschedule(owner, id, first), bookings.prepareReschedule(owner, id, first),
    ]);
    assert.ok(preview?.reschedule);
    assert.deepEqual(replay, preview);
    const firstId = preview.reschedule.id;
    assert.equal(preview.reschedule.fromStart, initial.start);
    assert.equal(preview.reschedule.toStart, firstSlot.start);
    assert.deepEqual(bookingSlot(preview), initial);
    assert.equal(await bookings.prepareReschedule(owner, id, { ...first, etag: '"stale-version"' }), null);
    assert.equal(await bookings.prepareCancellation(owner, id, first.etag), null);
    assert.equal(await bookings.decideReschedule(supplier, id, firstId, 'accept'), null);
    assert.equal(await bookings.offerReschedule(supplier, id, firstId), null);
    assert.ok(await bookings.offerReschedule(owner, id, firstId));
    for (const identity of [owner, stranger, unrelatedBotSupplier]) {
      assert.equal(await bookings.decideReschedule(identity, id, firstId, 'accept'), null);
    }
    const accepted = await bookings.decideReschedule(supplier, id, firstId, 'accept');
    assert.equal(accepted?.reschedule?.state, 'accepted');
    assert.deepEqual(bookingSlot(accepted), initial);
    assert.equal(await bookings.decideReschedule(supplier, id, firstId, 'decline'), null);
    assert.equal(await bookings.finishReschedule(owner, id, firstId), null);
    assert.equal(await bookings.progress(owner, id, 'ready'), null);
    const { rows: [retention] } = await pool.query<{ retained_until: Date }>('SELECT retained_until FROM event_bookings WHERE id = $1', [id]);
    assert.ok(retention && retention.retained_until.getTime() >= Date.parse(firstSlot.end) + 30 * 24 * hour);

    const competing = await Promise.all([bookings.claimReschedule(owner, id, firstId), bookings.claimReschedule(owner, id, firstId)]);
    assert.equal(competing.filter((claim) => claim?.claimed).length, 1);
    assert.ok(competing.every((claim) => claim?.booking.reschedule?.state === 'writing'));
    const token = competing.find((claim) => claim?.claimed)?.token;
    assert.ok(token);
    assert.equal(Object.hasOwn((await bookings.get(owner, id))!.reschedule!, 'claimToken'), false);
    assert.equal(await bookings.resetReschedule(owner, id, firstId, randomUUID()), null);
    assert.equal((await bookings.resetReschedule(owner, id, firstId, token))?.reschedule?.state, 'accepted');
    const retry = await bookings.claimReschedule(owner, id, firstId);
    assert.ok(retry?.claimed && retry.token && retry.token !== token);
    assert.equal(await bookings.resetReschedule(owner, id, firstId, token), null);
    assert.equal(await bookings.finishReschedule(supplier, id, firstId), null);
    const moved = await bookings.finishReschedule(owner, id, firstId);
    assert.equal(moved?.reschedule?.state, 'applied');
    assert.deepEqual(bookingSlot(moved), firstSlot);
    assert.deepEqual([moved.start, moved.end, moved.termsText, moved.amountMinor], [verified.start, verified.end, verified.termsText, verified.amountMinor]);
    assert.deepEqual(await bookings.finishReschedule(owner, id, firstId), moved);
    assert.equal((await bookings.progress(owner, id, 'ready'))?.ready, true);

    const secondSlot = { start: new Date(now.getTime() + 4 * hour).toISOString(), end: new Date(now.getTime() + 5 * hour).toISOString() };
    const second = await bookings.prepareReschedule(owner, id, { ...secondSlot, etag: '"next-version"', expectedSlot: firstSlot });
    assert.ok(second?.reschedule && second.reschedule.id !== firstId);
    assert.equal(second.reschedule.fromStart, firstSlot.start);
    assert.equal(second.reschedule.expiresAt, secondSlot.start);
    assert.deepEqual(bookingSlot(second), firstSlot);
    const secondId = second.reschedule.id;
    assert.equal(await bookings.decideReschedule(supplier, id, firstId, 'accept'), null);
    assert.ok(await bookings.offerReschedule(owner, id, secondId));
    assert.ok(await bookings.decideReschedule(supplier, id, secondId, 'accept'));
    assert.ok((await bookings.claimReschedule(owner, id, secondId))?.token);
    const movedAgain = await bookings.finishReschedule(owner, id, secondId);
    assert.ok(movedAgain);
    assert.deepEqual(bookingSlot(movedAgain), secondSlot);
    assert.deepEqual([movedAgain.start, movedAgain.end], [initial.start, initial.end]);
    assert.equal(await bookings.prepareCancellation(owner, id, '"next-version"', firstSlot), null);
    assert.equal((await bookings.get(owner, id))?.cancellation, undefined);
    const cancellation = await bookings.prepareCancellation(owner, id, '"latest-version"', secondSlot);
    assert.equal(cancellation?.cancellation?.expiresAt, secondSlot.start);
  });
});

test('native run sheets bind proposals and reminder consent to the verified slot and both original participants', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    let now = fixture.now;
    const bookings = new EventBookingStore(fixture.pool, key, () => now);
    const { input: offer } = await makeOfferInputs(fixture, 'execution-unverified');
    const unverified = await confirmBooking(fixture, offer);
    assert.equal(await bookings.prepareExecution(owner, unverified.id, executionInput(unverified, now)), null);

    const { verified } = await verifyBooking(fixture, 'execution-consent');
    const { id } = verified;
    const input = executionInput(verified, now);
    assert.equal(await bookings.prepareExecution(supplier, id, input), null);
    assert.equal(await bookings.prepareExecution(stranger, id, input), null);
    assert.equal(await bookings.prepareExecution(owner, id, { ...input, prepDue: now.toISOString() }), null);
    assert.equal(await bookings.prepareExecution(owner, id, { ...input, deliveryDue: input.expectedSlot.start }), null);
    assert.equal(await bookings.prepareExecution(owner, id, { ...input, venueAccess: 'x'.repeat(281) }), null);
    const wrongSlot = { ...input.expectedSlot, start: new Date(Date.parse(verified.start) + hour / 2).toISOString() };
    assert.equal(await bookings.prepareExecution(owner, id, { ...input, expectedSlot: wrongSlot }), null);
    const prepared = await bookings.prepareExecution(owner, id, input);
    const proposal = prepared?.execution?.proposal;
    assert.ok(proposal);
    assert.deepEqual(await bookings.prepareExecution(owner, id, input), prepared);
    assert.equal(await bookings.decideExecution(supplier, id, proposal.id, 'accept'), null);
    assert.equal(await bookings.decideExecution(supplier, id, proposal.id, 'share'), null);
    assert.equal(await bookings.setExecutionReminder(owner, id, proposal.id, 'owner', true), null);
    assert.equal((await bookings.decideExecution(owner, id, proposal.id, 'share'))?.execution?.proposal?.state, 'shared');
    assert.equal(await bookings.decideExecution(owner, id, proposal.id, 'accept'), null);
    assert.equal(await bookings.decideExecution(unrelatedBotSupplier, id, proposal.id, 'accept'), null);
    const accepted = await bookings.decideExecution(supplier, id, proposal.id, 'accept');
    assert.deepEqual(accepted?.execution?.active, { ...proposal, state: 'agreed' });
    assert.equal(accepted?.execution?.proposal, undefined);
    assert.equal(await bookings.setExecutionReminder(owner, id, proposal.id, 'supplier', true), null);
    assert.equal(await bookings.setExecutionReminder(supplier, id, proposal.id, 'owner', true), null);
    assert.equal((await bookings.setExecutionReminder(owner, id, proposal.id, 'owner', true))?.execution?.active?.reminders?.owner?.state, 'pending');
    assert.equal((await bookings.setExecutionReminder(supplier, id, proposal.id, 'supplier', true))?.execution?.active?.reminders?.supplier?.state, 'pending');

    now = new Date(Date.parse(input.prepDue) - hour / 2);
    const due = { bookingId: id, planId: proposal.id, role: 'owner' };
    assert.deepEqual(await bookings.dueExecutionReminders(supplier), []);
    assert.deepEqual(await bookings.dueExecutionReminders(owner), [due]);
    const claims = await Promise.all([
      bookings.claimExecutionReminder(owner, id, proposal.id, 'owner'),
      bookings.claimExecutionReminder(owner, id, proposal.id, 'owner'),
    ]);
    assert.equal(claims.filter(Boolean).length, 1);
    const claim = claims.find(Boolean);
    assert.ok(claim);
    assert.deepEqual(claim.booking.execution?.active?.reminders?.owner, { state: 'sending', scheduledAt: now.toISOString() });
    assert.equal(await bookings.verifyExecutionReminderClaim(owner, id, proposal.id, 'owner', randomUUID()), null);
    assert.equal(await bookings.verifyExecutionReminderClaim(supplier, id, proposal.id, 'owner', claim.token), null);
    assert.ok(await bookings.verifyExecutionReminderClaim(owner, id, proposal.id, 'owner', claim.token));
    assert.equal((await bookings.setExecutionReminder(owner, id, proposal.id, 'owner', false))?.execution?.active?.reminders?.owner?.state, 'off');
    assert.equal(await bookings.verifyExecutionReminderClaim(owner, id, proposal.id, 'owner', claim.token), null);
    const withheld = await bookings.finishExecutionReminder(owner, id, proposal.id, 'owner', claim.token, { state: 'withheld' });
    assert.equal(withheld?.execution?.active?.reminders?.owner?.state, 'off');
    assert.deepEqual(await bookings.dueExecutionReminders(owner), []);

    now = new Date(Date.parse(input.deliveryDue) - hour / 2);
    const first = await bookings.claimExecutionReminder(owner, id, proposal.id, 'supplier');
    assert.ok(first);
    const retryAt = new Date(now.getTime() + 30_000);
    const retry = await bookings.finishExecutionReminder(owner, id, proposal.id, 'supplier', first.token, { state: 'retryable', retryAt });
    assert.equal(retry?.execution?.active?.reminders?.supplier?.state, 'pending');
    assert.deepEqual(await bookings.dueExecutionReminders(owner), []);
    now = retryAt;
    const second = await bookings.claimExecutionReminder(owner, id, proposal.id, 'supplier');
    assert.ok(second && second.token !== first.token);
    assert.equal(await bookings.finishExecutionReminder(owner, id, proposal.id, 'supplier', first.token, { state: 'sent', messageId: 8 }), null);
    const exhausted = await bookings.finishExecutionReminder(owner, id, proposal.id, 'supplier', second.token, {
      state: 'retryable', retryAt: new Date(now.getTime() + 30_000),
    });
    assert.equal(exhausted?.execution?.active?.reminders?.supplier?.state, 'failed');
    assert.equal(await bookings.setExecutionReminder(supplier, id, proposal.id, 'supplier', true), null);
  });
});

test('native run sheet revisions retain the active plan during review and pause it during Calendar changes', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    let now = fixture.now;
    const bookings = new EventBookingStore(fixture.pool, key, () => now);
    const { verified } = await verifyBooking(fixture, 'execution-revision');
    const { id } = verified;
    const input = executionInput(verified, now);
    const original = await agreeExecution(bookings, id, input);
    assert.ok(await bookings.setExecutionReminder(owner, id, original.id, 'owner', true));
    const proposed = await bookings.prepareExecution(owner, id, { ...input, venueAccess: 'First revision.' });
    const proposal = proposed?.execution?.proposal;
    assert.ok(proposal);
    assert.ok(await bookings.decideExecution(owner, id, proposal.id, 'share'));
    const declined = await bookings.decideExecution(supplier, id, proposal.id, 'decline');
    assert.equal(declined?.execution?.active?.id, original.id);
    assert.equal(declined.execution.active.reminders?.owner?.state, 'pending');
    const renewed = await agreeExecution(bookings, id, { ...input, venueAccess: 'Second revision.' });
    assert.notEqual(renewed.id, original.id);
    assert.equal(renewed.reminders, undefined);
    assert.equal(await bookings.setExecutionReminder(owner, id, original.id, 'owner', true), null);
    assert.ok(await bookings.setExecutionReminder(owner, id, renewed.id, 'owner', true));
    assert.ok(await bookings.setExecutionReminder(supplier, id, renewed.id, 'supplier', true));

    const moveTo = { start: new Date(Date.parse(verified.start) + hour).toISOString(),
      end: new Date(Date.parse(verified.end) + hour).toISOString() };
    const move = await bookings.prepareReschedule(owner, id, { ...moveTo, etag: '"verified-before-move"', expectedSlot: input.expectedSlot });
    assert.ok(move?.reschedule);
    assert.ok(await bookings.offerReschedule(owner, id, move.reschedule.id));
    now = new Date(Date.parse(input.prepDue) - hour / 2);
    const claimed = await bookings.claimExecutionReminder(owner, id, renewed.id, 'owner');
    assert.ok(claimed);
    assert.ok(await bookings.decideReschedule(supplier, id, move.reschedule.id, 'accept'));
    assert.equal(await bookings.verifyExecutionReminderClaim(owner, id, renewed.id, 'owner', claimed.token), null);
    assert.ok(await bookings.finishExecutionReminder(owner, id, renewed.id, 'owner', claimed.token, { state: 'withheld' }));
    assert.deepEqual(await bookings.dueExecutionReminders(owner), []);
    assert.ok((await bookings.claimReschedule(owner, id, move.reschedule.id))?.token);
    const applied = await bookings.finishReschedule(owner, id, move.reschedule.id);
    assert.deepEqual(bookingSlot(applied!), moveTo);
    assert.equal(applied?.execution?.active?.id, renewed.id);
    assert.equal(applied.execution.active.invalidated, true);
    assert.deepEqual(applied.execution.active.slot, input.expectedSlot);
    const { rows } = await fixture.pool.query('SELECT execution_next_at FROM event_bookings WHERE id = $1', [id]);
    assert.equal(rows[0].execution_next_at, null);
    assert.equal(await bookings.setExecutionReminder(supplier, id, renewed.id, 'supplier', true), null);
  });
});

test('native run sheet recovery settles an abandoned send as uncertain and closes missed delivery windows', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    let now = fixture.now;
    const bookings = new EventBookingStore(fixture.pool, key, () => now);
    const { verified } = await verifyBooking(fixture, 'execution-recovery');
    const { id } = verified;
    const input = executionInput(verified, now);
    const plan = await agreeExecution(bookings, id, input);
    assert.ok(await bookings.setExecutionReminder(owner, id, plan.id, 'owner', true));
    assert.ok(await bookings.setExecutionReminder(supplier, id, plan.id, 'supplier', true));
    now = new Date(Date.parse(input.prepDue) - hour / 2);
    const abandoned = await bookings.claimExecutionReminder(owner, id, plan.id, 'owner');
    assert.ok(abandoned);
    now = new Date(now.getTime() + 120_000);
    assert.equal(await bookings.verifyExecutionReminderClaim(owner, id, plan.id, 'owner', abandoned.token), null);
    assert.deepEqual(await bookings.dueExecutionReminders(owner), [{ bookingId: id, planId: plan.id, role: 'owner' }]);
    assert.equal(await bookings.claimExecutionReminder(owner, id, plan.id, 'owner'), null);
    assert.equal((await bookings.get(owner, id))?.execution?.active?.reminders?.owner?.state, 'uncertain');
    assert.equal(await bookings.finishExecutionReminder(owner, id, plan.id, 'owner', abandoned.token, { state: 'sent', messageId: 12 }), null);
    now = new Date(Date.parse(input.deliveryDue) - hour / 2 + 300_000);
    assert.equal(await bookings.claimExecutionReminder(owner, id, plan.id, 'supplier'), null);
    assert.equal((await bookings.guest(supplier, id))?.execution?.active?.reminders?.supplier?.state, 'missed');
    assert.deepEqual(await bookings.dueExecutionReminders(owner), []);
  });
});

test('native rescheduling excludes live cancellation, expires and preserves erasure', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings, briefs, now } = fixture;
    const { verified, brief } = await verifyBooking(fixture, 'expired-move');
    const id = verified.id;
    const input = { start: new Date(now.getTime() + 60 * hour).toISOString(), end: new Date(now.getTime() + 61 * hour).toISOString(), etag: '"reviewed-version"' };
    const cancelled = await bookings.prepareCancellation(owner, id, input.etag);
    assert.ok(cancelled?.cancellation);
    assert.equal(await bookings.prepareReschedule(owner, id, input), null);
    assert.ok(await bookings.withdrawCancellation(owner, id, cancelled.cancellation.id));
    const preview = await bookings.prepareReschedule(owner, id, input);
    assert.ok(preview?.reschedule);
    assert.ok(await bookings.offerReschedule(owner, id, preview.reschedule.id));
    await expireBookingChange(fixture, preview, 'reschedule');
    assert.equal(await bookings.decideReschedule(supplier, id, preview.reschedule.id, 'accept'), null);
    assert.equal(await bookings.offerReschedule(owner, id, preview.reschedule.id), null);
    const renewed = await bookings.prepareReschedule(owner, id, { ...input, etag: '"current-version"' });
    assert.ok(renewed?.reschedule && renewed.reschedule.id !== preview.reschedule.id);
    assert.equal(await bookings.withdrawReschedule(stranger, id, renewed.reschedule.id), null);
    assert.ok(await bookings.offerReschedule(owner, id, renewed.reschedule.id));
    const declined = await bookings.decideReschedule(supplier, id, renewed.reschedule.id, 'decline');
    assert.equal(declined?.reschedule?.state, 'declined');
    assert.deepEqual(bookingSlot(declined), bookingSlot(verified));
    assert.ok(await bookings.prepareCancellation(owner, id, input.etag));
    assert.equal(await briefs.delete(owner, brief.id, brief.version), true);
    assert.equal(await bookings.get(owner, id), null);
    assert.equal(await bookings.guest(supplier, id), null);
    assert.equal(await bookings.decideReschedule(supplier, id, renewed.reschedule.id, 'accept'), null);
  });
});

test('native definitively rejected reschedule preserves the verified slot and releases competing changes', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings, now } = fixture;
    const { verified } = await verifyBooking(fixture, 'close-unapplied-move');
    const id = verified.id;
    const slot = bookingSlot(verified);
    const proposed = { start: new Date(now.getTime() + 52 * hour).toISOString(), end: new Date(now.getTime() + 53 * hour).toISOString() };
    const preview = await bookings.prepareReschedule(owner, id, { ...proposed, etag: '"original-version"' });
    assert.ok(preview?.reschedule);
    const request = preview.reschedule.id;
    assert.equal(await bookings.failReschedule(owner, id, request, 'stale'), null);
    assert.ok(await bookings.offerReschedule(owner, id, request));
    assert.ok(await bookings.decideReschedule(supplier, id, request, 'accept'));
    assert.equal(await bookings.failReschedule(stranger, id, request, 'stale'), null);
    assert.equal(await bookings.failReschedule(owner, id, request, 'stale', randomUUID()), null);
    const stale = await bookings.failReschedule(owner, id, request, 'stale');
    assert.ok(stale?.reschedule);
    assert.equal(stale.reschedule.state, 'unapplied');
    assert.equal(stale.reschedule.failure, 'stale');
    assert.equal(stale.reschedule.toStart, proposed.start);
    assert.deepEqual(bookingSlot(stale), slot);
    assert.deepEqual(await bookings.decideReschedule(supplier, id, request, 'accept'), stale);
    assert.equal(await bookings.claimReschedule(owner, id, request), null);
    assert.equal(await bookings.finishReschedule(owner, id, request), null);
    assert.equal((await bookings.progress(owner, id, 'ready'))?.ready, true);

    const fresh = await bookings.prepareReschedule(owner, id, { ...proposed, etag: '"reviewed-version"', expectedSlot: slot });
    assert.ok(fresh?.reschedule && fresh.reschedule.id !== request);
    const next = fresh.reschedule.id;
    assert.equal(await bookings.failReschedule(owner, id, request, 'stale'), null);
    assert.ok(await bookings.offerReschedule(owner, id, next));
    assert.ok(await bookings.decideReschedule(supplier, id, next, 'accept'));
    const claimed = await bookings.claimReschedule(owner, id, next);
    assert.ok(claimed?.token);
    assert.equal(await bookings.failReschedule(owner, id, next, 'stale'), null);
    assert.equal(await bookings.failReschedule(owner, id, next, 'stale', randomUUID()), null);
    assert.equal(await bookings.prepareCancellation(owner, id, '"new-version"', slot), null);
    const rejected = await bookings.failReschedule(owner, id, next, 'stale', claimed.token);
    assert.ok(rejected?.reschedule);
    assert.equal(rejected.reschedule.state, 'unapplied');
    assert.equal(rejected.reschedule.failure, 'stale');
    assert.deepEqual(bookingSlot(rejected), slot);
    assert.ok(await bookings.prepareCancellation(owner, id, '"new-version"', slot));
  });
});

test('native reschedule cutoff closes an unclaimed agreement and keeps an uncertain dispatch reserved', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings, now } = fixture;
    const propose = async (source: string) => {
      const { verified } = await verifyBooking(fixture, source);
      const preview = await bookings.prepareReschedule(owner, verified.id, {
        start: new Date(now.getTime() + hour).toISOString(), end: new Date(now.getTime() + 2 * hour).toISOString(), etag: '"original-version"',
      });
      assert.ok(preview?.reschedule);
      const request = preview.reschedule.id;
      assert.ok(await bookings.offerReschedule(owner, verified.id, request));
      assert.ok(await bookings.decideReschedule(supplier, verified.id, request, 'accept'));
      return { verified, request };
    };
    const past = { toStart: new Date(now.getTime() - hour).toISOString(), toEnd: now.toISOString() };
    const idle = await propose('unclaimed-move-cutoff');
    await expireBookingChange(fixture, idle.verified, 'reschedule');
    assert.equal(await bookings.failReschedule(owner, idle.verified.id, idle.request, 'expired'), null);
    await rewriteBookingChange(fixture, idle.verified, 'reschedule', past);
    const expired = await bookings.failReschedule(owner, idle.verified.id, idle.request, 'expired');
    assert.ok(expired?.reschedule);
    assert.equal(expired.reschedule.state, 'unapplied');
    assert.equal(expired.reschedule.failure, 'expired');
    assert.deepEqual(bookingSlot(expired), bookingSlot(idle.verified));
    assert.ok(await bookings.prepareCancellation(owner, idle.verified.id, '"original-version"', bookingSlot(idle.verified)));

    const writing = await propose('unverified-move-cutoff');
    const dispatched = await bookings.claimReschedule(owner, writing.verified.id, writing.request);
    assert.ok(dispatched?.token);
    await rewriteBookingChange(fixture, writing.verified, 'reschedule', past);
    assert.equal(await bookings.failReschedule(owner, writing.verified.id, writing.request, 'expired'), null);
    assert.equal(await bookings.failReschedule(owner, writing.verified.id, writing.request, 'expired', dispatched.token), null);
    assert.equal((await bookings.get(owner, writing.verified.id))?.reschedule?.state, 'writing');
    assert.equal(await bookings.prepareCancellation(owner, writing.verified.id, '"original-version"', bookingSlot(writing.verified)), null);
    assert.equal((await bookings.claimReschedule(owner, writing.verified.id, writing.request))?.claimed, false);
  });
});

test('native move acceptance and checklist completion cannot both advance', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings, now } = fixture;
    const { verified } = await verifyBooking(fixture, 'move-completion-race');
    const id = verified.id;
    assert.ok(await bookings.progress(owner, id, 'ready'));
    assert.ok(await bookings.progress(supplier, id, 'delivered'));
    const next = { start: new Date(now.getTime() + 60 * hour).toISOString(), end: new Date(now.getTime() + 61 * hour).toISOString(), etag: '"original-version"' };
    const preview = await bookings.prepareReschedule(owner, id, next);
    assert.ok(preview?.reschedule);
    const requestId = preview.reschedule.id;
    assert.ok(await bookings.offerReschedule(owner, id, requestId));
    const [completed, agreed] = await Promise.all([
      bookings.progress(owner, id, 'complete'), bookings.decideReschedule(supplier, id, requestId, 'accept'),
    ]);
    assert.equal(Number(Boolean(completed)) + Number(Boolean(agreed)), 1);
    if (completed) {
      assert.equal(await bookings.claimReschedule(owner, id, requestId), null);
      assert.equal(await bookings.decideReschedule(supplier, id, requestId, 'accept'), null);
    } else {
      assert.equal(await bookings.progress(owner, id, 'complete'), null);
      assert.ok((await bookings.claimReschedule(owner, id, requestId))?.token);
      assert.equal((await bookings.finishReschedule(owner, id, requestId))?.reschedule?.state, 'applied');
      assert.equal((await bookings.progress(owner, id, 'complete'))?.complete, true);
    }
  });
});

test('native cancellation verifies existing provider evidence only while organizer access is active', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings } = fixture;
    const { verified } = await verifyBooking(fixture, 'cancel-reconciliation');
    const preview = await bookings.prepareCancellation(owner, verified.id, '"reviewed-version"');
    assert.ok(preview?.cancellation);
    const request = preview.cancellation.id;
    assert.ok(await bookings.offerCancellation(owner, verified.id, request));
    assert.ok(await bookings.decideCancellation(supplier, verified.id, request, 'accept'));
    let active = true;
    let reads = 0;
    const status: ChannelEvent = { ...owner, provider: 'telegram', chatId: owner.senderId, eventId: 'status-fixture',
      provenance: 'direct', receivedAt: fixture.now.toISOString(), input: { kind: 'text', text: `/event-cancel-status ${verified.id}` } };
    const options = { store: bookings, checkLease: async () => {}, isActive: async () => active, google: async () => ({
      binding: verified.calendarBinding,
      bookingCancellations: {
        read: async () => {
          if (++reads === 1) active = false;
          return { state: 'cancelled' as const };
        },
        cancel: async () => assert.fail('Exact cancelled evidence requires no Calendar write'),
      },
    }) };
    assert.equal(await eventBookingCancellationCommand({ ...status, provenance: 'forwarded' }, options), null);
    assert.equal(reads, 0);
    assert.match((await eventBookingCancellationCommand(status, options))!.text, /Reconnect the original Google Calendar/u);
    assert.equal((await bookings.get(owner, verified.id))?.cancellation?.state, 'accepted');
    active = true;
    assert.match((await eventBookingCancellationCommand(status, options))!.text, /Cancellation verified in Google Calendar/u);
    assert.equal((await bookings.get(owner, verified.id))?.cancellation?.state, 'cancelled');
    assert.equal(reads, 2);
  });
});

test('native supplier cancellation and booking completion serialize on the same row', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings } = fixture;
    const { verified } = await verifyBooking(fixture, 'cancellation-completion');
    assert.ok(await bookings.progress(owner, verified.id, 'ready'));
    assert.ok(await bookings.progress(supplier, verified.id, 'delivered'));
    const preview = await bookings.prepareCancellation(owner, verified.id, '"immutable-version"');
    assert.ok(preview?.cancellation);
    const request = preview.cancellation.id;
    assert.ok(await bookings.offerCancellation(owner, verified.id, request));
    const [completed, cancelled] = await Promise.all([
      bookings.progress(owner, verified.id, 'complete'), bookings.decideCancellation(supplier, verified.id, request, 'accept'),
    ]);
    assert.equal(Number(Boolean(completed)) + Number(Boolean(cancelled)), 1);
    if (completed) {
      assert.equal(await bookings.decideCancellation(supplier, verified.id, request, 'accept'), null);
      assert.equal(await bookings.prepareCancellation(owner, verified.id, '"immutable-version"'), null);
    } else {
      assert.equal(await bookings.progress(owner, verified.id, 'complete'), null);
    }
  });
});

test('native verified cancellation releases one replacement on the same brief and preserves prior agreements', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings, briefs, pool } = fixture;
    const { verified } = await verifyBooking(fixture, 'initial-replacement');
    const firstOption = await makeReplacementInput(fixture, verified, stranger, 'candidate-one');
    const secondOption = await makeReplacementInput(fixture, verified, alternate, 'candidate-two');
    const previousSupplier = await makeReplacementInput(fixture, verified, supplier, 'previous-supplier');
    const briefVersion = previousSupplier.briefVersion;
    const first = { ...firstOption, briefVersion };
    const second = { ...secondOption, briefVersion };
    const { replacesBookingId: _explicitLink, ...unlinked } = first;

    assert.equal(await bookings.prepare(owner, first), null);
    const request = await agreeCancellation(fixture, verified.id);
    assert.equal(await bookings.prepare(owner, first), null);
    assert.ok((await bookings.claimCancellation(owner, verified.id, request))?.claimed);
    assert.equal(await bookings.prepare(owner, first), null);
    assert.equal((await bookings.get(owner, verified.id))?.calendarReleased, undefined);

    const [released, bareAttempt] = await Promise.all([
      bookings.finishCancellation(owner, verified.id, request), bookings.prepare(owner, unlinked),
    ]);
    assert.equal(released?.calendarReleased, true);
    assert.equal(released.cancellation?.state, 'cancelled');
    assert.equal(bareAttempt, null);
    assert.equal(await bookings.prepare(owner, unlinked), null);
    assert.equal(await bookings.prepare(owner, previousSupplier), null);
    assert.equal(await bookings.prepare(owner, { ...first, quoteId: verified.quoteId }), null);
    const { verified: foreignBrief } = await verifyBooking(fixture, 'unrelated-replacement-brief');
    assert.equal(await bookings.prepare(owner, { ...first, replacesBookingId: foreignBrief.id }), null);
    assert.equal(await bookings.prepare(stranger, first), null);
    assert.equal(await bookings.prepare({ ...owner, accountId: 'another-bot' }, first), null);

    const results = await Promise.all([bookings.prepare(owner, first), bookings.prepare(owner, second)]);
    assert.equal(results.filter(Boolean).length, 1);
    const preview = results.find((entry) => entry !== null)!;
    assert.equal(preview.replacesBookingId, verified.id);
    assert.notEqual(preview.id, verified.id);
    await assert.rejects(pool.query('UPDATE event_bookings SET calendar_cancelled_at = statement_timestamp() WHERE id = $1', [preview.id]),
      { code: '23514', constraint: 'event_booking_release_check' });
    const winningInput = preview.recipientId === stranger.senderId ? first : second;
    const winner = preview.recipientId === stranger.senderId ? stranger : alternate;
    const losingInput = winningInput === first ? second : first;
    assert.deepEqual(await bookings.prepare(owner, winningInput), preview);
    assert.equal(await bookings.prepare(owner, losingInput), null);
    assert.deepEqual(await bookings.get(owner, verified.id), released);
    assert.deepEqual(await bookings.guest(supplier, verified.id), released);
    assert.equal(await bookings.guest(winner, verified.id), null);
    assert.equal(await bookings.guest(supplier, preview.id), null);
    assert.equal(await bookings.decide(winner, preview.id, 'accept'), null);
    assert.equal((await bookings.offer(owner, preview.id))?.state, 'offered');
    assert.equal(await bookings.decide(supplier, preview.id, 'accept'), null);
    assert.equal((await bookings.decide(winner, preview.id, 'accept'))?.state, 'confirmed');
    const claim = await bookings.claimCalendar(owner, preview.id);
    assert.ok(claim?.token);
    assert.equal(await bookings.beginCalendarDispatch(owner, preview.id, claim.token), true);
    const replacement = await bookings.finishCalendar(owner, preview.id, { id: 'fixture-calendar-replacement-new' });
    assert.ok(replacement);
    assert.notEqual(replacement.calendar?.id, released.calendar?.id);
    assert.deepEqual(await bookings.prepare(owner, winningInput), replacement);

    const migrations = new URL('../../migrations/', import.meta.url);
    for (const name of ['027_event_booking.sql', '030_event_booking_replacement.sql', '030_event_booking_replacement.sql']) {
      await pool.query(await readFile(new URL(name, migrations), 'utf8'));
    }
    const replacementCancellation = await agreeCancellation(fixture, replacement.id, winner);
    assert.ok(await bookings.finishCancellation(owner, replacement.id, replacementCancellation, 'verified-existing'));
    assert.equal(await bookings.prepare(owner, losingInput), null, 'Replacement must refer to the latest cancellation');
    const later = await bookings.prepare(owner, { ...losingInput, replacesBookingId: replacement.id });
    assert.equal(later?.replacesBookingId, replacement.id);

    const brief = await briefs.get(owner, verified.briefId);
    assert.ok(brief);
    assert.ok(await briefs.delete(owner, brief.id, brief.version));
    for (const engagement of [verified.id, replacement.id, later!.id]) {
      assert.equal(await bookings.get(owner, engagement), null);
      assert.equal((await pool.query('SELECT 1 FROM event_booking_owner_receipts WHERE booking_id = $1', [engagement])).rowCount, 0);
    }
  });
});

test('native previously sealed cancellation stays reserved until the organizer adopts existing evidence', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings, pool } = fixture;
    const { verified } = await verifyBooking(fixture, 'legacy-cancelled');
    const next = await makeReplacementInput(fixture, verified, stranger, 'legacy-replacement');
    const request = await agreeCancellation(fixture, verified.id);
    const agreed = await bookings.get(owner, verified.id);
    assert.ok(agreed);
    await rewriteBookingChange(fixture, agreed, 'cancellation', { state: 'cancelled' });
    await pool.query(await readFile(new URL('../../migrations/030_event_booking_replacement.sql', import.meta.url), 'utf8'));
    const stored = await bookings.get(owner, verified.id);
    assert.equal(stored?.cancellation?.state, 'cancelled');
    assert.equal(stored.calendarReleased, undefined);
    assert.equal(await bookings.prepare(owner, next), null);
    assert.equal(await bookings.finishCancellation(supplier, verified.id, request), null);
    assert.equal(await bookings.finishCancellation(owner, verified.id, randomUUID()), null);

    let active = false;
    const options = { store: bookings, checkLease: async () => {}, isActive: async () => active,
      google: async () => assert.fail('An authenticated historical cancellation already carries the required evidence') };
    const status: ChannelEvent = { ...owner, provider: 'telegram', chatId: owner.senderId, eventId: 'legacy-adoption-fixture',
      provenance: 'direct', receivedAt: fixture.now.toISOString(), input: { kind: 'text', text: `/event-cancel-status ${verified.id}` } };
    await eventBookingCancellationCommand(status, options);
    assert.equal((await bookings.get(owner, verified.id))?.calendarReleased, undefined);
    active = true;
    await eventBookingCancellationCommand(status, options);
    const adopted = await bookings.get(owner, verified.id);
    assert.equal(adopted?.calendarReleased, true);
    const releaseTime = async () => (await pool.query<{ calendar_cancelled_at: Date }>(
      'SELECT calendar_cancelled_at FROM event_bookings WHERE id = $1', [verified.id])).rows[0]?.calendar_cancelled_at;
    const beforeReplay = await releaseTime();
    assert.ok(beforeReplay);
    await eventBookingCancellationCommand(status, options);
    assert.deepEqual(await releaseTime(), beforeReplay);
    assert.ok(await bookings.prepare(owner, next));
  });
});

test('native terminal cancellation permits review without releasing the original supplier', { skip: !nativeUrl }, async () => {
  await withStore(async (fixture) => {
    const { bookings } = fixture;
    const { verified } = await verifyBooking(fixture, 'unapplied-cancellation');
    const replacement = await makeReplacementInput(fixture, verified, stranger, 'blocked-replacement');
    const request = await agreeCancellation(fixture, verified.id);
    assert.equal(await bookings.failCancellation(owner, verified.id, request, 'expired'), null);
    assert.equal(await bookings.failCancellation(stranger, verified.id, request, 'stale'), null);
    const closedBeforeSend = await bookings.failCancellation(owner, verified.id, request, 'stale');
    assert.equal(closedBeforeSend?.cancellation?.state, 'unapplied');
    assert.equal(closedBeforeSend.cancellation.failure, 'stale');
    assert.deepEqual(await bookings.decideCancellation(supplier, verified.id, request, 'accept'), closedBeforeSend);
    assert.equal(await bookings.finishCancellation(owner, verified.id, request, 'verified-existing'), null);
    assert.equal(await bookings.prepare(owner, replacement), null);

    const retry = await agreeCancellation(fixture, verified.id);
    assert.notEqual(retry, request);
    const claim = await bookings.claimCancellation(owner, verified.id, retry);
    assert.ok(claim?.token);
    assert.equal(await bookings.failCancellation(owner, verified.id, retry, 'stale'), null);
    assert.equal(await bookings.failCancellation(owner, verified.id, retry, 'stale', randomUUID()), null);
    assert.equal(await bookings.failCancellation(owner, verified.id, retry, 'expired', claim.token), null);
    assert.equal(await bookings.prepare(owner, replacement), null);
    const rejected = await bookings.failCancellation(owner, verified.id, retry, 'stale', claim.token);
    assert.equal(rejected?.cancellation?.state, 'unapplied');
    assert.equal(rejected.calendarReleased, undefined);
    assert.equal(await bookings.prepare(owner, replacement), null);
    assert.ok(await bookings.progress(owner, verified.id, 'ready'));

    const past = await agreeCancellation(fixture, verified.id);
    await rewriteBookingChange(fixture, verified, 'currentSlot', {
      start: new Date(fixture.now.getTime() - 2 * hour).toISOString(),
      end: new Date(fixture.now.getTime() - hour).toISOString(),
    });
    assert.equal(await bookings.claimCancellation(owner, verified.id, past), null);
    const expired = await bookings.failCancellation(owner, verified.id, past, 'expired');
    assert.equal(expired?.cancellation?.state, 'unapplied');
    assert.equal(expired.cancellation.failure, 'expired');
    assert.equal(expired.calendarReleased, undefined);
    assert.equal(await bookings.prepare(owner, replacement), null);
  });
});
