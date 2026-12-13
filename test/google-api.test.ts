import assert from 'node:assert/strict';
import test from 'node:test';
import { GoogleApi, GoogleApiError, listGoogleTaskGroups, maxTasksPerListForLookup } from '../src/google-api.js';
import { JobLeaseLostError } from '../src/job-lease.js';

const start = '2026-11-20T15:00:00+05:00';
const end = '2026-11-20T16:00:00+05:00';
const baseEvent = {
  id: 'event1', summary: 'Demo session', start: { dateTime: start }, end: { dateTime: end },
  etag: '"version1"', organizer: { self: true }, status: 'confirmed',
};
const noteId = 'braintestdoc';
const mimeType = 'application/vnd.google-apps.document';
const file = { id: noteId, name: 'Fresh note', mimeType, trashed: false, appProperties: { brAInNote: '1' } };
const docBody = { documentId: noteId, revisionId: 'rev1', body: { content: [
  { endIndex: 1 },
  { endIndex: 5, paragraph: { elements: [{ textRun: { content: 'xyz\n' } }] } },
] } };

test('Calendar paginates within a bounded window and accepts both all-day and timed events', async () => {
  let calls = 0;
  const api = new GoogleApi({
    accessToken: async () => 'demo',
    request: async (input) => {
      const url = new URL(String(input));
      assert.equal(url.pathname, '/calendar/v3/calendars/primary/events');
      assert.equal(url.searchParams.get('singleEvents'), 'true');
      assert.equal(url.searchParams.get('timeMin'), start);
      assert.equal(url.searchParams.get('timeMax'), end);
      calls++;
      if (calls === 1) return Response.json({ items: [baseEvent], nextPageToken: 'next' });
      assert.equal(url.searchParams.get('pageToken'), 'next');
      return Response.json({ items: [{ ...baseEvent, id: 'event2', start: { date: '2026-11-20' }, end: { date: '2026-11-21' } }] });
    },
  });
  const result = await api.listEvents({ timeMin: start, timeMax: end, limit: 2 });
  assert.deepEqual(result.map((event) => [event.id, event.start]), [['event1', start], ['event2', '2026-11-20']]);
  assert.equal(calls, 2);
});

test('primary availability requests projected event fields and merges only busy times across complete pages', async () => {
  const page = { accessRole: 'owner', timeZone: 'Asia/Almaty' };
  const timed = (id: string, start: string, end: string, extra: object = {}) => ({
    id, start: { dateTime: start }, end: { dateTime: end }, ...extra,
  });
  let calls = 0;
  const api = new GoogleApi({ accessToken: async () => 'demo', request: async (input, init) => {
    const url = new URL(String(input));
    assert.equal(init?.method ?? 'GET', 'GET');
    assert.equal(url.pathname, '/calendar/v3/calendars/primary/events');
    assert.deepEqual(Object.fromEntries(url.searchParams.entries()), {
      timeMin: '2026-11-20T10:00:00.000Z', timeMax: '2026-11-20T14:00:01.000Z',
      singleEvents: 'true', showDeleted: 'false', showHiddenInvitations: 'true', maxResults: '100',
      fields: 'nextPageToken,accessRole,timeZone,items(id,start(date,dateTime),end(date,dateTime),status,transparency,attendees(self,responseStatus),attendeesOmitted)',
      ...(calls ? { pageToken: 'next' } : {}),
    });
    calls += 1;
    if (calls === 1) return Response.json({ ...page, nextPageToken: 'next', items: [
      timed('private', '2026-11-20T09:00:00Z', '2026-11-20T11:00:00Z', { summary: 'Private subject' }),
      timed('free', '2026-11-20T12:00:00Z', '2026-11-20T13:00:00Z', { transparency: 'transparent' }),
      timed('declined', '2026-11-20T11:30:00Z', '2026-11-20T13:00:00Z', { attendees: [{ self: true, responseStatus: 'declined' }] }),
      { id: 'cancelled', status: 'cancelled' },
    ] });
    return Response.json({ ...page, items: [
      timed('overlap', '2026-11-20T10:30:00Z', '2026-11-20T11:30:00Z', { attendees: [{ responseStatus: 'declined' }] }),
      timed('tied', '2026-11-20T11:30:00Z', '2026-11-20T12:00:00Z', { status: 'tentative' }),
      timed('clipped', '2026-11-20T13:30:00Z', '2026-11-20T14:30:00Z', {
        attendeesOmitted: true, attendees: [{ self: true, responseStatus: 'declined' }],
      }),
    ] });
  } });
  assert.deepEqual(await api.readPrimaryBusy('2026-11-20T15:00:00.500+05:00', '2026-11-20T19:00:00.500+05:00'), [
    { start: '2026-11-20T10:00:00.500Z', end: '2026-11-20T12:00:00.000Z' },
    { start: '2026-11-20T13:30:00.000Z', end: '2026-11-20T14:00:00.500Z' },
  ]);
  assert.equal(calls, 2);
});

test('primary availability interprets an all-day block in the Calendar timezone across daylight saving', async () => {
  const api = new GoogleApi({ accessToken: async () => 'demo', request: async () => Response.json({
    accessRole: 'owner', timeZone: 'America/New_York', items: [{ id: 'all-day', status: 'confirmed',
      start: { date: '2026-03-08' }, end: { date: '2026-03-09' } }],
  }) });
  assert.deepEqual(await api.readPrimaryBusy('2026-03-08T00:00:00Z', '2026-03-10T00:00:00Z'), [
    { start: '2026-03-08T05:00:00.000Z', end: '2026-03-09T04:00:00.000Z' },
  ]);
});

