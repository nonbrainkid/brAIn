import assert from 'node:assert/strict';
import { test } from 'node:test';
import { googlePilotTarget, probePilotGoogleCalendar } from '../src/check-pilot-google.js';
import { GoogleApi, GoogleApiError } from '../src/google-api.js';

const now = new Date('2026-12-01T04:00:00Z');
const callbackPath = '/oauth/google/callback';
const hostname = 'pilot.fixture.brain.kz';
const hostedCallback = `https://${hostname}${callbackPath}`;
const localCallback = `http://localhost:3000${callbackPath}`;
const calendarUrl = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const oauthUrl = 'https://oauth2.googleapis.com/token';
const availabilityFields = 'nextPageToken,accessRole,timeZone,items(id,start(date,dateTime),end(date,dateTime),status,transparency,attendees(self,responseStatus),attendeesOmitted)';

test('Google pilot target requires an active sender and the exact requested hosted callback', () => {
  assert.deepEqual(googlePilotTarget([], ['101'], localCallback), {
    senderId: '101', callback: 'loopback', hostedReady: null,
  });
  const args = ['--public-hostname', hostname, '--sender', '202'];
  assert.deepEqual(googlePilotTarget(args, ['101', '202'], hostedCallback), {
    senderId: '202', callback: 'https', hostedReady: true,
  });
  for (const [redirectUri, callback] of [
    [localCallback, 'loopback'],
    [`http://${hostname}${callbackPath}`, 'other'],
    [`https://other.fixture.brain.kz${callbackPath}`, 'https'],
    [`${hostedCallback}?key=unexpected`, 'https'],
    [`https://${hostname}:8443${callbackPath}`, 'https'],
    [`https://${hostname}:443${callbackPath}`, 'https'],
    [`https://${hostname}/temporary/..${callbackPath}`, 'https'],
    [`https://${hostname}/oauth/notion/callback`, 'https'],
  ] as const) {
    assert.deepEqual(googlePilotTarget(args, ['101', '202'], redirectUri), {
      senderId: '202', callback, hostedReady: false,
    });
  }
});

test('Google pilot target rejects missing, duplicate, malformed, ambiguous, and inactive selectors', () => {
  for (const args of [
    ['--unknown'], ['--sender'], ['--sender', '01'], ['--sender', 'alice'], ['--sender', '202'],
    ['--sender', '101', '--sender', '101'], ['--public-hostname'], ['--public-hostname', 'localhost'],
    ['--public-hostname', '127.0.0.1'], ['--public-hostname', `https://${hostname}`],
    ['--public-hostname', `${hostname}:8443`], ['--public-hostname', `${hostname}/path`],
    ['--public-hostname', hostname, '--public-hostname', 'other.fixture.brain.kz'],
  ]) assert.throws(() => googlePilotTarget(args, ['101'], hostedCallback));
  assert.throws(() => googlePilotTarget([], [], hostedCallback));
  assert.throws(() => googlePilotTarget([], ['101', '202'], hostedCallback));
});

test('Google pilot probe allows refresh and paginated primary availability reads without returning records', async () => {
  let refresh = 0;
  let pages = 0;
  const upstream: typeof fetch = async (input, options) => {
    const url = new URL(String(input));
    assert.equal(options?.redirect, 'error');
    if (url.href === oauthUrl) {
      refresh++;
      assert.equal(options?.method, 'POST');
      assert.ok(options?.body instanceof URLSearchParams);
      assert.equal(options.body.get('grant_type'), 'refresh_token');
      return Response.json({ access_token: 'test-google-access' });
    }
    pages++;
    assert.equal(url.origin + url.pathname, calendarUrl);
    assert.equal(options?.method ?? 'GET', 'GET');
    assert.equal(url.searchParams.get('fields'), availabilityFields);
    assert.equal(url.searchParams.get('timeMin'), '2026-12-02T04:00:00.000Z');
    assert.equal(url.searchParams.get('timeMax'), '2026-12-02T06:00:00.000Z');
    assert.equal(url.searchParams.get('pageToken'), pages === 1 ? null : 'second-test-page');
    assert.equal(new Headers(options?.headers).get('authorization'), 'Bearer test-google-access');
    return Response.json({
      accessRole: 'owner', timeZone: 'Asia/Almaty', items: pages === 1 ? [] : [{ id: 'test-calendar-event',
        start: { dateTime: '2026-12-02T04:30:00.000Z' }, end: { dateTime: '2026-12-02T05:00:00.000Z' } }],
      ...(pages === 1 ? { nextPageToken: 'second-test-page' } : {}),
    });
  };
  const report = await probePilotGoogleCalendar(async (request) => {
    let accessToken: string | undefined;
    return new GoogleApi({
      request,
      async accessToken() {
        if (accessToken) return accessToken;
        const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'test-refresh',
          client_id: 'test-client', client_secret: 'test-secret' });
        const response = await request(oauthUrl, { method: 'POST', body,
          headers: { 'content-type': 'application/x-www-form-urlencoded' } });
        accessToken = (await response.json() as { access_token: string }).access_token;
        return accessToken;
      },
    });
  }, upstream, now);
  assert.equal(refresh, 1);
  assert.equal(pages, 2);
  assert.deepEqual(report, { availability: 'verified', refreshRequests: 1, availabilityRequests: 2 });
});

test('Google pilot probe distinguishes missing consent, reconnect and temporary provider errors', async () => {
  const upstream: typeof fetch = async () => assert.fail('Unexpected provider request');
  const noRequests = { refreshRequests: 0, availabilityRequests: 0 };
  assert.deepEqual(await probePilotGoogleCalendar(async () => null, upstream, now), {
    availability: 'not-connected', ...noRequests,
  });
  for (const [error, availability] of [
    [new GoogleApiError(401, 'unlinked'), 'reconnect-required'],
    [new GoogleApiError(503), 'provider-unavailable'],
    [new GoogleApiError(502, 'uncertain'), 'provider-unavailable'],
  ] as const) {
    const connect = async () => ({ async readPrimaryBusy() { throw error; } });
    assert.deepEqual(await probePilotGoogleCalendar(connect, upstream, now), { availability, ...noRequests });
  }
});

test('Google pilot probe blocks Calendar writes, unrelated routes and unsafe field selectors before transport', async () => {
  const upstream: typeof fetch = async () => assert.fail('Blocked request reached upstream provider');
  let blocked = 0;
  const report = await probePilotGoogleCalendar(async (request) => ({
    async readPrimaryBusy(timeMin, timeMax) {
      const query = new URLSearchParams({ timeMin, timeMax, singleEvents: 'true', showDeleted: 'false',
        showHiddenInvitations: 'true', fields: availabilityFields, maxResults: '100' });
      for (const [url, options] of [
        [`${calendarUrl}?${query}`, { method: 'POST' }],
        [`${calendarUrl}/another-event?${query}`, { method: 'GET' }],
        [`https://example.com/calendar/v3/calendars/primary/events?${query}`, { method: 'GET' }],
        [`${calendarUrl}?${new URLSearchParams({ ...Object.fromEntries(query), fields: 'items(summary,description)' })}`, { method: 'GET' }],
        [oauthUrl, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code' }) }],
      ] as const) {
        await assert.rejects(() => request(url, options));
        blocked++;
      }
      return [];
    },
  }), upstream, now);
  assert.equal(blocked, 5);
  assert.deepEqual(report, { availability: 'provider-unavailable', refreshRequests: 0, availabilityRequests: 0 });
});
