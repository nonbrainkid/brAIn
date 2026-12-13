import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { EventSourcingStore } from '../dist/src/event-sourcing-store.js';
import { Inbox } from '../dist/src/inbox.js';
import { parseTelegramUpdate } from '../dist/src/telegram.js';

const database = URL.parse(process.env.BRAIN_TEST_DATABASE_URL ?? '');
assert.ok(database?.protocol === 'postgresql:' && database.host === '127.0.0.1:55238'
  && database.username === 'qa_event_video' && database.pathname === '/brain_event_video'
  && database.password && !database.search && !database.hash, 'Use the dedicated local videography fixture database.');

const key = randomBytes(32);
const accountId = `event-video-fixture-${randomUUID()}`;
const owner = { accountId, senderId: '7801' };
const outsider = { accountId, senderId: '7802' };
const botId = '88238';
const botToken = `${botId}:fixture`;
const pool = new pg.Pool({ connectionString: database.href });
const inbox = new Inbox(pool, key);
const briefs = new EventSourcingStore(pool, key);
const originalFetch = globalThis.fetch;
const replies = [];
let worker;
let workerFailure;
let transportFailure;
let sequence = 0;

const dayAt = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const dateOfEvent = dayAt(5);
const dateOfReply = dayAt(3);
const schedule = `${dateOfEvent} 13:00-15:00 ${dateOfReply} 16:00 87000`;
const videoTitle = 'Private fixture video launch';
const photoTitle = 'Private fixture photo launch';
const videoDeliverables = 'A two-minute edited conference video with subtitles';
const photoDeliverables = '30 edited event photos';
const videoSources = [
  'https://www.tvc.kz/videosemka-konferentsij-v-almaty.html',
  'https://mnc.kz/konferentsiya',
  'https://goodfilm.kz/',
];
const photoSources = ['https://fyodorovaph.kz/reportazh-meropriyatiya', 'https://jora-abramov.com/reportazh'];

async function send(identity, text, language = 'en') {
  const id = Number(identity.senderId);
  const event = parseTelegramUpdate({ update_id: ++sequence, message: {
    from: { id, language_code: language }, chat: { id, type: 'private' }, date: Math.floor(Date.now() / 1000), text,
  } }, identity.accountId, botId);
  assert.ok(event);
  const before = replies.length;
  await inbox.enqueue(event);
  for (let attempt = 0; attempt < 150; attempt++) {
    if (workerFailure) throw workerFailure;
    if (transportFailure) throw transportFailure;
    const { rows: [job] } = await pool.query(`SELECT sealed_event IS NULL AS complete, attempts, reply_accepted_at
      FROM ingress_inbox WHERE account_id = $1 AND event_id = $2`, [accountId, event.eventId]);
    if (job?.complete) {
      assert.equal(job.attempts, 1);
      assert.ok(job.reply_accepted_at);
      const sent = replies.slice(before);
      assert.equal(sent.length, 1, 'A search or draft must send only its chat reply.');
      assert.equal(Number(sent[0].chat_id), id);
      return sent[0].text;
    }
    await delay(100);
  }
  assert.fail(`Worker did not complete fixture update ${event.eventId}`);
}

function includesSources(reply, sources) {
  for (const source of sources) assert.ok(reply.includes(source), `Missing ${source} in reply:\n${reply}`);
}

function excludesSources(reply, sources) {
  for (const source of sources) assert.ok(!reply.includes(source), `Wrong category or city source ${source}`);
}

function briefId(reply) {
  const id = /\/event-show ([a-f0-9-]{36})/u.exec(reply)?.[1];
  assert.ok(id, `A saved brief should include its command:\n${reply}`);
  return id;
}