test('primary availability excludes only the exact reviewed event version', async () => {
  const neighbour = { ...baseEvent, id: 'overlap' };
  const adjacent = { ...baseEvent, id: 'adjacent', start: { dateTime: end },
    end: { dateTime: '2026-11-20T17:00:00+05:00' } };
  const transparent = { ...baseEvent, id: 'transparent', transparency: 'transparent' };
  let items: object[] = [baseEvent, neighbour, adjacent, transparent];
  const api = new GoogleApi({ accessToken: async () => 'demo', request: async (input, init) => {
    const url = new URL(String(input));
    assert.equal(init?.method ?? 'GET', 'GET');
    assert.equal(url.pathname, '/calendar/v3/calendars/primary/events');
    assert.equal(url.searchParams.get('fields'),
      'nextPageToken,accessRole,timeZone,items(id,etag,start(date,dateTime),end(date,dateTime),status,transparency,attendees(self,responseStatus),attendeesOmitted)');
    return Response.json({ accessRole: 'owner', timeZone: 'Asia/Almaty', items });
  } });
  const exclude = { id: baseEvent.id, etag: baseEvent.etag };
  assert.deepEqual(await api.readPrimaryBusy(start, end, exclude),
    [{ start: '2026-11-20T10:00:00.000Z', end: '2026-11-20T11:00:00.000Z' }]);
  items = [baseEvent, adjacent, transparent];
  assert.deepEqual(await api.readPrimaryBusy(start, end, exclude), []);
  await assert.rejects(api.readPrimaryBusy(start, end, { ...exclude, etag: '"older"' }), error('stale', 412));
  items = [{ ...baseEvent, etag: undefined }];
  await assert.rejects(api.readPrimaryBusy(start, end, exclude), error('stale', 412));
});

test('primary availability fails closed for incomplete pages, duplicate IDs, unknown ownership and invalid intervals', async () => {
  const ownerPage = { accessRole: 'owner', timeZone: 'Asia/Almaty' };
  const api = (payload: (call: number) => object) => {
    let calls = 0;
    return new GoogleApi({ accessToken: async () => 'demo', request: async () => Response.json(payload(++calls)) });
  };
  for (const payload of [
    () => ({ ...ownerPage, items: [], nextPageToken: 'repeated' }),
    (call: number) => ({ ...ownerPage, items: [], nextPageToken: String(call) }),
    (call: number) => ({ ...ownerPage, items: [baseEvent], ...(call === 1 ? { nextPageToken: 'next' } : {}) }),
    (call: number) => ({ ...ownerPage, items: [], ...(call === 1 ? { nextPageToken: 'next' } : { timeZone: 'UTC' }) }),
    () => ({ ...ownerPage, items: [{ ...baseEvent, end: { date: '2026-11-20' } }] }),
    () => ({ ...ownerPage, items: [{ ...baseEvent, start: { dateTime: end }, end: { dateTime: start } }] }),
    () => ({ ...ownerPage, items: [], accessRole: 'reader' }),
    () => ({ ...ownerPage, items: [], error: { code: 503 } }),
    () => ownerPage,
  ]) {
    await assert.rejects(api(payload).readPrimaryBusy(start, end), (failure: unknown) => failure instanceof GoogleApiError && failure.status === 502);
  }
  assert.deepEqual(await api(() => ({ ...ownerPage, items: [] })).readPrimaryBusy(start, end), []);
});

test('primary availability rejects invalid windows before sending and distinguishes provider rejection from a free calendar', async () => {
  let calls = 0;
  const api = new GoogleApi({ accessToken: async () => 'demo', request: async () => {
    calls += 1;
    return new Response(null, { status: 403 });
  } });
  for (const [from, to] of [[end, start], ['2026-11-20T15:00:00', end], [start, '2026-11-29T15:00:00+05:00']]) {
    await assert.rejects(api.readPrimaryBusy(from!, to!), error('invalid', 400));
  }
  assert.equal(calls, 0);
  await assert.rejects(api.readPrimaryBusy(start, end), error('provider', 403));
  assert.equal(calls, 1);
});

test('Calendar retries an authenticated create with the same event ID and recovers a duplicate by owner marker', async () => {
  let calls = 0;
  let refreshes = 0;
  let checks = 0;
  let eventId = '';
  const api = new GoogleApi({
    binding: 'grant-1',
    accessToken: async (rejected) => {
      if (!rejected) return 'oldToken';
      assert.equal(rejected, 'oldToken');
      refreshes++;
      return 'newToken';
    },
    beforeDispatch: async () => { checks++; },
    request: async (input, init) => {
      calls++;
      const url = new URL(String(input));
      const token = new Headers(init?.headers).get('authorization');
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        assert.match(body.id, /^[a-f0-9]{64}$/u);
        assert.equal(body.id, body.extendedProperties.private.brAInOperation);
        assert.equal(url.searchParams.get('sendUpdates'), 'none');
        if (calls === 1) {
          eventId = body.id;
          assert.equal(token, 'Bearer oldToken');
          return new Response(null, { status: 401 });
        }
        assert.equal(token, 'Bearer newToken');
        assert.equal(body.id, eventId);
        return new Response(null, { status: 409 });
      }
      assert.ok(url.pathname.endsWith(eventId));
      return Response.json({ ...baseEvent, id: eventId, extendedProperties: { private: { brAInOperation: eventId } } });
    },
  });
  const created = await api.createEvent({ title: baseEvent.summary, start, end }, 'operation-1');
  assert.equal(created.id, eventId);
  assert.equal((await api.findEventByOperation('operation-1'))?.id, eventId);
  assert.deepEqual([calls, checks, refreshes], [4, 4, 1]);
});

