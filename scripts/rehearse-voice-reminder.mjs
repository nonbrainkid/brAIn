import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { ActionJournal, workspaceEvent } from '../dist/src/action-journal.js';
import { Inbox } from '../dist/src/inbox.js';
import { OneOffReminders } from '../dist/src/one-off-reminders.js';
import { SubscriptionAccess } from '../dist/src/subscriptions.js';
import { parseTelegramUpdate } from '../dist/src/telegram.js';
import { privacySubject } from '../dist/src/telegram-privacy.js';

const database = URL.parse(process.env.BRAIN_TEST_DATABASE_URL ?? '');
assert.ok(database?.protocol === 'postgresql:' && database.host === '127.0.0.1:55236'
  && database.username === 'qa_voice' && database.pathname === '/brain_voice'
  && !database.search && !database.hash, 'Use the migrated disposable voice reminder database.');

const key = randomBytes(32);
const accountId = `voice-reminder-fixture-${randomUUID()}`;
const owner = '7844';
const revokedOwner = '7845';
const otherOwner = '7846';
const botId = '99456';
const token = `${botId}:fixture`;
const model = 'gemini-fixture-voice-reminder';
const generate = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
const timezone = 'Asia/Almaty';
const content = 'send Expo slides Айданаға';
const time = '16:30';
const audio = Buffer.alloc(47);
audio.write('OggS');
audio[5] = 2;
audio[26] = 1;
audio[27] = 19;
audio.write('OpusHead', 28);

const pool = new pg.Pool({ connectionString: database.href, connectionTimeoutMillis: 5_000, statement_timeout: 10_000 });
const inbox = new Inbox(pool, key);
const journal = new ActionJournal(pool, key);
const reminders = new OneOffReminders(pool, key);
const access = new SubscriptionAccess(pool, key);
const subjectFor = (sender) => privacySubject(key, 'telegram', accountId, sender);
const subject = subjectFor(owner);
const replies = [];
const downloads = [];
let modelCalls = 0;
let fixtureResponse;
let firstReceipt;
let rejectedReceipts = 0;
let failure;
let worker;
let scheduler;

function voiceUpdate(updateId, fileId, sender = owner, forwarded = false) {
  const event = parseTelegramUpdate({ update_id: updateId, message: {
    from: { id: Number(sender), language_code: 'ru' }, chat: { id: Number(sender), type: 'private' },
    date: Math.floor(Date.now() / 1000), voice: { file_id: fileId, duration: 3 },
    ...(forwarded ? { forward_origin: { type: 'hidden_user', sender_user_name: 'Fixture', date: 1 } } : {}),
  } }, accountId, botId);
  assert.equal(event?.input.kind, 'voice');
  assert.equal(event.provenance, forwarded ? 'forwarded' : 'direct');
  return event;
}

function acknowledgementUpdate(updateId, data, messageId, sender = owner, forwarded = false) {
  return parseTelegramUpdate({ update_id: updateId, callback_query: {
    id: `fixture-ack-${updateId}`, from: { id: Number(sender), language_code: 'ru' }, data,
    message: {
      chat: { id: Number(sender), type: 'private' }, message_id: messageId,
      from: { id: Number(botId), is_bot: true },
      ...(forwarded ? { forward_origin: { type: 'hidden_user', sender_user_name: 'Fixture', date: 1 } } : {}),
    },
  } }, accountId, botId);
}

function remindersUpdate(updateId) {
  const event = parseTelegramUpdate({ update_id: updateId, message: {
    from: { id: Number(owner), language_code: 'ru' }, chat: { id: Number(owner), type: 'private' },
    date: Math.floor(Date.now() / 1000), text: '/reminders',
  } }, accountId, botId);
  assert.equal(event?.input.kind, 'text');
  return event;
}

