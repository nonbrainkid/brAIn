import type { Pool } from 'pg';
import { NotionWorkspaceError } from './agent-contracts.js';
import { AssistantWorkspace } from './assistant-workspace.js';
import type { ChannelEvent } from './channels.js';
import { GoogleApiError, googleTaskWebLink, type GoogleTask, type GoogleWorkspace } from './google-api.js';
import { contextualTaskSelector, type TaskListContext } from './google-task-context.js';
import { formatReminderSchedule, type OneOffReminders, type TaskReminderSource, type TaskReminderVerification } from './one-off-reminders.js';
import { localClock, unambiguousLocalMinute } from './reminders.js';
import { googleTaskSourceSuffix, isSafeUnquotedTaskReference, TaskQueryUnavailableError, type ExpandTaskQuery } from './task-reference.js';
import type { BotLanguage } from './telegram-profiles.js';

const day = 86_400_000;
const clock = '(?:[01][0-9]|2[0-3]):[0-5][0-9]';
const slash = /^\/remind-task(?:@\w+)?(?=\s|$)/iu;
const slashArguments = new RegExp('^(?<days>\\d{1,2}) (?<time>' + clock + ') (?<target>.+)$', 'u');
const englishHead = /^(?:please[, ]+)?remind me (?:about|of) (?!(?:(?:the|my) )?(?:meeting|calendar event) ).+? before (?:the )?(?:deadline|due date)(?: |$)/iu;
const russianHead = /^(?:пожалуйста[, ]+)?напомни(?:те)? (?:мне )?(?:о|об|про) (?!(?:встреч[аеуи]|созвон[еа]?|митинг[еа]?|мероприяти[еяи]) ).+? за (?:.+? до (?:дедлайна|срока)|\d{1,2} (?:день|дня|дней|сутки|суток)|один день|день|сутки)(?: |$)/iu;
const kazakhHead = /^(?:өтінемін[, ]+)?(?:маған )?(?!(?:кездесу|жиналыс) ).+? мерзімінен .+? бұрын .+?еске сал(?:ыңыз|шы)?$/iu;
const natural = [
  {
    language: 'ru' as const, head: russianHead,
    full: new RegExp('^(?:пожалуйста[, ]+)?напомни(?:те)? (?:мне )?(?:о|об|про) (?<target>.+?) за '
      + '(?<days>\\d{1,2} (?:день|дня|дней|сутки|суток)|один день|день|сутки) '
      + '(?:до (?:дедлайна|срока(?: сдачи)?) )?в (?<time>' + clock + ')$', 'iu'),
  },
  {
    language: 'en' as const, head: englishHead,
    full: new RegExp('^(?:please[, ]+)?remind me (?:about|of) (?<target>.+?) (?<days>\\d{1,2} days?|a day|one day) '
      + 'before (?:the )?(?:deadline|due date) at (?<time>' + clock + ')$', 'iu'),
  },
  {
    language: 'kk' as const, head: kazakhHead,
    full: new RegExp('^(?:өтінемін[, ]+)?(?:маған )?(?<target>.+?) туралы мерзімінен (?<days>\\d{1,2}|бір) күн бұрын '
      + 'сағат (?<time>' + clock + ')(?:-[дт][ае])? еске сал(?:ыңыз|шы)?$', 'iu'),
  },
];

