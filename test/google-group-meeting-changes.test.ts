import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { GoogleApi, GoogleApiError, type GoogleGroupInvitedMeetingTarget } from '../src/google-api.js';

const binding = 'group-meeting-changes-calendar';
const holdOperationId = 'meeting-group-hold:fixture';
const holdId = createHash('sha256').update(JSON.stringify([binding, 'event', holdOperationId])).digest('hex');
const invitationEtag = '"hold-version"';
const invitationId = 'verified-group-invitation';
const invitedEtag = '"version-1"';
const operation = 'group-calendar-change';
const startsAt = Date.now() + 86_400_000;
const at = (minutes: number) => new Date(startsAt + minutes * 60_000).toISOString();
const target: GoogleGroupInvitedMeetingTarget = {
  holdId, holdOperationId, title: 'Group planning session', timeZone: 'Asia/Almaty',
  start: at(0), end: at(30), invitedStart: at(0), invitedEnd: at(30), invitationEtag, invitationId,
  emails: ['first@example.test', 'second@example.test'],
};
const move = { kind: 'move', start: at(15), end: at(45) } as const;
const cancellation = { kind: 'cancel' } as const;
const endpoint = (dateTime: string) => ({ dateTime, timeZone: target.timeZone });
const hold = {
  id: holdId, summary: target.title, etag: invitationEtag, status: 'confirmed', visibility: 'private', eventType: 'default',
  organizer: { self: true, email: 'organizer@example.test' }, start: endpoint(target.start), end: endpoint(target.end),
  reminders: { useDefault: false }, extendedProperties: { private: { brAInOperation: holdId } },
};

interface FixtureEvent extends Omit<Partial<typeof hold>, 'extendedProperties'> {
  id: string;
  extendedProperties?: { private?: Record<string, string> };
  attendees?: { email: string; responseStatus?: string }[];
  guestsCanSeeOtherGuests?: boolean;
  guestsCanInviteOthers?: boolean;
  guestsCanModify?: boolean;
}

function failure(status: number, reason?: GoogleApiError['reason']) {
  return (error: unknown) => error instanceof GoogleApiError && error.status === status
    && (reason === undefined || error.reason === reason) && !error.message.includes('@example.test');
}

async function calendarFixture() {
  const calls: { url: URL; method: string; ifMatch: string | null; body?: Partial<FixtureEvent> }[] = [];
  const tokenRecoveries: string[] = [];
  const provider = {
    event: hold as FixtureEvent | null, version: 0, busy: [] as object[], wrongCurrentListingEtag: false,
    loseResponse: false, writeStatus: 0, tombstone: true, missingStatus: 404, linked: true,
    absence: { accessRole: 'owner', items: [] } as object,
  };
  const api = new GoogleApi({ binding, accessToken: async (rejected) => {
    if (rejected) tokenRecoveries.push(rejected);
    return provider.linked ? 'fixture-token' : null;
  }, request: async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const ifMatch = new Headers(init?.headers).get('if-match');
    const body = init?.body ? JSON.parse(String(init.body)) as Partial<FixtureEvent> : undefined;
    assert.equal(url.origin, 'https://www.googleapis.com');
    calls.push({ url, method, ifMatch, body });
    if (method === 'GET' && url.pathname.endsWith('/events')) {
      if (url.searchParams.has('privateExtendedProperty')) return Response.json(provider.absence);
      const current = provider.event && { ...provider.event,
        ...(provider.wrongCurrentListingEtag ? { etag: '"other-list-version"' } : {}) };
      return Response.json({ accessRole: 'owner', timeZone: target.timeZone,
        items: [...(current ? [current] : []), ...provider.busy] });
    }
    assert.equal(url.pathname, `/calendar/v3/calendars/primary/events/${holdId}`);
    if (method === 'GET') return provider.event ? Response.json(provider.event) : new Response(null, { status: provider.missingStatus });
    if (provider.writeStatus) return new Response(null, { status: provider.writeStatus });
    if (ifMatch !== provider.event?.etag) return new Response(null, { status: 412 });
    if (method === 'PATCH') {
      assert.ok(body);
      const { extendedProperties, ...fields } = body;
      provider.event = { ...provider.event!, ...fields, etag: `"version-${++provider.version}"`,
        extendedProperties: { private: { ...provider.event?.extendedProperties?.private, ...extendedProperties?.private } } };
    } else {
      assert.equal(method, 'DELETE');
      provider.event = provider.tombstone ? { id: holdId, status: 'cancelled' } : null;
    }
    if (provider.loseResponse) throw new Error('fixture transport lost its response');
    return new Response(null, { status: 204 });
  } });
  await api.groupMeetingInvitations.dispatch(target, invitationEtag, invitationId);
  const invited = provider.event!;
  assert.equal(invited.etag, invitedEtag);
  assert.ok(invited.extendedProperties?.private?.brAInGroupInvite);
  calls.length = 0;
  return { changes: api.groupInvitedMeetingChanges, provider, invited, calls, tokenRecoveries };
}

