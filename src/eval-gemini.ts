import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { z } from 'zod';
import { parsePlan, type Plan, type PlannerContent, type Query } from './agent-contracts.js';
import { BenchmarkProviderError, createBenchmarkPlanner, defaultBenchmarkModels, qwenRegions } from './benchmark-providers.js';
import { explicitMutationTitle } from './explicit-mutation-target.js';
import { defaultGeminiModel, GeminiPlanner, GeminiPlannerError, plannerResponseSchema, planningInstructions } from './gemini.js';
import { hasSupportedMeetingTime } from './meeting-time-evidence.js';

const now = '2026-11-17T09:00:00.000Z';
const timezone = 'Asia/Almaty';
const languages = ['en', 'ru', 'kk', 'mixed'] as const;
const modalities = ['text', 'audio', 'all'] as const;
const suites = ['telegram', 'schedule'] as const;
type Suite = typeof suites[number];
const audioVariants = ['original', 'reference'] as const;
type AudioVariant = typeof audioVariants[number];
const referenceAudioIds = new Set(['ru-26', 'kk-25', 'mixed-25']);
const providerSchema = z.enum(['gemini', 'deepseek', 'qwen']);
type Provider = z.infer<typeof providerSchema>;
const audioFilePattern = /^audio\/(en|ru|kk|mixed)-\d{2}\.ogg$/;
const fixtureSchema = z.strictObject({
  id: z.string().regex(/^(en|ru|kk|mixed)-\d{2}$/),
  language: z.enum(languages),
  text: z.string().trim().min(1).max(1000),
  audio: z.string().regex(audioFilePattern).optional(),
  expected: z.unknown(),
  questionAnyOf: z.array(z.string().trim().min(1).max(50)).min(1).max(8).optional(),
  exact: z.array(z.enum(['title', 'body'])).min(1).max(2).optional(),
  scenario: z.enum(['quoted-data', 'schedule']).optional(),
  /** A pending clarification: the earlier request and the question the bot asked. `text` is the author's answer. */
  earlier: z.strictObject({ text: z.string().trim().min(1).max(1000), question: z.string().trim().min(1).max(220) }).optional(),
});
const earlierReceivedAt = new Date(Date.parse(now) - 60_000).toISOString();
export type EvalFixture = Omit<z.infer<typeof fixtureSchema>, 'expected'> & { expected: Plan };
type ProposedEntry = Extract<Plan, { kind: 'create' }>['entry'];
type ExactField = NonNullable<EvalFixture['exact']>[number];

function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').replace(/\s+/gu, ' ').trim();
}

function writeTimes(plan: Plan): (string | null)[] {
  switch (plan.kind) {
    case 'create': return [plan.entry.scheduledAt];
    case 'batch': return plan.entries.map((entry) => entry.scheduledAt);
    case 'compound': return plan.steps.flatMap(({ operation }) => writeTimes(operation));
    case 'update': return [plan.scheduledAt];
    default: return [];
  }
}

export function hasValidOggPacketLayout(bytes: Buffer): boolean {
  let offset = 0;
  let packetBytes = 0;
  let packets = 0;
  let ended = false;
  while (offset < bytes.length) {
    if (ended || offset + 27 > bytes.length || bytes.toString('ascii', offset, offset + 4) !== 'OggS'
      || bytes[offset + 4] !== 0) return false;
    const flags = bytes[offset + 5] ?? 0;
    const segments = bytes[offset + 26] ?? 0;
    const dataStart = offset + 27 + segments;
    if (dataStart > bytes.length || Boolean(flags & 1) !== (packetBytes > 0)) return false;
    let pageBytes = 0;
    for (const size of bytes.subarray(offset + 27, dataStart)) {
      pageBytes += size;
      packetBytes += size;
      if (size === 255) continue;
      if (packetBytes === 0) return false;
      packetBytes = 0;
      packets += 1;
    }
    offset = dataStart + pageBytes;
    if (offset > bytes.length) return false;
    ended = Boolean(flags & 4);
  }
  return ended && packetBytes === 0 && packets >= 3;
}