test('Calendar preserves concurrency control and declines shared or changed calendar events', async () => {
  let source: object = baseEvent;
  let writes = 0;
  const api = new GoogleApi({
    accessToken: async () => 'demo',
    request: async (_, init) => {
      if (!init?.method) return Response.json(source);
      writes++;
      assert.equal(init.method, 'PATCH');
      assert.equal(new Headers(init.headers).get('if-match'), '"version1"');
      assert.deepEqual(JSON.parse(String(init.body)), { summary: 'New title' });
      return Response.json({ ...source, summary: 'New title' });
    },
  });
  assert.equal((await api.updateEvent('event1', { title: 'New title' }, '"version1"')).title, 'New title');
  await assert.rejects(api.updateEvent('event1', { title: 'Wrong version' }, '"version0"'), error('stale', 412));
  source = { ...baseEvent, attendees: [{ self: false }] };
  await assert.rejects(api.deleteEvent('event1'), error('read-only', 403));
  source = { ...baseEvent, recurringEventId: 'series1' };
  await assert.rejects(api.deleteEvent('event1'), error('read-only', 403));
  assert.equal(writes, 1);
});

const occurrenceId = 'series1_20261120T100000Z';
const occurrence = { seriesId: 'series1', originalStart: start };
const seriesInstance = {
  ...baseEvent, id: occurrenceId, recurringEventId: occurrence.seriesId,
  originalStartTime: { dateTime: start },
  start: { dateTime: start, timeZone: 'Asia/Almaty' },
  end: { dateTime: end, timeZone: 'Asia/Almaty' },
};

test('Calendar moves and restores exactly one owned recurring occurrence using fresh ETags', async () => {
  const movedStart = '2026-11-21T12:00:00+05:00';
  const movedEnd = '2026-11-21T13:00:00+05:00';
  let current = seriesInstance;
  const writes: Array<{ etag: string | null; body: unknown }> = [];
  const api = new GoogleApi({
    accessToken: async () => 'demo',
    request: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.pathname, `/calendar/v3/calendars/primary/events/${occurrenceId}`);
      if (!init?.method) return Response.json(current);
      assert.equal(init.method, 'PATCH');
      assert.equal(url.searchParams.get('sendUpdates'), 'none');
      const body = JSON.parse(String(init.body));
      writes.push({ etag: new Headers(init.headers).get('if-match'), body });
      current = { ...current, ...body, etag: `"version${writes.length + 1}"` };
      return Response.json(current);
    },
  });
  const before = await api.getEvent(occurrenceId);
  assert.deepEqual(before?.recurring, occurrence);
  const moved = await api.updateEvent(occurrenceId, { start: movedStart, end: movedEnd }, before?.etag, before?.recurring);
  assert.deepEqual([moved.start, moved.end, moved.recurring], [movedStart, movedEnd, occurrence]);
  const after = await api.updateEvent(occurrenceId, { start, end }, moved.etag, moved.recurring);
  assert.deepEqual([after.start, after.end, after.recurring], [start, end, occurrence]);
  assert.deepEqual(writes.map(({ etag, body }) => [etag, body]), [
    ['"version1"', { start: { dateTime: movedStart, timeZone: 'Asia/Almaty' }, end: { dateTime: movedEnd, timeZone: 'Asia/Almaty' } }],
    ['"version2"', { start: { dateTime: start, timeZone: 'Asia/Almaty' }, end: { dateTime: end, timeZone: 'Asia/Almaty' } }],
  ]);
});

test('Calendar refuses unscoped, stale, unsupported and shared recurring mutations before dispatch', async () => {
  let current: object = seriesInstance;
  const api = new GoogleApi({
    accessToken: async () => 'demo',
    request: async (_, init) => {
      assert.equal(init?.method, undefined, 'refused mutation must issue no writes');
      return Response.json(current);
    },
  });
  const update = (etag?: string, target?: typeof occurrence, patch = { title: 'New title' }) => api.updateEvent(occurrenceId, patch, etag, target);
  await assert.rejects(update(seriesInstance.etag), error('read-only', 403));
  await assert.rejects(update(undefined, occurrence), error('read-only', 403));
  await assert.rejects(update('"stale"', occurrence), error('stale', 412));
  await assert.rejects(update(seriesInstance.etag, { ...occurrence, seriesId: 'other-series' }), error('stale', 412));
  await assert.rejects(update(seriesInstance.etag, { ...occurrence, originalStart: end }), error('stale', 412));
  await assert.rejects(api.updateEvent(occurrenceId, { status: 'cancelled' }, seriesInstance.etag, occurrence), error('read-only', 403));
  await assert.rejects(api.updateEvent(occurrenceId, { timeZone: 'Europe/London' }, seriesInstance.etag, occurrence), error('read-only', 403));
  await assert.rejects(api.deleteEvent(occurrenceId, seriesInstance.etag), error('read-only', 403));
  for (const forbidden of [
    { recurrence: ['RRULE:FREQ=WEEKLY'] }, { attendees: [{ self: false }] }, { organizer: undefined },
    { organizer: { self: false } }, { locked: true }, { attendeesOmitted: true }, { originalStartTime: undefined },
    { originalStartTime: { date: '2026-11-20' } }, { status: 'cancelled' },
  ]) {
    current = { ...seriesInstance, ...forbidden };
    await assert.rejects(update(seriesInstance.etag, occurrence), error('read-only', 403));
  }
});

