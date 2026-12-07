import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { unzipSync } from 'fflate';
import { Inbox } from '../dist/src/inbox.js';
import { SecondBrain } from '../dist/src/second-brain.js';
import { parseTelegramUpdate } from '../dist/src/telegram.js';
import { privacySubject } from '../dist/src/telegram-privacy.js';

const database = new URL(process.env.BRAIN_TEST_DATABASE_URL ?? '');
assert.equal(database.protocol, 'postgresql:');
assert.equal(database.host, '127.0.0.1:55226', 'Use the disposable fixture database.');
assert.equal(database.username, 'qa_export');
assert.equal(database.pathname, '/brain_export');
assert.equal(database.search, '');

const account = 'note-export-fixture-' + randomUUID();
const owner = 7621;
const stranger = 7622;
const key = randomBytes(32);
const token = '99327:fixture';
const subject = (sender) => privacySubject(key, 'telegram', account, String(sender));
const pool = new pg.Pool({ connectionString: database.href });
const notes = new SecondBrain(pool, key);
const inbox = new Inbox(pool, key);
const documents = [];
const text = [];
let updateId = 0;
let running;
let failure;
let delivery;

async function send(sender, input, { accepted = true, attempts = 1 } = {}) {
  const chat = { id: sender, type: 'private' };
  const from = { id: sender };
  const payload = typeof input === 'string' || input.forwarded
    ? { message: { chat, from, date: Math.floor(Date.now() / 1000),
      ...(typeof input === 'string' ? { text: input } : { text: input.forwarded, forward_origin: {} }) } }
    : { callback_query: { id: 'fixture:' + updateId, from, message: { chat }, data: input.data } };
  const event = parseTelegramUpdate({ update_id: ++updateId, ...payload }, account, '99327');
  assert.ok(event);
  await inbox.enqueue(event);
  for (let i = 0; i < 160; i++) {
    if (failure) throw failure;
    const { rows: [job] } = await pool.query(`SELECT sealed_event IS NULL AS complete, attempts, reply_accepted_at
      FROM ingress_inbox WHERE account_id=$1 AND event_id=$2`, [account, event.eventId]);
    if (job?.complete) {
      assert.equal(job.attempts, attempts);
      assert.equal(Boolean(job.reply_accepted_at), accepted);
      return;
    }
    await delay(100);
  }
  assert.fail('The worker did not finish export fixture update ' + event.eventId);
}