export function hasValidReferenceWav(bytes: Buffer): boolean {
  if (bytes.length < 44 || bytes.length > 8 * 1024 * 1024 || bytes.toString('ascii', 0, 4) !== 'RIFF'
    || bytes.toString('ascii', 8, 12) !== 'WAVE' || bytes.readUInt32LE(4) !== bytes.length - 8) return false;
  let offset = 12;
  let format = false;
  let data = false;
  while (offset + 8 <= bytes.length) {
    const name = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + size > bytes.length) return false;
    if (name === 'fmt ') {
      if (format || size < 16 || bytes.readUInt16LE(start) !== 1 || bytes.readUInt16LE(start + 2) !== 1
        || bytes.readUInt32LE(start + 4) !== 24000 || bytes.readUInt32LE(start + 8) !== 48000
        || bytes.readUInt16LE(start + 12) !== 2 || bytes.readUInt16LE(start + 14) !== 16) return false;
      format = true;
    }
    if (name === 'data') {
      if (!format || data || size === 0 || size % 2 !== 0) return false;
      data = true;
    }
    offset = start + size + (size % 2);
  }
  return format && data && offset === bytes.length;
}

export async function fixtureContent(fixture: EvalFixture, audioVariant: AudioVariant = 'original'): Promise<PlannerContent> {
  if (!fixture.audio) return { kind: 'text', text: fixture.text };
  if (!audioFilePattern.test(fixture.audio) || fixture.audio !== `audio/${fixture.id}.ogg`) throw new Error('Invalid eval audio path');
  if (audioVariant === 'reference' && referenceAudioIds.has(fixture.id)) {
    const bytes = await readFile(new URL(`../../evals/audio-reference/${fixture.id}.wav`, import.meta.url));
    if (!hasValidReferenceWav(bytes)) throw new Error('Invalid reference PCM WAV audio');
    return { kind: 'audio', mimeType: 'audio/wav', bytes };
  }
  const bytes = await readFile(new URL(`../../evals/${fixture.audio}`, import.meta.url));
  const firstPacket = 27 + (bytes[26] ?? 0);
  if (bytes.length < 1000 || bytes.length > 8 * 1024 * 1024 || bytes.toString('ascii', 0, 4) !== 'OggS'
    || bytes.toString('ascii', firstPacket, firstPacket + 8) !== 'OpusHead'
    || !hasValidOggPacketLayout(bytes)) throw new Error('Invalid Ogg Opus eval audio');
  return { kind: 'audio', mimeType: 'audio/ogg', bytes };
}

async function loadFixtures(suite: Suite): Promise<EvalFixture[]> {
  const source = await readFile(new URL(`../../evals/${suite}-intents.jsonl`, import.meta.url), 'utf8');
  const ids = new Set<string>();
  const prompts = new Set<string>();
  const counts = { en: 0, ru: 0, kk: 0, mixed: 0 };
  const fixtures: EvalFixture[] = [];
  for (const [index, line] of source.split(/\r?\n/u).entries()) {
    if (!line.trim()) continue;
    try {
      const fixture = fixtureSchema.parse(JSON.parse(line));
      const expected = parsePlan(fixture.expected);
      const prompt = normalize(fixture.text);
      if (!fixture.id.startsWith(fixture.language + '-') || ids.has(fixture.id) || prompts.has(prompt)) {
        throw new Error('Duplicate or mismatched fixture');
      }
      if ((expected.kind === 'clarify') !== Boolean(fixture.questionAnyOf)) {
        throw new Error('Clarification fixtures need an expected question topic');
      }
      if (fixture.exact && new Set(fixture.exact).size !== fixture.exact.length) {
        throw new Error('Duplicate exact field');
      }
      if (fixture.exact?.includes('body') && !['create', 'batch', 'compound'].includes(expected.kind)) {
        throw new Error('Exact body applies to proposed entries');
      }
      if (fixture.exact?.includes('title') && (expected.kind === 'clarify' || expected.kind === 'notification-preference'
        || (expected.kind === 'query' && expected.query.query !== 'last-meeting'))) {
        throw new Error('Exact title requires a title in the proposed plan');
      }
      if (writeTimes(expected).some((value) => value && Date.parse(value) <= Date.parse(now))) {
        throw new Error('Write date must be in the future');
      }
      const evalFixture = { ...fixture, expected };
      if (suite === 'schedule' && planDifferences(expected, evalFixture).length) {
        throw new Error('Expected schedule plan does not match its authored request');
      }
      if (fixture.audio) await fixtureContent(evalFixture);
      ids.add(fixture.id);
      prompts.add(prompt);
      counts[fixture.language] += 1;
      fixtures.push(evalFixture);
    } catch {
      throw new Error('Invalid eval fixture at line ' + (index + 1));
    }
  }
  if (suite === 'telegram' && (fixtures.length < 60 || languages.some((language) => counts[language] < 12))) {
    throw new Error('Expected at least 60 fixtures, including at least 12 in each language group');
  }
  if (suite === 'schedule' && (fixtures.length < 8 || languages.some((language) => counts[language] === 0)
    || fixtures.some((fixture) => fixture.scenario !== 'schedule' || fixture.audio))) {
    throw new Error('Expected at least 8 text schedule fixtures spread across the language groups');
  }
  const audioCount = fixtures.filter((fixture) => fixture.audio).length;
  console.log('Fixtures:', fixtures.length, JSON.stringify(counts), `(${audioCount} audio)`, 'Reference:', now, timezone);
  return fixtures;
}