const copy = {
  en: {
    usage: 'Use /remind-task 1 19:00 #1. Give 1–30 days before the due date, a 24-hour local time, and a task number from /tasks or its title in quotes.',
    connect: 'Connect Google with /google to set a task reminder.',
    context: 'Choose a task from /tasks or give its title in quotes.',
    missing: 'I could not find that open Google task. Check /tasks or give the exact title in quotes.',
    outdated: 'That Google task is no longer available as shown. Open /tasks and choose it again.',
    undated: 'Set a due date for this task in Google Tasks, then repeat your reminder request.',
    time: 'Choose a future reminder time within one year. Use an unambiguous local time when clocks change.',
    policy: 'If the due date changes or the task is closed, I’ll skip this reminder; /reminders will show that.',
    choose: 'Choose a task. For example, use',
    unavailable: 'Google Tasks is temporarily unavailable. Check /google and try again.',
    untitled: 'Untitled task',
  },
  ru: {
    usage: 'Напишите /remind-task 1 19:00 #1. Укажите от 1 до 30 дней до срока, местное время в формате ЧЧ:ММ и номер из /tasks или название в кавычках.',
    connect: 'Подключите Google через /google, и я смогу напомнить о задаче.',
    context: 'Выберите задачу из /tasks или укажите её название в кавычках.',
    missing: 'Не нашёл такую открытую задачу в Google Tasks. Проверьте /tasks или укажите точное название в кавычках.',
    outdated: 'Задача изменилась или стала недоступна. Откройте /tasks и выберите её снова.',
    undated: 'Укажите срок задачи в Google Tasks и повторите просьбу о напоминании.',
    time: 'Выберите время в будущем, в пределах года. Если в этот день переводят часы, укажите однозначное время.',
    policy: 'Если срок изменится или задачу закроют, я пропущу это напоминание — это будет видно в /reminders.',
    choose: 'Выберите задачу. Например, напишите',
    unavailable: 'Google Tasks пока недоступен. Проверьте /google и попробуйте снова.',
    untitled: 'Задача без названия',
  },
  kk: {
    usage: '/remind-task 1 19:00 #1 деп жаз. Мерзіміне дейін 1–30 күнді, жергілікті уақытты және /tasks тізіміндегі нөмірді немесе тырнақшадағы атауды көрсет.',
    connect: 'Тапсырмаға еске салғыш қою үшін Google-ды /google арқылы қос.',
    context: '/tasks тізімінен тапсырманы таңда немесе атауын тырнақша ішінде жаз.',
    missing: 'Google Tasks ішінде мұндай ашық тапсырма табылмады. /tasks тізімін тексер немесе нақты атауын тырнақшада жаз.',
    outdated: 'Тапсырма өзгерді немесе қолжетімсіз. /tasks тізімін ашып, оны қайта таңда.',
    undated: 'Google Tasks ішінде тапсырманың мерзімін қойып, еске салу сұрағын қайтала.',
    time: 'Бір жыл ішіндегі болашақ жергілікті уақытты таңда. Сағат ауысатын күні бірмәнді уақыт көрсет.',
    policy: 'Мерзім өзгерсе немесе тапсырма жабылса, осы еске салғыш жіберілмейді. Нәтижесі /reminders ішінде көрінеді.',
    choose: 'Тапсырманы таңда. Мысалы, былай жаз',
    unavailable: 'Google Tasks әзірге қолжетімсіз. /google байланысын тексеріп, қайталап көр.',
    untitled: 'Атаусыз тапсырма',
  },
} satisfies Record<BotLanguage, Record<string, string>>;

/** The stored reminder text. It is read back as “Напоминаю: срок задачи «…» — среда, 25 ноября (Google Tasks)”. */
const dueMessage = {
  en: (title: string, day: string) => `“${title}” is due ${day} in Google Tasks`,
  ru: (title: string, day: string) => `срок задачи «${title}» — ${day} (Google Tasks)`,
  kk: (title: string, day: string) => `«${title}» тапсырмасының мерзімі — ${day} (Google Tasks)`,
} satisfies Record<BotLanguage, (title: string, day: string) => string>;
const dueLocales = { en: 'en-GB', ru: 'ru-RU', kk: 'kk-KZ' } satisfies Record<BotLanguage, string>;

