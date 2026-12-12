import { createHash, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import type { AgentReply } from './agent.js';
import { agentMessages } from './agent-messages.js';
import { tap } from './commands.js';
import type { Entry, ModelUsage, ResearchPlan, UserMemoryFact, Workspace } from './agent-contracts.js';
import type { ChannelEvent } from './channels.js';
import { localDate, savedNoteId } from './assistant-workspace.js';
import { googleSearchLink, type GroundedAnswer, type GroundedSearcher, type ResearchLanguage } from './research-grounding.js';

/**
 * Research with sources and meeting briefs.
 *
 * Privacy rules enforced here, not left to the model:
 *  - A web query is only ever an organization or topic name taken from the author's own message (or a meeting title the
 *    author already sees). Note text, memory facts and e-mail addresses are never part of it.
 *  - In a meeting brief the web search is only offered, with the exact query shown, and runs after the owner taps the button.
 *  - Grounded results are not stored. They are shown once and dropped.
 */

export interface ResearchSettings { enabled: boolean; dailyLimit: number }

/** RESEARCH_ENABLED must be exactly "true" and a Gemini key must exist. RESEARCH_DAILY_LIMIT defaults to 20 grounded calls per owner per day. */
export function researchSettings(env: NodeJS.ProcessEnv = process.env): ResearchSettings {
  const enabled = env.RESEARCH_ENABLED?.trim() === 'true' && Boolean(env.GEMINI_API_KEY?.trim());
  const raw = env.RESEARCH_DAILY_LIMIT?.trim();
  const limit = raw === undefined || raw === '' ? 20 : Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('RESEARCH_DAILY_LIMIT must be a whole number from 1 to 1000');
  return { enabled, dailyLimit: limit };
}

// ---------- validating what the planner proposed ----------

const emailLike = /[^\s@]+@[^\s@]+/u;
const urlLike = /(?:https?:\/\/|www\.)\S+/iu;
const longDigits = /\d[\d\s().-]{6,}\d/u;

function words(value: string): string[] {
  return value.normalize('NFKC').toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Same word allowing a case ending: they share a stem of at least 4 letters (or are equal when shorter). */
function sameWord(left: string, right: string): boolean {
  if (left === right) return true;
  const stem = Math.min(4, left.length, right.length);
  return stem >= 3 && left.slice(0, stem) === right.slice(0, stem);
}

function inWords(value: string, source: readonly string[]): boolean {
  return words(value).filter((word) => word.length >= 3 || /\d/u.test(word))
    .every((word) => source.some((candidate) => sameWord(word, candidate)));
}

function publicText(value: string): boolean {
  return !emailLike.test(value) && !urlLike.test(value) && !longDigits.test(value);
}

/**
 * The research plan if every field is made of the author's own words and contains nothing private-looking, else null.
 * This is what stops a model (or a note or page it read) from smuggling other text into a web query.
 */
export function validateResearchPlan(plan: ResearchPlan, authoredText: string | undefined): ResearchPlan | null {
  if (!authoredText?.trim()) return null;
  const authored = words(authoredText);
  const fields = [plan.topic, plan.organization, plan.person].filter((value): value is string => value !== undefined);
  if (!fields.every((value) => publicText(value) && words(value).length > 0 && inWords(value, authored))) return null;
  if (plan.mode === 'web') return { kind: 'research', mode: 'web', topic: plan.topic.replace(/\s+/gu, ' ').trim() };
  if (plan.day && !/^\d{4}-\d{2}-\d{2}$/u.test(plan.day)) return null;
  return { ...plan, topic: plan.topic.replace(/\s+/gu, ' ').trim() };
}

/** The only text that may go to web search for a brief: an organization the author named. */
export function briefWebQuery(plan: ResearchPlan): string | undefined {
  return plan.organization && publicText(plan.organization) ? plan.organization.replace(/\s+/gu, ' ').trim().slice(0, 100) : undefined;
}

const titleStop = new Set(['встреча', 'созвон', 'звонок', 'митинг', 'планерка', 'синк', 'обед', 'ужин', 'завтрак', 'кездесу', 'meeting', 'call', 'sync',
  'standup', 'lunch', 'dinner', 'review', 'demo', 'интервью', 'interview', 'для', 'с', 'и', 'по', 'на', 'the', 'with', 'and', 'for']);

/** A company-looking name in a calendar title (capitalised words, not generic meeting words), or undefined. */
export function publicNameFromTitle(title: string): string | undefined {
  if (!publicText(title)) return undefined;
  const run: string[] = [];
  for (const [index, token] of title.normalize('NFKC').split(/\s+/u).entries()) {
    const clean = token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    // A capital at the very start of a Cyrillic title is just the start of a sentence.
    const startOnly = index === 0 && !/[A-Za-z]/u.test(clean) && clean !== clean.toLocaleUpperCase();
    const proper = /^\p{Lu}/u.test(clean) && clean.length >= 3 && !startOnly && !titleStop.has(clean.toLocaleLowerCase());
    if (proper) run.push(clean);
    else if (run.length) break;
  }
  return run.length ? run.slice(0, 3).join(' ') : undefined;
}

// ---------- storage ----------

const subjectKeyPattern = /^[0-9a-f]{64}$/u;
const tokenPattern = /^[A-Za-z0-9_-]{22}$/u;
const promptHours = 24;

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function owner(subject: string): string {
  if (!subjectKeyPattern.test(subject)) throw new Error('Invalid research subject');
  return subject;
}

export class ResearchStore {
  constructor(private readonly pool: Pool) {}

  /** Reserves one grounded call for today (UTC). False when the owner is at the limit. */
  async consume(subject: string, limit: number, now: Date): Promise<boolean> {
    const { rowCount } = await this.pool.query(`
      INSERT INTO research_usage AS usage (subject_key, day, calls) VALUES ($1, $2::date, 1)
      ON CONFLICT (subject_key, day) DO UPDATE SET calls = usage.calls + 1 WHERE usage.calls < $3
    `, [owner(subject), now.toISOString().slice(0, 10), limit]);
    return rowCount === 1;
  }

  /** Gives a reserved call back when the provider failed, so an outage does not use the allowance. */
  async refund(subject: string, now: Date): Promise<void> {
    await this.pool.query(`UPDATE research_usage SET calls = greatest(0, calls - 1) WHERE subject_key = $1 AND day = $2::date`,
      [owner(subject), now.toISOString().slice(0, 10)]);
  }

  async usedToday(subject: string, now: Date): Promise<number> {
    const { rows: [row] } = await this.pool.query<{ calls: number }>(
      'SELECT calls FROM research_usage WHERE subject_key = $1 AND day = $2::date', [owner(subject), now.toISOString().slice(0, 10)]);
    return row?.calls ?? 0;
  }

  /** Stores a query the owner has been shown; returns the button token. */
  async offerSearch(subject: string, query: string, now: Date): Promise<string> {
    const token = randomBytes(16).toString('base64url');
    await this.pool.query(`
      INSERT INTO research_prompts (subject_key, token_hash, kind, query, expires_at) VALUES ($1, $2, 'web', $3, $4)
    `, [owner(subject), hash(token), query.slice(0, 160), new Date(now.getTime() + promptHours * 3_600_000)]);
    return token;
  }

  /** Single use: the row is deleted by the press, so a replayed or forwarded button finds nothing. */
  async takeSearch(subject: string, token: string, now: Date): Promise<string | null> {
    if (!tokenPattern.test(token)) return null;
    const { rows: [row] } = await this.pool.query<{ query: string }>(`
      DELETE FROM research_prompts WHERE subject_key = $1 AND token_hash = $2 AND kind = 'web' AND expires_at > $3 RETURNING query
    `, [owner(subject), hash(token), now]);
    return row?.query ?? null;
  }

  /** True the first time a meeting occurrence is claimed, so an automatic brief is sent once. */
  async claimBrief(subject: string, occurrence: string, expiresAt: Date): Promise<boolean> {
    const { rowCount } = await this.pool.query(`
      INSERT INTO research_prompts (subject_key, token_hash, kind, expires_at) VALUES ($1, $2, 'sent', $3) ON CONFLICT DO NOTHING
    `, [owner(subject), hash(`brief:${occurrence}`), expiresAt]);
    return rowCount === 1;
  }

  async briefMinutes(subject: string): Promise<number | null> {
    const { rows: [row] } = await this.pool.query<{ brief_minutes: number | null }>(
      'SELECT brief_minutes FROM research_settings WHERE subject_key = $1', [owner(subject)]);
    return row?.brief_minutes ?? null;
  }

  async setBriefMinutes(subject: string, minutes: number | null): Promise<void> {
    await this.pool.query(`
      INSERT INTO research_settings (subject_key, brief_minutes) VALUES ($1, $2)
      ON CONFLICT (subject_key) DO UPDATE SET brief_minutes = excluded.brief_minutes, updated_at = statement_timestamp()
    `, [owner(subject), minutes]);
  }

  async purge(now: Date): Promise<void> {
    await this.pool.query('DELETE FROM research_prompts WHERE expires_at <= $1', [now]);
  }
}

// ---------- copy ----------

type Copy = {
  noSources: string;
  failed: string;
  limit: (limit: number) => string;
  sources: string;
  suggestions: string;
  caution: string;
  briefTitle: (subject: string) => string;
  meeting: (title: string, when: string) => string;
  notes: string;
  facts: string;
  nothing: string;
  offer: (query: string) => string;
  searchButton: (query: string) => string;
  skipButton: string;
  skipped: string;
  expired: string;
  autoTitle: (title: string, when: string) => string;
  unclear: string;
};

const copy: Record<ResearchLanguage, Copy> = {
  ru: {
    noSources: 'Не нашёл надёжных источников в интернете по этому запросу, поэтому ничего не утверждаю. Попробуй уточнить название.',
    failed: 'Не получилось сходить в интернет прямо сейчас. Попробуй позже, лимит не потрачен.',
    limit: (limit) => `На сегодня лимит поиска в интернете исчерпан (${limit}). Он обновится завтра.`,
    sources: 'Источники:', suggestions: 'Поиск Google:',
    caution: 'Это данные из открытых источников, они могут быть неточными. Проверяй важное по ссылкам.',
    briefTitle: (subject) => `Подготовка к встрече: ${subject}`,
    meeting: (title, when) => `Встреча: «${title}», ${when}`,
    notes: 'Что есть в твоих заметках:', facts: 'Что я помню о тебе:',
    nothing: 'В твоих заметках пока ничего об этом нет.',
    offer: (query) => `Могу поискать в интернете открытые данные: «${query}». В поиск уйдёт только это название, без заметок и адресов.`,
    searchButton: (query) => `Искать: ${query}`.slice(0, 60), skipButton: 'Не нужно', skipped: 'Хорошо, без поиска в интернете.',
    expired: 'Эта кнопка больше не действует. Попроси подготовку к встрече ещё раз.',
    autoTitle: (title, when) => `Скоро встреча «${title}» (${when}). Коротко, что у меня есть:`,
    unclear: 'Уточни, что именно найти в интернете.',
  },
  en: {
    noSources: 'I found no reliable web sources for this, so I am not claiming anything. Try a more specific name.',
    failed: 'I could not reach the web right now. Try again later; your daily allowance was not used.',
    limit: (limit) => `You have used today’s web search allowance (${limit}). It resets tomorrow.`,
    sources: 'Sources:', suggestions: 'Google search:',
    caution: 'This comes from public web sources and may be inaccurate. Check anything important at the links.',
    briefTitle: (subject) => `Meeting brief: ${subject}`,
    meeting: (title, when) => `Meeting: “${title}”, ${when}`,
    notes: 'From your notes:', facts: 'What I remember about you:',
    nothing: 'Nothing in your notes about this yet.',
    offer: (query) => `I can look up public information on the web: “${query}”. Only this name is sent to search, never your notes or addresses.`,
    searchButton: (query) => `Search: ${query}`.slice(0, 60), skipButton: 'No thanks', skipped: 'OK, no web search.',
    expired: 'That button is no longer valid. Ask for the meeting brief again.',
    autoTitle: (title, when) => `“${title}” starts soon (${when}). Here is what I have:`,
    unclear: 'Tell me what exactly to look up on the web.',
  },
  kk: {
    noSources: 'Бұл сұраныс бойынша интернеттен сенімді дереккөз таппадым, сондықтан ештеңе мәлімдемеймін. Атауын нақтылап көр.',
    failed: 'Қазір интернетке шыға алмадым. Кейінірек қайталап көр, лимит жұмсалған жоқ.',
    limit: (limit) => `Бүгінгі интернеттен іздеу лимиті бітті (${limit}). Ертең жаңарады.`,
    sources: 'Дереккөздер:', suggestions: 'Google іздеуі:',
    caution: 'Бұл ашық дереккөздердегі ақпарат, дәл болмауы мүмкін. Маңызды нәрсені сілтемелерден тексер.',
    briefTitle: (subject) => `Кездесуге дайындық: ${subject}`,
    meeting: (title, when) => `Кездесу: «${title}», ${when}`,
    notes: 'Жазбаларыңдағы дерек:', facts: 'Сен туралы есімде:',
    nothing: 'Жазбаларыңда бұл туралы әзірге ештеңе жоқ.',
    offer: (query) => `Интернеттен ашық деректі іздей аламын: «${query}». Іздеуге тек осы атау кетеді, жазбалар мен мекенжайлар кетпейді.`,
    searchButton: (query) => `Іздеу: ${query}`.slice(0, 60), skipButton: 'Керек емес', skipped: 'Жарайды, интернеттен іздемеймін.',
    expired: 'Бұл батырма енді жұмыс істемейді. Кездесуге дайындықты қайта сұра.',
    autoTitle: (title, when) => `«${title}» кездесуі жақында (${when}). Менде мынау бар:`,
    unclear: 'Интернеттен нақты нені іздеу керегін жаз.',
  },
};

const locales: Record<ResearchLanguage, string> = { ru: 'ru-RU', en: 'en-GB', kk: 'kk-KZ' };

function describeTime(value: string | null, language: ResearchLanguage, timezone: string): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(locales[language], { timeZone: timezone, weekday: 'short', day: 'numeric', month: 'short',
    ...(/T\d{2}:/u.test(value) ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' as const } : {}) }).format(date);
}

/** The reply for a grounded answer: text, numbered sources (title and link), Search Suggestions as Google links, a caution. */
export function renderGroundedAnswer(answer: GroundedAnswer, language: ResearchLanguage): string {
  const words = copy[language];
  const lines = [answer.text, '', words.sources, ...answer.sources.map((source, index) => `${index + 1}. ${source.title} — ${source.url}`)];
  // Search Suggestions cannot be rendered as Google's HTML chips in Telegram, so each query is offered unchanged as a link to Google Search.
  const suggestions = answer.suggestions.slice(0, 3).map((query) => `${query}: ${googleSearchLink(query)}`);
  if (suggestions.length) lines.push('', words.suggestions, ...suggestions);
  lines.push('', words.caution);
  return lines.join('\n');
}

// ---------- brief from the owner's own data ----------

const maxBriefNotes = 4;
const excerptChars = 160;

function excerpt(body: string | null | undefined): string {
  const text = (body ?? '').replace(/\s+/gu, ' ').trim();
  return text.length > excerptChars ? `${text.slice(0, excerptChars - 1).trimEnd()}…` : text;
}

function relevant(entry: Pick<Entry, 'title' | 'body'>, terms: readonly string[]): boolean {
  const haystack = words(`${entry.title} ${entry.body ?? ''}`);
  return terms.some((term) => words(term).some((word) => word.length >= 3 && haystack.some((candidate) => sameWord(word, candidate))));
}

export interface BriefContext {
  workspace: Workspace;
  timezone: string;
  language: ResearchLanguage;
  now: Date;
  facts?: () => Promise<UserMemoryFact[]>;
}

export interface BriefSubject { terms: string[]; day?: string; heading: string }

/** Notes, calendar and memory lines for the owner. Returns the lines and whether anything was found. */
export async function briefFromOwnData(subject: BriefSubject, context: BriefContext): Promise<{ lines: string[]; found: boolean }> {
  const words_ = copy[context.language];
  const { workspace, timezone, now } = context;
  const terms = subject.terms.filter((term) => words(term).length > 0);
  const lines: string[] = [];
  let found = false;

  const notes = new Map<string, Entry>();
  for (const term of terms) {
    if (!workspace.searchMemory) break;
    let results: Entry[] = [];
    try { results = await workspace.searchMemory({ query: term.slice(0, 180), kinds: ['note', 'person'] }); }
    catch { results = []; }
    for (const entry of results) {
      if ((entry.kind !== 'note' && entry.kind !== 'person') || entry.status === 'cancelled' || notes.has(entry.id)) continue;
      if (relevant(entry, terms)) notes.set(entry.id, entry);
    }
  }

  let meeting: Entry | undefined;
  try {
    const start = subject.day ? new Date(Date.parse(`${subject.day}T00:00:00Z`) - 14 * 3_600_000) : now;
    const end = subject.day ? new Date(start.getTime() + 52 * 3_600_000) : new Date(now.getTime() + 3 * 86_400_000);
    const agenda = await workspace.query({ query: 'agenda', start: start.toISOString(), end: end.toISOString() });
    meeting = agenda.filter((entry) => entry.kind === 'meeting' && entry.status === 'open' && entry.scheduledAt
      && Date.parse(entry.scheduledAt) >= now.getTime() - 5 * 60_000
      && (!subject.day || localDate(entry.scheduledAt, timezone) === subject.day) && relevant(entry, terms))
      .sort((left, right) => Date.parse(left.scheduledAt!) - Date.parse(right.scheduledAt!))[0];
  } catch {
    meeting = undefined;
  }
  if (meeting) {
    lines.push(words_.meeting(meeting.title.slice(0, 120), describeTime(meeting.scheduledAt, context.language, timezone)));
    found = true;
  }

  if (notes.size) {
    found = true;
    lines.push('', words_.notes);
    for (const entry of [...notes.values()].slice(0, maxBriefNotes)) {
      const id = savedNoteId(entry);
      const text = excerpt(entry.body);
      lines.push(`• ${entry.title.slice(0, 80)}${text ? ` — ${text}` : ''}${id ? ` (${tap('note_show', id)})` : ''}`);
    }
  }

  if (context.facts) {
    let facts: UserMemoryFact[] = [];
    try { facts = await context.facts(); } catch { facts = []; }
    const mine = facts.filter((fact) => relevant({ title: fact.text, body: null }, terms)).slice(0, 2);
    if (mine.length) {
      found = true;
      lines.push('', words_.facts, ...mine.map((fact) => `• ${fact.text.slice(0, 200)}`));
    }
  }
  return { lines, found };
}

// ---------- the planner-facing and button-facing API ----------

export interface ResearchContext { language?: ResearchLanguage; timezone: string; now: string }

export interface ResearchPlanning {
  /** Runs a validated research plan and returns the reply. */
  run(plan: ResearchPlan, context: ResearchContext): Promise<AgentReply>;
}

export interface ResearchButtonOptions {
  subject: string;
  store: Pick<ResearchStore, 'consume' | 'refund' | 'offerSearch' | 'takeSearch'>;
  researcher: GroundedSearcher;
  dailyLimit: number;
  checkAccess(): Promise<void>;
  /** The shared model gate (per-minute and daily caps). Asked before this search's own allowance is used. */
  allowModel?: () => Promise<boolean>;
  language?: () => Promise<ResearchLanguage | undefined>;
  reportUsage?: (usage: ModelUsage) => Promise<void>;
  clock?: () => Date;
}

export interface ResearchOptions extends ResearchButtonOptions {
  workspace: Workspace;
  facts?: () => Promise<UserMemoryFact[]>;
}

async function groundedReply(query: string, language: ResearchLanguage, options: ResearchButtonOptions): Promise<AgentReply> {
  const words_ = copy[language];
  const now = (options.clock ?? (() => new Date()))();
  await options.checkAccess();
  if (options.allowModel && !await options.allowModel()) return { text: agentMessages(language).rateLimited };
  if (!await options.store.consume(options.subject, options.dailyLimit, now)) return { text: words_.limit(options.dailyLimit) };
  let answer: GroundedAnswer | null;
  try {
    answer = await options.researcher.search({ query, language, now: now.toISOString(),
      ...(options.reportUsage ? { reportUsage: options.reportUsage } : {}) });
  } catch {
    await options.store.refund(options.subject, now).catch(() => undefined);
    return { text: words_.failed };
  }
  if (!answer) return { text: words_.noSources };
  return { text: renderGroundedAnswer(answer, language) };
}

export function researchPlanning(options: ResearchOptions): ResearchPlanning {
  return {
    run: async (plan, context) => {
      const language = context.language ?? await options.language?.() ?? 'en';
      const words_ = copy[language];
      const now = new Date(context.now);
      await options.checkAccess();
      if (plan.mode === 'web') {
        if (!publicText(plan.topic)) return { text: words_.unclear };
        return groundedReply(plan.topic, language, options);
      }
      const terms = [plan.person, plan.organization, ...(plan.person || plan.organization ? [] : [plan.topic])]
        .filter((value): value is string => Boolean(value));
      const heading = [plan.person, plan.organization].filter(Boolean).join(' · ') || plan.topic;
      const own = await briefFromOwnData({ terms, heading, ...(plan.day ? { day: plan.day } : {}) },
        { workspace: options.workspace, timezone: context.timezone, language, now, ...(options.facts ? { facts: options.facts } : {}) });
      return briefReply(heading, own, briefWebQuery(plan), language, options, now);
    },
  };
}

async function briefReply(heading: string, own: { lines: string[]; found: boolean }, query: string | undefined, language: ResearchLanguage,
  options: { store: Pick<ResearchStore, 'offerSearch'>; subject: string }, now: Date, intro?: string): Promise<AgentReply> {
  const words_ = copy[language];
  const lines = [intro ?? words_.briefTitle(heading.slice(0, 120)), '', ...(own.found ? own.lines.filter((line, index) => !(index === 0 && line === '')) : [words_.nothing])];
  if (!query) return { text: lines.join('\n') };
  const token = await options.store.offerSearch(options.subject, query, now);
  lines.push('', words_.offer(query));
  return { text: lines.join('\n'), buttons: [
    { text: words_.searchButton(query), data: `rs:w:${token}` },
    { text: words_.skipButton, data: 'rs:n' },
  ] };
}

// ---------- buttons ----------

export const researchButtonPrefix = 'rs:';

/** The «search the web» and «no thanks» buttons of a brief. Null when the event is not one of them. */
export async function researchCommand(event: ChannelEvent, options: ResearchButtonOptions): Promise<AgentReply | null> {
  if (event.input.kind !== 'decision' || !event.input.data.startsWith(researchButtonPrefix)) return null;
  const language = await options.language?.() ?? event.languageHint ?? 'en';
  const words_ = copy[language];
  if (event.provenance !== 'direct' || event.chatId !== event.senderId) return { text: words_.expired };
  const data = event.input.data;
  if (data === 'rs:n') return { text: words_.skipped };
  const token = /^rs:w:([A-Za-z0-9_-]{22})$/u.exec(data)?.[1];
  if (!token) return { text: words_.expired };
  await options.checkAccess();
  const query = await options.store.takeSearch(options.subject, token, (options.clock ?? (() => new Date()))());
  if (!query) return { text: words_.expired };
  return groundedReply(query, language, options);
}

// ---------- automatic brief ----------

export interface AutoBriefOptions {
  store: Pick<ResearchStore, 'claimBrief' | 'offerSearch'>;
  subject: string;
  workspace: Workspace;
  minutes: number;
  timezone: string;
  language: ResearchLanguage;
  now: Date;
  facts?: () => Promise<UserMemoryFact[]>;
  send(reply: AgentReply): Promise<void>;
}

/**
 * Sends a short brief for each meeting that starts within the opted-in number of minutes, once per occurrence.
 * Nothing is sent when brAIn has nothing to say. The web search is only offered, with its query shown, never run here.
 */
export async function runAutoBriefs(options: AutoBriefOptions): Promise<number> {
  const { workspace, now, minutes, timezone, language } = options;
  const agenda = await workspace.query({ query: 'agenda', start: now.toISOString(), end: new Date(now.getTime() + minutes * 60_000 + 1).toISOString() });
  let sent = 0;
  for (const meeting of agenda) {
    if (meeting.kind !== 'meeting' || meeting.status !== 'open' || !meeting.scheduledAt || !/T\d{2}:/u.test(meeting.scheduledAt)) continue;
    const start = Date.parse(meeting.scheduledAt);
    if (!(start > now.getTime()) || start - now.getTime() > minutes * 60_000) continue;
    const own = await briefFromOwnData({ terms: [meeting.title], heading: meeting.title },
      { workspace, timezone, language, now, ...(options.facts ? { facts: options.facts } : {}) });
    // The calendar entry itself always matches its own title: only count notes and memory as something to say.
    const notesFound = own.lines.some((line) => line.startsWith('•'));
    const query = publicNameFromTitle(meeting.title);
    if (!notesFound && !query) continue;
    if (!await options.store.claimBrief(options.subject, `${meeting.id}|${meeting.scheduledAt}`, new Date(start + 86_400_000))) continue;
    const reply = await briefReply(meeting.title, own, query, language, options, now,
      copy[language].autoTitle(meeting.title.slice(0, 120), describeTime(meeting.scheduledAt, language, timezone)));
    await options.send(reply);
    sent += 1;
  }
  return sent;
}
