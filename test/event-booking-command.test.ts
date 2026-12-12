import { tap } from '../src/commands.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { packBookingRequestId } from '../src/event-booking-change-chat.js';
import { eventBookingCommand } from '../src/event-booking.js';
import { bookingReviewButton, parseBookingReview } from '../src/event-booking-review.js';
import { quoteScopeKey, type EventQuote } from '../src/event-quote-terms.js';
import { GoogleApiError, type GoogleEvent, type GoogleEventInput } from '../src/google-api.js';
import { TelegramBotApiError } from '../src/telegram.js';

type Options = Parameters<typeof eventBookingCommand>[1];
type Brief = NonNullable<Awaited<ReturnType<Options['briefs']['get']>>>;
type Contact = NonNullable<Awaited<ReturnType<Options['suppliers']['get']>>>;
type Booking = NonNullable<Awaited<ReturnType<Options['store']['get']>>>;

const now = new Date('2026-11-24T08:00:00.000Z');
const owner = { accountId: 'booking-fixture-bot', senderId: '101' };
const supplier = { accountId: 'booking-fixture-bot', senderId: '202' };
const stranger = { accountId: 'booking-fixture-bot', senderId: '303' };
const briefId = '6e9a0313-d26f-43c9-ae16-913b2e7fd60d';
const contactId = 'ff62a09e-6904-4855-bc49-dd2075e99ff5';
const bookingId = 'd6364e90-a227-4721-bbe3-90dac50d347e';
const quoteId = '93b3bf42-eb24-4885-8530-02643650c754';
const timezone = 'Asia/Almaty';
const title = 'Private organizer event name';
const deliverables = '30 edited photos and one gallery';
const cancellation = 'Refund if cancelled at least 48 hours ahead';
const calendarBinding = 'organizer-calendar-account';
const lead = { id: 'studio-booking-fixture', name: 'Almaty Studio Fixture', sourceUrl: 'https://portfolio.example.invalid/events',
  sourceKind: 'portfolio' as const, observedOn: '2026-11-24', city: 'Almaty', evidence: 'Public event photography portfolio.' };

function brief(overrides: Partial<Brief> = {}): Brief {
  return { id: briefId, version: 5, title, city: 'Almaty', timezone, role: 'photographer', budgetKzt: 85_000,
    start: '2026-12-03T13:00:00.000Z', end: '2026-12-03T15:00:00.000Z', replyBy: '2026-12-01T13:00:00.000Z',
    deliverables, leads: [lead], ...overrides };
}

function quote(overrides: Partial<EventQuote> = {}): EventQuote {
  return { id: quoteId, leadId: lead.id, amountMinor: 7_500_025, depositMinor: 2_000_010, coverageMinutes: 120,
    expiresAt: '2026-12-01T10:00:00.000Z', taxes: 'included', travel: 'included', scope: 'matches', deliverables,
    cancellation, evidence: 'Written offer for the same two hours and deliverables.', evidenceKind: 'selected-forward',
    scopeKey: quoteScopeKey(brief()), observedAt: now.toISOString(), ...overrides };
}

function contact(overrides: Partial<Contact> = {}): Contact {
  return { id: contactId, briefId, leadId: lead.id, leadName: lead.name, scopeKey: quoteScopeKey(brief()),
    capMinor: 8_500_000, limit: 2, token: 'O4eaF2xqc4kL5NSv5qXvgLK-DdnVUqkg', expiresAt: new Date(brief().replyBy),
    state: 'bound', version: 3, recipientId: supplier.senderId, attempts: [], replies: [], ...overrides };
}

function message(text: string, identity = owner, eventId = 'booking-fixture-1'): ChannelEvent {
  return { provider: 'telegram', ...identity, eventId, receivedAt: now.toISOString(), chatId: identity.senderId,
    provenance: 'direct', input: { kind: 'text', text } };
}

function click(data: string, identity = owner, eventId = 'booking-fixture-click'): ChannelEvent {
  return { ...message('', identity, eventId), input: { kind: 'decision', callbackId: 'fixture-callback', data } };
}

function sameIdentity(actual: typeof owner, expected: typeof owner): boolean {
  return actual.accountId === expected.accountId && actual.senderId === expected.senderId;
}

function button(reply: Awaited<ReturnType<typeof eventBookingCommand>>, data: string): string {
  assert.ok(reply?.text);
  const selected = reply.buttons?.find((item) => item.data === data);
  assert.ok(selected, `Missing ${data} button`);
  assert.ok(Buffer.byteLength(selected.data, 'utf8') <= 64);
  return selected.data;
}

const previewCommand = `/event-book ${contactId} ${quoteId}`;
const statusCommand = `/event-booking ${bookingId}`;
const supplierViewCommand = `/supplier-booking ${bookingId}`;
const approvalData = `bo:${bookingId}`;
const acceptData = `ba:${bookingId}:accept`;
const declineData = `ba:${bookingId}:decline`;

