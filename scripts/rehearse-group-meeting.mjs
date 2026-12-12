import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { configuredGoogleOnboarding, GOOGLE_SCOPES } from '../dist/src/google-oauth.js';
import { GroupMeetingStore } from '../dist/src/group-meeting-store.js';
import { Inbox } from '../dist/src/inbox.js';
import { localClock, unambiguousLocalMinute } from '../dist/src/reminders.js';
import { parseTelegramUpdate } from '../dist/src/telegram.js';

const database = URL.parse(process.env.BRAIN_TEST_DATABASE_URL ?? '');
assert.ok(database?.protocol === 'postgresql:' && database.host === '127.0.0.1:55241'
  && database.username === 'qa_group_meeting' && database.pathname === '/brain_group_meeting'
  && database.password && !database.search && !database.hash, 'Use the dedicated local group-meeting fixture database.');

const key = randomBytes(32);
const accountId = `group-meeting-fixture-${randomUUID()}`;
const organizer = 24501;
const guests = [24502, 24503, 24504];
const stranger = 24505;
const actors = [organizer, ...guests, stranger];
const identity = (sender) => ({ accountId, senderId: String(sender) });
const title = 'Synthetic private group meeting';
const timezone = 'Asia/Almaty';
const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
const clock = localClock(timezone);
const starts = ['09:00', '09:30', '10:00', '10:30'].map((local) =>
  new Date(unambiguousLocalMinute(clock, `${day}T${local}`)).toISOString());
const calendarToken = 'fixture-group-meeting-access-token';
const ownerEmail = 'fixture-group-owner@example.invalid';
const privateCalendarUrl = 'https://calendar.google.com/calendar/event?eid=private-group-fixture';
const calendarPath = '/calendar/v3/calendars/primary/events';
const botId = '88341';
const botToken = `${botId}:fixture`;
const replies = [];
const calls = { oauth: 0, availability: [], exactReads: 0, calendarWrites: 0 };
const pool = new pg.Pool({ connectionString: database.href });
const store = new GroupMeetingStore(pool, key);
const inbox = new Inbox(pool, key);
const originalFetch = globalThis.fetch;
let worker;
let workerFailure;
let fixtureFailure;
let sequence = 0;
let busy = false;
let record;
let observedRecord;

