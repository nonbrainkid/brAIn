import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { Inbox } from '../dist/src/inbox.js';
import { JobLeaseLostError } from '../dist/src/job-lease.js';
import { SecondBrain } from '../dist/src/second-brain.js';
import { parseTelegramUpdate } from '../dist/src/telegram.js';
import { privacySubject } from '../dist/src/telegram-privacy.js';

const database = new URL(process.env.BRAIN_TEST_DATABASE_URL ?? '');
assert.equal(database.protocol, 'postgresql:');
assert.equal(database.host, '127.0.0.1:55226', 'Use the disposable fixture database.');
assert.equal(database.username, 'qa_links');
assert.equal(database.pathname, '/brain_links');
assert.equal(database.search, '');

const accountId = 'note-links-fixture-' + randomUUID();
const owner = 7651;
const otherOwner = 7652;
const key = randomBytes(32);
const token = '99317:fixture';
const subject = (sender) => privacySubject(key, 'telegram', accountId, String(sender));
const pool = new pg.Pool({ connectionString: database.href });
const inbox = new Inbox(pool, key);
const notes = new SecondBrain(pool, key);
const replies = [];
let running;
let workerFailure;
let unexpectedRequest;
let updateId = 0;

async function send(sender, input) {
  const chat = { id: sender, type: 'private' };
  const from = { id: sender };
  const update = typeof input === 'string' || input.forwarded
    ? { message: { chat, from, date: Math.floor(Date.now() / 1000),
      ...(typeof input === 'string' ? { text: input } : { text: input.forwarded, forward_origin: {} }) } }
    : { callback_query: { id: 'fixture:' + updateId, from, message: { chat }, data: input.data } };
  const event = parseTelegramUpdate({ update_id: ++updateId, ...update }, accountId, '99317');
  assert.ok(event);
  const before = replies.length;
  await inbox.enqueue(event);
  for (let i = 0; i < 120; i++) {
    if (workerFailure) throw workerFailure;
    if (unexpectedRequest) throw unexpectedRequest;
    const { rows: [job] } = await pool.query(`
      SELECT sealed_event IS NULL AS complete, attempts, reply_accepted_at
      FROM ingress_inbox WHERE account_id = $1 AND event_id = $2
    `, [accountId, event.eventId]);
    if (job?.complete) {
      assert.equal(job.attempts, 1);
      assert.ok(job.reply_accepted_at);
      assert.equal(replies.length, before + 1);
      assert.equal(String(replies[before].chat_id), String(sender));
      return replies[before];
    }
    await delay(100);
  }
  assert.fail('The fixture worker did not complete Telegram update ' + event.eventId);
}

const buttons = (reply) => reply.reply_markup?.inline_keyboard.flat() ?? [];
const links = (sender, id) => send(sender, '/note-links ' + id);
async function linkCount(sender) {
  const { rows: [row] } = await pool.query('SELECT count(*)::int AS count FROM second_brain_note_links WHERE subject_key=$1', [subject(sender)]);
  return row.count;
}

