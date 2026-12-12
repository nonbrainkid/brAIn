import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { bookingExecutionReminderLeadMs } from '../dist/src/event-booking-execution-state.js';
import { bookingSlot, EventBookingStore } from '../dist/src/event-booking-store.js';
import { EventSourcingStore } from '../dist/src/event-sourcing-store.js';
import { configuredGoogleOnboarding, GOOGLE_SCOPES } from '../dist/src/google-oauth.js';
import { Inbox } from '../dist/src/inbox.js';
import { parseTelegramUpdate } from '../dist/src/telegram.js';
import { makeBookingRemindersDue } from './rehearse-event-reminder-queue.mjs';
import { openSupplierLiveCalendar } from './supplier-live-calendar.mjs';

const database = new URL(process.env.BRAIN_TEST_DATABASE_URL ?? '');
assert.equal(database.protocol, 'postgresql:');
assert.equal(database.host, '127.0.0.1:55226', 'Use the disposable event-status fixture.');
assert.equal(database.username, 'qa_event');
assert.equal(database.pathname, '/brain_event');
assert.equal(database.search + database.hash, '');

const key = randomBytes(32);
const accountId = `event-status-fixture-${randomUUID()}`;
const identity = (senderId) => ({ accountId, senderId });
const owner = identity('7601');
const outsider = identity('7602');
const supplierOne = identity('7611');
const supplierTwo = identity('7612');
const participants = [owner, outsider, supplierOne, supplierTwo];
const pool = new pg.Pool({ connectionString: database.href });
const inbox = new Inbox(pool, key);
const briefs = new EventSourcingStore(pool, key);
const bookings = new EventBookingStore(pool, key);
const liveCalendarEnabled = process.env.BRAIN_LIVE_SUPPLIER_CALENDAR === 'authorized-primary-fixture';
const title = liveCalendarEnabled ? `brAIn QA supplier ${randomUUID()}` : 'Synthetic Expo event status rehearsal';
const deliverables = '30 edited event photos';
const privateVenue = 'Fixture venue details for the selected supplier only';
const telegramPath = '/bot99318:fixture';
const calendarPath = '/calendar/v3/calendars/primary/events';
const outbound = [];
const calendarCalls = [];
let calendarRecord;
let hideCalendarReadBack = true;
let sequence = 0;
let worker;
let workerFailure;
let scheduler;
let schedulerFailure;
let schedulerFinished = false;
let revokeGoogleOnCalendarRead;
let fixtureFailure;
let live = null;
let evidence;
let expectedIssueAlert;
let issueAlertRequests = 0;
const originalFetch = globalThis.fetch;

const callbackButtons = (reply) => reply.reply_markup?.inline_keyboard.flat() ?? [];
function button(reply, prefix, label) {
  const match = callbackButtons(reply).find(({ callback_data, text }) => callback_data.startsWith(prefix) && (!label || text.includes(label)));
  assert.ok(match, `Missing ${prefix} fixture button in: ${reply.text}`);
  assert.ok(Buffer.byteLength(match.callback_data) <= 64);
  return { data: match.callback_data };
}

const dateAt = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const calendarDayAfter = (day) => new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);
const clockMinutes = (clock) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));
function terms(price, expiryDay = dateAt(5)) {
  const coverageMinutes = live ? clockMinutes(live.endClock) - clockMinutes(live.startClock) : 120;
  return `${price} | 8000 | ${coverageMinutes} | matches | included | included | ${expiryDay} 18:00 | ${deliverables} | 48h cancellation`;
}

function telegramUpdate(who, input) {
  const id = Number(who.senderId);
  const chat = { id, type: 'private' };
  const from = { id };
  const forwarded = input.forwarded ? { forward_origin: { type: 'user' } } : {};
  const update = input.data
    ? { callback_query: { from, message: { chat, ...forwarded }, id: `fixture-${sequence}`, data: input.data } }
    : { message: { from, chat, date: Math.floor(Date.now() / 1000), text: typeof input === 'string' ? input : input.text, ...forwarded } };
  return parseTelegramUpdate({ update_id: ++sequence, ...update }, accountId, '99318');
}

async function send(who, input) {
  const event = telegramUpdate(who, input);
  assert.ok(event);
  const before = outbound.length;
  await inbox.enqueue(event);
  const attempts = live ? 300 : 100;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (workerFailure) throw workerFailure;
    if (fixtureFailure) throw fixtureFailure;
    const { rows: [job] } = await pool.query(`
      SELECT sealed_event IS NULL AS complete, attempts, reply_accepted_at
      FROM ingress_inbox WHERE account_id = $1 AND event_id = $2
    `, [accountId, event.eventId]);
    if (job?.complete) {
      assert.equal(job.attempts, 1);
      assert.ok(job.reply_accepted_at);
      const replies = outbound.slice(before).filter((message) => String(message.chat_id) === who.senderId);
      assert.equal(replies.length, 1, `Unexpected replies to fixture command: ${input.data ?? input.text ?? String(input)}`);
      return replies[0];
    }
    await delay(100);
  }
  assert.fail(`Worker did not complete Telegram update ${event.eventId}`);
}

async function connectSupplier(briefId, lead, supplier) {
  const invitation = await send(owner, `/event-contact ${briefId} ${lead.id} 3`);
  const token = /\/supplier-view ([A-Za-z0-9_-]{32})/u.exec(invitation.text)?.[1];
  const contactId = /\/event-supplier ([a-f0-9-]{36})/u.exec(invitation.text)?.[1];
  assert.ok(token && contactId, invitation.text);
  const consent = await send(supplier, `/start supplier_${token}`);
  const [optIn] = callbackButtons(consent);
  assert.ok(optIn, consent.text);
  const joined = await send(supplier, { data: optIn.callback_data });
  const code = joined.text.split('\n').find((line) => /^[A-F0-9]{8}$/u.test(line));
  assert.ok(code, joined.text);
  assert.match((await send(owner, `/event-bind ${contactId} ${code}`)).text, /Supplier account connected/u);
  const preview = await send(owner, `/event-send-request ${contactId}`);
  const beforeDispatch = outbound.length;
  await send(owner, button(preview, 'ss:'));
  const supplierMessages = outbound.slice(beforeDispatch).filter((message) => String(message.chat_id) === supplier.senderId);
  assert.equal(supplierMessages.length, 1);
  assert.ok(supplierMessages[0].text.includes(deliverables));
  return { contactId, token, code, supplier };
}

async function reportQuote(contact, revision, price, privateReply) {
  assert.match((await send(contact.supplier, `/supplier-reply ${contact.token} ${privateReply}`)).text, /reply was recorded/u);
  const reply = await send(owner, `/event-quote-reply ${contact.contactId} ${revision} | ${terms(price)}`);
  const id = /\/event-quote-source [a-f0-9-]{36} ([a-f0-9-]{36})/u.exec(reply.text)?.[1];
  assert.ok(id, reply.text);
  return id;
}

