import { tap } from '../src/commands.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { bookingChangeCallback } from '../src/event-booking-change-chat.js';
import { eventBookingRescheduleCommand } from '../src/event-booking-reschedule.js';
import type { EventBooking } from '../src/event-booking-store.js';
import { GoogleApiError, type GoogleBookingReschedules } from '../src/google-api.js';
import { JobLeaseLostError } from '../src/job-lease.js';

type Options = Parameters<typeof eventBookingRescheduleCommand>[1];
type Move = NonNullable<EventBooking['reschedule']>;
type Booking = EventBooking & { reschedule: Move };

const now = new Date('2026-12-01T08:00:00.000Z');
const owner = { accountId: 'reschedule-fixture-bot', senderId: '101' };
const supplier = { accountId: owner.accountId, senderId: '202' };
const bookingId = 'd6364e90-a227-4721-bbe3-90dac50d347e';
const moveId = '93b3bf42-eb24-4885-8530-02643650c754';
const claimToken = '3aab73a9-df16-45c9-9691-91c3f57180eb';
const binding = 'private-organizer-binding';
const original = { start: '2026-12-03T13:00:00.000Z', end: '2026-12-03T15:00:00.000Z' };
const proposed = { start: '2026-12-04T14:30:00.000Z', end: '2026-12-04T16:30:00.000Z' };
const calendar = { id: 'private-event-fixture-id', url: 'https://calendar.google.com/calendar/event?eid=private-fixture' };
const ownerStatus = `/event-move-status ${bookingId}`;
const supplierStatus = `/supplier-move ${bookingId} ${moveId}`;

function message(text: string, actor = owner): ChannelEvent {
  return { ...actor, provider: 'telegram', eventId: 'reschedule-message', receivedAt: now.toISOString(),
    chatId: actor.senderId, provenance: 'direct', input: { kind: 'text', text } };
}

function supplierAccept(): ChannelEvent {
  return { ...message('', supplier), input: { kind: 'decision', callbackId: 'accept-reschedule',
    data: bookingChangeCallback('move', 'a', bookingId, moveId) } };
}

function bookingWith(state: Move['state']): Booking {
  return { id: bookingId, ownerId: owner.senderId, recipientId: supplier.senderId, state: 'confirmed', calendarState: 'verified',
    calendar, calendarBinding: binding, eventTitle: 'Private vendor booking', timezone: 'Asia/Almaty', city: 'Almaty',
    ...original, expiresAt: new Date('2026-12-02T08:00:00.000Z'), ready: false, delivered: false, complete: false,
    briefId: '6e9a0313-d26f-43c9-ae16-913b2e7fd60d', briefVersion: 1, contactId: 'ff62a09e-6904-4855-bc49-dd2075e99ff5',
    supplierName: 'Fixture Studio', quoteId: '67fef647-ea84-48c7-9211-647cfaa140ca', amountMinor: 7_500_000,
    termsText: 'Two hours and a gallery', scopeKey: 'a'.repeat(64), reschedule: { id: moveId, state, etag: '"reviewed"',
      expiresAt: '2026-12-02T08:00:00.000Z', fromStart: original.start, fromEnd: original.end,
      toStart: proposed.start, toEnd: proposed.end } };
}

function unexpected(): never { return assert.fail('Unexpected reschedule operation'); }

function fixture(state: Move['state']) {
  const booking = bookingWith(state);
  const copy = () => structuredClone(booking);
  const store: Options['store'] = {
    get: async (actor, id) => actor.accountId === owner.accountId && actor.senderId === owner.senderId && id === bookingId ? copy() : null,
    guest: async (actor, id) => actor.accountId === supplier.accountId && actor.senderId === supplier.senderId && id === bookingId ? copy() : null,
    prepareReschedule: unexpected,
    offerReschedule: unexpected,
    decideReschedule: unexpected,
    withdrawReschedule: unexpected,
    claimReschedule: unexpected,
    resetReschedule: unexpected,
    failReschedule: unexpected,
    finishReschedule: unexpected,
  };
  const moves: GoogleBookingReschedules = { available: unexpected, move: unexpected, verify: unexpected };
  const options: Options = { now, store, checkLease: async () => {}, isActive: async (actor) => actor.senderId === owner.senderId,
    google: unexpected };
  const google = async (actor: typeof owner) => {
    assert.deepEqual(actor, owner);
    return { binding, bookingReschedules: moves };
  };
  return { booking, copy, store, moves, google, options };
}

