import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { GoogleApi, GoogleApiError, type GoogleBookingRescheduleTarget } from '../src/google-api.js';

const binding = 'booking-move-fixture';
const operationId = 'event-booking:9697b565-8119-48b7-ac62-b0651804e16d';
const requestId = '304a2805-235c-405a-b81a-f8110c84ff61';
const eventId = createHash('sha256').update(JSON.stringify([binding, 'event', operationId])).digest('hex');
const route = '/calendar/v3/calendars/primary/events';
const etag = '"reviewed-booking"';
const movedEtag = '"moved-booking"';
const target: GoogleBookingRescheduleTarget = { operationId, id: eventId, etag, timeZone: 'Asia/Almaty', title: 'Private booking fixture',
  fromStart: '2099-08-12T09:00:00.000Z', fromEnd: '2099-08-12T10:00:00.000Z',
  toStart: '2099-08-12T09:30:00.000Z', toEnd: '2099-08-12T10:30:00.000Z' };
const point = (dateTime: string) => ({ dateTime, timeZone: target.timeZone });
const original = { id: eventId, summary: target.title, etag, status: 'confirmed', visibility: 'private',
  organizer: { self: true }, start: point(target.fromStart), end: point(target.fromEnd), description: 'Preserve this field',
  extendedProperties: { private: { brAInOperation: eventId, separatePrivateField: 'keep' }, shared: { unrelated: 'keep' } } };
type RecordFields = Partial<Omit<typeof original, 'extendedProperties'>> & {
  extendedProperties?: { private?: Record<string, string>; shared?: Record<string, string> };
  attendees?: { self: boolean }[]; attendeesOmitted?: boolean; locked?: boolean; recurrence?: string[];
  recurringEventId?: string; eventType?: string;
};
type BusyPage = { accessRole: string; timeZone: string; nextPageToken?: string; items: object[] };
const page = (items: object[], nextPageToken?: string): BusyPage => ({ accessRole: 'owner', timeZone: target.timeZone, items, nextPageToken });

function fixture(beforeDispatch?: () => Promise<void>) {
  const state: { event: RecordFields | null; busy: (token: string | null) => BusyPage; loseResponse: boolean } = {
    event: original, busy: () => page([original]), loseResponse: false,
  };
  const calls: { method: string; url: URL; etag: string | null; body?: RecordFields }[] = [];
  const api = new GoogleApi({ binding, accessToken: async () => 'fixture-token', beforeDispatch, request: async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://www.googleapis.com');
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as RecordFields : undefined;
    assert.equal(headers.get('authorization'), 'Bearer fixture-token');
    calls.push({ method, url, etag: headers.get('if-match'), body });
    if (url.pathname === route) {
      assert.equal(method, 'GET');
      return Response.json(state.busy(url.searchParams.get('pageToken')));
    }
    assert.equal(url.pathname, `${route}/${eventId}`);
    if (method === 'GET') return state.event ? Response.json(state.event) : new Response(null, { status: 404 });
    assert.equal(method, 'PATCH');
    if (headers.get('if-match') !== state.event?.etag) return new Response(null, { status: 412 });
    state.event = { ...state.event, ...body, etag: movedEtag, extendedProperties: {
      ...state.event?.extendedProperties, ...body?.extendedProperties,
    } };
    if (state.loseResponse) throw new Error('Fixture transport lost the PATCH response');
    return Response.json(state.event);
  } });
  return { changes: api.bookingReschedules, state, calls };
}

const failure = (status: number, reason?: GoogleApiError['reason']) => (error: unknown) =>
  error instanceof GoogleApiError && error.status === status && (reason === undefined || error.reason === reason);

