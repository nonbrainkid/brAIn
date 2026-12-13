import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { Inbox } from '../dist/src/inbox.js';
import { memoryResultLabel } from '../dist/src/planner-context.js';
import { SecondBrain } from '../dist/src/second-brain.js';
import { parseTelegramUpdate } from '../dist/src/telegram.js';
import { privacySubject } from '../dist/src/telegram-privacy.js';

const database = new URL(process.env.BRAIN_TEST_DATABASE_URL ?? '');
assert.equal(database.protocol, 'postgresql:');
assert.equal(database.hostname, '127.0.0.1', 'Use a disposable loopback database.');
assert.equal(database.port, '55226', 'Use the separate fixture port.');
assert.equal(database.username, 'qa_outage');
assert.equal(database.pathname, '/brain_outage');
assert.equal(database.search, '');
const withoutModel = process.argv.slice(2).includes('--without-model');

const accountId = 'note-outage-fixture-' + randomUUID();
const owner = 7451;
const stranger = 7452;
const token = '99121:fixture';
const model = 'gemini-fixture-note-outage';
const api = 'https://api.telegram.org';
const generate = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent';
const key = randomBytes(32);
const subject = (sender) => privacySubject(key, 'telegram', accountId, String(sender));
const pool = new pg.Pool({ connectionString: database.href });
const inbox = new Inbox(pool, key);
const notes = new SecondBrain(pool, key);
const replies = [];
const fetchFailures = [];
const voice = new Uint8Array(47);
voice.set(Buffer.from('OggS'));
voice[5] = 2;
voice[26] = 1;
voice[27] = 19;
voice.set(Buffer.from('OpusHead'), 28);

let running;
let workerFailure;
let mode;
let updateId = 0;
let plannerCalls = 0;
let voiceDownloads = 0;
const planned = (value) => Response.json({
  candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(value) }] } }],
});
const unavailable = (status) => new Response(null, {
  status, ...(status === 429 ? { headers: { 'retry-after': '60' } } : {}),
});

