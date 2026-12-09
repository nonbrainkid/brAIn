import { z } from 'zod';
import type { JournalAction } from './action-journal.js';
import type { ConversationTurn } from './agent-contracts.js';
import { taskGroupDay } from './recent-task-group.js';
import { isSafeUnquotedTaskReference } from './task-reference.js';

const reference = z.object({
  id: z.string().min(8).max(3200).startsWith('gtask:'),
  etag: z.string().min(1).max(1024),
  shownAt: z.iso.datetime().optional(),
});
export const taskListContextSchema = z.array(reference.nullable()).min(1).max(20);
export type TaskListContext = z.infer<typeof taskListContextSchema>;

/**
 * Which lines of the task list the author has just seen: one line by number, the only line, every line (“их”, “them”,
 * “оларды”, “все”, “both”) or several numbered lines (“1 и 3”, “first and second”).
 */
type TaskPosition = number | 'only' | 'all' | 'both' | readonly number[];
type TaskSelector = { position: TaskPosition; explicit: boolean };
export type ContextualTaskRequest = TaskSelector & ({ kind: 'complete' } | { kind: 'due' } | { kind: 'move'; day: string | null });
const positions = [
  ['first', 'первая', 'первую', 'первый', 'первой', 'бірінші'], ['second', 'вторая', 'вторую', 'второй', 'екінші'],
  ['third', 'третья', 'третью', 'третий', 'третьей', 'үшінші'], ['fourth', 'четвертая', 'четвертую', 'четвертый', 'четвертой', 'төртінші'],
  ['fifth', 'пятая', 'пятую', 'пятый', 'пятой', 'бесінші'],
];
const namedPositions = new Map(positions.flatMap((names, index) => names.map((name) => [name, index + 1] as const)));
// Plural pronouns point at the list just shown. Quantifiers (“все”, “both”) also cover a just-created group, so they
// stay implicit and fall through to that handler when no list is on screen.
const pluralPronouns = /^(?:их|они|эти|эти (?:задачи|таски)|данные|данные (?:задачи|таски)|them|they|these|those|these tasks|those tasks|оларды|олар|осыларды)$/u;
const pluralQuantifiers = /^(?:все|все (?:задачи|таски)|all|all of them|all tasks|all the tasks|барлығын|бәрін|барлық тапсырмаларды)$/u;
const pairQuantifiers = /^(?:обе|оба|обе задачи|both|both of them|both tasks|екеуін(?: де)?|екі тапсырманы да)$/u;

function singlePosition(text: string): number | undefined {
  const number = /^#?([1-9]|1\d|20)$/u.exec(text);
  return number ? Number(number[1]) : namedPositions.get(text);
}

export function contextualTaskSelector(text: string, plural: 'any' | 'pronouns' = 'any'): TaskSelector | null {
  const bare = text.replace(/^the /u, '').replace(/^(?:task|задач[ау]|таск|тапсырма) /u, '')
    .replace(/ (?:task|one|задач[ауие]|таск(?:а)?|тапсырма(?:ны)?)$/u, '');
  const position = singlePosition(bare);
  if (position) return { position, explicit: true };
  if (/^(?:it|this|that|ее|его|нее|него|ней|нем|она|это|эта|эту|этот|этой|данный|данную|данная|данной|данное|сей|ол|бұл|осы|сол|оны|осыны|соны)$/u.test(bare)) {
    return { position: 'only', explicit: / (?:task|задач[ауие]|таск|тапсырма(?:ны)?)$/u.test(text) };
  }
  if (pluralPronouns.test(text) || pluralPronouns.test(bare)) return { position: 'all', explicit: true };
  if (plural === 'any' && (pluralQuantifiers.test(text) || pluralQuantifiers.test(bare))) return { position: 'all', explicit: false };
  if (plural === 'any' && (pairQuantifiers.test(text) || pairQuantifiers.test(bare))) return { position: 'both', explicit: false };
  const parts = bare.replace(/ (?:tasks|задачи|таски|тапсырмаларды)$/u, '').split(/ ?, ?(?:(?:и|and|және) )?| (?:и|and|және) /u);
  if (plural === 'any' && parts.length > 1 && parts.length <= 8) {
    const chosen = parts.map(singlePosition);
    if (chosen.every((item): item is number => item !== undefined) && new Set(chosen).size === chosen.length) {
      return { position: chosen, explicit: true };
    }
  }
  return null;
}