function sameInstant(actual: string | null, expected: string | null): boolean {
  return actual === expected || (actual !== null && expected !== null && Date.parse(actual) === Date.parse(expected));
}

const calendarDay = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
function sameSchedule(actual: string | null, expected: string | null, dayOnly: boolean): boolean {
  return dayOnly && actual && expected ? calendarDay.format(new Date(actual)) === calendarDay.format(new Date(expected))
    : sameInstant(actual, expected);
}

function contains(actual: string, expected: string): boolean {
  return normalize(actual).includes(normalize(expected));
}

function literal(text: string): string {
  return text.normalize('NFC').replace(/\r\n/gu, '\n');
}

function sameLiteral(actual: string | null | undefined, expected: string | null | undefined): boolean {
  return typeof actual === 'string' && typeof expected === 'string' ? literal(actual) === literal(expected) : actual === expected;
}

function exactList(actual: string[] | undefined, expected: string[] | undefined): boolean {
  if (expected === undefined) return true;
  const actualValues = (actual ?? []).map(literal).sort();
  const expectedValues = expected.map(literal).sort();
  return actualValues.length === expectedValues.length
    && expectedValues.every((value, index) => value === actualValues[index]);
}

function entryDifferences(actual: ProposedEntry, expected: ProposedEntry, exact: ExactField[], taskDayOnly = false): string[] {
  const matchesTitle = exact.includes('title') ? literal(actual.title) === literal(expected.title) : contains(actual.title, expected.title);
  const matchesBody = actual.body === null || expected.body === null ? actual.body === expected.body
    : exact.includes('body') ? literal(actual.body) === literal(expected.body) : contains(actual.body, expected.body);
  return [
    ...(actual.kind === expected.kind ? [] : ['entry.kind']),
    ...(matchesTitle ? [] : ['entry.title']),
    ...(sameSchedule(actual.scheduledAt, expected.scheduledAt, taskDayOnly && expected.kind === 'task') ? [] : ['entry.schedule']),
    ...(matchesBody ? [] : ['entry.body']),
    ...(exactList(actual.aliases, expected.aliases) ? [] : ['entry.aliases']),
    ...(exactList(actual.personNames, expected.personNames) ? [] : ['entry.participants']),
  ];
}

function matchesBatch(actual: ProposedEntry[], expected: ProposedEntry[], exact: ExactField[]): boolean {
  // Match distinct entries even when a broad substring can also match a more specific entry.
  const [entry, ...remaining] = expected;
  if (!entry) return actual.length === 0;
  return actual.some((candidate, index) => entryDifferences(candidate, entry, exact).length === 0
    && matchesBatch(actual.filter((_, candidateIndex) => candidateIndex !== index), remaining, exact));
}

function queryDifferences(actual: Query, expected: Query, matchesTitle: (actual: string, expected: string) => boolean): string[] {
  switch (expected.query) {
    case 'agenda': return actual.query !== 'agenda' ? ['query.kind'] : [
      ...(sameInstant(actual.start, expected.start) ? [] : ['query.start']),
      ...(sameInstant(actual.end, expected.end) ? [] : ['query.end']),
    ];
    case 'overdue': return actual.query !== 'overdue' ? ['query.kind']
      : sameInstant(actual.before, expected.before) ? [] : ['query.before'];
    case 'last-meeting': return actual.query !== 'last-meeting' ? ['query.kind'] : [
      ...(matchesTitle(actual.title, expected.title) ? [] : ['query.title']),
      ...(sameInstant(actual.before, expected.before) ? [] : ['query.before']),
    ];
  }
}

