import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import type { ChannelEvent } from '../src/channels.js';
import { colleagueSummary, commonSlots, extractColleagueEmails, FreeBusyLimiter, lookupColleagues,
  rescheduleSuggestions } from '../src/colleague-availability.js';
import { GoogleApi, GoogleApiError, type GoogleFreeBusyEntry } from '../src/google-api.js';
import { GOOGLE_FREEBUSY_SCOPE, GOOGLE_OPTIONAL_SCOPES, GOOGLE_SCOPES, GoogleOnboarding } from '../src/google-oauth.js';
import { groupMeetingCommand } from '../src/group-meeting-command.js';
import { meetingAvailability } from '../src/meeting-coordination.js';
import { schedulingPreferences } from '../src/user-memory-rules.js';

const now = new Date('2026-11-22T08:00:00.000Z');
// Monday 2026-11-23, 09:00-11:00 in Asia/Almaty (UTC+5) is 04:00-06:00Z.
const range = '2026-11-23 09:00-11:00 30';
const checkedWindow = { start: '2026-11-23T04:00:00.000Z', end: '2026-11-23T06:00:00.000Z' };

type Options = Parameters<typeof groupMeetingCommand>[1];

function message(text: string): ChannelEvent {
  return { provider: 'telegram', accountId: 'fixture-bot', eventId: '1', receivedAt: now.toISOString(), chatId: '101', senderId: '101',
    provenance: 'direct', input: { kind: 'text', text } };
}

function freeBusyApi(answer: object, seen: { body?: Record<string, unknown> } = {}, scopes: string[] = [GOOGLE_FREEBUSY_SCOPE]) {
  return new GoogleApi({ accessToken: async () => 'demo', scopes: async () => scopes, request: async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin + url.pathname, 'https://www.googleapis.com/calendar/v3/freeBusy');
    assert.equal(init?.method, 'POST');
    seen.body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return Response.json(answer);
  } });
}

const partialAnswer = { kind: 'calendar#freeBusy', calendars: {
  'Aidar@Example.com': { busy: [{ start: '2026-11-23T07:00:00+03:00', end: '2026-11-23T09:30:00+05:00' }] },
  'dinara@other.example': { busy: [], errors: [{ domain: 'global', reason: 'notFound' }] },
} };

test('FreeBusy goes out in UTC for at most five people and a per-person error means unknown, never free', async () => {
  const seen: { body?: Record<string, unknown> } = {};
  const answers = await freeBusyApi(partialAnswer, seen).queryFreeBusy!(
    ['aidar@example.com', 'dinara@other.example', 'erzhan@example.com'], checkedWindow.start, checkedWindow.end);
  assert.deepEqual(seen.body, { timeMin: checkedWindow.start, timeMax: checkedWindow.end, timeZone: 'UTC',
    items: [{ id: 'aidar@example.com' }, { id: 'dinara@other.example' }, { id: 'erzhan@example.com' }],
    groupExpansionMax: 1, calendarExpansionMax: 5 });
  // Offsets are normalised: 07:00+03:00 and 09:30+05:00 are both Z-based instants.
  assert.deepEqual(answers.get('aidar@example.com'), { kind: 'busy', busy: [{ start: '2026-11-23T04:00:00.000Z', end: '2026-11-23T04:30:00.000Z' }] });
  assert.deepEqual(answers.get('dinara@other.example'), { kind: 'unknown', reason: 'notFound' });
  assert.deepEqual(answers.get('erzhan@example.com'), { kind: 'unknown', reason: 'missing' });
  await assert.rejects(freeBusyApi(partialAnswer).queryFreeBusy!(Array.from({ length: 6 }, (_, i) => `p${i}@example.com`),
    checkedWindow.start, checkedWindow.end), (error: unknown) => error instanceof GoogleApiError && error.reason === 'invalid');
});

