import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { eventBookingCancellationCommand } from '../src/event-booking-cancellation.js';
import { bookingChangeCallback } from '../src/event-booking-change-chat.js';
import type { EventBooking } from '../src/event-booking-store.js';
import { GoogleApiError, type GoogleBookingCancellations } from '../src/google-api.js';
import { JobLeaseLostError } from '../src/job-lease.js';

type Options = Parameters<typeof eventBookingCancellationCommand>[1];
type Cancellation = NonNullable<EventBooking['cancellation']>;
type Booking = EventBooking & { cancellation: Cancellation };

const owner = { accountId: 'cancellation-fixture-bot', senderId: '101' };
const supplier = { accountId: owner.accountId, senderId: '202' };
const bookingId = 'd6364e90-a227-4721-bbe3-90dac50d347e';
const requestId = '93b3bf42-eb24-4885-8530-02643650c754';
const token = '3aab73a9-df16-45c9-9691-91c3f57180eb';
const calendar = { id: 'private-booking-fixture', url: 'https://calendar.google.com/calendar/event?eid=private-fixture' };
const binding = 'original-organizer-binding';
const operation = `event-booking:${bookingId}`;
const start = '2026-12-03T13:00:00.000Z';
const end = '2026-12-03T15:00:00.000Z';
const title = 'Private vendor booking';
const etag = '"reviewed"';
const ownerStatus = `/event-cancel-status ${bookingId}`;
const supplierStatus = `/supplier-cancel ${bookingId} ${requestId}`;

function message(text: string, actor = owner): ChannelEvent {
  return { ...actor, provider: 'telegram', eventId: 'cancellation-message', receivedAt: '2026-12-01T08:00:00.000Z',
    chatId: actor.senderId, provenance: 'direct', input: { kind: 'text', text } };
}

const accept: ChannelEvent = { ...message('', supplier), input: { kind: 'decision', callbackId: 'accept-cancellation',
  data: bookingChangeCallback('cancel', 'a', bookingId, requestId) } };

function unexpected(): never { return assert.fail('Unexpected cancellation operation'); }

function fixture(state: Cancellation['state']) {
  const now = new Date('2026-12-01T08:00:00.000Z');
  const booking: Booking = { id: bookingId, ownerId: owner.senderId, recipientId: supplier.senderId, state: 'confirmed',
    calendarState: 'verified', calendar, calendarBinding: binding, eventTitle: title, timezone: 'Asia/Almaty',
    city: 'Almaty', start, end, expiresAt: now, ready: false, delivered: false, complete: false,
    briefId: '6e9a0313-d26f-43c9-ae16-913b2e7fd60d', briefVersion: 1,
    contactId: 'ff62a09e-6904-4855-bc49-dd2075e99ff5', supplierName: 'Fixture Studio',
    quoteId: '67fef647-ea84-48c7-9211-647cfaa140ca', amountMinor: 7_500_000, termsText: 'Two hours and a gallery',
    scopeKey: 'a'.repeat(64), cancellation: { id: requestId, state, etag, expiresAt: '2026-12-02T08:00:00.000Z' } };
  const copy = () => structuredClone(booking);
  const store: Options['store'] = {
    get: async (actor, id) => actor.accountId === owner.accountId && actor.senderId === owner.senderId && id === bookingId ? copy() : null,
    guest: async (actor, id) => actor.accountId === supplier.accountId && actor.senderId === supplier.senderId && id === bookingId ? copy() : null,
    prepareCancellation: unexpected, offerCancellation: unexpected, decideCancellation: unexpected, withdrawCancellation: unexpected,
    claimCancellation: unexpected, resetCancellation: unexpected, failCancellation: unexpected, finishCancellation: unexpected,
  };
  const bookingCancellations: GoogleBookingCancellations = {
    read: async (requestedOperation, id) => {
      assert.deepEqual([requestedOperation, id], [operation, calendar.id]);
      return { state: 'active', event: { id, title, start, end, etag, status: 'confirmed', visibility: 'private' } };
    },
    cancel: unexpected,
  };
  const google = async (actor: typeof owner) => {
    assert.deepEqual(actor, owner);
    return { bookingCancellations, binding };
  };
  const options: Options = { now, store, checkLease: async () => {}, isActive: async (actor) => actor.senderId === owner.senderId, google };
  return { booking, copy, now, store, bookingCancellations, google, options };
}

