import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { GoogleApi, GoogleApiError, type GoogleMeetingInvitationTarget } from '../src/google-api.js';

const binding = 'invitation-calendar-binding';
const holdOperationId = 'meeting-hold:fixture';
const holdId = createHash('sha256').update(JSON.stringify([binding, 'event', holdOperationId])).digest('hex');
const operation = 'invitation-attempt-1';
const reviewedEtag = '"calendar-hold"';
const target: GoogleMeetingInvitationTarget = {
  holdId, holdOperationId, title: 'Planning session', start: '2026-11-24T10:00:00.000Z', end: '2026-11-24T10:30:00.000Z',
  timeZone: 'Asia/Almaty', email: 'guest@example.test',
};
const organizer = { self: true, email: 'owner@example.test' };
const hold = {
  id: holdId, summary: target.title, etag: reviewedEtag, status: 'confirmed', visibility: 'private', eventType: 'default', organizer,
  start: { dateTime: '2026-11-24T15:00:00+05:00', timeZone: target.timeZone },
  end: { dateTime: '2026-11-24T15:30:00+05:00', timeZone: target.timeZone },
  extendedProperties: { private: { brAInOperation: holdId, otherOrganizerProperty: 'preserved' } },
};

function googleError(status: number, reason?: GoogleApiError['reason']) {
  return (error: unknown) => error instanceof GoogleApiError && error.status === status && (reason === undefined || error.reason === reason)
    && !error.message.includes(target.email) && !error.message.includes(organizer.email);
}

interface PatchBody {
  attendees: { email: string }[];
  guestsCanInviteOthers: boolean;
  guestsCanModify: boolean;
  extendedProperties: { private: { brAInInvite: string } };
}

function calendarFixture(patchResult = 200, loseResponse = false) {
  let after: ReturnType<typeof savedEvent> | undefined;
  let current: object | null = hold;
  const calls: Array<{ url: URL; method: string; ifMatch: string | null; body: PatchBody | undefined }> = [];
  function savedEvent(body: PatchBody) {
    return {
      ...hold, attendees: body.attendees, etag: '"invited"', guestsCanInviteOthers: body.guestsCanInviteOthers,
      guestsCanModify: body.guestsCanModify, extendedProperties: { private: { ...hold.extendedProperties.private, ...body.extendedProperties.private } },
    };
  }
  const api = new GoogleApi({ binding, accessToken: async () => 'fixture-token', request: async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as PatchBody : undefined;
    calls.push({ url, method, body, ifMatch: new Headers(init?.headers).get('if-match') });
    if (method === 'GET') return current ? Response.json(current) : new Response(null, { status: 404 });
    if (patchResult !== 200) return new Response(null, { status: patchResult });
    after = savedEvent(body!);
    current = after;
    if (loseResponse) throw new Error('fixture transport lost the response');
    return new Response('deliberately unused PATCH response');
  } });
  return { invites: api.meetingInvitations, calls, replace: (event: object | null) => { current = event; }, saved: () => after! };
}

test('approval patches just one attendee, permissions and a private receipt under the reviewed version', async () => {
  const fixture = calendarFixture();
  const { invites, calls } = fixture;
  assert.equal(await invites.prepare(target), reviewedEtag);
  const input = { ...target };
  const dispatched = invites.dispatch(input, reviewedEtag, operation);
  input.email = 'other@example.test';
  await dispatched;
  const patch = calls[2]!;
  assert.equal(patch.ifMatch, reviewedEtag);
  assert.equal(patch.url.search, '?sendUpdates=all');
  assert.equal(patch.url.origin, 'https://www.googleapis.com');
  assert.ok(patch.body);
  const marker = patch.body.extendedProperties.private.brAInInvite;
  assert.match(marker, /^[0-9a-f]{64}$/u);
  assert.deepEqual(patch.body, { attendees: [{ email: target.email }], guestsCanInviteOthers: false, guestsCanModify: false,
    extendedProperties: { private: { brAInInvite: marker } } });
  assert.equal(fixture.saved().extendedProperties.private.brAInOperation, holdId);
  assert.equal(fixture.saved().extendedProperties.private.otherOrganizerProperty, 'preserved');

  fixture.replace({ ...fixture.saved(), attendees: [
    { email: 'guest@EXAMPLE.test', responseStatus: 'accepted' }, { ...organizer, organizer: true },
  ] });
  const proof = await invites.verify(target, reviewedEtag, operation);
  assert.equal(proof?.id, holdId);
  assert.equal(proof?.etag, '"invited"');
  assert.equal(proof?.visibility, 'private');
  assert.equal(proof?.title, target.title);
  assert.doesNotMatch(JSON.stringify(proof), /@example\.test|brAInInvite/iu);
  assert.deepEqual(calls.map(({ method }) => method), ['GET', 'GET', 'PATCH', 'GET']);
  assert.ok(calls.every(({ url }) => url.pathname === `/calendar/v3/calendars/primary/events/${holdId}`));
  assert.ok(calls.filter(({ method }) => method === 'GET').every(({ url, ifMatch }) => url.search === '' && ifMatch === null));
});

