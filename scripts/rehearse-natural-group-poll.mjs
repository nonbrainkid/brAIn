import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { workspaceEvent } from '../dist/src/action-journal.js';
import { groupGuestCountPromptHeader } from '../dist/src/channels.js';
import { ConversationMemory } from '../dist/src/conversation-memory.js';
import { configuredGoogleOnboarding, GOOGLE_SCOPES } from '../dist/src/google-oauth.js';
import { GroupMeetingStore } from '../dist/src/group-meeting-store.js';
import { Inbox } from '../dist/src/inbox.js';
import { localClock, localMinute, unambiguousLocalMinute } from '../dist/src/reminders.js';
import { parseTelegramUpdate } from '../dist/src/telegram.js';
import { privacySubject } from '../dist/src/telegram-privacy.js';

const database = URL.parse(process.env.BRAIN_TEST_DATABASE_URL ?? '');
assert.ok(database?.protocol === 'postgresql:' && database.host === '127.0.0.1:55246'
  && database.username === 'qa_natural_group' && database.pathname === '/brain_natural_group'
  && database.password && !database.search && !database.hash, 'Use the migrated disposable natural group meeting database.');

const key = randomBytes(32);
const accountId = `natural-group-fixture-${randomUUID()}`;
const owner = 24626;
const identity = { accountId, senderId: String(owner) };
const subject = privacySubject(key, 'telegram', accountId, String(owner));
const botId = '88346';
const token = `${botId}:fixture`;
const botUsername = 'FixtureNaturalGroupBot';
const model = 'gemini-fixture-natural-group';
const generate = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
const calendarPath = '/calendar/v3/calendars/primary/events';
const calendarToken = 'fixture-natural-group-access-token';
const timezone = 'Asia/Almaty';
const clock = localClock(timezone);
const typedTitle = 'Окно команды';
const voiceTitle = 'Expo синк';
const clarifiedTitle = 'Синк после полуночи';
const russian = `Подбери время для групповой встречи с тремя гостями «${typedTitle}» завтра с 14:00 до 17:00 на 30 минут`;
const spoken = `Find times for a group meeting with two guests “${voiceTitle}” tomorrow from 14:00 to 17:00 for 30 minutes`;
const modelDetour = { kind: 'create', entry: { kind: 'note', title: 'Incorrect model proposal', scheduledAt: null,
  body: 'This must never be saved.' } };
const audio = Buffer.alloc(47);
audio.write('OggS');
audio[5] = 2;
audio[26] = 1;
audio[27] = 19;
audio.write('OpusHead', 28);

const pool = new pg.Pool({ connectionString: database.href, connectionTimeoutMillis: 5_000, statement_timeout: 10_000 });
const inbox = new Inbox(pool, key);
const groups = new GroupMeetingStore(pool, key);
const conversations = new ConversationMemory(pool, key);
const replies = [];
const downloads = [];
const availabilityReads = [];
let modelCalls = 0;
let oauthCalls = 0;
let modelResponse;
let firstReceipt;
let rejectedReceipts = 0;
let rejectCountPrompt = false;
let countPromptRejections = 0;
let rejectedClarifiedReceipt;
let fixtureFailure;
let workerFailure;
let worker;
let sequence = 0;

function parse(input, language = 'en', { receivedAt = Date.now(), replyTo } = {}) {
  const from = { id: owner, language_code: language };
  const chat = { id: owner, type: 'private' };
  const date = Math.floor(receivedAt / 1000);
  const content = typeof input === 'string' ? { text: input } : { voice: { file_id: input.fileId, duration: 3 },
    ...(input.forwarded ? { forward_origin: { type: 'hidden_user', sender_user_name: 'Fixture', date } } : {}) };
  const reply_to_message = replyTo && { chat, from: { id: Number(botId), is_bot: true },
    message_id: replyTo.messageId, text: replyTo.text };
  const event = parseTelegramUpdate({ update_id: ++sequence,
    message: { from, chat, date, reply_to_message, ...content } }, accountId, botId);
  assert.ok(event);
  assert.equal(event.input.kind, typeof input === 'string' ? 'text' : 'voice');
  assert.equal(event.provenance, input.forwarded ? 'forwarded' : 'direct');
  return event;
}