test('successive group moves use the same hold, preserve recipients, and verify the original invitation and move markers', async () => {
  const { changes, provider, invited, calls } = await calendarFixture();
  const etag = await changes.prepare(target, move);
  assert.equal(etag, invitedEtag);
  const input = { ...target, emails: [...target.emails] };
  const writing = changes.dispatch(input, move, etag, operation);
  input.emails.push('unapproved@example.test');
  await writing;
  assert.deepEqual(calls.map(({ method }) => method), ['GET', 'GET', 'GET', 'GET', 'PATCH']);
  const patch = calls[4]!;
  assert.equal(patch.ifMatch, etag);
  assert.equal(patch.url.searchParams.get('sendUpdates'), 'all');
  const marker = patch.body?.extendedProperties?.private?.brAInGroupMove;
  assert.match(marker ?? '', /^[a-f0-9]{64}$/u);
  assert.deepEqual(patch.body, { start: endpoint(move.start), end: endpoint(move.end),
    extendedProperties: { private: { brAInGroupMove: marker } } });
  assert.equal(provider.event?.id, holdId);
  assert.deepEqual(provider.event?.attendees, invited.attendees);
  assert.equal(provider.event?.extendedProperties?.private?.brAInGroupInvite, invited.extendedProperties?.private?.brAInGroupInvite);
  assert.equal(await changes.verify({ ...target, emails: target.emails.toReversed() }, move, etag, operation), true);
  assert.equal(await changes.verify(target, move, etag, 'wrong-approval'), false);

  const nextTarget = { ...target, start: move.start, end: move.end };
  const nextMove = { kind: 'move', start: at(35), end: at(65) } as const;
  const nextEtag = await changes.prepare(nextTarget, nextMove);
  assert.notEqual(nextEtag, etag);
  await changes.dispatch(nextTarget, nextMove, nextEtag, 'second-move');
  assert.equal(await changes.verify(nextTarget, nextMove, nextEtag, 'second-move'), true);
  assert.equal(provider.event?.id, holdId);
  assert.deepEqual(provider.event?.attendees, invited.attendees);
  assert.equal(provider.event?.guestsCanSeeOtherGuests, false);
  assert.equal(provider.event?.extendedProperties?.private?.brAInGroupInvite, invited.extendedProperties?.private?.brAInGroupInvite);
  assert.equal(calls.filter(({ method }) => method === 'PATCH').length, 2);
});