test('a signed status button prepares only the exact booking and does not synchronize a confirmed replay', async () => {
  const run = fixture();
  const key = Buffer.alloc(32, 41);
  run.options.approvalKey = key;
  const data = bookingReviewButton(key, owner, brief(), contact(), quote());
  assert.equal(Buffer.byteLength(data, 'utf8'), 64);
  assert.deepEqual(parseBookingReview(data), { contactId, quoteId });
  assert.equal(parseBookingReview(data + '\n'), null);
  const preview = await eventBookingCommand(click(data), run.options);
  button(preview, approvalData);
  assert.equal(run.read()?.quoteId, quoteId);
  assert.equal(run.read()?.contactId, contactId);
  assert.equal(run.sent.length, 0);
  assert.equal(run.created.length, 0);
  assert.equal((await eventBookingCommand(click(data), run.options))?.buttons?.[0]?.data, approvalData);

  await eventBookingCommand(click(approvalData), run.options);
  run.setReadVisibility(false);
  await eventBookingCommand(click(acceptData, supplier), run.options);
  assert.equal(run.read()?.state, 'confirmed');
  assert.notEqual(run.read()?.calendarState, 'verified');
  const counts = [run.sent.length, run.created.length, run.lookedUp.length];
  const replay = await eventBookingCommand(click(data), run.options);
  assert.match(replay?.text ?? '', new RegExp(`${tap('event_booking', bookingId)}`, 'u'));
  assert.equal(replay?.buttons, undefined);
  assert.deepEqual([run.sent.length, run.created.length, run.lookedUp.length], counts);
});

test('an old, tampered, foreign or forwarded review button cannot prepare a booking', async () => {
  const run = fixture();
  const key = Buffer.alloc(32, 41);
  run.options.approvalKey = key;
  const data = bookingReviewButton(key, owner, brief(), contact(), quote());
  const tampered = data.slice(0, -1) + (data.endsWith('A') ? 'B' : 'A');
  const rejected = await eventBookingCommand(click(tampered), run.options);
  assert.match(rejected?.text ?? '', /no longer current/u);
  assert.equal((await eventBookingCommand(click(data, stranger), run.options))?.buttons, undefined);
  assert.equal(await eventBookingCommand({ ...click(data), provenance: 'forwarded' }, run.options), null);
  run.setBrief({ version: 6, budgetKzt: 84_000 });
  assert.match((await eventBookingCommand(click(data), run.options))?.text ?? '', /no longer current/u);
  assert.equal(run.read(), null);
  assert.equal(run.sent.length, 0);
  assert.equal(run.created.length, 0);
});

test('replacement preview shows the earlier moved slot only to the organizer', async () => {
  const oldFixture = fixture();
  await eventBookingCommand(message(previewCommand), oldFixture.options);
  const terms = (await oldFixture.options.store.get(owner, bookingId))!;
  const previousId = randomUUID();
  const previous: Booking = { ...terms, id: previousId, recipientId: '404', quoteId: randomUUID(), state: 'confirmed', calendarState: 'verified',
    calendarReleased: true, currentSlot: { start: '2026-12-03T16:00:00.000Z', end: '2026-12-03T18:00:00.000Z' },
    calendar: { id: 'private-old-calendar' },
    cancellation: { id: randomUUID(), etag: '"reviewed"', expiresAt: terms.start, state: 'cancelled' } };
  const { options, sent } = fixture();
  const get = options.store.get;
  options.store.get = (identity, id) => sameIdentity(identity, owner) && id === previousId
    ? Promise.resolve(previous) : get(identity, id);

  const preview = await eventBookingCommand(message(`/event-replace ${previousId} ${contactId} ${quoteId}`), options);
  assert.match(preview?.text ?? '', /Previous booked time[^\n]*21:00[^\n]*23:00/u);
  assert.match(preview?.text ?? '', /Coverage[^\n]*18:00[^\n]*20:00/u);
  assert.equal(sent.length, 0);
  assert.equal((await options.store.get(owner, bookingId))?.replacesBookingId, previousId);

  await eventBookingCommand(click(button(preview, approvalData)), options);
  assert.equal(sent.length, 1);
  assert.ok(!sent[0]!.text.includes(previousId));
  assert.doesNotMatch(sent[0]!.text, /Previous booked time|private-old-calendar/u);
});

