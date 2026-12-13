import assert from 'node:assert/strict';
import test from 'node:test';
import { syncBookingCalendar } from '../src/event-booking-calendar.js';
import type { EventBooking } from '../src/event-booking-store.js';
import { GoogleApiError, type GoogleBusyInterval, type GoogleEvent, type GoogleEventInput } from '../src/google-api.js';

type Options = Parameters<typeof syncBookingCalendar>[2];
const owner = { accountId: 'booking-calendar-fixture', senderId: '91001' };
const bookingId = '2fd476cb-0160-4166-9b25-11fbd5ab79d0';
const operationId = `event-booking:${bookingId}`;
const claimToken = '4f5b6637-6d04-4ddf-a292-4a4418127bad';
const now = new Date('2026-11-25T09:00:00.000Z');

function booking(overrides: Partial<EventBooking> = {}): EventBooking {
  return {
    id: bookingId, ownerId: owner.senderId, recipientId: '91002', supplierName: 'Photo fixture',
    briefId: '6e9a0313-d26f-43c9-ae16-913b2e7fd60d', briefVersion: 4,
    contactId: 'ff62a09e-6904-4855-bc49-dd2075e99ff5', quoteId: '93b3bf42-eb24-4885-8530-02643650c754',
    city: 'Almaty', eventTitle: 'Booking calendar fixture', timezone: 'Asia/Almaty',
    start: '2026-12-01T13:00:00.000Z', end: '2026-12-01T15:00:00.000Z', expiresAt: new Date('2026-11-28T09:00:00.000Z'),
    termsText: 'Fixture coverage and deliverables', calendarBinding: 'pinned-primary', amountMinor: 7_500_025, scopeKey: '1'.repeat(64),
    state: 'confirmed', calendarState: 'pending', ready: false, delivered: false, complete: false,
    ...overrides,
  };
}

function providerEvent(overrides: Partial<GoogleEvent> = {}): GoogleEvent {
  const { start, end, eventTitle: title, timezone: timeZone } = booking();
  return { id: 'conference-fixture-1', title, start, end, timeZone, status: 'confirmed', visibility: 'private',
    url: 'https://calendar.google.com/calendar/event?eid=fixture', ...overrides };
}

function fixture(initial = booking()) {
  let persisted: EventBooking | null = structuredClone(initial);
  let currentEvent: GoogleEvent | null = null;
  let primaryBusy: GoogleBusyInterval[] = [];
  let binding: string | undefined = initial.calendarBinding;
  let access = true;
  let busyError: GoogleApiError | undefined;
  let create: () => Promise<GoogleEvent> = async () => {
    currentEvent = providerEvent();
    return providerEvent({ id: 'unverified-post-response' });
  };
  let onClaim: () => void = () => {};
  let calendarQueries = 0;
  let busyReads = 0;
  const creates: Array<{ event: GoogleEventInput; operation?: string }> = [];
  const operationsRead: string[] = [];
  const claimResults: boolean[] = [];
  const receipts: Array<{ id: string; url?: string }> = [];
  let resets = 0;

  const assertOwner = (identity: typeof owner, id: string) => {
    assert.deepEqual(identity, owner);
    assert.equal(id, initial.id);
  };
  const options: Options = {
    now,
    store: {
      get: async (identity, id) => {
        assertOwner(identity, id);
        return structuredClone(persisted);
      },
      claimCalendar: async (identity, id) => {
        assertOwner(identity, id);
        if (!persisted || persisted.state !== 'confirmed' || persisted.issue) return null;
        const claimed = persisted.calendarState === 'pending';
        if (claimed) persisted.calendarState = 'preparing';
        claimResults.push(claimed);
        const receipt = { booking: structuredClone(persisted), token: claimed ? claimToken : null };
        if (claimed) onClaim();
        return receipt;
      },
      beginCalendarDispatch: async (identity, id, token) => {
        assertOwner(identity, id);
        assert.equal(token, claimToken);
        if (!persisted || persisted.issue || persisted.calendarState !== 'preparing') return false;
        persisted.calendarState = 'writing';
        return true;
      },
      finishCalendar: async (identity, id, receipt) => {
        assertOwner(identity, id);
        if (!persisted || persisted.state !== 'confirmed' || persisted.calendarState !== 'writing') return null;
        receipts.push(receipt);
        persisted = { ...persisted, calendarState: 'verified', calendar: receipt };
        return structuredClone(persisted);
      },
      resetCalendar: async (identity, id, token, phase) => {
        assertOwner(identity, id);
        assert.equal(token, claimToken);
        resets++;
        if (persisted?.calendarState === phase) persisted.calendarState = 'pending';
      },
    },
    google: async () => {
      calendarQueries++;
      if (!binding) return undefined;
      return {
        binding,
        readPrimaryBusy: async (start, end) => {
          assert.deepEqual([start, end], [initial.start, initial.end]);
          busyReads++;
          if (busyError) throw busyError;
          return primaryBusy;
        },
        createEvent: async (event, operation) => {
          creates.push({ event, operation });
          return create();
        },
        findEventByOperation: async (operation) => {
          operationsRead.push(operation);
          return currentEvent;
        },
      };
    },
    checkAccess: async () => {
      if (!access) throw new Error('Organizer access revoked');
    },
  };

  return {
    run: (input = persisted) => {
      assert.ok(input);
      return syncBookingCalendar(structuredClone(input), owner, options);
    },
    saved: () => persisted, creates, operationsRead, claimResults, receipts,
    calendarQueries: () => calendarQueries, busyReads: () => busyReads, resets: () => resets,
    setPrimaryBusy: (value: GoogleBusyInterval[]) => { primaryBusy = value; },
    setBusyError: (value?: GoogleApiError) => { busyError = value; },
    setBinding: (value?: string) => { binding = value; },
    revokeAccess: () => { access = false; },
    setOnClaim: (value: () => void) => { onClaim = value; },
    setIssue: () => { if (persisted) persisted.issue = 'Supplier reported an issue'; },
    erase: () => { persisted = null; },
    setCreate: (value: () => Promise<GoogleEvent>) => { create = value; },
    show: (value: GoogleEvent) => { currentEvent = value; },
  };
}