function futureOccurrenceCancellationFixture() {
  const future = Date.now() + 7_200_000;
  const actualStart = new Date(future).toISOString();
  const originalStart = new Date(future - 900_000).toISOString();
  const target = { id: occurrenceId, seriesId: occurrence.seriesId, originalStart, start: actualStart, etag: baseEvent.etag };
  const event = {
    ...seriesInstance, start: { dateTime: actualStart }, end: { dateTime: new Date(future + 3_600_000).toISOString() },
    originalStartTime: { dateTime: originalStart },
  };
  const tombstone = { id: target.id, recurringEventId: target.seriesId, originalStartTime: event.originalStartTime, status: 'cancelled' };
  return { target, event, tombstone };
}

test('Calendar conditionally cancels only the selected timed occurrence and verifies sparse tombstones by a separate read', async () => {
  const { target, event, tombstone } = futureOccurrenceCancellationFixture();
  let current: object = event;
  const methods: string[] = [];
  const api = new GoogleApi({
    accessToken: async () => 'demo',
    request: async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      methods.push(method);
      assert.equal(url.pathname, `/calendar/v3/calendars/primary/events/${target.id}`);
      if (method === 'GET') return Response.json(current);
      assert.equal(method, 'PATCH');
      assert.equal(url.search, '?sendUpdates=none');
      assert.equal(new Headers(init?.headers).get('if-match'), target.etag);
      assert.deepEqual(JSON.parse(String(init?.body)), { status: 'cancelled' });
      return Response.json(tombstone);
    },
  });
  const cancellation = api.occurrenceCancellations;
  assert.equal(await cancellation.inspect(target), 'eligible');
  await cancellation.cancel(target);
  assert.deepEqual(methods, ['GET', 'GET', 'PATCH']);
  assert.equal(await cancellation.inspect(target), 'eligible', 'a PATCH response is not independent verification');
  current = tombstone;
  assert.equal(await cancellation.inspect(target), 'cancelled');
  await assert.rejects(cancellation.cancel(target), error('stale', 412));
  assert.equal(methods.filter((method) => method === 'PATCH').length, 1);
});

test('Calendar rejects ineligible and stale occurrence cancellations and refuses unrelated tombstones', async () => {
  const { target, event, tombstone } = futureOccurrenceCancellationFixture();
  let current: object | null = event;
  let reads = 0;
  const api = new GoogleApi({
    accessToken: async () => 'demo',
    request: async (_, init) => {
      assert.equal(init?.method, undefined, 'ineligible target must issue no writes');
      reads++;
      return current ? Response.json(current) : new Response(null, { status: 404 });
    },
  });
  const cancellation = api.occurrenceCancellations;
  const equalIds = { ...target, id: target.seriesId };
  await assert.rejects(cancellation.inspect(equalIds), error('invalid', 400));
  await assert.rejects(cancellation.cancel(equalIds), error('invalid', 400));
  assert.equal(reads, 0);

  for (const protectedData of [
    { organizer: undefined }, { organizer: { self: false } }, { locked: true }, { recurrence: ['RRULE:FREQ=DAILY'] },
    { attendees: [{ self: false }] }, { attendees: [{ self: true, additionalGuests: 1 }] }, { attendeesOmitted: true },
    { eventType: 'outOfOffice' }, { start: { date: target.start.slice(0, 10) } },
  ]) {
    current = { ...event, ...protectedData };
    assert.equal(await cancellation.inspect(target), 'unavailable');
    await assert.rejects(cancellation.cancel(target), error('read-only', 403));
  }
  for (const staleData of [
    { etag: '"moved-version"' }, { originalStartTime: event.start }, { start: event.originalStartTime },
    { id: 'unrelated' }, { recurringEventId: 'other-series' }, { etag: undefined },
  ]) {
    current = { ...event, ...staleData };
    assert.equal(await cancellation.inspect(target), 'unavailable');
    await assert.rejects(cancellation.cancel(target), error('stale', 412));
  }
  current = event;
  const past = { ...target, start: new Date(Date.now() - 60_000).toISOString() };
  assert.equal(await cancellation.inspect(past), 'unavailable');
  await assert.rejects(cancellation.cancel(past), error('stale', 412));

  for (const unproven of [
    null, { id: target.id, status: 'cancelled' }, { ...tombstone, id: 'another-occurrence' },
    { ...tombstone, recurringEventId: 'other-series' }, { ...tombstone, originalStartTime: event.start },
    { ...tombstone, etag: target.etag }, { ...tombstone, recurrence: ['RRULE:FREQ=DAILY'] },
  ]) {
    current = unproven;
    assert.equal(await cancellation.inspect(target), 'unavailable');
  }
});

test('Calendar refreshes an approved sibling version after only provider metadata changes', async () => {
  const { target, event, tombstone } = futureOccurrenceCancellationFixture();
  let current: object = { ...event, updated: '2026-11-25T08:00:00Z',
    futureField: { right: [{ b: 2, a: 1 }, true], left: null } };
  const writes: string[] = [];
  const api = new GoogleApi({
    accessToken: async () => 'demo',
    request: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.pathname, `/calendar/v3/calendars/primary/events/${target.id}`);
      if (!init?.method) {
        assert.equal(url.search, '');
        return Response.json(current);
      }
      assert.equal(init.method, 'PATCH');
      writes.push(new Headers(init.headers).get('if-match')!);
      return Response.json(tombstone);
    },
  });
  const cancellation = api.occurrenceCancellations;
  const approval = await cancellation.reviewVersion!(target);
  assert.ok(approval);
  assert.equal(approval.etag, target.etag);
  assert.match(approval.fingerprint, /^[a-f0-9]{64}$/u);

  const revised = { futureField: { left: null, right: [{ a: 1, b: 2 }, true] },
    ...event, etag: '"provider-version"', updated: '2026-11-25T08:00:01Z' };
  current = revised;
  assert.equal(await cancellation.reviewVersion!(target), null);
  const refreshed = await cancellation.reviewVersion!(target, approval.fingerprint);
  assert.deepEqual(refreshed, { etag: revised.etag, fingerprint: approval.fingerprint });
  await assert.rejects(cancellation.cancel(target), error('stale', 412));

  const rebound = { ...target, etag: refreshed!.etag };
  current = { ...revised, etag: '"external-version"', description: 'Changed since the review' };
  await assert.rejects(cancellation.cancel(rebound), error('stale', 412));
  assert.deepEqual(writes, []);
  current = revised;
  await cancellation.cancel(rebound);
  assert.deepEqual(writes, [revised.etag]);
});

