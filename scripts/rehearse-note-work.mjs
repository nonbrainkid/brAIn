import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { ActionJournal, workspaceEvent } from '../dist/src/action-journal.js';
import { configuredGoogleOnboarding, GOOGLE_SCOPES } from '../dist/src/google-oauth.js';
import { Inbox } from '../dist/src/inbox.js';
import { noteWorkScope } from '../dist/src/note-work-reminder.js';
import { OneOffReminders } from '../dist/src/one-off-reminders.js';
import { SecondBrain } from '../dist/src/second-brain.js';
import { verifyTaskReminderSource } from '../dist/src/task-deadline-reminder.js';
import { parseTelegramUpdate } from '../dist/src/telegram.js';
import { privacySubject } from '../dist/src/telegram-privacy.js';

const database = new URL(process.env.BRAIN_TEST_DATABASE_URL ?? '');
assert.equal(database.protocol, 'postgresql:');
assert.equal(database.host, '127.0.0.1:55235');
assert.equal(database.username, 'qa_notework');
assert.equal(database.pathname, '/brain_notework');
assert.equal(database.search + database.hash, '');
const withoutModel = process.argv.slice(2).includes('--without-model');

const key = randomBytes(32);
const accountId = 'note-work-fixture-' + randomUUID();
const owner = 7825;
const other = 7826;
const botId = 99452;
const token = `${botId}:fixture`;
const model = 'gemini-fixture-note-work';
const generate = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
const settings = { accountId, senderId: String(owner) };
const subjectOf = (sender) => privacySubject(key, 'telegram', accountId, String(sender));
const subject = subjectOf(owner);
const pool = new pg.Pool({ connectionString: database.href });
const notes = new SecondBrain(pool, key);
const inbox = new Inbox(pool, key);
const journal = new ActionJournal(pool, key);
const reminders = new OneOffReminders(pool, key);
const taskRows = new Map();
const eventRows = new Map();
const calls = { taskWrites: 0, eventWrites: 0, taskReads: 0, eventReads: 0 };
const replies = [];
let update = 0;
let failure;
let worker;
let busy = false;
let availabilityUnavailable = false;
let hideAcceptedEvent = true;
let modelFixture;
let modelCalls = 0;
let voiceDownloads = 0;
const voice = Buffer.alloc(47);
voice.write('OggS');
voice[5] = 2;
voice[26] = 1;
voice[27] = 19;
voice.write('OpusHead', 28);
const dayAt = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const deadline = dayAt(12);
const blockDay = dayAt(11);
const providerList = 'brAInFixtureList01';
const eventsPath = '/calendar/v3/calendars/primary/events';
const expectedSpan = { start: `${blockDay}T09:30:00.000Z`, end: `${blockDay}T10:15:00.000Z` };
const button = (reply, prefix) => {
  const selection = reply.reply_markup?.inline_keyboard?.flat().find(({ callback_data }) => callback_data.startsWith(prefix));
  assert.ok(selection, 'Expected an inline button ' + prefix + ': ' + reply.text);
  return { data: selection.callback_data };
};

function assertPrompt(reply) {
  assert.match(reply.text, /^Задача и рабочий блок\n/u);
  assert.equal(reply.reply_markup?.force_reply, true);
  assert.equal(reply.reply_markup?.inline_keyboard, undefined);
  assert.ok(Number.isSafeInteger(reply.message_id));
}

function replyTo(prompt, content) {
  return { ...content, reply_to_message: {
    message_id: prompt.message_id, chat: { id: Number(prompt.chat_id), type: 'private' },
    from: { id: botId, is_bot: true }, text: prompt.text,
  } };
}

function parsedUpdate(sender, input, id) {
  const from = { id: sender, language_code: 'ru' };
  const chat = { id: sender, type: 'private' };
  const details = typeof input === 'object' && 'data' in input
    ? { callback_query: { id: `fixture${id}`, from, message: { chat }, data: input.data } }
    : { message: { chat, from, date: Math.floor(Date.now() / 1000), ...(typeof input === 'string' ? { text: input } : input) } };
  const event = parseTelegramUpdate({ update_id: id, ...details }, accountId, String(botId));
  assert.ok(event);
  return event;
}

