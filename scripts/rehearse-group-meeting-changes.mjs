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
assert.ok(database?.protocol === 'postgresql:' && database.host === '127.0.0.1:55243'
  && database.username === 'qa_group_changes' && database.pathname === '/brain_group_changes'
  && database.password && !database.search && !database.hash, 'Use the dedicated group changes fixture database.');

const key = randomBytes(32);
const accountId = `group-change-fixture-${randomUUID()}`;
const organizer = 24701;
const guests = [24702, 24703, 24704];
const outsider = 24705;
const actors = [organizer, ...guests, outsider];
const identity = (sender) => ({ accountId, senderId: String(sender) });
const title = 'Synthetic group change';
const timezone = 'Asia/Almaty';
const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
const clock = localClock(timezone);
const instant = (time) => new Date(unambiguousLocalMinute(clock, `${day}T${time}`)).toISOString();
const ownerEmail = 'fixture-owner@example.invalid';
const consented = ['fixture-first@example.invalid', 'fixture-second@example.invalid'];
const optedOut = 'fixture-opted-out@example.invalid';
const calendarUrl = 'https://calendar.google.com/calendar/event?eid=group-change-fixture';
const calendarPath = '/calendar/v3/calendars/primary/events';
const calendarToken = 'group-change-fixture-access';
const botId = '88443';
const botToken = `${botId}:fixture`;
const pool = new pg.Pool({ connectionString: database.href });
const store = new GroupMeetingStore(pool, key);
const inbox = new Inbox(pool, key);
const originalFetch = globalThis.fetch;
const calls = { oauth: 0, availability: 0, calendarReads: 0, cancellationListings: 0, holds: 0, invitations: 0, moves: 0, cancellations: 0 };
const writes = () => [calls.holds, calls.invitations, calls.moves, calls.cancellations];
const replies = [];
let worker;
let workerFailure;
let fixtureFailure;
let sequence = 0;
let busy;
let record;
let visible;
let cancellationListActive = true;
let invitationMarker;

function verifyRestrictions(event) {
  assert.equal(event.id, record.id);
  assert.equal(event.visibility, 'private');
  assert.equal(event.guestsCanSeeOtherGuests, false);
  assert.equal(event.guestsCanInviteOthers, false);
  assert.equal(event.guestsCanModify, false);
  assert.deepEqual(event.reminders, { useDefault: false });
  assert.deepEqual(event.attendees.map(({ email }) => email).sort(), consented);
  assert.equal(event.extendedProperties.private.brAInOperation, record.id);
  assert.equal(event.extendedProperties.private.brAInGroupInvite, invitationMarker);
}

