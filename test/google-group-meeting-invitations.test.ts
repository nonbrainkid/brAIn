import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { GoogleApi, GoogleApiError, type GoogleGroupMeetingInvitationTarget } from '../src/google-api.js';

const binding = 'group-calendar-binding';
const holdOperationId = 'meeting-group-hold:d8435d73-c278-46e0-a002-b5285df0171a';
const holdIdFor = (operation: string) => createHash('sha256').update(JSON.stringify([binding, 'event', operation])).digest('hex');
const holdId = holdIdFor(holdOperationId);
const reviewedEtag = '"group-hold"';
const operation = 'group-invitation-attempt';
const start = Date.now() + 86_400_000;
const target: GoogleGroupMeetingInvitationTarget = {
  holdId, holdOperationId, title: 'Planning session', start: new Date(start).toISOString(),
  end: new Date(start + 30 * 60_000).toISOString(), timeZone: 'Asia/Almaty',
  emails: ['first@example.test', 'second@example.test'],
};
const organizer = { self: true, email: 'owner@example.test' };
const hold = {
  id: holdId, summary: target.title, etag: reviewedEtag, status: 'confirmed', visibility: 'private', eventType: 'default', organizer,
  start: { dateTime: target.start, timeZone: target.timeZone }, end: { dateTime: target.end, timeZone: target.timeZone },
  reminders: { useDefault: false }, extendedProperties: { private: { brAInOperation: holdId } },
};

interface PatchBody {
  attendees: { email: string }[];
  guestsCanSeeOtherGuests: boolean;
  guestsCanInviteOthers: boolean;
  guestsCanModify: boolean;
  extendedProperties: { private: { brAInGroupInvite: string } };
}

function calendarFixture({ rejectPatch, loseResponse }: { rejectPatch?: number; loseResponse?: boolean } = {}) {
  let current: object | null = hold;
  const calls: { url: URL; method: string; ifMatch: string | null; body?: PatchBody }[] = [];
  const recoveries: string[] = [];
  const applied = ({ extendedProperties, ...patch }: PatchBody) => ({
    ...hold, ...patch, etag: '"group-invited"',
    extendedProperties: { private: { ...hold.extendedProperties.private, ...extendedProperties.private } },
  });
  const api = new GoogleApi({ binding, accessToken: async (rejected) => {
    if (rejected) recoveries.push(rejected);
    return 'fixture-token';
  }, request: async (input, init) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as PatchBody : undefined;
    calls.push({ method, url: new URL(String(input)), ifMatch: new Headers(init?.headers).get('if-match'), body });
    if (method === 'GET') return current ? Response.json(current) : new Response(null, { status: 404 });
    assert.equal(method, 'PATCH');
    assert.ok(body);
    if (rejectPatch) return new Response(null, { status: rejectPatch });
    current = applied(body);
    if (loseResponse) throw new Error('fixture transport lost the response');
    return new Response('unused PATCH body');
  } });
  return { invites: api.groupMeetingInvitations, calls, recoveries, applied,
    replace: (event: object | null) => { current = event; } };
}

function googleError(status: number, reason?: GoogleApiError['reason']) {
  return (error: unknown) => error instanceof GoogleApiError && error.status === status
    && (reason === undefined || error.reason === reason) && !error.message.includes('@example.test');
}

test('group invitations ask Calendar to notify exactly the approved recipients with the reviewed ETag', async () => {
  const { invites, calls, applied, replace } = calendarFixture();
  assert.equal(await invites.prepare(target), reviewedEtag);
  const input = { ...target, emails: [...target.emails] };
  const dispatch = invites.dispatch(input, reviewedEtag, operation);
  input.emails.push('unapproved@example.test');
  await dispatch;
  const patch = calls[2]!;
  assert.equal(patch.ifMatch, reviewedEtag);
  assert.equal(patch.url.search, '?sendUpdates=all');
  assert.ok(patch.body);
  const marker = patch.body.extendedProperties.private.brAInGroupInvite;
  assert.match(marker, /^[0-9a-f]{64}$/u);
  assert.deepEqual(patch.body, {
    attendees: target.emails.map((email) => ({ email })), guestsCanSeeOtherGuests: false,
    guestsCanInviteOthers: false, guestsCanModify: false, extendedProperties: { private: { brAInGroupInvite: marker } },
  });

  const event = applied(patch.body);
  replace({ ...event, attendees: [{ email: 'second@EXAMPLE.test', responseStatus: 'accepted' },
    { ...organizer, organizer: true }, { email: 'first@example.test' }] });
  const proof = await invites.verify({ ...target, emails: target.emails.toReversed() }, reviewedEtag, operation);
  assert.equal(proof?.id, holdId);
  assert.equal(proof.etag, '"group-invited"');
  assert.equal(proof.start, target.start);
  assert.match(proof.visibility ?? '', /^private$/u);
  assert.doesNotMatch(JSON.stringify(proof), /@example\.test|brAInGroupInvite/u);
  assert.deepEqual(calls.map(({ method }) => method), ['GET', 'GET', 'PATCH', 'GET']);
  assert.ok(calls.every(({ url }) => url.origin === 'https://www.googleapis.com'
    && url.pathname === `/calendar/v3/calendars/primary/events/${holdId}`));
  assert.ok(calls.filter(({ method }) => method === 'GET').every(({ url, ifMatch }) => !url.search && ifMatch === null));
});

