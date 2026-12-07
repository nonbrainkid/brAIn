import { z } from 'zod';
import type { JournalAction } from './action-journal.js';
import type { ConversationTurn } from './agent-contracts.js';
import { taskGroupDay } from './recent-task-group.js';

const reference = z.object({
  id: z.string().min(8).max(3200).startsWith('gtask:'),
  etag: z.string().min(1).max(1024),
  shownAt: z.iso.datetime().optional(),
});
export const taskListContextSchema = z.array(reference.nullable()).min(1).max(20);
export type TaskListContext = z.infer<typeof taskListContextSchema>;

type TaskSelector = { position: number | 'only'; explicit: boolean };
export type ContextualTaskRequest = TaskSelector & ({ kind: 'complete' } | { kind: 'due' } | { kind: 'move'; day: string | null });
const positions = [
  ['first', 'первая', 'первую', 'первый', 'первой', 'бірінші'], ['second', 'вторая', 'вторую', 'второй', 'екінші'],
  ['third', 'третья', 'третью', 'третий', 'третьей', 'үшінші'], ['fourth', 'четвертая', 'четвертую', 'четвертый', 'четвертой', 'төртінші'],
  ['fifth', 'пятая', 'пятую', 'пятый', 'пятой', 'бесінші'],
];
const namedPositions = new Map(positions.flatMap((names, index) => names.map((name) => [name, index + 1] as const)));

export function contextualTaskSelector(text: string): TaskSelector | null {
  const bare = text.replace(/^the /u, '').replace(/^(?:task|задач[ау]|таск|тапсырма) /u, '')
    .replace(/ (?:task|one|задач[ауие]|таск(?:а)?|тапсырма(?:ны)?)$/u, '');
  const number = /^#?([1-9]|1\d|20)$/u.exec(bare);
  const position = number ? Number(number[1]) : namedPositions.get(bare);
  if (position) return { position, explicit: true };
  if (/^(?:it|this|that|ее|его|нее|него|ней|нем|она|это|эта|эту|этот|ол|бұл|осы|сол|оны|осыны|соны)$/u.test(bare)) {
    return { position: 'only', explicit: / (?:task|задач[ауие]|таск|тапсырма(?:ны)?)$/u.test(text) };
  }
  return null;
}

const completionStatements = [
  /^(.+?) (?:(?:is|was) )?(?:done|complete|completed|finished)$/u,
  /^(it|that)'s (?:done|complete|completed|finished)$/u,
  /^(?:i (?:completed|finished|am done with)|i'm done with) (.+)$/u,
  /^(.+?) (?:выполнен[ао]?|завершен[ао]?|сделан[ао]?|готов[ао]?)$/u,
  /^(?:я )?(.+?) (?:сделал[аи]?|закончил[аи]?|выполнил[аи]?|завершил[аи]?)$/u,
  /^я (?:сделал[аи]?|закончил[аи]?|выполнил[аи]?|завершил[аи]?) (.+)$/u,
  /^(.+?) (?:орындалды|аяқталды|дайын)$/u,
  /^(?:мен )?(.+?) (?:орындадым|аяқтадым|бітірдім)$/u,
];

export function contextualTaskRequest(text: string, receivedAt: string, timezone: string): ContextualTaskRequest | null {
  if (text.length > 200 || /[\r\n]/u.test(text)) return null;
  const command = text.trim().replaceAll('№', '#').normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ')
    .replace(/^(?:пожалуйста|please|өтінемін)[ ,]+/u, '').replace(/[.!]+$/u, '').trimEnd()
    .replaceAll('ё', 'е').replaceAll('’', "'");
  const due = command.replace(/\?$/u, '').replace(/^(?:а |and |ал )/u, '');
  const dueTarget = /^(?:когда у (.+) (?:дедлайн|срок)|(?:когда|какой) (?:дедлайн|срок) у (.+)|when is (.+) due)$/u.exec(due);
  const dueSelection = dueTarget && contextualTaskSelector(dueTarget[1] ?? dueTarget[2] ?? dueTarget[3]!);
  if (dueSelection) return { ...dueSelection, kind: 'due' };
  if (/^(?:когда (?:дедлайн|срок)|оның мерзімі қашан)$/u.test(due)) {
    return { position: 'only', explicit: false, kind: 'due' };
  }
  const completion = /^(?:закрой|заверши|выполни|отметь|finish|complete|check off|mark) (.+?)(?: (?:как выполненн(?:ую|ой)|как готовую|(?:as )?done))?$/u.exec(command)
    ?? /^(.+?) (?:аяқта|орында)(?:ңыз)?$/u.exec(command);
  const chosen = completion && contextualTaskSelector(completion[1]!);
  if (chosen) return { ...chosen, kind: 'complete' };
  for (const pattern of completionStatements) {
    const reference = pattern.exec(command)?.[1];
    const target = reference && contextualTaskSelector(reference);
    if (target) return { ...target, kind: 'complete' };
  }
  const move = /^(?:перенеси|сдвинь|отложи|move|reschedule|postpone) (.+?) (?:на|к|to|until|for) (.+)$/u.exec(command);
  const target = move && contextualTaskSelector(move[1]!);
  return target ? { ...target, kind: 'move', day: taskGroupDay(move![2], receivedAt, timezone) } : null;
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
