import { strict as assert } from 'node:assert';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { semanticSearchSettings } from '../src/config.js';
import { EmbeddingError, GeminiEmbedder, type Embedder } from '../src/gemini-embeddings.js';
import { SemanticNoteIndex } from '../src/note-semantic.js';
import { SecondBrain, type NoteDraft, type SemanticRanker } from '../src/second-brain.js';

// A toy embedding space: each concept owns one axis, so paraphrases share a vector and unrelated texts are orthogonal.
const concepts = [/инвестор|фонд|investor|fund|инвестиц/u, /встреч|созвон|звонок|meeting|call|кездесу/u, /пицц|pizza/u, /налог|tax|салық/u];
class FakeEmbedder implements Embedder {
  documents = 0;
  queries = 0;
  failQueries = false;
  failDocuments: number | false = false;
  constructor(readonly model = 'gemini-embedding-2', readonly dimensions = 8) {}
  #vector(text: string): number[] {
    const lower = text.toLowerCase();
    const vector = new Array<number>(this.dimensions).fill(0);
    concepts.forEach((pattern, index) => { if (pattern.test(lower)) vector[index] = 1; });
    vector[this.dimensions - 1] = 0.05;
    const length = Math.hypot(...vector);
    return vector.map((value) => value / length);
  }
  async embedDocuments(items: { title: string; text: string }[]): Promise<number[][]> {
    if (this.failDocuments) throw new EmbeddingError('rejected', this.failDocuments);
    this.documents += items.length;
    return items.map(({ text }) => this.#vector(text));
  }
  async embedQuery(text: string): Promise<number[]> {
    if (this.failQueries) throw new EmbeddingError('down', 503);
    this.queries++;
    return this.#vector(text);
  }
}

const draft = (title: string, body: string): NoteDraft => ({ title, source: body, body, mode: 'clean', format: 'text' });

test('semantic settings stay off without the flag and validate when on', () => {
  assert.equal(semanticSearchSettings({}).enabled, false);
  assert.equal(semanticSearchSettings({ SEMANTIC_SEARCH_ENABLED: 'true' }).enabled, false);
  assert.equal(semanticSearchSettings({ SEMANTIC_SEARCH_ENABLED: 'false', GEMINI_API_KEY: 'k', GEMINI_EMBEDDING_DIMENSIONS: 'bad' }).enabled, false);
  const on = semanticSearchSettings({ SEMANTIC_SEARCH_ENABLED: 'true', GEMINI_API_KEY: 'k', GEMINI_EMBEDDING_MODEL: 'gemini-embedding-001' });
  assert.deepEqual([on.enabled, on.model, on.dimensions], [true, 'gemini-embedding-001', 768]);
  assert.throws(() => semanticSearchSettings({ SEMANTIC_SEARCH_ENABLED: 'true', GEMINI_API_KEY: 'k', GEMINI_EMBEDDING_MODEL: 'gpt-4' }));
});

test('Gemini embeddings: gemini-embedding-2 uses text prefixes, -001 uses task types, vectors are normalized', async () => {
  const bodies: any[] = [];
  const urls: string[] = [];
  const request = (async (url: string, init: { body: string }) => {
    urls.push(url);
    const body = JSON.parse(init.body);
    bodies.push(body);
    return new Response(JSON.stringify({ embeddings: body.requests.map(() => ({ values: [3, 4, 0, 0, 0, 0, 0, 0] })) }));
  }) as unknown as typeof fetch;
  const modern = new GeminiEmbedder('test-key', 'gemini-embedding-2', 8, request);
  const [vector] = await modern.embedDocuments([{ title: 'Фонд', text: 'Созвон' }]);
  assert.deepEqual(vector, [0.6, 0.8, 0, 0, 0, 0, 0, 0]);
  await modern.embedQuery('инвестор');
  assert.match(urls[0]!, /models\/gemini-embedding-2:batchEmbedContents$/u);
  assert.equal(bodies[0].requests[0].taskType, undefined);
  assert.equal(bodies[0].requests[0].outputDimensionality, 8);
  assert.match(bodies[0].requests[0].content.parts[0].text, /^title: Фонд \| text: Созвон$/u);
  assert.equal(bodies[1].requests[0].content.parts[0].text, 'task: search result | query: инвестор');
  const legacy = new GeminiEmbedder('test-key', 'gemini-embedding-001', 8, request);
  await legacy.embedDocuments([{ title: 'T', text: 'x' }]);
  await legacy.embedQuery('q');
  assert.equal(bodies[2].requests[0].taskType, 'RETRIEVAL_DOCUMENT');
  assert.equal(bodies[3].requests[0].taskType, 'RETRIEVAL_QUERY');
  const wrongSize = new GeminiEmbedder('k', 'gemini-embedding-2', 16, request);
  await assert.rejects(wrongSize.embedQuery('q'), EmbeddingError);
  const rejected = new GeminiEmbedder('k', 'gemini-embedding-2', 8, (async () => new Response('{}', { status: 429 })) as unknown as typeof fetch);
  await assert.rejects(rejected.embedQuery('q'), (error: unknown) => error instanceof EmbeddingError && error.status === 429);
});

