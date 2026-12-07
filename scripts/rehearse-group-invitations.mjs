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
assert.ok(database?.protocol === 'postgresql:' && database.host === '127.0.0.1:55242'
  && database.username === 'qa_group_invites' && database.pathname === '/brain_group_invites'
  && database.password && !database.search && !database.hash, 'Use the dedicated group invitation fixture database.');

const key = randomBytes(32);
const accountId = `group-invitation-fixture-${randomUUID()}`;
const organizer = 24601;
const guests = [24602, 24603, 24604];
const outsider = 24605;
const actors = [organizer, ...guests, outsider];
const identity = (sender) => ({ accountId, senderId: String(sender) });
const title = 'Synthetic group invitation';
const timezone = 'Asia/Almaty';
const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
const clock = localClock(timezone);
const instant = (time) => new Date(unambiguousLocalMinute(clock, `${day}T${time}`)).toISOString();
const ownerEmail = 'fixture-owner@example.invalid';
const firstEmail = 'fixture-first@example.invalid';
const changedEmail = 'fixture-changed@example.invalid';
const secondEmail = 'fixture-second@example.invalid';
const withdrawnEmail = 'fixture-withdrawn@example.invalid';
const consentedEmails = [changedEmail, secondEmail].sort();
const calendarUrl = 'https://calendar.google.com/calendar/event?eid=group-invitation-fixture';
const calendarPath = '/calendar/v3/calendars/primary/events';
const calendarToken = 'group-invitation-fixture-access';
const holdEtag = '"group-invitation-fixture-hold"';
const botId = '88342';
const botToken = `${botId}:fixture`;
const pool = new pg.Pool({ connectionString: database.href });
const store = new GroupMeetingStore(pool, key);
const inbox = new Inbox(pool, key);
const originalFetch = globalThis.fetch;
const calls = { oauth: 0, availability: 0, calendarReads: 0, calendarHolds: 0, invitations: 0 };
const replies = [];
let worker;
let workerFailure;
let fixtureFailure;
let sequence = 0;
let hold;
let invited;
let visible;