function calendarFixture(url, init) {
  const headers = new Headers(init.headers);
  assert.equal(headers.get('authorization'), `Bearer ${calendarToken}`);
  const { method = 'GET' } = init;
  const query = url.searchParams;
  if (url.pathname === calendarPath && method === 'GET') {
    if (query.has('privateExtendedProperty')) {
      calls.cancellationListings++;
      assert.equal(query.get('privateExtendedProperty'), `brAInOperation=${record.id}`);
      assert.equal(query.get('showDeleted'), 'false');
      return Response.json({ accessRole: 'owner', items: cancellationListActive ? [{ id: record.id }] : [] });
    }
    calls.availability++;
    assert.ok(!/summary|description|location/u.test(query.get('fields') ?? ''), 'Availability requested event details.');
    const items = [];
    if (record && Date.parse(record.start.dateTime) < Date.parse(query.get('timeMax'))
      && Date.parse(record.end.dateTime) > Date.parse(query.get('timeMin'))) {
      assert.match(query.get('fields') ?? '', /(?:id,etag|etag,id)/u);
      items.push({ id: record.id, start: record.start, end: record.end, status: 'confirmed', etag: record.etag });
    }
    if (busy) items.push(busy);
    return Response.json({ accessRole: 'owner', timeZone: timezone, items });
  }
  if (url.pathname === calendarPath && method === 'POST') {
    assert.equal(++calls.holds, 1);
    assert.equal(query.get('sendUpdates'), 'none');
    const body = JSON.parse(init.body);
    assert.equal(body.summary, title);
    assert.equal(body.visibility, 'private');
    assert.equal(body.attendees, undefined);
    assert.equal(body.extendedProperties.private.brAInOperation, body.id);
    assert.equal(Date.parse(body.start.dateTime), Date.parse(instant('09:30')));
    assert.equal(Date.parse(body.end.dateTime), Date.parse(instant('10:00')));
    record = { ...body, status: 'confirmed', etag: '"group-change-hold"', eventType: 'default', htmlLink: calendarUrl,
      organizer: { self: true, email: ownerEmail } };
    visible = record;
    return Response.json(record);
  }
  assert.ok(record);
  assert.equal(url.pathname, `${calendarPath}/${record.id}`);
  if (method === 'PATCH') {
    assert.equal(query.get('sendUpdates'), 'all');
    assert.equal(headers.get('if-match'), record.etag);
    const body = JSON.parse(init.body);
    const privateProperties = { ...record.extendedProperties.private, ...body.extendedProperties.private };
    if (body.attendees) {
      assert.equal(++calls.invitations, 1);
      assert.deepEqual(Object.keys(body).sort(), ['attendees', 'extendedProperties', 'guestsCanInviteOthers', 'guestsCanModify', 'guestsCanSeeOtherGuests']);
      invitationMarker = privateProperties.brAInGroupInvite;
      assert.match(invitationMarker, /^[a-f0-9]{64}$/u);
      record = { ...record, ...body, extendedProperties: { private: privateProperties }, etag: '"group-change-invited"' };
      verifyRestrictions(record);
      visible = record;
      return Response.json(record);
    }
    assert.ok(++calls.moves <= 2, 'Calendar received an extra move.');
    assert.deepEqual(Object.keys(body).sort(), ['end', 'extendedProperties', 'start']);
    assert.match(privateProperties.brAInGroupMove, /^[a-f0-9]{64}$/u);
    assert.notEqual(privateProperties.brAInGroupMove, record.extendedProperties.private.brAInGroupMove);
    const movedSlot = calls.moves === 1 ? ['09:45', '10:15'] : ['11:00', '11:30'];
    assert.equal(Date.parse(body.start.dateTime), Date.parse(instant(movedSlot[0])));
    assert.equal(Date.parse(body.end.dateTime), Date.parse(instant(movedSlot[1])));
    record = { ...record, ...body, extendedProperties: { private: privateProperties }, etag: `"group-change-moved-${calls.moves}"` };
    verifyRestrictions(record);
    if (calls.moves === 1) return new Response(null, { status: 503 });
    visible = record;
    return Response.json(record);
  }
  if (method === 'DELETE') {
    assert.equal(++calls.cancellations, 1, 'Calendar received a duplicate cancellation.');
    assert.equal(query.get('sendUpdates'), 'all');
    assert.equal(headers.get('if-match'), record.etag);
    assert.equal(init.body, undefined);
    return new Response(null, { status: 503 });
  }
  assert.equal(method, 'GET');
  calls.calendarReads++;
  return visible ? Response.json(visible) : new Response(null, { status: 404 });
}

function parse(sender, input) {
  const chat = { id: sender, type: 'private' };
  const from = { id: sender, language_code: 'en' };
  const update_id = ++sequence;
  const message = { chat, ...(input.forwarded ? { forward_origin: {} } : {}) };
  const raw = input.data ? { update_id, callback_query: { from, message, id: `fixture-group-change-${update_id}`, data: input.data } }
    : { update_id, message: { ...message, from, date: Math.floor(Date.now() / 1000), text: typeof input === 'string' ? input : input.text } };
  return parseTelegramUpdate(raw, accountId, botId);
}