test('booking status shows last verified time after the reviewed cancellation version changed', async () => {
  const { options, read } = fixture();
  await eventBookingCommand(message(previewCommand), options);
  const before = read()!;
  options.store.get = async () => ({ ...before, state: 'confirmed', calendarState: 'verified',
    calendar: { id: 'private-old-calendar' },
    cancellation: { id: randomUUID(), etag: '"reviewed"', expiresAt: before.start, state: 'unapplied', failure: 'stale' } });
  options.google = async () => assert.fail('Reading historical status must not touch Calendar');

  const status = await eventBookingCommand(message(statusCommand), options);
  assert.match(status?.text ?? '', /Calendar event changed since verification/u);
  assert.match(status?.text ?? '', /Last verified time[^\n]*18:00/u);
  assert.ok(status?.text.includes(`${tap('event_cancel_status', bookingId)}`));
  assert.doesNotMatch(status?.text ?? '', /\/event_replace/u);
});

function fixture(overrides: { brief?: Partial<Brief>; contact?: Partial<Contact> } = {}) {
  let currentBrief = brief({ quotes: [quote()], ...overrides.brief });
  let currentContact = contact(overrides.contact);
  let booking: Booking | null = null;
  let organizerActive = true;
  let issueAlertsEnabled = false;
  let googleAccount: string | undefined = calendarBinding;
  let writeError: GoogleApiError | undefined;
  let sendError: TelegramBotApiError | undefined;
  let visibleCalendarEvent = true;
  let calendarConflict = false;
  const accessChecks: string[] = [];
  const approvalOffers: string[] = [];
  const issueAlertChecks: Array<boolean | undefined> = [];
  const sent: Array<{ chatId: string; text: string; buttons: Array<{ text: string; data: string }> }> = [];
  const created: Array<{ input: GoogleEventInput; operationId?: string }> = [];
  const lookedUp: string[] = [];
  const reportedEvents = new Map<string, string>();
  const savedCalendarEvents = new Map<string, GoogleEvent>();
  const read = () => structuredClone(booking);
  const isOwner = (identity: typeof owner) => sameIdentity(identity, owner);
  const isSupplier = (identity: typeof supplier) => sameIdentity(identity, supplier);
  const currentReply = (revision?: number) => !currentContact.replyOverflow && (revision ?? 0) === currentContact.replies.length;
  const liveGrant = (candidate: Booking) => candidate.briefVersion === currentBrief.version
    && currentContact.state === 'bound' && currentContact.recipientId === candidate.recipientId
    && currentReply(candidate.replyRevision) && candidate.expiresAt > (options.now ?? now);

  const store: Options['store'] = {
    prepare: async (identity, input) => {
      if (!isOwner(identity) || input.briefVersion !== currentBrief.version || currentContact.state !== 'bound'
        || !currentReply(input.replyRevision)) return null;
      if (booking && booking.quoteId === input.quoteId && booking.briefVersion === input.briefVersion) return read();
      booking = { ...input, id: bookingId, ownerId: owner.senderId, state: 'preview', calendarState: 'pending',
        ready: false, delivered: false, complete: false };
      issueAlertsEnabled = false;
      return read();
    },
    get: async (identity, id) => isOwner(identity) && id === bookingId ? read() : null,
    guest: async (identity, id) => isSupplier(identity) && id === bookingId && booking
      && (booking.state === 'confirmed' || (['offered', 'declined'].includes(booking.state) && liveGrant(booking))) ? read() : null,
    offer: async (identity, id) => {
      if (!isOwner(identity) || id !== bookingId || !booking || !['preview', 'offered'].includes(booking.state) || !liveGrant(booking)) return null;
      if (booking.state === 'preview') approvalOffers.push(id);
      booking.state = 'offered';
      return read();
    },
    decide: async (identity, id, decision) => {
      if (!isSupplier(identity) || id !== bookingId || !booking) return null;
      const result = decision === 'accept' ? 'confirmed' : 'declined';
      if (booking.state === result) return read();
      if (booking.state !== 'offered' || !liveGrant(booking)) return null;
      booking.state = result;
      return read();
    },
    withdraw: async (identity, id) => {
      if (!isOwner(identity) || id !== bookingId || !booking || !['preview', 'offered'].includes(booking.state)) return false;
      booking.state = 'withdrawn';
      return true;
    },
    claimCalendar: async (identity, id) => {
      if (!isOwner(identity) || id !== bookingId || !booking || booking.state !== 'confirmed') return null;
      if (booking.calendarState === 'pending' && booking.issue) return null;
      const claimed = booking.calendarState === 'pending';
      if (claimed) booking.calendarState = 'preparing';
      return { booking: structuredClone(booking), token: claimed ? bookingId : null };
    },
    beginCalendarDispatch: async (identity, id, token) => {
      if (!isOwner(identity) || id !== bookingId || token !== bookingId || booking?.calendarState !== 'preparing' || booking.issue) return false;
      booking.calendarState = 'writing';
      return true;
    },
    finishCalendar: async (identity, id, receipt) => {
      if (!isOwner(identity) || id !== bookingId || !booking || booking.calendarState !== 'writing') return null;
      booking.calendar = receipt;
      booking.calendarState = 'verified';
      return read();
    },
    resetCalendar: async (identity, id, token, phase) => {
      if (isOwner(identity) && id === bookingId && token === bookingId && booking?.calendarState === phase) booking.calendarState = 'pending';
    },
    progress: async (identity, id, action, text) => {
      if (id !== bookingId || booking?.state !== 'confirmed') return null;
      if (action === 'ready' && isOwner(identity)) booking.ready = true;
      else if (action === 'delivered' && isSupplier(identity)) booking.delivered = true;
      else if (action === 'complete' && isOwner(identity) && booking.ready && booking.delivered && !booking.issue) booking.complete = true;
      else return null;
      return read();
    },
    reportIssue: async (identity, id, role, text, sourceEventId) => {
      if (id !== bookingId || booking?.state !== 'confirmed' || !(role === 'owner' ? isOwner(identity) : isSupplier(identity))) return null;
      const key = JSON.stringify([identity.accountId, identity.senderId, sourceEventId]);
      const prior = booking.issues?.find((issue) => issue.id === reportedEvents.get(key));
      if (prior) return { kind: 'saved', issue: structuredClone(prior) };
      if (booking.complete || booking.cancellation?.state === 'cancelled') return null;
      const open = booking.issues?.filter((issue) => !issue.resolvedAt).length ?? 0;
      if (open >= 5) return { kind: 'limit' };
      const issue = { id: randomUUID(), text, reportedBy: role, reportedAt: now.toISOString() };
      booking.issues = [...(booking.issues ?? []), issue];
      booking.issue ??= text;
      reportedEvents.set(key, issue.id);
      return { kind: 'saved', issue: structuredClone(issue) };
    },
    resolveIssue: async (identity, id, issueId) => {
      if (!isOwner(identity) || id !== bookingId || booking?.state !== 'confirmed') return null;
      const issue = booking.issues?.find(({ id: candidate }) => candidate === issueId);
      if (!issue) return null;
      if (issue.resolvedAt) return 'already-resolved';
      issue.resolvedAt = now.toISOString();
      booking.issue = booking.issues?.find((item) => !item.resolvedAt)?.text;
      return 'resolved';
    },
    issueAlertSettings: async (identity, id, enabled) => {
      if (!isOwner(identity) || id !== bookingId || booking?.state !== 'confirmed') return null;
      const closed = booking.complete || booking.cancellation?.state === 'cancelled';
      issueAlertChecks.push(enabled);
      if (enabled && closed) return null;
      if (enabled !== undefined) issueAlertsEnabled = enabled;
      return { enabled: issueAlertsEnabled && !closed };
    },
  };

  const suppliers: Options['suppliers'] = {
    get: async (identity, id) => isOwner(identity) && id === contactId ? structuredClone(currentContact) : null,
    prepare: async (identity, id, proposed) => {
      if (!isOwner(identity) || id !== contactId || currentContact.state !== 'bound'
        || !currentReply(proposed.replyRevision)
        || currentContact.attempts.filter(({ state }) => ['sent', 'sending', 'unknown'].includes(state)).length >= currentContact.limit) return null;
      const previous = currentContact.attempts.find((item) => item.kind === proposed.kind && item.text === proposed.text
        && item.briefVersion === proposed.briefVersion && item.quoteId === proposed.quoteId);
      if (previous) return { contact: structuredClone(currentContact), attempt: structuredClone(previous) };
      const attempt: Contact['attempts'][number] = { ...proposed, id: randomUUID(), state: 'preview' };
      currentContact.attempts.push(attempt);
      return { contact: structuredClone(currentContact), attempt: structuredClone(attempt) };
    },
    claim: async (identity, id, attemptId, version) => {
      if (!isOwner(identity) || id !== contactId || currentContact.state !== 'bound') return null;
      const attempt = currentContact.attempts.find((item) => item.id === attemptId);
      if (!attempt || attempt.briefVersion !== version || !currentReply(attempt.replyRevision)) return null;
      const claimed = attempt.state === 'preview';
      if (claimed) attempt.state = 'sending';
      return { contact: structuredClone(currentContact), attempt: structuredClone(attempt), claimed };
    },
    finish: async (identity, id, attemptId, result) => {
      if (!isOwner(identity) || id !== contactId) return null;
      const attempt = currentContact.attempts.find((item) => item.id === attemptId);
      if (!attempt || attempt.state !== 'sending') return null;
      Object.assign(attempt, result);
      return structuredClone(currentContact);
    },
  };

  const options: Options = {
    store, suppliers, briefs: { get: async (identity, id) => isOwner(identity) && id === briefId ? structuredClone(currentBrief) : null },
    checkLease: async () => {},
    isActive: async (identity) => {
      accessChecks.push(identity.senderId);
      return organizerActive && isOwner(identity);
    },
    settings: async () => ({ timezone, language: 'en' }),
    send: async (chatId, text, buttons) => {
      sent.push({ chatId, text, buttons: [...(buttons ?? [])] });
      if (sendError) throw sendError;
      return { messageId: 133 };
    },
    google: async (identity) => {
      assert.equal(isOwner(identity), true, 'Only the pinned organizer account owns the event');
      if (!googleAccount) return undefined;
      return {
        binding: googleAccount,
        readPrimaryBusy: async () => calendarConflict ? [{ start: currentBrief.start, end: currentBrief.end }] : [],
        createEvent: async (input, operationId) => {
          created.push({ input, operationId });
          const event: GoogleEvent = { ...input, id: 'verified-calendar-event-1', status: 'confirmed',
            url: 'https://calendar.google.com/calendar/event?eid=fixture' };
          if (operationId) savedCalendarEvents.set(operationId, event);
          if (writeError) throw writeError;
          return event;
        },
        findEventByOperation: async (operationId) => {
          lookedUp.push(operationId);
          return visibleCalendarEvent ? savedCalendarEvents.get(operationId) ?? null : null;
        },
      };
    },
    now,
  };
  return { options, read, accessChecks, approvalOffers, issueAlertChecks, sent, created, lookedUp,
    setBrief: (value: Partial<Brief>) => { currentBrief = { ...currentBrief, ...value }; },
    setContact: (value: Partial<Contact>) => { currentContact = { ...currentContact, ...value }; },
    setOrganizerActive: (active: boolean) => { organizerActive = active; },
    setGoogleAccount: (binding?: string) => { googleAccount = binding; },
    setClock: (date: Date) => { options.now = date; },
    setCalendarConflict: (busy: boolean) => { calendarConflict = busy; },
    setWriteError: (error?: GoogleApiError) => { writeError = error; },
    setSendError: (error?: TelegramBotApiError) => { sendError = error; },
    setReadVisibility: (visible: boolean) => { visibleCalendarEvent = visible; } };
}

