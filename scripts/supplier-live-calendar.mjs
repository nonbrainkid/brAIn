import assert from 'node:assert/strict';
import { databasePool, inboxKey, requireEnv, telegramActiveUsers } from '../dist/src/config.js';
import { GoogleOnboarding } from '../dist/src/google-oauth.js';
import { localClock, unambiguousLocalMinute } from '../dist/src/reminders.js';
import { SubscriptionAccess } from '../dist/src/subscriptions.js';

const events = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const oauthToken = 'https://oauth2.googleapis.com/token';
const timezone = 'Asia/Almaty';
const clock = localClock(timezone);
const blocks = [['09:00', '11:00'], ['11:30', '13:30'], ['14:00', '16:00'], ['16:30', '18:30']];

function timeOf(day, clockTime) {
  const instant = unambiguousLocalMinute(clock, `${day}T${clockTime}`);
  assert.notEqual(instant, null);
  return new Date(instant).toISOString();
}

function noEventText(url) {
  assert.equal(url.searchParams.get('singleEvents'), 'true');
  const fields = url.searchParams.get('fields');
  assert.ok(fields && !/summary|description|location/u.test(fields));
}

function intervalOf(day, [startClock, endClock]) {
  return { startClock, endClock, start: timeOf(day, startClock), end: timeOf(day, endClock) };
}

async function selectIntervals(google) {
  for (let offset = 14; offset < 35; offset++) {
    const day = new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const intervals = blocks.map((block) => intervalOf(day, block));
    const busy = await google.readPrimaryBusy(intervals[0].start, intervals.at(-1).end);
    const available = intervals.filter(({ start, end }) => !busy.some((item) => Date.parse(item.start) < Date.parse(end)
      && Date.parse(item.end) > Date.parse(start)));
    if (available.length >= 2) return { day, original: available[0], moved: available[1] };
  }
  throw new Error('Could not find two disposable intervals in the authorized Calendar.');
}