async function send(input, nextMode, { expectCalls, expectDownloads = 0 }) {
  mode = nextMode;
  const before = replies.length;
  const plannerBefore = plannerCalls;
  const downloadsBefore = voiceDownloads;
  const event = parseTelegramUpdate({ update_id: ++updateId, message: {
    chat: { id: owner, type: 'private' }, from: { id: owner }, date: Math.floor(Date.now() / 1000), ...input,
  } }, accountId, '99121');
  assert.ok(event);
  await inbox.enqueue(event);
  for (let attempt = 0; attempt < 120; attempt++) {
    if (workerFailure) throw workerFailure;
    if (fetchFailures.length) throw fetchFailures[0];
    const { rows: [job] } = await pool.query(`
      SELECT sealed_event IS NULL AS complete, attempts, reply_accepted_at, reply_kind
      FROM ingress_inbox WHERE account_id = $1 AND event_id = $2
    `, [accountId, event.eventId]);
    if (job?.complete) {
      assert.equal(job.attempts, 1, 'An eligible fallback should reply without scheduling another attempt.');
      assert.ok(job.reply_accepted_at, 'The worker should record acceptance by the simulated Telegram endpoint.');
      assert.equal(job.reply_kind, nextMode === 'healthy' ? 'agent-text' : 'note-lookup');
      assert.equal(replies.length, before + 1);
      assert.equal(String(replies[before].chat_id), String(owner));
      assert.equal(plannerCalls - plannerBefore, expectCalls);
      assert.equal(voiceDownloads - downloadsBefore, expectDownloads);
      return replies[before].text;
    }
    await delay(100);
  }
  assert.fail('Telegram worker did not complete fixture event ' + event.eventId + '.');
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
    TELEGRAM_ACTIVE_USER_IDS: String(owner),
    TELEGRAM_WORKSPACES_JSON: '{}',
    GEMINI_API_KEY: withoutModel ? '' : 'fixture-only',
    GEMINI_MODEL: model,
  });
  const seed = (sender, operation, title, body) => notes.create(subject(sender), operation, {
    title, body, source: body, mode: 'clean', format: 'text',
  });
  const own = await seed(owner, 'own', 'Смета ярмарки QR-428', 'Смета ярмарки QR-428, аренда столов 12 345 тенге.');
  const foreign = await seed(stranger, 'foreign', 'Личная смета ярмарки QR-428', 'Смета ярмарки QR-428, сумма 99 999 тенге.');
  const foreignOnly = await seed(stranger, 'foreign-only', 'Смета ярмарки QR-430', 'Смета ярмарки QR-430, сумма 88 888 тенге.');
  const { rows: [{ count: actionCount }] } = await pool.query('SELECT count(*)::int AS count FROM notion_actions');

  globalThis.fetch = async (input, init) => {
    const url = new URL(input);
    try {
      if (url.href === api + '/bot' + token + '/sendMessage') {
        assert.equal(init?.method, 'POST');
        replies.push(JSON.parse(String(init.body)));
        return Response.json({ ok: true, result: { message_id: replies.length } });
      }
      if (url.href === api + '/bot' + token + '/getFile') {
        assert.equal(init?.method, 'POST');
        assert.deepEqual(JSON.parse(String(init.body)), { file_id: 'fixture-voice-id' });
        return Response.json({ ok: true, result: { file_path: 'voice/fixture.oga', file_size: voice.length } });
      }
      if (url.href === api + '/file/bot' + token + '/voice/fixture.oga') {
        voiceDownloads++;
        return new Response(voice);
      }
      assert.equal(url.href, generate, 'Unexpected provider endpoint or external write.');
      assert.equal(init?.method, 'POST');
      const payload = JSON.parse(String(init.body));
      assert.equal(payload.store, false);
      plannerCalls++;
      if (mode === '503' || mode === '429') return unavailable(Number(mode));
      const last = payload.contents.at(-1).parts[0];
      const search = { kind: 'memory-search', search: { query: 'QR-428', kinds: ['note'] } };
      if (last.text?.startsWith(memoryResultLabel)) {
        const result = JSON.parse(last.text.slice(memoryResultLabel.length));
        assert.deepEqual(result.records.map(({ id }) => id), ['brain:' + own.id]);
        if (mode === 'voice') return unavailable(503);
        assert.equal(mode, 'healthy');
        return planned({ kind: 'answer', text: 'По заметке аренда столов стоила 12 345 тенге.', sourceIds: ['brain:' + own.id] });
      }
      if (mode === 'voice') {
        assert.equal(last.inlineData?.mimeType, 'audio/ogg');
        return planned({ transcript: 'Что я записал про QR-428?', proposal: search });
      }
      assert.equal(mode, 'healthy');
      return planned(search);
    } catch (error) {
      fetchFailures.push(error);
      throw error;
    }
  };

  running = import('../dist/src/worker.js').catch((error) => { workerFailure = error; });
  const expectsOwnSource = (text) => {
    assert.ok(text.includes('Смета ярмарки QR-428'));
    assert.ok(text.includes('/note-show ' + own.id));
    assert.ok(!text.includes(foreign.id) && !text.includes(foreignOnly.id));
    assert.doesNotMatch(text, /99 999|88 888/u);
  };
  const request = { text: 'Что я записал про QR-428?' };
  const first = await send(request, withoutModel ? 'disabled' : '503', { expectCalls: withoutModel ? 0 : 1 });
  expectsOwnSource(first);
  assert.doesNotMatch(first, /12 345/u, 'The fallback should show sources without synthesizing the answer.');
  if (!withoutModel) {
    const on429 = await send({ text: 'Найди мою заметку про QR-428' }, '429', { expectCalls: 1 });
    expectsOwnSource(on429);
    assert.doesNotMatch(on429, /12 345/u);
    for (const code of ['QR-429', 'QR-430']) {
      const unmatched = await send({ text: 'Что я записал про ' + code + '?' }, '503', { expectCalls: 1 });
      assert.doesNotMatch(unmatched, /\/note-show|99 999|88 888/u);
      assert.match(unmatched, /\/notes/u);
    }
    const healthy = await send(request, 'healthy', { expectCalls: 2 });
    assert.match(healthy, /По заметке аренда столов стоила 12 345 тенге/u);
    assert.ok(healthy.includes('/note-show ' + own.id));
    const fromVoice = await send({ voice: { file_id: 'fixture-voice-id', duration: 2 } },
      'voice', { expectCalls: 2, expectDownloads: 1 });
    expectsOwnSource(fromVoice);
  }
  assert.deepEqual(await notes.get(subject(owner), own.id), own);
  assert.deepEqual(await notes.get(subject(stranger), foreign.id), foreign);
  assert.deepEqual(await notes.get(subject(stranger), foreignOnly.id), foreignOnly);
  const { rows: [{ count: finalCount }] } = await pool.query('SELECT count(*)::int AS count FROM notion_actions');
  assert.equal(finalCount, actionCount, 'Read-only paths must not create pending or completed write actions.');
  assert.equal(fetchFailures.length, 0);
  console.log(JSON.stringify({ worker: true, withoutModel, readOnly: true, replies: replies.length,
    ...(!withoutModel ? { simulated503: true, simulated429: true, exactCodeRequired: true,
      foreignNotesExcluded: true, modelPrecedence: true, transcribedVoice503: true } : {}),
  }));
} finally {
  if (running) {
    process.emit('SIGTERM');
    await running;
  }
  await pool.end();
}