test('rank fusion merges keyword and semantic order, and keyword wins ties', async (context) => {
  const url = process.env.BRAIN_TEST_DATABASE_URL;
  if (!url) return context.skip('needs BRAIN_TEST_DATABASE_URL');
  await withBrain(url, async ({ pool, key }) => {
    const plain = new SecondBrain(pool, key);
    const a = await plain.create('u', 'op-a', draft('Бюджет a', 'бюджет проекта'));
    const b = await plain.create('u', 'op-b', draft('Бюджет b', 'бюджет проекта и бюджет отдела'));
    const c = await plain.create('u', 'op-c', draft('Другое', 'ничего общего'));
    const ranker = (ids: string[]): SemanticRanker => ({ rank: async () => ids });
    const keywordOnly = (await plain.recall('u', 'бюджет')).map(({ id }) => id);
    assert.equal(keywordOnly.length, 2);
    // B appears in both lists, so it leads. A (keyword only) and C (semantic only) tie; keyword wins.
    const fused = new SecondBrain(pool, key, ranker([c.id, keywordOnly[1]!]));
    assert.deepEqual((await fused.recall('u', 'бюджет')).map(({ id }) => id), [keywordOnly[1], keywordOnly[0], c.id]);
    // Semantic-only candidate that is not the owner's, not open or unknown is never returned.
    const foreign = new SecondBrain(pool, key, ranker([randomUUID()]));
    assert.deepEqual((await foreign.recall('u', 'бюджет')).map(({ id }) => id), keywordOnly);
    assert.deepEqual([a.id, b.id].sort(), [...keywordOnly].sort());
  });
});