async function send(sender, input) {
  const event = parse(sender, input);
  assert.ok(event);
  const before = replies.length;
  await inbox.enqueue(event);
  for (let remaining = 200; remaining > 0; remaining--) {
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

function button(reply, prefix) {
  const choices = (reply.reply_markup?.inline_keyboard.flat() ?? []).filter(({ callback_data }) => callback_data.startsWith(prefix));
  assert.equal(choices.length, 1);
  assert.ok(Buffer.byteLength(choices[0].callback_data) <= 64);
  return { data: choices[0].callback_data };
}

try {
  const migration = await pool.query(`SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'group_meetings' AND column_name = 'sealed_calendar_change' AND data_type = 'bytea'`);
  assert.equal(migration.rowCount, 1, 'The disposable database is missing migration 043.');
  for (const name of Object.keys(process.env)) {
    if (/^(?:GOOGLE_|GEMINI_|GITHUB_|NOTION_|TELEGRAM_)/u.test(name)) delete process.env[name];
  }
  Object.assign(process.env, { DATABASE_URL: database.href, INBOX_ENCRYPTION_KEY: key.toString('base64'),
    TELEGRAM_BOT_TOKEN: botToken, TELEGRAM_ACCOUNT_ID: accountId, TELEGRAM_ACTIVE_USER_IDS: String(organizer),
    TELEGRAM_BOT_USERNAME: 'FixtureGroupChangeBot', GOOGLE_OAUTH_CLIENT_ID: 'fixture-client', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-secret',
    GOOGLE_OAUTH_REDIRECT_URI: 'http://localhost:3333/oauth/google/callback' });
  globalThis.fetch = async (raw, init) => {
    try {
      const url = new URL(raw);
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
  const pollId = /\/meet-group-status ([a-f0-9-]{36})/u.exec(opened.text)?.[1];
  const tokens = [...opened.text.matchAll(/start=group_([A-Za-z0-9_-]{32})/gu)].map((match) => match[1]);
  assert.ok(pollId);
  assert.equal(new Set(tokens).size, guests.length);
  for (const [index, guest] of guests.entries()) await send(guest, `/meet-group-vote ${tokens[index]} 2`);
  const booked = await send(organizer, button(await send(organizer, `/meet-group-status ${pollId}`), `mgb:${pollId}:2:`));
  assert.ok(booked.text.includes(calendarUrl));
  const read = () => store.readInvitation(identity(organizer), pollId);
  const createdId = (await read()).proposal.booking.id;
  for (const [index, address] of [...consented, optedOut].entries()) await send(guests[index], `/meet-group-email ${tokens[index]} ${address}`);
  await send(guests[2], `/meet-group-withdraw ${tokens[2]}`);
  const invite = await send(organizer, `/meet-group-invite ${pollId}`);
  await send(organizer, button(invite, `mgi:${pollId}:`));
  assert.equal((await read()).attempt.stage, 'verified');
  assert.deepEqual((await read()).attempt.recipients.toSorted(), consented);
  assert.deepEqual(writes(), [1, 1, 0, 0]);

  const statusCommand = `/meet-group-change ${pollId}`;
  const moveCommand = (time) => `/meet-group-move ${pollId} ${day} ${time}`;
  const changeButton = (reply) => button(reply, `mgc:${pollId}:`);
  const change = async () => (await read()).proposal.calendarChange;
  const guestSnapshot = async (start, end, pending, cancelled = false) => {
    const before = structuredClone(calls);
    for (const [index, guest] of guests.entries()) {
      const view = await store.view(identity(guest), tokens[index]);
      assert.equal(Boolean(view.changePending), pending);
      assert.equal(Boolean(view.calendarCancelled), cancelled);
      assert.equal(view.invitationStatus, index === 2 ? 'closed' : 'recorded');
      if (view.currentSlot && !cancelled) {
        assert.equal(Date.parse(view.currentSlot.start), Date.parse(instant(start)));
        assert.equal(Date.parse(view.currentSlot.end), Date.parse(instant(end)));
      }
      const reply = await send(guest, `/start group_${tokens[index]}`);
      assert.ok(reply.text.includes(title));
      if (cancelled) {
        assert.match(reply.text, /The organizer cancelled this meeting\./u);
        assert.ok(!reply.text.includes(`${day} ${start}–${end}`));
      } else {
        assert.ok(reply.text.includes(`${day} ${start}–${end}`));
        if (pending) assert.match(reply.text, /The time below is the last verified time\./u);
        else if (start !== '09:30') assert.match(reply.text, /The organizer moved this meeting\./u);
      }
      for (const privateValue of [pollId, createdId, calendarUrl, ownerEmail, ...consented, optedOut, ...tokens.filter((own) => own !== tokens[index])]) {
        assert.ok(!JSON.stringify(reply).includes(privateValue), 'Guest response disclosed a private meeting-change detail.');
      }
    }
    assert.deepEqual(calls, before, 'Guest status caused a Calendar call.');
  };

  const oldPreview = changeButton(await send(organizer, moveCommand('10:15')));
  const firstPreview = await send(organizer, moveCommand('09:45'));
  assert.ok(firstPreview.text.includes(title) && firstPreview.text.includes(`${day} 09:30–10:00`) && firstPreview.text.includes(`${day} 09:45–10:15`));
  const firstApproval = changeButton(firstPreview);
  assert.notEqual(firstApproval.data, oldPreview.data);
  assert.equal((await change()).attempt.stage, 'preview');
  assert.deepEqual(writes(), [1, 1, 0, 0]);
  const beforeDenied = structuredClone(calls);
  assert.equal(parse(organizer, { ...firstApproval, forwarded: true }), null);
  await send(outsider, firstApproval);
  await send(organizer, oldPreview);
  assert.deepEqual(calls, beforeDenied, 'A foreign, forwarded, or stale approval accessed Calendar.');

  busy = { id: 'synthetic-concurrent-calendar-event', start: { dateTime: instant('10:03') }, end: { dateTime: instant('10:12') }, status: 'confirmed' };
  assert.match((await send(organizer, firstApproval)).text, /busy|conflict/u);
  assert.deepEqual(writes(), [1, 1, 0, 0]);
  assert.ok((await change())?.attempt?.stage !== 'dispatching');
  busy = undefined;
  const beforeProviderEdit = changeButton(await send(organizer, moveCommand('09:45')));
  record = { ...record, etag: '"group-change-edited-by-provider"' };
  visible = record;
  await send(organizer, beforeProviderEdit);
  assert.deepEqual(writes(), [1, 1, 0, 0]);

  const approveMove = changeButton(await send(organizer, moveCommand('09:45')));
  const pendingMove = await send(organizer, approveMove);
  assert.match(pendingMove.text, /^The group change is awaiting Calendar verification\./u);
  assert.ok(pendingMove.text.includes(statusCommand));
  assert.equal((await change()).attempt.stage, 'dispatching');
  assert.deepEqual(writes(), [1, 1, 1, 0]);
  await guestSnapshot('09:30', '10:00', true);
  visible = { ...record, guestsCanSeeOtherGuests: true };
  await send(organizer, statusCommand);
  assert.equal((await change()).attempt.stage, 'dispatching');
  visible = { ...record, end: { ...record.end, dateTime: instant('10:30') } };
  await send(organizer, statusCommand);
  assert.equal((await change()).attempt.stage, 'dispatching');
  visible = record;
  assert.match((await send(organizer, statusCommand)).text, /^Group meeting moved in Google Calendar/u);
  assert.equal((await change()).attempt.stage, 'verified');
  assert.equal(Date.parse((await change()).current.start), Date.parse(instant('09:45')));
  await guestSnapshot('09:45', '10:15', false);
  const beforeReplay = structuredClone(calls);
  await send(organizer, approveMove);
  assert.deepEqual(calls, beforeReplay);

  const approveSecond = changeButton(await send(organizer, moveCommand('11:00')));
  await send(organizer, approveSecond);
  assert.equal((await change()).attempt.stage, 'verified');
  assert.equal(Date.parse((await change()).current.start), Date.parse(instant('11:00')));
  assert.equal((await read()).proposal.booking.id, createdId);
  verifyRestrictions(record);
  await guestSnapshot('11:00', '11:30', false);

  const cancelPreview = await send(organizer, `/meet-group-cancel ${pollId}`);
  assert.ok(cancelPreview.text.includes(title) && cancelPreview.text.includes(`${day} 11:00–11:30`));
  const approveCancel = changeButton(cancelPreview);
  assert.deepEqual(writes(), [1, 1, 2, 0]);
  assert.equal(parse(organizer, { ...approveCancel, forwarded: true }), null);
  await send(organizer, approveCancel);
  assert.equal((await change()).attempt.stage, 'dispatching');
  assert.deepEqual(writes(), [1, 1, 2, 1]);
  await guestSnapshot('11:00', '11:30', true);
  visible = undefined;
  await send(organizer, statusCommand);
  assert.equal((await change()).attempt.stage, 'dispatching', 'A single 404 must not prove cancellation.');
  cancellationListActive = false;
  assert.match((await send(organizer, statusCommand)).text, /^Group meeting cancelled in Google Calendar/u);
  assert.deepEqual((await change()).current, { cancelled: true });
  assert.equal((await change()).attempt.stage, 'verified');
  assert.equal(calls.cancellationListings, 2);
  await guestSnapshot('11:00', '11:30', false, true);
  const beforeCancelReplay = structuredClone(calls);
  await send(organizer, approveCancel);
  assert.deepEqual(calls, beforeCancelReplay);
  assert.deepEqual(writes(), [1, 1, 2, 1]);
  assert.equal(calls.oauth, 1);

  console.log(JSON.stringify({ realWorker: true, disposablePostgres: true, verifiedMigration043: true, telegram: 'simulated', calendar: 'simulated',
    guests: guests.length, invitedGuests: consented.length, sameCalendarHoldAndGuestSet: true, staleForeignAndForwardedDenied: true,
    lateBusyAndProviderEditBlocked: true, lostMoveAndCancellationReconciled: true, verifiedReplayReadOnly: true,
    privateGuestStatus: true, authenticatedCancellationProof: true, ...calls }));
} finally {
  try {
    if (worker) { process.emit('SIGTERM'); await worker; }
  } finally {
    globalThis.fetch = originalFetch;
    await pool.end();
  }
}
