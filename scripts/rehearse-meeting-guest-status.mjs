import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { configuredGoogleOnboarding, GOOGLE_SCOPES } from '../dist/src/google-oauth.js';
import { Inbox } from '../dist/src/inbox.js';
import { MeetingCoordinationStore } from '../dist/src/meeting-coordination-store.js';
import { parseTelegramUpdate } from '../dist/src/telegram.js';

const database = URL.parse(process.env.BRAIN_TEST_DATABASE_URL ?? '');
assert.ok(database?.protocol === 'postgresql:' && database.host === '127.0.0.1:55239'
  && database.username === 'qa_guest_status' && database.pathname === '/brain_guest_status'
  && database.password && !database.search && !database.hash, 'Use the dedicated local guest-status fixture database.');

const key = randomBytes(32);
const accountId = `meeting-guest-status-fixture-${randomUUID()}`;
const organizerId = 2201;
const guestId = 2202;
const strangerId = 2203;
const organizer = { accountId, senderId: String(organizerId) };
const title = 'Synthetic meeting guest status';
const timezone = 'Asia/Almaty';
const guestEmail = 'fixture-guest@example.invalid';
const organizerEmail = 'fixture-owner@example.invalid';
const calendarPath = '/calendar/v3/calendars/primary/events';
const calendarToken = 'fixture-guest-status-access-token';
const botId = '88223';
const botToken = `${botId}:fixture`;
const replies = [];
const calls = { availabilityReads: 0, exactReads: 0, holds: 0, invitations: 0, moves: 0, cancellations: 0 };
const pool = new pg.Pool({ connectionString: database.href });
const store = new MeetingCoordinationStore(pool, key);
const inbox = new Inbox(pool, key);
const originalFetch = globalThis.fetch;
let worker;
let workerFailure;
let fixtureFailure;
let sequence = 0;
let original;
let invited;
let moved;
let cancelled;
let visible;