async function send(sender, input, replayUpdateId) {
  const event = parsedUpdate(sender, input, replayUpdateId ?? ++update);
  const before = replies.length;
  await inbox.enqueue(event);
  if (replayUpdateId !== undefined) { await delay(300); assert.equal(replies.length, before); return; }
  for (let i = 0; i < 160; i++) {
    if (failure) throw failure;
    const { rows: [job] } = await pool.query(`SELECT sealed_event IS NULL AS complete, attempts, reply_accepted_at
      FROM ingress_inbox WHERE account_id=$1 AND event_id=$2`, [accountId, event.eventId]);
    if (job?.complete) {
      assert.equal(job.attempts, 1);
      assert.ok(job.reply_accepted_at);
      assert.equal(replies.length, before + 1);
      assert.equal(String(replies.at(-1).chat_id), String(sender));
      return replies.at(-1);
    }
    await delay(100);
  }
  assert.fail('Worker did not complete ' + event.eventId);
}

async function withModel(sender, input, expected) {
  assert.equal(modelFixture, undefined);
  modelFixture = expected;
  const before = modelCalls;
  const reply = await send(sender, input);
  assert.equal(modelFixture, undefined, 'Expected one scoped extractor call.');
  assert.equal(modelCalls, before + 1);
  return reply;
}