function spokenDueDay(day: string, language: BotLanguage): string {
  return new Intl.DateTimeFormat(dueLocales[language], { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' })
    .format(new Date(`${day}T00:00:00.000Z`));
}

type Request = { days: number; time: string; target: string };
type Parsed = { request: Request | null; language?: BotLanguage };
type ReminderTarget = { position: number | 'only' } | { title: string; exactOnly: boolean };
type TaskIdentity = Omit<TaskReminderSource, 'dueDay'>;
type TaskSnapshot = { id: string; etag: string };
type Reply = { text: string; taskList?: TaskListContext };
type ReminderOptions = {
  subject: string;
  store: Pick<OneOffReminders, 'schedule' | 'findForEvent'>;
  checkAccess(): Promise<void>;
  settings(): Promise<{ timezone: string; language?: BotLanguage }>;
  restoreDestination(db: Pick<Pool, 'query'>): Promise<void>;
  google?: GoogleWorkspace;
  visibleTasks?: () => Promise<TaskListContext | undefined>;
  expand?: ExpandTaskQuery;
  now?: Date;
};

function parse(text: string): Parsed | null {
  const source = text.trim();
  const unsafe = source.length > 420 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text);
  const command = slash.exec(source);
  const normalized = source.replace(/\s+/gu, ' ');
  const ordinary = normalized.replace(/[.!]+$/u, '');
  const pattern = command ? undefined : natural.find(({ head }) => head.test(ordinary));
  if (!command && !pattern) return null;
  const groups = unsafe ? undefined : command
    ? slashArguments.exec(normalized.slice(command[0].length).trim())?.groups : pattern?.full.exec(ordinary)?.groups;
  const parsedDays = groups?.days && /^\d{1,2}/u.exec(groups.days)?.[0];
  const days = parsedDays ? Number(parsedDays) : 1;
  return {
    language: pattern?.language,
    request: days >= 1 && days <= 30 && groups?.target && groups.time
      ? { days, time: groups.time, target: groups.target } : null,
  };
}

function targetFrom(text: string): ReminderTarget | null {
  const normalized = text.trim().replace(googleTaskSourceSuffix, '')
    .replace(/^(?:задаче|задачу|задача|таске|таск|задании|(?:the |my )?task(?: (?:called|named))?) /iu, '')
    .replace(/ тапсырмасы$/iu, '');
  const quoted = /^(?:"([^"]+)"|«([^»]+)»|“([^”]+)”|‘([^’]+)’|'([^']+)')$/u.exec(normalized);
  if (quoted) {
    const title = quoted.slice(1).find(Boolean)?.trim();
    return title && title.length <= 180 ? { title, exactOnly: true } : null;
  }
  const contextual = contextualTaskSelector(normalized.replaceAll('№', '#').normalize('NFKC').toLowerCase().replaceAll('ё', 'е'));
  // A deadline reminder is about one task: a plural or multi-line selection keeps the previous title handling.
  if (contextual && (typeof contextual.position === 'number' || contextual.position === 'only')) return { position: contextual.position };
  return isSafeUnquotedTaskReference(normalized) ? { title: normalized, exactOnly: false } : null;
}

function identityFor(scopedId: string, binding: string): TaskIdentity | null {
  const parts = /^gtask:([^:]+):(?:([^:]+):)?([^:]+)$/u.exec(scopedId);
  return parts && parts[1] === binding ? { binding, listId: parts[2] ?? '@default', taskId: parts[3]! } : null;
}

async function readOpenTask(google: Pick<GoogleWorkspace, 'binding' | 'getTask'>, identity: TaskIdentity): Promise<GoogleTask | null> {
  if (google.binding !== identity.binding) return null;
  const task = await google.getTask(identity.taskId, identity.listId);
  return task?.id === identity.taskId && task.listId === identity.listId && task.status === 'needsAction' ? task : null;
}

/** Revalidate the pinned source before the scheduler claims this specific alert. */
export async function verifyTaskReminderSource(source: TaskReminderSource,
  google: Pick<GoogleWorkspace, 'binding' | 'getTask'> | null | undefined): Promise<TaskReminderVerification> {
  if (!google || source.listId === '@default') return { status: 'stale' };
  try {
    const current = await readOpenTask(google, source);
    if (current?.due !== source.dueDay) return { status: 'stale' };
    const url = googleTaskWebLink(current.url);
    return url ? { status: 'ready', url } : { status: 'ready' };
  } catch (error) {
    if (!(error instanceof GoogleApiError)) throw error;
    return { status: ([0, 408, 429].includes(error.status) || error.status >= 500) ? 'retry' : 'stale' };
  }
}

const titleKey = (title: string) => title.normalize('NFKC').trim().toLowerCase().replaceAll('ё', 'е').replace(/\s+/gu, ' ');
const label = (title: string, limit: number) => title.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim().slice(0, limit);

async function readSelectedTask(google: GoogleWorkspace, workspace: AssistantWorkspace, selected: TaskSnapshot,
  checkAccess: () => Promise<void>): Promise<GoogleTask | null> {
  const identity = identityFor(selected.id, google.binding);
  if (!identity) return null;
  await checkAccess();
  const task = await readOpenTask(google, identity);
  if (!task || task.etag !== selected.etag) return null;
  if (identity.listId !== '@default') return task;

  // Creation receipts may address the default list alias. Pin a concrete list ID before saving.
  if (!task.etag || !task.title) return null;
  await checkAccess();
  const candidates = await workspace.findGoogleTaskTargets!(task.title, 'exact');
  const matches = candidates.filter((candidate) => candidate.lastEditedAt === task.etag && candidate.scheduledAt === (task.due ?? null));
  const concrete = matches.length === 1 && identityFor(matches[0]!.id, google.binding);
  if (!concrete || concrete.listId === '@default' || concrete.taskId !== task.id) return null;
  await checkAccess();
  const current = await readOpenTask(google, concrete);
  return current?.etag === task.etag && current.due === task.due ? current : null;
}

