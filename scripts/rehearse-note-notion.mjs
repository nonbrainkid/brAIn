import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { Inbox } from '../dist/src/inbox.js';
import { notionPublicationLinkLabel } from '../dist/src/note-notion-api.js';
import { NotionPublicationStore } from '../dist/src/note-notion-store.js';
import { SecondBrain } from '../dist/src/second-brain.js';
import { parseTelegramUpdate } from '../dist/src/telegram.js';
import { privacySubject } from '../dist/src/telegram-privacy.js';

const database = new URL(process.env.BRAIN_TEST_DATABASE_URL ?? '');
assert.equal(database.protocol, 'postgresql:');
assert.equal(database.host, '127.0.0.1:55231');
assert.equal(database.username, 'qa_publish');
assert.equal(database.pathname, '/brain_publish');
assert.equal(database.search + database.hash, '');

const accountId = 'note-notion-fixture-' + randomUUID();
const owner = 7801;
const outsider = 7802;
const key = randomBytes(32);
const token = '99418:fixture';
const notionToken = 'fixture-notion-token';
const sources = { meeting: randomUUID(), task: randomUUID(), note: randomUUID() };
const subject = (sender) => privacySubject(key, 'telegram', accountId, String(sender));
const pool = new pg.Pool({ connectionString: database.href });
const secondBrain = new SecondBrain(pool, key);
const publications = new NotionPublicationStore(pool, key);
const inbox = new Inbox(pool, key);
const replies = [];
const pages = new Map();
const blocks = new Map();
const sourceProperties = { Name: { type: 'title' }, Details: { type: 'rich_text' }, 'brAIn Action ID': { type: 'rich_text' } };
const attempts = { setup: 0, create: 0, append: 0 };
let updateId = 0;
let running;
let failure;
let loseCreate = true;
let loseAppend = true;
let rateLimitTitle;
let invisibleTitle;

const list = (results) => Response.json({ object: 'list', results, has_more: false, next_cursor: null });
const source = () => Response.json({ object: 'data_source', id: sources.note, in_trash: false, properties: sourceProperties });
const htmlText = (parts) => parts.map(({ plain_text }) => plain_text).join('');
const notionParts = (parts) => parts.map((part) => ({ ...part, plain_text: part.text?.content ?? 'Fixture target' }));