test('without the free/busy scope the request is never sent and the error says so', async () => {
  let sent = 0;
  const api = new GoogleApi({ accessToken: async () => 'demo', scopes: async () => [...GOOGLE_SCOPES], request: async () => { sent++; return Response.json({}); } });
  await assert.rejects(api.queryFreeBusy!(['aidar@example.com'], checkedWindow.start, checkedWindow.end),
    (error: unknown) => error instanceof GoogleApiError && error.reason === 'scope');
  assert.equal(sent, 0);
  const lookup = await lookupColleagues(api, ['aidar@example.com'], checkedWindow);
  assert.deepEqual(lookup, { kind: 'scope' });
  assert.match(colleagueSummary('ru', lookup, 1), /\/google-reconnect/u);
  assert.match(colleagueSummary('en', lookup, 1), /\/google-reconnect[^]*free\/busy/u);
  assert.equal(await freeBusyApi(partialAnswer).hasScope(GOOGLE_FREEBUSY_SCOPE), true);
  assert.equal(await new GoogleApi({ accessToken: async () => 'demo' }).hasScope(GOOGLE_FREEBUSY_SCOPE), false);
});

test('colleagues are split into checked and unknown, and the slots avoid every checked busy interval', async () => {
  const lookup = await lookupColleagues(freeBusyApi(partialAnswer), ['aidar@example.com', 'dinara@other.example'], checkedWindow);
  assert.equal(lookup.kind, 'ok');
  if (lookup.kind !== 'ok') return;
  assert.deepEqual(lookup.checked.map(({ label }) => label), ['Aidar']);
  assert.deepEqual(lookup.unknown.map(({ label }) => label), ['Dinara']);
  const window = meetingAvailability(`${range} Sync`, 'meet', 'Asia/Almaty', now)!;
  // Own calendar is busy 09:30-10:00 local; Aidar is busy 09:00-09:30.
  const own = [{ start: '2026-11-23T04:30:00.000Z', end: '2026-11-23T05:00:00.000Z' }];
  const common = commonSlots(window, own, lookup, now);
  assert.deepEqual(common.map(({ start }) => start), ['2026-11-23T05:00:00.000Z', '2026-11-23T05:30:00.000Z']);
  assert.deepEqual(commonSlots(window, own, { kind: 'unavailable' }, now).map(({ start }) => start),
    ['2026-11-23T04:00:00.000Z', '2026-11-23T05:00:00.000Z', '2026-11-23T05:30:00.000Z']);
  assert.match(colleagueSummary('ru', lookup, 2), /Aidar[^]*Dinara[^]*Ещё 1 /u);
});

test('slots respect the organizer’s remembered day off and working hours in their own time zone', async () => {
  const lookup = { kind: 'ok' as const, checked: [], unknown: [], busy: [] };
  const window = meetingAvailability(`${range} Sync`, 'meet', 'Asia/Almaty', now)!;
  const monday = schedulingPreferences(['Я не работаю по понедельникам']);
  assert.deepEqual(commonSlots(window, [], lookup, now, monday), []);
  const late = schedulingPreferences(['Встречи не раньше 10']);
  assert.deepEqual(commonSlots(window, [], lookup, now, late).map(({ start }) => start),
    ['2026-11-23T05:00:00.000Z', '2026-11-23T05:30:00.000Z']);
  // The same instants in another zone are a different local day and hour.
  const newYork = meetingAvailability('2026-11-23 09:00-10:00 30 Sync', 'meet', 'America/New_York', now)!;
  assert.deepEqual(commonSlots(newYork, [], lookup, now).map(({ start }) => start), ['2026-11-23T14:00:00.000Z', '2026-11-23T14:30:00.000Z']);
});