for (const guard of ['binding', 'lease', 'access', 'cutoff'] as const) {
  test(`cancellation withholds Calendar dispatch when ${guard} changes while acquiring the claim`, async () => {
    const { booking, copy, now, store, bookingCancellations, google, options } = fixture('accepted');
    let claimed = false;
    let resets = 0;
    options.google = async (actor) => claimed && guard === 'binding' ? { binding: 'new-binding' } : google(actor);
    options.isActive = async () => !(claimed && guard === 'access');
    options.checkLease = async () => {
      if (claimed && guard === 'lease') throw new JobLeaseLostError();
    };
    store.claimCancellation = async (actor, id, proposal) => {
      assert.deepEqual([actor, id, proposal], [owner, bookingId, requestId]);
      booking.cancellation.state = 'writing';
      claimed = true;
      if (guard === 'cutoff') now.setTime(Date.parse(start));
      return { booking: copy(), claimed: true, token };
    };
    store.resetCancellation = async (actor, id, proposal, reservation) => {
      assert.deepEqual([actor, id, proposal, reservation], [owner, bookingId, requestId, token]);
      assert.equal(booking.cancellation.state, 'writing');
      booking.cancellation.state = 'accepted';
      resets++;
      return copy();
    };
    store.failCancellation = async (actor, id, proposal, reason, reservation) => {
      assert.deepEqual([actor, id, proposal, reason, reservation], [owner, bookingId, requestId, 'expired', undefined]);
      assert.equal(guard, 'cutoff');
      assert.equal(booking.cancellation.state, 'accepted');
      booking.cancellation = { ...booking.cancellation, state: 'unapplied', failure: reason };
      return copy();
    };
    bookingCancellations.cancel = async (requestOperation, id, reviewed, beforeDelete) => {
      assert.deepEqual([requestOperation, id, reviewed], [operation, calendar.id, etag]);
      assert.ok(beforeDelete);
      assert.equal(await beforeDelete(), false);
      return false;
    };
    const status = eventBookingCancellationCommand(message(ownerStatus), options);
    if (guard === 'lease') await assert.rejects(status, JobLeaseLostError);
    else assert.match((await status)?.text ?? '', guard === 'cutoff' ? /booking start passed/i : /Reconnect the original Google Calendar/i);
    assert.equal(claimed, true);
    assert.equal(resets, 1);
    assert.equal(booking.cancellation.state, guard === 'cutoff' ? 'unapplied' : 'accepted');
    assert.equal(booking.calendarReleased, undefined);
  });
}

test('an accepted cancellation past the booking start closes without provider calls', async () => {
  const { booking, copy, now, store, options } = fixture('accepted');
  now.setTime(Date.parse(start));
  options.google = unexpected;
  store.failCancellation = async (actor, id, proposal, reason, reservation) => {
    assert.deepEqual([actor, id, proposal, reason, reservation], [owner, bookingId, requestId, 'expired', undefined]);
    booking.cancellation = { ...booking.cancellation, state: 'unapplied', failure: reason };
    return copy();
  };
  for (let request = 0; request < 2; request++) {
    const status = await eventBookingCancellationCommand(message(ownerStatus), options);
    assert.match(status?.text ?? '', /booking start passed/i);
    assert.doesNotMatch(status?.text ?? '', /event_replace/i);
  }
  assert.equal(booking.calendarReleased, undefined);
});

for (const afterClaim of [false, true]) {
  test(`a stale Calendar version closes the cancellation ${afterClaim ? 'after reservation even if the lease changes' : 'before reservation'}`, async () => {
    const { booking, copy, store, bookingCancellations, options } = fixture('accepted');
    let closes = 0;
    let leaseLost = false;
    if (afterClaim) {
      options.checkLease = async () => {
        if (leaseLost) throw new JobLeaseLostError();
      };
      store.claimCancellation = async () => {
        booking.cancellation.state = 'writing';
        return { booking: copy(), claimed: true, token };
      };
      bookingCancellations.cancel = async (_operation, _id, _reviewed, beforeDelete) => {
        assert.ok(beforeDelete);
        assert.equal(await beforeDelete(), true);
        leaseLost = true;
        throw new GoogleApiError(412, 'stale');
      };
    } else {
      const read = bookingCancellations.read;
      bookingCancellations.read = async (...args) => {
        const result = await read(...args);
        assert.equal(result.state, 'active');
        return { ...result, event: { ...result.event, etag: '"newer"' } };
      };
    }
    store.failCancellation = async (actor, id, proposal, reason, reservation) => {
      assert.deepEqual([actor, id, proposal, reason, reservation], [owner, bookingId, requestId, 'stale', afterClaim ? token : undefined]);
      assert.equal(booking.cancellation.state, afterClaim ? 'writing' : 'accepted');
      booking.cancellation = { ...booking.cancellation, state: 'unapplied', failure: reason };
      closes++;
      return copy();
    };
    const organizerView = await eventBookingCancellationCommand(message(ownerStatus), options);
    // The worker checks its lease again before sending the command result. A fresh supplier job has its own lease.
    leaseLost = false;
    const supplierView = await eventBookingCancellationCommand(message(supplierStatus, supplier), options);
    for (const status of [organizerView, supplierView]) {
      assert.match(status?.text ?? '', /Calendar event changed.*proposal is closed/i);
      assert.doesNotMatch(status?.text ?? '', /event_replace|calendar\.google\.com|private-booking-fixture/);
    }
    assert.equal(closes, 1);
    assert.equal(booking.calendarReleased, undefined);
  });
}