async function reportStructuredQuote(briefId, contact, price, expiryDay, budgetEdit) {
  const firstReply = `QUOTE KZT | ${terms(70000, expiryDay)}`;
  const finalReply = `QUOTE KZT | ${terms(price, expiryDay)}`;
  const word = /\/event-quote-source [a-f0-9-]{36} ([a-f0-9-]{36})/u;
  async function review(who, request) {
    const rows = await businessVersions(briefId);
    const calls = calendarCalls.length;
    const messages = outbound.length;
    const reply = await send(who, request);
    assert.deepEqual(await businessVersions(briefId), rows, 'Reviewing or rejecting a quote must not write event rows.');
    assert.equal(calendarCalls.length, calls, 'Quote review must not access Calendar.');
    assert.equal(outbound.length, messages + 1, 'Quote review must not message a supplier.');
    return reply;
  }

  assert.match((await send(contact.supplier, `/supplier-reply ${contact.token} ${firstReply}`)).text, /reply was recorded/u);
  const olderPreview = await review(owner, `/event-quote-reply ${contact.contactId} 1`);
  assert.match(olderPreview.text, /70[\s,]000/u);
  const stale = button(olderPreview, 'eq:');
  const hidden = await review(outsider, stale);
  assert.equal(callbackButtons(hidden).length, 0);
  assert.doesNotMatch(hidden.text, /70[\s,]000|QUOTE KZT/u);
  assert.equal(telegramUpdate(owner, { ...stale, forwarded: true }), null, 'A forwarded confirmation must not reach the worker.');

  assert.match((await send(contact.supplier, `/supplier-reply ${contact.token} ${finalReply}`)).text, /reply was recorded/u);
  const rejected = await review(owner, stale);
  assert.equal(callbackButtons(rejected).length, 0);
  assert.doesNotMatch(rejected.text, word);

  const contactStatus = await review(owner, `/event-supplier ${contact.contactId}`);
  assert.ok(contactStatus.text.split('\n').includes(`/event-quote-reply ${contact.contactId} 2`), contactStatus.text);
  const beforeEdit = await review(owner, `/event-quote-reply ${contact.contactId} 2`);
  const priorBudget = button(beforeEdit, 'eq:');
  assert.match((await send(owner, budgetEdit)).text, /Event brief updated/u);
  assert.doesNotMatch((await review(owner, priorBudget)).text, word);

  const preview = await review(owner, `/event-quote-reply ${contact.contactId} 2`);
  assert.match(preview.text, /71[\s,]000[.,]25/u);
  assert.match(preview.text, /8[\s,]000/u);
  for (const detail of [expiryDay, deliverables, '48h cancellation']) assert.ok(preview.text.includes(detail), preview.text);
  assert.equal((await briefs.get(owner, briefId)).quotes?.length ?? 0, 0);

  const approval = button(preview, 'eq:');
  const beforeSave = { calls: calendarCalls.length, messages: outbound.length };
  const saved = await send(owner, approval);
  const quoteId = word.exec(saved.text)?.[1];
  assert.ok(quoteId, saved.text);
  assert.equal(calendarCalls.length, beforeSave.calls, 'Saving a reviewed quote must not access Calendar.');
  assert.equal(outbound.length, beforeSave.messages + 1, 'Saving a reviewed quote must not message a supplier.');
  const repeated = await review(owner, approval);
  assert.equal(word.exec(repeated.text)?.[1], quoteId);

  const [quote, ...extraQuotes] = (await briefs.get(owner, briefId)).quotes;
  assert.equal(extraQuotes.length, 0);
  assert.equal(quote.id, quoteId);
  assert.equal(quote.amountMinor, 7100025);
  assert.equal(quote.depositMinor, 800000);
  assert.equal(quote.coverageMinutes, live ? clockMinutes(live.endClock) - clockMinutes(live.startClock) : 120);
  assert.equal(quote.expiresAt, `${expiryDay}T13:00:00.000Z`);
  assert.equal(quote.scope, 'matches');
  assert.equal(quote.taxes, 'included');
  assert.equal(quote.travel, 'included');
  assert.equal(quote.deliverables, deliverables);
  assert.equal(quote.cancellation, '48h cancellation');
  assert.equal(quote.evidenceKind, 'supplier-reply');
  assert.deepEqual(quote.supplierReply, { contactId: contact.contactId, revision: 2 });
  assert.equal(quote.evidence, undefined, 'The original should remain in the contact history.');
  const source = await review(owner, `/event-quote-source ${briefId} ${quoteId}`);
  assert.ok(source.text.includes(finalReply), source.text);
  return { quoteId, finalReply };
}

// Row versions expose incidental business writes without reading the encrypted payloads.
async function businessVersions(briefId) {
  return (await pool.query(`
    SELECT 'brief' AS kind, id::text, xmin::text FROM event_sourcing_briefs WHERE id = $1
    UNION ALL SELECT 'contact', id::text, xmin::text FROM event_supplier_contacts WHERE brief_id = $1
    UNION ALL SELECT 'booking', id::text, xmin::text FROM event_bookings WHERE brief_id = $1
    UNION ALL SELECT 'receipt', receipt.booking_id::text, receipt.xmin::text
      FROM event_booking_owner_receipts AS receipt JOIN event_bookings ON event_bookings.id = receipt.booking_id
      WHERE event_bookings.brief_id = $1
    UNION ALL SELECT 'alert-preference', preference.booking_id::text, preference.xmin::text
      FROM event_booking_issue_alert_preferences AS preference JOIN event_bookings ON event_bookings.id = preference.booking_id
      WHERE event_bookings.brief_id = $1
    UNION ALL SELECT 'alert', alert.issue_id::text, alert.xmin::text
      FROM event_booking_issue_alerts AS alert JOIN event_bookings ON event_bookings.id = alert.booking_id
      WHERE event_bookings.brief_id = $1
    ORDER BY 1, 2
  `, [briefId])).rows;
}

async function noDispatch(who, input) {
  const previousCalendarCalls = calendarCalls.length;
  const previousMessages = outbound.length;
  const reply = await send(who, input);
  assert.equal(calendarCalls.length, previousCalendarCalls, 'This action must not access Calendar.');
  assert.equal(outbound.length, previousMessages + 1, 'This action must only reply to its requester.');
  return reply;
}

async function eventRead(briefId, who = owner, input = `/event-status ${briefId}`) {
  const versions = await businessVersions(briefId);
  const reply = await noDispatch(who, input);
  assert.deepEqual(await businessVersions(briefId), versions, 'This action must not alter event rows.');
  return reply;
}

async function status(briefId, who = owner, input = `/event-status ${briefId}`) {
  return (await eventRead(briefId, who, input)).text;
}

