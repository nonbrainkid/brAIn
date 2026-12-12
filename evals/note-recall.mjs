import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import pg from 'pg';
import { SecondBrain } from '../dist/src/second-brain.js';
import { compareEvidence, emptyOnly, evidenceGated, noteEvidence, queryEvidence } from './note-recall-policy.mjs';

const database = new URL(process.env.BRAIN_TEST_DATABASE_URL ?? '');
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(database.hostname), 'Use a disposable local PostgreSQL database.');
const tooling = resolve(process.env.BRAIN_RECALL_EVAL_TOOLS ?? '.runtime/note-recall-eval');
const { env, pipeline } = createRequire(resolve(tooling, 'loader.cjs'))('@huggingface/transformers');
const models = {
  small: { revision: '0b7ea4d6ad2e9d527e013a65b805a4b4df72f648', dimensions: 384 },
  base: { revision: '1ec9243030a27d1a115d5c340572074c125b58b2', dimensions: 768 },
};
const args = process.argv.slice(2);
const holdoutMode = args.includes('--holdout');
const variants = args.filter((arg) => arg !== '--holdout');
const variant = variants[0] ?? 'small';
assert.ok(Object.hasOwn(models, variant) && variants.length <= 1 && args.length <= variants.length + 1,
  'Use node evals/note-recall.mjs [small|base] [--holdout].');
const { revision, dimensions } = models[variant];
const modelId = 'Xenova/multilingual-e5-' + variant;
env.cacheDir = resolve(tooling, 'cache');
const cachedModel = resolve(env.cacheDir, modelId, revision);
const hasCachedModel = await Promise.all(['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx']
  .map((file) => access(resolve(cachedModel, file)).then(() => true, () => false))).then((files) => files.every(Boolean));
const useCache = holdoutMode || hasCachedModel;
if (useCache) env.allowRemoteModels = false;
if (holdoutMode) assert.ok(hasCachedModel, 'Populate the pinned local model cache with the original recall evaluation first.');
const fixture = JSON.parse(await readFile(new URL('./note-recall-fixtures.json', import.meta.url), 'utf8'));
const holdoutFixture = holdoutMode
  ? JSON.parse(await readFile(new URL('./note-recall-holdout.json', import.meta.url), 'utf8')) : undefined;
if (holdoutFixture) {
  const oldOwners = new Set(fixture.notes.map(({ owner }) => owner));
  const oldKeys = new Set(fixture.notes.map(({ key }) => key));
  assert.ok(holdoutFixture.notes.every(({ owner, key }) => !oldOwners.has(owner) && !oldKeys.has(key)),
    'Calibration and independent holdout must use disjoint owners and sources.');
  assert.ok(holdoutFixture.queries.every(({ owner }) => !oldOwners.has(owner)),
    'Independent holdout queries must not use calibration owners.');
}
const schema = 'eval_note_recall_' + randomUUID().replaceAll('-', '');
const admin = new pg.Pool({ connectionString: database.href });
const pool = new pg.Pool({ connectionString: database.href, options: '-c search_path=' + schema });
const textKey = (text) => (text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).join(' ');

function dot(query, passage) {
  return query.reduce((sum, value, index) => sum + value * passage[index], 0);
}

function rank(result, threshold, hybrid = false) {
  const lexicalRank = new Map(result.lexical.map((key, index) => [key, index]));
  const boost = (key) => lexicalRank.has(key) ? 0.02 / (1 + lexicalRank.get(key)) : 0;
  return result.semantic.filter(({ score, literal }) => score >= threshold || (hybrid && literal))
    .sort((left, right) => hybrid
      ? Number(right.literal) - Number(left.literal) || right.score + boost(right.key) - left.score - boost(left.key)
      : right.score - left.score)
    .map(({ key }) => key);
}

function metrics(rows, retrieve, reportAllSources = false) {
  const counts = { answerable: 0, hit1: 0, hit5: 0, sourcesExpected: 0, sourcesIn5: 0,
    exact: 0, exactHit1: 0, unanswerable: 0, abstained: 0, unexpectedScope: 0 };
  let allRequiredSourcesIn5 = 0;
  for (const row of rows) {
    const ranked = retrieve(row);
    for (const key of ranked) if (!row.eligible.has(key)) counts.unexpectedScope++;
    if (!row.expected.length) {
      counts.unanswerable++;
      if (!ranked.length) counts.abstained++;
      continue;
    }
    counts.answerable++;
    const rightFirst = row.expected.includes(ranked[0]);
    const included = row.expected.filter((key) => ranked.slice(0, 5).includes(key)).length;
    counts.hit1 += Number(rightFirst);
    counts.hit5 += Number(included > 0);
    counts.sourcesExpected += row.expected.length;
    counts.sourcesIn5 += included;
    allRequiredSourcesIn5 += Number(included === row.expected.length);
    if (row.kind === 'exact') {
      counts.exact++;
      counts.exactHit1 += Number(rightFirst);
    }
  }
  return reportAllSources ? { ...counts, allRequiredSourcesIn5 } : counts;
}

