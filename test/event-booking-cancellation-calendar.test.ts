import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { GoogleApi, GoogleApiError } from '../src/google-api.js';

const binding = 'fixture-organizer';
const operation = 'event-booking:9697b565-8119-48b7-ac62-b0651804e16d';
const eventId = createHash('sha256').update(JSON.stringify([binding, 'event', operation])).digest('hex');
const calendar = `/calendar/v3/calendars/primary/events/${eventId}`;
const etag = '"approved-event-version"';
const bookedEvent = {
  id: eventId, summary: 'Fixture booking', status: 'confirmed', visibility: 'private', organizer: { self: true },
  start: { dateTime: '2099-08-12T10:00:00Z' }, end: { dateTime: '2099-08-12T11:00:00Z' }, etag,
  extendedProperties: { private: { brAInOperation: eventId } },
};

function fixture(beforeDispatch?: () => Promise<void>) {
  const state: { event: object | null; deleteStatus: number; loseResponse: boolean } = {
    event: bookedEvent, deleteStatus: 204, loseResponse: false,
  };
  const calls: Array<{ url: URL; method: string; headers: Headers; body: RequestInit['body'] }> = [];
  const api = new GoogleApi({ binding, accessToken: async () => 'fixture-token', beforeDispatch, request: async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    assert.equal(url.origin, 'https://www.googleapis.com');
    assert.equal(headers.get('authorization'), 'Bearer fixture-token');
    calls.push({ url, method, headers, body: init?.body });
    if (method === 'GET') return state.event ? Response.json(state.event) : new Response(null, { status: 404 });
    assert.equal(method, 'DELETE');
    if (state.deleteStatus === 204) state.event = { id: eventId, status: 'cancelled' };
    if (state.loseResponse) throw new Error('fixture lost transport response');
    return new Response(null, { status: state.deleteStatus });
  } });
  return { api, state, calls };
}

const failure = (status: number, reason?: GoogleApiError['reason']) => (error: unknown) =>
  error instanceof GoogleApiError && error.status === status && (reason === undefined || error.reason === reason);

test('private booking cancellation sends one versioned DELETE and obtains a separate exact tombstone', async () => {
  const { api, calls } = fixture();
  const changes = api.bookingCancellations;
  const reviewed = await changes.read(operation, eventId);
  assert.equal(reviewed.state, 'active');
  assert.equal(reviewed.event.etag, etag);
  await changes.cancel(operation, eventId, etag);
  assert.deepEqual(calls.map(({ method }) => method), ['GET', 'GET', 'DELETE']);
  assert.equal(calls[2]!.headers.get('if-match'), etag);
  assert.equal(calls[2]!.url.search, '?sendUpdates=none');
  assert.equal(calls[2]!.body, undefined);
  assert.deepEqual(await changes.read(operation, eventId), { state: 'cancelled' });
  assert.deepEqual(calls.map(({ method }) => method), ['GET', 'GET', 'DELETE', 'GET']);
  assert.ok(calls.every(({ url }) => url.pathname === calendar));
});

test('operation IDs are derived from the original organizer connection and checked before any Calendar call', async () => {
  const { api, calls } = fixture();
  const changes = api.bookingCancellations;
  const wrongBindingId = createHash('sha256').update(JSON.stringify(['another-binding', 'event', operation])).digest('hex');
  const unrelatedOperation = operation.replace('event-booking:', 'meeting-hold:');
  const unrelatedId = createHash('sha256').update(JSON.stringify([binding, 'event', unrelatedOperation])).digest('hex');
  for (const [candidate, id] of [[operation, wrongBindingId], [unrelatedOperation, unrelatedId]] as const) {
    assert.deepEqual(await changes.read(candidate, id), { state: 'unavailable' });
    await assert.rejects(changes.cancel(candidate, id, etag), failure(412, 'stale'));
  }
  await assert.rejects(changes.cancel(operation, eventId, '*'), failure(400, 'invalid'));
  assert.equal(calls.length, 0);
});

