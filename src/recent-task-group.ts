import type { JournalAction } from './action-journal.js';
import { maxCompoundOperations, type ConversationTurn, type Entry } from './agent-contracts.js';
import { localDate } from './assistant-workspace.js';
import { extractTaskDueDay } from './task-due-date.js';

type TaskSlots = 'both' | 'all';
export type RecentTaskGroupRequest = { kind: 'complete'; slots: TaskSlots }
  | { kind: 'move'; slots: TaskSlots; scheduledAt: string | null };

const english = '(?:(?<both>both)|(?<all>all))(?: (?:tasks|of them))?';
const russian = '(?:(?<both>обе)|(?<all>все))(?: (?:задачи|таски))?';
const kazakh = '(?:(?<both>екеуін(?: де)?|екі тапсырманы да)|(?<all>барлығын|барлық тапсырма(?:ны|ларды)))';
const exact = (source: string) => new RegExp(`^(?:${source})$`, 'iu');
const completeCommands = [
  exact(`(?:complete|finish|check off) ${english}`),
  exact(`mark ${english} (?:as )?(?:done|complete|completed)`),
  exact(`(?:закрой|заверши) ${russian}`),
  exact(`отметь ${russian} (?:как )?(?:выполненными|завершёнными|завершенными)`),
  exact(`${kazakh} (?:аяқта|орында)(?:ңыз)?`),
];
const moveCommands = [
  exact(`(?:move|reschedule|shift|postpone) ${english}(?: (?:to|for|until)(?: (?<day>.+))?)?`),
  exact(`(?:перенеси|сдвинь|передвинь|отложи) ${russian}(?: (?:на|к)(?: (?<day>.+))?)?`),
  exact(`${kazakh}(?: (?<day>.+?))? (?:жылжыт|ауыстыр)(?:ыңыз)?`),
];
const dateNumber = '\\d{1,2}(?:st|nd|rd|th)?';
const monthWord = '[\\p{L}]{3,12}\\.?';
const dateYear = '(?:[ ,]+\\d{4}(?: (?:года|г|жыл|жылы))?)?';
const wholeDay = exact([
  'today|tomorrow|сегодня|завтра|бүгін(?:ге)?|ертең(?:ге)?',
  '\\d{4}-\\d{2}-\\d{2}|\\d{1,2}\\.\\d{1,2}\\.\\d{4}',
  `${monthWord} ${dateNumber}${dateYear}`,
  `(?:\\d{4} (?:жылғы|жылдың) )?${dateNumber}(?: of)? ${monthWord}${dateYear}`,
].join('|'));
const weekdays = [
  ['sunday', 'воскресенье', 'воскресенью', 'жексенбі', 'жексенбіге'],
  ['monday', 'понедельник', 'понедельнику', 'дүйсенбі', 'дүйсенбіге'],
  ['tuesday', 'вторник', 'вторнику', 'сейсенбі', 'сейсенбіге'],
  ['wednesday', 'среда', 'среду', 'среде', 'сәрсенбі', 'сәрсенбіге'],
  ['thursday', 'четверг', 'четвергу', 'бейсенбі', 'бейсенбіге'],
  ['friday', 'пятница', 'пятницу', 'пятнице', 'жұма', 'жұмаға'],
  ['saturday', 'суббота', 'субботу', 'субботе', 'сенбі', 'сенбіге'],
];
const weekdayIndexes = new Map(weekdays.flatMap((names, index) => names.map((name) => [name, index] as const)));
const recentWindow = 10 * 60_000;
const taskIdentity = /^gtask:([A-Za-z0-9_-]+):(?:[A-Za-z0-9_.@=+~-]+:)?[A-Za-z0-9_.@=+~-]+$/u;

export function taskGroupDay(text: string | undefined, receivedAt: string, timezone: string): string | null {
  if (!text) return null;
  if (wholeDay.test(text)) {
    // The shared extractor validates calendar dates and interprets local relative days.
    const day = extractTaskDueDay('due ' + text.replace(/^бүгінге$/iu, 'бүгін'), receivedAt, timezone);
    return day.kind === 'exact' ? day.day : null;
  }
  const weekday = weekdayIndexes.get(text.toLowerCase());
  if (weekday === undefined || !Number.isFinite(Date.parse(receivedAt))) return null;
  try {
    const date = new Date(localDate(receivedAt, timezone) + 'T12:00:00Z');
    const days = (weekday - date.getUTCDay() + 7) % 7;
    if (!days) return null; // A same-day weekday could mean this date or next week.
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  } catch {
    return null;
  }
}

export function parseRecentTaskGroup(text: string, receivedAt: string, timezone: string): RecentTaskGroupRequest | null {
  const trimmed = text.trim();
  if (trimmed.length > 200 || /[\r\n]/u.test(trimmed)) return null;
  const request = trimmed.replace(/\s+/gu, ' ').replace(/^(?:please|пожалуйста|өтінемін)[ ,]+/iu, '')
    .replace(/[.!]$/u, '').trimEnd();
  for (const pattern of completeCommands) {
    const groups = pattern.exec(request)?.groups;
    if (groups) return { kind: 'complete', slots: groups.both ? 'both' : 'all' };
  }
  for (const pattern of moveCommands) {
    const groups = pattern.exec(request)?.groups;
    if (groups) return { kind: 'move', slots: groups.both ? 'both' : 'all', scheduledAt: taskGroupDay(groups.day, receivedAt, timezone) };
  }
  return null;
}

/** Return only journaled snapshots. The caller rereads their exact IDs and compares ETags before preparing a new action. */
export function recentTaskGroupTargets(request: RecentTaskGroupRequest, latest: JournalAction | undefined,
  previousUser: ConversationTurn | undefined, receivedAt: string): Entry[] | null {
  if (!latest || latest.approval !== 'accepted' || previousUser?.role !== 'user' || !previousUser.text.trim()) return null;
  if (request.kind === 'move' && !request.scheduledAt) return null;
  const count = latest.results.length;
  if (count !== latest.mutations.length || count < 2 || count > maxCompoundOperations || (request.slots === 'both' && count !== 2)) return null;
  const previous = Date.parse(previousUser.receivedAt);
  const now = Date.parse(receivedAt);
  if (!Number.isFinite(previous) || !Number.isFinite(now) || previous >= now || now - previous > recentWindow
    || previous !== Date.parse(latest.requestReceivedAt ?? '')) return null;

  const targets: Entry[] = [];
  const seen = new Set<string>();
  let binding: string | undefined;
  for (let index = 0; index < count; index++) {
    const result = latest.results[index];
    const after = result?.after;
    if (!after || result.stage !== 'applied' || after.kind !== 'task' || after.status !== 'open' || !after.lastEditedAt?.trim()) return null;
    const identity = taskIdentity.exec(after.id);
    if (!identity?.[1] || seen.has(after.id) || (binding && binding !== identity[1])) return null;
    const mutation = latest.mutations[index]!;
    if (mutation.kind === 'create' ? mutation.input.kind !== 'task' : mutation.before.kind !== 'task' || mutation.before.id !== after.id) return null;
    binding = identity[1];
    seen.add(after.id);
    targets.push(after);
  }
  return targets;
}