function calendarFixture(url, init) {
  assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${calendarToken}`);
  const { method = 'GET' } = init;
  if (url.pathname === calendarPath && method === 'GET') {
    calls.availability++;
    assert.ok(!/summary|description|location/u.test(url.searchParams.get('fields') ?? ''), 'Availability requested event details.');
    return Response.json({ accessRole: 'owner', timeZone: timezone, items: [] });
  }
  if (url.pathname === calendarPath && method === 'POST') {
    assert.equal(++calls.calendarHolds, 1);
    assert.equal(url.searchParams.get('sendUpdates'), 'none');
    const body = JSON.parse(init.body);
    assert.equal(body.summary, title);
    assert.equal(body.visibility, 'private');
    assert.equal(body.attendees, undefined);
    assert.equal(body.extendedProperties.private.brAInOperation, body.id);
    assert.deepEqual(body.reminders, { useDefault: false });
    assert.equal(Date.parse(body.start.dateTime), Date.parse(instant('09:30')));
    assert.equal(Date.parse(body.end.dateTime), Date.parse(instant('10:00')));
    hold = { ...body, status: 'confirmed', etag: holdEtag, eventType: 'default', htmlLink: calendarUrl,
      organizer: { self: true, email: ownerEmail } };
    visible = hold;
    return Response.json(hold);
  }
  assert.ok(hold);
  assert.equal(url.pathname, `${calendarPath}/${hold.id}`);
  if (method === 'PATCH') {
    assert.equal(++calls.invitations, 1, 'Calendar received a second invitation write.');
    assert.equal(url.searchParams.get('sendUpdates'), 'all');
    assert.equal(new Headers(init.headers).get('if-match'), holdEtag);
    const body = JSON.parse(init.body);
    assert.deepEqual(body.attendees.map(({ email }) => email).sort(), consentedEmails);
    assert.ok(body.attendees.every((attendee) => Object.keys(attendee).join() === 'email'));
    assert.equal(body.guestsCanInviteOthers, false);
    assert.equal(body.guestsCanModify, false);
    assert.equal(body.guestsCanSeeOtherGuests, false);
    assert.deepEqual(Object.keys(body).sort(), ['attendees', 'extendedProperties', 'guestsCanInviteOthers', 'guestsCanModify', 'guestsCanSeeOtherGuests']);
    const privateProperties = { ...hold.extendedProperties.private, ...body.extendedProperties.private };
    assert.equal(privateProperties.brAInOperation, hold.id);
    assert.match(privateProperties.brAInGroupInvite, /^[a-f0-9]{64}$/u);
    invited = { ...hold, ...body, extendedProperties: { private: privateProperties }, etag: '"group-invitation-fixture-invited"' };
    // Keep the old record visible until the test explicitly advances provider readback.
    return new Response(null, { status: 503 });
  }
  assert.equal(method, 'GET');
  calls.calendarReads++;
  return Response.json(visible);
}

function parse(sender, input) {
  const chat = { id: sender, type: 'private' };
  const from = { id: sender, language_code: 'en' };
  const update_id = ++sequence;
  const message = { chat, ...(input.forwarded ? { forward_origin: {} } : {}) };
  const raw = input.data ? { update_id, callback_query: { from, message, id: `fixture-invite-${update_id}`, data: input.data } }
    : { update_id, message: { ...message, from, date: Math.floor(Date.now() / 1000), text: typeof input === 'string' ? input : input.text } };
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

function button(reply, prefix) {
  const choices = (reply.reply_markup?.inline_keyboard.flat() ?? []).filter(({ callback_data }) => callback_data.startsWith(prefix));
  assert.equal(choices.length, 1);
  return { data: choices[0].callback_data };
}

function verifyPreview(reply, recipients, excluded) {
  assert.ok(reply.text.includes(title) && reply.text.includes(`${day} 09:30–10:00`));
  for (const recipient of recipients) assert.ok(reply.text.includes(recipient));
  for (const address of excluded) assert.ok(!reply.text.includes(address));
  assert.equal(reply.link_preview_options?.is_disabled, true);
}

try {
  for (const name of Object.keys(process.env)) {
    if (/^(?:GOOGLE_|GEMINI_|GITHUB_|NOTION_|TELEGRAM_)/u.test(name)) delete process.env[name];
  }
  Object.assign(process.env, { DATABASE_URL: database.href, INBOX_ENCRYPTION_KEY: key.toString('base64'),
    TELEGRAM_BOT_TOKEN: botToken, TELEGRAM_ACCOUNT_ID: accountId, TELEGRAM_ACTIVE_USER_IDS: String(organizer),
    TELEGRAM_BOT_USERNAME: 'FixtureGroupInvitationBot', GOOGLE_OAUTH_CLIENT_ID: 'fixture-client', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-secret',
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
  assert.equal((await store.get(identity(organizer), pollId)).state, 'booked');
  const command = `/meet-group-invite ${pollId}`;
  const readInvitation = () => store.readInvitation(identity(organizer), pollId);
  const guestStatuses = () => Promise.all(guests.map(async (guest, index) => (await store.view(identity(guest), tokens[index])).invitationStatus));

  const beforeConsent = structuredClone(calls);
  await send(organizer, command);
  await send(outsider, `/meet-group-email ${tokens[0]} ${withdrawnEmail}`);
  await send(guests[0], { text: `/meet-group-email ${tokens[0]} ${withdrawnEmail}`, forwarded: true });
  assert.deepEqual((await readInvitation()).recipients, []);
  for (const [index, address] of [firstEmail, secondEmail, withdrawnEmail].entries()) {
    await send(guests[index], `/meet-group-email ${tokens[index]} ${address}`);
  }
  assert.deepEqual(await guestStatuses(), ['consented', 'consented', 'consented']);
  assert.deepEqual(calls, beforeConsent, 'Guest email consent or an empty preview accessed Google.');

  const oldPreview = await send(organizer, command);
  verifyPreview(oldPreview, [firstEmail, secondEmail, withdrawnEmail], [changedEmail, ownerEmail]);
  const staleApproval = button(oldPreview, `mgi:${pollId}:`);
  assert.equal((await readInvitation()).attempt.stage, 'preview');
  const beforeDenied = structuredClone(calls);
  assert.equal(parse(organizer, { ...staleApproval, forwarded: true }), null);
  await send(outsider, staleApproval);
  await send(guests[0], `/meet-group-email ${tokens[0]} ${changedEmail}`);
  await send(guests[2], `/meet-group-withdraw ${tokens[2]}`);
  assert.match((await send(organizer, staleApproval)).text, /^The approval has changed or expired\./u);
  assert.deepEqual(calls, beforeDenied, 'A foreign or obsolete invitation confirmation accessed Google.');
  assert.deepEqual((await readInvitation()).recipients.sort(), consentedEmails);
  assert.deepEqual(await guestStatuses(), ['consented', 'consented', undefined]);

  const preview = await send(organizer, command);
  verifyPreview(preview, consentedEmails, [firstEmail, withdrawnEmail, ownerEmail]);
  const approve = button(preview, `mgi:${pollId}:`);
  assert.notEqual(approve.data, staleApproval.data);
  assert.ok(Buffer.byteLength(approve.data) <= 64);
  assert.match((await send(organizer, approve)).text, /^Calendar has not verified the invitation yet\./u);
  assert.equal(calls.invitations, 1);
  assert.equal((await readInvitation()).attempt.stage, 'dispatching');
  assert.deepEqual(await guestStatuses(), ['dispatching', 'dispatching', 'closed']);
  await send(guests[0], `/meet-group-withdraw ${tokens[0]}`);
  assert.deepEqual((await readInvitation()).attempt.recipients.sort(), consentedEmails);

  visible = { ...invited, guestsCanSeeOtherGuests: true };
  assert.match((await send(organizer, command)).text, /^Calendar has not verified the invitation yet\./u);
  assert.equal((await readInvitation()).attempt.stage, 'dispatching');
  visible = { ...invited, attendees: [...invited.attendees, { email: withdrawnEmail }] };
  assert.match((await send(organizer, command)).text, /^Calendar has not verified the invitation yet\./u);
  assert.equal((await readInvitation()).attempt.stage, 'dispatching');
  visible = invited;
  assert.match((await send(organizer, command)).text, /^Google Calendar recorded these invitations/u);
  assert.equal((await readInvitation()).attempt.stage, 'verified');
  assert.deepEqual(await guestStatuses(), ['recorded', 'recorded', 'closed']);
  assert.equal(calls.invitations, 1);

  const beforeViews = structuredClone(calls);
  for (const [index, guest] of guests.entries()) {
    const reply = await send(guest, `/start group_${tokens[index]}`);
    assert.ok(reply.text.includes(title) && reply.text.includes(`${day} 09:30–10:00`));
    assert.match(reply.text, index === 2 ? /The Calendar invitation round is closed\./u : /Google Calendar recorded your invitation\./u);
    const hidden = [pollId, hold.id, calendarUrl, ownerEmail, firstEmail, withdrawnEmail,
      ...(index !== 0 ? [changedEmail] : []), ...(index !== 1 ? [secondEmail] : []), ...tokens.filter((token) => token !== tokens[index])];
    for (const value of hidden) assert.ok(!JSON.stringify(reply).includes(value), 'Guest response disclosed an unrelated invitation detail.');
  }
  await send(organizer, approve);
  await send(organizer, command);
  assert.deepEqual(calls, beforeViews, 'A guest view or verified replay accessed Google.');
  assert.equal(calls.oauth, 1);
  console.log(JSON.stringify({ realWorker: true, disposablePostgres: true, telegram: 'simulated', calendar: 'simulated',
    guestAccounts: guests.length, consentingRecipients: consentedEmails.length, optedOutRecipientExcluded: true, consentChangeInvalidatedApproval: true,
    foreignForwardedStaleApprovalsDenied: true, hiddenGuestsVerified: true, lostResponseReconciled: true,
    wrongPrivacyAndRecipientReadbackRejected: true, verifiedReplayReadOnly: true, guestViewsPrivateAndReadOnly: true, ...calls }));
} finally {
  try {
    if (worker) { process.emit('SIGTERM'); await worker; }
  } finally {
    globalThis.fetch = originalFetch;
    await pool.end();
  }
}