for (const state of ['preview', 'offered', 'accepted', 'writing'] as const) {
  test(`a different requested time leaves the ${state} reschedule in place`, async () => {
    const { booking, options } = fixture(state);
    let adapterCalls = 0;
    options.google = async () => {
      adapterCalls++;
      return undefined;
    };
    const reply = await eventBookingRescheduleCommand(message(`/event-move ${bookingId} 2026-12-05 18:00`), options);
    assert.ok(reply?.text.includes(tap('event_move_status', bookingId)));
    assert.equal(reply?.buttons?.length ?? 0, 0);
    assert.equal(adapterCalls, 0);
    assert.equal(booking.reschedule.state, state);
    assert.equal(booking.reschedule.toStart, proposed.start);
  });
}

for (const guard of ['binding', 'lease'] as const) {
  test(`losing the organizer's ${guard} during the claim withholds the Calendar write`, async () => {
    const { booking, copy, store, moves, google, options } = fixture('accepted');
    let claimed = false;
    let writes = 0;
    let resets = 0;
    options.google = async (actor) => {
      if (claimed && guard === 'binding') return { binding: 'replacement-calendar' };
      return google(actor);
    };
    options.checkLease = async () => {
      if (claimed && guard === 'lease') throw new JobLeaseLostError();
    };
    store.claimReschedule = async (actor, id, exact) => {
      assert.deepEqual([actor, id, exact], [owner, bookingId, moveId]);
      booking.reschedule.state = 'writing';
      claimed = true;
      return { booking: copy(), claimed: true, token: claimToken };
    };
    moves.move = async (_target, _exact, beforeWrite) => {
      assert.ok(beforeWrite);
      if (!await beforeWrite()) return false;
      writes++;
      return true;
    };
    store.resetReschedule = async (actor, id, exact, token) => {
      assert.deepEqual([actor, id, exact, token], [owner, bookingId, moveId, claimToken]);
      assert.equal(booking.reschedule.state, 'writing');
      booking.reschedule.state = 'accepted';
      resets++;
      return copy();
    };
    const checkStatus = eventBookingRescheduleCommand(message(ownerStatus), options);
    if (guard === 'lease') await assert.rejects(checkStatus, JobLeaseLostError);
    else assert.match((await checkStatus)?.text ?? '', /Reconnect the original Google Calendar/i);
    assert.equal(claimed, true);
    assert.equal(writes, 0);
    assert.equal(resets, 1);
    assert.equal(booking.reschedule.state, 'accepted');
    assert.equal(booking.currentSlot, undefined);
  });
}