test('booking commands ignore unrelated, forwarded, non-private and non-Telegram events', async () => {
  const options: Options = {
    store: {} as Options['store'], suppliers: {} as Options['suppliers'], briefs: {} as Options['briefs'],
    checkLease: async () => assert.fail('Unmatched input must never take a lease'),
    isActive: async () => assert.fail('Unmatched input must never query access'),
    settings: async () => assert.fail('Unmatched input must never read language'),
    google: async () => assert.fail('Unmatched input must never access Calendar'),
    send: async () => assert.fail('Unmatched input must never send'), now,
  };
  for (const event of [
    { ...message(previewCommand), provenance: 'forwarded' as const },
    { ...message(`/event-replace ${bookingId} ${contactId} ${quoteId}`), provenance: 'forwarded' as const },
    { ...message(`/event-replace ${bookingId} ${contactId} ${quoteId}`), chatId: '-1007654' },
    { ...message(supplierViewCommand, supplier), chatId: '-1007654' },
    { ...click(acceptData, supplier), provenance: 'forwarded' as const },
    { ...click(approvalData), provider: 'whatsapp' as const },
    { ...message(`/supplier-issue ${bookingId} A forwarded issue`, supplier), provenance: 'forwarded' as const },
    { ...message(`/event-issues ${bookingId}`), chatId: '-1007654' },
    { ...message(`/event-issue-alerts ${bookingId} on`), provenance: 'forwarded' as const },
    { ...message(`/event-issue-alerts ${bookingId} off`), chatId: '-1007654' },
    { ...message(`/event-issue-alerts ${bookingId} on`), provider: 'whatsapp' as const },
    { ...click(`bi:r:${bookingId}:${packBookingRequestId(randomUUID())}`), provenance: 'forwarded' as const },
    message('The supplier wrote that this event is booked'), message(`/event-books ${contactId} ${quoteId}`), message(approvalData),
  ]) assert.equal(await eventBookingCommand(event, options), null);
});