test('Calendar refuses to refresh if any approved event content or eligibility changes', async () => {
  const { target, event } = futureOccurrenceCancellationFixture();
  const original = { ...event, description: 'Approved body',
    organizer: { self: true, email: 'owner@example.test' },
    futureField: { etag: 'nested-metadata', values: ['a', 'b'] } };
  let current: object = original;
  const api = new GoogleApi({
    accessToken: async () => 'demo',
    request: async (_, init) => {
      assert.equal(init?.method, undefined);
      return Response.json(current);
    },
  });
  const cancellation = api.occurrenceCancellations;
  const approval = await cancellation.reviewVersion!(target);
  assert.ok(approval);
  for (const patch of [
    { summary: 'Revised title' }, { description: 'Revised body' }, { attendees: [{ self: false }] },
    { organizer: { self: true, email: 'another@example.test' } }, { newProviderField: true },
    { futureField: { ...original.futureField, etag: 'changed' } },
    { futureField: { ...original.futureField, values: ['b', 'a'] } },
    { sequence: 1 }, { etag: undefined }, { etag: 'not-a-strong-tag' },
    { recurringEventId: 'different-series' }, { status: 'cancelled' }, { locked: true },
  ]) {
    current = { ...original, etag: '"new-version"', ...patch };
    assert.equal(await cancellation.reviewVersion!(target, approval.fingerprint), null, JSON.stringify(patch));
  }
});

test('Calendar verifies an occurrence after a lost PATCH response using a read and never retries a disputed write', async () => {
  const { target, event, tombstone } = futureOccurrenceCancellationFixture();
  const leaseLost = new JobLeaseLostError();
  let current: object = event;
  let writes = 0;
  let loseResponse = true;
  let leaseChecks = 0;
  let loseLease = false;
  const api = new GoogleApi({
    accessToken: async (rejected) => {
      assert.equal(rejected, undefined, 'an occurrence cancellation must not retry a write');
      return 'demo';
    },
    beforeDispatch: async () => {
      if (loseLease && ++leaseChecks === 2) throw leaseLost;
    },
    request: async (_, init) => {
      if (!init?.method) return Response.json(current);
      writes++;
      if (loseResponse) {
        current = tombstone;
        throw new TypeError('Lost transport response');
      }
      return new Response(null, { status: 401 });
    },
  });
  const cancellation = api.occurrenceCancellations;
  await assert.rejects(cancellation.cancel(target), error('provider', 0));
  assert.equal(await cancellation.inspect(target), 'cancelled');
  assert.equal(writes, 1);
  loseResponse = false;
  current = event;
  await assert.rejects(cancellation.cancel(target), error('unlinked', 401));
  assert.equal(writes, 2);
  loseLease = true;
  await assert.rejects(cancellation.cancel(target), (failure: unknown) => failure === leaseLost);
  assert.equal(writes, 2);
});

test('Calendar occurrence selection and Tasks selection refuse truncated lists', async () => {
  const api = new GoogleApi({
    accessToken: async () => 'demo',
    request: async (input) => new URL(String(input)).hostname === 'tasks.googleapis.com'
      ? Response.json({ items: [{ id: 'task1', status: 'needsAction' }], nextPageToken: 'hidden-match' })
      : Response.json({ items: [seriesInstance], nextPageToken: 'hidden-match' }),
  });
  await assert.rejects(api.listEvents({ timeMin: start, timeMax: end, limit: 1, requireComplete: true }), error('uncertain', 409));
  await assert.rejects(api.listTasks(undefined, { limit: 1, requireComplete: true }), error('uncertain', 409));
  assert.deepEqual((await api.listEvents({ timeMin: start, timeMax: end, limit: 1 }))[0]?.recurring, occurrence);
});

const seriesMaster = {
  ...baseEvent, id: 'series1', summary: 'Курс по счёту',
  start: { dateTime: start, timeZone: 'Asia/Almaty' }, end: { dateTime: end, timeZone: 'Asia/Almaty' },
  recurrence: ['RRULE:FREQ=WEEKLY;WKST=MO;BYDAY=FR;COUNT=6'],
  extendedProperties: { private: { independentProperty: 'keep-me' } as Record<string, string> },
};
const seriesMovedStart = '2026-11-20T12:15:00.000Z';