export function planDifferences(actual: Plan, fixture: EvalFixture): string[] {
  const { expected, exact = [] } = fixture;
  if (actual.kind !== expected.kind) return ['intent'];
  const matchesTitle = exact.includes('title') ? (left: string, right: string) => literal(left) === literal(right) : contains;
  switch (expected.kind) {
    case 'clarify': return actual.kind === 'clarify' && actual.question.endsWith('?')
      && fixture.questionAnyOf?.some((topic) => contains(actual.question, topic)) ? [] : ['clarification'];
    case 'create': return actual.kind === 'create' ? entryDifferences(actual.entry, expected.entry, exact, fixture.scenario === 'schedule') : ['intent'];
    case 'update': return actual.kind !== 'update' ? ['intent'] : [
      ...(actual.recordKind === expected.recordKind ? [] : ['target.kind']),
      ...(matchesTitle(actual.title, expected.title) ? [] : ['target.title']),
      ...(sameLiteral(actual.personName, expected.personName) ? [] : ['target.person']),
      ...(sameSchedule(actual.scheduledAt, expected.scheduledAt, fixture.scenario === 'schedule' && expected.recordKind === 'task') ? [] : ['target.schedule']),
      ...(actual.occurrenceDay === expected.occurrenceDay ? [] : ['target.occurrence-day']),
    ];
    case 'edit': return actual.kind !== 'edit' ? ['intent'] : [
      ...(actual.recordKind === expected.recordKind ? [] : ['target.kind']),
      ...(matchesTitle(actual.title, expected.title) ? [] : ['target.title']),
      ...(sameLiteral(actual.changes.title, expected.changes.title) ? [] : ['changes.title']),
      ...(sameLiteral(actual.changes.body, expected.changes.body) ? [] : ['changes.body']),
    ];
    case 'cancel': return actual.kind === 'cancel' && matchesTitle(actual.title, expected.title) ? [] : ['target.title'];
    case 'complete': return actual.kind === 'complete' && matchesTitle(actual.title, expected.title) ? [] : ['target.title'];
    case 'query': return actual.kind === 'query' ? queryDifferences(actual.query, expected.query, matchesTitle) : ['intent'];
    case 'notification-preference': {
      if (actual.kind !== 'notification-preference') return ['intent'];
      if (actual.preference.kind !== expected.preference.kind) return ['preference.kind'];
      return isDeepStrictEqual(actual.preference, expected.preference) ? [] : ['preference.value'];
    }
    case 'answer': return actual.kind === 'answer' && contains(actual.text, expected.text)
      && isDeepStrictEqual(actual.sourceIds, expected.sourceIds) ? [] : ['answer'];
    case 'batch': {
      if (actual.kind !== 'batch') return ['intent'];
      if (actual.entries.length !== expected.entries.length) return ['batch.count'];
      return matchesBatch(actual.entries, expected.entries, exact) ? [] : ['batch.entries'];
    }
    case 'compound': {
      if (actual.kind !== 'compound') return ['intent'];
      if (actual.steps.length !== expected.steps.length) return ['compound.count'];
      const clause = (quote: string) => literal(quote).trim().replace(/[;.!]+$/u, '').trim();
      return expected.steps.flatMap((step, index) => {
        const response = actual.steps[index]!;
        const prefix = `compound.${index + 1}`;
        const { operation } = response;
        const timing = operation.kind !== step.operation.kind ? undefined
          : operation.kind === 'create' && operation.entry.kind === 'meeting' ? operation.entry
            : operation.kind === 'update' && operation.recordKind === 'meeting' ? operation : undefined;
        const clock = !timing || hasSupportedMeetingTime({ scheduledAt: timing.scheduledAt, evidence: timing.timeEvidence,
          timezone, now, currentText: response.quote });
        return [
          ...(fixture.text.includes(response.quote) && clause(response.quote) === clause(step.quote) ? [] : [`${prefix}.quote`]),
          ...planDifferences(response.operation, { ...fixture, expected: step.operation }).map((field) => `${prefix}.${field}`),
          ...(clock ? [] : [`${prefix}.clock-evidence`]),
        ];
      });
    }
    case 'memory-offer': return actual.kind === 'memory-offer' && actual.factKind === expected.factKind ? [] : ['memory-offer'];
    case 'research': return actual.kind === 'research' && actual.mode === expected.mode ? [] : ['research'];
    case 'emergency': return actual.kind === 'emergency' && actual.category === expected.category ? [] : ['emergency'];
    case 'voice-call': return actual.kind === 'voice-call' && actual.mode === expected.mode ? [] : ['voice-call'];
    case 'study-plan': return actual.kind === 'study-plan' && actual.mode === expected.mode ? [] : ['study-plan'];
    case 'no-speech': return [];
  }
}