for (const afterClaim of [false, true]) {
  test(`stale Calendar event closes the proposal once ${afterClaim ? 'after' : 'before'} the write claim`, async () => {
    const { booking, copy, store, moves, google, options } = fixture('accepted');
    options.google = google;
    let terminalChanges = 0;
    let moveCalls = 0;
    if (afterClaim) {
      store.claimReschedule = async (actor, id, exact) => {
        assert.deepEqual([actor, id, exact], [owner, bookingId, moveId]);
        booking.reschedule.state = 'writing';
        return { booking: copy(), claimed: true, token: claimToken };
      };
    }
    moves.move = async (target, exact, beforeWrite) => {
      assert.equal(target.etag, booking.reschedule.etag);
      assert.equal(exact, moveId);
      moveCalls++;
      if (afterClaim) {
        assert.ok(beforeWrite);
        assert.equal(await beforeWrite(), true);
      }
      throw new GoogleApiError(412, 'stale');
    };
    store.failReschedule = async (actor, id, exact, reason, token) => {
      assert.deepEqual([actor, id, exact, reason, token], [owner, bookingId, moveId, 'stale', afterClaim ? claimToken : undefined]);
      assert.equal(booking.reschedule.state, afterClaim ? 'writing' : 'accepted');
      booking.reschedule = { ...booking.reschedule, state: 'unapplied', failure: 'stale' };
      terminalChanges++;
      return copy();
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const reply = await eventBookingRescheduleCommand(message(ownerStatus), options);
      assert.match(reply?.text ?? '', /Calendar event (?:has )?changed/i);
      assert.equal(reply?.buttons?.length ?? 0, 0);
    }
    assert.equal(moveCalls, 1);
    assert.equal(terminalChanges, 1);
    assert.equal(booking.currentSlot, undefined);
  });
}

test('supplier sees the last verified time during recovery and the new time after Calendar verifies it', async () => {
  const { booking, copy, store, moves, google, options } = fixture('offered');
  options.google = google;
  let canVerify = false;
  let writes = 0;
  store.decideReschedule = async (actor, id, exact, decision) => {
    assert.deepEqual([actor, id, exact, decision], [supplier, bookingId, moveId, 'accept']);
    assert.equal(booking.reschedule.state, 'offered');
    booking.reschedule.state = 'accepted';
    return copy();
  };
  store.claimReschedule = async (actor, id, exact) => {
    assert.deepEqual([actor, id, exact], [owner, bookingId, moveId]);
    assert.equal(booking.reschedule.state, 'accepted');
    booking.reschedule.state = 'writing';
    return { booking: copy(), claimed: true, token: claimToken };
  };
  moves.move = async (target, exact, beforeWrite) => {
    assert.equal(target.id, calendar.id);
    assert.equal(target.toStart, proposed.start);
    assert.equal(exact, moveId);
    assert.ok(beforeWrite);
    assert.equal(await beforeWrite(), true);
    writes++;
    throw new GoogleApiError(502, 'uncertain');
  };
  moves.verify = async (target, exact) => {
    assert.equal(target.id, calendar.id);
    assert.equal(exact, moveId);
    assert.equal(booking.reschedule.state, 'writing');
    return canVerify;
  };
  store.finishReschedule = async (actor, id, exact) => {
    assert.deepEqual([actor, id, exact], [owner, bookingId, moveId]);
    assert.ok(canVerify && booking.reschedule.state === 'writing');
    booking.currentSlot = structuredClone(proposed);
    booking.reschedule.state = 'applied';
    return copy();
  };
  const acceptance = await eventBookingRescheduleCommand(supplierAccept(), options);
  const pending = await eventBookingRescheduleCommand(message(supplierStatus, supplier), options);
  assert.equal(booking.currentSlot, undefined);
  canVerify = true;
  const organizer = await eventBookingRescheduleCommand(message(ownerStatus), options);
  const confirmed = await eventBookingRescheduleCommand(message(supplierStatus, supplier), options);
  assert.match(organizer?.text ?? '', /verified in Google Calendar/i);
  for (const reply of [acceptance, pending]) {
    assert.match(reply?.text ?? '', /pending verification/i);
    assert.match(reply?.text ?? '', /verified time[^\n]*2026-12-03 18:00/i);
  }
  assert.match(confirmed?.text ?? '', /verified in Google Calendar/i);
  assert.match(confirmed?.text ?? '', /verified time[^\n]*2026-12-04 19:30/i);
  for (const reply of [acceptance, pending, confirmed]) {
    assert.equal(reply?.buttons?.length ?? 0, 0);
    assert.doesNotMatch(reply?.text ?? '', /calendar\.google\.com|private-event-fixture-id|private-organizer-binding/);
  }
  assert.equal(writes, 1);
});
