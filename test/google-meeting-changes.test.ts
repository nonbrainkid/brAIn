import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { GoogleApi, GoogleApiError, type GoogleInvitedMeetingTarget } from '../src/google-api.js';

const binding = 'invited-meeting-calendar';
const holdOperationId = 'meeting-hold:move-fixture';
const holdId = createHash('sha256').update(JSON.stringify([binding, 'event', holdOperationId])).digest('hex');
const invitationEtag = '"hold-version"';
const invitationId = 'invitation-operation';
const invitedEtag = '"version-1"';
const operation = 'meeting-change';
const invitedStart = '2026-11-24T10:00:00.000Z';
const invitedEnd = '2026-11-24T10:30:00.000Z';
const target: GoogleInvitedMeetingTarget = {
  holdId, holdOperationId, title: 'Organizer planning session', email: 'guest@example.test', timeZone: 'Asia/Almaty',
  start: invitedStart, end: invitedEnd, invitedStart, invitedEnd, invitationEtag, invitationId,
};
const move = { kind: 'move', start: '2026-11-24T10:15:00.000Z', end: '2026-11-24T10:45:00.000Z' } as const;
const cancel = { kind: 'cancel' } as const;
const endpoint = (dateTime: string) => ({ dateTime, timeZone: target.timeZone });
const hold = {
  id: holdId, summary: target.title, etag: invitationEtag, status: 'confirmed', visibility: 'private', eventType: 'default',
  organizer: { self: true, email: 'owner@example.test' }, start: endpoint(invitedStart), end: endpoint(invitedEnd),
  extendedProperties: { private: { brAInOperation: holdId } },
};

interface FixtureEvent extends Omit<Partial<typeof hold>, 'extendedProperties'> {
  id: string;
  extendedProperties?: { private?: Record<string, string> };
  attendees?: Array<{ email: string; responseStatus?: string }>;
  guestsCanInviteOthers?: boolean;
  guestsCanModify?: boolean;
}

function failure(status: number, reason?: GoogleApiError['reason']) {
  return (error: unknown) => error instanceof GoogleApiError && error.status === status && (reason === undefined || error.reason === reason)
    && !error.message.includes(target.email);
}

async function calendarFixture() {
  const calls: Array<{ url: URL; method: string; etag: string | null; body?: Partial<FixtureEvent> }> = [];
  const provider = {
    event: hold as FixtureEvent | null, version: 0, busy: [] as object[], includeOriginal: false, wrongListingEtag: false,
    loseResponse: false, missingStatus: 404, writeStatus: 0, deletionTombstone: true, linked: true,
    absence: { accessRole: 'owner', items: [] } as object,
  };
  const api = new GoogleApi({ binding, accessToken: async () => provider.linked ? 'fixture-token' : null, request: async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const etag = new Headers(init?.headers).get('if-match');
    const body = init?.body ? JSON.parse(String(init.body)) as Partial<FixtureEvent> : undefined;
    calls.push({ url, method, etag, body });
    if (method === 'GET') {
      if (url.pathname.endsWith('/events')) {
        if (url.searchParams.has('privateExtendedProperty')) return Response.json(provider.absence);
        const original = provider.includeOriginal && provider.event ? [{ ...provider.event,
          ...(provider.wrongListingEtag ? { etag: '"other-list-version"' } : {}) }] : [];
        return Response.json({ accessRole: 'owner', timeZone: target.timeZone, items: [...original, ...provider.busy] });
      }
      return provider.event ? Response.json(provider.event) : new Response(null, { status: provider.missingStatus });
    }
    if (provider.writeStatus) return new Response(null, { status: provider.writeStatus });
    if (etag !== provider.event?.etag) return new Response(null, { status: 412 });
    if (method === 'PATCH') {
      provider.event = { ...provider.event!, ...body, etag: `"version-${++provider.version}"`,
        extendedProperties: { private: { ...provider.event?.extendedProperties?.private, ...body?.extendedProperties?.private } } };
    } else if (method === 'DELETE') {
      provider.event = provider.deletionTombstone ? { id: holdId, status: 'cancelled' } : null;
    }
    if (provider.loseResponse) throw new Error('transport dropped the response');
    return new Response(null, { status: 204 });
  } });
  await api.meetingInvitations.dispatch(target, invitationEtag, invitationId);
  const invited = provider.event!;
  assert.equal(invited.etag, invitedEtag);
  assert.ok(invited.extendedProperties?.private?.brAInInvite);
  calls.length = 0;
  return { changes: api.invitedMeetingChanges, provider, invited, calls };
}