function seriesFixture() {
  let current = { ...seriesMaster };
  let secondPage: object[] = [];
  let incomplete = false;
  let afterPatchGetStatus: number | undefined;
  let patchStatus: number | undefined;
  const writes: { etag: string | null; body: Partial<typeof seriesMaster> }[] = [];
  let scanCount = 0;
  const api = new GoogleApi({ binding: 'fixture-series-binding', accessToken: async () => 'fixture',
    request: async (input, init) => {
      const url = new URL(String(input));
      if (!init?.method && url.pathname.endsWith('/events')) {
        scanCount++;
        assert.equal(url.searchParams.get('singleEvents'), 'false');
        assert.equal(url.searchParams.get('showDeleted'), 'true');
        assert.equal(url.searchParams.get('timeMin'), null);
        assert.equal(url.searchParams.get('timeMax'), null);
        assert.equal(url.searchParams.get('q'), null);
        if (incomplete) return Response.json({ items: [], nextPageToken: 'unchanged-token' });
        if (url.searchParams.get('pageToken') === 'page-2') return Response.json({ items: secondPage });
        return Response.json({ items: [{ id: 'different-title', summary: 'Extra ' + current.summary, recurrence: current.recurrence },
          { id: 'one-off', summary: current.summary }, current], ...(secondPage.length ? { nextPageToken: 'page-2' } : {}) });
      }
      assert.ok(url.pathname.endsWith('/events/series1'));
      if (!init?.method) return afterPatchGetStatus && writes.length ? new Response(null, { status: afterPatchGetStatus }) : Response.json(current);
      assert.equal(init.method, 'PATCH');
      assert.equal(url.searchParams.get('sendUpdates'), 'none');
      const etag = new Headers(init.headers).get('if-match');
      assert.equal(etag, current.etag);
      const body = JSON.parse(String(init.body)) as Partial<typeof seriesMaster>;
      writes.push({ etag, body });
      current = { ...current, ...body, etag: `"version${writes.length + 1}"`, extendedProperties: {
        private: { ...current.extendedProperties.private, ...body.extendedProperties?.private },
      } };
      return patchStatus ? new Response(null, { status: patchStatus }) : Response.json(current);
    },
  });
  return { api, writes, scans: () => scanCount, current: () => current,
    setCurrent: (patch: Partial<typeof seriesMaster> & { locked?: boolean }) => { current = { ...current, ...patch }; },
    setSecondPage: (records: object[]) => { secondPage = records; },
    setIncomplete: () => { incomplete = true; },
    failGetAfterPatch: (status?: number) => { afterPatchGetStatus = status; },
    failPatchResponse: (status?: number) => { patchStatus = status; },
  };
}

test('Calendar previews and conditionally moves an owned recurring master, then independently verifies and reverses it', async () => {
  const run = seriesFixture();
  assert.deepEqual(await run.api.listRecurringSeries('Курс'), []);
  const [before] = await run.api.listRecurringSeries('  КУРС по счету  ');
  assert.equal(before?.id, seriesMaster.id);
  assert.deepEqual(before?.recurrence, seriesMaster.recurrence);
  assert.equal(run.writes.length, 0);

  const scansBefore = run.scans();
  const moved = await run.api.moveRecurringSeries(seriesMaster.id, seriesMovedStart, seriesMaster.etag, 'action:0');
  assert.equal(run.scans() - scansBefore, 2, 'the mutation checks exceptions before and after writing');
  assert.equal(moved.start, seriesMovedStart);
  assert.equal(moved.end, '2026-11-20T13:15:00.000Z');
  assert.equal(moved.timeZone, 'Asia/Almaty');
  assert.deepEqual(moved.recurrence, seriesMaster.recurrence);
  assert.equal(moved.etag, '"version2"');
  assert.equal(run.writes.length, 1);
  const { body: sent, etag } = run.writes[0]!;
  assert.deepEqual(Object.keys(sent).sort(), ['end', 'extendedProperties', 'start']);
  assert.equal(etag, seriesMaster.etag);
  assert.match(sent.extendedProperties?.private.brAInSeriesMove ?? '', /^[0-9a-f]{64}$/u);
  assert.equal(run.current().extendedProperties.private.independentProperty, 'keep-me');
  assert.deepEqual(await run.api.findRecurringSeriesMove(seriesMaster.id, seriesMovedStart, 'action:0'), moved);
  assert.equal(await run.api.findRecurringSeriesMove(seriesMaster.id, seriesMovedStart, 'another-action:0'), null);

  const restored = await run.api.moveRecurringSeries(seriesMaster.id, start, moved.etag!, 'action:0:undo');
  assert.equal(restored.start, start);
  assert.equal(Date.parse(restored.end), Date.parse(end));
  assert.deepEqual(restored.recurrence, seriesMaster.recurrence);
  assert.equal(await run.api.findRecurringSeriesMove(seriesMaster.id, seriesMovedStart, 'action:0'), null);
  assert.deepEqual(run.writes.map((write) => write.etag), ['"version1"', '"version2"']);
});

test('Calendar rejects broad recurring writes with an ambiguous title, any exceptions, a stale ETag or an unsupported recurrence', async () => {
  const run = seriesFixture();
  const move = (instant = seriesMovedStart, etag = seriesMaster.etag) => run.api.moveRecurringSeries(seriesMaster.id, instant, etag, 'operation');
  run.setSecondPage([{ id: 'same-title', summary: seriesMaster.summary, recurrence: ['RRULE:FREQ=DAILY'] }]);
  await assert.rejects(run.api.listRecurringSeries(seriesMaster.summary), error('stale', 409));
  for (const exception of [
    { id: 'cancelled-instance', recurringEventId: seriesMaster.id, status: 'cancelled' },
    { id: 'modified-instance', recurringEventId: seriesMaster.id, summary: 'Different title', start: { dateTime: '2029-11-24T09:00:00Z' } },
  ]) {
    run.setSecondPage([exception]);
    await assert.rejects(run.api.listRecurringSeries(seriesMaster.summary), error('read-only', 403));
    await assert.rejects(move(), error('read-only', 403));
  }
  run.setSecondPage([]);
  await assert.rejects(move(seriesMovedStart, '"stale"'), error('stale', 412));
  await assert.rejects(move('2026-11-21T12:15:00.000Z'), error('invalid', 400));
  await assert.rejects(move(start), error('invalid', 400));
  for (const recurrence of [
    ['RRULE:FREQ=MONTHLY'], ['RRULE:FREQ=WEEKLY;UNTIL=20261231T000000Z'],
    ['RRULE:FREQ=WEEKLY', 'EXDATE:20261211T100000Z'], ['RRULE:FREQ=DAILY;BYHOUR=15'], ['RRULE:FREQ=WEEKLY;BYDAY=MO'],
  ]) {
    run.setCurrent({ recurrence });
    await assert.rejects(move(), error('read-only', 403));
  }
  run.setCurrent({ recurrence: seriesMaster.recurrence, locked: true });
  await assert.rejects(move(), error('read-only', 403));
  run.setCurrent({
    locked: false, recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=SU'],
    start: { dateTime: '2026-11-01T00:30:00-04:00', timeZone: 'America/New_York' },
    end: { dateTime: '2026-11-01T01:00:00-04:00', timeZone: 'America/New_York' },
  });
  await assert.rejects(move('2026-11-01T01:30:00-04:00'), error('invalid', 400));
  run.setCurrent(seriesMaster);
  run.setIncomplete();
  await assert.rejects(move(), error('uncertain', 502));
  assert.deepEqual(run.writes, []);
});

