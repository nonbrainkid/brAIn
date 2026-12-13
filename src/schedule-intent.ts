import { mentionsExactTitle, localDate } from './assistant-workspace.js';
import { maxCompoundOperations, type Plan, type SingleWritePlan } from './agent-contracts.js';
import { extractCalendarDay, extractTaskDueDay } from './task-due-date.js';
import { explicitMutationRecordKind, explicitMutationTitle } from './explicit-mutation-target.js';
import { taskGroupDay } from './recent-task-group.js';

const quoted = /"(?:[^"\\\r\n]|\\[^\r\n])*"|«[^»\r\n]*»|“[^”\r\n]*”|„[^“\r\n]*“|\x60[^\x60\r\n]*\x60|(?<![\p{L}\p{N}])'(?:[^'\r\n]|'(?=[\p{L}\p{N}]))*'(?![\p{L}\p{N}])/gu;
const withoutQuotes = (text: string) => text.replace(quoted, (match) => '\uFFFD'.repeat(match.length));
const polite = '(?:(?:please|could you|can you|пожалуйста|можешь|өтінемін)[ ,]+)*';
const seriesTitle = '(' + quoted.source + ')';
const seriesTime = '((?:[01]\\d|2[0-3]):[0-5]\\d)';
const seriesCommands = [
  new RegExp('^' + polite + '(?:move|reschedule)\\s+(?:(?:the\\s+)?(?:entire|whole)\\s+series|all\\s+occurrences\\s+of)\\s+' + seriesTitle + '\\s+to\\s+' + seriesTime + '[.!]?$', 'iu'),
  new RegExp('^' + polite + '(?:перенеси|сдвинь|передвинь)\\s+(?:всю\\s+серию|все\\s+повторы)\\s+' + seriesTitle + '\\s+на\\s+' + seriesTime + '[.!]?$', 'iu'),
  new RegExp('^' + polite + seriesTitle + '\\s+сериясының\\s+барлық\\s+қайталауын\\s+(?:сағат\\s+)?' + seriesTime
    + '-(?:ға|ге|қа|ке)\\s+(?:ауыстыр|жылжыт)[.!]?$', 'iu'),
];

export function parseSeriesMove(text: string): { title: string; time: string } | null {
  if (text.length > 300 || /[\r\n]/u.test(text)) return null;
  for (const command of seriesCommands) {
    const match = command.exec(text.trim());
    if (!match?.[1] || !match[2]) continue;
    const title = match[1].slice(1, -1).trim();
    if (title && title.length <= 180) return { title, time: match[2] };
  }
  return null;
}

const seriesDay = '(\\d{4}-\\d{2}-\\d{2})';
const splitCommands = [
  new RegExp('^' + polite + '(?:move|reschedule)\\s+(?:this and (?:all )?(?:the )?following|all future)\\s+occurrences\\s+of\\s+'
    + seriesTitle + '\\s+(?:from|starting)\\s+' + seriesDay + '\\s+to\\s+' + seriesTime + '[.!]?$', 'iu'),
  new RegExp('^' + polite + '(?:перенеси|сдвинь|передвинь)\\s+(?:этот и (?:все )?следующие|все будущие)\\s+повторы\\s+'
    + seriesTitle + '\\s+с\\s+' + seriesDay + '\\s+на\\s+' + seriesTime + '[.!]?$', 'iu'),
  new RegExp('^' + polite + seriesTitle + '\\s+сериясын\\s+' + seriesDay + '\\s+күнінен бастап\\s+(?:сағат\\s+)?'
    + seriesTime + '-(?:ға|ге|қа|ке)\\s+(?:ауыстыр|жылжыт)[.!]?$', 'iu'),
];

export function parseSeriesSplit(text: string): { title: string; day: string; time: string } | null {
  if (text.length > 300 || /[\r\n]/u.test(text)) return null;
  for (const command of splitCommands) {
    const match = command.exec(text.trim());
    if (!match?.[1] || !match[2] || !match[3]) continue;
    const title = match[1].slice(1, -1).trim();
    if (title && title.length <= 180) return { title, day: match[2], time: match[3] };
  }
  return null;
}
const verbs: Record<SingleWritePlan['kind'], string> = {
  create: 'create|add|schedule|make|set up|book|запиши|создай|добавь|поставь|назначь|запланируй|жаса|қос|жаз|жоспарла',
  update: 'move|reschedule|shift|postpone|push back|перенеси|сдвинь|передвинь|отложи|жылжыт|ауыстыр',
  edit: 'rename|edit|change|update|замени|переименуй|исправь|измени|обнови|өзгерт',
  cancel: 'cancel|call off|отмени|болдырма',
  complete: 'complete|finish|mark|check off|заверши|закрой|отметь|выполни|аяқта|орында|белгіле',
};
const verbBoundary = '(?![\\p{L}\\p{M}\\p{N}_-])';
const nextCommand = '(?=' + polite + '(?:' + Object.values(verbs).join('|') + ')' + verbBoundary + ')';
const clauseSeparator = new RegExp('[;\\r\\n]+|[.!]\\s+' + nextCommand
  + '|(?:\\s+|,\\s*)(?:and then|and|then|а потом|и потом|а затем|и затем|и|а|затем|потом|сосын|және)\\s+'
  + nextCommand, 'giu');
