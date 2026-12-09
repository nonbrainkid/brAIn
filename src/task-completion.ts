import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Entry } from './agent-contracts.js';
import { localDate } from './assistant-workspace.js';
import { contextualNamedCompletion, contextualTaskSelector } from './google-task-context.js';
import { taskGroupDay } from './recent-task-group.js';
import { authoredTaskCompletion, isSafeUnquotedTaskReference } from './task-reference.js';

/**
 * How brAIn chooses the task a completion request means. Every request is resolved against a fresh set of all open
 * tasks (every Google Tasks list and the open Notion task records); a reference to the list just shown is resolved by
 * google-task-context.ts. Only an exact title (after normalisation) or a clear day scope completes at once. Anything else
 * shows the most similar open tasks one at a time with two buttons, so a guess is never written.
 */

export type CompletionLanguage = 'en' | 'ru' | 'kk';
export type CompletionScope = { scope: 'today' | 'tomorrow' | 'yesterday' | 'overdue'; from?: string; through: string };

/** The most similar tasks offered for one request. */
export const maxCandidates = 5;
/** A candidate prompt can be answered for 30 minutes. */
export const candidateWindowMs = 30 * 60_000;

/** Case, quotes, punctuation, ё/е and spacing never decide whether a title is the one the author wrote. */
export function completionTitleKey(text: string): string {
  return text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').replace(/[«»"“”„‘’'`]/gu, '')
    .replace(/[^\p{L}\p{M}\p{N}+#]+/gu, ' ').trim();
}

export function sameCompletionTitle(title: string, reference: string): boolean {
  const key = completionTitleKey(title);
  return key.length > 0 && key === completionTitleKey(reference);
}

/** The author's own words carry this title as whole words, for example «отметь “Сдать отчёт” выполненной». */
export function mentionsCompletionTitle(title: string, text: string): boolean {
  const key = completionTitleKey(title);
  return key.length > 0 && ` ${completionTitleKey(text)} `.includes(` ${key} `);
}

function normalizedCommand(text: string): string | null {
  if (text.length > 240 || /[\r\n\p{Cc}\p{Cf}]/u.test(text)) return null;
  return text.trim().normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ')
    .replace(/^(?:пожалуйста|please|өтінемін)[ ,]+/u, '').replace(/[.!]+$/u, '').trimEnd()
    .replaceAll('ё', 'е').replaceAll('’', "'");
}

const doneStatus = '(?:как )?(?:выполненн|сделанн|завершенн|законченн|готов)(?:ую|ой|ою|ые|ыми|ым|ый|ая|ое)|(?:as )?(?:done|complete|completed|finished)';
const markVerb = '(?:отметь|пометь)(?:те)?';
/** Imperatives that name a done status: never a question, a note or a reported request. */
const markCommands = [
  new RegExp(`^${markVerb} (?:${doneStatus}) (.+)$`, 'u'),
  new RegExp(`^${markVerb} (.+?),? (?:${doneStatus})$`, 'u'),
  // «Лабку по электронике отметь сделанным»: the task comes first.
  new RegExp(`^(.+?),? ${markVerb} (?:${doneStatus})$`, 'u'),
  /^mark (.+?) (?:as )?(?:done|complete|completed|finished)$/u,
  /^(.+?) (?:орындалды|аяқталды) деп белгіле(?:ңіз)?$/u,
];
/** Further completion wording accepted when the object is a day scope («закрой сегодняшние задачи»). */
const scopeFrames = [
  ...markCommands,
  /^(?:закрой|заверши|выполни|закончи)(?:те)? (.+)$/u,
  /^(?:complete|finish|check off|close) (.+?)(?: (?:as )?(?:done|complete|completed|finished))?$/u,
  /^(.+?) (?:(?:is|are) )?(?:done|complete|completed|finished)$/u,
  /^(?:i (?:completed|finished|did)|i've (?:completed|finished|done)|i'm done with|i am done with) (.+)$/u,
  /^(?:я )?(?:уже )?(?:сделал|закончил|выполнил|завершил|закрыл)[аи]? (.+)$/u,
  /^(?:я )?(.+?) (?:уже )?(?:сделал|закончил|выполнил|завершил|закрыл)[аи]?$/u,
  /^(.+?) (?:уже )?(?:выполнен|завершен|сделан|готов|закончен)[аоы]?$/u,
  /^(.+?) (?:аяқта|орында)(?:ңыз)?$/u,
  /^(.+?) (?:орындалды|аяқталды)$/u,
  /^(?:мен )?(.+?) (?:орындадым|аяқтадым|бітірдім)$/u,
];
const russianTasks = '(?:задачи|задачу|таски|таск|таску|дела|задания)';
const kazakhTasks = '(?:тапсырма(?:лар(?:ды|ым|ымды)?|ны|м|мды)?)';
const englishTasks = "(?:tasks?|to-?dos?)";
const scopePhrases: Array<[CompletionScope['scope'], RegExp]> = [
  ['today', new RegExp(`^(?:(?:все|всё|all) )?(?:сегодняшн(?:ие|юю|ий|яя|ее|ей|их)(?: ${russianTasks})?|${russianTasks} (?:на|за) сегодня|на сегодня|(?:the |my )?today's(?: ${englishTasks})?|(?:the |my )?${englishTasks} (?:for|due) today|бүгінгі(?: ${kazakhTasks})?)$`, 'u')],
  ['tomorrow', new RegExp(`^(?:(?:все|всё|all) )?(?:завтрашн(?:ие|юю|ий|яя|ее|ей|их)(?: ${russianTasks})?|${russianTasks} (?:на|за) завтра|на завтра|(?:the |my )?tomorrow's(?: ${englishTasks})?|(?:the |my )?${englishTasks} (?:for|due) tomorrow|ертеңгі(?: ${kazakhTasks})?)$`, 'u')],
  ['yesterday', new RegExp(`^(?:(?:все|всё|all) )?(?:вчерашн(?:ие|юю|ий|яя|ее|ей|их)(?: ${russianTasks})?|${russianTasks} (?:на|за) вчера|(?:the |my )?yesterday's(?: ${englishTasks})?|(?:the |my )?${englishTasks} (?:for|from|due) yesterday|кешегі(?: ${kazakhTasks})?)$`, 'u')],
  ['overdue', new RegExp(`^(?:(?:все|всё|all) )?(?:просроченн(?:ые|ую|ый|ая|ое|ых)(?: ${russianTasks})?|(?:the |my )?overdue(?: ${englishTasks})?|мерзімі өткен(?: ${kazakhTasks})?)$`, 'u')],
];

/** «Отметь сегодняшние таски сделанными», “mark today's tasks done”, «бүгінгі тапсырмаларды орындалды деп белгіле». */
export function completionScope(text: string, receivedAt: string, timezone: string): CompletionScope | null {
  const command = normalizedCommand(text);
  if (command === null || command.endsWith('?')) return null;
  for (const pattern of scopeFrames) {
    const object = pattern.exec(command)?.[1]?.trim();
    const scope = object ? scopePhrases.find(([, phrase]) => phrase.test(object))?.[0] : undefined;
    if (!scope) continue;
    const today = taskGroupDay('today', receivedAt, timezone);
    if (!today) return null;
    const shift = (days: number) => new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
    if (scope === 'overdue') return { scope, through: shift(-1) };
    const day = shift(scope === 'today' ? 0 : scope === 'tomorrow' ? 1 : -1);
    return { scope, from: day, through: day };
  }
  return null;
}

/** An open task due in the scope's local days. */
export function dueInScope(entry: Entry, scope: CompletionScope, timezone: string): boolean {
  if (!entry.scheduledAt) return false;
  let day: string;
  try { day = localDate(entry.scheduledAt, timezone); } catch { return false; }
  return day <= scope.through && (!scope.from || day >= scope.from);
}

const leadingTaskNoun = /^(?:(?:the|my) )?(?:(?:task|задач[ау]|таск|таску|задание|тапсырма(?:ны)?) )?/u;

/**
 * A completion that names its task in the author's own words: a command («отметь X выполненной», «X отметь сделанным»,
 * “mark X done”) or, only right after a task list (`afterList`), a statement such as «я сделал X» or “X is done”.
 */
export function completionReference(text: string, afterList = false): { reference: string; descriptive?: true } | null {
  const authored = authoredTaskCompletion(text);
  if (authored && !contextualTaskSelector(normalizedCommand(authored.reference) ?? '')) return authored;
  const command = normalizedCommand(text);
  if (command === null || command.endsWith('?')) return null;
  for (const pattern of markCommands) {
    const object = pattern.exec(command)?.[1]?.trim().replace(leadingTaskNoun, '').trim();
    if (!object) continue;
    // A quoted title («отметь задачу “Сдать отчёт, часть 2” выполненной») is only ever compared with titles, never parsed.
    const quoted = /^[«"“„](.+)[»"”“]$/u.exec(object)?.[1]?.trim();
    if (quoted && !/[«»"“”„]/u.test(quoted) && quoted.length <= 180) return { reference: authoredSpan(text, quoted) };
    if (contextualTaskSelector(object) || scopePhrases.some(([, phrase]) => phrase.test(object))) continue;
    // The author's own spelling is kept for the reply; only the matched span is taken from the normalised command.
    if (isSafeUnquotedTaskReference(object)) return { reference: authoredSpan(text, object) };
  }
  if (!afterList) return null;
  const statement = contextualNamedCompletion(text);
  if (!statement || scopePhrases.some(([, phrase]) => phrase.test(statement))) return null;
  return { reference: authoredSpan(text, statement) };
}

/** The author's characters for a span found in the normalised command (same length after case folding). */
function authoredSpan(text: string, span: string): string {
  const source = text.trim().normalize('NFKC').replace(/\s+/gu, ' ');
  const folded = source.toLowerCase().replaceAll('ё', 'е').replaceAll('’', "'");
  const index = folded.indexOf(span);
  return index >= 0 && folded.length === source.length ? source.slice(index, index + span.length) : span;
}

// ---------------------------------------------------------------------------------------------------------------------
// Similarity: the deterministic ranking used on its own when the model is unavailable, and after the model's choices.

const stopWords = new Set(['a', 'an', 'the', 'of', 'and', 'or', 'for', 'to', 'in', 'on', 'at', 'with', 'my', 'do', 'work',
  'task', 'tasks', 'todo', 'mark', 'done', 'complete', 'completed', 'finish', 'finished', 'as', 'it', 'is', 'are',
  'по', 'на', 'в', 'во', 'с', 'со', 'к', 'и', 'или', 'для', 'про', 'о', 'об', 'у', 'за', 'из', 'от', 'мой', 'моя', 'мою', 'мне', 'я',
  'задача', 'задачу', 'задачи', 'таск', 'таску', 'таски', 'задание', 'задания', 'работа', 'работу', 'работы', 'дело', 'дела',
  'отметь', 'отметьте', 'пометь', 'закрой', 'заверши', 'выполни', 'сделай', 'сделать', 'сделал', 'сделала', 'сделанной',
  'сделанным', 'сделанными', 'сделанную', 'выполненной', 'выполненным', 'выполненными', 'выполненную', 'как', 'уже', 'это', 'эту',
  'тапсырма', 'тапсырманы', 'және', 'бойынша', 'орындалды', 'деп', 'белгіле', 'белгілеңіз',
  // Pointing words name no task by themselves.
  'его', 'ее', 'её', 'него', 'нее', 'нем', 'ней', 'она', 'он', 'их', 'эта', 'этот', 'эти', 'этой', 'данный', 'данную', 'данная',
  'данной', 'данные', 'this', 'that', 'these', 'those', 'them', 'one', 'оны', 'осы', 'сол', 'оларды']);

/** Study and work words written in Russian, Kazakh, English, slang or abbreviation. */
const concepts: Array<[string, RegExp]> = [
  ['lab', /^(?:labs?|laboratory|laboratories|labwork|лаб[а-я]*|лабораторн[а-я]*|зертхана[а-яәғқңөұүһі]*)$/u],
  ['electronics', /^(?:electronics?|electronic|электрон[а-я]*|электроник[а-я]*|электроника[а-яәғқңөұүһі]*)$/u],
  ['network', /^(?:networks?|networking|routing|routers?|switching|switch(?:es)?|сет[ьиейямх][а-я]*|сеть|сетев[а-я]*|маршрутиз[а-я]*|коммутац[а-я]*|роутинг[а-я]*|свитчинг[а-я]*|желі[а-яәғқңөұүһі]*)$/u],
  ['endterm', /^(?:endterms?|finals?|эндтерм[а-я]*|ендтерм[а-я]*|финал[а-я]*|қорытынды)$/u],
  ['midterm', /^(?:midterms?|мидтерм[а-я]*|рубежк[а-я]*|рубежн[а-я]*|рк\d?)$/u],
  ['exam', /^(?:exams?|examination|экзамен[а-я]*|экз|емтихан[а-яәғқңөұүһі]*|endterms?|midterms?|эндтерм[а-я]*|ендтерм[а-я]*|мидтерм[а-я]*)$/u],
  ['algorithm', /^(?:algorithms?|algos?|алгоритм[а-я]*|алгос[а-я]*|алгоритмдер[а-яәғқңөұүһі]*)$/u],
  ['homework', /^(?:homeworks?|hw|домашк[а-я]*|домашн[а-я]*|дз)$/u],
  ['repository', /^(?:repos?|repositor(?:y|ies)|github|репо|репозитори[а-я]*|гитхаб[а-я]*|гит)$/u],
  ['report', /^(?:reports?|отчет[а-я]*|отчёт[а-я]*|есеп[а-яәғқңөұүһі]*)$/u],
  ['presentation', /^(?:presentations?|slides?|deck|презентаци[а-я]*|през[ауые]?|слайд[а-я]*)$/u],
  ['physics', /^(?:physics|физик[а-я]*|физика[а-яәғқңөұүһі]*)$/u],
  ['math', /^(?:math|maths|mathematics|calculus|матан[а-я]*|математик[а-я]*|вышмат[а-я]*|математика[а-яәғқңөұүһі]*)$/u],
  ['programming', /^(?:programming|coding|code|программировани[а-я]*|прог[аиу]|кодинг[а-я]*|бағдарламалау[а-яәғқңөұүһі]*)$/u],
  ['database', /^(?:databases?|db|бд|субд|баз[аыуе])$/u],
  ['project', /^(?:projects?|проект[а-я]*|жоба[а-яәғқңөұүһі]*)$/u],
  ['essay', /^(?:essays?|эссе)$/u],
  ['quiz', /^(?:quiz(?:zes)?|tests?|квиз[а-я]*|тест[а-я]*)$/u],
  ['lecture', /^(?:lectures?|лекци[а-я]*|дәріс[а-яәғқңөұүһі]*)$/u],
  ['english', /^(?:english|английск[а-я]*|англ|инглиш|ағылшын[а-яәғқңөұүһі]*)$/u],
  ['fundamentals', /^(?:fundamentals?|basics|основ[а-я]*|негіздер[а-яәғқңөұүһі]*)$/u],
];

const cyrillicToLatin: Readonly<Record<string, string>> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ж: 'zh', з: 'z', и: 'i', й: 'i', к: 'k', л: 'l', м: 'm',
  н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sh',
  ъ: '', ы: 'i', ь: '', э: 'e', ю: 'yu', я: 'ya', ә: 'a', ғ: 'g', қ: 'k', ң: 'n', ө: 'o', ұ: 'u', ү: 'u', һ: 'h', і: 'i',
};

/** A rough spelling key shared by Cyrillic and Latin spellings: «эндтерм» and “endterm”, «гитхаб» and “github”. */
function soundKey(word: string): string {
  const latin = [...word].map((letter) => cyrillicToLatin[letter] ?? letter).join('');
  return latin.replace(/ph/gu, 'f').replace(/ck|c|q/gu, 'k').replace(/x/gu, 'ks').replace(/w/gu, 'v').replace(/[yj]/gu, 'i')
    .replace(/th/gu, 't').replace(/(.)\1+/gu, '$1');
}

function oneEdit(left: string, right: string): boolean {
  if (Math.abs(left.length - right.length) > 1 || Math.min(left.length, right.length) < 5) return false;
  let i = 0;
  while (i < left.length && i < right.length && left[i] === right[i]) i++;
  if (left.length === right.length) {
    return left.slice(i + 1) === right.slice(i + 1)
      || (left[i] === right[i + 1] && left[i + 1] === right[i] && left.slice(i + 2) === right.slice(i + 2));
  }
  const [shorter, longer] = left.length < right.length ? [left, right] : [right, left];
  return shorter.slice(i) === longer.slice(i + 1);
}

type Word = { text: string; concepts: Set<string>; sound: string };

function similarityWords(text: string): Word[] {
  const tokens = text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').replace(/(?<!\p{L})(end|mid)[- ]term/gu, '$1term')
    .match(/[\p{L}\p{M}\p{N}+#]+/gu) ?? [];
  return [...new Set(tokens.filter((token) => !stopWords.has(token)))]
    .map((text) => ({ text, concepts: new Set(concepts.filter(([, pattern]) => pattern.test(text)).map(([name]) => name)),
      sound: soundKey(text) }));
}

function wordsMatch(left: Word, right: Word): boolean {
  if (left.text === right.text) return true;
  if ([...left.concepts].some((concept) => right.concepts.has(concept))) return true;
  if (/^\p{N}+$/u.test(left.text) || /^\p{N}+$/u.test(right.text)) return false;
  const stem = Math.min(left.sound.length, right.sound.length);
  // Shared stems fold case endings («репозитории» / “repositories”); a single typo is tolerated in longer words.
  if (stem >= 5 && left.sound.slice(0, Math.max(5, stem - 2)) === right.sound.slice(0, Math.max(5, stem - 2))) return true;
  return oneEdit(left.sound, right.sound);
}

/** The reference carries at least one word that can identify a task (not only pointing or command words). */
export function hasIdentifyingWords(reference: string): boolean {
  return similarityWords(reference).length > 0;
}

/** The same record, also when one ID addresses a Google task through the default-list alias. */
export function sameTaskId(left: string, right: string): boolean {
  if (left === right) return true;
  const parts = (id: string) => /^gtask:([^:]+):(?:[^:]+:)?([^:]+)$/u.exec(id);
  const [a, b] = [parts(left), parts(right)];
  return Boolean(a && b && a[1] === b[1] && a[2] === b[2]);
}

/** How much of the reference a title covers, from 0 (nothing) to 1 (every identifying word). */
export function completionSimilarity(reference: string, title: string): number {
  const wanted = similarityWords(reference);
  if (!wanted.length) return 0;
  const offered = similarityWords(title);
  const matched = wanted.filter((word) => offered.some((other) => wordsMatch(word, other))).length;
  return matched / wanted.length;
}

/**
 * Open tasks ranked by similarity to the author's words: the model's choices first (indices it returned for the titles),
 * then the deterministic matches it did not list. Ties keep tasks from the list just shown, then the earliest due day.
 */
export function rankCompletionCandidates(reference: string, pool: readonly Entry[], modelOrder: readonly number[] = [],
  shown: ReadonlySet<string> = new Set()): Entry[] {
  const scored = pool.map((entry, index) => ({ entry, index, score: completionSimilarity(reference, entry.title) }))
    .filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score
      || Number(shown.has(right.entry.id)) - Number(shown.has(left.entry.id))
      || (left.entry.scheduledAt ?? '9999').localeCompare(right.entry.scheduledAt ?? '9999')
      || left.index - right.index);
  const chosen = new Map<string, Entry>();
  for (const index of modelOrder) {
    const entry = pool[index];
    if (entry && !chosen.has(entry.id)) chosen.set(entry.id, entry);
  }
  for (const { entry } of scored) if (!chosen.has(entry.id)) chosen.set(entry.id, entry);
  return [...chosen.values()].slice(0, maxCandidates);
}

/** The titles the model may rank: the deterministic matches first, then the rest, at most 100 short titles. */
export function rankingPool(reference: string, pool: readonly Entry[]): Entry[] {
  const scored = pool.map((entry, index) => ({ entry, index, score: completionSimilarity(reference, entry.title) }));
  return scored.sort((left, right) => right.score - left.score || left.index - right.index).slice(0, 100).map(({ entry }) => entry);
}

/** Model output is a list of indices into the titles it was given; anything else is discarded. */
export function validModelOrder(indices: unknown, count: number): number[] {
  if (!Array.isArray(indices)) return [];
  const valid = indices.filter((index): index is number => Number.isSafeInteger(index) && index >= 0 && index < count);
  return [...new Set(valid)].slice(0, maxCandidates);
}

// ---------------------------------------------------------------------------------------------------------------------
// Candidate sessions: kept in the owner's sealed action journal entry; buttons carry an HMAC over the owner, the session,
// its version and the position shown, so a button is single-use, bound to its owner and expires with the session.

export type TaskCandidateSession = { reference: string; position: number; secret: string; entries: Entry[] };
type SessionAction = { id: string; ownerKey: string; version: number };

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const callbackPattern = new RegExp(`^t([cn]):(${uuid}):([0-9]):([A-Za-z0-9_-]{16})$`, 'u');

export function newCandidateSecret(): string {
  return randomBytes(24).toString('base64url');
}

function candidateMac(secret: string, op: 'c' | 'n', action: SessionAction, position: number): string {
  return createHmac('sha256', Buffer.from(secret, 'base64url'))
    .update(JSON.stringify(['brAIn task candidate v1', op, action.ownerKey, action.id, action.version, position]))
    .digest('base64url').slice(0, 16);
}

export function candidateCallback(op: 'c' | 'n', action: SessionAction, session: TaskCandidateSession): string {
  return `t${op}:${action.id}:${session.position}:${candidateMac(session.secret, op, action, session.position)}`;
}

export function parseCandidateCallback(data: string): { op: 'c' | 'n'; id: string; position: number; mac: string } | null {
  const match = callbackPattern.exec(data);
  return match ? { op: match[1] as 'c' | 'n', id: match[2]!, position: Number(match[3]), mac: match[4]! } : null;
}

export function verifyCandidateCallback(callback: { op: 'c' | 'n'; position: number; mac: string }, action: SessionAction,
  session: TaskCandidateSession): boolean {
  if (callback.position !== session.position) return false;
  const expected = Buffer.from(candidateMac(session.secret, callback.op, action, session.position));
  const actual = Buffer.from(callback.mac);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** A typed or spoken answer to the candidate prompt: «1» or «да» completes it, «2» or «следующая» shows the next one. */
export function candidateAnswer(text: string): 'complete' | 'next' | null {
  const answer = normalizedCommand(text)?.replace(/[.!)]+$/u, '').trim();
  if (!answer) return null;
  if (/^(?:1|один|первое|да|ага|отметь|отметить|отметь эту|отметить эту|эту|yes|yep|mark it|mark this(?: one)?|this one|one|иә|белгіле|осыны белгіле|бір)$/u.test(answer)) {
    return 'complete';
  }
  if (/^(?:2|два|второе|следующая|следующую|следующий|дальше|другая|другую|нет|next|no|another|show next|екі|келесі|келесісі|жоқ)$/u.test(answer)) {
    return 'next';
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------

const clean = (text: string, limit: number) => text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, limit);

export const completionCopy = {
  en: {
    prompt: (reference: string) => `I didn’t find “${clean(reference, 80)}” exactly. Mark this one done?`,
    complete: '✅ Mark this one', next: '➡️ Next',
    numbered: 'Reply “1” to mark it done or “2” for the next one.',
    noMore: 'No more similar tasks. All open tasks: /tasks.',
    changed: (title: string) => `“${clean(title, 120)}” is already done or has changed, so I left it as it is.`,
    expired: 'This choice has expired. Send the request again.',
    which: 'Which task should I mark done? Write its name.',
    tooMany: 'That is more than 8 tasks at once. Mark them by number from /tasks.',
    empty: { today: 'No open tasks are due today.', tomorrow: 'No open tasks are due tomorrow.',
      yesterday: 'No open tasks were due yesterday.', overdue: 'No overdue tasks.' },
  },
  ru: {
    prompt: (reference: string) => `Не нашёл точно «${clean(reference, 80)}». Отметить выполненной эту?`,
    complete: '✅ Отметить эту', next: '➡️ Следующая',
    numbered: 'Ответьте «1» — отметить, «2» — следующая.',
    noMore: 'Больше похожих задач нет. Все открытые задачи — /tasks.',
    changed: (title: string) => `Задача «${clean(title, 120)}» уже выполнена или изменилась, поэтому я ничего не менял.`,
    expired: 'Этот выбор устарел. Отправьте запрос ещё раз.',
    which: 'Какую задачу отметить выполненной? Напишите её название.',
    tooMany: 'Это больше 8 задач сразу. Отметьте их по номерам из списка /tasks.',
    empty: { today: 'На сегодня открытых задач нет.', tomorrow: 'На завтра открытых задач нет.',
      yesterday: 'На вчера открытых задач нет.', overdue: 'Просроченных задач нет.' },
  },
  kk: {
    prompt: (reference: string) => `«${clean(reference, 80)}» дәл табылмады. Мынаны орындалды деп белгілейін бе?`,
    complete: '✅ Осыны белгіле', next: '➡️ Келесісі',
    numbered: '«1» — белгілеу, «2» — келесісі деп жауап беріңіз.',
    noMore: 'Басқа ұқсас тапсырма жоқ. Барлық ашық тапсырмалар — /tasks.',
    changed: (title: string) => `«${clean(title, 120)}» тапсырмасы орындалып қойған немесе өзгерген, сондықтан ештеңе өзгертпедім.`,
    expired: 'Бұл таңдаудың мерзімі өтті. Сұрауды қайта жіберіңіз.',
    which: 'Қай тапсырманы орындалды деп белгілейін? Атауын жазыңыз.',
    tooMany: 'Бір мезгілде 8-ден көп тапсырма. Оларды /tasks тізіміндегі нөмірлері бойынша белгілеңіз.',
    empty: { today: 'Бүгінге ашық тапсырма жоқ.', tomorrow: 'Ертеңге ашық тапсырма жоқ.',
      yesterday: 'Кешеге ашық тапсырма болған жоқ.', overdue: 'Мерзімі өткен тапсырма жоқ.' },
  },
} satisfies Record<CompletionLanguage, unknown>;

export function candidateTitle(entry: Entry): string {
  return clean(entry.title, 120);
}