test('organizer reviews and resolves one exact report while a newer supplier issue still blocks completion', async () => {
  const run = fixture();
  const { options, sent, created, lookedUp, read } = run;
  await eventBookingCommand(message(previewCommand), options);
  await eventBookingCommand(click(approvalData), options);
  await eventBookingCommand(click(acceptData, supplier), options);
  assert.equal(read()?.calendarState, 'verified');
  const counts = [sent.length, created.length, lookedUp.length];
  options.google = async () => assert.fail('Issue operations may not access Calendar');

  const firstText = 'The delivery link fails access checks.';
  const first = message(`/supplier-issue ${bookingId} ${firstText}`, supplier, 'supplier-report-1');
  assert.match((await eventBookingCommand(first, options))?.text ?? '', /^Booking issue recorded for review\./u);
  assert.equal(read()?.issues?.length, 1);
  const firstId = read()!.issues![0]!.id;
  assert.ok((await eventBookingCommand(first, options))?.text.endsWith(`/supplier_issue_view ${bookingId} ${firstId}`));
  assert.equal(read()?.issues?.length, 1);

  const status = await eventBookingCommand(message(statusCommand), options);
  assert.ok(status?.text.includes(`${tap('event_issues', bookingId)}`));
  assert.ok(!status?.text.includes(`${tap('event_complete', bookingId)}`));
  assert.doesNotMatch(status?.text ?? '', /https?:/u);
  {
    assert.deepEqual(status!.links!.map((link) => link.url), ['https://calendar.google.com/calendar/event?eid=fixture']);
    assert.equal(status!.text.slice(status!.links![0]!.offset, status!.links![0]!.offset + status!.links![0]!.length), 'Open event');
  }
  assert.ok((await eventBookingCommand(message(supplierViewCommand, supplier), options))?.text.includes(tap('supplier_issues', bookingId)));
  const oldCommand = await eventBookingCommand(message(`/event-resolve ${bookingId}`), options);
  assert.match(oldCommand?.text ?? '', /Open booking issues · 1/u);
  assert.equal(oldCommand?.buttons, undefined);
  assert.equal(read()?.issues?.[0]?.resolvedAt, undefined);

  const review = `/event-resolve ${bookingId} ${firstId}`;
  const preparation = await eventBookingCommand(message(review), options);
  const data = button(preparation, `bi:r:${bookingId}:${packBookingRequestId(firstId)}`);
  assert.equal(Buffer.byteLength(data, 'utf8'), 64);
  assert.match(preparation?.text ?? '', /Supplier · 2026-11-24 13:00 Asia\/Almaty/u);
  assert.ok(preparation?.text.includes(firstText));
  for (const event of [message(review, supplier), message(review, stranger), click(data, supplier), click(data, stranger),
    message(`/event-issue ${bookingId} Unauthorized owner report`, supplier, 'unauthorized-role')]) {
    assert.equal((await eventBookingCommand(event, options))?.text, 'This booking issue is unavailable.');
  }
  assert.equal(await eventBookingCommand({ ...click(data), provenance: 'forwarded' }, options), null);
  assert.equal(read()?.issues?.[0]?.resolvedAt, undefined);

  await eventBookingCommand(message(`/supplier-issue ${bookingId} ${firstText}`, supplier, 'supplier-report-2'), options);
  assert.equal(read()?.issues?.length, 2);
  const secondId = read()!.issues![1]!.id;
  assert.notEqual(secondId, firstId);
  assert.match((await eventBookingCommand(click(data), options))?.text ?? '', /^Booking issue marked resolved\./u);
  assert.match((await eventBookingCommand(click(data), options))?.text ?? '', /^This booking issue was already resolved\./u);
  assert.match((await eventBookingCommand(first, options))?.text ?? '', /^This booking issue was already resolved\./u);
  assert.ok(read()?.issues?.[0]?.resolvedAt);
  assert.equal(read()?.issues?.[1]?.resolvedAt, undefined);
  assert.equal((await eventBookingCommand(message(review), options))?.buttons, undefined);
  const resolved = await eventBookingCommand(message(`/supplier-issue-view ${bookingId} ${firstId}`, supplier), options);
  assert.match(resolved?.text ?? '', /Resolved by the organizer/u);
  assert.equal((await eventBookingCommand(message(`/supplier-issues ${bookingId}`, stranger), options))?.text, 'This booking issue is unavailable.');
  await eventBookingCommand(message(`/event-ready ${bookingId}`), options);
  await eventBookingCommand(message(`/supplier-delivered ${bookingId}`, supplier), options);
  const complete = message(`/event-complete ${bookingId}`);
  assert.match((await eventBookingCommand(complete, options))?.text ?? '', /outstanding steps/u);
  assert.equal(read()?.complete, false);

  const otherReview = await eventBookingCommand(message(`/event-resolve ${bookingId} ${secondId}`), options);
  const otherData = button(otherReview, `bi:r:${bookingId}:${packBookingRequestId(secondId)}`);
  await eventBookingCommand(click(otherData), options);
  assert.match((await eventBookingCommand(complete, options))?.text ?? '', /Event marked complete/u);
  assert.deepEqual([sent.length, created.length, lookedUp.length], counts);
});