const operationVerbs = Object.entries(verbs).map(([kind, options]) => [kind,
  new RegExp('^' + polite + '(?:' + options + ')' + verbBoundary, 'iu')] as const);
const unspecifiedMark = new RegExp('^' + polite + '(?:mark|отметь|белгіле)' + verbBoundary, 'iu');

function clauseKey(text: string): string {
  return text.trim().replace(/^[•-]\s+/u, '').replace(/[;.!]+$/u, '').trim();
}

function scheduleClauses(text: string): string[] {
  if (text.length > 64000) return [];
  const clauses: string[] = [];
  let start = 0;
  for (const match of withoutQuotes(text).matchAll(clauseSeparator)) {
    const clause = clauseKey(text.slice(start, match.index));
    if (clause) clauses.push(clause);
    start = match.index + match[0].length;
  }
  const last = clauseKey(text.slice(start));
  return last ? [...clauses, last] : clauses;
}

function commandKind(text: string): SingleWritePlan['kind'] | undefined {
  return parseSeriesMove(text) || parseSeriesSplit(text) ? 'update'
    : operationVerbs.find(([, pattern]) => pattern.test(text))?.[0] as SingleWritePlan['kind'] | undefined;
}

export function isMixedScheduleRequest(text: string): boolean {
  const clauses = scheduleClauses(text);
  const kinds = clauses.map(commandKind).filter(Boolean);
  if (kinds.length > 1) return true;
  return clauses.some((clause) => namedTargetCount(clause) > 1);
}

export function supportsCreateBatch(plan: Extract<Plan, { kind: 'batch' }>, text: string): boolean {
  const clauses = scheduleClauses(text).filter(commandKind);
  return clauses.length === plan.entries.length && clauses.every((clause, index) => {
    const entry = plan.entries[index]!;
    const kind = authoredKind(clause);
    return commandKind(clause) === 'create' && (!kind || kind === entry.kind) && mentionsExactTitle(entry.title, clause);
  });
}

function namedTargetCount(clause: string): number {
  const kind = commandKind(clause);
  if (kind !== 'update' && kind !== 'cancel' && kind !== 'complete') return 0;
  return quotedTargets(clause).length;
}

function quotedTargets(clause: string): string[] {
  const end = /\s(?:from|to|on|с|на|за)\s/iu.exec(withoutQuotes(clause))?.index ?? clause.length;
  return [...clause.slice(0, end).matchAll(quoted)].map((match) => match[0].slice(1, -1));
}

function authoredKind(clause: string): 'meeting' | 'task' | undefined {
  const verb = operationVerbs.find(([, pattern]) => pattern.test(clause))?.[1].exec(clause);
  if (!verb) return;
  const object = clause.slice(verb[0].length).trim().replace(/^(?:the|a|an|my|our|эту|эти|мою|мои)\s+/iu, '');
  if (/^(?:tasks?|таск(?:у|и)?|задач[ауи]|тапсырма(?:ны|ларды)?)(?![\p{L}\p{N}])/iu.test(object)) return 'task';
  if (/^(?:meetings?|events?|calls?|appointments?|встреч[ауи]|событи[еяею]|кездесу(?:ді|лерді)?)(?![\p{L}\p{N}])/iu.test(object)) return 'meeting';
}