async function send(sender, input) {
  const from = { id: sender, language_code: 'ru' };
  const chat = { id: sender, type: 'private' };
  const payload = typeof input === 'string' || input.forwarded
    ? { message: { chat, from, date: Math.floor(Date.now() / 1000),
      ...(typeof input === 'string' ? { text: input } : { text: input.forwarded, forward_origin: {} }) } }
    : { callback_query: { id: 'fixture:' + updateId, from, message: { chat }, data: input.data } };
  const event = parseTelegramUpdate({ update_id: ++updateId, ...payload }, accountId, '99418');
  assert.ok(event);
  const before = replies.length;
  await inbox.enqueue(event);
  for (let i = 0; i < 300; i++) {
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
  assert.fail('Worker did not finish ' + event.eventId);
}

try {
  for (const name of Object.keys(process.env)) {
    if (/^(?:GOOGLE_|NOTION_|GEMINI_|TELEGRAM_)/u.test(name)) delete process.env[name];
  }
  Object.assign(process.env, { DATABASE_URL: database.href, INBOX_ENCRYPTION_KEY: key.toString('base64'),
    TELEGRAM_ACCOUNT_ID: accountId, TELEGRAM_BOT_TOKEN: token, TELEGRAM_ACTIVE_USER_IDS: `${owner},${outsider}`,
    TELEGRAM_WORKSPACES_JSON: JSON.stringify({ [owner]: { token: notionToken, dataSourceIds: sources, timezone: 'Asia/Almaty' } }) });
  const createNote = (sender, title, body, tags = [], transcript) => secondBrain.create(subject(sender), randomUUID(), {
    title, body, tags, source: transcript ?? body, ...(transcript ? { transcript } : {}), mode: 'clean', format: transcript ? 'audio' : 'text',
  });
  const first = await createNote(owner, 'Expo notes', 'Айдана · ' + 'а'.repeat(1989) + '🧠'.repeat(2000), ['Экспо', 'Research'], 'ORIGINAL-FIXTURE-DO-NOT-PUBLISH');
  const second = await createNote(owner, 'Expo notes', 'Three slides. Шарт: prototype ready.', ['Экспо']);
  const outside = await createNote(owner, 'Unselected', 'UNSELECTED-FIXTURE');
  const foreign = await createNote(outsider, 'Foreign', 'FOREIGN-FIXTURE');
  for (const [from, to] of [[first, second], [second, first], [first, outside]]) {
    assert.equal(await secondBrain.setNoteLink(subject(owner), from.id, to.id, true, new Date().toISOString(), async () => {}), 'linked');
  }

  globalThis.fetch = async (input, options) => {
    const { origin, pathname } = new URL(input);
    try {
      if (origin === 'https://api.telegram.org') {
        if (pathname === `/bot${token}/answerCallbackQuery`) return Response.json({ ok: true, result: true });
        assert.equal(pathname, `/bot${token}/sendMessage`);
        replies.push(JSON.parse(options.body));
        return Response.json({ ok: true, result: { message_id: replies.length } });
      }
      assert.equal(origin, 'https://api.notion.com');
      assert.equal(new Headers(options.headers).get('authorization'), `Bearer ${notionToken}`);
      assert.equal(new Headers(options.headers).get('notion-version'), '2026-03-11');
      const payload = options.body ? JSON.parse(options.body) : null;
      assert.doesNotMatch(options.body ?? '', /ORIGINAL-FIXTURE|FOREIGN-FIXTURE|UNSELECTED-FIXTURE/u);
      const sourcePath = '/v1/data_sources/' + sources.note;
      if (pathname === sourcePath && options.method === 'GET') return source();
      if (pathname === sourcePath && options.method === 'PATCH') {
        attempts.setup++;
        assert.deepEqual(payload, { properties: { Tags: { multi_select: {} } } });
        sourceProperties.Tags = { type: 'multi_select' };
        return source();
      }
      if (pathname === sourcePath + '/query') {
        assert.equal(options.method, 'POST');
        const marker = payload.filter.rich_text.equals;
        assert.match(marker, /^brain-note-copy:[a-f0-9]{64}$/u);
        return list([...pages.values()].filter((page) => htmlText(page.properties['brAIn Action ID'].rich_text) === marker));
      }
      if (pathname === '/v1/pages') {
        assert.equal(options.method, 'POST');
        attempts.create++;
        assert.deepEqual(payload.parent, { type: 'data_source_id', data_source_id: sources.note });
        assert.deepEqual(payload.notifications, { mode: 'silent' });
        const properties = payload.properties;
        const title = properties.Name.title[0].text.content;
        if (title === rateLimitTitle) {
          rateLimitTitle = undefined;
          return Response.json({ code: 'rate_limited' }, { status: 429, headers: { 'retry-after': '1' } });
        }
        if (title === invisibleTitle) return Response.json({ code: 'service_unavailable' }, { status: 503 });
        assert.ok(properties.Details.rich_text.every((part) => part.text.content.length <= 2000));
        const id = randomUUID();
        const page = { object: 'page', id, in_trash: false, parent: payload.parent, properties: {
          Name: { title: notionParts(properties.Name.title) }, Details: { rich_text: notionParts(properties.Details.rich_text) },
          'brAIn Action ID': { rich_text: notionParts(properties['brAIn Action ID'].rich_text) }, Tags: properties.Tags,
        } };
        pages.set(id, page);
        blocks.set(id, []);
        if (loseCreate) { loseCreate = false; return new Response('Unreadable successful write', { status: 200 }); }
        return Response.json(page);
      }
      const pageMatch = /^\/v1\/pages\/([a-f0-9-]+)$/u.exec(pathname);
      if (pageMatch) {
        assert.equal(options.method, 'GET');
        const page = pages.get(pageMatch[1]);
        return page ? Response.json(page) : new Response(null, { status: 404 });
      }
      const blockMatch = /^\/v1\/blocks\/([a-f0-9-]+)\/children$/u.exec(pathname);
      assert.ok(blockMatch);
      const fromId = blockMatch[1];
      assert.ok(pages.has(fromId));
      if (options.method === 'GET') return list(blocks.get(fromId));
      assert.equal(options.method, 'PATCH');
      attempts.append++;
      assert.deepEqual(payload.notifications, { mode: 'silent' });
      assert.equal(payload.children.length, 1);
      const [block] = payload.children;
      const parts = notionParts(block.paragraph.rich_text);
      assert.equal(parts[0].plain_text, notionPublicationLinkLabel);
      assert.ok(pages.has(parts[1].mention.page.id));
      const annotated = { ...block, id: randomUUID(), in_trash: false, parent: { type: 'page_id', page_id: fromId },
        paragraph: { rich_text: parts } };
      blocks.get(fromId).push(annotated);
      if (loseAppend) { loseAppend = false; return new Response('Unreadable successful append', { status: 200 }); }
      return list([annotated]);
    } catch (error) {
      failure = error;
      throw error;
    }
  };
  running = import('../dist/src/worker.js').catch((error) => { failure = error; });

  await send(owner, '/note-notion-setup');
  await send(owner, '/note-notion-setup');
  assert.equal(attempts.setup, 1);
  await send(owner, { forwarded: `/note-notion ${first.id}` });
  await send(owner, `/note-notion ${first.id} ${foreign.id}`);
  await send(outsider, `/note-notion ${first.id}`);
  assert.equal(attempts.create, 0);
  await send(owner, `/note-notion ${first.id} ${second.id}`);
  assert.deepEqual(attempts, { setup: 1, create: 2, append: 2 });
  const providerPage = (note) => {
    const marker = publications.marker({ subject: subject(owner), sourceId: sources.note, from: note });
    return [...pages.values()].find((page) => htmlText(page.properties['brAIn Action ID'].rich_text) === marker);
  };
  const firstPage = providerPage(first);
  const secondPage = providerPage(second);
  assert.ok(firstPage && secondPage && firstPage.id !== secondPage.id);
  assert.equal(htmlText(firstPage.properties.Details.rich_text), first.body);
  assert.deepEqual(firstPage.properties.Tags.multi_select.map(({ name }) => name), first.tags);
  assert.equal(blocks.get(firstPage.id)[0].paragraph.rich_text[1].mention.page.id, secondPage.id);
  assert.equal(blocks.get(secondPage.id)[0].paragraph.rich_text[1].mention.page.id, firstPage.id);

  await send(owner, `/note-notion ${first.id} ${second.id}`);
  assert.deepEqual(attempts, { setup: 1, create: 2, append: 2 });
  firstPage.properties.Details.rich_text = [{ plain_text: 'Edited by the user in Notion' }];
  await send(owner, `/note-notion ${first.id} ${second.id}`);
  assert.equal(htmlText(firstPage.properties.Details.rich_text), 'Edited by the user in Notion');
  assert.deepEqual(attempts, { setup: 1, create: 2, append: 2 });

  const limited = await createNote(owner, 'Definitive rejection', 'Retry is safe after a rate limit.');
  const uncertain = await createNote(owner, 'Unconfirmed write', 'A repeat must inspect without resending.');
  rateLimitTitle = limited.title;
  await send(owner, `/note-notion ${limited.id}`);
  assert.equal(providerPage(limited), undefined);
  await delay(1250);
  const card = await send(owner, `/note-show ${limited.id}`);
  const publish = card.reply_markup.inline_keyboard.flat().find(({ callback_data }) => callback_data === `n:p:${limited.id}`);
  assert.ok(publish);
  await send(owner, { data: publish.callback_data });
  assert.ok(providerPage(limited));

  invisibleTitle = uncertain.title;
  await send(owner, `/note-notion ${uncertain.id}`);
  const beforeRepeat = attempts.create;
  await send(owner, `/note-notion ${uncertain.id}`);
  assert.equal(attempts.create, beforeRepeat);
  assert.equal(providerPage(uncertain), undefined);

  const erase = await send(owner, `/note-forget ${first.id}`);
  const button = erase.reply_markup.inline_keyboard.flat().find(({ callback_data }) => callback_data.startsWith('nf:'));
  assert.ok(button);
  await send(owner, { data: button.callback_data });
  assert.equal(await secondBrain.get(subject(owner), first.id), null);
  assert.ok(providerPage(first));
  const { rows: [afterForget] } = await pool.query(`SELECT count(*)::int AS count FROM second_brain_notion_claims
    WHERE subject_key=$1 AND (from_note_id=$2 OR to_note_id=$2)`, [subject(owner), first.id]);
  assert.equal(afterForget.count, 0);
  console.log(JSON.stringify({ normalTelegramWorker: true, transport: 'simulated Telegram and Notion', postgres: 'real disposable',
    exactTagsAndContent: true, cyclicPageMentions: true, liveUserEditsPreservedInFixture: true,
    lostResponsesReconciled: true, definiteRetryAllowed: true, uncertainResendBlocked: true, foreignAndForwardedDenied: true,
    forgetClearsClaims: true, providerCopyPreserved: true }));
} finally {
  if (running) { process.emit('SIGTERM'); await running; }
  await pool.end();
}