async function databaseTime() {
  const { rows: [row] } = await pool.query('SELECT clock_timestamp() AS observed_at');
  return row.observed_at.getTime();
}

async function schedulerPass(after) {
  for (let attempt = 0; attempt < 450; attempt++) {
    if (fixtureFailure) throw fixtureFailure;
    if (workerFailure) throw workerFailure;
    if (schedulerFailure) throw schedulerFailure;
    assert.equal(schedulerFinished, false, 'The reminder scheduler exited before its next pass.');
    const { rows: [heartbeat] } = await pool.query(`
      SELECT observed_at, loop_errors FROM pilot_heartbeats
      WHERE account_id = $1 AND component = 'reminders'
    `, [accountId]);
    const observedAt = heartbeat?.observed_at.getTime();
    if (observedAt > after()) {
      assert.equal(heartbeat.loop_errors, 0);
      return observedAt;
    }
    await delay(100);
  }
  assert.fail('The reminder scheduler did not complete the expected pass.');
}

async function checkBookingReminderScheduler({ briefId, bookingId, runId, preparation, privateVenue, onboarding }) {
  const optIn = async (planId) => {
    assert.match((await noDispatch(owner, `/event-run-remind ${bookingId} ${planId} on`)).text, /Reminder enabled/u);
    assert.match((await noDispatch(supplierTwo, `/supplier-run-remind ${bookingId} ${planId} on`)).text, /Reminder enabled/u);
    const { execution: { active } } = await bookings.get(owner, bookingId);
    for (const [role, deadline] of [['owner', active.prepDue], ['supplier', active.deliveryDue]]) {
      const reminder = active.reminders[role];
      assert.equal(reminder.state, 'pending');
      assert.equal(Date.parse(reminder.scheduledAt), Date.parse(deadline) - bookingExecutionReminderLeadMs);
    }
  };
  const due = (planId, roles) => makeBookingRemindersDue({
    pool, key, accountId, ownerId: owner.senderId, supplierId: supplierTwo.senderId, briefId, bookingId, planId, roles,
  });

  await optIn(runId);
  await due(runId, ['owner', 'supplier']);
  const firstMessage = outbound.length;
  const firstRead = calendarCalls.length;
  scheduler = import('../dist/src/telegram-reminders.js').catch((error) => { schedulerFailure = error; })
    .finally(() => { schedulerFinished = true; });
  const firstPass = await schedulerPass(() => 0);
  assert.deepEqual(calendarCalls.slice(firstRead), ['GET', 'GET']);
  const messages = outbound.slice(firstMessage);
  assert.equal(messages.length, 2);
  const reminders = (await bookings.get(owner, bookingId)).execution.active.reminders;
  const receipts = [[owner, 'owner', 'Event preparation deadline', '/event-ready'],
    [supplierTwo, 'supplier', 'Event delivery deadline', '/supplier-delivered']];
  for (const [who, role, label, command] of receipts) {
    const index = messages.findIndex(({ chat_id }) => String(chat_id) === who.senderId);
    assert.ok(index >= 0, `Missing scheduler reminder for ${role}.`);
    assert.ok(messages[index].text.startsWith(label));
    assert.ok(messages[index].text.endsWith(`\n${command} ${bookingId}`));
    assert.ok(!messages[index].text.includes(privateVenue));
    assert.equal(reminders[role].state, 'sent');
    assert.equal(reminders[role].messageId, 6000 + firstMessage + index + 1);
  }
  assert.notEqual(reminders.owner.messageId, reminders.supplier.messageId);
  const secondPass = await schedulerPass(() => firstPass);
  assert.equal(outbound.length, firstMessage + 2, 'The next scheduler pass must not resend either reminder.');
  assert.equal(calendarCalls.length, firstRead + 2);

  // A revised plan restarts consent, even when the booked slot is unchanged.
  const revised = await noDispatch(owner, `/event-run-plan ${bookingId} | ${preparation} | ${dateAt(8)} 19:00 | ${privateVenue}`);
  await noDispatch(owner, button(revised, 'be:s:'));
  const revisionId = (await bookings.get(owner, bookingId)).execution.proposal.id;
  assert.notEqual(revisionId, runId);
  const supplierReview = await eventRead(briefId, supplierTwo, `/supplier-run ${bookingId} ${revisionId}`);
  await noDispatch(supplierTwo, button(supplierReview, 'be:a:'));
  assert.equal((await bookings.get(owner, bookingId)).execution.active.reminders, undefined);
  await optIn(revisionId);
  await noDispatch(owner, `/event-ready ${bookingId}`);
  const organizerRun = await eventRead(briefId, owner, `/event-run ${bookingId}`);
  assert.match(organizerRun.text, /Your reminder · stopped after milestone completion/u);
  assert.ok(!organizerRun.text.includes(`/event-run-remind ${bookingId} ${revisionId}`));

  let revokedAt;
  revokeGoogleOnCalendarRead = async () => {
    assert.equal(await onboarding.disconnect(owner), true);
    revokedAt = await databaseTime();
  };
  const beforeRevokedRead = calendarCalls.length;
  const beforeRevokedMessage = outbound.length;
  await due(revisionId, ['supplier']);
  await schedulerPass(() => revokedAt === undefined ? Infinity : Math.max(secondPass, revokedAt - 1));
  assert.equal(await onboarding.get(owner), null);
  assert.deepEqual(calendarCalls.slice(beforeRevokedRead), ['GET'], 'Only the supplier reminder should attempt Calendar verification.');
  assert.equal(outbound.length, beforeRevokedMessage, 'A binding revoked during Calendar verification must withhold Telegram dispatch.');
  const afterRevocation = (await bookings.get(owner, bookingId)).execution.active.reminders;
  assert.notEqual(afterRevocation.supplier.state, 'sent');
  assert.equal(afterRevocation.supplier.messageId, undefined);

  return { actualTelegramReminderProcess: true, exactCalendarReads: true, reminders30MinutesBeforeDeadlines: true,
    roleScopedReceipts: 2, noDuplicateAcrossSchedulerPasses: true, revisedPlanRequiresNewConsent: true,
    completedMilestoneSuppressed: true, revokedGoogleReadWithheld: true, fixtureQueueAdvanced: true };
}