test('FreeBusy lookups are rate limited and a refused lookup falls back to links', async () => {
  const limiter = new FreeBusyLimiter(2, 60_000);
  assert.deepEqual([limiter.allow('a', 0), limiter.allow('a', 1), limiter.allow('a', 2), limiter.allow('b', 3), limiter.allow('a', 61_000)],
    [true, true, false, true, true]);
  let calls = 0;
  const google = { hasScope: async () => true, queryFreeBusy: async () => { calls++; return new Map<string, GoogleFreeBusyEntry>(); } };
  assert.deepEqual(await lookupColleagues(google, ['a@example.com'], checkedWindow, { allow: () => false }), { kind: 'limited' });
  assert.equal(calls, 0);
  assert.match(colleagueSummary('en', { kind: 'limited' }, 2), /through the link/u);
});

test('e-mail addresses are lifted out of the title and nothing else is touched', () => {
  assert.deepEqual(extractColleagueEmails('Sync <Aidar@Example.com>, dinara@other.example; with Erzhan'),
    { text: 'Sync with Erzhan', emails: ['aidar@example.com', 'dinara@other.example'], tooMany: false });
  assert.equal(extractColleagueEmails('a@x.com b@x.com c@x.com d@x.com e@x.com f@x.com Sync').tooMany, true);
  assert.deepEqual(extractColleagueEmails('Plan @home not-an-email@ Sync'), { text: 'Plan @home not-an-email@ Sync', emails: [], tooMany: false });
});

function groupOptions(freeBusy: object, prepared: unknown[], extra: Partial<Options> = {}): Options {
  return {
    store: {
      prepare: async (_identity: unknown, _source: unknown, input: { size: number; slots: Array<{ start: string; end: string }> }) => {
        prepared.push(input);
        return { ...input, id: '59ee5077-d596-4dc9-b0aa-7486b49235e7', tokens: Array.from({ length: input.size }, (_, i) => `${i}`.repeat(32)),
          state: 'open', version: 1, replied: 0, availableBySlot: input.slots.map(() => 0) };
      },
      findByRequest: async () => null,
    } as unknown as Options['store'],
    checkLease: async () => {},
    isActive: async () => true,
    settings: async () => ({ timezone: 'Asia/Almaty', language: 'ru' }),
    google: async () => ({ binding: 'calendar-binding', readPrimaryBusy: async () => [], ...freeBusy }),
    reserve: async () => { throw new Error('no reservation here'); },
    now,
    freeBusyLimiter: new FreeBusyLimiter(),
    ...extra,
  };
}

test('/meet-group checks Google people automatically, keeps links for the unknown and says who is who', async () => {
  const prepared: Array<{ size: number; colleagues?: string[]; slots: Array<{ start: string }> }> = [];
  const api = freeBusyApi(partialAnswer);
  const reply = await groupMeetingCommand(message(`/meet-group 3 ${range} Sync aidar@example.com dinara@other.example`),
    groupOptions({ queryFreeBusy: api.queryFreeBusy.bind(api), hasScope: api.hasScope.bind(api) }, prepared as unknown[]));
  assert.equal(prepared.length, 1);
  // Three guests: Aidar is checked in Google, so Dinara and one more person answer through links.
  assert.equal(prepared[0]!.size, 2);
  assert.deepEqual(prepared[0]!.colleagues, ['aidar@example.com']);
  assert.deepEqual(prepared[0]!.slots.map(({ start }) => start), ['2026-11-23T04:30:00.000Z', '2026-11-23T05:00:00.000Z', '2026-11-23T05:30:00.000Z']);
  assert.match(reply?.text ?? '', /Свободное время \(Aidar\) я посмотрел в Google\. Dinara: календарь мне недоступен, отправлю ссылку\. Ещё 1 ответят по ссылке\./u);
  assert.doesNotMatch(reply?.text ?? '', /example\.com|other\.example/u);
});