test('moving an invited event preserves identity, guest, timezone and duration over successive moves', async () => {
  const { changes, provider, invited, calls } = await calendarFixture();
  provider.includeOriginal = true;
  const etag = await changes.prepare(target, move);
  assert.equal(etag, invitedEtag);
  await changes.dispatch(target, move, etag, operation);
  const patch = calls[4]!;
  const marker = patch.body?.extendedProperties?.private?.brAInMeetingMove;
  assert.match(marker ?? '', /^[0-9a-f]{64}$/u);
  assert.equal(patch.method, 'PATCH');
  assert.equal(patch.etag, etag);
  assert.equal(patch.url.pathname, `/calendar/v3/calendars/primary/events/${holdId}`);
  assert.equal(patch.url.search, '?sendUpdates=all');
  assert.deepEqual(patch.body, { start: endpoint(move.start), end: endpoint(move.end), extendedProperties: { private: { brAInMeetingMove: marker } } });
  assert.equal(provider.event?.id, holdId);
  assert.deepEqual(provider.event?.attendees, invited.attendees);
  assert.equal(provider.event?.extendedProperties?.private?.brAInOperation, holdId);
  assert.equal(provider.event?.extendedProperties?.private?.brAInInvite, invited.extendedProperties?.private?.brAInInvite);
  assert.equal(await changes.verify(target, move, etag, operation), true);
  assert.equal(await changes.verify(target, move, etag, 'different-operation'), false);
  const nextTarget = { ...target, start: move.start, end: move.end };
  const nextMove = { kind: 'move', start: '2026-11-24T10:40:00.000Z', end: '2026-11-24T11:10:00.000Z' } as const;
  const nextEtag = await changes.prepare(nextTarget, nextMove);
  await changes.dispatch(nextTarget, nextMove, nextEtag, 'second-change');
  assert.equal(await changes.verify(nextTarget, nextMove, nextEtag, 'second-change'), true);
  assert.equal(provider.event?.extendedProperties?.private?.brAInInvite, invited.extendedProperties?.private?.brAInInvite);
  assert.equal(calls.filter(({ method }) => method === 'PATCH').length, 2);
});