try {
  for (const name of Object.keys(process.env)) {
    if (/^(?:GOOGLE_|GEMINI_|GITHUB_|NOTION_|TELEGRAM_)/u.test(name)) delete process.env[name];
  }
  Object.assign(process.env, { DATABASE_URL: database.href, INBOX_ENCRYPTION_KEY: key.toString('base64'),
    TELEGRAM_BOT_TOKEN: botToken, TELEGRAM_ACCOUNT_ID: accountId, TELEGRAM_WORKSPACES_JSON: '{}',
    TELEGRAM_ACTIVE_USER_IDS: `${owner.senderId},${outsider.senderId}` });

  globalThis.fetch = async (raw, init) => {
    try {
      const url = new URL(raw);
      assert.ok(!url.username && !url.password && !url.hash && !url.search);
      assert.equal(url.origin, 'https://api.telegram.org');
      assert.equal(url.pathname, `/bot${botToken}/sendMessage`);
      assert.equal(init.method, 'POST');
      const payload = JSON.parse(init.body);
      const chatId = Number(payload.chat_id);
      assert.ok([owner.senderId, outsider.senderId].includes(String(chatId)), 'Unexpected external recipient.');
      replies.push(payload);
      return Response.json({ ok: true, result: { message_id: replies.length, chat: { id: chatId, type: 'private' } } });
    } catch (error) {
      transportFailure = error;
      throw error;
    }
  };
  worker = import('../dist/src/worker.js').catch((error) => { workerFailure = error; });

  for (const [phrase, language, heading, replyRequirement] of [
    ['Find me an event videographer in Almaty.', 'en', 'Event videographer', /availability and price/i],
    ['Найди видеографа в Алматы', 'ru', 'Видеограф на мероприятие', /доступность и цену/i],
    ['Алматыдан видеограф тауып бер', 'kk', 'Іс-шара видеографы', /бос уақыты мен бағасын/i],
    ['Найди videographer в Алматы', 'ru', 'Видеограф на мероприятие', /доступность и цену/i],
  ]) {
    const reply = await send(owner, phrase, language);
    // Two independently reviewed businesses are the minimum for the rehearsal shortlist.
    assert.ok(videoSources.filter((source) => reply.includes(source)).length >= 2, `Missing videographer shortlist:\n${reply}`);
    excludesSources(reply, photoSources);
    assert.ok(reply.startsWith(`${heading} · Almaty\n`), `Wrong search heading:\n${reply}`);
    assert.match(reply, /2026-11-25/u);
    assert.match(reply, replyRequirement);
  }
  const otherCity = await send(owner, '/event-search videographer | Astana');
  excludesSources(otherCity, [...videoSources, ...photoSources]);
  assert.match(otherCity, /no recently reviewed leads for this service in this city/i);
  assert.deepEqual(await briefs.list(owner), [], 'Direct searches cannot save a draft.');

  const videoId = briefId(await send(owner, `/event-brief ${schedule} | Almaty | ${videoTitle} | ${videoDeliverables} | videographer`));
  const savedVideoReply = await send(owner, `/event-find ${videoId}`);
  const savedVideo = await briefs.get(owner, videoId);
  assert.equal(savedVideo?.role, 'videographer');
  assert.ok(savedVideo.leads.length >= 2);
  assert.ok(savedVideo.leads.every(({ role, city, sourceUrl }) => role === 'videographer' && city === 'Almaty' && videoSources.includes(sourceUrl)));
  const selectedVideo = savedVideo.leads[0];
  includesSources(savedVideoReply, savedVideo.leads.map(({ sourceUrl }) => sourceUrl));
  excludesSources(savedVideoReply, photoSources);
  assert.equal(await send(owner, `/event-find ${videoId}`), savedVideoReply);
  assert.deepEqual(await briefs.get(owner, videoId), savedVideo, 'Repeat searches cannot alter the shortlist or version.');

  const denied = await send(outsider, `/event-request ${videoId} ${selectedVideo.id}`);
  assert.match(denied, /unavailable/u);
  assert.ok(!denied.includes(videoDeliverables));
  const editedTitle = `${videoTitle} revised`;
  assert.equal(briefId(await send(owner, `/event-edit ${videoId} ${schedule} | Almaty | ${editedTitle} | ${videoDeliverables}`)), videoId);
  const editedVideo = await briefs.get(owner, videoId);
  assert.equal(editedVideo?.role, 'videographer');
  assert.equal(editedVideo.title, editedTitle);
  assert.deepEqual(editedVideo.leads, savedVideo.leads);
  await send(owner, `/event-edit ${videoId} ${schedule} | Almaty | ${photoTitle} | ${photoDeliverables} | photographer`);
  assert.deepEqual(await briefs.get(owner, videoId), editedVideo, 'Changing the service requires a new brief.');
  const videoRequest = await send(owner, `/event-request ${videoId} ${selectedVideo.id}`);
  assert.match(videoRequest, /available to film an event in Almaty/u);
  assert.ok(videoRequest.includes(selectedVideo.name) && videoRequest.includes(videoDeliverables));
  assert.ok(!videoRequest.includes(editedTitle) && !videoRequest.includes('87000'));
  assert.deepEqual(await briefs.get(owner, videoId), editedVideo);

  const photoSearch = await send(owner, 'Find me an event photographer in Almaty.');
  includesSources(photoSearch, photoSources);
  excludesSources(photoSearch, videoSources);
  const photoId = briefId(await send(owner, `/event-brief ${schedule} | Almaty | ${photoTitle} | ${photoDeliverables}`));
  const savedPhotoReply = await send(owner, `/event-find ${photoId}`);
  includesSources(savedPhotoReply, photoSources);
  excludesSources(savedPhotoReply, videoSources);
  const savedPhoto = await briefs.get(owner, photoId);
  assert.equal(savedPhoto?.role, 'photographer');
  const photoRequest = await send(owner, `/event-request ${photoId} ${savedPhoto.leads[0].id}`);
  assert.match(photoRequest, /available to photograph an event in Almaty/u);
  assert.ok(photoRequest.includes(photoDeliverables));

  const { rows: [counts] } = await pool.query(`SELECT
    (SELECT count(*)::int FROM event_supplier_contacts WHERE brief_id IN ($1, $2)) AS contacts,
    (SELECT count(*)::int FROM event_bookings WHERE brief_id IN ($1, $2)) AS bookings`, [videoId, photoId]);
  assert.deepEqual(counts, { contacts: 0, bookings: 0 });
  assert.equal(await briefs.get(outsider, videoId), null);
  console.log(JSON.stringify({ realWorker: true, disposablePostgres: true, Telegram: 'simulated',
    multilingualVideoSearch: true, directSearchDidNotSaveDraft: true, wrongCityExcluded: true,
    scopedShortlist: true, replayDidNotWrite: true, editPreservedVideoRole: true, crossRoleEditDenied: true, mixedCategorySourcesExcluded: true,
    roleAwareDrafts: true, originalPhotoPathPreserved: true, outsiderDenied: true,
    modelCalls: 0, externalProviderCalls: 0, supplierMessages: 0, ...counts }));
} finally {
  try {
    if (worker) {
      process.emit('SIGTERM');
      await worker;
    }
  } finally {
    globalThis.fetch = originalFetch;
    await pool.end();
  }
}