function dayAfter(event, days = 1) {
  const localDay = localMinute(clock, Date.parse(event.receivedAt)).slice(0, 10);
  return new Date(Date.parse(localDay) + days * 86_400_000).toISOString().slice(0, 10);
}

function instant(day, time) {
  const value = unambiguousLocalMinute(clock, `${day}T${time}`);
  assert.notEqual(value, null);
  return new Date(value).toISOString();
}

async function send(event, { attempts = 1, transcript, proposal = modelDetour } = {}) {
  assert.equal(modelResponse, undefined);
  if (transcript) modelResponse = { transcript, proposal };
  const before = replies.length;
  await inbox.enqueue(event);
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (fixtureFailure) throw fixtureFailure;
    if (workerFailure) throw workerFailure;
    const { rows: [job] } = await pool.query(`SELECT sealed_event IS NULL AS complete, attempts, reply_accepted_at
      FROM ingress_inbox WHERE provider = 'telegram' AND account_id = $1 AND event_id = $2`, [accountId, event.eventId]);
    if (job?.complete) {
      assert.equal(job.attempts, attempts);
      assert.ok(job.reply_accepted_at);
      assert.equal(modelResponse, undefined, 'The configured voice transcript was not requested.');
      assert.equal(replies.length, before + 1);
      assert.equal(Number(replies.at(-1).chat_id), owner);
      return { ...replies.at(-1), messageId: replies.length };
    }
    await delay(100);
  }
  assert.fail(`Worker did not finish synthetic event ${event.eventId}.`);
}

function groupLinks(text) {
  const links = new RegExp(`https://t\\.me/${botUsername}\\?start=group_([A-Za-z0-9_-]{32})`, 'gu');
  return [...text.matchAll(links)].map((match) => match[1]);
}

async function verifyPoll(event, reply, title, size, guide) {
  const saved = await groups.findByRequest(identity, event.eventId);
  const day = dayAfter(event);
  assert.ok(saved);
  assert.equal(saved.title, title);
  assert.equal(saved.timezone, timezone);
  assert.equal(saved.size, size);
  assert.equal(saved.state, 'open');
  assert.equal(saved.replied, 0);
  assert.deepEqual(saved.slots, [['14:00', '14:30'], ['14:30', '15:00'], ['15:00', '15:30']]
    .map(([start, end]) => ({ start: instant(day, start), end: instant(day, end) })));
  const links = groupLinks(reply.text);
  assert.equal(links.length, size);
  assert.equal(new Set(links).size, size);
  assert.deepEqual(links, saved.tokens);
  assert.match(reply.text, guide);
  assert.ok(reply.text.includes(`${day} 14:00–14:30 ${timezone}`));
  assert.ok(reply.text.includes(`/meet-group-status ${saved.id}`));
  assert.ok(!reply.reply_markup, 'An open poll cannot offer an early booking.');
  return saved;
}