try {
  live = liveCalendarEnabled ? await openSupplierLiveCalendar(title) : null;
  for (const name of Object.keys(process.env)) {
    if (/^(?:GOOGLE_|NOTION_|GEMINI_|TELEGRAM_)/u.test(name)) delete process.env[name];
  }
  Object.assign(process.env, {
    DATABASE_URL: database.href, INBOX_ENCRYPTION_KEY: key.toString('base64'),
    TELEGRAM_BOT_TOKEN: '99318:fixture', TELEGRAM_ACCOUNT_ID: accountId,
    TELEGRAM_ACTIVE_USER_IDS: `${owner.senderId},${outsider.senderId}`, TELEGRAM_WORKSPACES_JSON: '{}',
    GOOGLE_OAUTH_CLIENT_ID: 'synthetic-event-client', GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic-event-secret',
    GOOGLE_OAUTH_REDIRECT_URI: 'https://fixture.invalid/oauth/google/callback',
  });

  globalThis.fetch = async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? 'GET';
    try {
      if (url.href === 'https://oauth2.googleapis.com/token' && method === 'POST') {
        const fields = new URLSearchParams(init.body);
        assert.equal(fields.get('code'), 'event-fixture-code');
        assert.equal(fields.get('client_id'), 'synthetic-event-client');
        return Response.json({ access_token: 'synthetic-event-access', refresh_token: 'synthetic-event-refresh',
          expires_in: 3600, token_type: 'Bearer', scope: GOOGLE_SCOPES.join(' ') });
      }
      if (url.origin === 'https://www.googleapis.com') {
        assert.equal(new Headers(init.headers).get('authorization'), 'Bearer synthetic-event-access');
        calendarCalls.push(method);
        if (live) return await live.dispatch(input, init);
        if (url.pathname === calendarPath && method === 'GET') {
          assert.equal(url.searchParams.get('singleEvents'), 'true');
          return Response.json({ accessRole: 'owner', timeZone: 'Asia/Almaty', items: [] });
        }
        if (url.pathname === calendarPath && method === 'POST') {
          assert.equal(calendarRecord, undefined, 'Only one Calendar write may be attempted.');
          assert.equal(url.searchParams.get('sendUpdates'), 'none');
          const event = JSON.parse(init.body);
          assert.equal(event.summary, title);
          assert.equal(event.visibility, 'private');
          assert.equal(event.attendees, undefined);
          assert.equal(event.extendedProperties.private.brAInOperation, event.id);
          calendarRecord = { ...event, status: 'confirmed', organizer: { self: true }, etag: '"event-status-etag"',
            htmlLink: 'https://calendar.google.com/calendar/event?eid=synthetic-event-status' };
          return Response.json(calendarRecord);
        }
        assert.equal(method, 'GET');
        assert.equal(url.pathname, `${calendarPath}/${calendarRecord?.id}`);
        const revoke = revokeGoogleOnCalendarRead;
        if (revoke) {
          revokeGoogleOnCalendarRead = undefined;
          await revoke();
        }
        return hideCalendarReadBack ? new Response(null, { status: 404 }) : Response.json(calendarRecord);
      }
      if (url.origin === 'https://api.telegram.org' && method === 'POST') {
        if (url.pathname === `${telegramPath}/answerCallbackQuery`) return Response.json({ ok: true, result: true });
        assert.equal(url.pathname, `${telegramPath}/sendMessage`);
        const message = JSON.parse(init.body);
        const chat = String(message.chat_id);
        assert.ok(participants.some(({ senderId }) => senderId === chat));
        if (expectedIssueAlert?.(message.text)) {
          assert.equal(chat, owner.senderId);
          if (++issueAlertRequests === 1) {
            return Response.json({ ok: false, error_code: 429, description: 'Fixture rate limit', parameters: { retry_after: 1 } }, { status: 429 });
          }
        }
        outbound.push(message);
        return Response.json({ ok: true, result: { message_id: 6000 + outbound.length, chat: { id: Number(chat), type: 'private' } } });
      }
      throw new Error(`Unexpected fixture request: ${method} ${url.origin}${url.pathname}`);
    } catch (error) {
      fixtureFailure = error;
      throw error;
    }
  };

  worker = import('../dist/src/worker.js').catch((error) => { workerFailure = error; });
  const eventDay = live?.day ?? dateAt(7);
  const coverage = live ? `${live.startClock}-${live.endClock}` : '18:00-20:00';
  const schedule = `${eventDay} ${coverage} ${dateAt(3)} 18:00`;
  const briefFields = `| Almaty | ${title} | ${deliverables}`;
  const created = await send(owner, `/event-brief ${schedule} 85000 ${briefFields}`);
  const briefId = /\/event-find ([a-f0-9-]{36})/u.exec(created.text)?.[1];
  assert.ok(briefId, created.text);
  const firstName = 'Synthetic Aperture Studio';
  const secondName = 'Synthetic Viewfinder Studio';
  await send(owner, `/event-link ${briefId} | ${firstName} | https://fixture.invalid/aperture`);
  await send(owner, `/event-link ${briefId} | ${secondName} | https://fixture.invalid/viewfinder`);
  assert.ok((await send(owner, `/event-show ${briefId}`)).text.includes(`/event-status ${briefId}`));
  const shortlist = await briefs.get(owner, briefId);
  assert.deepEqual(shortlist.leads.map(({ sourceUrl }) => sourceUrl).sort(),
    ['https://fixture.invalid/aperture', 'https://fixture.invalid/viewfinder']);
  const first = await connectSupplier(briefId, shortlist.leads.find(({ name }) => name === firstName), supplierOne);
  const second = await connectSupplier(briefId, shortlist.leads.find(({ name }) => name === secondName), supplierTwo);

  const secondReply = 'Private fixture evidence. Viewfinder quoted 79000 KZT.';
  const revisedReply = 'Private fixture evidence. Aperture revised the total to 74000 KZT.';
  const { quoteId: firstQuote, finalReply: firstReply } = await reportStructuredQuote(briefId, first, '71000.25', dateAt(5),
    `/event-edit ${briefId} ${schedule} 84000 ${briefFields}`);
  const secondQuote = await reportQuote(second, 1, 79000, secondReply);
  const comparison = await status(briefId, owner, `/event-quotes ${briefId}`);
  for (const expected of [firstName, secondName, `/event-quote-source ${briefId} ${firstQuote}`, `/event-quote-source ${briefId} ${secondQuote}`]) {
    assert.ok(comparison.includes(expected), comparison);
  }
  assert.match(comparison, /71[\s,]000[.,]25/u);
  assert.match(comparison, /79[\s,]000/u);
  const currentStatus = await eventRead(briefId);
  const current = currentStatus.text;
  for (const expected of [firstName, secondName, `/event-supplier ${first.contactId}`, `/event-supplier ${second.contactId}`,
    `/event-quotes ${briefId}`]) assert.ok(current.includes(expected), current);
  assert.equal((current.match(/Current quote/gu) ?? []).length, 2, current);
  for (const secret of [first.token, second.token, first.code, second.code, firstReply, secondReply]) assert.ok(!current.includes(secret));
  const reviewButtons = callbackButtons(currentStatus).filter(({ callback_data }) => callback_data.startsWith('evr:'));
  assert.equal(reviewButtons.length, 2, current);
  const firstReview = button(currentStatus, 'evr:', firstName);
  const secondReview = button(currentStatus, 'evr:', secondName);
  assert.notEqual(firstReview.data, secondReview.data);

  const connect = await send(owner, '/google');
  const authorization = new URL(connect.text.split('\n').at(-1));
  const onboarding = configuredGoogleOnboarding(pool, key);
  const grant = await onboarding.complete({ state: authorization.searchParams.get('state'), code: 'event-fixture-code' },
    (who) => who.provider === 'telegram' && who.accountId === accountId && who.senderId === owner.senderId);
  assert.equal(grant.kind, 'fresh');
  await send(owner, { data: `gc:${grant.confirmationCode}` });

  const hiddenReview = await eventRead(briefId, outsider, firstReview);
  assert.equal(callbackButtons(hiddenReview).length, 0);
  for (const secret of [title, firstName, firstQuote, first.contactId]) assert.ok(!hiddenReview.text.includes(secret));
  assert.equal(telegramUpdate(owner, { ...firstReview, forwarded: true }), null, 'A forwarded booking review must not reach the worker.');
  const firstPreview = await noDispatch(owner, firstReview);
  assert.ok(firstPreview.text.includes(firstName));
  assert.match(firstPreview.text, /71[\s,]000[.,]25/u);
  assert.ok(!firstPreview.text.includes(secondName));
  const firstApproval = button(firstPreview, 'bo:');
  const firstBookingId = firstApproval.data.slice(3);
  const firstBooking = await bookings.get(owner, firstBookingId);
  assert.equal(firstBooking.state, 'preview');
  assert.equal(firstBooking.quoteId, firstQuote);
  assert.equal(firstBooking.contactId, first.contactId);
  assert.deepEqual(button(await eventRead(briefId, owner, firstReview), 'bo:'), firstApproval);

  const otherDraft = await eventRead(briefId, owner, secondReview);
  assert.equal(callbackButtons(otherDraft).filter(({ callback_data }) => callback_data.startsWith('bo:')).length, 0);
  assert.equal((await bookings.get(owner, firstBookingId)).quoteId, firstQuote);
  assert.match((await noDispatch(owner, `/event-book-stop ${firstBookingId}`)).text, /Booking proposal withdrawn/u);

  const oversizedStart = outbound.length;
  const oversized = await send(owner, `/event-counter ${first.contactId} ${firstQuote} 86000`);
  assert.match(oversized.text, /exceeds the approved budget/u);
  assert.equal(callbackButtons(oversized).length, 0);
  assert.ok(outbound.slice(oversizedStart).every(({ chat_id }) => String(chat_id) === owner.senderId));
  const counterStart = outbound.length;
  const counter = await send(owner, `/event-counter ${first.contactId} ${firstQuote} 69000`);
  assert.ok(outbound.slice(counterStart).every(({ chat_id }) => String(chat_id) === owner.senderId));
  await send(owner, button(counter, 'ss:'));
  const counterDeliveries = outbound.slice(counterStart).filter(({ chat_id }) => String(chat_id) === supplierOne.senderId);
  assert.equal(counterDeliveries.length, 1);
  assert.match(counterDeliveries[0].text, /69[\s,]000/u);
  const beforeRevision = await eventRead(briefId);
  assert.match(beforeRevision.text, /Counteroffer · Accepted by Telegram/u);
  const oldReplyReview = button(beforeRevision, 'evr:', firstName);

  await send(supplierOne, `/supplier-reply ${first.token} ${revisedReply}`);
  const staleReply = await eventRead(briefId, owner, oldReplyReview);
  assert.match(staleReply.text, /This review is no longer current|Review the current supplier reply/u);
  assert.equal(callbackButtons(staleReply).filter(({ callback_data }) => callback_data.startsWith('bo:')).length, 0);
  const revisedStatus = await eventRead(briefId);
  const resumed = revisedStatus.text;
  assert.match(resumed, /New reply needs quote review/u);
  const revisedComparison = await status(briefId, owner, `/event-quotes ${briefId}`);
  assert.match(revisedComparison, /New supplier reply needs review/u);
  assert.equal((revisedComparison.match(/Scope and terms comparable/gu) ?? []).length, 1, revisedComparison);
  assert.equal((resumed.match(/Current quote/gu) ?? []).length, 1, resumed);
  assert.ok(!resumed.includes(revisedReply));
  assert.equal(callbackButtons(revisedStatus).filter(({ callback_data }) => callback_data.startsWith('evr:')).length, 1);
  const priorBriefReview = button(revisedStatus, 'evr:', secondName);
  await send(owner, '/whoami');
  const menu = await send(owner, '/events');
  const reopen = button(menu, `es:${briefId}`);
  assert.equal(await status(briefId, owner, reopen), resumed);
  assert.equal(callbackButtons(await send(owner, `/event-book ${first.contactId} ${firstQuote}`)).length, 0);
  const forbidden = await status(briefId, outsider);
  for (const secret of [title, firstName, secondName, first.contactId, second.contactId, firstQuote, secondQuote]) {
    assert.ok(!forbidden.includes(secret));
  }

  assert.match((await send(owner, `/event-edit ${briefId} ${schedule} 83000 ${briefFields}`)).text, /Event brief updated/u);
  const staleBrief = await eventRead(briefId, owner, priorBriefReview);
  assert.match(staleBrief.text, /This review is no longer current/u);
  assert.ok(staleBrief.text.includes(`/event-status ${briefId}`));
  assert.equal(callbackButtons(staleBrief).filter(({ callback_data }) => callback_data.startsWith('bo:')).length, 0);
  const currentReview = button(await eventRead(briefId), 'evr:', secondName);
  const preview = await noDispatch(owner, currentReview);
  assert.ok(preview.text.includes(secondName));
  assert.match(preview.text, /79[\s,]000/u);
  assert.ok(!preview.text.includes(firstName) && !preview.text.includes(privateVenue));
  const approval = button(preview, 'bo:');
  const bookingId = approval.data.slice(3);
  const selectedBooking = await bookings.get(owner, bookingId);
  assert.equal(selectedBooking.state, 'preview');
  assert.equal(selectedBooking.quoteId, secondQuote);
  assert.equal(selectedBooking.contactId, second.contactId);
  assert.deepEqual(button(await eventRead(briefId, owner, currentReview), 'bo:'), approval);
  const previousMessages = outbound.length;
  const beforeSupplierAgreement = calendarCalls.length;
  await send(owner, approval);
  const offers = outbound.slice(previousMessages).filter((message) => String(message.chat_id) !== owner.senderId);
  assert.equal(offers.length, 1);
  const [offer] = offers;
  assert.equal(String(offer.chat_id), supplierTwo.senderId);
  assert.ok(offer.text.includes(secondName) && !offer.text.includes(firstName) && !offer.text.includes(privateVenue));
  const review = await noDispatch(supplierTwo, button(offer, 'bv:'));
  assert.equal(calendarCalls.length, beforeSupplierAgreement, 'Calendar is only checked after the supplier accepts.');
  await send(supplierTwo, button(review, 'ba:'));
  assert.equal((await bookings.get(owner, bookingId)).state, 'confirmed');
  assert.equal((await bookings.get(owner, bookingId)).calendarState, 'writing');
  const pending = await status(briefId);
  assert.match(pending, /Supplier booking confirmed · Calendar verification pending/u);
  assert.ok(pending.includes(`/event-booking ${bookingId}`));
  assert.ok(!pending.includes(`/event-run ${bookingId}`));
  assert.ok(!pending.includes(privateVenue));
  const acceptedReviewReplay = await eventRead(briefId, owner, currentReview);
  assert.ok(acceptedReviewReplay.text.includes(`/event-booking ${bookingId}`));
  assert.equal(callbackButtons(acceptedReviewReplay).length, 0);
  assert.equal((await bookings.get(owner, bookingId)).calendarState, 'writing');

  hideCalendarReadBack = false;
  await live?.revealCreated();
  await send(owner, `/event-booking ${bookingId}`);
  const verified = await status(briefId);
  assert.match(verified, /Supplier booking confirmed · Google Calendar verified/u);
  assert.ok(verified.includes(`/event-run ${bookingId}`));
  const verifiedBooking = await bookings.get(owner, bookingId);
  const providerRecord = live ? await live.verifyCreated() : calendarRecord;
  assert.equal(verifiedBooking.calendar.id, providerRecord.id);
  assert.equal(calendarCalls.filter((method) => method === 'POST').length, 1);

  if (live) {
    assert.equal(Date.parse(verifiedBooking.start), Date.parse(providerRecord.start));
    assert.equal(Date.parse(verifiedBooking.end), Date.parse(providerRecord.end));
    const move = await send(owner, `/event-move ${bookingId} ${eventDay} ${live.moveStartClock}`);
    const share = await send(owner, button(move, 'bm:o:'));
    const supplierCommand = /\/supplier-move [a-f0-9-]{36} [a-f0-9-]{36}/u.exec(share.text)?.[0];
    assert.ok(supplierCommand, share.text);
    const unrelated = await send(outsider, supplierCommand);
    assert.equal(callbackButtons(unrelated).length, 0);
    assert.ok(!unrelated.text.includes(title));
    const moveReview = await send(supplierTwo, supplierCommand);
    const moveApproval = button(moveReview, 'bm:a:');
    assert.equal(calendarCalls.filter((method) => method === 'PATCH').length, 0);
    const moved = await send(supplierTwo, moveApproval);
    assert.match(moved.text, /Reschedule verified in Google Calendar/u);
    const movedBooking = await bookings.get(owner, bookingId);
    assert.equal(movedBooking.reschedule?.state, 'applied');
    assert.equal(movedBooking.calendar.id, providerRecord.id);
    const movedRecord = await live.verifyMoved();
    assert.equal(movedRecord.id, providerRecord.id);
    const slot = bookingSlot(movedBooking);
    assert.equal(Date.parse(slot.start), Date.parse(movedRecord.start));
    assert.equal(Date.parse(slot.end), Date.parse(movedRecord.end));
    await send(supplierTwo, moveApproval);
    assert.equal(calendarCalls.filter((method) => method === 'PATCH').length, 1);
    assert.equal(calendarCalls.filter((method) => method === 'POST').length, 1);
  }

  const preparation = live ? `${eventDay} 08:00` : `${dateAt(7)} 16:00`;
  const delivery = `${live ? calendarDayAfter(eventDay) : dateAt(8)} 18:00`;
  const plan = await send(owner, `/event-run-plan ${bookingId} | ${preparation} | ${delivery} | ${privateVenue}`);
  await send(owner, button(plan, 'be:s:'));
  const runId = (await bookings.get(owner, bookingId)).execution.proposal.id;
  const openRun = await send(supplierTwo, `/supplier-run ${bookingId} ${runId}`);
  await send(supplierTwo, button(openRun, 'be:a:'));
  assert.match((await send(owner, `/event-run ${bookingId}`)).text, /Run sheet agreed/u);
  const firstProblem = 'Fixture supplier could not confirm venue access.';
  const secondProblem = 'Fixture organizer needs to verify the supplied delivery link.';
  const issueList = `/event-issues ${bookingId}`;
  const supplierIssueList = `/supplier-issues ${bookingId}`;
  const supplierReport = `/supplier-issue ${bookingId} ${firstProblem}`;
  const readIssues = async () => (await bookings.get(owner, bookingId)).issues ?? [];
  const alertSettings = `/event-issue-alerts ${bookingId}`;
  const alertRows = async () => (await pool.query(
    'SELECT issue_id, state, attempts, message_id FROM event_booking_issue_alerts WHERE booking_id = $1 ORDER BY queued_at, issue_id',
    [bookingId])).rows;
  const issueByText = async (text) => (await readIssues()).find((issue) => issue.text === text);
  const resolveFixtureIssue = async (issue) => {
    const preview = await eventRead(briefId, owner, `/event-resolve ${bookingId} ${issue.id}`);
    await noDispatch(owner, button(preview, 'bi:r:'));
  };
  await eventRead(briefId, outsider, supplierReport);
  await eventRead(briefId, owner, supplierReport);
  await eventRead(briefId, supplierTwo, { text: supplierReport, forwarded: true });
  assert.deepEqual(await readIssues(), []);

  const beforeIssue = await databaseTime();
  await noDispatch(supplierTwo, supplierReport);
  const [firstIssue] = await readIssues();
  assert.equal(firstIssue.reportedBy, 'supplier');
  assert.equal(firstIssue.text, firstProblem);
  assert.ok(Date.parse(firstIssue.reportedAt) >= beforeIssue && Date.parse(firstIssue.reportedAt) <= await databaseTime());
  assert.equal(firstIssue.resolvedAt, undefined);
  assert.deepEqual(await alertRows(), [], 'Alerts default off and must not enqueue earlier reports.');
  assert.match((await eventRead(briefId, owner, alertSettings)).text, /Supplier issue alerts · off/u);
  await eventRead(briefId, outsider, alertSettings + ' on');
  await eventRead(briefId, supplierTwo, alertSettings + ' on');
  await eventRead(briefId, owner, { text: alertSettings + ' on', forwarded: true });
  assert.match((await eventRead(briefId, owner, alertSettings)).text, /Supplier issue alerts · off/u);
  assert.match((await eventRead(briefId, owner, issueList)).text, new RegExp(firstIssue.id, 'u'));
  assert.match((await eventRead(briefId, supplierTwo, supplierIssueList)).text, new RegExp(firstIssue.id, 'u'));
  const firstDetail = `/event-issue-view ${bookingId} ${firstIssue.id}`;
  const supplierDetail = `/supplier-issue-view ${bookingId} ${firstIssue.id}`;
  for (const [actor, command] of [[owner, firstDetail], [supplierTwo, supplierDetail]]) {
    const detail = await eventRead(briefId, actor, command);
    assert.ok(detail.text.includes(firstProblem));
    assert.equal(detail.link_preview_options?.is_disabled, true);
  }
  assert.ok(!(await eventRead(briefId, outsider, firstDetail)).text.includes(firstProblem));
  assert.ok(!(await eventRead(briefId, supplierOne, supplierDetail)).text.includes(firstProblem));
  const firstIssuePreview = await eventRead(briefId, owner, `/event-resolve ${bookingId} ${firstIssue.id}`);
  assert.ok(firstIssuePreview.text.includes(firstProblem));
  const firstResolution = button(firstIssuePreview, 'bi:r:');
  assert.equal(Buffer.byteLength(firstResolution.data), 64);
  assert.equal(telegramUpdate(owner, { ...firstResolution, forwarded: true }), null);
  await eventRead(briefId, outsider, firstResolution);
  await eventRead(briefId, supplierTwo, firstResolution);
  const resolvedBeforeAlert = 'Fixture report closed before the scheduler runs.';
  const revokedBeforeAlert = 'Fixture report from an earlier grant.';
  if (!live) {
    assert.match((await noDispatch(owner, alertSettings + ' on')).text, /Supplier issue alerts · on/u);
    await noDispatch(supplierTwo, `/supplier-issue ${bookingId} ${resolvedBeforeAlert}`);
    const resolved = await issueByText(resolvedBeforeAlert);
    assert.deepEqual(await alertRows(), [{ issue_id: resolved.id, state: 'pending', attempts: 0, message_id: null }]);
    await resolveFixtureIssue(resolved);
    await noDispatch(supplierTwo, `/supplier-issue ${bookingId} ${revokedBeforeAlert}`);
    const revoked = await issueByText(revokedBeforeAlert);
    assert.match((await noDispatch(owner, alertSettings + ' off')).text, /Supplier issue alerts · off/u);
    assert.match((await noDispatch(owner, alertSettings + ' on')).text, /Supplier issue alerts · on/u);
    assert.deepEqual((await alertRows()).map(({ state, attempts }) => [state, attempts]), [['suppressed', 0], ['suppressed', 0]]);
    await resolveFixtureIssue(revoked);
  }
  const historyBeforeScheduler = await readIssues();
  const reminderEvidence = live ? undefined : await checkBookingReminderScheduler({
    briefId, bookingId, runId, preparation, privateVenue, onboarding,
  });
  assert.deepEqual(await readIssues(), historyBeforeScheduler, 'Reminder bookkeeping must retain the reports unchanged.');
  let issueAlertEvidence;
  if (!live) {
    const alertedProblem = 'Fixture supplier asks about a confidential venue change.';
    const detailPattern = new RegExp(`^Your supplier reported an issue with the booking\\.\\n/event-issue-view ${bookingId} [a-f0-9-]{36}$`, 'u');
    expectedIssueAlert = (text) => detailPattern.test(text);
    const beforeAlert = outbound.length;
    const beforeAlertCalendar = calendarCalls.length;
    await send(supplierTwo, `/supplier-issue ${bookingId} ${alertedProblem}`);
    const issue = await issueByText(alertedProblem);
    const until = Date.now() + 95_000;
    let alert;
    while (Date.now() < until) {
      if (fixtureFailure) throw fixtureFailure;
      if (workerFailure) throw workerFailure;
      if (schedulerFailure) throw schedulerFailure;
      alert = (await alertRows()).find(({ issue_id }) => issue_id === issue.id);
      if (alert?.state === 'sent') break;
      await delay(150);
    }
    assert.equal(alert?.state, 'sent');
    assert.equal(alert.attempts, 2);
    assert.equal(issueAlertRequests, 2);
    const accepted = outbound.slice(beforeAlert).filter(({ text }) => expectedIssueAlert(text));
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].text.split('\n').at(-1), `/event-issue-view ${bookingId} ${issue.id}`);
    assert.ok(!accepted[0].text.includes(alertedProblem) && !accepted[0].text.includes(privateVenue));
    assert.ok(Number(alert.message_id) > 0);
    assert.equal(calendarCalls.length, beforeAlertCalendar);
    assert.match((await eventRead(briefId, owner, alertSettings)).text, /Latest alert · accepted by Telegram/u);
    await noDispatch(owner, alertSettings + ' off');
    await resolveFixtureIssue(issue);
    issueAlertEvidence = { defaultOff: true, organizerOnlyOptIn: true, earlierConsentAndClosedReportSuppressed: true,
      acceptedAlerts: 1, definitiveRateLimitRetried: true, ownerPrivateRecipient: true, privateReportOmitted: true, calendarRequests: 0 };
  }
  const agreedDeadline = (await bookings.get(owner, bookingId)).execution.active.deliveryDue;
  const countBeforeFinalIssue = (await readIssues()).length;
  await send(owner, `/event-ready ${bookingId}`);

  const reference = 'https://delivery.fixture.invalid/gallery/AB%2FC?download=1&item=003#file';
  const otherReference = 'https://delivery.fixture.invalid/replacement';
  const reportDelivery = `/supplier-delivered ${bookingId} ${reference}`;
  const ownerDelivery = `/event-delivery ${bookingId}`;
  const supplierDelivery = `/supplier-delivery ${bookingId}`;
  await eventRead(briefId, supplierOne, reportDelivery);
  await eventRead(briefId, supplierTwo, { text: reportDelivery, forwarded: true });
  assert.equal((await bookings.get(owner, bookingId)).delivered, false);

  const beforeReport = await databaseTime();
  await noDispatch(supplierTwo, reportDelivery);
  const reported = await bookings.get(owner, bookingId);
  assert.equal(reported.delivered, true);
  assert.equal(reported.delivery.reference, reference);
  assert.ok(Date.parse(reported.delivery.reportedAt) >= beforeReport);
  assert.ok(Date.parse(reported.delivery.reportedAt) <= await databaseTime());
  assert.equal(reported.receipt, undefined);

  const privateDetailReplies = new Set();
  async function checkPrivateDetail(who, command) {
    const detail = await eventRead(briefId, who, command);
    assert.ok(detail.text.includes(reference), 'Delivery detail did not return the exact reference to its participant.');
    assert.equal(detail.link_preview_options?.is_disabled, true);
    privateDetailReplies.add(detail);
  }
  await checkPrivateDetail(owner, ownerDelivery);
  await checkPrivateDetail(supplierTwo, supplierDelivery);
  await eventRead(briefId, outsider, ownerDelivery);
  await eventRead(briefId, supplierOne, supplierDelivery);
  await eventRead(briefId, outsider, supplierDelivery);
  await eventRead(briefId, owner, { text: ownerDelivery, forwarded: true });
  await eventRead(briefId, supplierTwo, { text: supplierDelivery, forwarded: true });
  await eventRead(briefId, owner, `/event-run ${bookingId}`);
  await eventRead(briefId, supplierTwo, `/supplier-run ${bookingId}`);
  await eventRead(briefId, owner, `/event-booking ${bookingId}`);
  await eventRead(briefId, supplierTwo, `/supplier-booking ${bookingId}`);

  await eventRead(briefId, supplierTwo, reportDelivery);
  await eventRead(briefId, supplierTwo, `/supplier-delivered ${bookingId} ${otherReference}`);
  assert.deepEqual((await bookings.get(owner, bookingId)).delivery, reported.delivery);

  await noDispatch(owner, `/event-issue ${bookingId} ${secondProblem}`);
  const existingIssues = await readIssues();
  const secondIssue = existingIssues.find(({ text }) => text === secondProblem);
  assert.equal(existingIssues.length, countBeforeFinalIssue + 1);
  assert.ok(secondIssue);
  assert.equal(secondIssue.reportedBy, 'owner');
  assert.equal(secondIssue.text, secondProblem);
  const legacyResolve = await eventRead(briefId, owner, `/event-resolve ${bookingId}`);
  assert.ok(legacyResolve.text.includes(firstIssue.id) && legacyResolve.text.includes(secondIssue.id));
  const organizerRun = await eventRead(briefId, owner, `/event-run ${bookingId}`);
  const supplierRun = await eventRead(briefId, supplierTwo, `/supplier-run ${bookingId}`);
  assert.ok(organizerRun.text.includes(issueList));
  assert.ok(!organizerRun.text.includes(`/event-complete ${bookingId}`));
  assert.ok(supplierRun.text.includes(supplierIssueList));
  const withOpenIssues = await status(briefId);
  assert.ok(withOpenIssues.includes(issueList) && !withOpenIssues.includes(firstProblem) && !withOpenIssues.includes(secondProblem));

  assert.match((await noDispatch(owner, firstResolution)).text, /Booking issue marked resolved/u);
  const afterFirstResolution = await readIssues();
  assert.ok(afterFirstResolution.find(({ id }) => id === firstIssue.id)?.resolvedAt);
  assert.equal(afterFirstResolution.find(({ id }) => id === secondIssue.id)?.resolvedAt, undefined);
  assert.match((await eventRead(briefId, owner, firstResolution)).text, /already resolved/u);
  await eventRead(briefId, owner, `/event-complete ${bookingId}`);
  assert.equal((await bookings.get(owner, bookingId)).receipt, undefined);
  assert.equal((await bookings.get(owner, bookingId)).complete, false);
  const secondIssuePreview = await eventRead(briefId, owner, `/event-resolve ${bookingId} ${secondIssue.id}`);
  assert.ok(secondIssuePreview.text.includes(secondProblem));
  await noDispatch(owner, button(secondIssuePreview, 'bi:r:'));
  assert.equal((await readIssues()).filter(({ resolvedAt }) => !resolvedAt).length, 0);
  const beforeAcknowledgement = await databaseTime();
  assert.match((await noDispatch(owner, `/event-complete ${bookingId}`)).text, /Event marked complete/u);
  const completed = await bookings.get(owner, bookingId);
  assert.equal(completed.complete, true);
  assert.equal(completed.receipt.deliveryDue, agreedDeadline);
  assert.ok(Date.parse(completed.receipt.acknowledgedAt) >= beforeAcknowledgement);
  assert.ok(Date.parse(completed.receipt.acknowledgedAt) <= await databaseTime());
  assert.deepEqual(completed.delivery, reported.delivery);
  await eventRead(briefId, owner, `/event-complete ${bookingId}`);
  assert.deepEqual((await bookings.get(owner, bookingId)).receipt, completed.receipt);
  await eventRead(briefId, supplierTwo, `/supplier-issue ${bookingId} Fixture late issue after final receipt.`);
  assert.equal((await readIssues()).length, countBeforeFinalIssue + 1);
  await checkPrivateDetail(owner, ownerDelivery);
  await checkPrivateDetail(supplierTwo, supplierDelivery);
  const finished = await status(briefId);
  assert.match(finished, /Event complete/u);
  assert.ok(!finished.includes(privateVenue));
  assert.deepEqual(outbound.filter(({ text }) => text.includes(reference)), [...privateDetailReplies],
    'Only explicit private participant delivery views may show the reference.');
  assert.ok(outbound.every(({ text }) => !text.includes(otherReference)));

  evidence = { normalTelegramWorker: true, telegram: 'simulated', calendar: live ? 'real private disposable primary event' : 'simulated', postgres: 'real disposable',
    sourceLinks: 2, boundSuppliers: 2, currentQuotesBeforeRevision: 2, currentVsRevisedQuote: true,
    structuredAndManualQuotesCompared: true, structuredPreviewReadOnly: true, structuredSaveVerifiedAndIdempotent: true,
    structuredForeignForwardedAndStaleApprovalDenied: true, briefEditInvalidatedPreview: true, staleSourceFlaggedInComparison: true,
    bookingReviewButtonsPinnedBothQuotes: true, bookingReviewDidNotDispatch: true, bookingReviewReplayDidNotSync: true,
    bookingReviewForeignForwardedStaleDenied: true,
    approvedCounteroffers: 1, overBudgetBlocked: true, bookingPendingAndVerified: true, calendarWrites: 1,
    runSheetAgreed: true, deliveryAndOwnerReceiptRecorded: true, deliveryReferencePrivate: true,
    deliveryAndReceiptReplayPreserved: true, deliveryIssueBlocksAcknowledgement: true,
    multiplePartyReportsRetained: true, exactIssueReviewedAndResolved: true, staleForeignAndForwardedIssueActionsDenied: true,
    openIssuesVisibleToBothRoles: true, reportedIssuesDoNotAccessCalendarOrContactCounterparty: true,
    receiptPinnedAgreedDeadline: true, statusReadOnlyAndOwnerScoped: true,
    ...(reminderEvidence && { bookingReminderEvidence: reminderEvidence }),
    ...(issueAlertEvidence && { issueAlertEvidence }),
    ...(live && { calendarMoves: 1, sameProviderIdAfterMove: true, calendarCleanupVerified: true }) };
} finally {
  try {
    if (worker || scheduler) {
      process.emit('SIGTERM');
      await Promise.all([worker, scheduler]);
    }
  } finally {
    globalThis.fetch = originalFetch;
    try { await pool.end(); }
    finally { await live?.cleanup(); }
  }
}
console.log(JSON.stringify(evidence));