export function supportsCompound(steps: Extract<Plan, { kind: 'compound' }>['steps'], text: string): boolean {
  const clauses = scheduleClauses(text);
  const used = new Map<number, number>();
  const identities = new Set<string>();
  let previous = -1;
  for (const { quote, operation } of steps) {
    const clause = clauseKey(quote);
    const index = clauses.indexOf(clause, Math.max(0, previous));
    const kind = commandKind(clause);
    if (index < 0 || kind !== operation.kind || !text.includes(quote)
      || (operation.kind !== 'create' && operation.targetId !== undefined)) return false;
    const title = operation.kind === 'create' ? operation.entry.title : operation.title;
    const recordKind = operation.kind === 'create' ? operation.entry.kind : operation.recordKind;
    const series = parseSeriesMove(clause) ?? parseSeriesSplit(clause);
    if (series && (recordKind !== 'meeting' || series.title !== title)) return false;
    const exactKind = (operation.kind !== 'create' && explicitMutationRecordKind(clause, operation.kind)) || authoredKind(clause);
    if (exactKind && exactKind !== recordKind) return false;
    if (operation.kind !== 'create') {
      const exactTitle = explicitMutationTitle(clause, operation.kind);
      const normalize = (name: string) => name.normalize('NFKC').trim().toLowerCase();
      const targets = namedTargetCount(clause) > 1 ? quotedTargets(clause) : exactTitle ? [exactTitle] : [];
      if (targets.length && !targets.some((target) => normalize(target) === normalize(title))) return false;
    }
    const identity = [recordKind, title.normalize('NFKC').trim().toLowerCase(),
      operation.kind === 'update' && operation.recordKind === 'meeting' ? clause : ''].join('\n');
    if (identities.has(identity) || !mentionsExactTitle(title, clause)) return false;
    if (operation.kind === 'edit' && operation.changes.title && !mentionsExactTitle(operation.changes.title, clause)) return false;
    identities.add(identity);
    used.set(index, (used.get(index) ?? 0) + 1);
    previous = index;
  }
  return clauses.every((clause, index) => !commandKind(clause)
    || (used.get(index) ?? 0) >= Math.max(1, namedTargetCount(clause)));
}

export function asksSeriesChange(text: string): boolean {
  return asksFutureSeriesChange(text)
    || /(?:\b(?:all|every)\s+(?:occurrences?|instances?|repeats?)\b|\b(?:whole|entire)\s+series\b|всю серию|все (?:повторы|вхождения)|барлық қайталау)/iu.test(withoutQuotes(text));
}

export function asksFutureSeriesChange(text: string): boolean {
  return /(?:\b(?:all )?future\s+(?:occurrences?|instances?|repeats?)\b|\b(?:this|current) and (?:all )?(?:the )?(?:following|future)\b|все будущие (?:повторы|вхождения)|этот и (?:все )?следующие|осы және кейінгі|сериясын\s+\d{4}-\d{2}-\d{2}\s+күнінен бастап)/iu.test(withoutQuotes(text));
}

function authoredDay(text: string, receivedAt: string, timezone: string): string | null {
  const result = extractTaskDueDay('due ' + text.trim(), receivedAt, timezone);
  return result.kind === 'exact' ? result.day : null;
}

export function occurrenceSourceDay(text: string, receivedAt: string, timezone: string): string | null {
  const masked = withoutQuotes(text);
  const match = /\s(?:from|on|с|за)\s+(.+?)\s(?:to|на)\s+/iu.exec(masked);
  if (!match?.[1]) return null;
  return authoredDay(text.slice(match.index + match[0].indexOf(match[1]), match.index + match[0].indexOf(match[1]) + match[1].length),
    receivedAt, timezone);
}

export function requestedTaskMoveDay(text: string, receivedAt: string, timezone: string) {
  const masked = withoutQuotes(text);
  const alternative = /(?<![\p{L}\p{N}_])(?:or|или|либо|немесе|әлде)(?![\p{L}\p{N}_])/iu;
  const firstDestination = /\s(?:to|on|for|на|в|к)\s/iu.exec(masked);
  if (firstDestination && alternative.test(masked.slice(firstDestination.index))) return { kind: 'ambiguous' as const };
  const destination = [...masked.matchAll(/\s(?:to|на)\s+/giu)].at(-1)
    ?? [...masked.matchAll(/\s(?:on|for|в)\s+/giu)].at(-1);
  if (!destination) return extractTaskDueDay(text, receivedAt, timezone);
  const value = text.slice(destination.index + destination[0].length).trim().replace(/[.!?]+$/u, '');
  const day = taskGroupDay(value, receivedAt, timezone);
  return day ? { kind: 'exact' as const, day } : extractTaskDueDay('due ' + value, receivedAt, timezone);
}

export type NamedTaskGroup = { titles: string[]; scheduledAt?: string };