test('/meet-group without the free/busy permission still works through links and asks to reconnect', async () => {
  const prepared: Array<{ size: number; colleagues?: string[] }> = [];
  const api = new GoogleApi({ accessToken: async () => 'demo', scopes: async () => [...GOOGLE_SCOPES], request: async () => assert.fail('No network without the scope') });
  const reply = await groupMeetingCommand(message(`/meet-group 2 ${range} Sync aidar@example.com`),
    groupOptions({ queryFreeBusy: api.queryFreeBusy.bind(api), hasScope: api.hasScope.bind(api) }, prepared as unknown[]));
  assert.equal(prepared[0]!.size, 2);
  assert.equal(prepared[0]!.colleagues, undefined);
  assert.match(reply?.text ?? '', /\/google-reconnect/u);
  assert.match(reply?.text ?? '', /\/meet-group-vote|t\.me|meet-group-view/u);
});

test('/meet-group applies remembered preferences and reports when they removed every time', async () => {
  const prepared: unknown[] = [];
  const reply = await groupMeetingCommand(message(`/meet-group 2 ${range} Sync`), groupOptions({}, prepared, {
    schedulingPreferences: async () => schedulingPreferences(['Я не работаю по понедельникам']),
  }));
  assert.equal(prepared.length, 0);
  assert.match(reply?.text ?? '', /нет свободного времени/u);
  assert.match(reply?.text ?? '', /предпочтений/u);
  const later = await groupMeetingCommand(message(`/meet-group 2 ${range} Sync`), groupOptions({}, prepared, {
    schedulingPreferences: async () => schedulingPreferences(['Встречи не раньше 10']),
  }));
  assert.equal((prepared[0] as { slots: unknown[] }).slots.length, 2);
  assert.match(later?.text ?? '', /предпочтений/u);
});

test('when everybody was checked in Google no poll or link is created', async () => {
  const prepared: unknown[] = [];
  const api = freeBusyApi({ calendars: { 'aidar@example.com': { busy: [] }, 'dinara@example.com': { busy: [] } } });
  const reply = await groupMeetingCommand(message(`/meet-group 2 ${range} Sync aidar@example.com dinara@example.com`),
    groupOptions({ queryFreeBusy: api.queryFreeBusy.bind(api), hasScope: api.hasScope.bind(api) }, prepared));
  assert.equal(prepared.length, 0);
  assert.match(reply?.text ?? '', /ссылки не нужны/u);
  assert.match(reply?.text ?? '', /1\. 2026-11-23 09:00/u);
  const tooMany = await groupMeetingCommand(message(`/meet-group 2 ${range} Sync a@example.com b@example.com c@example.com`),
    groupOptions({}, prepared));
  assert.match(tooMany?.text ?? '', /не больше 5 адресов/u);
});

