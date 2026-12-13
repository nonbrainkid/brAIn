import { tap } from './commands.js';
import { randomUUID } from 'node:crypto';
import { workspaceEvent, type ActionData, type Journal, type JournalAction, type Mutation, type MutationResult, type NoteWorkSource } from './action-journal.js';
import type { ConversationTurn, Entry, EntryChanges, EntryInput, ModelUsage, NotificationPreference, Plan, Planner, PlannerInput, SingleWritePlan, Workspace } from './agent-contracts.js';
import { agentMessages, type AgentMessages } from './agent-messages.js';
import { assistantCopy, cancelQuestionData, connectGoogleData, isCapabilitiesRequest, type Connections } from './assistant-copy.js';
import type { ChannelEvent } from './channels.js';
import type { ClarificationContext, Clarifications, PendingQuestion } from './clarifications.js';
import { studyQuestionMarker, studyRequestFromPlan, type StudyPlanning, type StudyPlanRequest } from './study-planner.js';
import type { Conversations } from './conversation-memory.js';
import { isSilentTranscript, maxCompoundOperations, NotionWorkspaceError, notificationPreferenceSchema } from './agent-contracts.js';
import { asksForCalendarTitles, calendarCancellationDays, calendarCancellationMessages, calendarCancellationWindow,
  parseCalendarCancellation, parseCalendarOccurrenceCancellation } from './calendar-cancellation.js';
import { parseCalendarScheduleImport, scheduleReminderMinutes, type ScheduleImport } from './calendar-schedule-import.js';
import { isForwardedMeetingRequest, maxForwardedMeetingTextLength } from './forwarded-meeting.js';
import { explicitMutationRecordKind, explicitMutationTitle } from './explicit-mutation-target.js';
import { calendarTitleWords, localDate, mentionsExactTitle, mergeAgendaDuplicates, savedNoteId, seriesEntry } from './assistant-workspace.js';
import { GoogleApiError, type GoogleSeriesSplitPlan, type GoogleSeriesSplits } from './google-api.js';
import { googleFollowupTarget, parseGoogleMeetingFollowup } from './google-meeting-followup.js';
import { authoredGoogleTaskChange } from './google-task-changes.js';
import { contextualNamedCompletion, contextualTaskRequest, justChangedGoogleTask, recentTaskList, type ContextualTaskRequest,
  type TaskListContext } from './google-task-context.js';
import { JobLeaseLostError } from './job-lease.js';
import { hasSupportedMeetingTime, rereadReply } from './meeting-time-evidence.js';
import { parseRecentTaskGroup, recentTaskGroupTargets, type RecentTaskGroupRequest } from './recent-task-group.js';
import { safeReplyUrl, type ReplyLink } from './reply-links.js';
import { localClock, localMinute, unambiguousLocalMinute } from './reminders.js';
import { asksFutureSeriesChange, asksSeriesChange, isMixedScheduleRequest, matchesExplicitDestinationDay, occurrenceSourceDay, parseNamedTaskGroup, parseSeriesMove, parseSeriesSplit,
  requestedTaskMoveDay, supportsCompound, supportsCreateBatch, taskReplacement, type NamedTaskGroup } from './schedule-intent.js';
import { authoredTaskCompletion, expandedTaskMatches, googleTaskSourceSuffix, TaskQueryUnavailableError, visibleTaskMatches,
  type ExpandTaskQuery } from './task-reference.js';
import { candidateAnswer, candidateCallback, candidateTitle, candidateWindowMs, completionCopy, completionReference, completionScope,
  dueInScope, hasIdentifyingWords, mentionsCompletionTitle, newCandidateSecret, parseCandidateCallback, rankCompletionCandidates,
  rankingPool, sameCompletionTitle, sameTaskId, validModelOrder, verifyCandidateCallback } from './task-completion.js';
import { conversationLanguage, detectLanguage, resolveReplyLanguage } from './reply-language.js';
import { decideWrite } from './write-policy.js';
import { validateResearchPlan } from './research.js';

export interface AgentReply {
  text: string;
  /** Inline buttons, one per row; `sameRow` puts a button next to the one before it (Telegram). `webApp`: a Telegram Mini App button. */
  buttons?: { text: string; data: string; sameRow?: boolean; webApp?: string }[];
  /** Tappable spans of `text` for channels that support them (Telegram). Other channels append the URL after the span. */
  links?: ReplyLink[];
  taskList?: TaskListContext;
  /** Show a keyboard button that shares the sender's own contact (Telegram request_contact). */
  contactRequest?: { button: string };
  /** Show a one-time keyboard button that shares the sender's current location (Telegram request_location). Emergency help only. */
  locationRequest?: { button: string };
  bindReplyPrompt?: (messageId: number) => Promise<void>;
  /** Replace the message whose button was pressed instead of sending a new one (Telegram); other channels send it. */
  edit?: true;
}

export interface AgentAccount {
  workspace: Workspace;
  timezone: string;
  workspaceKey?: string;
  subjectKey?: string;
  supportsPeople?: boolean;
  language?: PlannerInput['replyLanguage'];
  /** Called with the language a message was clearly written in, when no language is configured (so reminders can follow it). */
  observeLanguage?: (language: NonNullable<PlannerInput['replyLanguage']>) => Promise<void>;
  allowModel?: () => Promise<boolean>;
  isActive?: () => Promise<boolean>;
  checkLease?: () => Promise<void>;
  reportUsage?: (usage: ModelUsage) => Promise<void>;
  onWorkflowApplied?: (requestReceivedAt: string) => void;
  expandTaskQuery?: ExpandTaskQuery;
  /**
   * Orders open task titles by how well they fit the author's words. The titles are data only; the answer is a list of
   * indices into them. Throws TaskQueryUnavailableError when the model cannot be used, and brAIn ranks without it.
   */
  rankTaskCandidates?: (reference: string, titles: readonly string[]) => Promise<number[]>;
  readGoogleTaskList?: (text: string) => Promise<AgentReply | null>;
  remindOnce?: (transcript: string) => Promise<AgentReply | null>;
  remindAboutTask?: (text: string) => Promise<AgentReply | null>;
  readCalendarOptions?: (text: string) => Promise<AgentReply | null>;
  readNotesWithoutModel?: (text: string, cause: 'model-limit' | { error: unknown }) => Promise<AgentReply | null>;
  requireApproval?: boolean;
  proposeNotification?: (preference: NotificationPreference) => Promise<AgentReply>;
  directPlan?: Plan;
  prepareCreate?: (entry: EntryInput, source: { content: PlannerInput['content']; transcript?: string; receivedAt: string; single: boolean }) =>
    Promise<EntryInput | { question: string }>;
  privateReplies?: boolean;
  linkPeople?: boolean;
  /** The owner's long-term memory: facts for the planner, approved suggestions and spoken memory commands. */
  userMemory?: import('./user-memory.js').UserMemoryPlanning;
  /** Web research with sources and meeting briefs (RESEARCH_ENABLED). Absent: the planner never sees the research intent. */
  research?: import('./research.js').ResearchPlanning;
  /** Emergency help (EMERGENCY_HELP_ENABLED). Absent: the planner never sees the emergency intent. */
  emergency?: (category: import('./emergency-detect.js').EmergencyCategory, language: import('./emergency-detect.js').EmergencyLanguage) => Promise<AgentReply>;
  /** Phone calls by the voice agent (docs/VOICE.md). Absent: the planner never sees the voice-call intent. */
  voiceCall?: import('./voice-command.js').VoiceCallPlanning;
  /** The smart study planner (STUDY_PLANNER_ENABLED). Absent: nothing routes to it and the planner never sees the study-plan intent. */
  studyPlan?: StudyPlanning;
  /** Which stores are linked, so replies can say plainly what is missing and offer to connect it. */
  connections?: Connections;
  /** Sets a one-off chat reminder. The key makes a retry return the reminder it already set. */
  scheduleReminder?: (request: { key: string; at: Date; message: string; language: 'en' | 'ru' | 'kk'; timezone: string }) => Promise<boolean>;
}

type VoiceLoader = (fileId: string) => Promise<{ bytes: Uint8Array; mimeType: string }>;
type ResponseContext = {
  conversation: ConversationTurn[];
  reportTranscript: (text: string) => Promise<void>;
  privateReply?: boolean;
  skipConversation?: boolean;
};
type Question = { question: string };
type SeriesMoveRequest = NonNullable<ReturnType<typeof parseSeriesMove> | ReturnType<typeof parseSeriesSplit>>;

const decisionPattern = /^([cduvo]):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?::([0-7]))?$/;
const asReply = (text: string): AgentReply => ({ text });
const hasOverlapPrompt = (action: JournalAction) => action.approval === 'accepted' && action.results.some(({ stage, blockedBy }) => stage === 'prepared' && blockedBy === 'busy');
const normalizeName = (name: string) => name.normalize('NFKC').trim().toLowerCase();
/** The language of the author's own words (see detectLanguage); `fallback` when the message does not say. */
function messageLanguage(text: string, fallback: NonNullable<PlannerInput['replyLanguage']> = 'en'): NonNullable<PlannerInput['replyLanguage']> {
  return detectLanguage(text) ?? fallback;
}
const questionKey = (question: string) => question.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** A reminder lead time given as a short answer, such as “за день”, “a day before” or “бір күн бұрын”. */
function reminderAnswer(text: string): number | undefined {
  const answer = text.trim();
  if (answer.length > 60) return;
  for (const candidate of [answer, `напомни ${answer}`, `remind me ${answer}`, `${answer} еске сал`]) {
    const minutes = scheduleReminderMinutes(candidate);
    if (typeof minutes === 'number') return minutes;
  }
}
const affirmative = /^(?:да|ага|угу|конечно|оставь(?:те)?(?: (?:оба|обе|их|так))?|пусть (?:будут|остаются)|yes|yep|yeah|sure|ok(?:ay)?|keep (?:both|them)(?: there)?|иә|йә|қалдыр)[.!)\s]*$/iu;
const mutationKinds = ['update', 'edit', 'cancel', 'complete'] as const;
// A message led by a change verb («отметь их сделанными», “mark them done”, «… орындалды деп белгіле») never asks for a
// listing. When the planner answers it with a query anyway, brAIn asks which records to change instead of repeating a list.
const changeRequest = /^(?:(?:please|пожалуйста|өтінемін)[ ,]+)?(?:(?:отметь|пометь|закрой|заверши|выполни|перенеси|сдвинь|передвинь|отложи|отмени|удали|убери|переименуй|измени)(?:те)?|mark|complete|finish|check off|move|reschedule|postpone|cancel|delete|remove|rename)(?=\s|[.!]*$)|(?:^|\s)(?:белгіле|аяқта|орында|жылжыт|ауыстыр|өшір)(?:ңыз|ңіз|ыңыз|іңіз)?[.!]*$/iu;
const taskTitleKey = (title: string) => normalizeName(title).replaceAll('ё', 'е').replace(/\s+/gu, ' ');
const specifiesGoogleTasks = (source: string) => googleTaskSourceSuffix.test(source.trim().replace(/\s+/gu, ' ').replace(/[.!]+$/u, ''));

function sameSet(left: string[] | undefined, right: string[] | undefined): boolean {
  return JSON.stringify([...(left ?? [])].sort()) === JSON.stringify([...(right ?? [])].sort());
}

function equalTime(left: string | null, right: string | null): boolean {
  return left === right || (left !== null && right !== null && Date.parse(left) === Date.parse(right));
}

function sameEntry(left: Entry, right: Entry): boolean {
  return left.id === right.id && left.title === right.title && left.kind === right.kind && left.body === right.body
    && left.status === right.status && equalTime(left.scheduledAt, right.scheduledAt)
    && sameSet(left.peopleIds, right.peopleIds) && sameSet(left.aliases, right.aliases)
    && sameSet(left.protectedTextFields, right.protectedTextFields)
    && left.recurring?.seriesId === right.recurring?.seriesId && left.recurring?.originalStart === right.recurring?.originalStart
    && left.series?.timeZone === right.series?.timeZone && left.series?.durationMillis === right.series?.durationMillis
    && sameSet(left.series?.recurrence, right.series?.recurrence)
    && (!right.lastEditedAt || left.lastEditedAt === right.lastEditedAt);
}

function describe(entry: EntryInput, timezone: string, locale: string): string {
  if (!entry.scheduledAt) return entry.title;
  const dateOnly = !entry.scheduledAt.includes('T');
  const start = new Intl.DateTimeFormat(locale, {
    timeZone: dateOnly ? 'UTC' : timezone, weekday: 'short', day: 'numeric', month: 'short',
    ...(dateOnly ? {} : { hour: '2-digit', minute: '2-digit' }),
  }).format(new Date(entry.scheduledAt));
  return `${entry.title} · ${start}`;
}

/** Replies about the task list the author has just seen. */
const visibleTaskCopy = {
  en: {
    question: 'Show your current tasks with /tasks, then refer to the task by its number. Include the new date if you want to move it.',
    choose: 'Which task from that list? Include its number when you repeat the request.',
    which: 'Which tasks? Show your current tasks with /tasks, then name their numbers, for example “mark 1 and 2 done”.',
    mixed: 'That list shows more than Google tasks. Which lines do you mean? Name their numbers, for example “mark 2 done”.',
    pick: 'Name the task numbers from that list, for example “mark 1 and 2 done”.',
    tooMany: 'That is more than 8 tasks at once. Name up to 8 numbers from the list.',
  },
  ru: {
    question: 'Открой актуальный список командой /tasks и укажи номер задачи. Если хочешь перенести её, добавь новую дату.',
    choose: 'Какая задача из списка? Повтори запрос с её номером.',
    which: 'Какие задачи? Открой актуальный список командой /tasks и назови номера, например «отметь 1 и 2 выполненными».',
    mixed: 'В этом списке не только задачи Google Tasks. Какие строки отметить? Назови номера, например «отметь 2 выполненной».',
    pick: 'Назови номера задач из списка, например «отметь 1 и 2 выполненными».',
    tooMany: 'Это больше 8 задач сразу. Назови до 8 номеров из списка.',
  },
  kk: {
    question: 'Ағымдағы тізімді /tasks арқылы ашып, тапсырма нөмірін көрсет. Ауыстыру үшін жаңа күнді де жаз.',
    choose: 'Тізімдегі қай тапсырма? Сұрағыңды оның нөмірімен қайтала.',
    which: 'Қай тапсырмалар? Ағымдағы тізімді /tasks арқылы ашып, нөмірлерін жаз, мысалы «1 және 2 орындалды деп белгіле».',
    mixed: 'Бұл тізімде Google Tasks тапсырмаларынан басқа жазбалар да бар. Қай жолдарды айтасың? Нөмірін жаз, мысалы «2 орындалды деп белгіле».',
    pick: 'Тізімнен тапсырма нөмірлерін жаз, мысалы «1 және 2 орындалды деп белгіле».',
    tooMany: 'Бір мезгілде 8-ден көп тапсырма. Тізімнен 8-ге дейін нөмір жаз.',
  },
};

const noteWorkCopy = {
  en: { source: 'Source note', changed: 'The source note or time zone changed, so this plan is out of date. Open the note from /notes and plan it again.',
    past: 'The work block start has passed.', check: 'Check results', retry: 'Retry remaining changes',
    availabilityUnavailable: 'I couldn’t check whether this time is free in Google Calendar. You can retry this work block.',
    unavailable: 'Google temporarily rejected this change.',
    remind: 'Want a reminder before the deadline? For example, 1 day before at 19:00 — send:',
    prompt: 'Add this to your schedule?',
    taskLine: (title: string, when: string) => `the task “${title}” in Google Tasks, due ${when}`,
    blockLine: (title: string, range: string) => `time for “${title}” in Google Calendar: ${range}` },
  ru: { source: 'Исходная заметка', changed: 'Заметка или часовой пояс изменились, поэтому план устарел. Откройте заметку через /notes и соберите план заново.',
    past: 'Время начала рабочего блока уже прошло.', check: 'Проверить результат', retry: 'Повторить оставшиеся изменения',
    availabilityUnavailable: 'Не удалось проверить, свободно ли это время в Google Calendar. Можно повторить попытку.',
    unavailable: 'Google временно отклонил это изменение.',
    remind: 'Если хотите, напомню о сроке заранее. Например, за 1 день в 19:00 — отправьте:',
    prompt: 'Добавить в ваше расписание?',
    taskLine: (title: string, when: string) => `задачу «${title}» в Google Tasks, срок — ${when}`,
    blockLine: (title: string, range: string) => `время на «${title}» в Google Calendar: ${range}` },
  kk: { source: 'Дереккөз жазба', changed: 'Жазба немесе уақыт белдеуі өзгерді, сондықтан жоспар ескірді. /notes арқылы жазбаны ашып, жоспарды қайта құрыңыз.',
    past: 'Жұмыс блогының басталу уақыты өтіп кетті.', check: 'Нәтижені тексеру', retry: 'Қалған өзгерістерді қайталау',
    availabilityUnavailable: 'Google Calendar ішіндегі бос уақытты тексере алмадым. Осы жұмыс блогын қайта тексеруге болады.',
    unavailable: 'Google бұл өзгерісті уақытша қабылдамады.',
    remind: 'Мерзім алдында еске салайын ба? Мысалы, 1 күн бұрын 19:00-де — мынаны жіберіңіз:',
    prompt: 'Кестеңізге қосайын ба?',
    taskLine: (title: string, when: string) => `«${title}» тапсырмасы (Google Tasks), мерзімі — ${when}`,
    blockLine: (title: string, range: string) => `Google Calendar күнтізбесінде «${title}» үшін уақыт: ${range}` },
} as const;

const calendarScheduleCopy = {
  en: { format: 'Check that each row has a future date, a title and both times. If any events share a slot, say whether to keep both there for now.',
    connect: 'Connect Google with /google to add this schedule to Google Calendar.',
    overlap: 'These events currently share a slot.',
    reschedule: 'One is expected to move. The affected event and the new time are still unknown.',
    changed: 'Your time zone changed. Send the schedule again to check its local times.' },
  ru: { format: 'Проверьте, что в каждой строке есть будущая дата, название и время начала и конца. Если события совпадают, уточните, оставить ли пока оба в этом слоте.',
    connect: 'Подключите Google через /google, и я добавлю это расписание в Google Calendar.',
    overlap: 'Эти события пока стоят на одно время.',
    reschedule: 'Одно из них перенесут. Какое и на когда, ещё неизвестно.',
    changed: 'Часовой пояс изменился. Пришлите расписание ещё раз, чтобы я проверил местное время.' },
  kk: { format: 'Әр жолда болашақ күн, атау, басталу және аяқталу уақыты болсын. Іс-шаралар бір уақытта өтсе, екеуін де әзірге сол уақытта қалдыру керегін нақтыла.',
    connect: 'Кестені Google Calendar-ға қосу үшін /google арқылы Google аккаунтын байланыстыр.',
    overlap: 'Бұл іс-шаралар әзірге бір уақытта тұр.',
    reschedule: 'Біреуі ауысады. Қайсысы және қай уақытқа ауысатыны әлі белгісіз.',
    changed: 'Уақыт белдеуі өзгерді. Жергілікті уақытын тексеру үшін кестені қайта жібер.' },
} as const;

function calendarOverlapNotice(language: NonNullable<AgentAccount['language']>, reschedulePending: boolean): string {
  const { overlap, reschedule } = calendarScheduleCopy[language];
  return reschedulePending ? `${overlap} ${reschedule}` : overlap;
}

function describeCalendarSchedule(entry: EntryInput, timezone: string): string {
  const start = Date.parse(entry.scheduledAt!);
  const clock = localClock(timezone);
  const from = localMinute(clock, start);
  const to = localMinute(clock, start + entry.durationMinutes! * 60_000);
  return `${entry.title} · ${from.replace('T', ' ')}–${from.slice(0, 10) === to.slice(0, 10) ? to.slice(11) : to.replace('T', ' ')} · Google Calendar`;
}