function calendarFixture(url, init) {
  assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${calendarToken}`);
  const { method = 'GET' } = init;
  if (url.pathname === calendarPath && method === 'GET') {
    calls.availabilityReads++;
    const fields = url.searchParams.get('fields');
    assert.ok(fields && !/summary|description|location/u.test(fields));
    const min = Date.parse(url.searchParams.get('timeMin'));
    const max = Date.parse(url.searchParams.get('timeMax'));
    assert.ok(Number.isFinite(min) && max > min);
    const items = visible?.status === 'confirmed' && Date.parse(visible.start.dateTime) < max && Date.parse(visible.end.dateTime) > min
      ? [visible].map(({ id, status, start, end, etag }) => ({ id, status, start, end, ...(fields.includes('items(id,etag,') && { etag }) })) : [];
    return Response.json({ accessRole: 'owner', timeZone: timezone, items });
  }
  if (url.pathname === calendarPath && method === 'POST') {
    calls.holds++;
    assert.equal(calls.holds, 1);
    assert.equal(url.searchParams.get('sendUpdates'), 'none');
    const payload = JSON.parse(init.body);
    assert.equal(payload.visibility, 'private');
    assert.equal(payload.summary, title);
    assert.equal(payload.attendees, undefined);
    assert.equal(payload.extendedProperties.private.brAInOperation, payload.id);
    original = { ...payload, etag: '"guest-status-hold"', status: 'confirmed', eventType: 'default',
      organizer: { self: true, email: organizerEmail }, htmlLink: 'https://calendar.google.com/calendar/event?eid=private-fixture-ref' };
    visible = original;
    return Response.json(original);
  }
  assert.ok(original);
  assert.equal(url.pathname, `${calendarPath}/${original.id}`);
  if (method === 'GET') {
    calls.exactReads++;
    return Response.json(visible);
  }
  assert.equal(url.searchParams.get('sendUpdates'), 'all');
  const etag = new Headers(init.headers).get('if-match');
  if (method === 'PATCH') {
    const payload = JSON.parse(init.body);
    const isMove = Object.hasOwn(payload, 'start');
    const previous = isMove ? invited : original;
    assert.equal(etag, previous.etag);
    const extendedProperties = { private: { ...previous.extendedProperties.private, ...payload.extendedProperties.private } };
    if (isMove) {
      calls.moves++;
      assert.equal(calls.moves, 1);
      assert.deepEqual(Object.keys(payload).sort(), ['end', 'extendedProperties', 'start']);
      assert.ok(extendedProperties.private.brAInMeetingMove);
      moved = { ...previous, ...payload, etag: '"guest-status-move"', extendedProperties };
    } else {
      calls.invitations++;
      assert.equal(calls.invitations, 1);
      assert.deepEqual(payload.attendees, [{ email: guestEmail }]);
      invited = { ...previous, ...payload, etag: '"guest-status-invite"', extendedProperties };
    }
  } else {
    assert.equal(method, 'DELETE');
    calls.cancellations++;
    assert.equal(calls.cancellations, 1);
    assert.equal(etag, moved.etag);
    cancelled = { id: original.id, status: 'cancelled' };
  }
  // The exact record still shows the previous revision until the test releases the accepted write.
  return new Response(null, { status: 503 });
}

async function send(sender, input) {
  const chat = { id: sender, type: 'private' };
  const from = { id: sender, language_code: 'en' };
  const update_id = ++sequence;
  const raw = typeof input === 'string' ? { update_id, message: { from, chat, date: Math.floor(Date.now() / 1000), text: input } }
    : { update_id, callback_query: { from, message: { chat }, id: `fixture-${update_id}`, data: input.data } };
  const event = parseTelegramUpdate(raw, accountId, botId);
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

const buttons = (reply) => reply.reply_markup?.inline_keyboard.flat() ?? [];
function click(reply, prefix) {
  const choice = buttons(reply).find(({ callback_data }) => callback_data.startsWith(prefix));
  assert.ok(choice, `Missing fixture button ${prefix} in the response: ${reply.text}`);
  return { data: choice.callback_data };
}

async function guestStatus(sender, command, proposalId, stage, time, absent) {
  const before = { ...calls };
  const readVersion = async () => (await pool.query('SELECT xmin::text FROM meeting_coordination WHERE id = $1', [proposalId])).rows[0]?.xmin;
  const version = await readVersion();
  assert.ok(version);
  const reply = await send(sender, command);
  assert.deepEqual(calls, before, 'A guest read accessed Google Calendar');
  assert.equal(await readVersion(), version, 'A guest read mutated the proposal');
  assert.equal(buttons(reply).length, 0);
  assert.match(reply.text, stage);
  if (sender === guestId) assert.ok(reply.text.startsWith(`${title}\n`));
  else assert.ok(!reply.text.includes(title));
  for (const hidden of [guestEmail, organizerEmail, proposalId, original.id, 'private-fixture-ref', absent].filter(Boolean)) {
    assert.ok(!reply.text.includes(hidden), 'Guest response disclosed a private or unverified fixture value');
  }
  if (time) assert.ok(reply.text.includes(time), `Guest status is missing verified interval ${time}`);
  return reply;
}

async function reconcile(proposalId, expected, writeCounter) {
  const reads = calls.exactReads;
  const before = { ...calls };
  assert.match((await send(organizerId, `/meet-status ${proposalId}`)).text, expected);
  assert.ok(calls.exactReads > reads, 'The organizer status must reread the exact Calendar record');
  assert.deepEqual({ ...calls, exactReads: reads }, before, 'Reconciliation performed more than an independent Calendar read');
  assert.equal(calls[writeCounter], 1);
}

try {
  for (const name of Object.keys(process.env)) {
    if (/^(?:GOOGLE_|GEMINI_|GITHUB_|NOTION_|TELEGRAM_)/u.test(name)) delete process.env[name];
  }
  Object.assign(process.env, { DATABASE_URL: database.href, INBOX_ENCRYPTION_KEY: key.toString('base64'),
    TELEGRAM_BOT_TOKEN: botToken, TELEGRAM_ACCOUNT_ID: accountId, TELEGRAM_ACTIVE_USER_IDS: String(organizerId),
    TELEGRAM_BOT_USERNAME: 'FixtureMeetingBot', GOOGLE_OAUTH_CLIENT_ID: 'fixture-client', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-secret',
    GOOGLE_OAUTH_REDIRECT_URI: 'http://localhost:3333/oauth/google/callback' });
  globalThis.fetch = async (raw, init) => {
    try {
      const url = new URL(raw);
      assert.ok(!url.username && !url.password && !url.hash);
      if (url.origin === 'https://api.telegram.org') {
        assert.equal(init.method, 'POST');
        assert.equal(url.search, '');
        const payload = JSON.parse(init.body);
        if (url.pathname === `/bot${botToken}/answerCallbackQuery`) return Response.json({ ok: true, result: true });
        assert.equal(url.pathname, `/bot${botToken}/sendMessage`);
        assert.ok([organizerId, guestId, strangerId].includes(Number(payload.chat_id)));
        replies.push(payload);
        return Response.json({ ok: true, result: { message_id: replies.length, chat: { id: Number(payload.chat_id), type: 'private' } } });
      }
      if (url.href === 'https://oauth2.googleapis.com/token') {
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
  const link = await onboarding.begin(organizer);
  assert.equal(link.kind, 'authorize');
  const consent = await onboarding.complete({ state: new URL(link.url).searchParams.get('state'), code: 'fixture-code' }, async () => true);
  await onboarding.confirm(organizer, consent.confirmationCode);
  worker = import('../dist/src/worker.js').catch((error) => { workerFailure = error; });

  const day = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
  const oldSlot = `${day} 09:30–10:00 ${timezone}`;
  const newSlot = `${day} 09:45–10:15 ${timezone}`;
  const proposal = await send(organizerId, `/meet ${day} 09:00-11:00 30 ${title}`);
  const token = /start=slot_([A-Za-z0-9_-]{32})/u.exec(proposal.text)?.[1];
  const proposalId = /\/meet-status ([a-f0-9-]{36})/u.exec(proposal.text)?.[1];
  assert.ok(token && proposalId);
  const open = `/start slot_${token}`;
  const options = await send(guestId, open);
  assert.match(options.text, /Choose one time/u);
  assert.match((await send(guestId, click(options, `mv:${token}:2`))).text, /selected time was recorded/u);
  assert.match((await send(strangerId, `/slot-email ${token} wrong-guest@example.invalid`)).text, /unavailable/u);
  assert.match((await send(guestId, `/slot-email ${token} ${guestEmail}`)).text, /address is available/u);
  assert.match((await send(organizerId, `/meet-book ${proposalId}`)).text, /Reserved on your Google Calendar/u);
  assert.deepEqual([calls.holds, calls.invitations, calls.moves, calls.cancellations], [1, 0, 0, 0]);
  await guestStatus(guestId, open, proposalId, /The organizer reserved this time\./u, oldSlot);
  await guestStatus(strangerId, open, proposalId, /unavailable/u);
  await guestStatus(organizerId, open, proposalId, /unavailable/u);

  const invite = click(await send(organizerId, `/meet-invite ${proposalId}`), 'mi:');
  assert.equal(calls.invitations, 0);
  assert.match((await send(organizerId, invite)).text, /awaiting verification/u);
  assert.equal(calls.invitations, 1);
  await guestStatus(guestId, `/slot-view ${token}`, proposalId, /The Google Calendar invitation is awaiting verification\./u, oldSlot);
  visible = invited;
  await reconcile(proposalId, /Calendar recorded the invitation/u, 'invitations');
  await guestStatus(guestId, open, proposalId, /Google Calendar recorded the invitation\./u, oldSlot);
  assert.match((await send(organizerId, invite)).text, /Calendar recorded the invitation/u);

  const move = click(await send(organizerId, `/meet-move ${proposalId} ${day} 09:45`), 'mc:');
  assert.equal(calls.moves, 0);
  assert.match((await send(organizerId, move)).text, /awaiting verification/u);
  assert.equal(calls.moves, 1);
  await guestStatus(guestId, open, proposalId, /The Google Calendar change is awaiting verification\./u, oldSlot, '09:45');
  visible = moved;
  await reconcile(proposalId, /Moved on Google Calendar/u, 'moves');
  const newTime = await guestStatus(guestId, open, proposalId, /Google Calendar recorded the new time\./u, newSlot, '09:30');
  assert.doesNotMatch(newTime.text, /you accepted|you chose/iu);
  assert.match((await send(organizerId, move)).text, /Moved on Google Calendar/u);
  assert.equal(moved.id, original.id);
  assert.deepEqual(moved.attendees, invited.attendees);

  const cancel = click(await send(organizerId, `/meet-cancel ${proposalId}`), 'mc:');
  assert.equal(calls.cancellations, 0);
  assert.match((await send(organizerId, cancel)).text, /awaiting verification/u);
  assert.equal(calls.cancellations, 1);
  await guestStatus(guestId, open, proposalId, /The Google Calendar change is awaiting verification\./u, newSlot);
  visible = cancelled;
  await reconcile(proposalId, /Cancelled on Google Calendar/u, 'cancellations');
  await guestStatus(guestId, open, proposalId, /The meeting was cancelled in Google Calendar\./u);
  await guestStatus(strangerId, open, proposalId, /unavailable/u);
  assert.match((await send(organizerId, cancel)).text, /Cancelled on Google Calendar/u);
  assert.deepEqual([calls.holds, calls.invitations, calls.moves, calls.cancellations], [1, 1, 1, 1]);
  const final = await store.get(organizer, proposalId);
  assert.deepEqual(final.meetingChange.current, { cancelled: true });
  assert.equal(final.booking.id, original.id);
  console.log(JSON.stringify({ realWorker: true, disposablePostgres: true, Telegram: 'simulated', GoogleCalendar: 'simulated',
    originalGuestLinkSurvivedLifecycle: true, privateFieldsExcluded: true, guestProviderReads: 0, guestBusinessWrites: 0,
    allowedGuestOnly: true, organizerReadOnlyReconciliation: true, unverifiedMoveKeptLastTime: true,
    verifiedMoveKeptEventAndAttendee: true, ...calls }));
} finally {
  try {
    if (worker) { process.emit('SIGTERM'); await worker; }
  } finally {
    globalThis.fetch = originalFetch;
    await pool.end();
  }
}