function reminderTime(dueDay: string, request: Request, timezone: string): Date | null {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(dueDay)) return null;
  const utc = new Date(dueDay + 'T00:00:00Z');
  if (!Number.isFinite(utc.getTime()) || utc.toISOString().slice(0, 10) !== dueDay) return null;
  const alertDay = new Date(utc.getTime() - request.days * day).toISOString().slice(0, 10);
  const instant = unambiguousLocalMinute(localClock(timezone), alertDay + 'T' + request.time);
  return instant === null ? null : new Date(instant);
}

export async function taskDeadlineReminderCommand(event: ChannelEvent, options: ReminderOptions): Promise<Reply | null> {
  if (event.provider !== 'telegram' || event.provenance !== 'direct' || event.chatId !== event.senderId
    || !/^[1-9]\d{0,19}$/u.test(event.senderId) || event.input.kind !== 'text') return null;
  const parsed = parse(event.input.text);
  if (!parsed) return null;
  await options.checkAccess();
  const { timezone, language: preference = 'en' } = await options.settings();
  const language = parsed.language ?? preference;
  const messages = copy[language];
  if (!parsed.request) return { text: messages.usage };
  const request = parsed.request;
  const target = targetFrom(request.target);
  if (!target) return { text: messages.usage };

  const { google, store, subject } = options;
  const previous = await store.findForEvent(subject, event);
  if (previous) {
    await options.checkAccess();
    const receipt = formatReminderSchedule(previous, language);
    return receipt && previous.task && previous.state === 'pending' ? { text: receipt.text + '\n' + messages.policy } : receipt;
  }
  if (!google) return { text: messages.connect };

  try {
    const workspace = new AssistantWorkspace({ google, timezone, now: event.receivedAt });
    let selected: TaskSnapshot | undefined;
    if ('position' in target) {
      const context = await options.visibleTasks?.();
      const position = target.position === 'only' ? (context?.length === 1 ? 1 : 0) : target.position;
      selected = context?.[position - 1] ?? undefined;
      if (!selected) return { text: messages.context };
    } else {
      await options.checkAccess();
      const results = await workspace.findGoogleTaskTargets!(target.title, 'reference', false,
        target.exactOnly ? undefined : options.expand);
      const matches = target.exactOnly ? results.filter(({ title }) => titleKey(title) === titleKey(target.title)) : results;
      if (!matches.length) return { text: messages.missing };
      const [first] = matches;
      if (matches.length === 1 && first && titleKey(first.title) === titleKey(target.title)) {
        if (!first.lastEditedAt) return { text: messages.outdated };
        selected = { id: first.id, etag: first.lastEditedAt };
      } else {
        const shown = matches.slice(0, 20);
        const taskList = shown.map((entry) => entry.lastEditedAt ? { id: entry.id, etag: entry.lastEditedAt } : null);
        const firstChoice = taskList.findIndex(Boolean) + 1;
        if (!firstChoice) return { text: messages.context };
        const lines = shown.map((entry, i) => {
          const title = label(entry.title, 100) || messages.untitled;
          const list = entry.taskListTitle && label(entry.taskListTitle, 45);
          return [taskList[i] ? (i + 1) + '. ' + title : '• ' + title, entry.scheduledAt, list].filter(Boolean).join(' · ');
        });
        await options.checkAccess();
        return { text: [messages.choose + ' /remind-task ' + request.days + ' ' + request.time + ' #' + firstChoice, ...lines].join('\n'), taskList };
      }
    }

    const task = await readSelectedTask(google, workspace, selected, options.checkAccess);
    if (!task || ('title' in target && titleKey(task.title) !== titleKey(target.title))) return { text: messages.outdated };
    if (!task.due) return { text: messages.undated };
    const scheduledAt = reminderTime(task.due, request, timezone);
    if (!scheduledAt) return { text: messages.time };
    const title = label(task.title, 160) || messages.untitled;
    const message = dueMessage[language](title, spokenDueDay(task.due, language));
    const taskSource = { binding: google.binding, listId: task.listId, taskId: task.id, dueDay: task.due };

    await options.checkAccess();
    const reminder = await store.schedule(subject, event, scheduledAt, { message, timezone, language, task: taskSource },
      options.now ?? new Date(), options.restoreDestination);
    const receipt = formatReminderSchedule(reminder, language);
    return receipt && typeof reminder !== 'string' && reminder.state === 'pending'
      ? { text: receipt.text + '\n' + messages.policy } : receipt;
  } catch (error) {
    if (error instanceof GoogleApiError || error instanceof NotionWorkspaceError || error instanceof TaskQueryUnavailableError) {
      return { text: messages.unavailable };
    }
    throw error;
  }
}