async function waitFor(description, read, timeoutMs = 17_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (failure) throw failure;
    const value = await read();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}.`);
    await delay(100);
  }
}

async function enqueue(event, { attempts = 1, modelResponse } = {}) {
  assert.equal(fixtureResponse, undefined);
  fixtureResponse = modelResponse;
  const before = replies.length;
  await inbox.enqueue(event);
  await waitFor(`worker completion ${event.eventId}`, async () => {
    const { rows: [job] } = await pool.query(`SELECT sealed_event IS NULL AS complete, attempts, reply_accepted_at
      FROM ingress_inbox WHERE provider = 'telegram' AND account_id = $1 AND event_id = $2`, [accountId, event.eventId]);
    if (!job?.complete) return false;
    assert.equal(job.attempts, attempts);
    assert.ok(job.reply_accepted_at);
    return true;
  });
  assert.equal(fixtureResponse, undefined, 'The expected model response was not requested.');
  assert.equal(replies.length, before + 1);
  assert.equal(String(replies.at(-1).chat_id), event.senderId);
  return replies.at(-1).text;
}

async function fixtureFetch(input, init) {
  const url = new URL(input);
  const method = init?.method ?? 'GET';
  if (url.href === generate) {
    assert.equal(method, 'POST');
    assert.equal(new Headers(init.headers).get('x-goog-api-key'), 'fixture-only');
    const expected = fixtureResponse;
    assert.ok(expected, 'Unexpected planner request, including from a replay or a forwarded message.');
    fixtureResponse = undefined;
    modelCalls++;
    const request = JSON.parse(init.body);
    assert.equal(request.store, false);
    const { parts } = request.contents.at(-1);
    if (expected.planningFailure) {
      assert.deepEqual(parts, [{ text: expected.transcript }]);
      return new Response(null, { status: 503 });
    }
    assert.ok(parts.some(({ inlineData }) =>
      inlineData?.mimeType === 'audio/ogg' && inlineData.data === audio.toString('base64')));
    await expected.beforeReply?.();
    if (expected.badProposal) fixtureResponse = { transcript: expected.transcript, planningFailure: true };
    const proposal = expected.badProposal ? { kind: 'invalid' } : { kind: 'create', entry: { kind: 'note', title: 'Incorrect model proposal',
      scheduledAt: null, body: 'This must never be saved.' } };
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [
      { text: JSON.stringify({ transcript: expected.transcript, proposal }) },
    ] } }] });
  }
  if (url.origin === 'https://api.telegram.org') {
    if (url.pathname === `/bot${token}/answerCallbackQuery`) {
      assert.equal(method, 'POST');
      assert.match(JSON.parse(init.body).callback_query_id, /^fixture-ack-\d+$/u);
      return Response.json({ ok: true, result: true });
    }
    if (url.pathname === `/bot${token}/getFile`) {
      assert.equal(method, 'POST');
      const { file_id: fileId } = JSON.parse(init.body);
      assert.ok(['exact', 'ambiguous', 'revoked'].includes(fileId), 'Only direct fixture audio may be fetched.');
      return Response.json({ ok: true, result: { file_path: `voice/${fileId}.oga`, file_size: audio.length } });
    }
    const file = new RegExp(`^/file/bot${token}/voice/(exact|ambiguous|revoked)\\.oga$`, 'u').exec(url.pathname);
    if (file) {
      assert.equal(method, 'GET');
      downloads.push(file[1]);
      return new Response(audio);
    }
    assert.equal(url.pathname, `/bot${token}/sendMessage`);
    assert.equal(method, 'POST');
    const sent = JSON.parse(init.body);
    assert.ok([owner, revokedOwner, otherOwner].includes(String(sent.chat_id)));
    if (sent.text.startsWith('Напоминание запланировано') && !firstReceipt) {
      firstReceipt = { text: sent.text, row: await reminders.findForEvent(subject, exactEvent) };
      rejectedReceipts++;
      return Response.json({ ok: false, error_code: 429, description: 'Fixture rate limit', parameters: { retry_after: 1 } }, { status: 429 });
    }
    replies.push(sent);
    return Response.json({ ok: true, result: { message_id: replies.length, chat: { id: Number(sent.chat_id), type: 'private' } } });
  }
  throw new Error('Unexpected outbound service in the isolated voice rehearsal.');
}

const exactEvent = voiceUpdate(1, 'exact');
try {
  const { rows: [connection] } = await pool.query('SELECT current_database() AS database, current_user AS username');
  assert.deepEqual(connection, { database: 'brain_voice', username: 'qa_voice' });
  for (const name of Object.keys(process.env)) {
    if (/^(?:GOOGLE_|NOTION_|GEMINI_|TELEGRAM_|GITHUB_)/u.test(name)) delete process.env[name];
  }
  Object.assign(process.env, { DATABASE_URL: database.href, INBOX_ENCRYPTION_KEY: key.toString('base64'),
    TELEGRAM_ACCOUNT_ID: accountId, TELEGRAM_BOT_TOKEN: token, TELEGRAM_ACTIVE_USER_IDS: [owner, revokedOwner, otherOwner].join(','),
    TELEGRAM_WORKSPACES_JSON: '{}', GEMINI_API_KEY: 'fixture-only', GEMINI_MODEL: model,
    GEMINI_FALLBACK_MODEL: '', MODEL_REQUESTS_PER_MINUTE: '12' });
  globalThis.fetch = async (...args) => {
    try { return await fixtureFetch(...args); }
    catch (error) { failure ??= error; throw error; }
  };

  worker = import('../dist/src/worker.js').catch((error) => { failure ??= error; });
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone }).format(new Date(exactEvent.receivedAt));
  const tomorrow = new Date(Date.parse(date) + 86_400_000).toISOString().slice(0, 10);
  const expectedInstant = new Date(`${tomorrow}T${time}:00+05:00`);
  const receipt = await enqueue(exactEvent, { attempts: 2, modelResponse: { transcript: `Напомни завтра в ${time} ${content}` } });
  const saved = await reminders.findForEvent(subject, exactEvent);
  assert.equal(rejectedReceipts, 1);
  assert.ok(firstReceipt?.row, 'The reminder must already exist on the first receipt attempt.');
  assert.equal(receipt, firstReceipt.text);
  assert.deepEqual(saved, firstReceipt.row, 'The receipt retry must reuse the original reminder.');
  assert.equal(saved.message, content);
  assert.equal(saved.language, 'ru');
  assert.equal(saved.timezone, timezone);
  assert.equal(saved.task, undefined);
  assert.equal(saved.state, 'pending');
  assert.deepEqual(saved.scheduledAt, expectedInstant);
  assert.ok(receipt.includes(`${tomorrow} ${time} ${timezone}\n${content}\n/remind-cancel ${saved.id}`));
  assert.equal(modelCalls, 1);
  assert.deepEqual(downloads, ['exact']);

  const ambiguous = voiceUpdate(2, 'ambiguous');
  const clarification = await enqueue(ambiguous, { modelResponse: { transcript: `Напомни завтра в три ${content}`, badProposal: true } });
  assert.match(clarification, /\/remind/u);
  assert.equal(await reminders.findForEvent(subject, ambiguous), null);

  const forwarded = voiceUpdate(3, 'forwarded', owner, true);
  const refused = await enqueue(forwarded);
  assert.match(refused, /что нужно сделать|Tell me directly/u);
  assert.equal(await reminders.findForEvent(subject, forwarded), null);
  assert.equal(modelCalls, 3);
  assert.deepEqual(downloads, ['exact', 'ambiguous']);

  const revoked = voiceUpdate(4, 'revoked', revokedOwner);
  const inactive = await enqueue(revoked, { modelResponse: { transcript: `Напомни завтра в ${time} ${content}`,
    beforeReply: () => access.set({ provider: 'telegram', accountId, senderId: revokedOwner }, false) } });
  assert.match(inactive, /access is inactive/u);
  assert.equal(await reminders.findForEvent(subjectFor(revokedOwner), revoked), null);
  assert.equal(modelCalls, 4);
  assert.deepEqual(downloads, ['exact', 'ambiguous', 'revoked']);

  for (const event of [exactEvent, ambiguous, forwarded, revoked]) {
    const action = workspaceEvent({ ...event, subjectKey: subjectFor(event.senderId) }, 'personal');
    assert.equal(await journal.find(action), null, 'No planner-proposed action may be recorded.');
  }
  const { rows: [counts] } = await pool.query(`SELECT
    (SELECT count(*)::int FROM one_off_reminders WHERE subject_key = ANY($1::text[])) AS reminders,
    (SELECT count(*)::int FROM second_brain_notes WHERE subject_key = ANY($1::text[])) AS notes,
    (SELECT count(*)::int FROM conversation_memory WHERE subject_key = ANY($1::text[])) AS conversation`,
  [[subject, subjectFor(revokedOwner)]]);
  assert.deepEqual(counts, { reminders: 1, notes: 0, conversation: 0 });

  const { rowCount } = await pool.query(`UPDATE one_off_reminders
    SET scheduled_at = statement_timestamp() - interval '1 second', next_attempt_at = statement_timestamp() - interval '1 second'
    WHERE subject_key = $1 AND id = $2 AND state = 'pending' AND attempts = 0 AND scheduled_at = $3`,
  [subject, saved.id, expectedInstant]);
  assert.equal(rowCount, 1, 'Only the verified fixture reminder may be advanced.');

  scheduler = import('../dist/src/telegram-reminders.js').catch((error) => { failure ??= error; });
  const firstHeartbeat = await waitFor('the compiled scheduler to dispatch and report its heartbeat', async () => {
    const { rows: [result] } = await pool.query(`SELECT alert.state, alert.attempts, run.observed_at, run.loop_errors
      FROM one_off_reminders AS alert JOIN pilot_heartbeats AS run ON run.account_id = $3 AND run.component = 'reminders'
      WHERE alert.subject_key = $1 AND alert.id = $2`, [subject, saved.id, accountId]);
    if (!result?.observed_at) return false;
    assert.deepEqual([result.state, result.attempts, result.loop_errors], ['sent', 1, 0]);
    return result.observed_at;
  });
  await waitFor('a second scheduler pass', async () => {
    const { rows: [heartbeat] } = await pool.query(`SELECT observed_at, loop_errors FROM pilot_heartbeats
      WHERE account_id = $1 AND component = 'reminders' AND observed_at > $2`, [accountId, firstHeartbeat]);
    if (!heartbeat) return false;
    assert.equal(heartbeat.loop_errors, 0);
    return true;
  }, 40_000);
  const deliveries = replies.filter(({ text }) => text.startsWith('Напоминание ·'));
  assert.equal(deliveries.length, 1);
  assert.equal(String(deliveries[0].chat_id), owner);
  assert.equal(deliveries[0].text, `Напоминание · ${content}`);
  const messageId = replies.indexOf(deliveries[0]) + 1;
  const buttons = deliveries[0].reply_markup?.inline_keyboard.flat();
  assert.equal(buttons?.length, 1);
  const { callback_data: acknowledgementData } = buttons[0];
  assert.match(acknowledgementData, new RegExp(`^ra:${saved.id}:[A-Za-z0-9_-]{22}$`, 'u'));
  assert.ok(Buffer.byteLength(acknowledgementData, 'utf8') <= 64);

  async function reminderOutcome() {
    const { rows: [result] } = await pool.query(`SELECT state, attempts, scheduled_at, acknowledged_at::text AS acknowledged_at
      FROM one_off_reminders WHERE subject_key = $1 AND id = $2`, [subject, saved.id]);
    assert.ok(result);
    return result;
  }
  const originalOutcome = await reminderOutcome();
  assert.deepEqual([originalOutcome.state, originalOutcome.attempts, originalOutcome.acknowledged_at], ['sent', 1, null]);
  const acknowledged = /Reminder acknowledged\.|Напоминание отмечено как прочитанное\./u;
  const ownerHistoryStatus = /Acknowledged by you|Ты подтвердил получение/u;
  const declined = /This reminder acknowledgement is unavailable\.|Подтверждение этого напоминания недоступно\./u;

  assert.doesNotMatch(await enqueue(remindersUpdate(5)), ownerHistoryStatus);
  assert.equal(acknowledgementUpdate(6, acknowledgementData, messageId, owner, true), null);
  const foreign = acknowledgementUpdate(7, acknowledgementData, messageId, otherOwner);
  assert.equal(foreign?.input.kind, 'decision');
  assert.match(await enqueue(foreign), declined);
  const entitlement = { provider: 'telegram', accountId, senderId: owner };
  await access.set(entitlement, false);
  const revokedClick = acknowledgementUpdate(8, acknowledgementData, messageId);
  assert.equal(revokedClick?.input.kind, 'decision');
  assert.match(await enqueue(revokedClick), /access is inactive|Доступ к brAIn неактивен/u);
  assert.deepEqual(await reminderOutcome(), originalOutcome);
  await access.set(entitlement, true);

  const firstClick = acknowledgementUpdate(9, acknowledgementData, messageId);
  assert.equal(firstClick?.input.kind, 'decision');
  assert.match(await enqueue(firstClick), acknowledged);
  const recorded = await reminderOutcome();
  assert.ok(recorded.acknowledged_at);
  assert.deepEqual(recorded, { ...originalOutcome, acknowledged_at: recorded.acknowledged_at });
  const repeatedClick = acknowledgementUpdate(10, acknowledgementData, messageId);
  assert.equal(repeatedClick?.input.kind, 'decision');
  assert.match(await enqueue(repeatedClick), acknowledged);
  assert.deepEqual(await reminderOutcome(), recorded);
  const history = await enqueue(remindersUpdate(11));
  assert.match(history, ownerHistoryStatus);
  assert.match(history, /Sent to Telegram|Отправлено в Telegram/u);
  assert.ok(history.includes(content));
  assert.equal(replies.filter(({ text }) => text === `Напоминание · ${content}`).length, 1);
  assert.equal(modelCalls, 4);
  assert.deepEqual(downloads, ['exact', 'ambiguous', 'revoked']);

  console.log(JSON.stringify({ normalTelegramWorker: true, actualTelegramReminderProcess: true, postgres: 'real disposable',
    telegramAndGemini: 'simulated', syntheticOgg: true, exactLocalTimeAndMixedLanguageBody: true,
    reply429RetriedWithoutRetranscriptionOrDuplicateReminder: true, ambiguousTimeAndForwardedVoiceRejected: true,
    clarificationFromFirstTranscriptWhenPlanningFailed: true, reminderSpeechStayedOutOfConversationMemory: true,
    entitlementRevokedDuringTranscriptionWithheldWrite: true, modelProposalWritten: false, permanentNoteWritten: false,
    deliveryAcceptedByFixtureExactlyOnce: true, schedulerPassesObserved: 2,
    explicitOwnerAcknowledgementRecorded: true, acknowledgementReplayPreservedFirstTimestamp: true,
    foreignRevokedAndForwardedAcknowledgementRejected: true, acknowledgementDisplayedWithDeliveryOutcome: true }));
} finally {
  if (worker || scheduler) process.emit('SIGTERM');
  await Promise.all([worker, scheduler]);
  await pool.end();
}