try {
  for (const name of Object.keys(process.env)) {
    if (/^(?:GOOGLE_|NOTION_|GEMINI_|TELEGRAM_|GITHUB_)/u.test(name)) delete process.env[name];
  }
  Object.assign(process.env, { DATABASE_URL: database.href, INBOX_ENCRYPTION_KEY: key.toString('base64'),
    TELEGRAM_ACCOUNT_ID: accountId, TELEGRAM_BOT_TOKEN: token, TELEGRAM_ACTIVE_USER_IDS: `${owner},${other}`,
    GOOGLE_OAUTH_CLIENT_ID: 'fixture-work-client', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-work-secret',
    GOOGLE_OAUTH_REDIRECT_URI: 'https://fixture.invalid/oauth/google/callback', TELEGRAM_WORKSPACES_JSON: '{}',
    GEMINI_API_KEY: withoutModel ? '' : 'fixture-only', GEMINI_MODEL: model });

  const seed = (who) => notes.create(subjectOf(who), randomUUID(), { title: 'Expo source',
    body: 'PRIVATE-NOTE-BODY Айдана сказала үш слайда при условии готовности.', source: 'PRIVATE-ORIGINAL',
    transcript: 'PRIVATE-ORIGINAL', mode: 'clean', format: 'audio', tags: ['Экспо'] });
  const source = await seed(owner);
  const changing = await seed(owner);
  const outsider = await seed(other);

  globalThis.fetch = async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? 'GET';
    try {
      if (url.origin === 'https://api.telegram.org') {
        if (url.pathname === `/bot${token}/answerCallbackQuery`) return Response.json({ ok: true, result: true });
        if (url.pathname === `/bot${token}/getFile`) {
          assert.equal(method, 'POST');
          assert.deepEqual(JSON.parse(init.body), { file_id: 'note-work-voice' });
          return Response.json({ ok: true, result: { file_path: 'voice/note-work.oga', file_size: voice.length } });
        }
        if (url.pathname === `/file/bot${token}/voice/note-work.oga`) {
          assert.equal(method, 'GET');
          voiceDownloads++;
          return new Response(voice);
        }
        assert.equal(url.pathname, `/bot${token}/sendMessage`);
        const sent = JSON.parse(init.body);
        const message_id = replies.length + 1;
        replies.push({ ...sent, message_id });
        return Response.json({ ok: true, result: { message_id, chat: { id: Number(sent.chat_id), type: 'private' } } });
      }
      if (url.href === generate) {
        assert.equal(method, 'POST');
        const expected = modelFixture;
        assert.ok(expected, 'An unrelated message or duplicate invoked the model.');
        const payload = JSON.parse(init.body);
        assert.equal(payload.store, false);
        assert.equal(new Headers(init.headers).get('x-goog-api-key'), 'fixture-only');
        const parts = payload.contents.flatMap(({ parts }) => parts);
        assert.equal(payload.contents.length, 1);
        const instructions = payload.systemInstruction.parts.map(({ text }) => text).join('\n');
        assert.match(instructions, /Asia\/Almaty/u);
        assert.doesNotMatch(init.body, /Expo source|PRIVATE-NOTE-BODY|PRIVATE-ORIGINAL|brAInFixtureList01|fixture-work-bearer/u);
        assert.doesNotMatch(init.body, /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/iu);
        if (expected.text) assert.ok(parts.some(({ text }) => text?.includes(expected.text)));
        if (expected.audio) assert.ok(parts.some(({ inlineData }) =>
          inlineData?.mimeType === 'audio/ogg' && inlineData.data === voice.toString('base64')));
        if (expected.exclude) assert.ok(!init.body.includes(expected.exclude));
        if (expected.missing) assert.ok(instructions.includes(`Missing fields: ${JSON.stringify(expected.missing)}`));
        modelFixture = undefined;
        modelCalls++;
        if (expected.status) return new Response(null, { status: expected.status });
        return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({
          transcript: '', title: '', dueDay: '', blockDay: '', startClock: '', endClock: '', ...expected.fields,
        }) }] } }] });
      }
      if (url.href === 'https://oauth2.googleapis.com/token' && method === 'POST') {
        assert.equal(new URLSearchParams(init.body).get('code'), 'fixture-work-code');
        return Response.json({ access_token: 'fixture-work-bearer', refresh_token: 'fixture-work-refresh', token_type: 'Bearer', expires_in: 3600,
          scope: GOOGLE_SCOPES.join(' ') });
      }
      assert.equal(url.origin, url.pathname.startsWith('/tasks/') ? 'https://tasks.googleapis.com' : 'https://www.googleapis.com');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-work-bearer');
      assert.doesNotMatch(init?.body ?? '', /PRIVATE-NOTE-BODY|PRIVATE-ORIGINAL/u);
      if (url.pathname === eventsPath && method === 'GET') {
        if (availabilityUnavailable) return new Response(null, { status: 503 });
        const items = busy ? [{ id: 'other-event', start: { dateTime: expectedSpan.start }, end: { dateTime: expectedSpan.end }, status: 'confirmed' }] : [];
        return Response.json({ accessRole: 'owner', timeZone: 'Asia/Almaty', items });
      }
      if (url.pathname === eventsPath && method === 'POST') {
        calls.eventWrites++;
        const event = JSON.parse(init.body);
        assert.equal(event.visibility, 'private');
        assert.equal(event.attendees, undefined);
        assert.equal(event.description, undefined);
        assert.deepEqual(event.reminders, { useDefault: false });
        assert.equal(url.searchParams.get('sendUpdates'), 'none');
        assert.equal(new Date(event.start.dateTime).toISOString(), expectedSpan.start);
        assert.equal(new Date(event.end.dateTime).toISOString(), expectedSpan.end);
        assert.ok(!eventRows.has(event.id));
        const record = { ...event, status: 'confirmed', organizer: { self: true }, etag: '"calendar-fixture"',
          htmlLink: 'https://calendar.google.com/calendar/event?eid=fixture' };
        eventRows.set(event.id, record);
        // The create response is intact, but independent reads are initially hidden.
        return Response.json(record);
      }
      if (url.pathname.startsWith(`${eventsPath}/`)) {
        const id = url.pathname.slice(eventsPath.length + 1);
        const found = eventRows.get(id);
        assert.ok(found, 'Worker requested an unknown fixture event');
        if (method === 'DELETE') {
          assert.equal(new Headers(init.headers).get('if-match'), found.etag);
          found.status = 'cancelled';
          return new Response(null, { status: 204 });
        }
        assert.equal(method, 'GET');
        calls.eventReads++;
        return hideAcceptedEvent ? new Response(null, { status: 404 }) : Response.json(found);
      }

      if (url.pathname === '/tasks/v1/users/@me/lists') return Response.json({ items: [{ id: providerList, title: 'Fixture Tasks' }] });
      const match = /^\/tasks\/v1\/lists\/([^/]+)\/tasks(?:\/([^/]+))?$/u.exec(url.pathname);
      assert.ok(match, url.pathname);
      const list = decodeURIComponent(match[1]);
      assert.ok(list === '@default' || list === providerList);
      const taskId = match[2];
      if (method === 'POST') {
        calls.taskWrites++;
        assert.equal(list, '@default');
        assert.equal(taskId, undefined);
        const task = JSON.parse(init.body);
        assert.equal(task.due, deadline + 'T00:00:00.000Z');
        assert.equal(task.notes ?? '', '');
        const id = 'fixturetask' + calls.taskWrites;
        const record = { ...task, id, status: 'needsAction', etag: `"task-${id}"`, updated: new Date().toISOString(),
          webViewLink: 'https://tasks.google.com/task/' + id };
        taskRows.set(id, record);
        return Response.json(record);
      }
      if (method === 'DELETE') {
        assert.ok(taskRows.has(taskId));
        assert.equal(new Headers(init.headers).get('if-match'), taskRows.get(taskId).etag);
        taskRows.delete(taskId);
        return new Response(null, { status: 204 });
      }
      assert.equal(method, 'GET');
      if (!taskId) return Response.json({ items: [...taskRows.values()] });
      calls.taskReads++;
      return taskRows.has(taskId) ? Response.json(taskRows.get(taskId)) : new Response(null, { status: 404 });
    } catch (error) { failure = error; throw error; }
  };
  worker = import('../dist/src/worker.js').catch((error) => { failure = error; });
  const onboarding = configuredGoogleOnboarding(pool, key);
  const connect = async (sender) => {
    const onset = await send(sender, '/google');
    const state = new URL(onset.text.split('\n').at(-1)).searchParams.get('state');
    const grant = await onboarding.complete({ state, code: 'fixture-work-code' },
      (identity) => identity.accountId === accountId && identity.senderId === String(sender));
    await send(sender, { data: `gc:${grant.confirmationCode}` });
  };
  await connect(owner);
  const scope = workspaceEvent({ accountId, provider: 'telegram', senderId: String(owner), chatId: String(owner), subjectKey: subject }, noteWorkScope);
  const request = (note, title) => `/note-work ${note.id} | ${title} | ${deadline} | ${blockDay} 14:30-15:15`;
  const title = 'Подготовить slides для Expo';
  const card = await send(owner, `/note-show ${source.id}`);
  const initial = await send(owner, button(card, 'n:w:'));
  if (withoutModel) assert.match(initial.text, new RegExp(`/note-work ${source.id}`, 'u'));
  else assertPrompt(initial);
  await send(owner, request(outsider, title));
  await send(owner, { text: request(source, title), forward_origin: {} });
  assert.equal(calls.taskWrites + calls.eventWrites, 0);

  const stale = button(await send(owner, request(changing, 'Устаревшая версия')), 'c:');
  await send(owner, `/note-correct ${changing.id} Исправленная заметка`);
  await send(owner, stale);
  assert.equal(calls.taskWrites + calls.eventWrites, 0);

  const preview = await send(owner, request(source, title));
  assert.match(preview.text, /Google Tasks/u);
  assert.match(preview.text, /Google Calendar/u);
  assert.match(preview.text, /14:30.*15:15/u);
  assert.equal(calls.taskWrites + calls.eventWrites, 0);
  const confirm = button(preview, 'c:');
  const actionId = confirm.data.slice(2);
  await send(other, confirm);
  assert.equal(calls.taskWrites + calls.eventWrites, 0);
  const partial = await send(owner, confirm);
  assert.equal(calls.taskWrites, 1);
  assert.equal(calls.eventWrites, 1);
  assert.ok(calls.taskReads > 0 && calls.eventReads > 0);
  assert.doesNotMatch(partial.text, /PRIVATE-NOTE-BODY|PRIVATE-ORIGINAL/u);
  assert.deepEqual((await journal.get(scope, actionId)).results.map(({ stage }) => stage), ['applied', 'dispatched']);

  hideAcceptedEvent = false;
  const receipt = await send(owner, confirm);
  assert.deepEqual((await journal.get(scope, actionId)).results.map(({ stage }) => stage), ['applied', 'applied']);
  assert.match(receipt.text, new RegExp(`/note-work-remind ${actionId}`, 'u'));
  assert.equal(calls.taskWrites + calls.eventWrites, 2);

  const remind = `/note-work-remind ${actionId} 1 19:00`;
  await send(other, remind);
  const before = update + 1;
  await send(owner, remind);
  await send(owner, remind, before);
  const { rows: [alert] } = await pool.query('SELECT id, scheduled_at, state FROM one_off_reminders WHERE subject_key=$1', [subject]);
  assert.equal(alert.state, 'pending');
  assert.equal(new Date(alert.scheduled_at).toISOString(), `${dayAt(11)}T14:00:00.000Z`);
  const alerts = [];
  const google = await onboarding.get(settings);
  const scheduler = () => reminders.dispatch(subject, async () => true, async (text) => { alerts.push(text); },
    () => new Date(alert.scheduled_at), (taskSource) => {
      assert.equal(taskSource.listId, providerList);
      assert.equal(taskSource.taskId, [...taskRows.keys()][0]);
      return verifyTaskReminderSource(taskSource, google);
    });
  await scheduler();
  await scheduler();
  assert.equal(alerts.length, 1);
  assert.ok(alerts[0].includes(title));

  busy = true;
  const blocked = button(await send(owner, request(source, 'Занятый блок')), 'c:');
  await send(owner, blocked);
  assert.equal(calls.taskWrites, 2);
  assert.equal(calls.eventWrites, 1);
  const blockedAction = await journal.get(scope, blocked.data.slice(2));
  assert.equal(blockedAction.results[0].stage, 'applied');
  assert.equal(blockedAction.results[1].blockedBy, 'busy');
  await send(owner, `/note-work-remind ${blockedAction.id} 1 20:00`);
  taskRows.get('fixturetask2').status = 'completed';
  const suppressedAt = new Date(`${dayAt(11)}T15:00:00.000Z`);
  await reminders.dispatch(subject, async () => true, async () => assert.fail('A completed task cannot send this reminder'),
    () => suppressedAt, (taskSource) => verifyTaskReminderSource(taskSource, google));
  const { rows: [suppressed] } = await pool.query(`SELECT task_source_changed FROM one_off_reminders WHERE subject_key=$1 AND scheduled_at=$2`,
    [subject, suppressedAt]);
  assert.equal(suppressed.task_source_changed, true);

  const erase = button(await send(owner, `/note-forget ${source.id}`), 'nf:');
  await send(owner, erase);
  assert.equal((await journal.get(scope, actionId)).noteWork, null);
  busy = false;
  await send(owner, blocked);
  assert.equal(calls.eventWrites, 1);
  const survivingTaskReminder = new Date(`${dayAt(11)}T16:00:00.000Z`);
  await send(owner, `/note-work-remind ${actionId} 1 21:00`);
  const { rows: [afterForget] } = await pool.query('SELECT state FROM one_off_reminders WHERE subject_key=$1 AND scheduled_at=$2',
    [subject, survivingTaskReminder]);
  assert.equal(afterForget.state, 'pending');
  for (const index of [0, 1]) await send(owner, button(receipt, `u:${actionId}:${index}`));
  assert.ok([...eventRows.values()].every(({ status }) => status === 'cancelled'));
  assert.ok(![...taskRows.values()].some((task) => task.title === title));

  const retrySource = await seed(owner);
  const retryConfirm = button(await send(owner, request(retrySource, 'Повтор проверки календаря')), 'c:');
  const retryActionId = retryConfirm.data.slice(2);
  availabilityUnavailable = true;
  const retryReceipt = await send(owner, retryConfirm);
  assert.equal(button(retryReceipt, 'c:').data, retryConfirm.data);
  assert.deepEqual([calls.taskWrites, calls.eventWrites], [3, 1]);
  assert.equal((await journal.get(scope, retryActionId)).results[1].blockedBy, 'availability-unavailable');
  availabilityUnavailable = false;
  const resumed = await send(owner, button(retryReceipt, 'c:'));
  assert.deepEqual([calls.taskWrites, calls.eventWrites], [3, 2]);
  assert.deepEqual((await journal.get(scope, retryActionId)).results.map(({ stage }) => stage), ['applied', 'applied']);
  for (const index of [0, 1]) await send(owner, button(resumed, `u:${retryActionId}:${index}`));

  if (!withoutModel) {
    await connect(other);
    const openPrompt = async (note) => {
      const reply = await send(owner, button(await send(owner, `/note-show ${note.id}`), 'n:w:'));
      assertPrompt(reply);
      return reply;
    };
    const assertNoPreview = (reply) => {
      assert.ok(!reply.reply_markup?.inline_keyboard?.flat().some(({ callback_data }) => callback_data.startsWith('c:')));
    };
    const verifyPair = async (preview, note, expectedTitle, writesBefore) => {
      assert.match(preview.text, /Google Tasks/u);
      assert.match(preview.text, /Google Calendar/u);
      assert.match(preview.text, /14:30.*15:15/u);
      assert.ok(preview.text.includes(expectedTitle) && preview.text.includes(`/note-show ${note.id}`));
      assert.doesNotMatch(preview.text, /PRIVATE-NOTE-BODY|PRIVATE-ORIGINAL/u);
      assert.deepEqual([calls.taskWrites, calls.eventWrites], writesBefore);
      const approve = button(preview, 'c:');
      const planId = approve.data.slice(2);
      const applied = await send(owner, approve);
      const approvedWrites = writesBefore.map((count) => count + 1);
      assert.deepEqual([calls.taskWrites, calls.eventWrites], approvedWrites);
      assert.deepEqual((await journal.get(scope, planId)).results.map(({ stage }) => stage), ['applied', 'applied']);
      assert.equal([...taskRows.values()].filter(({ title }) => title === expectedTitle).length, 1);
      assert.equal([...eventRows.values()].filter(({ summary }) => summary === expectedTitle).length, 1);
      await send(owner, approve);
      assert.deepEqual([calls.taskWrites, calls.eventWrites], approvedWrites);
      for (const index of [0, 1]) await send(owner, button(applied, `u:${planId}:${index}`));
    };
    const mixedTitle = 'Expo-ға slides дайындау';
    const words = `Тапсырма «${mixedTitle}», дедлайн ${deadline}. Work block ${blockDay} с 14:30 до 15:15.`;
    const conversational = await openPrompt(retrySource);
    const authored = replyTo(conversational, { text: words });
    assert.equal(parsedUpdate(owner, authored, update + 1).noteWorkPromptMessageId, conversational.message_id);
    assert.equal(parsedUpdate(owner, { ...authored, forward_origin: {} }, update + 1).noteWorkPromptMessageId, undefined);
    assert.equal(parsedUpdate(other, authored, update + 1).noteWorkPromptMessageId, undefined);
    assert.equal(parsedUpdate(owner, { ...authored, reply_to_message: { ...authored.reply_to_message,
      from: { id: other, is_bot: false } } }, update + 1).noteWorkPromptMessageId, undefined);
    const forwarded = replyTo(conversational, { text: '/help', forward_origin: {} });
    assertNoPreview(await send(owner, forwarded));
    const unrelated = await send(owner, '/settings');
    assert.match(unrelated.text, /Google: connected/u);
    const copied = { ...authored, reply_to_message: { ...authored.reply_to_message, chat: { id: other, type: 'private' } } };
    const foreign = await send(other, copied);
    assert.match(foreign.text, /использован или истёк/u);
    assertNoPreview(foreign);
    assert.equal(modelCalls, 0);

    const textUpdate = update + 1;
    const previewFromText = await withModel(owner, authored, { text: words,
      fields: { title: mixedTitle, dueDay: deadline, blockDay, startClock: '14:30', endClock: '15:15' } });
    await send(owner, authored, textUpdate);
    assert.equal(modelCalls, 1);
    assertNoPreview(await send(owner, authored));
    assert.equal(modelCalls, 1);
    await verifyPair(previewFromText, retrySource, mixedTitle, [3, 2]);

    const voiceTitle = 'Собрать demo draft';
    const heard = `Создай задачу «${voiceTitle}» с дедлайном ${deadline}, work block ${blockDay} с 14:30.`;
    const voicePrompt = await openPrompt(retrySource);
    const fromVoice = replyTo(voicePrompt, { voice: { file_id: 'note-work-voice', duration: 5 } });
    assert.equal(parsedUpdate(owner, fromVoice, update + 1).noteWorkPromptMessageId, voicePrompt.message_id);
    const clarification = await withModel(owner, fromVoice, { audio: true, fields: {
      transcript: heard, title: voiceTitle, dueDay: deadline, blockDay, startClock: '14:30',
    } });
    assert.equal(voiceDownloads, 1);
    assertPrompt(clarification);
    assert.match(clarification.text, /конец|заканчивается|окончан/u);
    assertNoPreview(clarification);
    assert.deepEqual([calls.taskWrites, calls.eventWrites], [4, 3]);
    const short = 'до 15:15';
    const previewFromVoice = await withModel(owner, replyTo(clarification, { text: short }), {
      text: short, exclude: voiceTitle, missing: ['endClock'], fields: { endClock: '15:15' },
    });
    await verifyPair(previewFromVoice, retrySource, voiceTitle, [4, 3]);

    const oldPrompt = await openPrompt(changing);
    await send(owner, `/note-correct ${changing.id} Запись изменилась после открытия подсказки`);
    const stalePromptReply = await send(owner, replyTo(oldPrompt, { text: words }));
    assert.match(stalePromptReply.text, /Заметка изменилась/u);
    assertNoPreview(stalePromptReply);
    const expired = await openPrompt(retrySource);
    const { rowCount: expiring } = await pool.query(`UPDATE pending_clarifications SET expires_at=statement_timestamp()-interval '1 second'
      WHERE subject_key=$1 AND reply_key IS NULL`, [subject]);
    assert.ok(expiring > 0);
    const expiredPromptReply = await send(owner, replyTo(expired, { text: words }));
    assert.match(expiredPromptReply.text, /использован или истёк/u);
    assertNoPreview(expiredPromptReply);
    assert.equal(modelCalls, 3);

    const outage = await openPrompt(retrySource);
    const fallback = await withModel(owner, replyTo(outage, { text: words }), { text: words, status: 503 });
    assert.match(fallback.text, /\/note-work/u);
    assertNoPreview(fallback);

    const ambiguousPrompt = await openPrompt(retrySource);
    const ambiguousWords = `${words} Или перенеси дедлайн на ${dayAt(13)}.`;
    const needsClarification = await withModel(owner, replyTo(ambiguousPrompt, { text: ambiguousWords }), {
      text: ambiguousWords, fields: { title: mixedTitle, dueDay: deadline, blockDay, startClock: '14:30', endClock: '15:15' },
    });
    assertPrompt(needsClarification);
    assertNoPreview(needsClarification);
    const stillIncomplete = await withModel(owner, replyTo(needsClarification, { text: short }), {
      text: short, fields: { endClock: '15:15' },
    });
    assert.match(stillIncomplete.text, /\/note-work/u);
    assert.equal(stillIncomplete.reply_markup?.force_reply, undefined);
    assertNoPreview(stillIncomplete);
    assert.deepEqual([calls.taskWrites, calls.eventWrites], [5, 4]);
  }

  console.log(JSON.stringify({ normalTelegramWorker: true, modelCalls, withoutModel,
    transports: withoutModel ? 'simulated Telegram and Google' : 'simulated Telegram, Gemini, and Google', postgres: 'real disposable',
    noteSelectedFromCard: true, twoDestinationsPreviewed: true, staleAndForeignDenied: true, providerReadsRequired: true,
    oneTaskAndPrivateBlockVerified: true, partialCalendarConflict: true, replayMadeNoDuplicates: true, retryAvailabilityMakesNoDuplicateTask: true,
    exactTaskReminderOnce: true, completedTaskReminderSuppressed: true, forgetBlocksUnsentAndKeepsUndo: true,
    explicitReminderForSurvivingProviderTaskAfterForget: true, ...(!withoutModel ? { mixedTextFromExactPrompt: true,
      syntheticOggWithMockTranscriptAndShortClarification: true, beforeConfirmationProviderWrites: 0,
      expiredStaleForeignAndForwardedPromptRejected: true, unrelatedRoutingPreserved: true,
      duplicatePromptAndConfirmationFenced: true, modelOutageKeptTypedFallback: true, ambiguousRequestAsksOnce: true } : {}) }));
} finally {
  if (worker) { process.emit('SIGTERM'); await worker; }
  await pool.end();
}