test('non-group, invalid and unsafe holds fail before invitations are sent', async () => {
  const { invites, calls, replace } = calendarFixture();
  const singleHold = 'meeting-hold:fixture';
  await assert.rejects(invites.prepare({ ...target, holdOperationId: singleHold, holdId: holdIdFor(singleHold) }), googleError(412, 'stale'));
  await assert.rejects(invites.prepare({ ...target, holdId: 'alternate-hold' }), googleError(412, 'stale'));
  for (const emails of [[], ['bad email'], ['g.u.e.s.t+group@gmail.com', 'guest@googlemail.com'],
    ['a', 'b', 'c', 'd', 'e', 'f'].map((value) => `${value}@example.test`)]) {
    await assert.rejects(invites.prepare({ ...target, emails }), googleError(400, 'invalid'));
  }
  await assert.rejects(invites.dispatch(target, '*', operation), googleError(400, 'invalid'));
  assert.equal(calls.length, 0);

  replace(null);
  await assert.rejects(invites.prepare(target), googleError(404));
  for (const unsafe of [
    { organizer: { ...organizer, self: false } }, { attendees: [{ ...organizer, organizer: true }] },
    { attendeesOmitted: true }, { description: 'private content' }, { conferenceData: {} }, { location: 'private address' },
    { reminders: { useDefault: true } }, { reminders: undefined },
    { reminders: { useDefault: false, overrides: [{ method: 'email', minutes: 10 }] } },
    { extendedProperties: { ...hold.extendedProperties, shared: { attachment: 'private content' } } },
    { extendedProperties: { private: { brAInOperation: holdId, otherPrivateKey: 'unapproved' } } },
    { extendedProperties: { private: { brAInOperation: holdId, brAInGroupInvite: 'already invited' } } },
  ]) {
    replace({ ...hold, ...unsafe });
    await assert.rejects(invites.dispatch(target, reviewedEtag, operation), googleError(403, 'read-only'));
  }
  replace(hold);
  await assert.rejects(invites.dispatch({ ...target, emails: ['OWNER@EXAMPLE.test'] }, reviewedEtag, operation), googleError(403, 'read-only'));
  const elapsed = { ...target, start: new Date(start - 2 * 86_400_000).toISOString(), end: new Date(start - 86_400_000).toISOString() };
  replace({ ...hold, start: { ...hold.start, dateTime: elapsed.start }, end: { ...hold.end, dateTime: elapsed.end } });
  await assert.rejects(invites.dispatch(elapsed, reviewedEtag, operation), googleError(412, 'stale'));
  replace({ ...hold, extendedProperties: { private: { brAInOperation: 'different-operation' } } });
  await assert.rejects(invites.dispatch(target, reviewedEtag, operation), googleError(412, 'stale'));
  assert.ok(calls.every(({ method }) => method === 'GET'));
});

test('a stale organizer review or a rejected notification write does not trigger retry', async () => {
  for (const status of [401, 412]) {
    const { invites, calls, recoveries, replace } = calendarFixture({ rejectPatch: status });
    replace({ ...hold, etag: '"edited-before-dispatch"' });
    await assert.rejects(invites.dispatch(target, reviewedEtag, operation), googleError(412, 'stale'));
    assert.deepEqual(calls.map(({ method }) => method), ['GET']);
    replace(hold);
    await assert.rejects(invites.dispatch(target, reviewedEtag, operation), googleError(status));
    assert.equal(await invites.verify(target, reviewedEtag, operation), null);
    assert.deepEqual(calls.map(({ method }) => method), ['GET', 'GET', 'PATCH', 'GET']);
    assert.deepEqual(recoveries, []);
  }
});

test('a lost write response reconciles through a GET and requires exact recipients, organizer and privacy settings', async () => {
  const { invites, calls, applied, replace } = calendarFixture({ loseResponse: true });
  await assert.rejects(invites.dispatch(target, reviewedEtag, operation), googleError(0));
  assert.equal((await invites.verify(target, reviewedEtag, operation))?.id, holdId);
  assert.equal(await invites.verify(target, reviewedEtag, 'wrong-attempt'), null);
  assert.equal(await invites.verify(target, '"wrong-review"', operation), null);

  const event = applied(calls.find(({ method }) => method === 'PATCH')!.body!);
  for (const changes of [
    { end: { ...event.end, dateTime: new Date(start + 40 * 60_000).toISOString() } },
    { etag: reviewedEtag }, { organizer: { self: true, email: 'other-owner@example.test' } },
    { visibility: 'public' }, { guestsCanSeeOtherGuests: undefined }, { guestsCanInviteOthers: true }, { guestsCanModify: true },
    { attendees: event.attendees.slice(0, 1) }, { attendees: [...event.attendees, { email: 'third@example.test' }] },
    { attendees: [event.attendees[0], { ...event.attendees[1], resource: true }] }, { attendeesOmitted: true },
    { reminders: { useDefault: true } }, { extendedProperties: hold.extendedProperties },
  ]) {
    replace({ ...event, ...changes });
    assert.equal(await invites.verify(target, reviewedEtag, operation), null);
  }
  assert.equal(calls.filter(({ method }) => method === 'PATCH').length, 1);
});