async function fixtureFetch(input, init) {
  const url = new URL(input);
  assert.ok(!url.username && !url.password && !url.hash);
  const method = init?.method ?? 'GET';
  if (url.href === generate) {
    assert.equal(method, 'POST');
    assert.equal(new Headers(init.headers).get('x-goog-api-key'), 'fixture-only');
    const expected = modelResponse;
    assert.ok(expected, 'Unexpected planner request including from a replay or forwarded message.');
    modelResponse = undefined;
    modelCalls++;
    const { contents, store } = JSON.parse(init.body);
    assert.equal(store, false);
    assert.ok(contents.at(-1).parts.some(({ inlineData }) =>
      inlineData?.mimeType === 'audio/ogg' && inlineData.data === audio.toString('base64')));
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(expected) }] } }] });
  }
  if (url.origin === 'https://api.telegram.org') {
    if (url.pathname === `/bot${token}/getFile`) {
      assert.equal(method, 'POST');
      const { file_id: fileId } = JSON.parse(init.body);
      assert.ok(['spoken', 'slash', 'count-prompt'].includes(fileId), 'Only direct fixture voice can be downloaded.');
      return Response.json({ ok: true, result: { file_path: `voice/${fileId}.oga`, file_size: audio.length } });
    }
    const file = new RegExp(`^/file/bot${token}/voice/(spoken|slash|count-prompt)\\.oga$`, 'u').exec(url.pathname);
    if (file) {
      assert.equal(method, 'GET');
      downloads.push(file[1]);
      return new Response(audio);
    }
    assert.equal(method, 'POST');
    assert.equal(url.pathname, `/bot${token}/sendMessage`);
    const sent = JSON.parse(init.body);
    assert.equal(Number(sent.chat_id), owner, 'Creating a group poll must not send guest messages.');
    if (sent.text.startsWith(voiceTitle) && !rejectedReceipts) {
      rejectedReceipts++;
      firstReceipt = { text: sent.text, saved: await groups.findByRequest(identity, spokenEvent.eventId) };
      return Response.json({ ok: false, error_code: 429, description: 'Fixture rate limit', parameters: { retry_after: 1 } }, { status: 429 });
    }
    if (sent.text.startsWith(groupGuestCountPromptHeader) && rejectCountPrompt) {
      rejectCountPrompt = false;
      countPromptRejections++;
      return Response.json({ ok: false, error_code: 429, description: 'Fixture rate limit', parameters: { retry_after: 1 } }, { status: 429 });
    }
    if (sent.text.startsWith(clarifiedTitle) && !rejectedClarifiedReceipt) {
      rejectedClarifiedReceipt = sent;
      return Response.json({ ok: false, error_code: 429, description: 'Fixture rate limit', parameters: { retry_after: 1 } }, { status: 429 });
    }
    replies.push(sent);
    return Response.json({ ok: true, result: { message_id: replies.length, chat: { id: owner, type: 'private' } } });
  }
  if (url.href === 'https://oauth2.googleapis.com/token') {
    assert.equal(method, 'POST');
    assert.equal(++oauthCalls, 1);
    const grant = new URLSearchParams(init.body);
    assert.equal(grant.get('grant_type'), 'authorization_code');
    assert.equal(grant.get('code'), 'fixture-code');
    return Response.json({ access_token: calendarToken, refresh_token: 'fixture-refresh', expires_in: 3600,
      token_type: 'Bearer', scope: GOOGLE_SCOPES.join(' ') });
  }
  assert.equal(url.origin, 'https://www.googleapis.com', 'No other provider may be contacted.');
  assert.equal(url.pathname, calendarPath);
  assert.equal(method, 'GET', 'Opening a poll must not write to Calendar.');
  assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${calendarToken}`);
  const fields = url.searchParams.get('fields');
  assert.ok(fields && !/summary|description|location/u.test(fields));
  availabilityReads.push({ start: url.searchParams.get('timeMin'), end: url.searchParams.get('timeMax') });
  return Response.json({ accessRole: 'owner', timeZone: timezone, items: [] });
}

const typedEvent = parse(russian, 'ru');
const spokenEvent = parse({ fileId: 'spoken' });
try {
  const { rows: [connection] } = await pool.query('SELECT current_database() AS database, current_user AS username');
  assert.deepEqual(connection, { database: 'brain_natural_group', username: 'qa_natural_group' });
  for (const name of Object.keys(process.env)) {
    if (/^(?:GOOGLE_|NOTION_|GEMINI_|TELEGRAM_|GITHUB_)/u.test(name)) delete process.env[name];
  }
  Object.assign(process.env, { DATABASE_URL: database.href, INBOX_ENCRYPTION_KEY: key.toString('base64'),
    TELEGRAM_ACCOUNT_ID: accountId, TELEGRAM_BOT_TOKEN: token, TELEGRAM_BOT_USERNAME: botUsername,
    TELEGRAM_ACTIVE_USER_IDS: String(owner), TELEGRAM_WORKSPACES_JSON: '{}',
    GOOGLE_OAUTH_CLIENT_ID: 'fixture-client', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-secret',
    GOOGLE_OAUTH_REDIRECT_URI: 'http://localhost:3333/oauth/google/callback', GEMINI_API_KEY: 'fixture-only', GEMINI_MODEL: model,
    GEMINI_FALLBACK_MODEL: '', MODEL_REQUESTS_PER_MINUTE: '12' });
  globalThis.fetch = async (...args) => {
    try { return await fixtureFetch(...args); }
    catch (error) { fixtureFailure ??= error; throw error; }
  };

  const onboarding = configuredGoogleOnboarding(pool, key);
  const connectionStart = await onboarding.begin(identity);
  assert.equal(connectionStart.kind, 'authorize');
  const consent = await onboarding.complete({ state: new URL(connectionStart.url).searchParams.get('state'), code: 'fixture-code' }, async () => true);
  await onboarding.confirm(identity, consent.confirmationCode);
  worker = import('../dist/src/worker.js').catch((error) => { workerFailure ??= error; });

  const typed = await verifyPoll(typedEvent, await send(typedEvent), typedTitle, 3, /Ответы участников · 0\/3/u);
  const voiceReply = await send(spokenEvent, { attempts: 2, transcript: spoken });
  const voice = await verifyPoll(spokenEvent, voiceReply, voiceTitle, 2, /Guest responses · 0\/2/u);
  assert.equal(rejectedReceipts, 1);
  assert.deepEqual(firstReceipt?.saved, voice, 'The first receipt attempt must already see the same saved poll.');
  assert.equal(firstReceipt.text, voiceReply.text, 'A retry must return the original links.');
  assert.notEqual(typed.id, voice.id);
  assert.deepEqual(downloads, ['spoken']);
  assert.equal(modelCalls, 1);
  const turns = await conversations.recent(workspaceEvent(typedEvent, 'personal'));
  assert.deepEqual(turns.map(({ role, text }) => ({ role, text })), [
    { role: 'user', text: spoken },
    { role: 'assistant', text: '[Reply delivered]' },
  ]);
  assert.ok([...typed.tokens, ...voice.tokens].every((guestToken) => !JSON.stringify(turns).includes(guestToken)));
  assert.deepEqual(availabilityReads, [typedEvent, spokenEvent].map((event) => ({
    start: instant(dayAfter(event), '14:00'), end: instant(dayAfter(event), '17:00'),
  })));

  const missing = parse(spoken.replace(' with two guests', ''));
  const conflictingCount = parse(spoken.replace('two guests', 'two guests with three guests'));
  const alternatives = parse(spoken.replace('tomorrow', 'today or tomorrow'));
  const ambiguousWindow = parse(spoken.replace('14:00 to 17:00', '2 to 5'));
  const missingReply = await send(missing);
  assert.ok(missingReply.text.startsWith(groupGuestCountPromptHeader));
  assert.deepEqual(missingReply.reply_markup, { force_reply: true });
  const conflictingReply = await send(conflictingCount);
  assert.match(conflictingReply.text, /^How many guests should get links\?/u);
  assert.equal(conflictingReply.reply_markup, undefined);
  for (const event of [alternatives, ambiguousWindow]) {
    assert.match((await send(event)).text, /^Give one date, time window, duration, and meeting title\./u);
  }
  const forwarded = parse({ fileId: 'forwarded', forwarded: true });
  assert.deepEqual(groupLinks((await send(forwarded)).text), []);
  const slash = parse({ fileId: 'slash' });
  const slashReply = await send(slash, { transcript: `/meet-group-close ${typed.id}`,
    proposal: { kind: 'clarify', question: 'Tell me directly what you want to change.' } });
  assert.deepEqual(groupLinks(slashReply.text), []);
  assert.equal((await groups.get(identity, typed.id)).state, 'open');
  for (const event of [missing, conflictingCount, alternatives, ambiguousWindow, forwarded, slash]) {
    assert.equal(await groups.findByRequest(identity, event.eventId), null);
  }
  assert.deepEqual(downloads, ['spoken', 'slash']);
  assert.equal(modelCalls, 2);
  assert.equal(availabilityReads.length, 2);

  const originDay = dayAfter(typedEvent, 0);
  const beforeMidnight = Date.parse(instant(originDay, '23:59'));
  const afterMidnight = Date.parse(instant(dayAfter(typedEvent), '00:01'));
  const clarified = parse(russian.replace(' с тремя гостями', '').replace(typedTitle, clarifiedTitle), 'ru',
    { receivedAt: beforeMidnight });
  rejectCountPrompt = true;
  const question = await send(clarified, { attempts: 2 });
  assert.equal(countPromptRejections, 1);
  assert.ok(question.text.startsWith(groupGuestCountPromptHeader));
  assert.deepEqual(question.reply_markup, { force_reply: true });
  assert.equal(await groups.findByRequest(identity, clarified.eventId), null);
  assert.equal(availabilityReads.length, 2);
  const replyOptions = { receivedAt: afterMidnight, replyTo: question };
  assert.match((await send(parse('/whoami', 'ru', replyOptions))).text, /sender ID/u);
  assert.match((await send(parse('трое или четверо', 'ru', replyOptions))).text, /исходный вопрос/u);
  assert.match((await send(parse({ fileId: 'count-voice' }, 'ru', replyOptions))).text, /исходный вопрос/u);
  assert.equal(availabilityReads.length, 2);
  const clarificationAnswer = parse('трое', 'ru', replyOptions);
  assert.notEqual(dayAfter(clarified), dayAfter(clarificationAnswer));
  const clarifiedReply = await send(clarificationAnswer, { attempts: 2 });
  assert.equal(clarifiedReply.text, rejectedClarifiedReceipt.text);
  const clarifiedPoll = await verifyPoll(clarified, clarifiedReply, clarifiedTitle, 3, /Ответы участников · 0\/3/u);
  assert.equal(await groups.findByRequest(identity, clarificationAnswer.eventId), null);
  assert.deepEqual(availabilityReads.at(-1), {
    start: instant(dayAfter(clarified), '14:00'), end: instant(dayAfter(clarified), '17:00'),
  });
  assert.match((await send(parse('four guests', 'ru', replyOptions))).text, /уже ответили/u);
  assert.deepEqual((await groups.findByRequest(identity, clarified.eventId)).tokens, clarifiedPoll.tokens);

  const expiring = parse(spoken.replace(' with two guests', '').replace(voiceTitle, 'Expiring draft'));
  const expiredQuestion = await send(expiring);
  await pool.query(`UPDATE pending_clarifications SET expires_at = statement_timestamp() - interval '1 second'
    WHERE subject_key = $1 AND reply_key IS NULL`, [subject]);
  assert.match((await send(parse('three', 'en', { replyTo: expiredQuestion }))).text, /expired or was already answered/u);
  assert.equal(await groups.findByRequest(identity, expiring.eventId), null);

  const disconnected = parse({ fileId: 'count-prompt' }, 'kk');
  const disconnectedQuestion = await send(disconnected, {
    transcript: spoken.replace(' with two guests', '').replace(voiceTitle, 'Disconnected draft'),
  });
  assert.ok(disconnectedQuestion.text.startsWith(groupGuestCountPromptHeader));
  assert.deepEqual(disconnectedQuestion.reply_markup, { force_reply: true });
  assert.equal(availabilityReads.length, 3);
  assert.equal(await onboarding.disconnect(identity), true);
  assert.match((await send(parse('үш қонақ', 'kk', { replyTo: disconnectedQuestion }))).text, /Connect.*Google Calendar/u);
  assert.equal(await groups.findByRequest(identity, disconnected.eventId), null);
  assert.deepEqual(downloads, ['spoken', 'slash', 'count-prompt']);
  assert.equal(modelCalls, 3);
  assert.equal(availabilityReads.length, 3);
  assert.equal(oauthCalls, 1);
  const { rows: [persisted] } = await pool.query(`SELECT
    (SELECT count(*)::int FROM group_meetings WHERE owner_subject_key = $1) AS polls,
    (SELECT count(*)::int FROM second_brain_notes WHERE subject_key = $1) AS notes`, [subject]);
  assert.deepEqual(persisted, { polls: 3, notes: 0 });
  console.log(JSON.stringify({ normalTelegramWorker: true, postgres: 'real disposable', telegramCalendarGemini: 'simulated',
    createdPolls: 3, guestLinksVerified: 8, directRussianAndMixedVoice: true, slotsMatchLocalDateTime: true,
    guestLinksExcludedFromConversationMemory: true,
    reply429RetriedWithoutAnotherDownloadOrCalendarRead: true, ambiguousAndForwardedRequestsDidNotCreatePoll: true,
    countReplyPreservedOriginalDateAndLinks: true, countPrompt429Retried: true, voiceStartedCountPrompt: true,
    invalidExpiredAndDisconnectedCountRepliesDidNotCreatePoll: true,
    modelDetourAndSpokenSlashDidNotMutate: true, availabilityReads: 3, calendarWrites: 0, guestMessages: 0 }));
} finally {
  if (worker) process.emit('SIGTERM');
  await worker;
  await pool.end();
}