test('issue views localize private reports and preserve supplier read access when organizer access lapses', async () => {
  const run = fixture();
  const { options, read } = run;
  await eventBookingCommand(message(previewCommand), options);
  await eventBookingCommand(click(approvalData), options);
  await eventBookingCommand(click(acceptData, supplier), options);
  options.settings = async () => ({ timezone, language: 'ru' });
  const text = 'Администратор площадки не подтвердил время.';
  const reported = await eventBookingCommand(message(`/event-issue ${bookingId} ${text}`), options);
  assert.match(reported?.text ?? '', /^Проблема записана для проверки\./u);
  const list = await eventBookingCommand(message(`/supplier-issues ${bookingId}`, supplier), options);
  assert.match(list?.text ?? '', /Открытые проблемы · 1/u);
  assert.ok(list?.text.includes(text));
  run.setOrganizerActive(false);
  assert.match((await eventBookingCommand(message(`/supplier-issues ${bookingId}`, supplier), options))?.text ?? '', /Открытые проблемы · 1/u);
  assert.equal((await eventBookingCommand(message(`/supplier-issue ${bookingId} Новая проблема`, supplier, 'inactive-owner'), options))?.text,
    'Эта проблема бронирования недоступна.');
  assert.equal(read()?.issues?.length, 1);
});