const completionStatements = [
  /^(.+?) (?:(?:is|was|are|were) )?(?:done|complete|completed|finished)$/u,
  /^(it|that|they)(?:'s|'re) (?:done|complete|completed|finished)$/u,
  /^(?:i (?:completed|finished|am done with)|i'm done with) (.+)$/u,
  /^(.+?) (?:выполнен[аоы]?|завершен[аоы]?|сделан[аоы]?|готов[аоы]?)$/u,
  /^(?:я )?(.+?) (?:сделал[аи]?|закончил[аи]?|выполнил[аи]?|завершил[аи]?)$/u,
  /^я (?:сделал[аи]?|закончил[аи]?|выполнил[аи]?|завершил[аи]?) (.+)$/u,
  /^(.+?) (?:орындалды|аяқталды|дайын)$/u,
  /^(?:мен )?(.+?) (?:орындадым|аяқтадым|бітірдім)$/u,
];
// “Готово”, “done”, “орындалды”: a bare status about the one task just shown or just changed.
const bareCompletion = /^(?:выполнено|сделано|готово|done|орындалды)$/u;
const doneStatus = '(?:как )?(?:выполненн|сделанн|завершенн|законченн|готов)(?:ую|ой|ые|ыми|ым)|(?:as )?(?:done|complete|completed|finished)';
const completionCommands = [
  new RegExp(`^(?:(?:закрой|заверши|выполни|отметь|пометь)(?:те)?|finish|complete|check off|mark) (.+?)(?: (?:${doneStatus}))?$`, 'u'),
  // «Отметь выполненными обе», «отметь сделанной лабу …»: the status comes first.
  new RegExp(`^(?:отметь|пометь)(?:те)? (?:${doneStatus}) (.+)$`, 'u'),
  /^(?:(.+?) )?(?:аяқта|орында|(?:орындалды|аяқталды) деп белгіле)(?:ңыз|ңіз)?$/u,
];
const bareMark = new RegExp(`^(?:(?:отметь|пометь)(?:те)?|mark) (${doneStatus})$`, 'u');

function normalizedCommand(text: string): string | null {
  if (text.length > 200 || /[\r\n]/u.test(text)) return null;
  return text.trim().replaceAll('№', '#').normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ')
    .replace(/^(?:пожалуйста|please|өтінемін)[ ,]+/u, '').replace(/[.!]+$/u, '').trimEnd()
    .replaceAll('ё', 'е').replaceAll('’', "'");
}

export function contextualTaskRequest(text: string, receivedAt: string, timezone: string): ContextualTaskRequest | null {
  const command = normalizedCommand(text);
  if (command === null) return null;
  const due = command.replace(/\?$/u, '').replace(/^(?:а |and |ал )/u, '');
  const dueTarget = /^(?:когда у (.+) (?:дедлайн|срок)|(?:когда|какой) (?:дедлайн|срок) у (.+)|when is (.+) due)$/u.exec(due);
  const dueSelection = dueTarget && contextualTaskSelector(dueTarget[1] ?? dueTarget[2] ?? dueTarget[3]!);
  if (dueSelection && (typeof dueSelection.position === 'number' || dueSelection.position === 'only')) return { ...dueSelection, kind: 'due' };
  if (/^(?:когда (?:дедлайн|срок)|оның мерзімі қашан)$/u.test(due)) {
    return { position: 'only', explicit: false, kind: 'due' };
  }
  if (bareCompletion.test(command)) return { position: 'only', explicit: false, kind: 'complete' };
  const bare = bareMark.exec(command)?.[1];
  // «Отметь сделанными» names no task but plainly asks to complete the ones just listed.
  if (bare) return /(?:ые|ыми)$/u.test(bare) ? { position: 'all', explicit: true, kind: 'complete' } : { position: 'only', explicit: false, kind: 'complete' };
  for (const pattern of completionCommands) {
    const match = pattern.exec(command);
    if (!match) continue;
    const chosen = match[1] === undefined ? { position: 'only' as const, explicit: false } : contextualTaskSelector(match[1]);
    if (chosen) return { ...chosen, kind: 'complete' };
  }
  for (const pattern of completionStatements) {
    const reference = pattern.exec(command)?.[1];
    // A statement such as «обе сделаны» stays with the other handlers; only a pronoun refers to the visible list.
    const target = reference && contextualTaskSelector(reference, 'pronouns');
    if (target) return { ...target, kind: 'complete' };
  }
  const move = /^(?:перенеси|сдвинь|отложи|move|reschedule|postpone) (.+?) (?:на|к|to|until|for) (.+)$/u.exec(command);
  const target = move && contextualTaskSelector(move[1]!);
  // Moving every shown task is never inferred without a list on screen.
  return target ? { ...target, ...(target.position === 'all' || target.position === 'both' ? { explicit: false } : {}), kind: 'move',
    day: taskGroupDay(move![2], receivedAt, timezone) } : null;
}

/**
 * A completion that names its task in the author's own words («я сделал лабу», “I finished the report”,
 * «отметь сделанной лабу по электронике»). It is only resolved against a task list the author has just seen.
 */
export function contextualNamedCompletion(text: string): string | null {
  const command = normalizedCommand(text);
  if (command === null || contextualTaskRequest(text, new Date(0).toISOString(), 'UTC')) return null;
  // The status-first form («отметь сделанной лабу») is tried first so the status word is not taken as part of the name.
  const [trailing, leading, kazakh] = completionCommands;
  const captured = [leading!, trailing!, kazakh!, ...completionStatements].map((pattern) => pattern.exec(command)?.[1]).find(Boolean);
  const reference = captured?.replace(/^(?:the |my )?(?:task |задач[ау] |таск |тапсырма )?/u, '').trim();
  return reference && isSafeUnquotedTaskReference(reference) ? reference : null;
}

export function recentTaskList(conversation: readonly ConversationTurn[], receivedAt: string): TaskListContext | undefined {
  const last = conversation.at(-1);
  if (last?.role !== 'assistant' || !last.taskList) return undefined;
  const shownAt = last.taskList.find(Boolean)?.shownAt ?? last.receivedAt;
  const delay = Date.parse(receivedAt) - Date.parse(shownAt);
  return delay > 0 && delay <= 10 * 60_000 ? last.taskList : undefined;
}

export function justChangedGoogleTask(last: ConversationTurn | undefined, action: JournalAction | undefined, receivedAt: string):
{ task: TaskListContext[number] } | undefined {
  if (last?.role !== 'assistant' || action?.approval !== 'accepted') return undefined;
  const previous = Date.parse(last.receivedAt);
  const age = Date.parse(receivedAt) - previous;
  if (!(age > 0 && age <= 10 * 60_000) || Date.parse(action.requestReceivedAt ?? '') !== previous
    || !action.results.some(({ after }) => after?.kind === 'task' && after.id.startsWith('gtask:'))) return undefined;
  const evidence = action.results.length === 1 && action.mutations.length === 1 ? action.results[0] : undefined;
  const task = evidence?.stage === 'applied' ? evidence.after : null;
  return { task: task?.kind === 'task' && task.status === 'open' && task.lastEditedAt && task.id.startsWith('gtask:')
    ? { id: task.id, etag: task.lastEditedAt } : null };
}