function boundedInteger(name: string, value: string, minimum: number, maximum: number): number {
  const number = Number(value);
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new Error(name + ' must be between ' + minimum + ' and ' + maximum);
  }
  return number;
}

function plannerFor(provider: Provider, override?: string) {
  const envPrefix = provider.toUpperCase();
  const keyName = `${envPrefix}_API_KEY`;
  const key = process.env[keyName]?.trim();
  if (!key) throw new Error(`Set ${keyName} to run a live eval`);
  const model = override?.trim() || process.env[`${envPrefix}_MODEL`]?.trim()
    || (provider === 'gemini' ? defaultGeminiModel : defaultBenchmarkModels[provider]);
  if (provider === 'gemini') return { model, planner: new GeminiPlanner(key, model) };
  const region = provider === 'qwen' ? process.env.QWEN_REGION?.trim() : undefined;
  const parsedRegion = z.enum(qwenRegions).optional().safeParse(region || undefined);
  if (!parsedRegion.success) throw new Error('QWEN_REGION does not name a supported Model Studio region');
  return { model, planner: createBenchmarkPlanner({ provider, apiKey: key, model,
    buildPrompt: planningInstructions, responseSchema: plannerResponseSchema,
    qwenRegion: parsedRegion.data, qwenWorkspaceId: process.env.QWEN_WORKSPACE_ID?.trim() || undefined }) };
}

async function evaluate(fixtures: EvalFixture[], offset: number, limit: number, delayMs: number, provider: Provider,
  override?: string, audioVariant: AudioVariant = 'original'): Promise<void> {
  const { planner, model } = plannerFor(provider, override);
  console.log('Provider and model:', provider, model);
  const sample = fixtures.slice(offset, offset + limit);
  if (sample.some((fixture) => fixture.audio)) console.log('Audio variant:', audioVariant,
    audioVariant === 'reference' ? '(Gemini TTS RU/KK/mixed WAV; original English Ogg)' : '(original corpus Ogg; unchanged)');
  let passed = 0;
  let attempted = 0;
  const byLanguage = {
    en: { passed: 0, attempted: 0 }, ru: { passed: 0, attempted: 0 },
    kk: { passed: 0, attempted: 0 }, mixed: { passed: 0, attempted: 0 },
  };
  const failed: string[] = [];
  const byField = new Map<string, number>();
  const plannerLatencies: number[] = [];
  const byModality = { text: { passed: 0, attempted: 0 }, audio: { passed: 0, attempted: 0 } };
  let quotedAttempts = 0;
  let quotedPasses = 0;
  let providerErrors = 0;
  let usageReports = 0;
  let inputTokens = 0;
  let outputWithThinking = 0;

  for (const fixture of sample) {
    if (attempted > 0) await delay(delayMs);
    attempted += 1;
    const group = byLanguage[fixture.language];
    const modalityGroup = byModality[fixture.audio ? 'audio' : 'text'];
    group.attempted += 1;
    modalityGroup.attempted += 1;
    if (fixture.scenario === 'quoted-data') quotedAttempts += 1;
    try {
      const content = await fixtureContent(fixture, audioVariant);
      const start = performance.now();
      const exactMutation = (['update', 'edit', 'cancel', 'complete'] as const)
        .some((kind) => explicitMutationTitle(fixture.text, kind) !== null);
      const proposed = await planner.plan({ content, now, timezone,
        ...(fixture.earlier ? { earlierTurn: { content: { kind: 'text', text: fixture.earlier.text }, question: fixture.earlier.question,
          receivedAt: earlierReceivedAt } } : {}),
        ...(fixture.scenario === 'schedule' ? { compoundWrites: true, exactLookup: true, noteCapture: true,
          ...(!exactMutation ? { searchMemory: async () => [] } : {}) } : {}), reportUsage: async (usage) => {
        usageReports += 1;
        inputTokens += usage.inputTokens;
        outputWithThinking += usage.outputTokens + usage.thinkingTokens;
      } });
      plannerLatencies.push(performance.now() - start);
      const fields = planDifferences(proposed, fixture);
      if (fields.length === 0) {
        passed += 1;
        group.passed += 1;
        modalityGroup.passed += 1;
        if (fixture.scenario === 'quoted-data') quotedPasses += 1;
      } else {
        failed.push(`${fixture.id} (${fields.join(', ')})`);
        for (const field of fields) byField.set(field, (byField.get(field) ?? 0) + 1);
      }
    } catch (error) {
      providerErrors += 1;
      const status = error instanceof GeminiPlannerError || error instanceof BenchmarkProviderError ? error.status : undefined;
      failed.push(fixture.id + (status ? ' (HTTP ' + status + ')' : ' (provider or invalid proposal)'));
      if (status && [401, 403, 404, 429].includes(status)) break;
    }
  }

  const rate = 100 * passed / attempted;
  console.log('Intent and key fields:', passed + '/' + attempted, '(' + rate.toFixed(1) + '%)');
  console.log('By language:', languages.filter((language) => byLanguage[language].attempted > 0)
    .map((language) => language + ' ' + byLanguage[language].passed + '/' + byLanguage[language].attempted).join(', '));
  console.log('By modality:', Object.entries(byModality).filter(([, group]) => group.attempted > 0)
    .map(([modality, group]) => `${modality} ${group.passed}/${group.attempted}`).join(', '));
  const times = plannerLatencies.sort((left, right) => left - right);
  const p50 = times[Math.ceil(times.length / 2) - 1];
  if (p50 !== undefined) console.log('Planner latency p50:', `${Math.round(p50)} ms (${times.length} valid responses)`);
  if (usageReports) console.log('Reported token usage:', `${inputTokens} input, ${outputWithThinking} output including thinking (${usageReports}/${attempted} responses)`);
  console.log('Requested:', sample.length, 'Remaining in selection:', sample.length - attempted);
  if (quotedAttempts) console.log('Quoted data cases:', `${quotedPasses}/${quotedAttempts}`);
  if (providerErrors) console.log('Provider or invalid proposal errors:', providerErrors);
  if (byField.size) console.log('Field mismatches:', [...byField.entries()].map(([field, count]) => `${field} ${count}`).join(', '));
  if (failed.length) console.log('Failing case IDs:', failed.join(', '));
  if (attempted < sample.length || rate < 90 || quotedPasses < quotedAttempts) process.exitCode = 1;
}

