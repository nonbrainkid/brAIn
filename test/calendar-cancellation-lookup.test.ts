import assert from 'node:assert/strict';
import test from 'node:test';
import { NotionWorkspaceError } from '../src/agent-contracts.js';
import { AssistantWorkspace } from '../src/assistant-workspace.js';
import { GoogleApi } from '../src/google-api.js';

const owner = { self: true };
const title = 'Daily Meeting Narxoz Incubator';
const timezone = 'Asia/Almaty';
const now = '2026-11-25T09:00:00Z';
const search = { title: 'дейли митинги нархоз инкубатор', excludeWeekly: true, firstDay: '2026-11-25', lastDay: '2026-11-26' };

function event(id: string, overrides: Record<string, unknown> = {}) {
  return { id, summary: title, status: 'confirmed', etag: `"${id}-v1"`, organizer: owner,
    start: { dateTime: '2026-11-25T00:00:00+05:00' }, end: { dateTime: '2026-11-25T01:00:00+05:00' }, ...overrides };
}

test('calendar cancellation lookup is complete, localized, title-only, and independent of Google AI grounding', async () => {
  let calls = 0;
  const google = new GoogleApi({ binding: 'calendar-owner', accessToken: async () => 'fixture', request: async (input, init) => {
    const url = new URL(String(input));
    assert.equal(init?.method ?? 'GET', 'GET');
    assert.equal(url.pathname, '/calendar/v3/calendars/primary/events');
    assert.equal(url.searchParams.get('timeMin'), '2026-11-24T19:00:00.000Z');
    assert.equal(url.searchParams.get('timeMax'), '2026-11-26T19:00:00.000Z');
    assert.equal(url.searchParams.get('singleEvents'), 'true');
    assert.equal(url.searchParams.has('q'), false);
    calls++;
    if (!url.searchParams.has('pageToken')) return Response.json({ nextPageToken: 'page2', items: [
      event('daily-one'), event('weekly', { summary: `Weekly ${title}` }),
      event('outside', { start: { dateTime: '2026-11-24T23:30:00+05:00' }, end: { dateTime: '2026-11-25T00:30:00+05:00' } }),
      event('body-only', { summary: 'Unrelated event', description: title }),
      event('similar', { summary: 'Daily Meeting Narxoz Research' }),
      event('cancelled', { status: 'cancelled' }),
    ] });
    assert.equal(url.searchParams.get('pageToken'), 'page2');
    return Response.json({ items: [
      event('daily-two', { start: { dateTime: '2026-11-26T23:00:00+05:00' }, end: { dateTime: '2026-11-27T00:00:00+05:00' } }),
      event('recurring', { recurringEventId: 'master', originalStartTime: { dateTime: '2026-11-25T00:00:00+05:00' } }),
      event('invited', { organizer: { self: false } }),
      event('with-guests', { attendees: [{ self: true }, { self: false }] }),
      event('omitted-guests', { attendeesOmitted: true }),
      event('locked', { locked: true }),
      event('no-version', { etag: undefined }),
      event('no-owner-evidence', { organizer: undefined }),
      event('special', { eventType: 'focusTime' }),
    ] });
  } });
  const workspace = new AssistantWorkspace({ now, timezone, google });
  assert.deepEqual(await workspace.searchMemory({ query: title, kinds: ['meeting'] }), []);
  assert.equal(calls, 0);
  const scope = 'gcal:calendar-owner:';
  for (const title of [search.title, 'daily meeting narxoz incubator', 'күнделікті нархоз инкубатор жиналысы']) {
    const { entries, blocked } = await workspace.findGoogleMeetingsForCancellation!({ ...search, title });
    assert.deepEqual(entries.map(({ id }) => id), [`${scope}daily-one`, `${scope}daily-two`]);
    assert.deepEqual(entries.map(({ title }) => title), ['Daily Meeting Narxoz Incubator', 'Daily Meeting Narxoz Incubator']);
    assert.deepEqual(blocked.map(({ id }) => id.slice(scope.length)), [
      'recurring', 'invited', 'with-guests', 'omitted-guests', 'locked', 'no-version', 'no-owner-evidence', 'special',
    ]);
  }
  assert.equal(calls, 6);
});

test('calendar cancellation lookup rejects unbounded, incomplete and duplicate results', async () => {
  const conflict = (error: unknown) => error instanceof NotionWorkspaceError && error.code === 'conflict';
  let calls = 0;
  const google = new GoogleApi({ accessToken: async () => 'fixture', request: async () => {
    calls++;
    return Response.json({ items: [event('valid')], nextPageToken: 'repeated' });
  } });
  const workspace = new AssistantWorkspace({ now, timezone, google });
  const rejected = (error: unknown) => error instanceof NotionWorkspaceError && error.code === 'rejected';
  await assert.rejects(workspace.findGoogleMeetingsForCancellation!({ ...search, lastDay: '2027-01-27' }), rejected);
  await assert.rejects(workspace.findGoogleMeetingsForCancellation!({ ...search, lastDay: '2026-11-31' }), rejected);
  assert.equal(calls, 0);
  await assert.rejects(workspace.findGoogleMeetingsForCancellation!(search), conflict);
  assert.equal(calls, 2);

  const duplicateGoogle = new GoogleApi({ accessToken: async () => 'fixture', request: async () => Response.json({
    items: [event('same'), event('same')],
  }) });
  const duplicateWorkspace = new AssistantWorkspace({ now, timezone, google: duplicateGoogle });
  await assert.rejects(duplicateWorkspace.findGoogleMeetingsForCancellation!(search), conflict);
});