test('creates a private event once and stores the independently verified Calendar ID', async () => {
  const flow = fixture();
  flow.setPrimaryBusy([
    { start: '2026-12-01T12:00:00Z', end: booking().start },
    { start: booking().end, end: '2026-12-01T15:30:00Z' },
  ]);
  const first = await flow.run();
  assert.equal(first.state, 'verified');
  assert.deepEqual(flow.creates, [{ operation: operationId, event: {
    title: booking().eventTitle, start: booking().start, end: booking().end, timeZone: booking().timezone, visibility: 'private',
  } }]);
  assert.deepEqual(flow.operationsRead, [operationId]);
  assert.deepEqual(flow.receipts, [{ id: providerEvent().id, url: providerEvent().url }]);
  flow.setBinding(undefined);
  assert.deepEqual(await flow.run(), first);
  assert.equal(flow.calendarQueries(), 1);
  assert.equal(flow.creates.length, 1);
});

test('conflicting, malformed or unavailable availability leaves the confirmed booking pending', async () => {
  const flow = fixture();
  flow.setPrimaryBusy([{ start: '2026-12-01T12:59:00Z', end: '2026-12-01T13:01:00Z' }]);
  assert.deepEqual(await flow.run(), { state: 'conflict' });
  flow.setPrimaryBusy([{ start: booking().start, end: booking().start }]);
  assert.deepEqual(await flow.run(), { state: 'unavailable' });
  flow.setBusyError(new GoogleApiError(503));
  assert.deepEqual(await flow.run(), { state: 'unavailable' });
  flow.setBusyError(new GoogleApiError(401, 'unlinked'));
  assert.deepEqual(await flow.run(), { state: 'reconnect' });
  assert.equal(flow.saved()?.state, 'confirmed');
  assert.equal(flow.saved()?.calendarState, 'pending');
  assert.deepEqual(flow.claimResults, [true, true, true, true]);
  assert.deepEqual(flow.creates, []);
});

test('only a confirmed, upcoming unflagged booking can reserve a new Calendar write', async () => {
  for (const input of [booking({ state: 'offered' }), booking({ issue: 'Supplier requested changed terms' }),
    booking({ start: '2026-11-24T13:00:00Z' }), booking({ end: booking().start })]) {
    const flow = fixture(input);
    assert.deepEqual(await flow.run(), { state: 'issue' });
    assert.equal(flow.calendarQueries(), 0);
    assert.deepEqual(flow.claimResults, []);
  }
});

test('a disconnected or changed Calendar binding prevents all provider reads and writes', async () => {
  const flow = fixture();
  flow.setBinding(undefined);
  assert.deepEqual(await flow.run(), { state: 'reconnect' });
  flow.setBinding('replacement-primary');
  assert.deepEqual(await flow.run(), { state: 'reconnect' });
  assert.equal(flow.busyReads(), 0);
  assert.deepEqual(flow.operationsRead, []);
  assert.deepEqual(flow.creates, []);
  assert.equal(flow.saved()?.calendarState, 'pending');
});

test('owner access lost after the claim resets only the before-write reservation', async () => {
  const flow = fixture();
  flow.setOnClaim(flow.revokeAccess);
  await assert.rejects(flow.run(), /Organizer access revoked/u);
  assert.equal(flow.saved()?.calendarState, 'pending');
  assert.deepEqual(flow.claimResults, [true]);
  assert.equal(flow.resets(), 1);
  assert.deepEqual(flow.creates, []);
  assert.deepEqual(flow.operationsRead, []);
});