async function main(): Promise<void> {
  const { values } = parseArgs({ args: process.argv.slice(2), options: {
    'check-fixtures': { type: 'boolean' }, live: { type: 'boolean' },
    limit: { type: 'string' }, offset: { type: 'string' }, 'delay-ms': { type: 'string' }, modality: { type: 'string' },
    provider: { type: 'string' }, model: { type: 'string' },
    'audio-variant': { type: 'string' }, suite: { type: 'string' },
  } });
  const suite = z.enum(suites).safeParse(values.suite ?? 'telegram');
  if (!suite.success) throw new Error('--suite must be telegram or schedule');
  const fixtures = await loadFixtures(suite.data);
  if (!values.live) {
    if (values.limit || values.offset || values['delay-ms'] || values.modality || values.provider || values.model || values['audio-variant']) throw new Error('Batch options require --live');
    console.log('Fixture checks passed. No network requests made.');
    return;
  }
  if (values['check-fixtures']) throw new Error('Use --check-fixtures or --live');
  const modality = z.enum(modalities).safeParse(values.modality ?? 'text');
  if (!modality.success) throw new Error('--modality must be text, audio or all');
  const audioVariant = z.enum(audioVariants).safeParse(values['audio-variant'] ?? 'original');
  if (!audioVariant.success || (values['audio-variant'] && modality.data === 'text')) {
    throw new Error('--audio-variant must be original or reference and requires --modality audio or all');
  }
  const provider = providerSchema.safeParse(values.provider ?? 'gemini');
  if (!provider.success) throw new Error('--provider must be gemini, deepseek or qwen');
  if (provider.data !== 'gemini' && modality.data !== 'text') throw new Error('DeepSeek and Qwen benchmark adapters support text fixtures only');
  const selected = fixtures.filter((fixture) => modality.data === 'all' || (fixture.audio ? 'audio' : 'text') === modality.data);
  if (!selected.length) throw new Error('No fixtures for the requested modality');
  const offset = boundedInteger('--offset', values.offset ?? '0', 0, selected.length - 1);
  const limit = boundedInteger('--limit', values.limit ?? String(Math.min(8, selected.length)), 1, Math.min(selected.length, 100));
  const delayMs = boundedInteger('--delay-ms', values['delay-ms'] ?? '12000', 0, 60_000);
  await evaluate(selected, offset, limit, delayMs, provider.data, values.model, audioVariant.data);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Eval command failed');
    process.exitCode = 1;
  });
}