test('an uncertain cancellation stays pending past cutoff until a separate read confirms it', async () => {
  const { booking, copy, now, store, bookingCancellations, options } = fixture('offered');
  let deletes = 0;
  let deleted = false;
  const read = bookingCancellations.read;
  bookingCancellations.read = async (...args) => deleted ? { state: 'cancelled' } : deletes ? { state: 'unavailable' } : read(...args);
  store.decideCancellation = async (actor, id, proposal, decision) => {
    assert.deepEqual([actor, id, proposal, decision], [supplier, bookingId, requestId, 'accept']);
    booking.cancellation.state = 'accepted';
    return copy();
  };
  store.claimCancellation = async () => {
    booking.cancellation.state = 'writing';
    return { booking: copy(), claimed: true, token };
  };
  bookingCancellations.cancel = async (_operation, _id, _reviewed, beforeDelete) => {
    assert.ok(beforeDelete);
    assert.equal(await beforeDelete(), true);
    deletes++;
    throw new GoogleApiError(0, 'uncertain');
  };
  store.finishCancellation = async (actor, id, proposal, evidence) => {
    assert.deepEqual([actor, id, proposal, evidence], [owner, bookingId, requestId, 'reserved-dispatch']);
    assert.equal(deleted, true);
    booking.cancellation.state = 'cancelled';
    booking.calendarReleased = true;
    return copy();
  };
  assert.match((await eventBookingCancellationCommand(accept, options))?.text ?? '', /pending verification/i);
  now.setTime(Date.parse(start));
  const pending = await eventBookingCancellationCommand(message(ownerStatus), options);
  assert.match(pending?.text ?? '', /pending verification/i);
  assert.doesNotMatch(pending?.text ?? '', /event_replace/i);
  assert.equal(booking.cancellation.state, 'writing');
  deleted = true;
  const closed = await eventBookingCancellationCommand(message(ownerStatus), options);
  assert.match(closed?.text ?? '', /verified in Google Calendar/i);
  assert.ok(closed?.text.includes(`/event_replace ${bookingId}`));
  const supplierView = await eventBookingCancellationCommand(message(supplierStatus, supplier), options);
  assert.match(supplierView?.text ?? '', /verified in Google Calendar/i);
  assert.doesNotMatch(supplierView?.text ?? '', /event_replace|calendar\.google\.com|private-booking-fixture/);
  assert.equal(deletes, 1);
});

test('only the organizer status adopts a previously verified cancellation', async () => {
  const { booking, copy, store, options } = fixture('cancelled');
  options.google = unexpected;
  let adoptions = 0;
  store.finishCancellation = async (actor, id, proposal) => {
    assert.deepEqual([actor, id, proposal], [owner, bookingId, requestId]);
    booking.calendarReleased = true;
    adoptions++;
    return copy();
  };
  for (const view of [message(supplierStatus, supplier), message(`/event-cancel ${bookingId}`),
    message(ownerStatus, { ...owner, senderId: '303' })]) {
    const status = await eventBookingCancellationCommand(view, options);
    assert.doesNotMatch(status?.text ?? '', /event_replace/i);
    assert.equal(adoptions, 0);
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const status = await eventBookingCancellationCommand(message(ownerStatus), options);
    assert.match(status?.text ?? '', /verified in Google Calendar/i);
    assert.ok(status?.text.includes(`/event_replace ${bookingId}`));
  }
  assert.equal(adoptions, 1);
});