test('a supplier issue or erased booking discovered after claim prevents Calendar dispatch', async () => {
  for (const mutation of ['issue', 'erasure'] as const) {
    const flow = fixture();
    flow.setOnClaim(mutation === 'issue' ? flow.setIssue : flow.erase);
    assert.deepEqual(await flow.run(), { state: 'issue' });
    assert.deepEqual(flow.claimResults, [true]);
    assert.equal(flow.resets(), 1);
    assert.deepEqual(flow.creates, []);
    assert.deepEqual(flow.operationsRead, []);
    if (mutation === 'erasure') assert.equal(flow.saved(), null);
    else {
      assert.equal(flow.saved()?.calendarState, 'pending');
      assert.equal(flow.saved()?.issue, 'Supplier reported an issue');
    }
  }
});

test('a definitive Calendar rejection can be retried after the reason is resolved', async () => {
  for (const [error, state] of [[new GoogleApiError(401, 'unlinked'), 'reconnect'], [new GoogleApiError(429), 'unavailable']] as const) {
    const flow = fixture();
    flow.setCreate(async () => { throw error; });
    assert.deepEqual(await flow.run(), { state });
    assert.equal(flow.saved()?.calendarState, 'pending');
    assert.equal(flow.resets(), 1);
    assert.deepEqual(flow.operationsRead, []);
    flow.setCreate(async () => {
      flow.show(providerEvent());
      return providerEvent();
    });
    assert.equal((await flow.run()).state, 'verified');
    assert.deepEqual(flow.creates.map(({ operation }) => operation), [operationId, operationId]);
    assert.deepEqual(flow.operationsRead, [operationId]);
  }
});

test('a lost response is reconciled by read-only replay even if an issue is reported later', async () => {
  const flow = fixture();
  flow.setCreate(async () => { throw new GoogleApiError(0, 'uncertain'); });
  assert.deepEqual(await flow.run(), { state: 'pending' });
  assert.equal(flow.saved()?.calendarState, 'writing');
  flow.setIssue();
  flow.show(providerEvent({ start: '2026-12-01T18:00:00+05:00', end: '2026-12-01T20:00:00+05:00' }));
  const replay = await flow.run();
  assert.equal(replay.state, 'verified');
  assert.equal(flow.saved()?.issue, 'Supplier reported an issue');
  assert.equal(flow.busyReads(), 1);
  assert.deepEqual(flow.claimResults, [true]);
  assert.equal(flow.creates.length, 1);
  assert.equal(flow.resets(), 0);
  assert.deepEqual(flow.operationsRead, [operationId, operationId]);
});

test('a pre-migration writing record remains read-only after an empty Calendar read', async () => {
  const flow = fixture(booking({ calendarState: 'writing' }));
  assert.deepEqual(await flow.run(), { state: 'pending' });
  assert.deepEqual(await flow.run(), { state: 'pending' });
  assert.equal(flow.saved()?.calendarState, 'writing');
  assert.deepEqual(flow.claimResults, []);
  assert.deepEqual(flow.creates, []);
  assert.deepEqual(flow.operationsRead, [operationId, operationId]);
});

test('an operation ID collision or incorrect readback never verifies the booking or frees the claim', async () => {
  for (const stale of [{ id: '..' }, { title: 'Other event' }, { visibility: 'public' },
    { status: 'cancelled' as const }, { status: 'tentative' as const }, { status: undefined },
    { end: '2026-12-01T14:59:00Z' }, { recurring: { seriesId: 'other', originalStart: booking().start } },
    { recurrence: ['RRULE:FREQ=DAILY'] }]) {
    const flow = fixture();
    flow.setCreate(async () => {
      flow.show(providerEvent(stale));
      throw new GoogleApiError(409);
    });
    assert.deepEqual(await flow.run(), { state: 'issue' });
    assert.deepEqual(await flow.run(), { state: 'issue' });
    assert.equal(flow.saved()?.calendarState, 'writing');
    assert.equal(flow.creates.length, 1);
    assert.deepEqual(flow.receipts, []);
    assert.equal(flow.resets(), 0);
  }
});

test('concurrent workers claim the same snapshot but only one can create the event', async () => {
  const original = booking();
  const flow = fixture(original);
  const creating = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  flow.setCreate(async () => {
    creating.resolve();
    await finish.promise;
    flow.show(providerEvent());
    return providerEvent();
  });
  const first = flow.run(original);
  try {
    await creating.promise;
    assert.deepEqual(await flow.run(original), { state: 'pending' });
  } finally {
    finish.resolve();
  }
  assert.equal((await first).state, 'verified');
  assert.deepEqual(flow.claimResults, [true, false]);
  assert.equal(flow.creates.length, 1);
  assert.deepEqual(flow.operationsRead, [operationId, operationId]);
});