export function parseNamedTaskGroup(text: string, receivedAt: string, timezone: string): NamedTaskGroup | 'clarify' | null {
  const clauses = scheduleClauses(text);
  if (clauses.length !== 1) return null;
  const clause = clauses[0]!;
  const kind = commandKind(clause);
  if ((kind !== 'update' && kind !== 'complete') || authoredKind(clause) !== 'task') return null;
  const names = [...clause.matchAll(quoted)];
  if (names.length < 2) return null;
  const [first] = names;
  const last = names.at(-1)!;
  const taskListPrefix = /(?:\b(?:tasks?|items?)(?:\s+(?:titled|called|named))?|(?:задач[уиа]|таск[уи]?)(?:\s+(?:под названием|с названиями))?)\s*[:,]?\s*$/iu;
  const listJoin = /^\s*(?:,\s*)?(?:(?:and|и|және)\s+)?$/iu;
  if (!taskListPrefix.test(clause.slice(0, first!.index))
    || names.some((name, index) => index > 0
      && !listJoin.test(clause.slice(names[index - 1]!.index + names[index - 1]![0].length, name.index)))) return null;
  const titles = names.map((name) => name[0].slice(1, -1).trim());
  const titleKeys = new Set(titles.map((title) => title.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').replace(/\s+/gu, ' ')));
  if (titles.length > maxCompoundOperations || titleKeys.size !== titles.length
    || titles.some((title) => !title || title.length > 180)) return 'clarify';
  const suffix = clause.slice(last.index + last[0].length).trim();
  if (kind === 'complete') {
    const explicit = /^(?:as\s+)?(?:complete|completed|done|выполненными|завершёнными|завершенными)$/iu.test(suffix);
    return explicit || (!suffix && !unspecifiedMark.test(clause))
      ? { titles } : 'clarify';
  }
  const destination = /^(?:to|for|until|на|к)\s+(.+)$/iu.exec(suffix);
  const day = taskGroupDay(destination?.[1], receivedAt, timezone);
  return day ? { titles, scheduledAt: day } : 'clarify';
}

export function matchesExplicitDestinationDay(text: string, scheduledAt: string, receivedAt: string, timezone: string): boolean {
  const destination = [...withoutQuotes(text).matchAll(/\s(?:to|на)\s+/giu)].at(-1);
  const source = destination ? text.slice(destination.index + destination[0].length) : text;
  const day = extractCalendarDay(source, receivedAt, timezone);
  return day.kind === 'none' || (day.kind === 'exact' && day.day === localDate(scheduledAt, timezone));
}

const taskLabel = '(?:(?:the )?(?:task|задач[ау]|таск(?:у)?|тапсырманы)\\s+(?:(?:about|called|titled|про|по|под названием)\\s+)?)';
const substitution = new RegExp('^' + polite + '(?:replace|замени)\\s+' + taskLabel + '(.+?)\\s+(?:with|на)\\s+(.+)$', 'iu');
const removeTask = new RegExp('^' + polite + '(?:убери|удали|сними|отмени|remove|delete|cancel)\\s+' + taskLabel, 'iu');
const replacementClause = /(?:[,;.]?\s+)(?:вместо\s+(?:не[её]|этого|этой\s+задачи)|and\s+instead)\s*[,;]?\s*(?:создай|сделай|добавь|запиши|поставь|add|create|make)\s+/iu;
const replacementLabel = /^(?:new\s+)?(?:задание|задачу|таск|task)(?:\s+(?:about|called|titled|про|на|под названием))?\s+/iu;

function textTarget(value: string): string {
  const target = value.trim().replace(/[,;!.]+$/u, '').trim();
  return /^(?:"[^"]+"|«[^»]+»|“[^”]+”|'[^']+')$/u.test(target) ? target.slice(1, -1).trim() : target;
}

export function taskReplacement(text: string): { reference: string; title: string } | 'clarify' | null {
  const source = text.trim();
  if (source.length > 1000 || /[\r\n]/u.test(source)) return null;
  const masked = withoutQuotes(source);
  const direct = substitution.exec(masked);
  let reference: string;
  let title: string;
  if (direct?.[1] && direct[2]) {
    const start = masked.indexOf(direct[1]);
    reference = textTarget(source.slice(start, start + direct[1].length));
    title = textTarget(source.slice(masked.length - direct[2].length).replace(replacementLabel, ''));
  } else {
    const first = removeTask.exec(masked);
    if (!first) return null;
    const next = replacementClause.exec(masked);
    if (!next || next.index <= first[0].length) return 'clarify';
    const old = masked.slice(first[0].length, next.index);
    const about = old.search(/[,.;]/u);
    reference = textTarget(source.slice(first[0].length, about < 0 ? next.index : first[0].length + about));
    title = textTarget(source.slice(next.index + next[0].length).replace(replacementLabel, ''));
  }
  if (!reference || !title || reference.length > 180 || title.length > 180
    || scheduleClauses(title).length !== 1 || commandKind(title)) return 'clarify';
  return { reference, title };
}