function thresholdFor(calibration, retrieve) {
  // Tune only on the original fixture's even-indexed rows within each query kind.
  const candidates = Array.from({ length: 16 }, (_, index) => (70 + index) / 100);
  return candidates.map((value) => {
    const result = metrics(calibration, (row) => retrieve(row, value));
    const coverage = result.hit5 / result.answerable;
    const abstention = result.abstained / result.unanswerable;
    return { value, score: (coverage + abstention) / 2, hit1: result.hit1 };
  }).sort((left, right) => right.score - left.score || right.hit1 - left.hit1 || right.value - left.value)[0].value;
}

function p95(values) {
  return Math.round([...values].sort((left, right) => left - right)[Math.ceil(0.95 * values.length) - 1] * 10) / 10;
}

function exactRegressions(rows, retrieve) {
  return rows.filter((row) => row.kind === 'exact' && row.expected.includes(row.lexical[0]) && !row.expected.includes(retrieve(row)[0]))
    .map((row) => ({ text: row.text, expected: row.expected, baselineFirst: row.lexical[0],
      candidateFirst: retrieve(row)[0] ?? null }));
}

let extractor;
try {
  await admin.query('CREATE SCHEMA ' + schema);
  await pool.query(await readFile(new URL('../migrations/018_second_brain.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('../migrations/032_second_brain_forget.sql', import.meta.url), 'utf8'));
  await pool.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
  const notes = new SecondBrain(pool, randomBytes(32));
  const ids = new Map();
  const passages = holdoutFixture ? [...fixture.notes, ...holdoutFixture.notes] : fixture.notes;
  for (const note of passages) {
    const saved = await notes.create(note.owner, note.key, { title: note.title, body: note.body, source: note.source,
      tags: note.tags, mode: 'clean', format: 'text', receivedAt: note.receivedAt });
    ids.set(saved.id, note.key);
  }

  const loadTime = performance.now();
  // Use the revision directory directly so tokenizer discovery also stays offline.
  const modelLocation = useCache ? cachedModel : modelId;
  extractor = await pipeline('feature-extraction', modelLocation, { device: 'cpu', dtype: 'q8', revision,
    ...(useCache ? { local_files_only: true } : {}),
    session_options: { intraOpNumThreads: 2 } });
  const embed = (input) => extractor(input, { pooling: 'mean', normalize: true });
  await embed('query: model warmup');
  const modelReadyMs = Math.round(performance.now() - loadTime);
  const owners = new Map();
  async function index(passages) {
    const started = performance.now();
    for (const note of passages) {
      const text = `${note.title}\n${note.tags.join(' ')}\n${note.body}\n${note.source}`;
      const vector = (await embed('passage: ' + text)).data;
      assert.equal(vector.length, dimensions);
      const ownerNotes = owners.get(note.owner) ?? [];
      ownerNotes.push({ key: note.key, receivedAt: Date.parse(note.receivedAt), text: ` ${textKey(text)} `,
        vector, evidence: holdoutMode ? noteEvidence(text) : undefined });
      owners.set(note.owner, ownerNotes);
    }
    return Math.round(performance.now() - started);
  }
  const calibrationIndexMs = await index(fixture.notes);

  async function evaluate(queries, split = false) {
    const perKind = new Map();
    const evaluations = [];
    for (const query of queries) {
      const { owner, text, start, end, kind } = query;
      const order = perKind.get(kind) ?? 0;
      perKind.set(kind, order + 1);
      const candidates = (owners.get(owner) ?? []).filter((note) =>
        (!start || note.receivedAt >= Date.parse(start)) && (!end || note.receivedAt < Date.parse(end)));
      const eligible = new Set(candidates.map(({ key }) => key));
      assert.ok(query.expected.every((key) => eligible.has(key)), 'Fixture expectation must match owner and date bounds.');
      const lexicalStart = performance.now();
      const lexical = (await notes.search(owner, { query: text, kinds: ['note'], start, end })).map(({ id }) => ids.get(id));
      const lexicalMs = performance.now() - lexicalStart;
      const evidenceStart = performance.now();
      const literal = textKey(text);
      const evidence = holdoutMode ? queryEvidence(text) : undefined;
      const annotations = candidates.map((candidate) => {
        const literalMatch = Boolean(literal && candidate.text.includes(` ${literal} `));
        return { key: candidate.key, literal: literalMatch,
          ...(evidence ? compareEvidence(evidence, candidate.evidence, literalMatch) : {}) };
      });
      const evidenceMs = performance.now() - evidenceStart;
      const semanticStart = holdoutMode ? performance.now() : evidenceStart;
      const vector = (await embed('query: ' + text)).data;
      const semantic = annotations.map((annotation, index) =>
        ({ ...annotation, score: dot(vector, candidates[index].vector) }));
      evaluations.push({ ...query, eligible, lexical, lexicalMs, evidenceMs, semantic, semanticMs: performance.now() - semanticStart,
        split: split && order % 2 === 0 ? 'calibration' : 'holdout' });
    }
    return evaluations;
  }

  const evaluations = await evaluate(fixture.queries, true);
  const calibration = evaluations.filter((result) => result.split === 'calibration');
  if (holdoutFixture) {
    const policies = {
      lexical: (row) => row.lexical,
      emptyOnly,
      gatedAbstain: evidenceGated,
      gatedRetain: (row, threshold) => evidenceGated(row, threshold, true),
    };
    const thresholds = Object.fromEntries(Object.entries(policies).filter(([name]) => name !== 'lexical')
      .map(([name, retrieve]) => [name, thresholdFor(calibration, retrieve)]));
    const retrieval = Object.fromEntries(Object.entries(policies)
      .map(([name, retrieve]) => [name, (row) => retrieve(row, thresholds[name])]));
    // All ranking rules and thresholds are fixed before indexing or scoring the new set.
    const holdoutIndexMs = await index(holdoutFixture.notes);
    const rows = await evaluate(holdoutFixture.queries);
    const calculate = (subset) => Object.fromEntries(Object.entries(retrieval)
      .map(([name, retrieve]) => [name, metrics(subset, retrieve, true)]));
    const scores = calculate(rows);
    assert.ok(Object.values(scores).every(({ unexpectedScope }) => unexpectedScope === 0));
    const exactFirstRegressions = Object.fromEntries(Object.entries(retrieval).filter(([name]) => name !== 'lexical')
      .map(([name, get]) => [name, exactRegressions(rows, get)]));
    const estimatedFallbackP95Ms = {
      emptyOnly: p95(rows.map((row) => row.lexicalMs + (row.lexical.length ? 0 : row.semanticMs))),
      gated: p95(rows.map((row) => row.lexicalMs + row.evidenceMs
        + (row.semantic.some(({ key, strong }) => strong && row.lexical.includes(key)) ? 0 : row.semanticMs))),
    };
    console.log(JSON.stringify({
      modelId, revision, modelReadyMs, calibrationQueries: calibration.length,
      holdoutNotes: holdoutFixture.notes.length, holdoutQueries: rows.length, thresholds,
      calibrationIndexMs, holdoutIndexMs, p95LexicalMs: p95(rows.map((row) => row.lexicalMs)),
      p95EmbeddingAndScoringMs: p95(rows.map((row) => row.semanticMs)), estimatedFallbackP95Ms,
      scores, exactFirstRegressions,
      languages: Object.fromEntries([...new Set(rows.map(({ language }) => language))]
        .map((language) => [language, calculate(rows.filter((row) => row.language === language))])),
      cases: rows.map((row) => ({ text: row.text, expected: row.expected,
        ...Object.fromEntries(Object.entries(retrieval).map(([name, get]) => [name, get(row).slice(0, 5)])) })),
    }, null, 2));
  } else {
    const holdout = evaluations.filter((result) => result.split === 'holdout');
    const semanticThreshold = thresholdFor(calibration, (row, threshold) => rank(row, threshold));
    const hybridThreshold = thresholdFor(calibration, (row, threshold) => rank(row, threshold, true));
    const languageMetrics = Object.fromEntries(['en', 'kk', 'ru', 'mixed'].map((language) => {
      const subset = holdout.filter((row) => row.language === language);
      return [language, { lexical: metrics(subset, (row) => row.lexical), hybrid: metrics(subset, (row) => rank(row, hybridThreshold, true)) }];
    }));
    const report = {
      notes: fixture.notes.length, queries: evaluations.length, evaluationQueries: holdout.length, modelId, revision, modelReadyMs,
      p95LexicalMs: p95(evaluations.map((row) => row.lexicalMs)), p95SemanticMs: p95(evaluations.map((row) => row.semanticMs)),
      semanticThreshold, hybridThreshold,
      lexical: metrics(holdout, (row) => row.lexical), semantic: metrics(holdout, (row) => rank(row, semanticThreshold)),
      hybrid: metrics(holdout, (row) => rank(row, hybridThreshold, true)), languages: languageMetrics,
      cases: holdout.map(({ text, expected, lexical, semantic, ...row }) => ({ text, expected, lexical: lexical.slice(0, 5),
        semantic: rank({ ...row, lexical, semantic }, semanticThreshold).slice(0, 5),
        hybrid: rank({ ...row, lexical, semantic }, hybridThreshold, true).slice(0, 5) })),
    };
    assert.deepEqual([report.lexical, report.semantic, report.hybrid].map((item) => item.unexpectedScope), [0, 0, 0]);
    console.log(JSON.stringify(report, null, 2));
  }
} finally {
  try { await extractor?.dispose(); }
  finally {
    await pool.end();
    try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await admin.end(); }
  }
}