test('only the verified event is excluded from busy checks before and after approval', async () => {
  const { changes, provider, calls } = await calendarFixture();
  provider.includeOriginal = true;
  const overlapping = { id: 'independent-overlap', start: endpoint('2026-11-24T10:05:00.000Z'), end: endpoint('2026-11-24T10:20:00.000Z') };
  provider.busy = [overlapping];
  await assert.rejects(changes.prepare(target, move), failure(409, 'busy'));
  provider.busy = [{ ...overlapping, end: endpoint(move.start) }];
  const etag = await changes.prepare(target, move);
  provider.busy = [overlapping];
  await assert.rejects(changes.dispatch(target, move, etag, operation), failure(409, 'busy'));
  provider.wrongListingEtag = true;
  await assert.rejects(changes.dispatch(target, move, etag, operation), failure(412, 'stale'));
  assert.ok(calls.every(({ method }) => method === 'GET'));
  const list = calls.find(({ url }) => url.pathname.endsWith('/events'))!.url;
  assert.match(list.searchParams.get('fields') ?? '', /items\(id,etag,start\(/u);
  assert.doesNotMatch(list.searchParams.get('fields') ?? '', /email|summary|description/u);
});

test('changed identity, attendee snapshot, disclosure and invalid duration stop move or cancel before writing', async () => {
  const { changes, provider, invited, calls } = await calendarFixture();
  for (const change of [ { ...move, end: invitedEnd }, { ...move, start: invitedStart, end: invitedEnd },
    { ...move, start: '2026-11-24' }, { ...move, start: '2026-11-24T10:15:00' }]) {
    await assert.rejects(changes.prepare(target, change), failure(400, 'invalid'));
  }
  assert.equal(calls.length, 0);
  await assert.rejects(changes.prepare({ ...target, invitationId: 'another-invite' }, cancel), failure(412, 'stale'));
  await assert.rejects(changes.prepare({ ...target, email: 'other@example.test' }, cancel), failure(412, 'stale'));
  await assert.rejects(changes.prepare({ ...target, holdId: 'wrong-id' }, cancel), failure(412, 'stale'));
  for (const event of [
    { ...invited, description: 'Private text added in Calendar' },
    { ...invited, attendees: [...invited.attendees!, { email: 'unknown@example.test' }] },
    { ...invited, guestsCanInviteOthers: true }, { ...invited, organizer: { ...hold.organizer, self: false } },
  ]) {
    provider.event = event;
    await assert.rejects(changes.dispatch(target, cancel, invitedEtag, operation), failure(403, 'read-only'));
  }
  provider.event = { ...invited, etag: '"unauthorized-edit"' };
  await assert.rejects(changes.dispatch(target, move, invitedEtag, operation), failure(412, 'stale'));
  assert.ok(calls.every(({ method }) => method === 'GET'));
  provider.event = invited;
  provider.writeStatus = 412;
  await assert.rejects(changes.dispatch(target, move, invitedEtag, operation), failure(412, 'stale'));
  assert.equal(await changes.verify(target, move, invitedEtag, operation), false);
  assert.equal(calls.filter(({ method }) => method === 'PATCH').length, 1);
});

test('a lost move response only reads the event and requires the complete move proof', async () => {
  const { changes, provider, calls } = await calendarFixture();
  provider.loseResponse = true;
  await assert.rejects(changes.dispatch(target, move, invitedEtag, operation), failure(0));
  assert.equal(await changes.verify(target, move, invitedEtag, operation), true);
  const moved = provider.event!;
  for (const event of [
    { ...moved, etag: invitedEtag }, { ...moved, id: 'wrong-id' }, { ...moved, start: endpoint(invitedStart) },
    { ...moved, attendees: [{ email: 'wrong@example.test' }] },
    { ...moved, extendedProperties: { private: { ...moved.extendedProperties?.private, brAInMeetingMove: 'wrong' } } },
  ]) {
    provider.event = event;
    assert.equal(await changes.verify(target, move, invitedEtag, operation), false);
  }
  assert.equal(calls.filter(({ method }) => method === 'PATCH').length, 1);
});

test('a revoked Google grant prevents dispatch and cannot prove cancellation', async () => {
  const { changes, provider, calls } = await calendarFixture();
  const etag = await changes.prepare(target, cancel);
  provider.linked = false;
  await assert.rejects(changes.dispatch(target, cancel, etag, operation), failure(401, 'unlinked'));
  await assert.rejects(changes.verify(target, cancel, etag, operation), failure(401, 'unlinked'));
  assert.deepEqual(calls.map(({ method }) => method), ['GET']);
});

test('cancellation uses a bodyless versioned DELETE and accepts an exact inactive tombstone', async () => {
  const { changes, calls, provider, invited } = await calendarFixture();
  const etag = await changes.prepare(target, cancel);
  await changes.dispatch(target, cancel, etag, operation);
  assert.equal(await changes.verify(target, cancel, etag, operation), true);
  assert.deepEqual(calls.map(({ method }) => method), ['GET', 'GET', 'DELETE', 'GET']);
  const request = calls[2]!;
  assert.equal(request.etag, invitedEtag);
  assert.equal(request.url.pathname, `/calendar/v3/calendars/primary/events/${holdId}`);
  assert.equal(request.url.search, '?sendUpdates=all');
  assert.equal(request.body, undefined);
  for (const event of [invited, { id: 'other-id', status: 'cancelled' }, { id: holdId },
    { id: holdId, etag: invitedEtag, status: 'cancelled' }, { id: holdId, status: 'cancelled', recurringEventId: 'series' }]) {
    provider.event = event;
    assert.equal(await changes.verify(target, cancel, invitedEtag, operation), false);
  }
});

test('a missing read after uncertain cancellation needs complete owner-side absence proof', async () => {
  const { changes, provider, calls } = await calendarFixture();
  provider.loseResponse = true;
  provider.deletionTombstone = false;
  await assert.rejects(changes.dispatch(target, cancel, invitedEtag, operation), failure(0));
  assert.equal(await changes.verify(target, cancel, invitedEtag, operation), true);
  const proof = calls.at(-1)!.url;
  assert.equal(proof.pathname, '/calendar/v3/calendars/primary/events');
  assert.equal(proof.searchParams.get('privateExtendedProperty'), `brAInOperation=${holdId}`);
  for (const absence of [ { accessRole: 'owner', items: [{ id: holdId }] }, { accessRole: 'owner', items: [], nextPageToken: 'next' } ]) {
    provider.absence = absence;
    assert.equal(await changes.verify(target, cancel, invitedEtag, operation), false);
  }
  provider.absence = { accessRole: 'reader', items: [] };
  await assert.rejects(changes.verify(target, cancel, invitedEtag, operation), failure(502));
  provider.absence = { accessRole: 'owner', items: [] };
  provider.missingStatus = 410;
  assert.equal(await changes.verify(target, cancel, invitedEtag, operation), true);
  assert.equal(calls.filter(({ method }) => method === 'DELETE').length, 1);
});