try {
  for (const name of Object.keys(process.env)) {
    if (/^(?:GOOGLE_|NOTION_|GEMINI_|TELEGRAM_)/u.test(name)) delete process.env[name];
  }
  Object.assign(process.env, {
    DATABASE_URL: database.href,
    INBOX_ENCRYPTION_KEY: key.toString('base64'),
    TELEGRAM_ACCOUNT_ID: accountId,
    TELEGRAM_BOT_TOKEN: token,
    TELEGRAM_ACTIVE_USER_IDS: `${owner},${otherOwner}`,
    TELEGRAM_WORKSPACES_JSON: '{}',
  });
  const seed = (sender, title, tags, text = title) => notes.create(subject(sender), randomUUID(), {
    title, source: text, body: text, tags, format: 'text', mode: 'clean',
  });
  const expo = await seed(owner, 'Подготовка к выставке', ['Экспо 2026'], 'Собрать форму и зарегистрироваться.');
  const slides = await seed(owner, 'Слайды для проекта', ['экспо 2026'], 'Айдана готовит три слайда.');
  const other = await seed(owner, 'Случайное совпадение', ['Экспо'], 'Фраза Экспо 2026 встречается только в тексте.');
  const privateNotes = await seed(otherOwner, 'Чужой план выставки', ['Экспо 2026']);
  const otherPlan = await seed(otherOwner, 'Запись второго владельца', []);

  globalThis.fetch = async (input, init) => {
    const { origin, pathname } = new URL(input);
    try {
      assert.equal(origin, 'https://api.telegram.org', 'Note links use the local vault.');
      assert.equal(init?.method, 'POST');
      if (pathname === `/bot${token}/answerCallbackQuery`) return Response.json({ ok: true, result: true });
      assert.equal(pathname, `/bot${token}/sendMessage`);
      const body = JSON.parse(init.body);
      assert.ok([owner, otherOwner].includes(Number(body.chat_id)));
      replies.push(body);
      return Response.json({ ok: true, result: { message_id: replies.length } });
    } catch (error) {
      unexpectedRequest = error;
      throw error;
    }
  };
  running = import('../dist/src/worker.js').catch((error) => { workerFailure = error; });

  assert.match((await send(owner, `/note-tags ${expo.id} Экспо 2026, Narxoz`)).text, /Экспо 2026.*Narxoz/u);
  const shown = await send(owner, '/note-show ' + expo.id);
  const relatedButton = buttons(shown).find(({ text }) => /связ/i.test(text));
  assert.ok(relatedButton, 'A note opens its links without typing a command.');
  const suggestions = await send(owner, { data: relatedButton.callback_data });
  assert.match(suggestions.text, /Слайды для проекта/u);
  assert.match(suggestions.text, /Экспо 2026/iu);
  assert.doesNotMatch(suggestions.text, /Случайное совпадение|Чужой план|три слайда/u);
  const openSlides = buttons(suggestions).find(({ callback_data }) => callback_data === `n:s:${slides.id}`);
  assert.ok(openSlides, 'Related notes can open directly from their result.');
  assert.match((await send(owner, { data: openSlides.callback_data })).text, /Айдана готовит три слайда/u);

  const link = `/note-link ${expo.id} ${slides.id}`;
  await send(owner, { forwarded: link });
  await send(otherOwner, link);
  await send(owner, `/note-link ${expo.id} ${privateNotes.id}`);
  await send(owner, `/note-link ${expo.id} ${expo.id}`);
  assert.equal(await linkCount(owner), 0);
  assert.doesNotMatch((await send(otherOwner, { data: relatedButton.callback_data })).text, /Подготовка к выставке|Слайды для проекта/u);
  await assert.rejects(notes.setNoteLink(subject(owner), expo.id, slides.id, true, new Date().toISOString(),
    async () => { throw new JobLeaseLostError(); }), JobLeaseLostError);
  assert.equal(await linkCount(owner), 0);

  await send(owner, link);
  await send(owner, link);
  assert.equal(await linkCount(owner), 1);
  await send(owner, `/note-link ${slides.id} ${other.id}`);
  await send(otherOwner, `/note-link ${privateNotes.id} ${otherPlan.id}`);
  const backlinks = await links(owner, slides.id);
  assert.match(backlinks.text, /Подготовка к выставке/u);
  assert.match(backlinks.text, /Случайное совпадение/u);
  assert.deepEqual((await notes.linkedNotes(subject(owner), slides.id)).incoming, [{ id: expo.id, title: expo.title }]);
  assert.deepEqual((await notes.linkedNotes(subject(owner), slides.id)).outgoing, [{ id: other.id, title: other.title }]);
  assert.equal((await notes.get(subject(owner), slides.id)).lastEditedAt, slides.lastEditedAt);
  await notes.update(subject(owner), other.id, { status: 'cancelled' });
  assert.deepEqual((await notes.linkedNotes(subject(owner), slides.id)).outgoing, []);
  assert.equal(await notes.linkedNotes(subject(owner), other.id), null);
  await send(owner, `/note-link ${expo.id} ${other.id}`);
  assert.equal(await linkCount(owner), 2);
  await notes.update(subject(owner), other.id, { status: 'open' });

  await notes.update(subject(owner), slides.id, { title: 'Обновлённая презентация' }, slides.lastEditedAt);
  assert.match((await send(owner, { data: relatedButton.callback_data })).text, /Обновлённая презентация/u);
  const unlink = `/note-unlink ${expo.id} ${slides.id}`;
  await send(owner, unlink);
  await send(owner, unlink);
  assert.equal(await linkCount(owner), 1);
  assert.deepEqual((await notes.linkedNotes(subject(owner), slides.id)).incoming, []);
  await send(owner, link);

  const preview = await send(owner, '/note-forget ' + slides.id);
  const forget = buttons(preview).find(({ callback_data }) => callback_data.startsWith('nf:'));
  assert.ok(forget);
  assert.match((await send(owner, { data: forget.callback_data })).text, /удалена из памяти/u);
  assert.equal(await linkCount(owner), 0);
  assert.equal(await linkCount(otherOwner), 1);
  assert.equal(await notes.get(subject(owner), slides.id), null);
  assert.doesNotMatch((await links(owner, expo.id)).text, /Обновлённая презентация/u);
  assert.match((await links(otherOwner, privateNotes.id)).text, /Запись второго владельца/u);
  console.log(JSON.stringify({ compiledTelegramWorker: true, simulatedTelegram: true, livePostgres: true,
    replies: replies.length, sharedTags: true, directedLinks: true, rename: true, idempotent: true,
    ownerIsolation: true, lostLeaseRejected: true, archivedHidden: true, forgetCascades: true, modelCalls: 0 }));
} finally {
  if (running) {
    process.emit('SIGTERM');
    await running;
  }
  await pool.end();
}