test('reschedule suggestions use the people who have not declined and the organizer’s limits', async () => {
  const api = freeBusyApi({ calendars: { 'aidar@example.com': { busy: [{ start: '2026-11-23T04:00:00Z', end: '2026-11-23T12:00:00Z' }] } } });
  const found = await rescheduleSuggestions({
    google: { readPrimaryBusy: async () => [], queryFreeBusy: api.queryFreeBusy.bind(api), hasScope: api.hasScope.bind(api) },
    emails: ['aidar@example.com'], timezone: 'Asia/Almaty', durationMinutes: 30, now,
    preferences: schedulingPreferences(['Я не работаю по вторникам']),
  });
  // Sunday afternoon is still free, Monday is fully busy for Aidar and Tuesday is a day off.
  assert.deepEqual(found[0], { date: '2026-11-22', time: '13:15', start: '2026-11-22T08:15:00.000Z', end: '2026-11-22T08:45:00.000Z' });
  assert.deepEqual(found.map(({ date }) => date), ['2026-11-22', '2026-11-23', '2026-11-25']);
});

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
if (nativeUrl) {
  test('OAuth asks for the free/busy scope but old connections without it keep working and keep their grant across refreshes', async () => {
    const schema = `test_freebusy_oauth_${randomUUID().replaceAll('-', '')}`;
    const ownerPool = new pg.Pool({ connectionString: nativeUrl });
    const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
    let clock = Date.now();
    let grantedWithFreeBusy = false;
    const freeBusyCalls: string[] = [];
    const request: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 'oauth2.googleapis.com') {
        const form = new URLSearchParams(String(init?.body));
        if (form.get('grant_type') === 'authorization_code') {
          const scope = (grantedWithFreeBusy ? [...GOOGLE_SCOPES, ...GOOGLE_OPTIONAL_SCOPES] : [...GOOGLE_SCOPES]).join(' ');
          return Response.json({ access_token: 'token-a', refresh_token: 'refresh-a', expires_in: 3600, token_type: 'Bearer', scope });
        }
        // Google does not always repeat the scope on refresh; the stored grant must survive that.
        return Response.json({ access_token: 'token-b', expires_in: 3600, token_type: 'Bearer' });
      }
      freeBusyCalls.push(url.pathname);
      return Response.json({ calendars: { 'a@example.com': { busy: [] } } });
    };
    const app = new GoogleOnboarding(pool, Buffer.alloc(32, 7), { clientId: 'test.apps.googleusercontent.com', clientSecret: 'dummySecret',
      redirectUri: 'http://127.0.0.1:3000/oauth/google/callback' }, request, () => clock);
    const user = { provider: 'telegram' as const, accountId: 'bot-fb', senderId: '91111' };
    try {
      await ownerPool.query(`CREATE SCHEMA ${schema}`);
      await pool.query(await readFile(new URL('../../migrations/017_google_workspace.sql', import.meta.url), 'utf8'));
      const started = await app.begin(user);
      assert.equal(started.kind, 'authorize');
      if (started.kind !== 'authorize') return;
      const url = new URL(started.url);
      assert.deepEqual(url.searchParams.get('scope')?.split(' '), [...GOOGLE_SCOPES, GOOGLE_FREEBUSY_SCOPE]);
      assert.equal(url.searchParams.get('include_granted_scopes'), 'true');

      // A grant that omits the optional scope is a normal, working connection.
      const link = await app.complete({ state: url.searchParams.get('state')!, code: 'legacy' }, () => true);
      await app.confirm(user, link.confirmationCode);
      const legacy = await app.get(user);
      assert.equal(await legacy?.hasScope?.(GOOGLE_FREEBUSY_SCOPE), false);
      await assert.rejects(legacy!.queryFreeBusy!(['a@example.com'], checkedWindow.start, checkedWindow.end),
        (error: unknown) => error instanceof GoogleApiError && error.reason === 'scope');
      assert.deepEqual(freeBusyCalls, []);

      // Reconnecting with the new scope turns the feature on, and a refresh without a scope field keeps it.
      grantedWithFreeBusy = true;
      const again = await app.begin(user, true);
      assert.equal(again.kind, 'authorize');
      if (again.kind !== 'authorize') return;
      const second = await app.complete({ state: new URL(again.url).searchParams.get('state')!, code: 'full' }, () => true);
      await app.confirm(user, second.confirmationCode);
      clock += 2 * 3600_000;
      const full = await app.get(user);
      assert.equal(await full?.hasScope?.(GOOGLE_FREEBUSY_SCOPE), true);
      assert.equal((await full!.queryFreeBusy!(['a@example.com'], checkedWindow.start, checkedWindow.end)).get('a@example.com')?.kind, 'busy');
      await full!.listEvents({ timeMin: '2026-11-20T00:00:00Z', timeMax: '2026-11-21T00:00:00Z' }).catch(() => undefined);
      assert.equal(await (await app.get(user))?.hasScope?.(GOOGLE_FREEBUSY_SCOPE), true);
      assert.deepEqual(freeBusyCalls, ['/calendar/v3/freeBusy', '/calendar/v3/calendars/primary/events']);
    } finally {
      await pool.end();
      await ownerPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await ownerPool.end();
    }
  });
}