/** A spoken-style date for receipts, such as “пятница, 11 декабря в 18:00”. Date-only values stay on their calendar day. */
function receiptWhen(scheduledAt: string | null | undefined, timezone: string, locale: string): string {
  if (!scheduledAt) return '';
  const dateOnly = !scheduledAt.includes('T');
  return new Intl.DateTimeFormat(locale, {
    timeZone: dateOnly ? 'UTC' : timezone, weekday: 'long', day: 'numeric', month: 'long',
    ...(dateOnly ? {} : { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' as const }),
  }).format(new Date(scheduledAt));
}

/** A spoken-style interval for receipts, such as “среда, 9 декабря, 19:00–21:00”. */
function receiptRange(scheduledAt: string, durationMinutes: number, timezone: string, locale: string): string {
  const start = new Date(scheduledAt);
  const end = new Date(start.getTime() + durationMinutes * 60_000);
  const day = new Intl.DateTimeFormat(locale, { timeZone: timezone, weekday: 'long', day: 'numeric', month: 'long' });
  const clock = new Intl.DateTimeFormat(locale, { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return day.format(start) === day.format(end)
    ? `${day.format(start)}, ${clock.format(start)}–${clock.format(end)}`
    : `${day.format(start)}, ${clock.format(start)} – ${day.format(end)}, ${clock.format(end)}`;
}

/** A short interval for list lines, such as “пт, 18 дек., 08:00–10:00”. */
function shortRange(scheduledAt: string, durationMinutes: number, timezone: string, locale: string): string {
  if (!scheduledAt.includes('T')) return shortWhen(scheduledAt, timezone, locale);
  const start = new Date(scheduledAt);
  const end = new Date(start.getTime() + durationMinutes * 60_000);
  const clock = new Intl.DateTimeFormat(locale, { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const day = shortDay(start, timezone, locale);
  return day === shortDay(end, timezone, locale) ? `${day}, ${clock.format(start)}–${clock.format(end)}`
    : `${day}, ${clock.format(start)} – ${shortDay(end, timezone, locale)}, ${clock.format(end)}`;
}

function shortWhen(scheduledAt: string, timezone: string, locale: string): string {
  const dateOnly = !scheduledAt.includes('T');
  const start = new Date(scheduledAt);
  const zone = dateOnly ? 'UTC' : timezone;
  if (dateOnly) return shortDay(start, zone, locale);
  return `${shortDay(start, zone, locale)}, ${new Intl.DateTimeFormat(locale, { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(start)}`;
}

function shortDay(date: Date, timezone: string, locale: string): string {
  const weekday = new Intl.DateTimeFormat(locale, { timeZone: timezone, weekday: 'short' }).format(date);
  return `${weekday}, ${new Intl.DateTimeFormat(locale, { timeZone: timezone, day: 'numeric', month: 'short' }).format(date)}`;
}

export interface ReceiptItem { group: 'event' | 'task'; title: string; when: string; url?: string; extras: string[] }
export interface ReceiptLine { text: string; link?: { start: number; end: number; url: string }; item?: ReceiptItem }
const maxListedReceiptChars = 3000;

/** Makes the record title in a receipt sentence a link, or adds a short label when the title is not found. */
function linkedSentence(sentence: string, titles: readonly string[], url: string | undefined, label: string): ReceiptLine {
  if (!url) return { text: sentence };
  for (const title of titles.filter(Boolean)) {
    for (const [open, close] of [['«', '»'], ['“', '”']] as const) {
      const at = sentence.indexOf(`${open}${title}${close}`);
      if (at !== -1) return { text: sentence, link: { start: at + 1, end: at + 1 + title.length, url } };
    }
  }
  const title = titles.find((candidate) => candidate && sentence.includes(candidate));
  if (title) {
    const at = sentence.indexOf(title);
    return { text: sentence, link: { start: at, end: at + title.length, url } };
  }
  return { text: `${sentence} · ${label}`, link: { start: sentence.length + 3, end: sentence.length + 3 + label.length, url } };
}

function compactGroup(action: JournalAction, input: EntryInput, after: Entry): ReceiptItem['group'] | undefined {
  if (action.noteWork !== undefined || after.series || after.recurring || input.noteRewritePending) return;
  if (after.storageLabel === 'Google Calendar' && input.kind !== 'task') return 'event';
  return after.storageLabel === 'Google Tasks' && input.kind === 'task' ? 'task' : undefined;
}

/** Turns per-record receipts into reply lines. Two or more created events (or tasks) become a header with one line each. */
export function composeReceipt(rendered: readonly (string | ReceiptLine)[], messages: AgentMessages): { lines: string[]; links: ReplyLink[] } {
  const entries = rendered.map((line): ReceiptLine => typeof line === 'string' ? { text: line } : line);
  const out: ReceiptLine[] = [];
  const done = new Set<ReceiptItem['group']>();
  for (const entry of entries) {
    const group = entry.item?.group;
    const items = group ? entries.flatMap(({ item }) => item?.group === group ? [item] : []) : [];
    if (!group || items.length < 2) { out.push(entry); continue; }
    if (done.has(group)) continue;
    done.add(group);
    out.push({ text: group === 'event' ? messages.addedEventsHeader(items.length) : messages.addedTasksHeader(items.length) });
    let used = 0;
    for (const [index, item] of items.entries()) {
      const prefix = `• ${item.when ? `${item.when} — ` : ''}`;
      used += prefix.length + item.title.length + 1;
      if (used > maxListedReceiptChars && index > 0) { out.push({ text: messages.moreReceiptItems(items.length - index) }); break; }
      out.push({ text: `${prefix}${item.title}`,
        ...(item.url ? { link: { start: prefix.length, end: prefix.length + item.title.length, url: item.url } } : {}) });
    }
    for (const extra of new Set(items.flatMap((item) => item.extras))) out.push({ text: extra });
  }
  const links: ReplyLink[] = [];
  let offset = 0;
  for (const line of out) {
    if (line.link) links.push({ offset: offset + line.link.start, length: line.link.end - line.link.start, url: line.link.url });
    offset += line.text.length + 1;
  }
  return { lines: out.map(({ text }) => text), links };
}

function noteWorkLine(entry: EntryInput, timezone: string, language: NonNullable<AgentAccount['language']>, locale: string): string {
  const copy = noteWorkCopy[language];
  return entry.kind === 'task' ? copy.taskLine(entry.title, receiptWhen(entry.scheduledAt, timezone, locale))
    : copy.blockLine(entry.title, receiptRange(entry.scheduledAt!, entry.durationMinutes!, timezone, locale));
}

/** One sentence that tells the person what changed, in the reply language. */
function receiptSentence(action: JournalAction, mutation: Mutation | undefined, after: Entry, account: AgentAccount,
  messages: AgentMessages): string {
  const { locale } = messages;
  if (action.noteWork !== undefined && mutation?.kind === 'create') {
    const timezone = action.noteWork?.timezone ?? account.timezone;
    const { input } = mutation;
    return input.kind === 'task'
      ? messages.addedReceipt({ kind: 'task', title: input.title, when: receiptWhen(input.scheduledAt, timezone, locale), storage: 'Google Tasks' })
      : messages.workBlockReceipt(input.title, receiptRange(input.scheduledAt!, input.durationMinutes!, timezone, locale));
  }
  if (action.calendarSchedule && mutation?.kind === 'create') {
    const { input } = mutation;
    return messages.addedReceipt({ kind: input.kind, title: input.title, storage: 'Google Calendar',
      when: receiptRange(input.scheduledAt!, input.durationMinutes!, action.calendarSchedule.timezone, locale) });
  }
  // Series, series splits and single occurrences keep their detailed form: the scope matters more than the tone there.
  const verb = mutation?.kind === 'create' ? messages.added : after.status === 'cancelled'
    ? messages.cancelled : after.status === 'done' ? messages.completed : messages.updated;
  if (mutation?.kind === 'change' && mutation.split) return `${verb} · ${describeSplit(mutation.split, messages)}`;
  const storageSuffix = after.storageLabel ? ` · ${after.storageLabel}` : '';
  if (after.series) {
    return `${verb} · ${after.title} · ${messages.seriesScope} · ${seriesClock(after)} · ${after.series.timeZone}${storageSuffix}`;
  }
  if (after.recurring && isOccurrenceCancellation(mutation)) return `${verb} · ${describeOccurrence(after, account.timezone)}${storageSuffix}`;
  const subject = { kind: after.kind, title: after.title, when: receiptWhen(after.scheduledAt, account.timezone, locale),
    ...(after.storageLabel && after.storageLabel !== 'brAIn' ? { storage: after.storageLabel } : {}) };
  if (mutation?.kind !== 'change') return messages.addedReceipt(subject);
  if (after.status === 'cancelled') return messages.cancelledReceipt(subject);
  if (after.status === 'done') return messages.completedReceipt(subject);
  return mutation.changes.scheduledAt !== undefined && subject.when ? messages.movedReceipt(subject) : messages.updatedReceipt(subject);
}

function repeatsCalendarSchedule(text: string, earlier: string, numberOfEntries: number): boolean {
  const reply = text.trim().replace(/\r\n/gu, '\n');
  if (/^(?:в сообщении указано|там (?:есть|указано) время|the times are in (?:my|the) message)[.!]?$/iu.test(reply)) return true;
  if (rereadReply.test(reply)) return true;
  const intervals = [...reply.matchAll(/\d{1,2}:\d{2}\s*[-–—]\s*\d{1,2}:\d{2}/gu)];
  return reply.includes('\n') && intervals.length === numberOfEntries && earlier.replace(/\r\n/gu, '\n').includes(reply);
}

function describeOccurrence(entry: Entry, timezone: string): string {
  const start = localMinute(localClock(timezone), Date.parse(entry.scheduledAt!)).replace('T', ' ');
  return `${entry.title} · ${start} ${timezone}`;
}

function matchesCreation(actual: Entry, expected: EntryInput): boolean {
  return actual.kind === expected.kind && actual.title === expected.title && actual.status === 'open'
    && equalTime(actual.scheduledAt, expected.scheduledAt) && (actual.body ?? '') === (expected.body ?? '')
    && sameSet(actual.peopleIds, expected.peopleIds) && sameSet(actual.aliases, expected.aliases);
}

function withChange(mutation: Extract<Mutation, { kind: 'change' }>): Entry {
  return { ...mutation.before, ...mutation.changes };
}

function isOccurrenceCancellation(mutation: Mutation | undefined): boolean {
  return mutation?.kind === 'change' && mutation.before.kind === 'meeting' && Boolean(mutation.before.recurring)
    && !mutation.split && mutation.changes.status === 'cancelled' && Object.keys(mutation.changes).length === 1;
}

function seriesClock(entry: Entry): string {
  return localMinute(localClock(entry.series!.timeZone), Date.parse(entry.scheduledAt!)).slice(11);
}

function seriesIdentity(entry: Entry): string | undefined {
  if (entry.series) return entry.id;
  if (!entry.recurring) return;
  const binding = /^gcal:([^:]+):/u.exec(entry.id)?.[1];
  return binding ? `gseries:${binding}:${entry.recurring.seriesId}` : undefined;
}

function describeSplit(plan: GoogleSeriesSplitPlan, messages: AgentMessages) {
  const clock = localClock(plan.original.timeZone);
  const cutoff = localMinute(clock, Date.parse(plan.cutoff));
  const destination = localMinute(clock, Date.parse(plan.future.start));
  return `${plan.original.title} · ${messages.splitScope(cutoff.slice(0, 10))}\n  ${cutoff.slice(11)} → ${destination.slice(11)} · ${plan.original.timeZone} · Google Calendar`;
}

function splitWriteError(error: unknown): 'retry' | 'conflict' | 'rejected' | 'unknown' {
  if (error instanceof JobLeaseLostError) throw error;
  if (!(error instanceof GoogleApiError)) return 'unknown';
  if (error.status === 429) return 'retry';
  if (error.reason === 'uncertain' || error.status === 409) return 'unknown';
  if (error.status === 412 || error.reason === 'stale') return 'conflict';
  return [400, 401, 403, 404, 410, 422].includes(error.status) ? 'rejected' : 'unknown';
}

function matchesSeriesMove(entry: Entry | null, mutation: Extract<Mutation, { kind: 'change' }>): entry is Entry {
  return Boolean(entry?.series && entry.lastEditedAt && entry.lastEditedAt !== mutation.before.lastEditedAt
    && sameEntry(entry, { ...withChange(mutation), lastEditedAt: undefined }));
}

function mutationStorage(mutation?: Mutation): Entry['storageLabel'] {
  if (mutation?.kind === 'change') return mutation.before.storageLabel;
  if (mutation?.input.destination?.startsWith('brain')) return 'brAIn';
  if (mutation?.input.destination?.startsWith('google:')) return mutation.input.kind === 'task' ? 'Google Tasks' : 'Google Calendar';
}

function withResult(action: JournalAction, index: number, result: MutationResult): ActionData {
  const results = [...action.results];
  results[index] = result;
  return { approval: action.approval, confirmBy: action.confirmBy, mutations: action.mutations, results,
    ...(action.replyLanguage ? { replyLanguage: action.replyLanguage } : {}),
    ...(action.noteWork !== undefined ? { noteWork: action.noteWork } : {}),
    ...(action.calendarSchedule ? { calendarSchedule: action.calendarSchedule } : {}),
    ...(action.overlapAllowed ? { overlapAllowed: true as const } : {}),
    ...(action.reminders ? { reminders: action.reminders } : {}),
    ...(action.notices?.length ? { notices: action.notices } : {}),
    ...(action.requestReceivedAt ? { requestReceivedAt: action.requestReceivedAt } : {}) };
}

export class BrainAgent {
  constructor(private readonly planner: Planner, private readonly journal: Journal, private readonly clock = Date.now,
    private readonly clarifications?: Clarifications, private readonly conversations?: Conversations) {}

  async proposeNoteWork(event: ChannelEvent, account: AgentAccount, source: NoteWorkSource, entries: EntryInput[]): Promise<AgentReply> {
    account = { ...account, language: account.language ?? event.languageHint };
    const messages = agentMessages(account.language);
    if (!this.#privateTelegram(event) || event.input.kind !== 'text') return asReply(messages.instructionNeeded);
    if (account.isActive && !await account.isActive()) return asReply(messages.inactive);
    await account.checkLease?.();
    const actionEvent = workspaceEvent(account.subjectKey ? { ...event, subjectKey: account.subjectKey } : event, account.workspaceKey);
    const existing = await this.journal.find(actionEvent);
    if (existing) return existing.noteWork !== undefined ? this.#run(existing, account) : asReply(messages.instructionNeeded);
    const [task, block] = entries;
    if (!account.workspace.verifyNoteWorkCreate || !account.workspace.checkMeetingTime || entries.length !== 2
      || task?.kind !== 'task' || block?.kind !== 'meeting' || !/^google:[^:]+$/u.test(task.destination ?? '')
      || block.destination !== task.destination || !task.scheduledAt || !/^\d{4}-\d{2}-\d{2}$/u.test(task.scheduledAt)
      || !Number.isFinite(Date.parse(task.scheduledAt)) || new Date(task.scheduledAt).toISOString().slice(0, 10) !== task.scheduledAt
      || !block.scheduledAt?.includes('T') || !Number.isFinite(Date.parse(block.scheduledAt))
      || !Number.isSafeInteger(block.durationMinutes) || block.durationMinutes! < 1 || block.durationMinutes! > 1440
      || entries.some((entry) => !entry.title.trim() || entry.title.length > 180 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(entry.title))) {
      return asReply(messages.instructionNeeded);
    }
    if (Date.parse(block.scheduledAt) <= this.clock()) return asReply(noteWorkCopy[account.language ?? 'en'].past);
    const noteWork = { ...source, timezone: account.timezone };
    if (!await this.#noteWorkSourceCurrent(noteWork, account)) return asReply(noteWorkCopy[account.language ?? 'en'].changed);
    const mutations: Mutation[] = [
      { kind: 'create', input: { kind: 'task', title: task.title, body: null, scheduledAt: task.scheduledAt, destination: task.destination } },
      { kind: 'create', input: { kind: 'meeting', title: block.title, body: null, scheduledAt: block.scheduledAt,
        destination: task.destination, durationMinutes: block.durationMinutes, privateEvent: true } },
    ];
    return this.#acceptMutations(actionEvent, account, mutations, 'create', true, noteWork);
  }

  async respond(event: ChannelEvent, account: AgentAccount, loadVoice: VoiceLoader): Promise<AgentReply> {
    // A photo is only ever captured as a note by its own handler. It must never be planned, whatever its text or caption says.
    if (event.input.kind === 'photo' || event.input.kind === 'image-document') {
      return asReply(assistantCopy[account.language ?? event.languageHint ?? 'en'].nothingPending);
    }
    const direct = event.provenance === 'direct' && event.input.kind !== 'decision';
    if (!direct || !this.conversations || (account.isActive && !await account.isActive())) {
      return this.#respond(event, account, loadVoice);
    }
    await account.checkLease?.();
    const scope = workspaceEvent(account.subjectKey ? { ...event, subjectKey: account.subjectKey } : event, account.workspaceKey);
    const conversation = await this.conversations.recent(scope);
    let userText = event.input.kind === 'text' ? event.input.text : undefined;
    const context: ResponseContext = {
      conversation,
      reportTranscript: async (text) => { userText = text; },
    };
    const reply = await this.#respond(event, account, loadVoice, context);
    await account.checkLease?.();
    if (userText?.trim() && !reply.taskList && !context.skipConversation) await this.conversations.save(scope, userText,
      account.privateReplies || context.privateReply ? '[Reply delivered]' : reply.text);
    return reply;
  }

  async #respond(event: ChannelEvent, account: AgentAccount, loadVoice: VoiceLoader,
    context?: ResponseContext): Promise<AgentReply> {
    const configuredLanguage = account.language;
    // Times, numbers, emoji and a lone slang word never switch the language: the conversation's own language stays.
    account = { ...account, language: configuredLanguage ?? (event.input.kind === 'text'
      ? resolveReplyLanguage({ text: event.input.text, turns: context?.conversation, hint: event.languageHint })
      : conversationLanguage(context?.conversation)) };
    let messages = agentMessages(account.language);
    if (account.isActive && !await account.isActive()) return asReply(messages.inactive);
    const observe = async (text: string) => {
      const stated = configuredLanguage ? undefined : detectLanguage(text);
      if (stated) await account.observeLanguage?.(stated).catch(() => undefined);
    };
    if (event.input.kind === 'text') await observe(event.input.text);
    const { forwardedMeetingText: attachment, ...message } = event;
    const importCommand = event.provider === 'telegram' && event.provenance === 'direct' && event.input.kind === 'text'
      && isForwardedMeetingRequest(event.input.text);
    const invite = importCommand && attachment?.length && attachment.length <= maxForwardedMeetingTextLength ? attachment : undefined;
    const request = invite ? { ...message, forwardedMeetingText: invite } : message;
    const actionEvent = workspaceEvent(account.subjectKey ? { ...request, subjectKey: account.subjectKey } : request, account.workspaceKey);
    if (event.input.kind === 'decision') {
      if (event.input.data === cancelQuestionData) return this.#cancelQuestion(actionEvent, account);
      const candidate = parseCandidateCallback(event.input.data);
      if (candidate) return this.#candidateDecision(candidate, actionEvent, account);
      return this.#decision(actionEvent, account);
    }
    if (event.provenance !== 'direct') return asReply(event.provider === 'telegram' && event.input.kind === 'text'
      ? messages.forwardedMeetingHelp : messages.forwarded);
    if (importCommand && !invite) return asReply(messages.forwardedMeetingHelp);
    if (event.input.kind === 'text' && /^\/(start|help)(?:@[\w_]+)?(?:\s|$)/u.test(event.input.text.trim())) {
      return asReply(messages.welcome(account.timezone));
    }
    if (event.input.kind === 'text' && !attachment && isCapabilitiesRequest(event.input.text)) {
      const copy = assistantCopy[account.language ?? 'en'];
      const offerGoogle = account.connections && !account.connections.google && event.provider === 'telegram';
      return { text: copy.capabilities(account.connections),
        ...(offerGoogle ? { buttons: [{ text: copy.connectButton, data: connectGoogleData }] } : {}) };
    }

    const existing = await this.journal.find(actionEvent);
    if (existing) return existing.taskCandidates ? this.#candidatePrompt(existing, account, event) : this.#run(existing, account);
    // A voice answer to the bot's own prompt answers that prompt, not a pending question or older chat.
    if (event.input.kind === 'voice' && event.promptReply) return this.#promptedVoice(actionEvent, account, loadVoice, context);

    const claimed = await this.clarifications?.claim(actionEvent);
    // Study plans go to the study planner before anything else reads the words (a «перестрой план» is not a task or a note).
    const studyPlan = account.studyPlan && !attachment && !account.directPlan && this.#privateTelegram(event) && event.channel === undefined
      && !claimed?.sameRequest ? account.studyPlan : undefined;
    if (studyPlan && event.input.kind === 'text') {
      const asked = claimed && claimed.input.kind === 'text' && (claimed.asked ?? claimed.question).startsWith(studyQuestionMarker)
        ? claimed.input.text : undefined;
      const routed = await studyPlan.route(event.input.text, asked !== undefined ? { studyRequest: asked } : claimed ? { other: true } : undefined);
      if (routed) {
        // A pending question about something else stays open for its own answer.
        if (claimed && asked === undefined) await this.clarifications?.release?.(actionEvent);
        return this.#runStudy(routed, studyPlan, actionEvent, account, messages);
      }
    }
    if (!attachment && !account.directPlan && this.#privateTelegram(event) && event.input.kind === 'text') {
      let content = event.input;
      let schedule = parseCalendarScheduleImport(content.text, event.receivedAt, account.timezone);
      // The request being clarified: the original message, not the last short answer.
      const origin = claimed?.origin ?? claimed;
      if (!schedule && !claimed?.sameRequest && !claimed?.forwardedMeetingText && origin?.input.kind === 'text') {
        const earlier = origin.input;
        const prior = parseCalendarScheduleImport(earlier.text, origin.receivedAt, account.timezone);
        const minutes = prior?.kind === 'ready' && prior.reminderUnclear ? reminderAnswer(content.text) : undefined;
        if (prior?.kind === 'ready' && minutes !== undefined) {
          content = earlier;
          schedule = { ...prior, reminderMinutes: minutes, reminderUnclear: false };
        } else if (prior?.kind === 'ready' && repeatsCalendarSchedule(content.text, earlier.text, prior.entries.length)) {
          content = earlier;
          schedule = prior;
        } else if (prior?.kind === 'invalid' && prior.reason === 'overlap' && !prior.line && affirmative.test(content.text.trim())) {
          // “Yes, keep both” answers the overlap question: read the list again with that acknowledgement.
          const acknowledged = parseCalendarScheduleImport(`${earlier.text}\nTwo events overlap.`, origin.receivedAt, account.timezone);
          if (acknowledged?.kind === 'ready') {
            content = earlier;
            schedule = { ...acknowledged, language: prior.language };
          }
        }
      }
      if (schedule) {
        if (!configuredLanguage) {
          account.language = schedule.language;
          messages = agentMessages(schedule.language);
        }
        const copy = assistantCopy[account.language ?? 'en'].schedule;
        if (schedule.kind === 'invalid') {
          const { reason, line } = schedule;
          const question = reason === 'overlap' ? line ? copy.clash(line) : copy.overlap
            : !line ? copy.rows : reason === 'rows' ? copy.row(line) : copy[reason](line);
          return this.#clarify(actionEvent, question, messages, claimed);
        }
        if (schedule.reminderUnclear) return this.#clarify(actionEvent, copy.reminderUnclear, messages, claimed);
        return this.#calendarSchedule(schedule, content, actionEvent, account);
      }
    }

    const moveTime = event.input.kind === 'text' && !invite && !account.directPlan && account.workspace.findExact
      ? parseGoogleMeetingFollowup(event.input.text) : null;
    const latestAction = moveTime && context ? (await this.journal.recent?.(actionEvent))?.[0] : undefined;
    const followup = moveTime && latestAction ? googleFollowupTarget(moveTime, latestAction,
      context?.conversation.findLast((turn) => turn.role === 'user'), event.receivedAt, account.timezone) : null;
    const directPlan: Plan | undefined = account.directPlan ?? (followup ? {
      kind: 'update', recordKind: 'meeting', title: followup.before.title, targetId: followup.before.id, scheduledAt: followup.scheduledAt,
    } : undefined);
    if (claimed?.sameRequest) return asReply(claimed.question);
    const pending = invite ? undefined : claimed;
    if (!invite && !account.directPlan && event.provider === 'telegram' && event.input.kind === 'text') {
      const taskReply = await this.#contextualTaskReply(event.input.text, actionEvent, account, messages, context?.conversation ?? [], pending);
      if (taskReply) return taskReply;
      const completion = await this.#taskCompletion(event.input.text, actionEvent, account, messages, context?.conversation ?? []);
      if (completion) return completion;
    }
    if (!invite && !directPlan && event.input.kind === 'text') {
      const cancellation = await this.#calendarCancellation(event.input.text, actionEvent, account, pending);
      if (cancellation) return cancellation;
      const series = await this.#directSeriesMove(event.input.text, actionEvent, account, messages, pending);
      if (series) return series;
    }
    if (moveTime && !followup) return this.#clarify(actionEvent, messages.meetingReferenceNeeded, messages, pending);
    const replace = !invite && !directPlan && event.input.kind === 'text' && account.workspace.findTaskReference
      ? taskReplacement(event.input.text) : null;
    if (replace) return this.#replaceTask(replace, actionEvent, account, messages, pending);
    const taskGroup = !invite && !directPlan && event.input.kind === 'text' && account.workspace.findExact
      ? parseRecentTaskGroup(event.input.text, event.receivedAt, account.timezone) : null;
    if (taskGroup) return this.#taskGroup(taskGroup, actionEvent, account, messages, context?.conversation ?? [], pending);
    const namedTasks = !invite && !directPlan && event.input.kind === 'text' && account.workspace.findExactTasks
      ? parseNamedTaskGroup(event.input.text, event.receivedAt, account.timezone) : null;
    if (namedTasks) return this.#namedTaskGroup(namedTasks, actionEvent, account, messages, pending);
    if (!invite && !directPlan && event.input.kind === 'text' && account.workspace.findGoogleTaskTargets) {
      const taskReply = await this.#googleTaskChange(event.input.text, actionEvent, account, messages, pending);
      if (taskReply) return taskReply;
    }
    const localNoteReply = async (text: string | undefined, cause: 'model-limit' | { error: unknown }) => {
      if (!text || !this.#privateTelegram(event) || invite || pending?.forwardedMeetingText) return null;
      const fallback = await account.readNotesWithoutModel?.(text, cause);
      if (fallback && context) context.privateReply = true;
      return fallback ?? null;
    };
    if (!directPlan && account.allowModel && !await account.allowModel()) {
      if (claimed) await this.clarifications?.release?.(actionEvent);
      const authored = event.input.kind === 'text' ? event.input.text : undefined;
      return await localNoteReply(authored, 'model-limit') ?? asReply(messages.rateLimited);
    }
    const content = await this.#content(event.input, loadVoice);
    const now = event.receivedAt;
    const input: PlannerInput = { content, timezone: account.timezone, now };
    const explicitAction = content.kind === 'text'
      ? mutationKinds.find((kind) => explicitMutationTitle(content.text, kind) !== null) : undefined;
    if (account.allowModel) input.allowFallback = account.allowModel;
    if (account.workspace.findExact) {
      input.exactLookup = true;
      input.compoundWrites = !invite;
    }
    if (account.prepareCreate) input.noteCapture = true;
    let heardText: string | undefined;
    if (context) {
      input.conversation = context.conversation;
    }
    input.reportTranscript = async (text) => {
      if (heardText !== undefined) return;
      heardText = text;
      await context?.reportTranscript(text);
      await observe(text);
      if (!configuredLanguage) {
        account.language = resolveReplyLanguage({ text, turns: context?.conversation, hint: event.languageHint });
        messages = agentMessages(account.language);
        input.replyLanguage = account.language;
      }
    };
    const memory = new Map<string, Entry>();
    if (followup) memory.set(followup.before.id, followup.before);
    if (account.workspace.searchMemory && !(explicitAction && account.workspace.findExact)) {
      input.searchMemory = async (search) => {
        await account.checkLease?.();
        if (account.isActive && !await account.isActive()) return [];
        const results = await account.workspace.searchMemory!(search);
        const bounded = results.slice(0, 40);
        for (const entry of bounded) {
          // The planner keeps the first copy of each source ID. Keep that note version for the freshness check.
          if (memory.has(entry.id) && savedNoteId(entry)) continue;
          if (memory.has(entry.id) || memory.size < 40) memory.set(entry.id, entry);
        }
        return bounded.filter((entry) => memory.has(entry.id)).map((entry) => savedNoteId(entry) ? memory.get(entry.id)! : entry);
      };
    }
    if (account.reportUsage) input.reportUsage = account.reportUsage;
    if (account.language) input.replyLanguage = account.language;
    const forwardedMeetingText = invite ?? (event.provider === 'telegram' ? pending?.forwardedMeetingText : undefined);
    if (forwardedMeetingText) input.forwardedMeetingText = forwardedMeetingText;
    if (pending) {
      // Re-plan the original request with every answer so far, not just the latest short reply.
      let earlier = await this.#content(pending.origin?.input ?? pending.input, loadVoice);
      if (earlier.kind === 'text' && pending.origin && pending.answers?.length) {
        earlier = { kind: 'text', text: [earlier.text, ...pending.answers].join('\n') };
      }
      input.earlierTurn = { content: earlier, question: pending.question, receivedAt: pending.origin?.receivedAt ?? pending.receivedAt };
    }
    const privateChat = event.provenance === 'direct' && event.senderId === event.chatId;
    if (account.userMemory && !directPlan && privateChat) {
      try {
        const facts = await account.userMemory.facts();
        // Suggestions only for a fresh private message that is not answering a question or importing an invite.
        const offers = !pending && !forwardedMeetingText && !explicitAction;
        if (facts.length || offers) input.userMemory = { facts, offers };
      } catch (error) {
        if (error instanceof JobLeaseLostError) throw error;
        // The request still works without background facts if memory cannot be read.
      }
    }
    // Research is offered only for a fresh direct message in a private Telegram chat.
    if (account.research && !directPlan && privateChat && event.provider === 'telegram' && !pending && !forwardedMeetingText && !explicitAction) {
      input.research = true;
    }
    // A phone call is offered only for a fresh private Telegram message, never for an utterance inside a call.
    if (account.voiceCall && !directPlan && privateChat && event.provider === 'telegram' && event.channel !== 'voice' && !pending
      && !forwardedMeetingText && !explicitAction) {
      input.voiceCall = true;
    }
    // A study plan is offered only for a fresh private Telegram message (typed or spoken), never inside a call or a linked channel.
    if (account.studyPlan && !directPlan && privateChat && event.provider === 'telegram' && event.channel === undefined && !pending
      && !forwardedMeetingText && !explicitAction) {
      input.studyPlan = true;
    }
    // The emergency intent is offered for any fresh direct Telegram message, text or voice: it is a safety net, not an action.
    if (account.emergency && !directPlan && event.provider === 'telegram' && event.provenance === 'direct') input.emergency = true;
    const spokenMemory = async () => {
      if (!heardText || content.kind !== 'audio' || directPlan || forwardedMeetingText || !privateChat || !account.userMemory) return null;
      const reply = await account.userMemory.spoken(heardText, configuredLanguage ?? messageLanguage(heardText));
      if (!reply) return null;
      if (context) context.skipConversation = true;
      if (claimed) await this.clarifications?.release?.(actionEvent);
      return reply;
    };
    const spokenOneOff = async () => {
      if (!heardText || content.kind !== 'audio' || directPlan || forwardedMeetingText || !this.#privateTelegram(event)) return null;
      const reminder = await account.remindOnce?.(heardText);
      if (!reminder) return null;
      if (context) context.skipConversation = true;
      if (claimed) await this.clarifications?.release?.(actionEvent);
      return reminder;
    };
    const spokenCalendarOptions = async () => {
      if (!heardText || content.kind !== 'audio' || directPlan || forwardedMeetingText || !this.#privateTelegram(event)) return null;
      const options = await account.readCalendarOptions?.(heardText);
      if (!options) return null;
      if (context) context.privateReply = true;
      if (claimed) await this.clarifications?.release?.(actionEvent);
      return options;
    };
    let plan: Plan;
    try {
      plan = directPlan ?? await this.planner.plan(input);
    } catch (error) {
      const remembered = await spokenMemory();
      if (remembered) return remembered;
      const reminder = await spokenOneOff();
      if (reminder) return reminder;
      const options = await spokenCalendarOptions();
      if (options) return options;
      const fallback = await localNoteReply(content.kind === 'text' ? content.text : heardText, { error });
      if (!fallback) throw error;
      if (claimed) await this.clarifications?.release?.(actionEvent);
      return fallback;
    }
    // Silence, noise or music: say so and do nothing. A pending question stays open for a real answer.
    if (plan.kind === 'no-speech' || (content.kind === 'audio' && heardText !== undefined && isSilentTranscript(heardText))) {
      if (context) context.skipConversation = true;
      if (claimed) await this.clarifications?.release?.(actionEvent);
      return asReply(agentMessages(configuredLanguage ?? event.languageHint).noSpeech);
    }
    const remembered = await spokenMemory();
    if (remembered) return remembered;
    const reminder = await spokenOneOff();
    if (reminder) return reminder;
    if (plan.kind === 'study-plan') {
      // Only a preview: nothing reaches the calendar until the owner presses the button bound to them.
      if (!account.studyPlan || !input.studyPlan) return this.#clarify(actionEvent, messages.instructionNeeded, messages, pending);
      if (account.isActive && !await account.isActive()) return asReply(messages.inactive);
      if (claimed) await this.clarifications?.release?.(actionEvent);
      return this.#runStudy(studyRequestFromPlan(plan, content.kind === 'text' ? content.text : heardText), account.studyPlan, actionEvent,
        account, messages);
    }
    if (this.#privateTelegram(event) && !forwardedMeetingText && !directPlan && content.kind === 'audio' && heardText) {
      const reminder = await account.remindAboutTask?.(heardText);
      if (reminder) return reminder;
      const options = await spokenCalendarOptions();
      if (options) return options;
    }
    if (explicitAction && plan.kind !== explicitAction && plan.kind !== 'clarify' && plan.kind !== 'compound') {
      return this.#clarify(actionEvent, messages.instructionNeeded, messages, pending);
    }
    if (forwardedMeetingText) {
      if (plan.kind !== 'create' || plan.entry.kind !== 'meeting') {
        return this.#clarify(actionEvent, messages.forwardedMeetingClarify, messages, pending);
      }
      const { title, scheduledAt, timeEvidence } = plan.entry;
      plan = { kind: 'create', entry: { kind: 'meeting', title, scheduledAt, body: null,
        ...(timeEvidence ? { timeEvidence } : {}) } };
    }
    const authoredText = content.kind === 'text' ? content.text : heardText;
    if (!forwardedMeetingText && !directPlan && content.kind === 'audio' && heardText) {
      const cancellation = await this.#calendarCancellation(heardText, actionEvent, account, pending);
      if (cancellation) return cancellation;
      const series = await this.#directSeriesMove(heardText, actionEvent, account, messages, pending);
      if (series) return series;
    }
    if (!forwardedMeetingText && !directPlan && content.kind === 'audio' && heardText && account.workspace.findGoogleTaskTargets) {
      if (event.provider === 'telegram') {
        const listReply = await account.readGoogleTaskList?.(heardText);
        if (listReply) return listReply;
        const contextual = await this.#contextualTaskReply(heardText, actionEvent, account, messages, context?.conversation ?? [], pending);
        if (contextual) return contextual;
        const completion = await this.#taskCompletion(heardText, actionEvent, account, messages, context?.conversation ?? []);
        if (completion) return completion;
      }
      const taskReply = await this.#googleTaskChange(heardText, actionEvent, account, messages, pending);
      if (taskReply) return taskReply;
    }
    if (plan.kind === 'clarify') return this.#clarify(actionEvent, plan.question, messages, pending);
    if (plan.kind === 'query' && authoredText && changeRequest.test(authoredText.trim().normalize('NFKC'))) {
      return this.#clarify(actionEvent, messages.instructionNeeded, messages, pending);
    }
    if (plan.kind === 'memory-offer') {
      // Nothing is stored here: the owner gets a button and decides.
      if (!account.userMemory || !input.userMemory?.offers) return this.#clarify(actionEvent, messages.instructionNeeded, messages, pending);
      if (account.isActive && !await account.isActive()) return asReply(messages.inactive);
      return account.userMemory.offer({ text: plan.fact, kind: plan.factKind }, account.language ?? messageLanguage(plan.fact));
    }
    if (plan.kind === 'emergency') {
      if (!account.emergency || !input.emergency) return this.#clarify(actionEvent, messages.instructionNeeded, messages, pending);
      if (context) context.skipConversation = true;
      if (claimed) await this.clarifications?.release?.(actionEvent);
      const authored = content.kind === 'text' ? content.text : heardText;
      return account.emergency(plan.category, account.language ?? messageLanguage(authored ?? ''));
    }
    if (plan.kind === 'research') {
      // Answer-only: validated against the author's own words, never an action, and never offered without the account hook.
      const authored = content.kind === 'text' ? content.text : heardText;
      const checked = account.research && input.research ? validateResearchPlan(plan, authored) : null;
      if (!account.research || !checked) return this.#clarify(actionEvent, messages.instructionNeeded, messages, pending);
      if (account.isActive && !await account.isActive()) return asReply(messages.inactive);
      if (context && checked.mode === 'brief') context.privateReply = true;
      return account.research.run(checked, { language: account.language ?? messageLanguage(authored ?? ''), timezone: account.timezone, now: event.receivedAt });
    }
    if (plan.kind === 'voice-call') {
      // Only a proposal: the voice agent checks the number and the goal against this message and asks for a button.
      if (!account.voiceCall || !input.voiceCall) return this.#clarify(actionEvent, messages.instructionNeeded, messages, pending);
      if (account.isActive && !await account.isActive()) return asReply(messages.inactive);
      const authored = content.kind === 'text' ? content.text : heardText;
      return account.voiceCall.run(plan, { ...(content.kind === 'text' ? { authored: content.text } : {}), audio: content.kind === 'audio',
        language: account.language ?? messageLanguage(authored ?? '') });
    }
    // Several new records quoted from the request being clarified (for example a pasted list and then “8 am to 10 am”) are a batch:
    // each create is still checked against its own quoted day and clock, then previewed for one confirmation.
    if (plan.kind === 'compound' && plan.steps.every(({ operation }) => operation.kind === 'create')
      && !(input.compoundWrites && authoredText && supportsCompound(plan.steps, authoredText))) {
      const earlier = input.earlierTurn?.content.kind === 'text' ? input.earlierTurn.content.text : '';
      const grounded = plan.steps.every(({ quote, operation }) => {
        const { entry } = operation as Extract<SingleWritePlan, { kind: 'create' }>;
        return (Boolean(authoredText?.includes(quote)) || earlier.includes(quote)) && (entry.kind !== 'meeting'
          || matchesExplicitDestinationDay(quote, entry.scheduledAt!, input.earlierTurn?.receivedAt ?? now, account.timezone));
      });
      if (grounded) plan = { kind: 'batch', entries: plan.steps.map(({ operation }) => (operation as Extract<SingleWritePlan, { kind: 'create' }>).entry) };
    }
    if (plan.kind === 'compound') {
      if (!input.compoundWrites || !authoredText || !supportsCompound(plan.steps, authoredText)) {
        return this.#clarify(actionEvent, messages.compoundNeeded, messages, pending);
      }
      return this.#compound(plan, actionEvent, account, messages, pending);
    }
    if (input.compoundWrites && !account.directPlan && authoredText && isMixedScheduleRequest(authoredText)
      && (plan.kind !== 'batch' || !supportsCreateBatch(plan, authoredText))) {
      return this.#clarify(actionEvent, messages.compoundNeeded, messages, pending);
    }
    // A transcribed task replacement takes the same private route as a typed request.
    const spokenReplacement = content.kind === 'audio' && heardText && account.workspace.findTaskReference
      ? taskReplacement(heardText) : null;
    if (spokenReplacement) return this.#replaceTask(spokenReplacement, actionEvent, account, messages, pending);
    if (plan.kind === 'answer') {
      if (account.isActive && !await account.isActive()) return asReply(messages.inactive);
      const sources = [...new Set(plan.sourceIds)].map((id) => memory.get(id));
      if (sources.some((entry) => !entry)) return this.#clarify(actionEvent, messages.noRecords, messages, pending);
      const notes = sources.filter((entry): entry is Entry => Boolean(entry && savedNoteId(entry)));
      if (notes.length) {
        await account.checkLease?.();
        const current = await Promise.all(notes.map((note) => account.workspace.get('note', note.id)));
        await account.checkLease?.();
        if (account.isActive && !await account.isActive()) return asReply(messages.inactive);
        if (notes.some((note, index) => {
          const latest = current[index];
          return !note.lastEditedAt || latest?.id !== note.id || latest.kind !== 'note'
            || latest.status !== 'open' || latest.lastEditedAt !== note.lastEditedAt;
        })) return asReply({
          en: 'A source note changed or is unavailable. Ask again to check the current version.',
          ru: 'Заметка изменилась или сейчас недоступна. Повтори вопрос, чтобы проверить актуальную версию.',
          kk: 'Дереккөз жазбасы өзгерген немесе қолжетімсіз. Ағымдағы нұсқасын тексеру үшін сұрағыңды қайта жібер.',
        }[account.language ?? 'en']);
        if (context) context.privateReply = true;
      }
      const citations = sources.flatMap<{ text: string; id?: string }>((entry) => {
        if (!entry) return [];
        const id = savedNoteId(entry);
        return id ? [{ text: `${tap('note_show', id)}`, id }] : entry.url ? [{ text: entry.url }] : [];
      }).slice(0, 3);
      const label = { ru: 'Источник', kk: 'Дереккөз', en: 'Source' }[account.language ?? 'en'];
      const telegram = event.provider === 'telegram';
      const buttons = telegram ? citations.flatMap(({ id }, index) => id
        ? [{ text: `${label} · ${index + 1}`, data: `n:s:${id}` }] : []) : [];
      // Telegram opens a source note with its button, so only other channels need the typed /note_show line.
      const shown = citations.flatMap((citation, index) => telegram && citation.id ? [] : [{ ...citation, index }]);
      const heading = shown.some(({ id }) => id) ? `\n${label}\n` : '';
      // Telegram shows a source URL as a tappable label instead of the raw address.
      const sourceLines = shown.map(({ text, id, index }) => telegram && !id && safeReplyUrl(text)
        ? { text: `${label} · ${index + 1}`, url: safeReplyUrl(text) } : { text, url: undefined });
      const head = shown.length ? `${plan.text}\n${heading}` : plan.text;
      const links: ReplyLink[] = [];
      let offset = head.length;
      for (const { text, url } of sourceLines) {
        if (url) links.push({ offset, length: text.length, url });
        offset += text.length + 1;
      }
      return {
        text: shown.length ? `${head}${sourceLines.map(({ text }) => text).join('\n')}` : plan.text,
        ...(buttons.length ? { buttons } : {}),
        ...(links.length ? { links } : {}),
      };
    }
    if (plan.kind === 'notification-preference') {
      if (!account.proposeNotification) return asReply(messages.notificationUnsupported);
      const preference = notificationPreferenceSchema.safeParse(plan.preference);
      if (!preference.success) return asReply(messages.instructionNeeded);
      if (!account.isActive || !await account.isActive()) return asReply(messages.inactive);
      return account.proposeNotification(preference.data);
    }
    if (plan.kind === 'query') {
      let entries: Entry[];
      try {
        entries = await account.workspace.query(plan.query);
      } catch (error) {
        if (error instanceof NotionWorkspaceError && error.code === 'conflict' && plan.query.query === 'last-meeting') {
          return this.#clarify(actionEvent, messages.ambiguousContactQuery, messages, pending);
        }
        throw error;
      }
      const copy = assistantCopy[account.language ?? 'en'];
      // A schedule question without Google says so plainly and offers to connect, instead of reporting an empty Notion.
      const googleMissing = Boolean(account.connections && !account.connections.google) && plan.query.query !== 'last-meeting';
      const buttons = googleMissing && event.provider === 'telegram' ? [{ text: copy.connectButton, data: connectGoogleData }] : undefined;
      if (!entries.length) {
        const empty = googleMissing ? copy.agendaNoGoogle : plan.query.query === 'agenda' ? copy.agendaEmpty
          : plan.query.query === 'overdue' ? copy.overdueEmpty : copy.lastMeetingEmpty;
        return { text: empty, ...(buttons ? { buttons } : {}) };
      }
      // One line per real item: a Google task and its same-titled timed record (a work block, say) are one line.
      const shown = plan.query.query === 'last-meeting' ? entries.slice(0, 10) : mergeAgendaDuplicates(entries, account.timezone).slice(0, 10);
      const lines = shown.map((entry) => `• ${describe(entry, account.timezone, messages.locale)}`);
      // The listed Google tasks become the referents of a short follow-up such as «отметь их сделанными». The worker
      // records them only after Telegram accepts this reply, so an undelivered list can never be selected. A live call
      // speaks its answer instead of sending this message, so it keeps the ordinary chat history.
      const taskList = this.#privateTelegram(event) && event.channel !== 'voice' ? shown.map((entry) => entry.status === 'open' && entry.kind === 'task'
        && entry.storageLabel === 'Google Tasks' && entry.id.startsWith('gtask:') && entry.id.length <= 3200
        && entry.lastEditedAt && entry.lastEditedAt.length <= 1024 ? { id: entry.id, etag: entry.lastEditedAt } : null) : [];
      return { text: [...lines, ...(googleMissing ? ['', copy.agendaNotionOnly] : [])].join('\n'), ...(buttons ? { buttons } : {}),
        ...(taskList.some(Boolean) ? { taskList } : {}) };
    }

    if (input.searchMemory && !account.workspace.findExact && (plan.kind === 'update' || plan.kind === 'edit' || plan.kind === 'cancel' || plan.kind === 'complete')
      && !plan.targetId) return this.#clarify(actionEvent, messages.recordMissing(plan.title), messages, pending);
    if (plan.kind === 'create' || plan.kind === 'batch') {
      const entries = plan.kind === 'create' ? [plan.entry] : plan.entries;
      const earlierText = input.earlierTurn?.content.kind === 'text' ? input.earlierTurn.content.text
        : input.earlierTurn ? input.conversation?.find((turn) => turn.role === 'user'
          && Date.parse(turn.receivedAt) === Date.parse(input.earlierTurn!.receivedAt))?.text : undefined;
      // A follow-up keeps the clock of the author's unfinished request, never of one that was already written.
      const lastWriteRequestAt = entries.some((entry) => entry.timeEvidence?.source === 'continued')
        ? await this.#lastWriteRequestAt(actionEvent) : undefined;
      const unsupported = entries.find((entry) => entry.kind === 'meeting' && !hasSupportedMeetingTime({
        scheduledAt: entry.scheduledAt, evidence: entry.timeEvidence, timezone: account.timezone, now,
        currentText: content.kind === 'text' ? content.text : heardText,
        earlierText, earlierReceivedAt: input.earlierTurn?.receivedAt,
        conversation: input.conversation?.slice(-12), forwardedText: forwardedMeetingText,
        // In a list, a short answer may give one row's time while the other rows keep the times written earlier.
        allowDifferentCurrentClock: entries.length > 1, lastWriteRequestAt,
      }));
      if (unsupported) return this.#clarify(actionEvent, messages.meetingTimeNeeded(unsupported.title), messages, pending);
    }
    const mutations = await this.#mutations(plan, account, now, memory, authoredText,
      followup?.before);
    if (typeof mutations === 'string') return asReply(mutations);
    if (!Array.isArray(mutations)) return this.#clarify(actionEvent, mutations.question, messages, pending);
    // The planner may only propose a completion: it is written at once only for an open task the author named exactly.
    let confirmCompletion = false;
    if (plan.kind === 'complete') {
      const checked = await this.#checkPlannedCompletion(mutations, authoredText, actionEvent, account, messages,
        context?.conversation ?? [], pending);
      if (checked === 'confirm') confirmCompletion = true;
      else if (checked) return checked;
    }
    if (account.prepareCreate) {
      for (const mutation of mutations) {
        if (mutation.kind === 'create') {
          const prepared = await account.prepareCreate(mutation.input, { content, transcript: heardText, receivedAt: now,
            single: plan.kind === 'create' });
          if ('question' in prepared) return this.#clarify(actionEvent, prepared.question, messages, pending);
          mutation.input = prepared;
        }
      }
    }
    return this.#acceptMutations(actionEvent, account, mutations, plan.kind === 'batch' ? 'create' : plan.kind === 'edit' ? 'update' : plan.kind,
      plan.kind === 'batch' || confirmCompletion || mutations.some((item) => item.kind === 'change' && Boolean(item.before.recurring)));
  }

  async #acceptMutations(event: ChannelEvent, account: AgentAccount, mutations: Mutation[],
    operation: Parameters<typeof decideWrite>[0]['operation'], forceConfirmation = false,
    noteWork?: NonNullable<ActionData['noteWork']>, calendarSchedule?: ActionData['calendarSchedule'],
    extras?: Pick<ActionData, 'reminders' | 'notices'>): Promise<AgentReply> {
    const decision = decideWrite({
      subscriptionActive: true, senderAuthorized: true, origin: event.provenance, intent: 'clear-user-command',
      validatedFieldsAndTarget: true, recordCount: mutations.length, operation,
    });
    if (decision !== 'execute' && decision !== 'confirm') return asReply(agentMessages(account.language).instructionNeeded);
    const action = await this.journal.prepare(event, {
      approval: decision === 'confirm' || forceConfirmation || account.requireApproval ? 'pending' : 'accepted',
      confirmBy: this.clock() + 10 * 60_000,
      ...(account.language ? { replyLanguage: account.language } : {}),
      ...(noteWork ? { noteWork } : {}),
      ...(calendarSchedule ? { calendarSchedule } : {}),
      ...(extras?.reminders ? { reminders: extras.reminders } : {}),
      ...(extras?.notices?.length ? { notices: extras.notices } : {}),
      ...(account.workspace.findExact || account.onWorkflowApplied ? { requestReceivedAt: event.receivedAt } : {}),
      mutations,
      results: mutations.map(() => ({ stage: 'prepared' })),
    });
    return this.#run(action, account);
  }

  async #calendarSchedule(schedule: Extract<ScheduleImport, { kind: 'ready' }>,
    content: Extract<PlannerInput['content'], { kind: 'text' }>, event: ChannelEvent, account: AgentAccount): Promise<AgentReply> {
    const language = account.language ?? 'en';
    const copy = assistantCopy[language];
    const connect = { text: copy.schedule.connect,
      ...(event.provider === 'telegram' ? { buttons: [{ text: copy.connectButton, data: connectGoogleData }] } : {}) };
    const extras = {
      ...(schedule.reminderMinutes && account.scheduleReminder ? { reminders: { minutesBefore: schedule.reminderMinutes, timezone: account.timezone } } : {}),
      notices: schedule.weekdayMismatches.length ? [copy.schedule.weekday(schedule.weekdayMismatches)] : [],
    };
    if (!account.prepareCreate) return connect;
    const overlap = calendarOverlapNotice(language, schedule.reschedulePending);
    const google = Boolean(account.workspace.checkMeetingTime && account.workspace.verifyCalendarScheduleCreate);
    const mutations: Mutation[] = [];
    for (const { title, start, durationMinutes, overlaps } of schedule.entries) {
      const body = overlaps ? overlap : null;
      const prepared = await account.prepareCreate(google
        ? { kind: 'meeting', title, scheduledAt: start, body, durationMinutes, privateEvent: true, calendarSchedule: true }
        : { kind: 'meeting', title, scheduledAt: start, body, durationMinutes },
      { content, receivedAt: event.receivedAt, single: false });
      if ('question' in prepared) return this.#clarify(event, prepared.question, agentMessages(language));
      if (google && !prepared.destination?.startsWith('google:')) return connect;
      mutations.push({ kind: 'create', input: prepared });
    }
    if (!google) {
      // Without Google the list can still go to a connected Notion: the same validated creates, one confirmation.
      if (!account.connections?.notion || mutations.some((item) => item.kind === 'create' && item.input.destination?.startsWith('google:'))) {
        return connect;
      }
      extras.notices.unshift(copy.schedule.notion);
      return this.#acceptMutations(event, account, mutations, 'create', true, undefined, undefined, extras);
    }
    return this.#acceptMutations(event, account, mutations, 'create', true, undefined,
      { timezone: account.timezone, overlapAcknowledged: schedule.acknowledgedOverlap, reschedulePending: schedule.reschedulePending }, extras);
  }

  async #calendarCancellation(text: string, event: ChannelEvent, account: AgentAccount,
    pending?: PendingQuestion | null): Promise<AgentReply | null> {
    const workspace = account.workspace;
    if (!this.#privateTelegram(event)) return null;
    const now = event.receivedAt;
    const timezone = account.timezone;
    const occurrence = parseCalendarOccurrenceCancellation(text, now, timezone, event.input.kind === 'voice');
    if (occurrence) {
      return occurrence === 'unclear' ? asReply(agentMessages(account.language).occurrenceCancelScope)
        : this.#previewOccurrenceCancellation(occurrence, event, account);
    }
    if (!workspace.findGoogleMeetingsForCancellation) return null;
    const direct = parseCalendarCancellation(text, now, timezone);
    const earlierText = pending?.input.kind === 'text' ? pending.input.text : undefined;
    const previous = earlierText ? parseCalendarCancellation(earlierText, now, timezone) : null;
    const followup = !direct && previous && previous !== 'unclear' ? previous : null;
    const source = followup ? earlierText! : text;
    const language = followup ? messageLanguage(source) : account.language ?? 'en';
    const messages = calendarCancellationMessages[language];
    let selectedTitle = followup ? pending?.calendarCancellationTitle : undefined;
    const clarify = async (question: string, savedSource = source) => {
      await this.clarifications?.save({ ...event, input: { kind: 'text', text: savedSource } }, question,
        selectedTitle ? { calendarCancellationTitle: selectedTitle } : undefined);
      return asReply(question);
    };
    if (direct === 'unclear') return clarify(messages.scope);
    const request = direct || followup;
    if (!request) return null;
    const names = direct && previous && previous !== 'unclear' && previous.excludeWeekly
      ? [...calendarTitleWords(previous.title)].filter((word) => !['daily', 'weekly', 'meeting'].includes(word)) : [];
    const revised = names.length ? calendarTitleWords(request.title) : undefined;
    const sameGroupException = revised && !revised.has('weekly') && names.every((word) => revised.has(word));
    const excludeWeekly = request.excludeWeekly || sameGroupException === true;
    const repeatWithException = excludeWeekly && !request.excludeWeekly;
    const savedSource = repeatWithException ? `${source.replace(/[.!]+$/u, '')}, keep weekly meetings` : source;
    const followupDays = !direct ? calendarCancellationDays(text, now, timezone) : null;
    const showTitles = !direct && asksForCalendarTitles(text);
    const title = text.trim().replace(/^«(.+)»$|^"(.+)"$/u, '$1$2').trim();
    const isTitle = !direct && !followupDays && !showTitles && title.length <= 180
      && /^[\p{L}\p{N}][\p{L}\p{N}\p{M} .’'·()_-]+$/u.test(title)
      && !/^(?:add|cancel|create|find|move|remove|show|добавь|запиши|найди|отмени|перенеси|покажи|создай|удали|убери)\s/iu.test(title);
    if (!direct && !followupDays && !showTitles && !isTitle) return null;
    if (followupDays === 'invalid') return clarify(messages.dates);
    const scoped = followupDays || request.days;
    const days = scoped ?? calendarCancellationWindow(now, timezone);
    let candidates: { entries: Entry[]; blocked: Entry[] };
    try {
      await account.checkLease?.();
      candidates = await workspace.findGoogleMeetingsForCancellation({ ...days, title: request.title, excludeWeekly });
    } catch (error) {
      if (error instanceof NotionWorkspaceError && error.code === 'conflict') return clarify(messages.incomplete);
      throw error;
    }
    if (account.isActive && !await account.isActive()) return asReply(agentMessages(account.language).inactive);
    const isUpcoming = (entry: Entry) => entry.scheduledAt !== null && (!entry.scheduledAt.includes('T') || Date.parse(entry.scheduledAt) >= Date.parse(now));
    const matchTitle = (entry: Entry, value: string) => normalizeName(entry.title) === normalizeName(value);
    if (isTitle) {
      if (![...candidates.entries, ...candidates.blocked].some((entry) => isUpcoming(entry) && matchTitle(entry, title))) {
        const words = calendarTitleWords(title);
        const related = [...calendarTitleWords(request.title)].some((word) => !['daily', 'weekly', 'meeting'].includes(word) && words.has(word));
        return related ? clarify(messages.titleOutsideScope, savedSource) : null;
      }
      selectedTitle = title;
    }
    const eligible = candidates.entries.filter((entry) => isUpcoming(entry) && (!selectedTitle || matchTitle(entry, selectedTitle)));
    const blocked = candidates.blocked.filter((entry) => isUpcoming(entry) && (!selectedTitle || matchTitle(entry, selectedTitle)));
    const matched = [...eligible, ...blocked].sort((a, b) => a.scheduledAt!.localeCompare(b.scheduledAt!));
    const locale = agentMessages(language).locale;
    const list = (entries: Entry[]) => entries.slice(0, 4).map((entry) => `• ${describe(entry, timezone, locale)}`).join('\n');
    if (!matched.length) return clarify(messages.missing(days.firstDay, days.lastDay), savedSource);
    const protectedList = blocked.length ? `${messages.protected}\n${list(blocked)}` : '';
    if (!scoped || showTitles || isTitle) {
      return clarify([`${messages.found}\n${list(matched)}`, eligible.length || showTitles ? messages.dates : '',
        protectedList].filter(Boolean).join('\n\n'), savedSource);
    }
    if (!eligible.length) return asReply(protectedList);
    if (eligible.length > maxCompoundOperations) return clarify(messages.tooMany);
    const preview = await this.#acceptMutations(event, account, eligible.map((before) => ({ kind: 'change', before,
      changes: { status: 'cancelled' } })), 'cancel');
    return protectedList && preview.buttons?.length ? { ...preview, text: `${preview.text}\n\n${protectedList}` } : preview;
  }

  async #previewOccurrenceCancellation(selection: { title: string; localDay: string; lastDay?: string },
    event: ChannelEvent, account: AgentAccount): Promise<AgentReply> {
    const messages = agentMessages(account.language);
    const backend = account.workspace.recurringOccurrenceCancellation;
    if (!backend) return asReply(messages.occurrenceCancelUnavailable);
    await account.checkLease?.();
    let matches: Entry[];
    try { matches = await backend.find(selection.title, selection.localDay, selection.lastDay); }
    catch (error) {
      if (error instanceof JobLeaseLostError) throw error;
      return asReply(messages.occurrenceCancelUnavailable);
    }
    await account.checkLease?.();
    const lastDay = selection.lastDay ?? selection.localDay;
    const localDay = (entry: Entry) => localDate(entry.scheduledAt!, account.timezone);
    if (matches.some((entry) => entry.kind !== 'meeting' || entry.storageLabel !== 'Google Calendar' || entry.status !== 'open'
      || !entry.scheduledAt || !Number.isFinite(Date.parse(entry.scheduledAt))
      || normalizeName(entry.title) !== normalizeName(selection.title)
      || localDay(entry) < selection.localDay || localDay(entry) > lastDay)) return asReply(messages.occurrenceCancelUnavailable);
    const targets = selection.lastDay ? matches.filter((entry) => entry.recurring) : matches;
    if (!targets.length) return asReply(messages.occurrenceCancelMissing);
    if (!selection.lastDay && targets.length !== 1) return asReply(messages.occurrenceCancelAmbiguous);
    if (selection.lastDay) {
      const days = new Set(targets.map(localDay));
      if (new Set(targets.map(({ recurring }) => recurring!.seriesId)).size !== 1
        || new Set(targets.map(({ id }) => id)).size !== targets.length
        || matches.some((entry) => !entry.recurring && days.has(localDay(entry)))) return asReply(messages.occurrenceRangeAmbiguous);
    }
    if (targets.length > maxCompoundOperations) return asReply(messages.occurrenceCancelTooMany);
    const start = (entry: Entry) => Date.parse(entry.scheduledAt!);
    targets.sort((a, b) => start(a) - start(b) || a.id.localeCompare(b.id));
    const mutations: Mutation[] = [];
    for (const before of targets) {
      if (before.series || !before.recurring?.originalStart.includes('T') || !before.scheduledAt?.includes('T') || !before.lastEditedAt
        || !(start(before) > Math.max(Date.parse(event.receivedAt), this.clock()))) return asReply(messages.occurrenceCancelUnavailable);
      let occurrenceFingerprint: string | undefined;
      if (targets.length > 1 && backend.reviewVersion) {
        const reviewed = await this.#reviewOccurrenceVersion(backend, before);
        if (!reviewed || reviewed.etag !== before.lastEditedAt) return asReply(messages.occurrenceCancelUnavailable);
        occurrenceFingerprint = reviewed.fingerprint;
      } else if (await this.#inspectOccurrenceCancellation(backend, before) !== 'eligible') {
        return asReply(messages.occurrenceCancelUnavailable);
      }
      mutations.push({ kind: 'change', before, changes: { status: 'cancelled' }, ...(occurrenceFingerprint ? { occurrenceFingerprint } : {}) });
      await account.checkLease?.();
    }
    if (account.isActive && !await account.isActive()) return asReply(messages.inactive);
    return this.#acceptMutations(event, account, mutations, 'cancel');
  }

  async #contextualTaskReply(text: string, event: ChannelEvent, account: AgentAccount, messages: AgentMessages,
    conversation: readonly ConversationTurn[], pending?: PendingQuestion | null): Promise<AgentReply | null> {
    if (!this.#privateTelegram(event) || !account.workspace.findGoogleTaskTargets) return null;
    const command = contextualTaskRequest(text, event.receivedAt, account.timezone);
    const shown = recentTaskList(conversation, event.receivedAt);
    const previous = conversation.at(-1);
    // A reply that asks about the list keeps it selectable for the corrected request.
    const keepList = (reply: string): AgentReply => {
      const shownAt = new Date(previous!.receivedAt).toISOString();
      return { text: reply, taskList: shown!.map((item) => item && { ...item, shownAt: item.shownAt ?? shownAt }) };
    };
    if (!command) {
      // With every open task available, a task named in the author's words is resolved by #taskCompletion.
      if (account.workspace.listOpenTasks) return null;
      const reference = shown ? contextualNamedCompletion(text) : null;
      return reference ? this.#visibleNamedCompletion(reference, shown!, event, account, messages, keepList) : null;
    }
    if (typeof command.position === 'object' || command.position === 'all' || command.position === 'both') {
      return this.#visibleTaskGroup(command, shown, event, account, messages, keepList, pending);
    }
    const position = command.position === 'only' ? (shown?.length === 1 ? 1 : 0) : command.position;
    let ref = shown?.[position - 1];
    let taskContext = Boolean(shown || previous?.text === '[Task list reply]');
    if (!taskContext && (command.position === 'only' || command.position === 1) && previous?.role === 'assistant') {
      const latest = (await this.journal.recent?.(event))?.[0];
      const previousAction = justChangedGoogleTask(previous, latest, event.receivedAt);
      taskContext = Boolean(previousAction);
      ref = previousAction?.task;
    }
    if (!taskContext && !command.explicit) return null;
    const { question, choose } = visibleTaskCopy[account.language ?? 'en'];
    if (!ref && command.position === 'only' && shown && shown.length > 1 && shown.some(Boolean)) return keepList(choose);
    if (!ref || (command.kind === 'move' && !command.day)) return this.#clarify(event, question, messages, pending);
    await account.checkLease?.();
    const before = await account.workspace.get('task', ref.id);
    if (!before || before.kind !== 'task' || before.id !== ref.id || before.storageLabel !== 'Google Tasks'
      || before.status !== 'open' || !before.lastEditedAt || (command.kind !== 'due' && before.lastEditedAt !== ref.etag)) {
      return this.#clarify(event, question, messages, pending);
    }
    if (account.isActive && !await account.isActive()) return asReply(messages.inactive);
    if (command.kind === 'due') {
      const noDeadline = { en: 'No due day set.', ru: 'Срок не указан.', kk: 'Мерзімі көрсетілмеген.' }[account.language ?? 'en'];
      const title = before.title.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 120);
      return { text: [describe({ ...before, title }, account.timezone, messages.locale), 'Google Tasks',
        ...(before.scheduledAt ? [] : [noDeadline])].join(' · '),
        taskList: [{ id: before.id, etag: before.lastEditedAt }] };
    }
    if (command.kind === 'move' && equalTime(before.scheduledAt, command.day)) return asReply(messages.timeUnchanged);
    // «Отметь её выполненной», “mark it done” right after a list of exactly one task completes that task at once, with
    // undo, like a completion by its exact title. A line number, a task changed just before and a move keep their preview.
    return this.#acceptMutations(event, account, [{
      kind: 'change', before, changes: command.kind === 'complete' ? { status: 'done' } : { scheduledAt: command.day },
    }], command.kind === 'complete' ? 'complete' : 'update', command.kind !== 'complete' || command.position !== 'only' || !shown);
  }

  /**
   * «Отметь их сделанными», “mark 1 and 3 done”, «перенеси обе на пятницу»: several lines of the task list just shown.
   * Every target is a delivered Google task reread at the version the author saw. One task is completed at once, with
   * undo; several tasks, like any multi-record write (write-policy.ts), and every move get one preview to confirm.
   */
  async #visibleTaskGroup(command: ContextualTaskRequest, shown: TaskListContext | undefined, event: ChannelEvent,
    account: AgentAccount, messages: AgentMessages, keepList: (reply: string) => AgentReply,
    pending?: PendingQuestion | null): Promise<AgentReply | null> {
    if (command.kind === 'due') return null;
    const copy = visibleTaskCopy[account.language ?? 'en'];
    // Without a list on screen «их» has no referent: ask rather than list or guess. A quantifier such as «все» may
    // still mean a group created just before, so it goes to that handler.
    if (!shown) return command.explicit && command.kind === 'complete' ? this.#clarify(event, copy.which, messages, pending) : null;
    if (command.position === 'both' && shown.length !== 2) return keepList(copy.pick);
    const refs = typeof command.position === 'object' ? command.position.map((position) => shown[position - 1]) : shown;
    if (refs.some((ref) => ref === undefined)) return this.#clarify(event, copy.question, messages, pending);
    // A list that also shows meetings or other records does not say which lines are meant.
    if (refs.some((ref) => ref === null)) return keepList(copy.mixed);
    const targets = [...new Map(refs.map((ref) => [ref!.id, ref!])).values()];
    if (targets.length > maxCompoundOperations) return keepList(copy.tooMany);
    if (command.kind === 'move' && !command.day) return this.#clarify(event, copy.question, messages, pending);
    await account.checkLease?.();
    const current = await Promise.all(targets.map((ref) => account.workspace.get('task', ref.id)));
    const verified: Entry[] = [];
    for (const [index, before] of current.entries()) {
      const ref = targets[index]!;
      if (!before || before.kind !== 'task' || before.id !== ref.id || before.storageLabel !== 'Google Tasks'
        || before.status !== 'open' || !before.lastEditedAt || before.lastEditedAt !== ref.etag) {
        return this.#clarify(event, copy.question, messages, pending);
      }
      verified.push(before);
    }
    if (account.isActive && !await account.isActive()) return asReply(messages.inactive);
    const day = command.kind === 'move' ? command.day! : undefined;
    const mutations: Mutation[] = verified.filter((before) => day === undefined || !equalTime(before.scheduledAt, day))
      .map((before) => ({ kind: 'change', before, changes: day === undefined ? { status: 'done' } : { scheduledAt: day } }));
    if (!mutations.length) return asReply(messages.timeUnchanged);
    return this.#acceptMutations(event, account, mutations, day === undefined ? 'complete' : 'update', day !== undefined);
  }

  /**
   * «Я сделал лабу» right after a list: the author's words are matched only against the tasks on that list, and the one
   * matching task is completed at once, with undo.
   */
  async #visibleNamedCompletion(reference: string, shown: TaskListContext, event: ChannelEvent, account: AgentAccount,
    messages: AgentMessages, keepList: (reply: string) => AgentReply): Promise<AgentReply | null> {
    const refs = [...new Map(shown.flatMap((ref) => ref ? [[ref.id, ref] as const] : [])).values()];
    if (!refs.length) return null;
    await account.checkLease?.();
    const current = await Promise.all(refs.map((ref) => account.workspace.get('task', ref.id)));
    const candidates = current.filter((entry, index): entry is Entry => entry?.kind === 'task' && entry.id === refs[index]!.id
      && entry.storageLabel === 'Google Tasks' && entry.status === 'open' && entry.lastEditedAt === refs[index]!.etag);
    let matches = visibleTaskMatches(reference, candidates);
    // «Лабу по электронике» for “lab work fundamentals of electronics”: the model may only supply search words, and only
    // the tasks on that list are candidates.
    if (!matches.length && account.expandTaskQuery && candidates.length) {
      try {
        matches = await expandedTaskMatches(reference, candidates, account.expandTaskQuery);
      } catch (error) {
        if (!(error instanceof TaskQueryUnavailableError)) throw error;
      }
    }
    // No visible match: the ordinary Google Tasks search handles the reference.
    if (!matches.length) return null;
    if (matches.length > 1) return keepList(visibleTaskCopy[account.language ?? 'en'].choose);
    if (account.isActive && !await account.isActive()) return asReply(messages.inactive);
    return this.#acceptMutations(event, account, [{ kind: 'change', before: matches[0]!, changes: { status: 'done' } }], 'complete');
  }

  /** Every open task, fresh: the only records a completion request may complete (task-completion.ts). */
  async #openTasks(account: AgentAccount): Promise<Entry[]> {
    await account.checkLease?.();
    const entries = await account.workspace.listOpenTasks!();
    await account.checkLease?.();
    return entries.filter((entry) => entry.kind === 'task' && entry.status === 'open');
  }

  /**
   * «Отметь сегодняшние таски сделанными», «лабку по электронике отметь сделанным», “mark the report done”: a completion by
   * day scope or by name, resolved against every open task. One task due in the scope, or the one open task whose title the
   * author wrote exactly, is completed at once with undo; several tasks in a scope get the usual batch confirmation.
   * Anything else offers the most similar open tasks one at a time (#offerCandidates). A short answer to that prompt
   * («1», «2», «да», «следующая») presses its buttons on channels without them.
   */
  async #taskCompletion(text: string, event: ChannelEvent, account: AgentAccount, messages: AgentMessages,
    conversation: readonly ConversationTurn[]): Promise<AgentReply | null> {
    if (!this.#privateTelegram(event) || !account.workspace.listOpenTasks) return null;
    const answer = candidateAnswer(text);
    if (answer) {
      const session = await this.#answeredCandidates(event, conversation);
      if (session) return this.#stepCandidates(session, answer, event, account, false);
    }
    const scope = completionScope(text, event.receivedAt, account.timezone);
    const shown = recentTaskList(conversation, event.receivedAt);
    const named = scope ? null : completionReference(text, Boolean(shown));
    if (!scope && !named) return null;
    const copy = completionCopy[account.language ?? 'en'];
    let open: Entry[];
    try {
      open = await this.#openTasks(account);
    } catch (error) {
      if (error instanceof NotionWorkspaceError && error.code !== 'rejected') return asReply(messages.taskSearchIncomplete);
      throw error;
    }
    if (scope) {
      const due = open.filter((entry) => dueInScope(entry, scope, account.timezone));
      if (!due.length) return asReply(copy.empty[scope.scope]);
      if (due.length > maxCompoundOperations) return asReply(copy.tooMany);
      if (account.isActive && !await account.isActive()) return asReply(messages.inactive);
      return this.#acceptMutations(event, account, due.map((before): Mutation => ({ kind: 'change', before, changes: { status: 'done' } })),
        'complete');
    }
    const { reference, descriptive } = named!;
    const exact = open.filter((entry) => sameCompletionTitle(entry.title, reference));
    if (exact.length === 1 && !descriptive) {
      if (account.isActive && !await account.isActive()) return asReply(messages.inactive);
      return this.#acceptMutations(event, account, [{ kind: 'change', before: exact[0]!, changes: { status: 'done' } }], 'complete');
    }
    if (!exact.length && !descriptive && account.workspace.findGoogleTaskTargets) {
      // A title the author wrote exactly that is already complete is reported instead of offering lookalikes.
      const done = await account.workspace.findGoogleTaskTargets(reference, 'exact', true).catch((error: unknown) => {
        if (error instanceof NotionWorkspaceError) return [];
        throw error;
      });
      if (done.length === 1 && done[0]!.status === 'done') return asReply(`${messages.taskComplete} ${done[0]!.title} · Google Tasks`);
      if (done.length > 1 && done.every((entry) => entry.status === 'done')) return asReply(messages.taskMatchesComplete);
    }
    // No similar title: the other handlers still search task notes («таск про курсовой отчёт сделан») and confirm a match,
    // and a statement read only because a list was just shown («ужин готов») is left to them as well.
    return this.#offerCandidates(reference, exact.length > 1 ? exact : open, event, account, shown);
  }

  /**
   * The planner proposed completing a task. It is written at once only when that task is open (in the fresh set) and the
   * author's own words carry its exact title. Otherwise the author chooses among the open tasks most similar to what they
   * wrote, and a reference such as «данный таск» that names nothing is asked about. Without the candidate prompt
   * (another channel, or no task listing), the write waits for a confirmation instead.
   */
  async #checkPlannedCompletion(mutations: Mutation[], text: string | undefined, event: ChannelEvent, account: AgentAccount,
    messages: AgentMessages, conversation: readonly ConversationTurn[], pending?: PendingQuestion | null):
    Promise<AgentReply | 'confirm' | null> {
    const [mutation] = mutations;
    if (mutations.length !== 1 || mutation?.kind !== 'change' || mutation.before.kind !== 'task') return null;
    const { before } = mutation;
    const literal = Boolean(text && mentionsCompletionTitle(before.title, text));
    if (!account.workspace.listOpenTasks || !this.#privateTelegram(event)) return literal ? null : 'confirm';
    let open: Entry[];
    try {
      open = await this.#openTasks(account);
    } catch (error) {
      if (error instanceof NotionWorkspaceError && error.code !== 'rejected') return asReply(messages.taskSearchIncomplete);
      throw error;
    }
    if (literal && open.some((entry) => sameTaskId(entry.id, before.id))) return null;
    const reference = text ? completionReference(text, true)?.reference ?? text.trim().replace(/\s+/gu, ' ') : '';
    const offered = reference && reference.length <= 200
      ? await this.#offerCandidates(reference, open, event, account, recentTaskList(conversation, event.receivedAt)) : null;
    return offered ?? this.#clarify(event, completionCopy[account.language ?? 'en'].which, messages, pending);
  }

  /** Ranks the open tasks against the author's words and shows the first one with its two buttons, or null if none fits. */
  async #offerCandidates(reference: string, pool: readonly Entry[], event: ChannelEvent, account: AgentAccount,
    shown: TaskListContext | undefined): Promise<AgentReply | null> {
    if (!pool.length || !hasIdentifyingWords(reference)) return null;
    const offered = rankingPool(reference, pool);
    let order: number[] = [];
    if (account.rankTaskCandidates) {
      try {
        order = validModelOrder(await account.rankTaskCandidates(reference, offered.map(candidateTitle)), offered.length);
      } catch (error) {
        // Ranking by the model is optional: when it is unavailable or rate-limited, the deterministic order is used.
        if (!(error instanceof TaskQueryUnavailableError)) throw error;
      }
    }
    const candidates = rankCompletionCandidates(reference, offered, order, new Set(shown?.flatMap((item) => item ? [item.id] : [])));
    if (!candidates.length) return null;
    if (account.isActive && !await account.isActive()) return asReply(agentMessages(account.language).inactive);
    const action = await this.journal.prepare(event, {
      approval: 'pending', confirmBy: this.clock() + candidateWindowMs, requestReceivedAt: event.receivedAt,
      ...(account.language ? { replyLanguage: account.language } : {}),
      taskCandidates: { reference, position: 0, secret: newCandidateSecret(), entries: candidates },
      mutations: [], results: [],
    });
    return this.#candidatePrompt(action, account, event);
  }

  /**
   * The candidate shown now, with «✅ Отметить эту» and «➡️ Следующая». Each button is bound to this exact state. A call or
   * WhatsApp chat also gets the numbered answers («1» — mark it, «2» — the next one), which work like the two buttons.
   */
  #candidatePrompt(action: JournalAction, account: AgentAccount, event: ChannelEvent, edit = false): AgentReply {
    const language = account.language ?? action.replyLanguage ?? 'en';
    const copy = completionCopy[language];
    const session = action.taskCandidates!;
    const entry = session.entries[session.position]!;
    const line = describe({ ...entry, title: candidateTitle(entry) }, account.timezone, agentMessages(language).locale);
    const numbered = event.channel === 'voice' || event.channel === 'whatsapp';
    return {
      text: [copy.prompt(session.reference), `• ${line}`, ...(numbered ? [copy.numbered] : [])].join('\n'),
      buttons: [{ text: copy.complete, data: candidateCallback('c', action, session) },
        { text: copy.next, data: candidateCallback('n', action, session) }],
      ...(edit ? { edit: true as const } : {}),
    };
  }

  /** A pressed candidate button: only the owner's current, unexpired prompt state is accepted, once. */
  async #candidateDecision(callback: NonNullable<ReturnType<typeof parseCandidateCallback>>, event: ChannelEvent,
    account: AgentAccount): Promise<AgentReply> {
    const expired = asReply(agentMessages(account.language).buttonExpired);
    if (!this.#privateTelegram(event)) return expired;
    await account.checkLease?.();
    const action = await this.journal.get(event, callback.id);
    const session = action?.taskCandidates;
    if (!action || !session || action.approval !== 'pending' || !verifyCandidateCallback(callback, action, session)) {
      return action ? asReply(agentMessages(account.language ?? action.replyLanguage).buttonExpired) : expired;
    }
    if (this.clock() > action.confirmBy) return asReply(completionCopy[account.language ?? action.replyLanguage ?? 'en'].expired);
    return this.#stepCandidates(action, callback.op === 'c' ? 'complete' : 'next', event, account, true);
  }

  /** The candidate prompt the author is answering by text: the latest action, shown in reply to their previous message. */
  async #answeredCandidates(event: ChannelEvent, conversation: readonly ConversationTurn[]): Promise<JournalAction | null> {
    const last = conversation.at(-1);
    if (last?.role !== 'assistant') return null;
    const [latest] = await this.journal.recent?.(event) ?? [];
    if (!latest?.taskCandidates || latest.approval !== 'pending' || this.clock() > latest.confirmBy
      || Date.parse(latest.requestReceivedAt ?? '') !== Date.parse(last.receivedAt)) return null;
    return latest;
  }

  /**
   * «Следующая» shows the next candidate (or says there are no more); «Отметить эту» rereads that task and completes it only
   * if it is still open and unchanged, then replaces the prompt with the receipt and its undo button.
   */
  async #stepCandidates(action: JournalAction, step: 'complete' | 'next', event: ChannelEvent, account: AgentAccount,
    edit: boolean): Promise<AgentReply> {
    // The prompt keeps the language of the request that opened it, also for a typed «1» or «2».
    account = { ...account, language: action.replyLanguage ?? account.language };
    const messages = agentMessages(account.language);
    const copy = completionCopy[account.language ?? 'en'];
    const session = action.taskCandidates!;
    const placed = (reply: AgentReply): AgentReply => edit ? { ...reply, edit: true } : reply;
    // A typed answer moves the prompt to that message, so the next short answer still refers to it.
    const closed: ActionData = { approval: 'declined', confirmBy: action.confirmBy, mutations: [], results: [],
      requestReceivedAt: edit ? action.requestReceivedAt ?? event.receivedAt : event.receivedAt,
      ...(action.replyLanguage ? { replyLanguage: action.replyLanguage } : {}) };
    if (account.isActive && !await account.isActive()) return asReply(messages.inactive);
    await account.checkLease?.();
    if (step === 'next') {
      const position = session.position + 1;
      if (position >= session.entries.length) {
        if (!await this.journal.save(action, closed)) return asReply(messages.requestInProgress);
        return placed(asReply(copy.noMore));
      }
      const saved = await this.journal.save(action, { ...closed, approval: 'pending', taskCandidates: { ...session, position } });
      return saved?.taskCandidates ? this.#candidatePrompt(saved, account, event, edit) : asReply(messages.requestInProgress);
    }
    const target = session.entries[session.position]!;
    const current = await account.workspace.get('task', target.id);
    await account.checkLease?.();
    if (!current || current.kind !== 'task' || current.id !== target.id || current.status !== 'open' || current.title !== target.title) {
      if (!await this.journal.save(action, closed)) return asReply(messages.requestInProgress);
      return placed(asReply(copy.changed(target.title)));
    }
    const saved = await this.journal.save(action, { ...closed, approval: 'accepted',
      mutations: [{ kind: 'change', before: current, changes: { status: 'done' } }], results: [{ stage: 'prepared' }] });
    if (!saved) return asReply(messages.requestInProgress);
    return placed(await this.#run(saved, account));
  }

  async #googleTaskChange(text: string, event: ChannelEvent, account: AgentAccount, messages: AgentMessages,
    pending?: PendingQuestion | null): Promise<AgentReply | null> {
    if (isMixedScheduleRequest(text)) return null;
    const completion = authoredTaskCompletion(text);
    const command = completion ? { ...completion, changes: { status: 'done' as const } }
      : authoredGoogleTaskChange(text, event.receivedAt, account.timezone);
    if (!command) return null;
    const { reference } = command;

    const { workspace } = account;
    let matches: Entry[];
    try {
      matches = await workspace.findGoogleTaskTargets!(reference, 'reference', Boolean(completion), account.expandTaskQuery);
    } catch (error) {
      if (error instanceof TaskQueryUnavailableError) {
        if (!specifiesGoogleTasks(text) && (await workspace.findLegacyTaskTargets?.(reference))?.length) return null;
        return asReply(messages.taskQueryUnavailable);
      }
      if (error instanceof NotionWorkspaceError && error.code === 'conflict') {
        return this.#clarify(event, messages.taskSearchIncomplete, messages, pending);
      }
      throw error;
    }
    const [before] = matches;
    const exact = before && taskTitleKey(before.title) === taskTitleKey(reference);
    if (matches.length > 1) {
      const label = (entry: Entry) => {
        const title = entry.title.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 100);
        const list = entry.taskListTitle?.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 40);
        return `${describe({ ...entry, title }, account.timezone, messages.locale)}${list ? ` · ${list}` : ''}`;
      };
      if (completion && matches.every((entry) => entry.kind === 'task' && entry.storageLabel === 'Google Tasks' && entry.status === 'done')) {
        const titles = matches.slice(0, 8).map((entry) => `• ${label(entry)}`);
        return asReply([messages.taskMatchesComplete, ...titles, ...(titles.length < matches.length ? ['…'] : [])].join('\n'));
      }
      const shown = matches.filter((entry) => entry.status === 'open' && entry.id.startsWith('gtask:')).slice(0, 20);
      const taskList = shown.map((entry) => entry.lastEditedAt ? { id: entry.id, etag: entry.lastEditedAt } : null);
      if (!this.#privateTelegram(event) || shown.length < 2 || !taskList.some(Boolean)) {
        return this.#clarify(event, messages.ambiguousRecord(reference, 'Google Tasks'), messages, pending);
      }
      return { text: [messages.taskPick, ...shown.map((entry, index) => `${index + 1}. ${label(entry)}`)].join('\n'), taskList };
    }
    if (!specifiesGoogleTasks(text)) {
      const legacy = await workspace.findLegacyTaskTargets?.(reference) ?? [];
      if (legacy.length && !before) return null;
      if (legacy.length) return this.#clarify(event, messages.ambiguousRecord(reference, 'Google Tasks / Notion'), messages, pending);
    }
    if (!before || before.kind !== 'task' || before.storageLabel !== 'Google Tasks' || before.status === 'cancelled') {
      return this.#clarify(event, messages.taskDescriptionMissing(reference), messages, pending);
    }
    if (completion && before.status === 'done') return asReply(`${messages.taskComplete} ${before.title} · Google Tasks`);
    if (before.status !== 'open' || !before.lastEditedAt) {
      return this.#clarify(event, messages.recordMissing(reference, 'Google Tasks'), messages, pending);
    }
    const changes: EntryChanges = command.changes;
    if (changes.title === before.title) return asReply(messages.editUnchanged);
    if (changes.scheduledAt !== undefined && equalTime(before.scheduledAt, changes.scheduledAt)) return asReply(messages.timeUnchanged);
    // Literal matches are ordinary single changes. A nearby title needs the user's confirmation.
    return this.#acceptMutations(event, account, [{ kind: 'change', before, changes }],
      completion ? 'complete' : 'update', Boolean(command.descriptive) || !exact);
  }

  async #replaceTask(replace: NonNullable<ReturnType<typeof taskReplacement>>, event: ChannelEvent, account: AgentAccount,
    messages: AgentMessages, pending?: PendingQuestion | null): Promise<AgentReply> {
    if (replace === 'clarify') return this.#clarify(event, messages.replacementNeeded, messages, pending);
    const { workspace } = account;
    let matches: Entry[];
    try {
      matches = workspace.findGoogleTaskTargets && account.expandTaskQuery
        ? await workspace.findGoogleTaskTargets(replace.reference, 'reference', false, account.expandTaskQuery)
        : await workspace.findTaskReference!(replace.reference);
    } catch (error) {
      if (error instanceof TaskQueryUnavailableError) return asReply(messages.taskQueryUnavailable);
      if (!(error instanceof NotionWorkspaceError && error.code === 'conflict')) throw error;
      matches = [];
    }
    const [before] = matches;
    if (!before || matches.length !== 1 || before.kind !== 'task' || before.storageLabel !== 'Google Tasks'
      || before.status !== 'open' || !before.lastEditedAt) {
      return this.#clarify(event, messages.replacementNeeded, messages, pending);
    }
    if (normalizeName(before.title) === normalizeName(replace.title)) return asReply(messages.editUnchanged);
    return this.#acceptMutations(event, account, [{
      kind: 'change', before, changes: { title: replace.title, body: null, scheduledAt: null },
    }], 'update', true);
  }

  async #taskGroup(request: RecentTaskGroupRequest, event: ChannelEvent, account: AgentAccount,
    messages: AgentMessages, conversation: ConversationTurn[], pending?: PendingQuestion | null): Promise<AgentReply> {
    const latest = (await this.journal.recent?.(event))?.[0];
    const turns = conversation.filter((turn) => turn.role === 'user');
    const previous = turns.at(-1);
    const unique = previous && turns.filter((turn) => turn.receivedAt === previous.receivedAt).length === 1;
    const targets = unique ? recentTaskGroupTargets(request, latest, previous, event.receivedAt) : null;
    if (!targets || (request.kind === 'move' && !request.scheduledAt)) {
      return this.#clarify(event, messages.taskGroupNeeded, messages, pending);
    }
    const currents = await Promise.all(targets.map((target) => account.workspace.get('task', target.id)));
    const verified: Entry[] = [];
    for (const [index, target] of targets.entries()) {
      const current = currents[index];
      if (!current || !sameEntry(current, target)) return this.#clarify(event, messages.taskGroupNeeded, messages, pending);
      verified.push(current);
    }
    return this.#writeTaskGroup(verified, request.kind === 'move' ? request.scheduledAt ?? undefined : undefined, event, account, messages);
  }

  async #namedTaskGroup(group: NamedTaskGroup | 'clarify', event: ChannelEvent, account: AgentAccount,
    messages: AgentMessages, pending?: PendingQuestion | null): Promise<AgentReply> {
    if (group === 'clarify') return this.#clarify(event, messages.taskGroupNeeded, messages, pending);
    const candidates = await account.workspace.findExactTasks!(group.titles).catch((error: unknown) => {
      if (error instanceof NotionWorkspaceError && error.code === 'conflict') return [];
      throw error;
    });
    const normalize = (name: string) => normalizeName(name).replaceAll('ё', 'е').replace(/\s+/gu, ' ');
    const targets: Entry[] = [];
    for (const title of group.titles) {
      const matches = candidates.filter((entry) => normalize(entry.title) === normalize(title) && entry.status === 'open');
      const target = matches[0];
      if (!target || matches.length !== 1 || target.kind !== 'task' || target.storageLabel !== 'Google Tasks' || !target.lastEditedAt) {
        return this.#clarify(event, messages.taskGroupNeeded, messages, pending);
      }
      targets.push(target);
    }
    return this.#writeTaskGroup(targets, group.scheduledAt, event, account, messages);
  }

  async #writeTaskGroup(targets: Entry[], scheduledAt: string | undefined, event: ChannelEvent, account: AgentAccount,
    messages: AgentMessages): Promise<AgentReply> {
    const changes: EntryChanges = scheduledAt ? { scheduledAt } : { status: 'done' };
    const mutations: Mutation[] = targets.filter((target) => !scheduledAt || !equalTime(target.scheduledAt, scheduledAt))
      .map((before) => ({ kind: 'change', before, changes }));
    if (!mutations.length) return asReply(messages.timeUnchanged);
    return this.#acceptMutations(event, account, mutations, 'update', true);
  }

  async #compound(plan: Extract<Plan, { kind: 'compound' }>, event: ChannelEvent, account: AgentAccount,
    messages: AgentMessages, pending?: PendingQuestion | null): Promise<AgentReply> {
    const mutations: Mutation[] = [];
    const changed = new Set<string>();
    const touchedSeries = new Map<string, boolean>();
    const now = event.receivedAt;
    for (const { quote, operation } of plan.steps) {
      const series = this.#privateTelegram(event) ? parseSeriesSplit(quote) ?? parseSeriesMove(quote) : null;
      if (!series && asksSeriesChange(quote)) {
        return this.#clarify(event, asksFutureSeriesChange(quote) ? messages.seriesFuture : messages.occurrenceNeeded, messages, pending);
      }
      const timing = series ? undefined : operation.kind === 'create' && operation.entry.kind === 'meeting' ? operation.entry
        : operation.kind === 'update' && operation.recordKind === 'meeting' ? operation : undefined;
      if (timing && (!hasSupportedMeetingTime({ scheduledAt: timing.scheduledAt, evidence: timing.timeEvidence,
        timezone: account.timezone, now, currentText: quote })
        || !matchesExplicitDestinationDay(quote, timing.scheduledAt!, now, account.timezone))) {
        return this.#clarify(event, messages.meetingTimeNeeded(timing.title), messages, pending);
      }
      const result = series ? await this.#seriesMutation(series, account, messages)
        : await this.#mutations(operation, account, now, new Map(), quote, undefined, true);
      if (!Array.isArray(result) || result.length !== 1) {
        const question = typeof result === 'string' ? messages.compoundNeeded : !Array.isArray(result) ? result.question : messages.compoundNeeded;
        return this.#clarify(event, question, messages, pending);
      }
      const mutation = result[0]!;
      if (mutation.kind === 'change') {
        if (changed.has(mutation.before.id)) return this.#clarify(event, messages.compoundNeeded, messages, pending);
        const seriesId = seriesIdentity(mutation.before);
        if (seriesId) {
          const wide = Boolean(mutation.before.series);
          const previous = touchedSeries.get(seriesId);
          if (previous !== undefined && (wide || previous)) return this.#clarify(event, messages.seriesOverlap, messages, pending);
          touchedSeries.set(seriesId, wide);
        }
        changed.add(mutation.before.id);
      } else if (account.prepareCreate) {
        const prepared = await account.prepareCreate(mutation.input, { content: { kind: 'text', text: quote }, receivedAt: now, single: true });
        if ('question' in prepared) return this.#clarify(event, prepared.question, messages, pending);
        mutation.input = prepared;
      }
      mutations.push(mutation);
    }
    return this.#acceptMutations(event, account, mutations, 'update', true);
  }

  async #runStudy(request: StudyPlanRequest, studyPlan: StudyPlanning, event: ChannelEvent, account: AgentAccount,
    messages: AgentMessages): Promise<AgentReply> {
    const outcome = await studyPlan.run(request, account.language ?? 'en');
    if ('reply' in outcome) return outcome.reply;
    // The planner's questions keep the request, so the answer builds the plan from both.
    return this.#clarify({ ...event, input: { kind: 'text', text: outcome.request } },
      `${studyQuestionMarker}${outcome.questions.join('\n')}`, messages);
  }

  #privateTelegram(event: ChannelEvent): boolean {
    return event.provider === 'telegram' && event.provenance === 'direct' && event.senderId === event.chatId;
  }

  async #directSeriesMove(text: string, event: ChannelEvent, account: AgentAccount, messages: AgentMessages,
    pending?: PendingQuestion | null): Promise<AgentReply | null> {
    if (!this.#privateTelegram(event) || isMixedScheduleRequest(text)) return null;
    const request = parseSeriesSplit(text) ?? parseSeriesMove(text);
    if (!request) {
      if (asksFutureSeriesChange(text)) return this.#clarify(event, messages.seriesFuture, messages, pending);
      return null;
    }
    const result = await this.#seriesMutation(request, account, messages);
    if (typeof result === 'string') return asReply(result);
    if (!Array.isArray(result)) return this.#clarify(event, result.question, messages, pending);
    return this.#acceptMutations(event, account, result, 'update', true);
  }

  async #seriesMutation(request: SeriesMoveRequest, account: AgentAccount, messages: AgentMessages):
    Promise<Mutation[] | Question | string> {
    const { workspace } = account;
    if ('day' in request) {
      if (!workspace.seriesSplits) return { question: messages.seriesUnsafe };
      try {
        const split = await workspace.seriesSplits.prepare(request.title, request.day, request.time, randomUUID());
        if (!split) return { question: messages.seriesFuture };
        const before = seriesEntry(split.binding, split.original);
        return [{ kind: 'change', before, changes: { scheduledAt: split.future.start }, split }];
      } catch (error) {
        const kind = splitWriteError(error);
        if (kind === 'retry') throw new NotionWorkspaceError('unavailable');
        if (kind === 'conflict') return { question: messages.ambiguousRecord(request.title, 'Google Calendar') };
        return { question: messages.seriesUnsafe };
      }
    }
    if (!workspace.findRecurringSeries) return { question: messages.seriesUnsafe };
    let matches: Entry[];
    try { matches = await workspace.findRecurringSeries(request.title); }
    catch (error) {
      if (error instanceof NotionWorkspaceError && error.code === 'conflict') {
        return { question: messages.ambiguousRecord(request.title, 'Google Calendar') };
      }
      if (error instanceof NotionWorkspaceError && (error.code === 'rejected' || error.code === 'unknown')) {
        return { question: messages.seriesUnsafe };
      }
      throw error;
    }
    const [before] = matches;
    if (!before) return { question: messages.recordMissing(request.title, 'Google Calendar') };
    if (matches.length !== 1) return { question: messages.ambiguousRecord(request.title, 'Google Calendar') };
    if (!before.series || !before.scheduledAt || !before.lastEditedAt) return { question: messages.seriesUnsafe };
    const clock = localClock(before.series.timeZone);
    const local = localMinute(clock, Date.parse(before.scheduledAt));
    const destination = unambiguousLocalMinute(clock, `${local.slice(0, 10)}T${request.time}`);
    if (destination === null) return { question: messages.seriesMoveHelp };
    if (destination === Date.parse(before.scheduledAt)) return messages.timeUnchanged;
    return [{ kind: 'change', before, changes: { scheduledAt: new Date(destination).toISOString() } }];
  }

  /**
   * Asks one question and remembers the request it belongs to. A short answer extends that request instead of replacing it,
   * so the next plan sees the original message plus every answer. The same question is never sent twice: the second time it
   * is explained differently with a cancel button, and after that the request is set aside instead of looping.
   */
  async #clarify(event: ChannelEvent, question: string, messages: AgentMessages, pending?: PendingQuestion | null): Promise<AgentReply> {
    if (pending && !this.conversations) return asReply(messages.fullRequestNeeded);
    const language = messages.locale.startsWith('ru') ? 'ru' : messages.locale.startsWith('kk') ? 'kk' : 'en';
    const copy = assistantCopy[language];
    const answer = event.input.kind === 'text' ? event.input.text.trim() : undefined;
    // A long or multi-line message is a new full request; a short one answers the pending question.
    const standalone = !pending || !answer || answer.length > 280 || answer.includes('\n');
    const previous = pending ? questionKey(pending.asked ?? pending.question) : undefined;
    const repeats = previous !== undefined && previous === questionKey(question) ? (pending!.repeats ?? 0) + 1 : 0;
    if (repeats >= 2) {
      await this.clarifications?.discard?.(event);
      return asReply(copy.giveUp);
    }
    const context: ClarificationContext = { asked: question, repeats };
    if (pending && !standalone) {
      context.origin = pending.origin ?? { input: pending.input, receivedAt: pending.receivedAt };
      context.answers = [...pending.answers ?? [], answer!].slice(-4);
    }
    const shown = repeats ? copy.repeat(question) : question;
    await this.clarifications?.save(event, shown, context);
    return repeats && event.provider === 'telegram'
      ? { text: shown, buttons: [{ text: copy.cancelButton, data: cancelQuestionData }] } : asReply(shown);
  }

  async #cancelQuestion(event: ChannelEvent, account: AgentAccount): Promise<AgentReply> {
    const copy = assistantCopy[account.language ?? event.languageHint ?? 'en'];
    if (event.provenance !== 'direct' || !this.clarifications?.discard) return asReply(copy.nothingPending);
    await account.checkLease?.();
    await this.clarifications.discard(event);
    return asReply(copy.cancelled);
  }

  /** When the author's newest written (or sent) action was requested. Unknown request times count as just now. */
  async #lastWriteRequestAt(event: ChannelEvent): Promise<number | undefined> {
    if (!this.journal.recent) return undefined;
    // A busy-slot preview waiting for “Add anyway” is part of the request: a follow-up must not start a second action.
    const written = (await this.journal.recent(event)).filter((action) => hasOverlapPrompt(action) || action.results.some(({ stage }) =>
      stage === 'dispatched' || stage === 'applied' || stage === 'undoing' || stage === 'undone'));
    return Math.max(Number.NEGATIVE_INFINITY, ...written.map((action) => {
      const at = Date.parse(action.requestReceivedAt ?? '');
      return Number.isFinite(at) ? at : Number.POSITIVE_INFINITY;
    }));
  }

  /**
   * A voice reply to the bot's own signed prompt. “Send the note text” makes the recording the note: nothing is read from chat
   * history or a pending question, and a silent recording is an empty note, not a request. Other prompts need a typed answer.
   */
  async #promptedVoice(event: ChannelEvent, account: AgentAccount, loadVoice: VoiceLoader, context?: ResponseContext): Promise<AgentReply> {
    const configuredLanguage = account.language;
    const messages = agentMessages(configuredLanguage ?? event.languageHint);
    if (event.promptReply?.command !== 'note' || !account.prepareCreate || event.input.kind !== 'voice') {
      if (context) context.skipConversation = true;
      return asReply(messages.promptNeedsText);
    }
    if (account.allowModel && !await account.allowModel()) return asReply(messages.rateLimited);
    const content = await this.#content(event.input, loadVoice);
    let heard: string | undefined;
    const input: PlannerInput = { content, timezone: account.timezone, now: event.receivedAt, noteCapture: true,
      reportTranscript: async (text) => { heard ??= text; } };
    if (account.allowModel) input.allowFallback = account.allowModel;
    if (account.reportUsage) input.reportUsage = account.reportUsage;
    if (configuredLanguage) input.replyLanguage = configuredLanguage;
    const plan = await this.planner.plan(input);
    if (plan.kind === 'no-speech' || heard === undefined || isSilentTranscript(heard)) {
      if (context) context.skipConversation = true;
      return asReply(messages.emptyNote);
    }
    await context?.reportTranscript(heard);
    account = { ...account, language: configuredLanguage ?? messageLanguage(heard) };
    // The proposal is not used: the recording is the note. The note writer titles it from the heard words.
    const title = heard.trim().split(/\r?\n/u)[0]!.slice(0, 180).replace(/[\uD800-\uDBFF]$/u, '').trim();
    const prepared = await account.prepareCreate!({ kind: 'note', title, scheduledAt: null, body: null },
      { content, transcript: heard, receivedAt: event.receivedAt, single: true });
    if ('question' in prepared) return asReply(prepared.question);
    return this.#acceptMutations(event, account, [{ kind: 'create', input: prepared }], 'create');
  }

  async #content(input: Exclude<ChannelEvent['input'], { kind: 'decision' }>, load: VoiceLoader): Promise<PlannerInput['content']> {
    if (input.kind === 'text') return input;
    if (input.kind !== 'voice') throw new Error('Only text and voice requests can be planned');
    const audio = await load(input.fileId);
    return { kind: 'audio', ...audio };
  }

  async #mutations(plan: SingleWritePlan | Extract<Plan, { kind: 'batch' }>, account: AgentAccount,
    now: string, memory: Map<string, Entry>, directText?: string, recentMeeting?: Entry, exactCompound = false):
    Promise<Mutation[] | string | Question> {
    const { workspace } = account;
    const messages = agentMessages(account.language);
    if (plan.kind === 'create' || plan.kind === 'batch') {
      const entries = plan.kind === 'create' ? [plan.entry] : plan.entries;
      if (entries.some((entry) => entry.kind === 'meeting' && entry.scheduledAt && Date.parse(entry.scheduledAt) < Date.parse(now))) {
        return { question: messages.pastMeeting };
      }
      if (!account.supportsPeople) {
        if (entries.some((entry) => entry.kind === 'person')) {
          return messages.noPeople;
        }
        return entries.map(({ personNames, timeEvidence, ...input }) => ({ kind: 'create', input }));
      }
      const mutations: Mutation[] = [];
      const newPeople = new Map<string, number>();
      const existingPeople = new Map<string, Entry>();
      const lookup = (name: string) => workspace.findByTitle('person', name).catch((error: unknown) => {
        if (error instanceof NotionWorkspaceError && error.code === 'conflict') return 'ambiguous' as const;
        throw error;
      });
      for (const entry of entries.filter((item) => item.kind === 'person')) {
        const { personNames, timeEvidence, ...input } = entry;
        const names = [entry.title, ...(entry.aliases ?? [])].map(normalizeName);
        if (names.some((name) => newPeople.has(name) || existingPeople.has(name))) {
          return { question: messages.sharedAlias(entry.title) };
        }
        const matches = await lookup(entry.title);
        if (matches === 'ambiguous' || matches.length > 1) return { question: messages.ambiguousContact(entry.title) };
        if (matches[0]) {
          for (const name of [matches[0].title, ...(matches[0].aliases ?? [])]) existingPeople.set(normalizeName(name), matches[0]);
        } else {
          for (const alias of entry.aliases ?? []) {
            if (normalizeName(alias) === normalizeName(entry.title)) continue;
            const aliasMatches = await lookup(alias);
            if (aliasMatches === 'ambiguous' || aliasMatches.length) return { question: messages.sharedAlias(alias) };
          }
          for (const name of names) newPeople.set(name, mutations.length);
          mutations.push({ kind: 'create', input });
        }
      }
      for (const entry of entries.filter((item) => item.kind !== 'person')) {
        const { personNames, timeEvidence, ...input } = entry;
        const peopleIds = new Set<string>();
        const peopleFrom = new Set<number>();
        const peopleLabels = new Set<string>();
        for (const name of account.linkPeople === false ? [] : personNames ?? []) {
          const normalized = normalizeName(name);
          const position = newPeople.get(normalized);
          if (position !== undefined) {
            peopleFrom.add(position);
            const record = mutations[position];
            if (record?.kind === 'create') peopleLabels.add(record.input.title);
            continue;
          }
          const cached = existingPeople.get(normalized);
          if (cached) {
            peopleIds.add(cached.id);
            peopleLabels.add(cached.title);
            continue;
          }
          const matches = await lookup(name);
          if (matches === 'ambiguous' || matches.length > 1) return { question: messages.ambiguousLink(name) };
          if (matches[0]) {
            existingPeople.set(normalized, matches[0]);
            peopleIds.add(matches[0].id);
            peopleLabels.add(matches[0].title);
          }
        }
        mutations.push({ kind: 'create', input: peopleIds.size ? { ...input, peopleIds: [...peopleIds] } : input,
          ...(peopleFrom.size ? { peopleFrom: [...peopleFrom] } : {}), ...(peopleLabels.size ? { peopleLabels: [...peopleLabels] } : {}) });
      }
      return mutations.length ? mutations : messages.contactsExist;
    }

    const personName = account.supportsPeople && plan.kind === 'update' && plan.recordKind === 'meeting'
      ? plan.personName : undefined;
    const source = plan.recordKind === 'task' && workspace.findGoogleTaskTargets ? 'Google Tasks' : undefined;
    const occurrenceDay = plan.kind === 'update' && plan.recordKind === 'meeting' && directText && workspace.findOccurrence
      ? occurrenceSourceDay(directText, now, account.timezone) : null;
    if ((plan.kind === 'update' && plan.occurrenceDay && plan.occurrenceDay !== occurrenceDay)
      || (plan.recordKind === 'meeting' && directText && asksSeriesChange(directText))) {
      return { question: messages.occurrenceNeeded };
    }
    let matches: Entry[];
    try {
      let candidates: Entry[] | undefined;
      const authoredTitle = !exactCompound && directText && explicitMutationTitle(directText, plan.kind);
      if (occurrenceDay && workspace.findOccurrence && directText) {
        if ((authoredTitle && normalizeName(authoredTitle) !== normalizeName(plan.title))
          || !mentionsExactTitle(plan.title, directText)) return { question: messages.occurrenceNeeded };
        candidates = await workspace.findOccurrence(plan.title, occurrenceDay);
      } else if (authoredTitle) {
        const authoredKind = explicitMutationRecordKind(directText, plan.kind);
        if ((authoredKind && plan.recordKind !== authoredKind) || normalizeName(plan.title) !== normalizeName(authoredTitle)) {
          return { question: messages.recordMissing(authoredTitle, source) };
        }
        const exact = plan.recordKind === 'task' && workspace.findGoogleTaskTargets && specifiesGoogleTasks(directText)
          ? await workspace.findGoogleTaskTargets(authoredTitle, 'exact', plan.kind === 'complete')
          : workspace.findExact
          ? await workspace.findExact(plan.recordKind, authoredTitle, directText)
          : await workspace.findByTitle(plan.recordKind, authoredTitle);
        candidates = exact.filter((entry) => entry.kind === plan.recordKind && normalizeName(entry.title) === normalizeName(authoredTitle));
      } else if (plan.targetId) {
        const retrieved = memory.get(plan.targetId);
        if (!retrieved || retrieved.kind !== plan.recordKind) return { question: messages.recordMissing(plan.title, source) };
        const current = await workspace.get(plan.recordKind, plan.targetId);
        if (recentMeeting && (!current || !sameEntry(current, recentMeeting))) {
          return { question: messages.meetingReferenceNeeded };
        }
        candidates = current ? [current] : [];
      } else if (workspace.findExact) {
        candidates = directText ? await workspace.findExact(plan.recordKind, plan.title, directText) : [];
      } else {
        candidates = personName
          ? await workspace.findUpcomingMeetingsByPerson?.(plan.title, personName, now)
          : await workspace.findByTitle(plan.recordKind, plan.title);
      }
      if (!candidates) return { question: messages.recordMissing(plan.title, source) };
      if (!candidates.length && plan.kind === 'complete' && workspace.findGoogleTaskTargets && directText
        && mentionsExactTitle(plan.title, directText)) {
        candidates = (await workspace.findGoogleTaskTargets(plan.title, 'exact', true)).filter((entry) => entry.status === 'done');
      }
      matches = candidates.filter((entry) => entry.status !== 'cancelled');
    } catch (error) {
      if (error instanceof NotionWorkspaceError && error.code === 'conflict') return { question: messages.ambiguousRecord(plan.title, source) };
      throw error;
    }
    const [before] = matches;
    if (!before) return { question: messages.recordMissing(plan.title, source) };
    if (matches.length > 1) {
      return { question: messages.ambiguousRecord(plan.title, source) };
    }
    if (before.series) return { question: messages.seriesMoveHelp };
    if (before.recurring && (plan.kind !== 'update' || !occurrenceDay || !directText
      || !hasSupportedMeetingTime({ scheduledAt: plan.scheduledAt, evidence: plan.timeEvidence,
        timezone: account.timezone, now, currentText: directText })
      || !matchesExplicitDestinationDay(directText, plan.scheduledAt, now, account.timezone))) {
      return { question: messages.occurrenceNeeded };
    }
    if (plan.kind === 'update') {
      if (plan.recordKind === 'meeting' && Date.parse(plan.scheduledAt) < Date.parse(now)) {
        return { question: messages.pastMeeting };
      }
      const due = plan.recordKind === 'task' && before.storageLabel === 'Google Tasks' && directText
        ? requestedTaskMoveDay(directText, now, account.timezone) : null;
      if (due?.kind === 'ambiguous') return { question: messages.taskGroupNeeded };
      const scheduledAt = due?.kind === 'exact' ? due.day
        : workspace.normalizeScheduledAt?.(before, plan.scheduledAt) ?? plan.scheduledAt;
      if (equalTime(before.scheduledAt, scheduledAt)) return messages.timeUnchanged;
      return [{ kind: 'change', before, changes: { scheduledAt } }];
    }
    if (plan.kind === 'edit') {
      const { title, body } = plan.changes;
      const changes: EntryChanges = {};
      if (title !== undefined && title !== before.title) changes.title = title;
      if (body !== undefined && body !== before.body) changes.body = body;
      if (changes.title === undefined && changes.body === undefined) return messages.editUnchanged;
      if (before.protectedTextFields?.some((field) => changes[field] !== undefined)) return messages.editNotionDirectly;
      return [{ kind: 'change', before, changes }];
    }
    if (plan.kind === 'complete' && before.status === 'done') return messages.taskComplete;
    return [{ kind: 'change', before, changes: { status: plan.kind === 'cancel' ? 'cancelled' : 'done' } }];
  }

  async #decision(event: ChannelEvent, account: AgentAccount): Promise<AgentReply> {
    let messages = agentMessages(account.language);
    const match = event.input.kind === 'decision' ? decisionPattern.exec(event.input.data) : null;
    const token = match?.[2];
    if (!match || !token || event.provenance !== 'direct') return asReply(messages.buttonExpired);
    const action = await this.journal.get(event, token);
    if (!action) return asReply(messages.buttonExpired);
    account = { ...account, language: account.language ?? action.replyLanguage };
    messages = agentMessages(account.language);
    // A candidate prompt is answered only through its own buttons (#candidateDecision).
    if (action.taskCandidates) return asReply(messages.buttonExpired);
    const intent = match[1];
    if (intent === 'u' && match[3] !== undefined) return this.#undo(action, Number(match[3]), account);
    if (intent === 'u' || match[3] !== undefined) return asReply(messages.buttonExpired);
    if (intent === 'v') {
      if (!this.#privateTelegram(event) || action.approval !== 'accepted' || !action.mutations.length
        || !action.mutations.every(isOccurrenceCancellation)) return asReply(messages.buttonExpired);
      return this.#run(action, account, true);
    }
    if (action.approval === 'declined') return asReply(messages.declined);
    if (action.approval === 'accepted' && hasOverlapPrompt(action)) {
      // An explicit meeting time was busy: nothing was written. “Add anyway” allows the overlap for this action only.
      if (intent === 'c') return this.#run(action, account);
      if (this.clock() > action.confirmBy) return asReply(messages.approvalExpired);
      const saved = await this.journal.save(action, intent === 'o' ? { ...action, overlapAllowed: true } : { ...action, approval: 'declined' });
      if (!saved) return asReply(messages.requestInProgress);
      return this.#run(saved, account);
    }
    if (intent === 'o') return asReply(messages.buttonExpired);
    if (action.approval === 'accepted') return intent === 'c' ? this.#run(action, account) : asReply(messages.alreadyApproved);
    if (this.clock() > action.confirmBy) return asReply(messages.approvalExpired);
    const saved = await this.journal.save(action, { ...action, approval: intent === 'c' ? 'accepted' : 'declined' });
    if (!saved) return asReply(messages.requestInProgress);
    return this.#run(saved, account);
  }

  async #run(initial: JournalAction, account: AgentAccount, verifyOccurrencesOnly = false): Promise<AgentReply> {
    const messages = agentMessages(account.language);
    const workCopy = noteWorkCopy[account.language ?? 'en'];
    let action = initial;
    if (action.taskCandidates) return asReply(messages.buttonExpired);
    if (action.approval === 'declined') return asReply(messages.declined);
    if (!action.calendarSchedule && action.mutations.some((item) => item.kind === 'create' && item.input.calendarSchedule)) {
      return asReply(messages.approvalExpired);
    }
    if (action.approval === 'pending') {
      if (this.clock() > action.confirmBy) return asReply(messages.approvalExpired);
      if (action.calendarSchedule && action.calendarSchedule.timezone !== account.timezone) {
        return asReply(calendarScheduleCopy[account.language ?? 'en'].changed);
      }
      if (action.noteWork !== undefined) {
        if (!await this.#noteWorkSourceCurrent(action.noteWork, account)) return asReply(workCopy.changed);
        if (account.isActive && !await account.isActive()) return asReply(messages.inactive);
      }
      const summary = action.mutations.map((item) => {
        if (action.noteWork && item.kind === 'create') {
          return noteWorkLine(item.input, action.noteWork.timezone, account.language ?? 'en', messages.locale);
        }
        if (action.calendarSchedule && item.kind === 'create') {
          return `${messages.add} ${describeCalendarSchedule(item.input, action.calendarSchedule.timezone)}`;
        }
        if (item.kind === 'create') return [`${messages.add} ${describe(item.input, account.timezone, messages.locale)}`,
          ...(item.input.body ? [`${messages.details}: ${item.input.body}`] : []),
          ...(item.input.aliases?.length ? [`${messages.aliases}: ${item.input.aliases.join(', ')}`] : []),
          ...(item.peopleLabels?.length ? [`${messages.contacts}: ${item.peopleLabels.join(', ')}`] : []),
        ].join('\n  ');
        if (item.split) return `${messages.update} ${describeSplit(item.split, messages)}`;
        if (isOccurrenceCancellation(item)) return `${messages.cancel} ${describeOccurrence(item.before, account.timezone)} · Google Calendar`;
        if (item.before.series) {
          return `${messages.update} ${item.before.title} · ${messages.seriesScope}\n  ${seriesClock(item.before)} → ${seriesClock(withChange(item))} · ${item.before.series.timeZone} · Google Calendar`;
        }
        const verb = item.changes.status === 'cancelled' ? messages.cancel : item.changes.status === 'done' ? messages.complete : messages.update;
        const storage = item.before.storageLabel === 'Google Tasks' ? ' · Google Tasks'
          : item.changes.status === 'cancelled' && item.before.storageLabel === 'Google Calendar' ? ' · Google Calendar' : '';
        if (item.changes.title !== undefined || item.changes.body !== undefined) {
          const from = item.before;
          return [`${verb} ${describe(from, account.timezone, messages.locale)}${storage}`,
            ...(item.changes.title === undefined ? [] : [`${messages.titleLabel}: ${from.title} → ${item.changes.title}`]),
            ...(item.changes.body === undefined ? [] : [`${messages.detailsBefore}: ${from.body ?? messages.emptyDetails}`,
              `${messages.detailsAfter}: ${item.changes.body ?? messages.emptyDetails}`]),
          ].join('\n  ');
        }
        return `${verb} ${describe(withChange(item), account.timezone, messages.locale)}${storage}`;
      });
      const includesOtherStorage = action.mutations.some((item) => item.kind === 'create' ? item.input.destination : item.before.storageLabel);
      const prompt = action.noteWork ? workCopy.prompt : includesOtherStorage
        ? ({ ru: 'Подтвердить изменения?', kk: 'Өзгерістерді растайсыз ба?', en: 'Confirm these changes?' }[account.language ?? 'en'])
        : messages.approvalPrompt;
      const occurrenceScope = action.mutations.every(isOccurrenceCancellation)
        ? action.mutations.length === 1 ? messages.occurrenceCancelOne : messages.occurrenceCancelListed : '';
      const overlap = action.calendarSchedule?.overlapAcknowledged
        ? calendarOverlapNotice(account.language ?? 'en', action.calendarSchedule.reschedulePending) : '';
      const scheduleCopy = assistantCopy[account.language ?? 'en'].schedule;
      const text = [prompt, occurrenceScope, ...summary.map((line) => `• ${line}`), overlap, ...action.notices ?? [],
        action.reminders ? scheduleCopy.reminders(action.reminders.minutesBefore) : ''].filter(Boolean).join('\n');
      if (text.length > 3500) return asReply(messages.approvalTooLong);
      return {
        text,
        buttons: [{ text: messages.confirmButton, data: `c:${action.id}` }, { text: messages.declineButton, data: `d:${action.id}` },
          // The note card opens through its existing button instead of a typed /note_show command.
          ...(action.noteWork ? [{ text: workCopy.source, data: `n:s:${action.noteWork.noteId.toLowerCase()}` }] : [])],
      };
    }

    let appliedWorkflow = false;
    for (const [index, mutation] of action.mutations.entries()) {
      const result = action.results[index];
      if (result?.stage !== 'prepared' && result?.stage !== 'dispatched') continue;
      if (verifyOccurrencesOnly && (result.stage !== 'dispatched' || !isOccurrenceCancellation(mutation))) continue;
      const saved = await this.#apply(action, index, mutation, account);
      if (saved === 'inactive') return asReply(messages.inactive);
      if (!saved) return asReply(messages.requestInProgress);
      action = saved;
      const kind = mutation.kind === 'create' ? mutation.input.kind : mutation.before.kind;
      const current = action.results[index];
      if (kind !== 'person' && current?.stage === 'applied' && current.after?.kind === kind) appliedWorkflow = true;
    }

    const buttons: NonNullable<AgentReply['buttons']> = [];
    const rendered = action.results.map((result, index): string | ReceiptLine => {
      const mutation = action.mutations[index];
      const title = mutation?.kind === 'create' ? mutation.input.title : mutation?.before.title ?? '';
      if (result.stage === 'undone') return messages.undone(title);
      if (result.blockedBy === 'note-changed') return `${title} · ${workCopy.changed}`;
      if (result.blockedBy === 'past-block') return `${title} · ${action.calendarSchedule ? messages.pastMeeting : workCopy.past}`;
      if (result.blockedBy === 'google-unlinked') return `${title} · ${calendarScheduleCopy[account.language ?? 'en'].connect}`;
      if (result.blockedBy === 'provider-unavailable') return `${title} · ${workCopy.unavailable}`;
      if (mutation?.kind === 'change' && isOccurrenceCancellation(mutation)) {
        const occurrence = describeOccurrence(mutation.before, account.timezone);
        if (result.stage === 'dispatched') return `${occurrence} · ${messages.occurrenceCancelPending}`;
        if (result.stage === 'prepared') return `${occurrence} · ${messages.occurrenceCancelQueued}`;
        if (result.stage === 'conflict' || result.stage === 'rejected') return `${occurrence} · ${messages.occurrenceCancelUnavailable}`;
      }
      if (result.stage === 'conflict') return messages.recordChanged(title, mutationStorage(mutation));
      if (result.blockedBy === 'busy' && result.stage === 'prepared') {
        buttons.push({ text: messages.overlapAddButton, data: `o:${action.id}` }, { text: messages.overlapCancelButton, data: `d:${action.id}` });
        return messages.meetingTimeOverlap(title);
      }
      if (result.blockedBy === 'busy') return messages.meetingTimeBusy(title);
      if (result.blockedBy === 'availability-unavailable') return action.noteWork !== undefined
        ? `${title} · ${workCopy.availabilityUnavailable}` : messages.meetingAvailabilityUnavailable(title);
      if (result.stage === 'rejected') return messages.rejected(title, mutationStorage(mutation));
      if (mutation?.kind === 'change' && mutation.split && result.stage !== 'applied' && result.split) {
        const phase = result.split.phase;
        const restoring = result.stage === 'undoing';
        const rejected = phase === 'creation-rejected';
        buttons.push({ text: restoring ? messages.splitUndoCheckButton : rejected ? messages.splitRestoreButton : messages.splitCheckButton,
          data: restoring || rejected ? `u:${action.id}:${index}` : `c:${action.id}` });
        const status = restoring ? messages.splitUndoing : rejected ? messages.splitRejected
          : phase === 'trimming' ? messages.splitChecking : messages.splitPartial;
        return `${title} · ${status}`;
      }
      if (result.stage !== 'applied' || !result.after) return messages.unverified(title, mutationStorage(mutation));
      const noteId = savedNoteId(result.after)?.toLowerCase();
      if (noteId) {
        // The saved note opens through the note card's existing buttons instead of typed /note_show and /note_original commands.
        const single = action.results.length === 1;
        buttons.push({ text: single ? messages.openNoteButton : messages.noteItemButton(index + 1), data: `n:s:${noteId}` });
        if (single) {
          const transcript = mutation?.kind === 'create' && Boolean(mutation.input.noteDraft?.transcript);
          buttons.push({ text: messages.noteOriginalButton(transcript), data: `n:o:${noteId}` });
        }
      }
      if (!result.after.undoUnavailable) {
        buttons.push({ text: action.results.length === 1 ? messages.undoButton : messages.undoItemButton(index + 1), data: `u:${action.id}:${index}` });
      }
      const { storageLabel, url, noteSyncPending } = result.after;
      const sentence = linkedSentence(receiptSentence(action, mutation, result.after, account, messages),
        [title, result.after.title], storageLabel ? safeReplyUrl(url) : undefined, messages.openLink);
      const extras = [
        ...(mutation?.kind === 'create' && mutation.input.noteRewritePending ? [messages.noteRewritePending] : []),
        ...(noteSyncPending ? [messages.noteSyncPending] : []),
      ];
      const group = mutation?.kind === 'create' ? compactGroup(action, mutation.input, result.after) : undefined;
      const timezone = action.calendarSchedule?.timezone ?? account.timezone;
      return { text: [sentence.text, ...extras].join('\n'), ...(sentence.link ? { link: sentence.link } : {}),
        ...(group && mutation?.kind === 'create' ? { item: { group, title: mutation.input.title, extras,
          when: mutation.input.scheduledAt ? (mutation.input.durationMinutes
            ? shortRange(mutation.input.scheduledAt, mutation.input.durationMinutes, timezone, messages.locale)
            : shortWhen(mutation.input.scheduledAt, timezone, messages.locale)) : '',
          ...(sentence.link ? { url: sentence.link.url } : {}) } } : {}) };
    });
    const { lines: receiptLines, links } = composeReceipt(rendered, messages);
    const lines = receiptLines;
    if (action.mutations.every(isOccurrenceCancellation)) {
      if (action.results.some(({ stage }) => stage === 'dispatched')) buttons.push({ text: messages.occurrenceCancelCheck, data: `v:${action.id}` });
      if (action.results.some(({ stage }) => stage === 'prepared')) buttons.push({ text: messages.occurrenceCancelContinue, data: `c:${action.id}` });
    }
    if (action.noteWork !== undefined) {
      if (action.noteWork) buttons.push({ text: workCopy.source, data: `n:s:${action.noteWork.noteId.toLowerCase()}` });
      if (action.results.some(({ stage, after }) => stage === 'applied' && after?.kind === 'task'
        && after.storageLabel === 'Google Tasks' && after.status === 'open' && after.lastEditedAt)) {
        lines.push(workCopy.remind, `/note_work_remind ${action.id} 1 19:00`);
      }
      if (action.results.some(({ stage, blockedBy }) => stage === 'prepared'
        && (blockedBy === 'provider-unavailable' || blockedBy === 'availability-unavailable'))) {
        buttons.push({ text: workCopy.retry, data: `c:${action.id}` });
      } else if (action.results.some(({ stage }) => stage === 'dispatched')) {
        buttons.push({ text: workCopy.check, data: `c:${action.id}` });
      }
    }
    if (action.calendarSchedule) {
      if (action.calendarSchedule.overlapAcknowledged
        && action.results.some(({ stage, after }) => stage === 'applied' && Boolean(after?.body))) {
        lines.push(calendarOverlapNotice(account.language ?? 'en', action.calendarSchedule.reschedulePending));
      }
      if (action.results.some(({ stage }) => stage === 'prepared' || stage === 'dispatched')) {
        buttons.push({ text: workCopy.check, data: `c:${action.id}` });
      }
    }
    if (action.reminders) lines.push(...await this.#scheduleReminders(action, account));
    if (appliedWorkflow && action.requestReceivedAt) account.onWorkflowApplied?.(action.requestReceivedAt);
    return { text: lines.join('\n'), buttons, ...(links.length ? { links } : {}) };
  }

  /** Sets the requested reminder for each event verified as created. Retries return the reminders already set. */
  async #scheduleReminders(action: JournalAction, account: AgentAccount): Promise<string[]> {
    const { reminders } = action;
    if (!reminders || !account.scheduleReminder) return [];
    const language = account.language ?? action.replyLanguage ?? 'en';
    const copy = assistantCopy[language].schedule;
    const { locale } = agentMessages(language);
    let scheduled = 0;
    const missed: string[] = [];
    for (const [index, mutation] of action.mutations.entries()) {
      const result = action.results[index];
      if (mutation.kind !== 'create' || result?.stage !== 'applied' || !result.after?.scheduledAt?.includes('T')) continue;
      const { title, scheduledAt, durationMinutes } = mutation.input;
      const start = Date.parse(result.after.scheduledAt);
      const when = durationMinutes ? receiptRange(scheduledAt!, durationMinutes, reminders.timezone, locale)
        : receiptWhen(scheduledAt, reminders.timezone, locale);
      await account.checkLease?.();
      const set = await account.scheduleReminder({ key: `${action.id}:${index}`, at: new Date(start - reminders.minutesBefore * 60_000),
        message: copy.reminderText(title, when).slice(0, 240), language, timezone: reminders.timezone });
      if (set) scheduled += 1;
      else missed.push(copy.reminderMissed(title));
    }
    return [...scheduled ? [copy.reminderSet(scheduled, reminders.minutesBefore)] : [], ...missed];
  }

  async #noteWorkSourceCurrent(source: ActionData['noteWork'], account: AgentAccount): Promise<boolean> {
    if (!source || source.timezone !== account.timezone) return false;
    await account.checkLease?.();
    const id = `brain:${source.noteId}`;
    const note = await account.workspace.get('note', id);
    await account.checkLease?.();
    return note?.id === id && note.kind === 'note' && note.status === 'open' && note.lastEditedAt === source.lastEditedAt;
  }

  async #verifyPersonalCreate(input: EntryInput, operationId: string, account: AgentAccount,
    calendarSchedule: boolean): Promise<Entry | 'inactive' | null> {
    await account.checkLease?.();
    if (account.isActive && !await account.isActive()) return 'inactive';
    const verification = calendarSchedule ? account.workspace.verifyCalendarScheduleCreate?.(input, operationId)
      : account.workspace.verifyNoteWorkCreate?.(input, operationId);
    const current = await verification?.catch((error: unknown) => {
      if (error instanceof NotionWorkspaceError || error instanceof GoogleApiError) return null;
      throw error;
    });
    await account.checkLease?.();
    if (account.isActive && !await account.isActive()) return 'inactive';
    return current && matchesCreation(current, input) ? current : null;
  }

  async #startWrite(action: JournalAction, index: number, previous: MutationResult, next: MutationResult, account: AgentAccount): Promise<JournalAction | 'inactive' | null> {
    const checkAccess = account.isActive;
    if (checkAccess && !await checkAccess()) return 'inactive';
    const started = await this.journal.save(action, withResult(action, index, next));
    if (!started || !checkAccess) return started;
    let active: boolean;
    try {
      active = await checkAccess();
    } catch (error) {
      await this.journal.save(started, withResult(started, index, previous));
      throw error;
    }
    if (active) return started;
    await this.journal.save(started, withResult(started, index, previous));
    return 'inactive';
  }

  async #currentTarget(workspace: Workspace, entry: Entry): Promise<Entry | null> {
    try { return await workspace.get(entry.kind, entry.id); }
    catch (error) {
      if (entry.series && error instanceof NotionWorkspaceError && (error.code === 'rejected' || error.code === 'conflict')) return null;
      throw error;
    }
  }

  async #inspectOccurrenceCancellation(backend: NonNullable<Workspace['recurringOccurrenceCancellation']>, before: Entry) {
    try { return await backend.inspect(before); }
    catch (error) {
      if (error instanceof JobLeaseLostError) throw error;
      return 'unavailable' as const;
    }
  }

  async #reviewOccurrenceVersion(backend: NonNullable<Workspace['recurringOccurrenceCancellation']>, before: Entry,
    approvedFingerprint?: string) {
    try { return await backend.reviewVersion?.(before, approvedFingerprint) ?? null; }
    catch (error) {
      if (error instanceof JobLeaseLostError) throw error;
      return null;
    }
  }

  async #applyOccurrenceCancellation(action: JournalAction, index: number, mutation: Extract<Mutation, { kind: 'change' }>, account: AgentAccount):
    Promise<JournalAction | 'inactive' | null> {
    const backend = account.workspace.recurringOccurrenceCancellation;
    const { before, occurrenceFingerprint } = mutation;
    let target = before;
    if (action.results[index]?.stage === 'prepared') {
      const startsAt = Date.parse(before.scheduledAt ?? '');
      await account.checkLease?.();
      if (!backend || !(startsAt > this.clock())) {
        return this.journal.save(action, withResult(action, index, { stage: 'conflict' }));
      }
      const earlierDispatch = action.mutations.slice(0, index).some((item, position) => {
        const stage = action.results[position]?.stage;
        return item.kind === 'change' && isOccurrenceCancellation(item)
          && item.before.recurring?.seriesId === before.recurring?.seriesId && (stage === 'applied' || stage === 'dispatched');
      });
      if (earlierDispatch && occurrenceFingerprint && backend.reviewVersion) {
        const reviewed = await this.#reviewOccurrenceVersion(backend, before, occurrenceFingerprint);
        if (!reviewed || reviewed.fingerprint !== occurrenceFingerprint) {
          return this.journal.save(action, withResult(action, index, { stage: 'conflict' }));
        }
        target = { ...before, lastEditedAt: reviewed.etag };
      } else if (await this.#inspectOccurrenceCancellation(backend, before) !== 'eligible') {
        return this.journal.save(action, withResult(action, index, { stage: 'conflict' }));
      }
      await account.checkLease?.();
      const dispatched = await this.#startWrite(action, index, { stage: 'prepared' }, { stage: 'dispatched' }, account);
      if (!dispatched || dispatched === 'inactive') return dispatched;
      action = dispatched;
      await account.checkLease?.();
      if (!(startsAt > this.clock())) return this.journal.save(action, withResult(action, index, { stage: 'conflict' }));
      try { await backend.cancel(target); }
      catch (error) {
        if (error instanceof JobLeaseLostError) throw error;
        await account.checkLease?.();
        if (error instanceof NotionWorkspaceError && (error.code === 'conflict' || error.code === 'rejected')) {
          return this.journal.save(action, withResult(action, index, { stage: error.code }));
        }
        // An uncertain response moves straight to verification. A retry must only read Calendar.
      }
    }
    if (!backend) return action;
    await account.checkLease?.();
    const result = await this.#inspectOccurrenceCancellation(backend, target);
    await account.checkLease?.();
    if (account.isActive && !await account.isActive()) return 'inactive';
    if (result !== 'cancelled') return action;
    const after = { ...before, status: 'cancelled' as const, undoUnavailable: true };
    return this.journal.save(action, withResult(action, index, { stage: 'applied', after }));
  }

  async #reconcileChange(workspace: Workspace, mutation: Extract<Mutation, { kind: 'change' }>, actionKey: string): Promise<Entry | null> {
    if (!mutation.before.series || !mutation.changes.scheduledAt || !workspace.findRecurringSeriesMove) return null;
    const found = await workspace.findRecurringSeriesMove(mutation.before, mutation.changes.scheduledAt, actionKey)
      .catch((error: unknown) => {
        if (error instanceof JobLeaseLostError) throw error;
        return null;
      });
    return matchesSeriesMove(found, mutation) ? found : null;
  }

  async #inspectSplit(backend: GoogleSeriesSplits, plan: GoogleSeriesSplitPlan) {
    return backend.inspect(plan).catch((error: unknown) => {
      if (error instanceof JobLeaseLostError) throw error;
      return null;
    });
  }

  async #applySplit(initial: JournalAction, index: number, plan: GoogleSeriesSplitPlan, account: AgentAccount):
    Promise<JournalAction | 'inactive' | null> {
    const backend = account.workspace.seriesSplits;
    if (!backend) return initial;
    let action = initial;
    let result = action.results[index]!;
    if (result.stage === 'prepared' || result.split?.phase === 'trimming') {
      const alreadyStarted = result.split?.phase === 'trimming';
      let verified = alreadyStarted ? await this.#inspectSplit(backend, plan) : null;
      if (!alreadyStarted || verified?.source === 'original') {
        const started = await this.#startWrite(action, index, result, { stage: 'dispatched', split: { phase: 'trimming' } }, account);
        if (!started || started === 'inactive') return started;
        action = started;
        await account.checkLease?.();
        try { await backend.trim(plan); }
        catch (error) {
          const kind = splitWriteError(error);
          await account.checkLease?.();
          if (kind === 'retry') {
            await this.journal.save(action, withResult(action, index, result));
            throw new NotionWorkspaceError('unavailable');
          }
          // A reissued conditional trim can race an earlier accepted request.
          if (!alreadyStarted && (kind === 'conflict' || kind === 'rejected')) {
            return this.journal.save(action, withResult(action, index, { stage: kind }));
          }
        }
        verified = await this.#inspectSplit(backend, plan);
      }
      if (verified?.source !== 'trimmed' || verified.future) return action;
      result = { stage: 'dispatched', split: { phase: 'trimmed', trimmedEtag: verified.sourceEtag } };
      const saved = await this.journal.save(action, withResult(action, index, result));
      if (!saved) return null;
      action = saved;
    }

    const progress = result.split;
    if (!progress || (progress.phase !== 'trimmed' && progress.phase !== 'creating')) return action;
    const { trimmedEtag } = progress;
    if (progress.phase === 'trimmed') {
      const started = await this.#startWrite(action, index, result, { stage: 'dispatched', split: { phase: 'creating', trimmedEtag } }, account);
      if (!started || started === 'inactive') return started;
      action = started;
      await account.checkLease?.();
      try { await backend.create(plan, trimmedEtag); }
      catch (error) {
        const kind = splitWriteError(error);
        await account.checkLease?.();
        if (kind === 'retry') {
          await this.journal.save(action, withResult(action, index, result));
          throw new NotionWorkspaceError('unavailable');
        }
        if (kind === 'rejected') return this.journal.save(action, withResult(action, index, { stage: 'dispatched',
          split: { phase: 'creation-rejected', trimmedEtag } }));
      }
    }
    // The replacement is reconcile-only after an ambiguous POST. Its deterministic ID is used to prove the outcome.
    const verified = await this.#inspectSplit(backend, plan);
    if (verified?.source !== 'trimmed' || verified.sourceEtag !== trimmedEtag) return action;
    if (verified.future?.etag) {
      return this.journal.save(action, withResult(action, index, { stage: 'applied',
        after: seriesEntry(plan.binding, verified.future), split: { phase: 'complete', trimmedEtag } }));
    }
    return action;
  }

  async #undoSplit(initial: JournalAction, index: number, plan: GoogleSeriesSplitPlan, account: AgentAccount): Promise<AgentReply> {
    const messages = agentMessages(account.language);
    const backend = account.workspace.seriesSplits;
    let action = initial;
    let result = action.results[index];
    const progress = result?.split;
    if (!backend || !result || !progress || !['complete', 'creation-rejected', 'removing', 'restoring'].includes(progress.phase)
      || !('trimmedEtag' in progress)) return asReply(messages.undoUnavailable);
    if (account.isActive && !await account.isActive()) return asReply(messages.inactive);
    const { trimmedEtag } = progress;
    const pending = (): AgentReply => ({ text: messages.splitUndoing,
      buttons: [{ text: messages.splitUndoCheckButton, data: `u:${action.id}:${index}` }] });
    let state = await this.#inspectSplit(backend, plan);
    if (!state && result.stage === 'undoing') return pending();
    if (progress.phase !== 'restoring' && (state?.source !== 'trimmed' || state.sourceEtag !== trimmedEtag)) {
      return asReply(messages.staleUndo);
    }

    if (progress.phase === 'complete' || (progress.phase === 'removing' && state?.future)) {
      const futureEtag = result.after?.lastEditedAt;
      if (!futureEtag || state?.future?.etag !== futureEtag) return asReply(messages.staleUndo);
      const removing: MutationResult = { ...result, stage: 'undoing', split: { phase: 'removing', trimmedEtag } };
      const started = await this.#startWrite(action, index, result, removing, account);
      if (!started || started === 'inactive') return asReply(started ? messages.inactive : messages.undoInProgress);
      action = started;
      result = removing;
      await account.checkLease?.();
      try { await backend.remove(plan, trimmedEtag, futureEtag); }
      catch (error) { splitWriteError(error); }
      state = await this.#inspectSplit(backend, plan);
      if (state?.source !== 'trimmed' || state.sourceEtag !== trimmedEtag || state.future) return pending();
    }

    if (state?.source === 'trimmed' && state.sourceEtag === trimmedEtag && !state.future) {
      const started = await this.#startWrite(action, index, result, { ...result, stage: 'undoing',
        split: { phase: 'restoring', trimmedEtag } }, account);
      if (!started || started === 'inactive') return asReply(started ? messages.inactive : messages.undoInProgress);
      action = started;
      await account.checkLease?.();
      try { await backend.restore(plan, trimmedEtag); }
      catch (error) { splitWriteError(error); }
      state = await this.#inspectSplit(backend, plan);
    }
    if (state?.source !== 'restored' || state.future) return pending();
    const saved = await this.journal.save(action, withResult(action, index, { stage: 'undone' }));
    return saved ? asReply(messages.undone(plan.original.title)) : pending();
  }

  async #apply(action: JournalAction, index: number, mutation: Mutation, account: AgentAccount): Promise<JournalAction | 'inactive' | null> {
    const { workspace } = account;
    if (account.isActive && !await account.isActive()) return 'inactive';
    if (mutation.kind === 'change' && isOccurrenceCancellation(mutation)) {
      return this.#applyOccurrenceCancellation(action, index, mutation, account);
    }
    if (mutation.kind === 'change' && mutation.split) return this.#applySplit(action, index, mutation.split, account);
    const actionKey = `${action.id}:${index}`;
    const currentStage = action.results[index]?.stage;
    const noteWork = action.noteWork !== undefined;
    const calendarSchedule = action.calendarSchedule;
    const verifyCreate = noteWork || calendarSchedule !== undefined;
    let input = mutation.kind === 'create' ? mutation.input : undefined;
    if (mutation.kind === 'create' && mutation.peopleFrom?.length) {
      const people = mutation.peopleFrom.map((position) => action.results[position]);
      if (people.some((person) => person?.stage !== 'applied' || person.after?.kind !== 'person')) return action;
      input = { ...mutation.input, peopleIds: [...new Set([...(mutation.input.peopleIds ?? []),
        ...people.flatMap((person) => person?.after?.id ? [person.after.id] : [])])] };
    }
    if (currentStage === 'dispatched') {
      if (verifyCreate && input) {
        const verified = await this.#verifyPersonalCreate(input, actionKey, account, Boolean(calendarSchedule));
        if (verified === 'inactive') return verified;
        return verified ? this.journal.save(action, withResult(action, index, { stage: 'applied', after: verified })) : action;
      }
      if (mutation.kind === 'change' && mutation.before.series) {
        const reconciled = await this.#reconcileChange(workspace, mutation, actionKey);
        return reconciled ? this.journal.save(action, withResult(action, index, { stage: 'applied', after: reconciled })) : action;
      }
      const existing = input ? await workspace.findByAction(input.kind, actionKey, input) : null;
      if (!existing || !input || !matchesCreation(existing, input)) return action;
      return this.journal.save(action, withResult(action, index, { stage: 'applied', after: existing }));
    }

    if (noteWork && !await this.#noteWorkSourceCurrent(action.noteWork, account)) {
      return this.journal.save(action, withResult(action, index, { stage: 'conflict', blockedBy: 'note-changed' }));
    }
    if (calendarSchedule && calendarSchedule.timezone !== account.timezone) {
      return this.journal.save(action, withResult(action, index, { stage: 'conflict' }));
    }
    if (calendarSchedule && input && Date.parse(input.scheduledAt!) <= this.clock()) {
      return this.journal.save(action, withResult(action, index, { stage: 'rejected', blockedBy: 'past-block' }));
    }

    if (mutation.kind === 'change') {
      const current = await this.#currentTarget(workspace, mutation.before);
      if (!current || !sameEntry(current, mutation.before)) {
        return this.journal.save(action, withResult(action, index, { stage: 'conflict' }));
      }
    }
    if (workspace.checkMeetingTime) {
      const scheduleInput = calendarSchedule?.overlapAcknowledged && input?.body ? input : undefined;
      const coScheduled: Entry[] = [];
      if (scheduleInput) {
        for (const [position, sibling] of action.mutations.entries()) {
          if (position >= index) break;
          if (sibling.kind !== 'create' || sibling.input.body !== scheduleInput.body
            || sibling.input.scheduledAt !== scheduleInput.scheduledAt || sibling.input.durationMinutes !== scheduleInput.durationMinutes) continue;
          const result = action.results[position];
          if (result?.stage === 'prepared' || result?.stage === 'dispatched') return action;
          if (result?.stage === 'applied' && result.after) coScheduled.push(result.after);
        }
      }
      const change = input?.kind === 'meeting' && input.destination?.startsWith('google:') && input.scheduledAt
        ? { input, ...(coScheduled.length ? { coScheduled } : {}) }
        : mutation.kind === 'change' && mutation.before.kind === 'meeting' && mutation.before.id.startsWith('gcal:') && !mutation.before.series
          && mutation.changes.scheduledAt && mutation.changes.status !== 'cancelled'
          ? { before: mutation.before, scheduledAt: mutation.changes.scheduledAt } : null;
      if (change) {
        await account.checkLease?.();
        const availability = await workspace.checkMeetingTime(change);
        await account.checkLease?.();
        if (availability !== 'available' && !(availability === 'busy' && action.overlapAllowed)) {
          if (account.isActive && !await account.isActive()) return 'inactive';
          if (availability === 'unlinked') {
            return this.journal.save(action, withResult(action, index, { stage: 'rejected', blockedBy: 'google-unlinked' }));
          }
          if (verifyCreate && availability === 'unavailable') {
            return this.journal.save(action, withResult(action, index, { stage: 'prepared', blockedBy: 'availability-unavailable' }));
          }
          // An explicit meeting time may overlap on purpose, but only after the author confirms. Work blocks keep looking for free time.
          if (availability === 'busy' && !noteWork && !calendarSchedule) {
            return this.journal.save(action, withResult(action, index, { stage: 'prepared', blockedBy: 'busy' }));
          }
          const result: MutationResult = availability === 'conflict' ? { stage: 'conflict' }
            : { stage: 'rejected', blockedBy: availability === 'busy' ? 'busy' : 'availability-unavailable' };
          return this.journal.save(action, withResult(action, index, result));
        }
      }
    }
    const dispatched = await this.#startWrite(action, index, { stage: 'prepared' }, { stage: 'dispatched' }, account);
    if (!dispatched || dispatched === 'inactive') return dispatched;
    await account.checkLease?.();
    if (noteWork && !await this.#noteWorkSourceCurrent(dispatched.noteWork, account)) {
      return this.journal.save(dispatched, withResult(dispatched, index, { stage: 'conflict', blockedBy: 'note-changed' }));
    }
    if (verifyCreate && input?.kind === 'meeting' && Date.parse(input.scheduledAt!) <= this.clock()) {
      return this.journal.save(dispatched, withResult(dispatched, index, { stage: 'rejected', blockedBy: 'past-block' }));
    }
    if (verifyCreate && account.isActive && !await account.isActive()) {
      await this.journal.save(dispatched, withResult(dispatched, index, { stage: 'prepared' }));
      return 'inactive';
    }
    let after: Entry | undefined;
    try {
      after = mutation.kind === 'create'
        ? await workspace.create(input ?? mutation.input, actionKey)
        : await workspace.update(mutation.before, mutation.changes, mutation.before.series ? actionKey : undefined);
      if (mutation.kind === 'change' && mutation.before.series && !matchesSeriesMove(after, mutation)) return dispatched;
    } catch (error) {
      if (error instanceof JobLeaseLostError) throw error;
      await account.checkLease?.();
      if (error instanceof NotionWorkspaceError) {
        if (error.code === 'unavailable') {
          if (verifyCreate) {
            return this.journal.save(dispatched, withResult(dispatched, index, { stage: 'prepared', blockedBy: 'provider-unavailable' }));
          }
          await this.journal.save(dispatched, withResult(dispatched, index, { stage: 'prepared' }));
          throw error;
        }
        if (error.code === 'rejected' || error.code === 'conflict') {
          return this.journal.save(dispatched, withResult(dispatched, index, { stage: error.code }));
        }
      }
      if (mutation.kind === 'change') {
        const reconciled = await this.#reconcileChange(workspace, mutation, actionKey);
        if (!reconciled) return dispatched;
        after = reconciled;
      } else if (!verifyCreate) {
        const existing = input ? await workspace.findByAction(input.kind, actionKey, input).catch(() => null) : null;
        if (!existing || !input || !matchesCreation(existing, input)) return dispatched;
        after = existing;
      }
    }
    const verified = verifyCreate && input ? await this.#verifyPersonalCreate(input, actionKey, account, Boolean(calendarSchedule)) : after;
    if (verified === 'inactive') return verified;
    return verified ? this.journal.save(dispatched, withResult(dispatched, index, { stage: 'applied', after: verified })) : dispatched;
  }

  async #undo(action: JournalAction, index: number, account: AgentAccount): Promise<AgentReply> {
    const messages = agentMessages(account.language);
    const result = action.results[index];
    const mutation = action.mutations[index];
    if (result?.stage === 'undone') return asReply(messages.alreadyUndone);
    if (mutation?.kind === 'change' && mutation.split) return this.#undoSplit(action, index, mutation.split, account);
    if (!mutation || !result?.after || result.after.undoUnavailable || (result.stage !== 'applied' && result.stage !== 'undoing')) return asReply(messages.undoUnavailable);
    const hasDependents = action.mutations.some((item, position) => item.kind === 'create' && item.peopleFrom?.includes(index)
      && ['applied', 'undoing', 'dispatched'].includes(action.results[position]?.stage ?? ''));
    if (hasDependents) return asReply(messages.undoDependentsFirst);
    if (account.isActive && !await account.isActive()) return asReply(messages.inactive);
    const { after } = result;
    const seriesInverse = after.series && mutation.kind === 'change' && mutation.before.scheduledAt
      ? { kind: 'change' as const, before: after, changes: { scheduledAt: mutation.before.scheduledAt } } : null;
    const current = result.stage === 'undoing' && seriesInverse ? null : await this.#currentTarget(account.workspace, after);
    const undoKey = `${action.id}:${index}:undo`;
    const unverifiedUndo = seriesInverse ? messages.seriesUndoUnverified : messages.unverifiedUndo;
    if (result.stage === 'undoing') {
      const undone = seriesInverse ? await this.#reconcileChange(account.workspace, seriesInverse, undoKey)
        : mutation.kind === 'create' ? !current : current && sameEntry(current, { ...mutation.before, lastEditedAt: undefined });
      if (!undone) return asReply(unverifiedUndo);
      await this.journal.save(action, withResult(action, index, { stage: 'undone' }));
      return asReply(messages.undone(after.title));
    }
    if (!current || !sameEntry(current, after)) return asReply(messages.staleUndo);
    const undoing = await this.#startWrite(action, index, result, { ...result, stage: 'undoing' }, account);
    if (undoing === 'inactive') return asReply(messages.inactive);
    if (!undoing) return asReply(messages.undoInProgress);
    await account.checkLease?.();
    try {
      if (mutation.kind === 'create') {
        await account.workspace.archive(current);
      } else {
        const { before, changes } = mutation;
        const restored = await account.workspace.update(current, {
          ...(changes.title !== undefined ? { title: before.title } : {}),
          ...(changes.body !== undefined ? { body: before.body } : {}),
          ...(changes.scheduledAt !== undefined ? { scheduledAt: before.scheduledAt } : {}),
          ...(changes.status !== undefined ? { status: before.status } : {}),
        }, seriesInverse ? undoKey : undefined);
        if (seriesInverse && !matchesSeriesMove(restored, seriesInverse)) return asReply(unverifiedUndo);
      }
    } catch (error) {
      if (error instanceof JobLeaseLostError) throw error;
      await account.checkLease?.();
      if (error instanceof NotionWorkspaceError
        && (error.code === 'conflict' || error.code === 'rejected' || error.code === 'unavailable')) {
        if (!await this.journal.save(undoing, withResult(undoing, index, result))) return asReply(messages.undoInProgress);
        if (error.code === 'unavailable') throw error;
        return asReply(error.code === 'conflict' ? messages.undoConflict : messages.undoRejected);
      }
      if (!seriesInverse || !await this.#reconcileChange(account.workspace, seriesInverse, undoKey)) return asReply(unverifiedUndo);
    }
    await this.journal.save(undoing, withResult(undoing, index, { stage: 'undone' }));
    return asReply(messages.undone(after.title));
  }
}