test('a changed review version or provider precondition rejection never becomes proof or a second PATCH', async () => {
  const { invites, calls, replace } = calendarFixture(412);
  replace({ ...hold, etag: '"other-version"' });
  await assert.rejects(invites.dispatch(target, reviewedEtag, operation), googleError(412, 'stale'));
  assert.deepEqual(calls.map(({ method }) => method), ['GET']);
  replace(hold);
  await assert.rejects(invites.dispatch(target, reviewedEtag, operation), googleError(412, 'stale'));
  assert.equal(await invites.verify(target, reviewedEtag, operation), null);
  assert.deepEqual(calls.map(({ method }) => method), ['GET', 'GET', 'PATCH', 'GET']);
});

test('the adapter refuses wrong hold identity, changed or disclosed fields, owner mailboxes and existing participants', async () => {
  const { invites, calls, replace } = calendarFixture();
  await assert.rejects(invites.prepare({ ...target, holdId: 'other-id' }), googleError(412, 'stale'));
  await assert.rejects(invites.prepare({ ...target, holdOperationId: 'meeting-hold:other' }), googleError(412, 'stale'));
  const ordinaryOperation = 'calendar-block:fixture';
  const ordinaryId = createHash('sha256').update(JSON.stringify([binding, 'event', ordinaryOperation])).digest('hex');
  await assert.rejects(invites.prepare({ ...target, holdId: ordinaryId, holdOperationId: ordinaryOperation }), googleError(412, 'stale'));
  await assert.rejects(invites.prepare({ ...target, email: 'bad email' }), googleError(400, 'invalid'));
  await assert.rejects(invites.dispatch(target, '*', operation), googleError(400, 'invalid'));
  assert.equal(calls.length, 0);

  replace(null);
  await assert.rejects(invites.prepare(target), googleError(404));
  for (const fields of [
    { id: 'unrelated' }, { extendedProperties: { private: { brAInOperation: 'other-operation' } } }, { summary: 'Changed title' },
    { start: { ...hold.start, dateTime: '2026-11-24T15:05:00+05:00' } }, { end: { ...hold.end, timeZone: 'UTC' } },
    { start: { date: '2026-11-24', timeZone: target.timeZone } }, { visibility: 'public' }, { status: 'cancelled' },
  ]) {
    replace({ ...hold, ...fields });
    await assert.rejects(invites.dispatch(target, reviewedEtag, operation), googleError(412, 'stale'));
  }
  for (const fields of [
    { organizer: { ...organizer, self: false } }, { organizer: { self: true } }, { etag: 'W/"weak"' },
    { description: 'Private agenda' }, { location: 'Private address' }, { attachments: [{}] }, { conferenceData: {} },
    { source: { title: 'Private source' } }, { eventLabelId: 'private-label' }, { recurrence: ['RRULE:FREQ=WEEKLY'] },
    { extendedProperties: { ...hold.extendedProperties, shared: { note: 'sensitive' } } },
    { extendedProperties: { private: { ...hold.extendedProperties.private, brAInInvite: 'existing' } } },
    { attendees: [{ email: 'existing@example.test' }] }, { attendees: [{ ...organizer, organizer: true }] }, { attendeesOmitted: true },
  ]) {
    replace({ ...hold, ...fields });
    await assert.rejects(invites.dispatch(target, reviewedEtag, operation), googleError(403, 'read-only'));
  }
  replace(hold);
  await assert.rejects(invites.dispatch({ ...target, email: 'OWNER@example.test' }, reviewedEtag, operation), googleError(403, 'read-only'));
  replace({ ...hold, organizer: { self: true, email: 'first.last@gmail.com' } });
  await assert.rejects(invites.dispatch({ ...target, email: 'firstlast+invite@googlemail.com' }, reviewedEtag, operation), googleError(403, 'read-only'));
  assert.ok(calls.every(({ method }) => method === 'GET'));
});

test('a lost response is reconciled by read only and rejects ambiguous receipts', async () => {
  const { invites, calls, replace, saved } = calendarFixture(200, true);
  await assert.rejects(invites.dispatch(target, reviewedEtag, operation), googleError(0));
  assert.equal((await invites.verify(target, reviewedEtag, operation))?.id, holdId);
  assert.equal(await invites.verify(target, reviewedEtag, 'another-operation'), null);
  assert.equal(await invites.verify(target, '"different-review"', operation), null);
  assert.equal(await invites.verify({ ...target, email: 'another@example.test' }, reviewedEtag, operation), null);
  const event = saved();
  for (const fields of [
    { etag: reviewedEtag }, { attendees: [] }, { attendeesOmitted: true }, { guestsCanInviteOthers: true },
    { attendees: [...event.attendees, { email: 'unapproved@example.test' }] },
    { attendees: [{ email: target.email, asyncOperation: true }] }, { attendees: [{ email: target.email, additionalGuests: 1 }] },
    { attendees: [{ email: target.email, resource: true }] }, { attendees: [{ email: organizer.email }] },
    { attendees: [...event.attendees, { email: 'unapproved@example.test', organizer: true }] },
    { extendedProperties: { private: { ...event.extendedProperties.private, brAInOperation: 'changed' } } },
    { extendedProperties: hold.extendedProperties },
  ]) {
    replace({ ...event, ...fields });
    assert.equal(await invites.verify(target, reviewedEtag, operation), null);
  }
  replace(null);
  assert.equal(await invites.verify(target, reviewedEtag, operation), null);
  assert.equal(calls.filter(({ method }) => method === 'PATCH').length, 1);
});