test('Calendar uses a stored marker to reconcile a lost response and converts post-write read failures to an uncertain result', async () => {
  const lost = seriesFixture();
  lost.failPatchResponse(503);
  await assert.rejects(lost.api.moveRecurringSeries(seriesMaster.id, seriesMovedStart, seriesMaster.etag, 'lost'), error('provider', 503));
  const reconciled = await lost.api.findRecurringSeriesMove(seriesMaster.id, seriesMovedStart, 'lost');
  assert.equal(reconciled?.start, seriesMovedStart);
  lost.setCurrent({ summary: 'Changed by a later editor' });
  assert.equal(await lost.api.findRecurringSeriesMove(seriesMaster.id, seriesMovedStart, 'lost'), null);
  lost.setCurrent({ summary: seriesMaster.summary });
  assert.equal(lost.writes.length, 1);

  const unavailable = seriesFixture();
  unavailable.failGetAfterPatch(403);
  await assert.rejects(unavailable.api.moveRecurringSeries(seriesMaster.id, seriesMovedStart, seriesMaster.etag, 'unavailable'), error('uncertain', 502));
  unavailable.failGetAfterPatch();
  assert.equal((await unavailable.api.findRecurringSeriesMove(seriesMaster.id, seriesMovedStart, 'unavailable'))?.start, seriesMovedStart);
  unavailable.setSecondPage([{ id: 'post-write-exception', recurringEventId: seriesMaster.id }]);
  await assert.rejects(unavailable.api.findRecurringSeriesMove(seriesMaster.id, seriesMovedStart, 'unavailable'), error('read-only', 403));
  assert.equal(unavailable.writes.length, 1);
});

test('Google Tasks uses date-only due values, enforces task limits and allows completion', async () => {
  const stored = { id: 'task1', title: 'Study', status: 'needsAction', due: '2026-11-20T00:00:00.000Z', etag: '"version1"' };
  let calls = 0;
  const api = new GoogleApi({
    accessToken: async () => 'demo',
    request: async (input, init) => {
      calls++;
      const url = new URL(String(input));
      assert.ok(url.pathname.startsWith('/tasks/v1/lists/%40default/tasks'));
      if (init?.method === 'POST') {
        assert.deepEqual(JSON.parse(String(init.body)), { title: 'Study', due: stored.due });
        return Response.json(stored);
      }
      if (init?.method === 'PATCH') {
        assert.equal(new Headers(init.headers).get('if-match'), '"version1"');
        assert.deepEqual(JSON.parse(String(init.body)), { status: 'completed' });
        return Response.json({ ...stored, status: 'completed' });
      }
      return Response.json(stored);
    },
  });
  const task = await api.createTask({ title: 'Study', due: '2026-11-20' });
  assert.deepEqual([task.listId, task.due], ['@default', '2026-11-20']);
  assert.equal((await api.updateTask('task1', { status: 'completed' })).status, 'completed');
  await assert.rejects(api.createTask({ title: 'Bad date', due: start }), error('invalid', 400));
  await assert.rejects(api.getTask('..'), error('invalid', 400));
  assert.equal(calls, 3);
});

test('Google Tasks follows list and task pagination, including UI-completed tasks past the first 100', async () => {
  const lists: string[] = [];
  const pages: string[] = [];
  const api = new GoogleApi({
    accessToken: async () => 'demo',
    request: async (input) => {
      const url = new URL(String(input));
      const page = url.searchParams.get('pageToken') ?? 'first';
      if (url.pathname === '/tasks/v1/users/@me/lists') {
        lists.push(page);
        if (page === 'first') return Response.json({ items: [{ id: 'main', title: 'Main' }], nextPageToken: 'more-lists' });
        assert.equal(page, 'more-lists');
        return Response.json({ items: [{ id: 'project', title: 'Project' }] });
      }
      if (url.pathname === '/tasks/v1/lists/main/tasks') return Response.json({ items: [] });
      assert.equal(url.pathname, '/tasks/v1/lists/project/tasks');
      assert.equal(url.searchParams.get('showCompleted'), 'true');
      assert.equal(url.searchParams.get('showHidden'), 'true');
      assert.equal(url.searchParams.get('showDeleted'), 'false');
      assert.equal(url.searchParams.get('maxResults'), '100');
      pages.push(page);
      if (page === 'first') {
        const items = Array.from({ length: 100 }, (_, index) => ({ id: `task-${index}`, status: 'needsAction' }));
        return Response.json({ items, nextPageToken: 'more-tasks' });
      }
      assert.equal(page, 'more-tasks');
      return Response.json({ items: [{ id: 'ui-done', title: 'Completed in app', status: 'completed', etag: '"rev"' }] });
    },
  });
  const groups = await listGoogleTaskGroups(api, { limit: maxTasksPerListForLookup, showCompleted: true, requireComplete: true });
  assert.deepEqual(lists, ['first', 'more-lists']);
  assert.deepEqual(pages, ['first', 'more-tasks']);
  assert.deepEqual(groups.map(({ list, tasks }) => [list.id, tasks.length]), [['main', 0], ['project', 101]]);
  assert.deepEqual(groups[1]?.tasks.at(-1), {
    id: 'ui-done', title: 'Completed in app', status: 'completed', listId: 'project', etag: '"rev"',
    due: undefined, notes: undefined, url: undefined,
  });
});