test('unsafe group targets, stale approval, and organizer conflicts fail before any notification write', async () => {
  const { changes, provider, invited, calls } = await calendarFixture();
  for (const change of [{ ...move, end: at(40) }, { ...move, start: at(0), end: at(30) }, { ...move, start: '2026-11-24' }]) {
    await assert.rejects(changes.prepare(target, change), failure(400, 'invalid'));
  }
  await assert.rejects(changes.prepare({ ...target, emails: ['g.u.e.s.t+group@gmail.com', 'guest@googlemail.com'] }, move), failure(400));
  await assert.rejects(changes.prepare({ ...target, holdId: 'another-id' }, move), failure(412, 'stale'));
  assert.equal(calls.length, 0);
  for (const alteredTarget of [{ ...target, invitationId: 'different-invitation' }, { ...target, invitedStart: at(1), invitedEnd: at(31) },
    { ...target, emails: [target.emails[0]!, 'unapproved@example.test'] }]) {
    await assert.rejects(changes.prepare(alteredTarget, cancellation), failure(412, 'stale'));
  }
  for (const unsafeEvent of [
    { ...invited, attendees: [{ email: target.emails[0]! }] }, { ...invited, guestsCanSeeOtherGuests: true },
    { ...invited, description: 'Organizer-only text' }, { ...invited, reminders: { useDefault: true } },
    { ...invited, extendedProperties: { private: { ...invited.extendedProperties?.private, otherProperty: 'private' } } },
  ]) {
    provider.event = unsafeEvent;
    await assert.rejects(changes.dispatch(target, cancellation, invitedEtag, operation), failure(403, 'read-only'));
  }

  provider.event = invited;
  const overlap = { id: 'another-event', start: endpoint(at(5)), end: endpoint(at(20)) };
  provider.busy = [overlap];
  await assert.rejects(changes.prepare(target, move), failure(409, 'busy'));
  provider.busy = [{ ...overlap, end: endpoint(move.start) }];
  const approval = await changes.prepare(target, move);
  provider.busy = [overlap];
  await assert.rejects(changes.dispatch(target, move, approval, operation), failure(409, 'busy'));
  provider.event = { ...invited, etag: '"edited-after-preview"' };
  await assert.rejects(changes.dispatch(target, move, approval, operation), failure(412, 'stale'));
  provider.event = invited;
  provider.wrongCurrentListingEtag = true;
  await assert.rejects(changes.dispatch(target, move, approval, operation), failure(412, 'stale'));
  assert.ok(calls.every(({ method }) => method === 'GET'));
  const fields = calls.find(({ url }) => url.searchParams.has('timeMin'))?.url.searchParams.get('fields');
  assert.match(fields ?? '', /items\(id,etag,start\(/u);
  assert.doesNotMatch(fields ?? '', /email|summary|description/u);
});

test('lost move reconciles with a distinct read, and the provider write is never retried', async () => {
  const { changes, provider, calls, tokenRecoveries } = await calendarFixture();
  provider.writeStatus = 401;
  await assert.rejects(changes.dispatch(target, move, invitedEtag, operation), failure(401, 'unlinked'));
  assert.deepEqual(tokenRecoveries, []);
  assert.equal(calls.filter(({ method }) => method === 'PATCH').length, 1);
  provider.writeStatus = 412;
  await assert.rejects(changes.dispatch(target, move, invitedEtag, operation), failure(412, 'stale'));
  assert.equal(await changes.verify(target, move, invitedEtag, operation), false);
  provider.writeStatus = 0;
  provider.loseResponse = true;
  await assert.rejects(changes.dispatch(target, move, invitedEtag, operation), failure(0));
  assert.equal(await changes.verify(target, move, invitedEtag, operation), true);
  const moved = provider.event!;
  for (const staleResult of [
    { ...moved, etag: invitedEtag }, { ...moved, end: endpoint(at(50)) },
    { ...moved, attendees: [...moved.attendees!, { email: 'unapproved@example.test' }] },
    { ...moved, guestsCanModify: true }, { ...moved, guestsCanInviteOthers: true }, { ...moved, guestsCanSeeOtherGuests: true },
    { ...moved, extendedProperties: { private: { ...moved.extendedProperties?.private, brAInGroupInvite: 'other-invite' } } },
    { ...moved, extendedProperties: { private: { ...moved.extendedProperties?.private, brAInGroupMove: 'other-change' } } },
  ]) {
    provider.event = staleResult;
    assert.equal(await changes.verify(target, move, invitedEtag, operation), false);
  }
  assert.equal(calls.filter(({ method }) => method === 'PATCH').length, 3);
  assert.equal(calls.at(-1)?.method, 'GET');
});

test('group cancellation accepts an exact tombstone or complete owner-side absence after one conditional write', async () => {
  for (const tombstone of [true, false]) {
    const { changes, provider, invited, calls } = await calendarFixture();
    provider.tombstone = tombstone;
    const etag = await changes.prepare(target, cancellation);
    provider.linked = false;
    await assert.rejects(changes.dispatch(target, cancellation, etag, operation), failure(401, 'unlinked'));
    await assert.rejects(changes.verify(target, cancellation, etag, operation), failure(401, 'unlinked'));
    provider.linked = true;
    provider.loseResponse = true;
    await assert.rejects(changes.dispatch(target, cancellation, etag, operation), failure(0));
    assert.equal(await changes.verify(target, cancellation, etag, operation), true);
    const deletion = calls.find(({ method }) => method === 'DELETE')!;
    assert.equal(deletion.url.searchParams.get('sendUpdates'), 'all');
    assert.equal(deletion.ifMatch, invitedEtag);
    assert.equal(deletion.body, undefined);
    for (const invalidTombstone of [invited, { id: 'other-id', status: 'cancelled' }, { id: holdId, status: 'cancelled', etag },
      { id: holdId, status: 'cancelled', recurringEventId: 'different-series' }, {
        ...invited, status: 'cancelled', etag: '"cancelled-version"',
        extendedProperties: { private: { brAInOperation: holdId, brAInGroupInvite: 'wrong-invitation' } },
      }]) {
      provider.event = invalidTombstone;
      assert.equal(await changes.verify(target, cancellation, etag, operation), false);
    }
    provider.event = null;
    provider.missingStatus = 410;
    provider.absence = { accessRole: 'owner', items: [{ id: holdId }] };
    assert.equal(await changes.verify(target, cancellation, etag, operation), false);
    provider.absence = { accessRole: 'owner', items: [], nextPageToken: 'next' };
    assert.equal(await changes.verify(target, cancellation, etag, operation), false);
    assert.equal(calls.at(-1)?.url.searchParams.get('privateExtendedProperty'), `brAInOperation=${holdId}`);
    provider.absence = { accessRole: 'reader', items: [] };
    await assert.rejects(changes.verify(target, cancellation, etag, operation), failure(502));
    assert.equal(calls.filter(({ method }) => method === 'DELETE').length, 1);
  }
});