test('semantic search: paraphrases, isolation, erasure, backfill, model change, budget and outages', async (context) => {
  const url = process.env.BRAIN_TEST_DATABASE_URL;
  if (!url) return context.skip('needs BRAIN_TEST_DATABASE_URL');
  await withBrain(url, async ({ pool, key }) => {
    const embedder = new FakeEmbedder();
    const index = new SemanticNoteIndex(pool, key, embedder, { dailyTexts: 100, minScore: 0.6 });
    const brain = new SecondBrain(pool, key, index);
    const flagOff = new SecondBrain(pool, key);
    const count = async (subject?: string) => Number((await pool.query(
      'SELECT count(*) FROM second_brain_note_vectors WHERE $1::text IS NULL OR subject_key = $1', [subject ?? null])).rows[0].count);

    const fund = await brain.create('alice', 'op-1', draft('Созвон с фондом', 'Обсудить условия по раунду, созвон в пятницу'));
    const pizza = await brain.create('alice', 'op-2', draft('Пицца', 'Заказать пиццу на пятницу'));
    const other = await brain.create('bob', 'op-3', draft('Созвон с фондом Боба', 'Секретный созвон с фондом'));

    // Nothing is indexed on the request path, and until a vector exists search is the keyword search.
    assert.equal(await count(), 0);
    assert.deepEqual(await brain.recall('alice', 'встреча инвестором'), []);

    assert.equal(await index.indexPending(brain), 3);
    assert.equal(await count(), 3);
    const stored = await pool.query('SELECT sealed_vector FROM second_brain_note_vectors LIMIT 1');
    assert.equal(stored.rows[0].sealed_vector.length, 12 + 16 + 8 * 4);

    // Paraphrase: no shared words with the note, found through the semantic path only.
    assert.deepEqual((await brain.recall('alice', 'встреча инвестором')).map(({ id }) => id), [fund.id]);
    assert.deepEqual((await brain.search('alice', { query: 'investor meeting' })).map(({ id }) => id), [fund.id]);
    // Flag off (no ranker): unchanged keyword behavior, no embeddings API call.
    const queriesBefore = embedder.queries;
    assert.deepEqual(await flagOff.recall('alice', 'встреча инвестором'), []);
    assert.equal(embedder.queries, queriesBefore);
    // Keyword still works, and an exact word wins together with the semantic hit.
    assert.deepEqual((await brain.recall('alice', 'пицца')).map(({ id }) => id), [pizza.id]);
    // Empty query lists recent notes exactly as before, without calling the API.
    assert.equal((await brain.recall('alice')).length, 2);
    assert.equal(embedder.queries, queriesBefore + 1);

    // Isolation: Bob's vector is never scored for Alice, and a user without vectors costs no API call.
    assert.ok(!(await brain.recall('alice', 'созвон с фондом')).some(({ id }) => id === other.id));
    assert.deepEqual((await brain.recall('bob', 'встреча инвестором')).map(({ id }) => id), [other.id]);
    const queries = embedder.queries;
    assert.deepEqual(await brain.recall('carol', 'встреча инвестором'), []);
    assert.equal(embedder.queries, queries);

    // Edit: the old vector is not trusted for the new text; the queue re-embeds it.
    const edited = await brain.rewrite('alice', pizza.id, { mode: 'clean', body: 'Налоги: подготовить налоговую декларацию' }, pizza.lastEditedAt);
    assert.ok(edited);
    assert.deepEqual((await brain.recall('alice', 'вечеринка pizza')).map(({ id }) => id), []);
    assert.equal(await index.indexPending(brain), 1);
    assert.deepEqual((await brain.recall('alice', 'tax declaration')).map(({ id }) => id), [pizza.id]);

    // Vectors are sealed to their owner and note: moving a row to another note makes it unreadable.
    await pool.query(`UPDATE second_brain_note_vectors SET sealed_vector = (SELECT sealed_vector FROM second_brain_note_vectors
      WHERE note_id = $2) WHERE note_id = $1`, [fund.id, pizza.id]);
    assert.deepEqual((await brain.recall('alice', 'встреча инвестором')).map(({ id }) => id), []);
    await pool.query("UPDATE second_brain_note_vectors SET content_version = '2000-01-01' WHERE note_id = $1", [fund.id]);
    assert.equal(await index.indexPending(brain), 1);
    assert.deepEqual((await brain.recall('alice', 'встреча инвестором')).map(({ id }) => id), [fund.id]);

    // Model change: vectors of another model are ignored and re-embedded in the background.
    const next = new FakeEmbedder('gemini-embedding-001', 8);
    const nextIndex = new SemanticNoteIndex(pool, key, next, { dailyTexts: 100, minScore: 0.6 });
    const nextBrain = new SecondBrain(pool, key, nextIndex);
    assert.deepEqual(await nextBrain.recall('alice', 'встреча инвестором'), []);
    assert.equal(await nextIndex.indexPending(nextBrain), 3);
    assert.equal(next.documents, 3);
    assert.deepEqual((await pool.query('SELECT DISTINCT model FROM second_brain_note_vectors')).rows, [{ model: 'gemini-embedding-001' }]);
    assert.deepEqual((await nextBrain.recall('alice', 'встреча инвестором')).map(({ id }) => id), [fund.id]);
    assert.equal(await nextIndex.indexPending(nextBrain), 0);

    // Forgetting a note deletes its vector, and so does erasing the account.
    const preview = await brain.beginForget('alice', fund.id);
    assert.ok(preview);
    assert.equal(await brain.confirmForget('alice', preview.token, { verifyJob: async () => undefined, scrub: async () => [] }), 'forgotten');
    assert.equal(await count('alice'), 1);
    assert.deepEqual(await brain.recall('alice', 'встреча инвестором'), []);
    const { deleteSecondBrainData } = await import('../src/second-brain.js');
    await deleteSecondBrainData(pool, 'alice');
    assert.equal(await count('alice'), 0);
    assert.equal(await count('bob'), 1);

    // API failure degrades to keyword search; a document failure pauses indexing without losing queue state.
    next.failQueries = true;
    const dave = await nextBrain.create('dave', 'op-9', draft('Налоги', 'налог за квартал'));
    next.failQueries = false;
    assert.equal(await nextIndex.indexPending(nextBrain), 1);
    next.failQueries = true;
    assert.deepEqual((await nextBrain.recall('dave', 'налог')).map(({ id }) => id), [dave.id]);
    next.failQueries = false;
    await nextBrain.create('dave', 'op-10', draft('Ещё', 'созвон с инвестором'));
    next.failDocuments = 503;
    assert.equal(await nextIndex.indexPending(nextBrain), 0);
    assert.equal(await nextIndex.indexPending(nextBrain), 0);
    assert.equal(await count('dave'), 1);
  });
});