try {
  for (const name of Object.keys(process.env)) {
    if (/^(?:GOOGLE_|NOTION_|GEMINI_|TELEGRAM_)/u.test(name)) delete process.env[name];
  }
  Object.assign(process.env, { DATABASE_URL: database.href, INBOX_ENCRYPTION_KEY: key.toString('base64'),
    TELEGRAM_ACCOUNT_ID: account, TELEGRAM_BOT_TOKEN: token, TELEGRAM_ACTIVE_USER_IDS: `${owner},${stranger}`,
    TELEGRAM_WORKSPACES_JSON: '{}' });
  const create = (sender, title, body, tags, original) => notes.create(subject(sender), randomUUID(), {
    title, body, tags, source: original ?? body, ...(original ? { transcript: original } : {}),
    mode: 'clean', format: original ? 'audio' : 'text',
  });
  const first = await create(owner, 'План Expo', 'Айдана готовит 3 слайда.', ['Экспо 2026', 'Research'], 'Три слайда. ORIGINAL-FIXTURE-7684');
  const second = await create(owner, 'План Expo', 'Слайды для жюри. Келісім әлі жоқ.', ['Экспо 2026']);
  const unselected = await create(owner, 'Вне экспорта', 'UNSELECTED-FIXTURE', ['Экспо 2026']);
  const foreign = await create(stranger, 'Чужая заметка', 'FOREIGN-FIXTURE', ['Экспо 2026']);
  assert.equal(await notes.setNoteLink(subject(owner), first.id, second.id, true, new Date().toISOString(), async () => {}), 'linked');
  assert.equal(await notes.setNoteLink(subject(owner), first.id, unselected.id, true, new Date().toISOString(), async () => {}), 'linked');

  globalThis.fetch = async (input, options) => {
    const { origin, pathname } = new URL(input);
    try {
      assert.equal(origin, 'https://api.telegram.org');
      if (pathname === `/bot${token}/answerCallbackQuery`) return Response.json({ ok: true, result: true });
      if (pathname === `/bot${token}/sendDocument`) {
        assert.equal(options.method, 'POST');
        const form = options.body;
        assert.ok(form instanceof FormData);
        assert.equal(form.get('chat_id'), String(owner));
        const file = form.get('document');
        assert.ok(file instanceof File);
        documents.push({ filename: file.name, type: file.type, bytes: new Uint8Array(await file.arrayBuffer()) });
        if (delivery === 'first-429') {
          delivery = undefined;
          return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 1 } }, { status: 429 });
        }
        if (delivery === 'uncertain') throw new Error('Simulate a lost Telegram response after uploading the file.');
        return Response.json({ ok: true, result: { message_id: documents.length, chat: { id: owner, type: 'private' } } });
      }
      assert.equal(pathname, `/bot${token}/sendMessage`);
      text.push(JSON.parse(options.body));
      return Response.json({ ok: true, result: { message_id: text.length } });
    } catch (error) {
      if (delivery !== 'uncertain') failure = error;
      throw error;
    }
  };
  running = import('../dist/src/worker.js').catch((error) => { failure = error; });

  await send(owner, '/note-show ' + first.id);
  const exportButton = text.at(-1).reply_markup.inline_keyboard.flat().find(({ callback_data }) => callback_data === `n:x:${first.id}`);
  assert.ok(exportButton);
  await send(owner, { data: exportButton.callback_data });
  const single = documents.at(-1);
  const utf8 = (bytes) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  assert.equal(single.filename, `note-${first.id}.md`);
  assert.match(single.type, /^text\/markdown/u);
  assert.match(utf8(single.bytes), /Айдана готовит 3 слайда/u);
  assert.doesNotMatch(utf8(single.bytes), /ORIGINAL-FIXTURE|\[\[note-/u);

  const batchCommand = `/note-export ${first.id} ${second.id}`;
  await send(owner, batchCommand);
  const archive = documents.at(-1);
  assert.equal(archive.type, 'application/zip');
  assert.match(archive.filename, /\.zip$/u);
  const files = unzipSync(archive.bytes);
  assert.deepEqual(Object.keys(files).sort(), [`note-${first.id}.md`, `note-${second.id}.md`].sort());
  const exportedFirst = utf8(files[`note-${first.id}.md`]);
  const exportedSecond = utf8(files[`note-${second.id}.md`]);
  assert.ok(exportedFirst.includes(`[[note-${second.id}`));
  assert.doesNotMatch(exportedSecond, /\[\[note-/u);
  assert.doesNotMatch(exportedFirst, new RegExp(`ORIGINAL-FIXTURE|UNSELECTED-FIXTURE|${unselected.id}|FOREIGN-FIXTURE`, 'u'));
  assert.match(exportedFirst, /Экспо[- ]2026/u);

  await send(owner, `/note-export ${first.id} --original`);
  assert.match(utf8(documents.at(-1).bytes), /ORIGINAL-FIXTURE-7684/u);
  const beforeDenied = documents.length;
  await send(stranger, { data: exportButton.callback_data });
  await send(owner, `/note-export ${first.id} ${foreign.id}`);
  await send(owner, { forwarded: batchCommand });
  await notes.update(subject(owner), unselected.id, { status: 'cancelled' }, unselected.lastEditedAt);
  await send(owner, `/note-export ${first.id} ${unselected.id}`);
  assert.equal(documents.length, beforeDenied);

  delivery = 'first-429';
  await send(owner, batchCommand, { attempts: 2 });
  assert.equal(documents.length, beforeDenied + 2);
  assert.deepEqual(documents.at(-2).bytes, documents.at(-1).bytes);
  delivery = 'uncertain';
  await send(owner, `/note-export ${first.id}`, { accepted: false });
  delivery = undefined;
  assert.equal(documents.length, beforeDenied + 3);
  assert.match(text.at(-1).text, /Telegram не подтвердил доставку/u);
  await send(owner, '/notes');
  assert.match(text.at(-1).text, /План Expo/u);

  await notes.update(subject(owner), second.id, { title: 'Слайды после переименования' }, second.lastEditedAt);
  await send(owner, batchCommand);
  const updated = documents.at(-1);
  const renamed = unzipSync(updated.bytes);
  assert.deepEqual(Object.keys(renamed).sort(), Object.keys(files).sort());
  assert.match(utf8(renamed[`note-${second.id}.md`]), /Слайды после переименования/u);

  const scratch = new URL('../.runtime/', import.meta.url);
  await mkdir(scratch, { recursive: true });
  const evidence = await mkdtemp(fileURLToPath(new URL('note-export-proof-', scratch)));
  await writeFile(evidence + '/linked-notes.zip', updated.bytes);
  console.log(JSON.stringify({ normalTelegramWorker: true, telegram: 'simulated', postgres: 'real disposable',
    markdown: true, zip: true, sourceOptIn: true, foreignForwardedAndArchivedDenied: true, stableLinksAfterRename: true,
    retryAfter429: true, uncertainSendNotRetried: true, evidence }));
} finally {
  if (running) {
    process.emit('SIGTERM');
    await running;
  }
  await pool.end();
}