test('the supplier can open every retained issue from one bounded list', async () => {
  const { options, read } = fixture();
  await eventBookingCommand(message(previewCommand), options);
  const issues = Array.from({ length: 25 }, (_, index) => ({
    id: randomUUID(), text: '📸'.repeat(300), reportedBy: 'supplier' as const, reportedAt: now.toISOString(),
    ...(index < 20 ? { resolvedAt: new Date(now.getTime() + index * 1000).toISOString() } : {}),
  }));
  options.store.guest = async () => ({ ...read()!, state: 'confirmed', eventTitle: 'A'.repeat(100), issues });
  const result = await eventBookingCommand(message(`/supplier-issues ${bookingId}`, supplier), options);
  assert.ok(result && result.text.length <= 4096);
  assert.match(result.text, /Open booking issues · 5/u);
  assert.match(result.text, /Earlier resolved issues/u);
  for (const { id } of issues) assert.ok(result.text.includes(`/supplier_issue_view ${bookingId} ${id}`));
});

test('only the private organizer can explicitly opt into future supplier issue alerts', async () => {
  const { options, issueAlertChecks } = fixture();
  const command = `/event-issue-alerts ${bookingId}`;
  const tapped = tap('event_issue_alerts', bookingId);
  await eventBookingCommand(message(previewCommand), options);
  assert.equal((await eventBookingCommand(message(`${command} on`), options))?.text, 'This booking issue is unavailable.');
  await eventBookingCommand(click(approvalData), options);
  await eventBookingCommand(click(acceptData, supplier), options);
  assert.ok((await eventBookingCommand(message(statusCommand), options))?.text.includes(tapped));
  assert.ok((await eventBookingCommand(message(`/event-issues ${bookingId}`), options))?.text.includes(tapped));
  assert.ok(!(await eventBookingCommand(message(supplierViewCommand, supplier), options))?.text.includes(tapped));
  assert.ok(!(await eventBookingCommand(message(`/supplier-issues ${bookingId}`, supplier), options))?.text.includes(tapped));
  options.google = async () => assert.fail('An alert preference must never access Calendar');
  options.send = async () => assert.fail('An alert preference must never send a Telegram push');
  options.isActive = async () => true;

  const initial = await eventBookingCommand(message(command), options);
  assert.match(initial?.text ?? '', /^Supplier issue alerts · off\n/u);
  assert.match(initial?.text ?? '', /each new report from the booked supplier/u);
  assert.ok(initial?.text.endsWith(tap('event_issue_alerts', bookingId, 'on')));
  assert.deepEqual(issueAlertChecks, [undefined]);
  for (const identity of [supplier, stranger, { ...owner, accountId: 'different-bot' }]) {
    assert.equal((await eventBookingCommand(message(`${command} on`, identity), options))?.text, 'This booking issue is unavailable.');
  }
  for (const invalid of [`${command} yes`, `${command} on off`, '/event-issue-alerts', '/event-issue-alerts not-a-uuid off']) {
    assert.equal((await eventBookingCommand(message(invalid), options))?.text, '/event_issue_alerts <booking ID> [on|off]');
  }
  assert.deepEqual(issueAlertChecks, [undefined]);

  const enabled = await eventBookingCommand(message(`/event-issue-alerts@brAInBot ${bookingId.toUpperCase()} ON`), options);
  assert.match(enabled?.text ?? '', /^Supplier issue alerts · on\n/u);
  assert.ok(enabled?.text.endsWith(tap('event_issue_alerts', bookingId, 'off')));
  options.settings = async () => ({ timezone, language: 'ru' });
  assert.match((await eventBookingCommand(message(`${command} off`), options))?.text ?? '', /^Оповещения о проблемах от исполнителя · выключены\n/u);
  assert.deepEqual(issueAlertChecks, [undefined, true, false]);
});

