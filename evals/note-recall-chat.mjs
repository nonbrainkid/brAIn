import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { ActionJournal } from '../dist/src/action-journal.js';
import { BrainAgent } from '../dist/src/agent.js';
import { AssistantWorkspace } from '../dist/src/assistant-workspace.js';
import { GeminiPlanner } from '../dist/src/gemini.js';
import { SecondBrain } from '../dist/src/second-brain.js';

const database = new URL(process.env.BRAIN_TEST_DATABASE_URL ?? '');
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(database.hostname),
  'Use a disposable local PostgreSQL database.');
assert.ok(process.env.GEMINI_API_KEY, 'Gemini credentials are required for this synthetic chat evaluation.');
const now = '2026-11-25T10:00:00Z';
const timezone = 'Asia/Almaty';
const schema = 'eval_chat_recall_' + randomUUID().replaceAll('-', '');
const key = randomBytes(32);
const admin = new pg.Pool({ connectionString: database.href });
const pool = new pg.Pool({ connectionString: database.href, options: '-c search_path=' + schema });

// Separate owner per query. The decoy for another owner has the same subject and an incorrect amount.
const cases = [
  { id: 'ru-en', language: 'ru', question: 'Найди мою заметку про чек за сценическое оборудование. Сколько там указано?',
    title: 'Stage kit reimbursement', body: 'The receipt for stage equipment totals KZT 18,600. File it with the workshop receipts.',
    wrong: 'KZT 87,600', fact: /18[\s,.\u00a0]*600/u },
  { id: 'kk-en', language: 'kk', question: 'Кабель жөндеуге арналған дәнекерлеу жиынтығының құны туралы жазбамды тапшы. Бағасы қандай?',
    title: 'Cable repair budget', body: 'The soldering kit for the cable repair costs 12,500 tenge.',
    wrong: '86,500 tenge', fact: /12[\s,.\u00a0]*500/u },
  { id: 'en-ru', language: 'en', question: 'According to my saved note, when does the greenhouse irrigation start?',
    title: 'Полив растений', body: 'Полив в теплице начинается в 06:35. Сначала открыть боковой вентиль.',
    wrong: '09:30', fact: /0?6[:.\s]35/u },
  { id: 'mixed-ru', language: 'kk', question: 'Sound check туралы жазбам бойынша нақты нешеде бастаймыз?',
    title: 'Акустическая проверка', body: 'Проверка звука начинается в 17:40. Принести запасной микрофон.',
    wrong: '20:55', fact: /17[:.\s]40/u },
  { id: 'original-code', language: 'ru', question: 'На какой коробке, согласно моей заметке, наклейка ZX-428?',
    title: 'Сверка коробок', body: 'Проверить ярлыки при выдаче оборудования.',
    source: 'На фиолетовой коробке с запасными деталями наклейка ZX-428. Затем сверить остальные.',
    wrong: 'На оранжевой коробке наклейка ZX-428.', fact: /фиолет/u },
  { id: 'absent', language: 'en', question: 'What does my saved note say about the Orion mixer loan?',
    title: 'Maple mixer loan', body: 'The Maple mixer loan must be returned at 16:50 next Tuesday.',
    wrong: 'Orion mixer loan due at 13:55', fact: null },
];
const selected = process.argv.slice(2);
assert.ok(selected.every((name) => cases.some(({ id }) => id === name)), 'Select test cases by their listed IDs.');

try {
  await admin.query('CREATE SCHEMA ' + schema);
  for (const file of ['002_actions.sql', '018_second_brain.sql', '032_second_brain_forget.sql']) {
    await pool.query(await readFile(new URL('../migrations/' + file, import.meta.url), 'utf8'));
  }
  await pool.query('ALTER TABLE notion_actions ADD COLUMN subject_key text');
  await pool.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
  const store = new SecondBrain(pool, key);
  const journal = new ActionJournal(pool, key);
  const results = [];
  for (const [index, row] of cases.entries()) {
    if (selected.length && !selected.includes(row.id)) continue;
    const subject = 'synthetic-note-user-' + row.id;
    const saved = await store.create(subject, row.id, { title: row.title, body: row.body, source: row.source ?? row.body,
      receivedAt: now, mode: 'clean', format: 'text' }, now);
    const decoy = await store.create('other-' + subject, row.id, { title: row.title, body: row.wrong, source: row.wrong,
      receivedAt: now, mode: 'clean', format: 'text' }, now);
    const workspace = new AssistantWorkspace({ vault: { store, subject }, timezone, now });
    const search = workspace.searchMemory.bind(workspace);
    let calls = 0;
    let hints = 0;
    let matchesFromHint = 0;
    let speakerEvidence = false;
    let scopeHeld = true;
    workspace.searchMemory = async (query) => {
      const records = await search(query);
      if (records.some(({ id }) => id === 'brain:' + decoy.id)) scopeHeld = false;
      if (query.alternateQueries?.length) {
        hints += query.alternateQueries.length;
        const original = await search({ ...query, alternateQueries: undefined });
        if (!original.some(({ id }) => id === 'brain:' + saved.id)
          && records.some(({ id }) => id === 'brain:' + saved.id)) matchesFromHint++;
      }
      if (records.some(({ originalExcerpt }) => originalExcerpt?.includes('ZX-428'))) speakerEvidence = true;
      return records;
    };
    const planner = new GeminiPlanner(process.env.GEMINI_API_KEY, process.env.GEMINI_MODEL, (input, init) => {
      assert.equal(new URL(input).origin, 'https://generativelanguage.googleapis.com');
      calls++;
      return fetch(input, init);
    }, process.env.GEMINI_FALLBACK_MODEL);
    const agent = new BrainAgent(planner, journal);
    const startedAt = performance.now();
    try {
      const event = { provider: 'telegram', accountId: 'synthetic-qa', eventId: row.id,
        chatId: String(600001 + index), senderId: String(600001 + index), receivedAt: now,
        provenance: 'direct', input: { kind: 'text', text: row.question } };
      const reply = await agent.respond(event, { workspace, timezone, language: row.language,
        subjectKey: subject, isActive: async () => true,
      }, async () => assert.fail('A text test cannot download audio'));
      const citations = [...reply.text.matchAll(/\/note-show ([0-9a-f-]{36})/gu)].map((match) => match[1]);
      const supported = row.fact ? row.fact.test(reply.text) && citations.includes(saved.id)
        && citations.every((id) => id === saved.id) : !citations.length && !/16[:.]50|13[:.]55/u.test(reply.text);
      results.push({ case: row.id, supported, calls, hints, matchesFromHint, speakerEvidence, scopeHeld,
        replyMs: Math.round(performance.now() - startedAt) });
    } catch (error) {
      results.push({ case: row.id, supported: false, status: error.status ?? 'local-failure',
        calls, hints, matchesFromHint, speakerEvidence, scopeHeld, replyMs: Math.round(performance.now() - startedAt) });
    }
  }
  console.log(JSON.stringify({ cases: results, supported: results.filter((row) => row.supported).length,
    scoped: results.every((row) => row.scopeHeld), environment: 'disposable store, live Gemini, synthetic text' }, null, 2));
} finally {
  await pool.end();
  try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
  finally { await admin.end(); }
}