test('moves the same private booking, excludes its overlapping source and independently proves the exact new slot', async () => {
  const { changes, state, calls } = fixture();
  assert.equal(await changes.available(target), true);
  assert.equal(calls[1]?.url.searchParams.get('timeMin'), target.toStart);
  assert.equal(calls[1]?.url.searchParams.get('timeMax'), target.toEnd);
  assert.match(calls[1]?.url.searchParams.get('fields') ?? '', /items\(id,etag,/u);
  assert.equal(await changes.move(target, requestId, async () => {
    assert.deepEqual(calls.map(({ method }) => method), ['GET', 'GET', 'GET', 'GET']);
    return true;
  }), true);
  const patch = calls[4]!;
  assert.equal(patch.etag, etag);
  assert.equal(patch.url.search, '?sendUpdates=none');
  const marker = patch.body?.extendedProperties?.private?.brAInBookingMove;
  assert.match(marker ?? '', /^[0-9a-f]{64}$/u);
  assert.deepEqual(patch.body, { start: point(target.toStart), end: point(target.toEnd), extendedProperties: { private: {
    brAInOperation: eventId, separatePrivateField: 'keep', brAInBookingMove: marker,
  } } });
  assert.equal(state.event?.visibility, 'private');
  assert.equal(state.event?.description, original.description);
  assert.deepEqual(state.event?.extendedProperties?.shared, original.extendedProperties.shared);
  assert.equal(await changes.verify(target, requestId), true);
  assert.deepEqual(calls.map(({ method }) => method), ['GET', 'GET', 'GET', 'GET', 'PATCH', 'GET']);
  state.event = { ...state.event, summary: 'Renamed after moving' };
  assert.equal(await changes.verify(target, requestId), false);
});

test('fresh full availability can prevent dispatch even if the first preview was free', async () => {
  const { changes, state, calls } = fixture();
  assert.equal(await changes.available(target), true);
  const conflict = { id: 'different-booking', start: point('2099-08-12T10:00:00.000Z'), end: point(target.toEnd) };
  state.busy = (token) => token ? page([conflict]) : page([original], 'second-page');
  await assert.rejects(changes.move(target, requestId, async () => assert.fail('Busy slot must not claim dispatch')), failure(409, 'busy'));
  assert.equal(calls.at(-1)?.url.searchParams.get('pageToken'), 'second-page');
  assert.equal(await changes.available(target), false);
  state.busy = (token) => token ? page([], 'stalled-page') : page([original], 'stalled-page');
  await assert.rejects(changes.move(target, requestId, async () => assert.fail('Incomplete read must not claim dispatch')),
    failure(502, 'uncertain'));
  assert.ok(calls.every(({ method }) => method === 'GET'));
});

test('rejects a changed source ETag, altered reviewed times, a foreign event or source version in busy listing', async () => {
  const { changes, state, calls } = fixture();
  const noClaim = async () => assert.fail('A stale request must not claim dispatch');
  const foreignId = createHash('sha256').update(JSON.stringify(['other-binding', 'event', operationId])).digest('hex');
  await assert.rejects(changes.move({ ...target, id: foreignId }, requestId, noClaim), failure(412, 'stale'));
  assert.equal(calls.length, 0);
  await assert.rejects(changes.move({ ...target, toEnd: target.fromEnd }, requestId, noClaim), failure(400, 'invalid'));
  assert.equal(calls.length, 0);
  for (const event of [{ ...original, etag: movedEtag }, { ...original, attendees: [{ self: true }] },
    { ...original, start: point(target.toStart), end: point(target.toEnd) }, { ...original, visibility: 'public' },
    { ...original, recurringEventId: 'series-id' }, { ...original, organizer: { self: false } }]) {
    state.event = event;
    await assert.rejects(changes.move(target, requestId, noClaim), failure(412, 'stale'));
  }
  state.event = original;
  state.busy = () => page([{ ...original, etag: movedEtag }]);
  await assert.rejects(changes.move(target, requestId, noClaim), failure(412, 'stale'));
  assert.ok(calls.every(({ method }) => method === 'GET'));
});

test('claims only after the transport permission check and a provider compare-and-set rejects a late edit', async () => {
  let guards = 0;
  const revoked = fixture(async () => {
    if (++guards === 3) throw new Error('Fixture owner access revoked after availability');
  });
  await assert.rejects(revoked.changes.move(target, requestId, async () => assert.fail('Revoked access must not reserve a write')),
    /Fixture owner access revoked/u);
  assert.deepEqual(revoked.calls.map(({ method }) => method), ['GET', 'GET']);

  const { changes, calls, state } = fixture();
  assert.equal(await changes.move(target, requestId, async () => false), false);
  assert.deepEqual(calls.map(({ method }) => method), ['GET', 'GET']);
  await assert.rejects(changes.move(target, requestId, async () => {
    state.event = { ...original, etag: '"edited-during-claim"' };
    return true;
  }), failure(412, 'stale'));
  assert.equal(calls.at(-1)?.method, 'PATCH');
  assert.equal(state.event?.start?.dateTime, target.fromStart);
});

test('a lost response reconciles only the precise changed event with the approved move marker', async () => {
  const { changes, state, calls } = fixture();
  state.loseResponse = true;
  await assert.rejects(changes.move(target, requestId), failure(0));
  assert.equal(await changes.verify(target, requestId), true);
  assert.equal(await changes.verify(target, 'bdf8134c-f641-4995-9a70-df59d3e9cc23'), false);
  const saved = state.event!;
  for (const event of [null, { ...saved, etag }, { ...saved, id: 'wrong-event' }, { ...saved, status: 'cancelled' },
    { ...saved, start: point(target.fromStart) }, { ...saved, end: point(target.fromEnd) },
    { ...saved, extendedProperties: { private: { brAInOperation: eventId } } }]) {
    state.event = event;
    assert.equal(await changes.verify(target, requestId), false);
  }
  state.event = saved;
  await assert.rejects(changes.move(target, requestId), failure(412, 'stale'));
  assert.equal(calls.filter(({ method }) => method === 'PATCH').length, 1);
});