function calendarFixture(url, init) {
  assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${calendarToken}`);
  const { method = 'GET' } = init;
  if (url.pathname === calendarPath && method === 'GET') {
    const fields = url.searchParams.get('fields');
    assert.ok(fields && !/summary|description|location/u.test(fields), 'Availability read requested private event metadata.');
    const start = url.searchParams.get('timeMin');
    const end = url.searchParams.get('timeMax');
    assert.ok(Number.isFinite(Date.parse(start)) && Date.parse(end) > Date.parse(start));
    calls.availability.push({ start, end });
    const collision = { id: 'fixture-group-conflict', status: 'confirmed', start: { dateTime: starts[1] }, end: { dateTime: starts[2] } };
    return Response.json({ accessRole: 'owner', timeZone: timezone, items: busy ? [collision] : [] });
  }
  if (url.pathname === calendarPath && method === 'POST') {
    assert.equal(++calls.calendarWrites, 1, 'The booking must produce one provider write.');
    assert.equal(url.searchParams.get('sendUpdates'), 'none');
    const payload = JSON.parse(init.body);
    assert.equal(payload.visibility, 'private');
    assert.equal(payload.summary, title);
    assert.equal(Date.parse(payload.start.dateTime), Date.parse(starts[1]));
    assert.equal(Date.parse(payload.end.dateTime), Date.parse(starts[2]));
    assert.equal(payload.start.timeZone, timezone);
    assert.equal(payload.end.timeZone, timezone);
    assert.equal(payload.attendees, undefined);
    assert.deepEqual(payload.reminders, { useDefault: false });
    assert.equal(payload.extendedProperties.private.brAInOperation, payload.id);
    assert.ok(payload.id);
    record = { ...payload, etag: '"group-meeting-fixture-verified"', status: 'confirmed', eventType: 'default',
      organizer: { self: true, email: ownerEmail }, htmlLink: privateCalendarUrl };
    return new Response(null, { status: 503 });
  }
  assert.ok(record);
  assert.equal(method, 'GET');
  assert.equal(url.pathname, `${calendarPath}/${record.id}`);
  calls.exactReads++;
  return observedRecord ? Response.json(observedRecord) : new Response(null, { status: 404 });
}

function parse(sender, input) {
  const chat = { id: sender, type: 'private' };
  const from = { id: sender, language_code: 'en' };
  const update_id = ++sequence;
  const raw = typeof input === 'string' ? { update_id, message: { from, chat, date: Math.floor(Date.now() / 1000), text: input } }
    : { update_id, callback_query: { from, message: { chat, ...(input.forwarded ? { forward_origin: {} } : {}) },
      id: `group-fixture-${update_id}`, data: input.data } };
  return parseTelegramUpdate(raw, accountId, botId);
}

async function send(sender, input) {
  const event = parse(sender, input);
  assert.ok(event);
  const before = replies.length;
  await inbox.enqueue(event);
  for (let attempt = 0; attempt < 150; attempt++) {
    if (workerFailure) throw workerFailure;
    if (fixtureFailure) throw fixtureFailure;
    const { rows: [job] } = await pool.query(`SELECT sealed_event IS NULL AS complete, attempts, reply_accepted_at
      FROM ingress_inbox WHERE account_id = $1 AND event_id = $2`, [accountId, event.eventId]);
    if (job?.complete) {
      assert.equal(job.attempts, 1);
      assert.ok(job.reply_accepted_at);
      const sent = replies.slice(before);
      assert.equal(sent.length, 1);
      assert.equal(Number(sent[0].chat_id), sender);
      return sent[0];
    }
    await delay(100);
  }
  assert.fail(`Worker did not complete fixture update ${event.eventId}`);
}

function visibleButtons(reply) { return reply.reply_markup?.inline_keyboard.flat() ?? []; }
function bookButtons(reply) { return visibleButtons(reply).filter(({ callback_data }) => callback_data.startsWith('mgb:')); }
function readApproval(reply, pollId, expectedSlot, expectedVersion) {
  const choices = bookButtons(reply);
  assert.equal(choices.length, 1);
  const data = `mgb:${pollId}:${expectedSlot}:${expectedVersion}`;
  assert.equal(choices[0].callback_data, data);
  assert.ok(Buffer.byteLength(data) <= 64);
  return { data };
}

let pollId;
let tokens;
const readPoll = () => store.get(identity(organizer), pollId);

async function guestView(sender, bearer, expectedTitle) {
  const before = structuredClone(calls);
  const version = (await readPoll()).version;
  const reply = await send(sender, `/start group_${bearer}`);
  assert.equal(reply.text.includes(title), expectedTitle);
  const serialized = JSON.stringify(reply);
  for (const hidden of [pollId, ownerEmail, privateCalendarUrl, record?.id, ...tokens.filter((other) => other !== bearer)].filter(Boolean)) {
    assert.ok(!serialized.includes(hidden), 'Guest response disclosed a private fixture value.');
  }
  assert.deepEqual(calls, before, 'A guest view accessed Google.');
  assert.equal((await readPoll()).version, version, 'A guest view changed the poll.');
  return reply;
}

try {
  for (const name of Object.keys(process.env)) {
    if (/^(?:GOOGLE_|GEMINI_|GITHUB_|NOTION_|TELEGRAM_)/u.test(name)) delete process.env[name];
  }
  Object.assign(process.env, { DATABASE_URL: database.href, INBOX_ENCRYPTION_KEY: key.toString('base64'),
    TELEGRAM_BOT_TOKEN: botToken, TELEGRAM_ACCOUNT_ID: accountId, TELEGRAM_ACTIVE_USER_IDS: String(organizer),
    TELEGRAM_BOT_USERNAME: 'FixtureGroupMeetingBot', GOOGLE_OAUTH_CLIENT_ID: 'fixture-client', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-secret',
    GOOGLE_OAUTH_REDIRECT_URI: 'http://localhost:3333/oauth/google/callback' });
  globalThis.fetch = async (raw, init) => {
    try {
      const url = new URL(raw);
      assert.ok(!url.username && !url.password && !url.hash);
      if (url.origin === 'https://api.telegram.org') {
        assert.equal(init.method, 'POST');
        assert.equal(url.search, '');
        if (url.pathname === `/bot${botToken}/answerCallbackQuery`) return Response.json({ ok: true, result: true });
        assert.equal(url.pathname, `/bot${botToken}/sendMessage`);
        const payload = JSON.parse(init.body);
        assert.ok(actors.includes(Number(payload.chat_id)));
        replies.push(payload);
        return Response.json({ ok: true, result: { message_id: replies.length, chat: { id: Number(payload.chat_id), type: 'private' } } });
      }
      if (url.href === 'https://oauth2.googleapis.com/token') {
        calls.oauth++;
        assert.equal(init.method, 'POST');
        const grant = new URLSearchParams(init.body);
        assert.equal(grant.get('grant_type'), 'authorization_code');
        assert.equal(grant.get('code'), 'fixture-code');
        return Response.json({ access_token: calendarToken, refresh_token: 'fixture-refresh', expires_in: 3600,
          token_type: 'Bearer', scope: GOOGLE_SCOPES.join(' ') });
      }
      assert.equal(url.origin, 'https://www.googleapis.com');
      return calendarFixture(url, init);
    } catch (error) { fixtureFailure = error; throw error; }
  };

  const onboarding = configuredGoogleOnboarding(pool, key);
  const connection = await onboarding.begin(identity(organizer));
  assert.equal(connection.kind, 'authorize');
  const consent = await onboarding.complete({ state: new URL(connection.url).searchParams.get('state'), code: 'fixture-code' }, async () => true);
  await onboarding.confirm(identity(organizer), consent.confirmationCode);
  worker = import('../dist/src/worker.js').catch((error) => { workerFailure = error; });

  const opened = await send(organizer, `/meet-group 3 ${day} 09:00-10:30 30 ${title}`);
  pollId = /\/meet-group-status ([a-f0-9-]{36})/u.exec(opened.text)?.[1];
  tokens = [...opened.text.matchAll(/start=group_([A-Za-z0-9_-]{32})/gu)].map((match) => match[1]);
  assert.ok(pollId);
  assert.equal(tokens.length, guests.length);
  assert.equal(new Set(tokens).size, guests.length);
  assert.equal(bookButtons(opened).length, 0);
  assert.deepEqual(calls.availability, [{ start: starts[0], end: starts[3] }]);

  const status = `/meet-group-status ${pollId}`;
  const election = await guestView(guests[0], tokens[0], true);
  const multiVote = visibleButtons(election).find(({ callback_data }) => callback_data === `mgv:${tokens[0]}:1,2`);
  assert.ok(multiVote);
  assert.equal(parse(guests[0], { data: multiVote.callback_data, forwarded: true }), null);
  await send(guests[0], { data: multiVote.callback_data });
  const first = await readPoll();
  assert.deepEqual(first.availableBySlot, [1, 1, 0]);
  await send(guests[0], `/meet-group-vote ${tokens[0]} 1,2`);
  assert.equal((await readPoll()).version, first.version, 'Identical vote replay changed the version.');
  await guestView(stranger, tokens[0], false);
  const guestCounts = structuredClone(calls);
  await send(stranger, `/meet-group-vote ${tokens[0]} 2`);
  await send(guests[0], `/meet-group-vote ${tokens[1]} 2`);
  await send(organizer, `/meet-group-vote ${tokens[2]} 2`);
  assert.equal((await readPoll()).version, first.version, 'A borrowed, duplicate-actor, or owner link changed the poll.');
  assert.deepEqual(calls, guestCounts, 'Guest votes called Google.');

  await guestView(guests[1], tokens[1], true);
  await send(guests[1], `/meet-group-vote ${tokens[1]} 2,3`);
  assert.equal(bookButtons(await send(organizer, status)).length, 0, 'Booking was offered before all guests responded.');
  await send(guests[2], `/meet-group-vote ${tokens[2]} 2`);
  const unanimous = await readPoll();
  assert.equal(unanimous.replied, 3);
  assert.deepEqual(unanimous.availableBySlot, [1, 3, 1]);
  const overlap = await send(organizer, status);
  assert.match(overlap.text, /2\. .* · 3\/3/u);
  const staleApproval = readApproval(overlap, pollId, 2, unanimous.version);
  const beforeApprove = structuredClone(calls);
  assert.equal(parse(organizer, { ...staleApproval, forwarded: true }), null);
  await send(stranger, staleApproval);
  assert.equal((await readPoll()).version, unanimous.version);
  assert.deepEqual(calls, beforeApprove, 'A foreign approval contacted Google.');

  await send(guests[0], `/meet-group-vote ${tokens[0]} 1,2,3`);
  const revised = await readPoll();
  assert.ok(revised.version > unanimous.version);
  assert.deepEqual(revised.availableBySlot, [1, 3, 2]);
  await send(organizer, staleApproval);
  assert.equal((await readPoll()).version, revised.version);
  assert.deepEqual(calls, beforeApprove, 'A stale approval contacted Google.');
  assert.deepEqual((await store.view(identity(guests[0]), tokens[0])).choices, [0, 1, 2]);
  assert.deepEqual((await store.view(identity(guests[1]), tokens[1])).choices, [1, 2]);
  await send(guests[2], `/meet-group-vote ${tokens[2]} no`);
  const noOverlap = await readPoll();
  assert.equal(noOverlap.replied, 3);
  assert.deepEqual(noOverlap.availableBySlot, [1, 2, 2]);
  assert.equal(bookButtons(await send(organizer, status)).length, 0);
  await send(organizer, `/meet-group-book ${pollId} 2 ${noOverlap.version}`);
  assert.deepEqual(calls, beforeApprove, 'A non-unanimous text approval contacted Google.');
  await send(guests[2], `/meet-group-vote ${tokens[2]} 2`);
  const ready = await readPoll();
  const approval = readApproval(await send(organizer, status), pollId, 2, ready.version);
  assert.deepEqual(calls, beforeApprove);

  busy = true;
  await send(organizer, `/meet-group-book ${pollId} 2 ${ready.version}`);
  assert.equal((await readPoll()).state, 'open');
  assert.equal((await readPoll()).version, ready.version);
  assert.equal(calls.calendarWrites, 0);
  assert.deepEqual(calls.availability.at(-1), { start: starts[1], end: starts[2] });

  busy = false;
  const pending = await send(organizer, approval);
  const inFlight = await readPoll();
  assert.equal(inFlight.state, 'booking');
  assert.equal(inFlight.selectedSlot, 1);
  assert.ok(!pending.text.includes(privateCalendarUrl));
  assert.equal(calls.calendarWrites, 1);
  assert.ok(calls.exactReads > 0);
  await guestView(guests[0], tokens[0], true);

  observedRecord = { ...record, reminders: { useDefault: true } };
  const incompatible = await send(organizer, status);
  assert.equal((await readPoll()).state, 'booking');
  assert.ok(!incompatible.text.includes(privateCalendarUrl));
  observedRecord = record;
  const reconciled = await send(organizer, status);
  const booked = await readPoll();
  assert.equal(booked.state, 'booked');
  assert.equal(booked.selectedSlot, 1);
  assert.equal(booked.booking.id, record.id);
  assert.ok(reconciled.text.includes(privateCalendarUrl));
  for (const [index, guest] of guests.entries()) {
    const confirmation = await guestView(guest, tokens[index], true);
    assert.ok(confirmation.text.includes(`${day} 09:30–10:00`));
    assert.equal(visibleButtons(confirmation).length, 0);
  }
  await guestView(stranger, tokens[0], false);
  await send(organizer, approval);
  await send(organizer, `/meet-group-close ${pollId}`);
  assert.equal((await readPoll()).state, 'booked');
  assert.equal((await readPoll()).booking.id, record.id);
  assert.equal(calls.calendarWrites, 1);
  assert.equal(calls.oauth, 1);
  const beforeErasure = structuredClone(calls);
  const erasurePrompt = await send(guests[2], '/delete-my-data');
  const erasure = visibleButtons(erasurePrompt).find(({ callback_data }) => callback_data.startsWith('erase:'));
  assert.ok(erasure);
  assert.match((await send(guests[2], { data: erasure.callback_data })).text, /data was removed/u);
  assert.equal(await readPoll(), null);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM group_meeting_guests WHERE meeting_id = $1', [pollId])).rows[0].count, 0);
  assert.ok(!(await send(guests[0], `/start group_${tokens[0]}`)).text.includes(title));
  assert.deepEqual(calls, beforeErasure, 'Chat data erasure must leave the provider-owned hold untouched.');
  console.log(JSON.stringify({ realWorker: true, disposablePostgres: true, telegram: 'simulated', calendar: 'simulated',
    guestAccounts: guests.length, independentLinks: true, multipleChoices: true, unanimousSlot: 2, duplicateVoteIdempotent: true,
    foreignForwardedStaleApprovalsDenied: true, lateConflictStoppedBooking: true, lostWriteReconciled: true,
    wrongReminderPolicyBlockedReceipt: true, guestProviderReads: 0, privateFieldsExcluded: true,
    privateHoldWithoutAttendeesOrReminders: true, guestErasureRemovedPollAndLinks: true, ...calls, availability: calls.availability.length }));
} finally {
  try {
    if (worker) { process.emit('SIGTERM'); await worker; }
  } finally {
    globalThis.fetch = originalFetch;
    await pool.end();
  }
}