export async function openSupplierLiveCalendar(title) {
  assert.equal(process.env.BRAIN_LIVE_SUPPLIER_CALENDAR, 'authorized-primary-fixture');
  assert.match(title, /^brAIn QA supplier [a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
  const database = new URL(requireEnv('DATABASE_URL'));
  assert.ok(['127.0.0.1', 'localhost'].includes(database.hostname));
  assert.equal(database.port, '55432');
  assert.equal(database.pathname, '/brain');
  const fixture = new URL(requireEnv('BRAIN_TEST_DATABASE_URL'));
  assert.equal(fixture.host, '127.0.0.1:55226');
  assert.equal(fixture.pathname, '/brain_event');
  assert.equal(fixture.username, 'qa_event');
  const request = globalThis.fetch;
  const pool = databasePool();
  const key = inboxKey();
  try {
    const accountId = requireEnv('TELEGRAM_ACCOUNT_ID');
    const bootstrap = telegramActiveUsers();
    const access = new SubscriptionAccess(pool, key, ({ senderId }) => bootstrap.has(senderId));
    const members = await access.activeSenders('telegram', accountId, bootstrap);
    assert.equal(members.length, 1, 'This live exercise requires the sole active pilot organizer.');
    const owner = { provider: 'telegram', accountId, senderId: members[0] };
    let authorization;
    const onboarding = new GoogleOnboarding(pool, key, {
      clientId: requireEnv('GOOGLE_OAUTH_CLIENT_ID'), clientSecret: requireEnv('GOOGLE_OAUTH_CLIENT_SECRET'),
      redirectUri: requireEnv('GOOGLE_OAUTH_REDIRECT_URI'),
    }, async (input, init) => {
      const url = new URL(input);
      if (url.href === oauthToken) {
        assert.equal(init?.method, 'POST');
        assert.equal(new URLSearchParams(init.body).get('grant_type'), 'refresh_token');
      } else {
        assert.equal(`${url.origin}${url.pathname}`, events);
        assert.equal(init?.method ?? 'GET', 'GET');
        noEventText(url);
        authorization = new Headers(init?.headers).get('authorization');
        assert.match(authorization ?? '', /^Bearer \S+$/u);
      }
      return request(url, { ...init, redirect: 'error' });
    });
    const google = await onboarding.get(owner, async () => assert.ok(await access.isActive(owner)));
    assert.ok(google?.readPrimaryBusy, 'No authorized Calendar connection for the pilot organizer.');
    const slot = await selectIntervals(google);
    const { day, original, moved } = slot;
    let fixtureId;
    let hide = true;
    let createAcknowledged = false;
    let moveAcknowledged = false;
    let originalEtag;
    let moveMarker;

    const currentGrant = async () => {
      assert.ok(await access.isActive(owner));
      assert.equal((await onboarding.get(owner))?.binding, google.binding, 'Calendar binding changed.');
    };
    const raw = async (input, init = {}) => {
      await currentGrant();
      assert.ok(authorization);
      const headers = new Headers(init.headers);
      headers.set('authorization', authorization);
      return request(input, { ...init, headers, redirect: 'error', signal: AbortSignal.timeout(8_000) });
    };
    const eventUrl = () => `${events}/${fixtureId}`;

    function matchesInterval(record, interval) {
      return Date.parse(record.start?.dateTime) === Date.parse(interval.start)
        && Date.parse(record.end?.dateTime) === Date.parse(interval.end)
        && record.start?.timeZone === timezone && record.end?.timeZone === timezone;
    }

    function checkIdentity(record) {
      assert.equal(record.id, fixtureId);
      assert.equal(record.summary, title);
      assert.equal(record.extendedProperties?.private?.brAInOperation, fixtureId);
      assert.equal(record.visibility, 'private');
      assert.equal(record.organizer?.self, true);
      assert.equal(record.status, 'confirmed');
      assert.ok(!record.attendees?.length);
      assert.equal(record.reminders?.useDefault, false);
      assert.ok(!record.reminders?.overrides?.length);
      assert.match(record.etag ?? '', /^"[^"\r\n]+"$/u);
    }

    async function fresh() {
      assert.ok(fixtureId);
      return raw(eventUrl());
    }

    async function verify(interval) {
      const response = await fresh();
      assert.equal(response.status, 200, 'Independent Calendar event read failed.');
      const record = await response.json();
      checkIdentity(record);
      assert.ok(matchesInterval(record, interval));
      return record;
    }

    function checkAvailability(url) {
      noEventText(url);
      assert.ok([original, moved].some(({ start, end }) => Date.parse(url.searchParams.get('timeMin')) === Date.parse(start)
        && Date.parse(url.searchParams.get('timeMax')) === Date.parse(end)));
    }

    return {
      day, startClock: original.startClock, endClock: original.endClock,
      moveStartClock: moved.startClock, moveEndClock: moved.endClock,

      revealCreated() { assert.ok(fixtureId && createAcknowledged); hide = false; },

      async dispatch(input, init) {
        const url = new URL(input);
        const path = `${url.origin}${url.pathname}`;
        const method = init?.method ?? 'GET';
        const headers = new Headers(init?.headers);
        assert.equal(headers.get('authorization'), 'Bearer synthetic-event-access');
        if (method === 'GET' && path === events) {
          checkAvailability(url);
          return raw(url, init);
        }
        if (method === 'POST' && path === events) {
          assert.equal(fixtureId, undefined, 'Do not repeat a live create.');
          assert.equal(url.searchParams.get('sendUpdates'), 'none');
          const body = JSON.parse(init.body);
          assert.deepEqual(Object.keys(body).sort(), ['end', 'extendedProperties', 'id', 'start', 'summary', 'visibility']);
          assert.equal(body.summary, title);
          assert.equal(body.visibility, 'private');
          assert.match(body.id ?? '', /^[a-v0-9]{20,128}$/u);
          assert.deepEqual(body.extendedProperties, { private: { brAInOperation: body.id } });
          assert.ok(matchesInterval(body, original));
          fixtureId = body.id;
          const response = await raw(url, { ...init, body: JSON.stringify({ ...body, reminders: { useDefault: false } }) });
          if (!response.ok) return response;
          await response.body?.cancel();
          createAcknowledged = true;
          // Hide the accepted write and the first readbacks to exercise recovery through /event-booking.
          return Response.json({ error: { code: 503, message: 'Simulated lost create response' } }, { status: 503 });
        }
        assert.ok(fixtureId && path === eventUrl());
        if (method === 'GET') return hide ? new Response(null, { status: 404 }) : raw(url, init);
        assert.equal(method, 'PATCH');
        assert.ok(!hide && originalEtag && !moveMarker);
        assert.equal(url.searchParams.get('sendUpdates'), 'none');
        assert.equal(headers.get('if-match'), originalEtag);
        const body = JSON.parse(init.body);
        assert.deepEqual(Object.keys(body).sort(), ['end', 'extendedProperties', 'start']);
        assert.ok(matchesInterval(body, moved));
        const marker = body.extendedProperties?.private?.brAInBookingMove;
        assert.match(marker ?? '', /^[a-f0-9]{64}$/u);
        assert.deepEqual(body.extendedProperties, { private: { brAInOperation: fixtureId, brAInBookingMove: marker } });
        moveMarker = marker;
        const response = await raw(url, init);
        moveAcknowledged = response.ok;
        return response;
      },

      async verifyCreated() {
        assert.ok(createAcknowledged);
        const record = await verify(original);
        originalEtag = record.etag;
        return { id: record.id, start: original.start, end: original.end };
      },

      async verifyMoved() {
        assert.ok(moveMarker && moveAcknowledged);
        const record = await verify(moved);
        assert.notEqual(record.etag, originalEtag);
        assert.equal(record.extendedProperties.private.brAInBookingMove, moveMarker);
        return { id: record.id, start: moved.start, end: moved.end };
      },

      async cleanup() {
        try {
          if (!fixtureId) return false;
          const initial = await fresh();
          if (initial.status === 404 || initial.status === 410) return true;
          assert.equal(initial.status, 200);
          const record = await initial.json();
          if (record.id === fixtureId && record.status === 'cancelled') return true;
          checkIdentity(record);
          assert.ok(matchesInterval(record, original) || matchesInterval(record, moved));
          const removed = await raw(`${eventUrl()}?sendUpdates=none`, { method: 'DELETE', headers: { 'if-match': record.etag } });
          assert.equal(removed.status, 204, 'Conditional removal of the disposable event was rejected.');
          const after = await fresh();
          if (after.status !== 404 && after.status !== 410) {
            assert.equal(after.status, 200);
            const inactive = await after.json();
            assert.equal(inactive.id, fixtureId);
            assert.equal(inactive.status, 'cancelled');
          }
          return true;
        } finally { await pool.end(); }
      },
    };
  } catch (error) {
    await pool.end();
    throw error;
  }
}