test('approval expires on a changed ETag and the provider independently applies If-Match', async () => {
  const { api, state, calls } = fixture();
  state.event = { ...bookedEvent, etag: '"changed-version"' };
  await assert.rejects(api.bookingCancellations.cancel(operation, eventId, etag), failure(412, 'stale'));
  assert.deepEqual(calls.map(({ method }) => method), ['GET']);
  state.event = bookedEvent;
  state.deleteStatus = 412;
  await assert.rejects(api.bookingCancellations.cancel(operation, eventId, etag), failure(412, 'stale'));
  assert.equal(calls.at(-1)?.headers.get('if-match'), etag);
  assert.equal((await api.bookingCancellations.read(operation, eventId)).state, 'active');
});

test('cancellation reserves dispatch only after the last version check and requires a current claim', async () => {
  const { api, state, calls } = fixture();
  const changes = api.bookingCancellations;
  const claim = async () => {
    assert.deepEqual(calls.map(({ method }) => method), ['GET', 'GET']);
    return false;
  };
  state.event = { ...bookedEvent, etag: '"changed-version"' };
  await assert.rejects(changes.cancel(operation, eventId, etag, async () => assert.fail('Stale preflight must not reserve dispatch')),
    failure(412, 'stale'));
  state.event = bookedEvent;
  assert.equal(await changes.cancel(operation, eventId, etag, claim), false);
  assert.deepEqual(calls.map(({ method }) => method), ['GET', 'GET']);
  assert.equal((await changes.read(operation, eventId)).state, 'active');
});

test('a transport permission check that fails after preflight does not reserve the Calendar write', async () => {
  let checks = 0;
  const { api, calls } = fixture(async () => {
    if (++checks === 2) throw new Error('Fixture owner access expired');
  });
  await assert.rejects(api.bookingCancellations.cancel(operation, eventId, etag,
    async () => assert.fail('Permission failure must not reserve dispatch')), /Fixture owner access expired/u);
  assert.deepEqual(calls.map(({ method }) => method), ['GET']);
});

test('rejects unowned, attended, recurring, past, or changed provider records before destructive dispatch', async () => {
  const { api, state, calls } = fixture();
  for (const update of [
    { id: 'different-provider-record' }, { organizer: undefined }, { organizer: { self: false } },
    { visibility: 'public' }, { visibility: undefined }, { extendedProperties: undefined },
    { extendedProperties: { private: { brAInOperation: 'different-operation' } } },
    { attendees: [{ self: false }] }, { attendees: [{ self: true }] }, { attendeesOmitted: true }, { locked: true },
    { recurrence: ['RRULE:FREQ=DAILY'] }, { recurringEventId: 'parent-series' },
    { originalStartTime: bookedEvent.start }, { start: { date: '2099-08-12' }, end: { date: '2099-08-13' } },
    { start: { dateTime: '2000-08-12T10:00:00Z' }, end: { dateTime: '2000-08-12T11:00:00Z' } },
  ]) {
    state.event = { ...bookedEvent, ...update };
    await assert.rejects(api.bookingCancellations.cancel(operation, eventId, etag), failure(412, 'stale'));
  }
  assert.ok(calls.every(({ method }) => method === 'GET'));
});

test('lost dispatch response is reconciled by read while absence or contradictory tombstones stay unavailable', async () => {
  const { api, state, calls } = fixture();
  state.loseResponse = true;
  await assert.rejects(api.bookingCancellations.cancel(operation, eventId, etag), failure(0));
  assert.deepEqual(await api.bookingCancellations.read(operation, eventId), { state: 'cancelled' });
  for (const event of [null, { id: eventId }, { id: 'other-event', status: 'cancelled' },
    { id: eventId, status: 'cancelled', extendedProperties: { private: { brAInOperation: 'other-marker' } } },
    { id: eventId, status: 'cancelled', recurringEventId: 'other-series' }]) {
    state.event = event;
    assert.deepEqual(await api.bookingCancellations.read(operation, eventId), { state: 'unavailable' });
  }
  assert.equal(calls.filter(({ method }) => method === 'DELETE').length, 1);
});