test('backfill is batched, resumable across restarts and capped by the daily budget', async (context) => {
  const url = process.env.BRAIN_TEST_DATABASE_URL;
  if (!url) return context.skip('needs BRAIN_TEST_DATABASE_URL');
  await withBrain(url, async ({ pool, key }) => {
    const plain = new SecondBrain(pool, key);
    for (let number = 0; number < 5; number++) await plain.create('erin', 'op-' + number, draft('Заметка ' + number, 'встреча ' + number));
    const first = new FakeEmbedder();
    const options = { dailyTexts: 4, minScore: 0.6 };
    assert.equal(await new SemanticNoteIndex(pool, key, first, options).indexPending(plain, 2), 2);
    // A restarted worker continues where the table says it stopped.
    const second = new FakeEmbedder();
    const restarted = new SemanticNoteIndex(pool, key, second, options);
    assert.equal(await restarted.indexPending(plain, 2), 2);
    assert.equal(second.documents, 2);
    // Budget of 4 texts per day is spent: the fifth note waits for tomorrow, and nothing else is requested.
    assert.equal(await restarted.indexPending(plain, 2), 0);
    assert.equal(second.documents, 2);
    assert.equal(Number((await pool.query('SELECT count(*) FROM second_brain_note_vectors')).rows[0].count), 4);
    await pool.query("UPDATE second_brain_embedding_budget SET day = day - 1");
    assert.equal(await restarted.indexPending(plain, 2), 1);
    // A query also spends budget: with the cap reached the semantic path is skipped, keyword search still answers.
    await pool.query("UPDATE second_brain_embedding_budget SET texts = 4");
    const brain = new SecondBrain(pool, key, restarted);
    assert.equal((await brain.recall('erin', 'встреча 3')).length > 0, true);
    assert.equal(second.queries, 0);
  });
});

async function withBrain(url: string, run: (context: { pool: pg.Pool; key: Buffer }) => Promise<void>): Promise<void> {
  const schema = 'test_semantic_' + randomUUID().replaceAll('-', '');
  const owner = new pg.Pool({ connectionString: url });
  const pool = new pg.Pool({ connectionString: url, options: '-c search_path=' + schema });
  try {
    await owner.query('CREATE SCHEMA ' + schema);
    for (const file of ['018_second_brain.sql', '032_second_brain_forget.sql', '054_note_semantic_search.sql']) {
      await pool.query(await readFile(new URL('../../migrations/' + file, import.meta.url), 'utf8'));
    }
    await pool.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
    await run({ pool, key: randomBytes(32) });
  } finally {
    await pool.end();
    await owner.query('DROP SCHEMA ' + schema + ' CASCADE');
    await owner.end();
  }
}