test('Google Tasks refuses partial account traversal when a task-list cursor cycles', async () => {
  let calls = 0;
  const api = new GoogleApi({
    accessToken: async () => 'demo',
    request: async (input) => {
      const url = new URL(String(input));
      assert.equal(url.pathname, '/tasks/v1/users/@me/lists');
      const continuation = ['cursor-a', 'cursor-b', 'cursor-a'][calls++];
      return Response.json({ items: [], nextPageToken: continuation });
    },
  });
  await assert.rejects(listGoogleTaskGroups(api, { limit: maxTasksPerListForLookup, requireComplete: true }), error('uncertain', 409));
  assert.equal(calls, 3);
});

test('Google Docs captures text with Drive metadata in one call and limits reads to app-created notes', async () => {
  const noteText = 'Мысль из голоса\nВторая строка';
  let uploads = 0;
  let docsReads = 0;
  const api = new GoogleApi({
    accessToken: async () => 'demo',
    request: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/upload/drive/v3/files') {
        uploads++;
        assert.equal(init?.method, 'POST');
        assert.equal(url.searchParams.get('uploadType'), 'multipart');
        assert.match(new Headers(init?.headers).get('content-type')!, /^multipart\/related; boundary=/u);
        assert.ok(String(init?.body).includes('"brAInNote":"1"'));
        assert.ok(String(init?.body).includes(noteText));
        return Response.json(file);
      }
      if (url.hostname === 'docs.googleapis.com') {
        docsReads++;
        return Response.json(docBody);
      }
      if (url.pathname.endsWith('/files')) {
        const escaped = "quote\\'\\\\slash";
        assert.ok(url.searchParams.get('q')?.includes(escaped));
        return Response.json({ files: [file, { ...file, id: 'foreign', appProperties: {} }] });
      }
      if (url.pathname.endsWith('/foreign')) return Response.json({ ...file, id: 'foreign', appProperties: {} });
      return Response.json(file);
    },
  });
  assert.equal((await api.createNote({ title: file.name, body: noteText })).body, noteText);
  assert.deepEqual((await api.listNotes({ query: "quote'\\slash" })).map((note) => note.id), [noteId]);
  assert.equal(await api.getNote('foreign'), null);
  assert.ok((await api.getNote(noteId))?.url.endsWith(`/${noteId}/edit`));
  assert.deepEqual([uploads, docsReads], [1, 1]);
});

test('Google Docs applies the write revision and blocks a stale edit before sending it', async () => {
  let writes = 0;
  const api = new GoogleApi({
    accessToken: async () => 'demo',
    request: async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname !== 'docs.googleapis.com') return Response.json(file);
      if (init?.method !== 'POST') return Response.json(docBody);
      writes++;
      assert.deepEqual(JSON.parse(String(init.body)), {
        writeControl: { requiredRevisionId: 'rev1' },
        requests: [
          { deleteContentRange: { range: { startIndex: 1, endIndex: 4 } } },
          { insertText: { location: { index: 1 }, text: 'new copy' } },
        ],
      });
      return Response.json({});
    },
  });
  await assert.rejects(api.updateNote(noteId, { body: 'old copy' }, 'rev0'), error('stale', 412));
  await api.updateNote(noteId, { body: 'new copy' }, 'rev1');
  assert.equal(writes, 1);
});

test('a lost lease prevents the request and propagates intact', async () => {
  const api = new GoogleApi({
    accessToken: async () => 'demo',
    beforeDispatch: async () => { throw new JobLeaseLostError(); },
    request: async () => assert.fail('request should not be dispatched'),
  });
  await assert.rejects(api.createEvent({ title: 'Should not create', start, end }, 'job1'), JobLeaseLostError);
});

function error(reason: GoogleApiError['reason'], status: number) {
  return (value: unknown) => value instanceof GoogleApiError && value.reason === reason && value.status === status;
}

test('a new Calendar event carries the stated room as its bounded location', async () => {
  const bodies: Record<string, unknown>[] = [];
  const api = new GoogleApi({
    accessToken: async () => 'demo',
    request: async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      return Response.json({ ...baseEvent, id: body.id, location: body.location });
    },
  });
  await api.createEvent({ title: 'Электроника: узнать у другой группы вопросы к файналу', start, end, location: ' кабинет 304 ' }, 'operation-room');
  assert.equal(bodies[0]?.location, 'кабинет 304');
  await api.createEvent({ title: 'Lab review', start, end }, 'operation-no-room');
  assert.equal('location' in bodies[1]!, false);
  for (const location of ['', 'x'.repeat(201)]) {
    await assert.rejects(api.createEvent({ title: 'Lab review', start, end, location }, 'operation-bad-room'));
  }
  assert.equal(bodies.length, 2);
});