test('organizer sees the delivery outcome and can turn off alerts for a completed booking', async () => {
  const { options, read, issueAlertChecks } = fixture();
  const command = `/event-issue-alerts ${bookingId}`;
  await eventBookingCommand(message(previewCommand), options);
  await eventBookingCommand(click(approvalData), options);
  await eventBookingCommand(click(acceptData, supplier), options);
  await eventBookingCommand(message(`${command} on`), options);
  await eventBookingCommand(message(`/event-ready ${bookingId}`), options);
  await eventBookingCommand(message(`/supplier-delivered ${bookingId}`, supplier), options);
  await eventBookingCommand(message(`/event-complete ${bookingId}`), options);
  assert.equal(read()?.complete, true);
  options.google = async () => assert.fail('Checking an alert outcome must never access Calendar');
  options.send = async () => assert.fail('Checking an alert outcome must never send');
  const original = options.store.issueAlertSettings;
  let latest: 'sent' | 'uncertain' = 'sent';
  options.store.issueAlertSettings = async (...args) => {
    const current = await original(...args);
    return current && { ...current, latest };
  };

  const sent = await eventBookingCommand(message(command), options);
  assert.match(sent?.text ?? '', /^Supplier issue alerts · off\n/u);
  assert.match(sent?.text ?? '', /Latest alert · accepted by Telegram/u);
  assert.ok(!sent?.text.includes(tap('event_issue_alerts', bookingId, 'on')));
  assert.equal((await eventBookingCommand(message(`${command} on`), options))?.text, 'This booking issue is unavailable.');
  latest = 'uncertain';
  assert.match((await eventBookingCommand(message(`${command} off`), options))?.text ?? '', /Latest alert · Telegram acceptance unknown/u);
  assert.deepEqual(issueAlertChecks, [true, undefined, true, false]);
});

test('a new reply supersedes an approval until the organizer records matching evidence and reopens the booking', async () => {
  const { options, sent, created, setContact, setBrief, read } = fixture();
  const preview = await eventBookingCommand(message(previewCommand), options);
  const approval = button(preview, approvalData);
  const reply = { text: 'The current total is 79,000 KZT.', observedAt: now.toISOString() };
  setContact({ replies: [reply] });

  const stale = await eventBookingCommand(click(approval), options);
  assert.match(stale?.text ?? '', new RegExp(`${tap('event_supplier', contactId)}`, 'u'));
  assert.match(stale?.text ?? '', new RegExp(`${tap('event_book_stop', bookingId)}`, 'u'));
  assert.equal(stale?.buttons, undefined);
  assert.equal((await eventBookingCommand(message(statusCommand), options))?.buttons, undefined);
  assert.equal(sent.length, 0);

  await eventBookingCommand(message(`/event-book-stop ${bookingId}`), options);
  const replacementQuote = quote({ id: randomUUID(), amountMinor: 7_900_000, evidence: undefined, evidenceKind: 'supplier-reply',
    supplierReply: { contactId: randomUUID(), revision: 1 } });
  setBrief({ version: 6, quotes: [quote(), replacementQuote] });
  const command = `/event-book ${contactId} ${replacementQuote.id}`;
  const mismatch = await eventBookingCommand(message(command), options);
  assert.match(mismatch?.text ?? '', /Review the current supplier reply/u);
  assert.equal(mismatch?.buttons, undefined);

  setBrief({ version: 7, quotes: [quote(), { ...replacementQuote, supplierReply: { contactId, revision: 1 } }] });
  const fresh = await eventBookingCommand(message(command), options);
  assert.equal(read()?.replyRevision, 1);
  await eventBookingCommand(click(button(fresh, approvalData)), options);
  assert.equal(sent.length, 1);
  assert.equal((await options.suppliers.get(owner, contactId))?.attempts[0]?.replyRevision, 1);

  setContact({ replies: [reply, { ...reply, text: 'The time has changed again.' }] });
  const acceptance = await eventBookingCommand(click(acceptData, supplier), options);
  assert.match(acceptance?.text ?? '', /unavailable/u);
  assert.equal(read()?.state, 'offered');
  assert.equal(created.length, 0);
});

test('a supplier reply after dispatch claim stops the Telegram request', async () => {
  const { options, sent, setContact } = fixture();
  const preview = await eventBookingCommand(message(previewCommand), options);
  const claim = options.suppliers.claim;
  options.suppliers.claim = async (...args) => {
    const result = await claim(...args);
    assert.ok(result?.claimed);
    setContact({ replies: [{ text: 'The original amount changed.', observedAt: now.toISOString() }] });
    return result;
  };
  const stopped = await eventBookingCommand(click(button(preview, approvalData)), options);
  assert.equal(sent.length, 0);
  assert.match(stopped?.text ?? '', /Review the current supplier reply/u);
  assert.equal((await options.suppliers.get(owner, contactId))?.attempts[0]?.state, 'rejected');
});
