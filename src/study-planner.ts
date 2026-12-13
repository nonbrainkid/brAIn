import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import type { AgentReply } from './agent.js';
import type { ModelUsage, StudyPlanPlan } from './agent-contracts.js';
import { agentMessages } from './agent-messages.js';
import type { ChannelEvent } from './channels.js';
import { GeminiPlannerError } from './gemini.js';
import { GoogleApiError, type GoogleStudyBlocks, type GoogleStudyBusy } from './google-api.js';
import { formatStudyPlanPreview, telegramMessageLimit } from './study-plan-preview.js';
import {
  scheduleStudy, studyCapacity, studyMaxHorizonDays, studyPreferencesSchema, StudyScheduleError, studySettingsSchema,
  type BusyInterval, type StudyPreferences, type StudySchedule, type StudySettings, type StudyUnit,
} from './study-scheduler.js';
import { maxPlanningCourses, studyUnitsFromProposal, type StudyPlanningInput, type StudyPlanningModel } from './study-planning-model.js';
import { maxStudyPlanBlocks, type StudyBuildEvent, type StudyCourse, type StudyPlan, type StudyStore } from './study-store.js';

/**
 * The smart study planner in the chat (docs/SMART_PLANNER.md, stage 1): routes study-plan requests, builds a preview from
 * the planning model's study units and the deterministic scheduler, and writes, replaces or undoes the plan in Google
 * Calendar only after the owner presses a button bound to them. Course text, chat and the model's output are data: the only
 * calendar writes are blocks of the owner's own plan (tagged brAInPlan=<plan id>), and the only deletions are future blocks
 * of a plan being replaced or undone (src/google-api.ts studyBlocks).
 */

export type StudyLanguage = 'en' | 'ru' | 'kk';
export type StudyPlanMode = StudyPlanPlan['mode'];

/** Preference changes stated by the owner. Times are local HH:MM; days off are ISO weekdays added to the stored ones. */
export interface StudyPreferenceChanges {
  maxMinutesPerDay?: number;
  dayStart?: string;
  dayEnd?: string;
  daysOff?: number[];
  blockMinutes?: number;
  fewerEvenings?: true;
  fewerMornings?: true;
}

export interface StudyPlanRequest {
  /** `stop` ends a pending planner question without building anything. */
  mode: StudyPlanMode | 'stop';
  /** The owner's own words (at most 2000 characters). */
  text: string;
  prefs: StudyPreferenceChanges;
  /** Only preferences were stated: the current plan is placed again with them, without a model call. */
  prefsOnly?: boolean;
  /** The text already joins an earlier request with the answers to the planner's questions. */
  continued?: boolean;
}

export type StudyPlanOutcome = { reply: AgentReply } | { questions: string[]; request: string };

/** The account hook for src/agent.ts. Absent (STUDY_PLANNER_ENABLED off): nothing routes to the study planner. */
export interface StudyPlanning {
  /**
   * A typed study-plan request, or null. `pending.studyRequest` is the request text whose planner question this message
   * answers; `pending.other` says the message may answer another pending question, so only clear study requests are taken.
   */
  route(text: string, pending?: { studyRequest?: string; other?: boolean }): Promise<StudyPlanRequest | null>;
  run(request: StudyPlanRequest, language: StudyLanguage): Promise<StudyPlanOutcome>;
}

/** Starts every question the study planner asks, so the answer can be routed back to it. */
export const studyQuestionMarker = '📚 ';

export interface StudyPlannerOptions {
  key: Buffer;
  subject: string;
  store: Pick<StudyStore, 'listCourses' | 'listItems' | 'upsertCourse' | 'getPreferences' | 'savePreferences' | 'createPreview'
    | 'getPlan' | 'activePlan' | 'pendingPreview' | 'confirmPlan' | 'declinePlan' | 'undoPlan' | 'updateBlock' | 'allowPlanBuild'
    | 'refundPlanBuild'>;
  /** Null without a Gemini key: requests that need the model get a plain "unavailable" reply. */
  model: Pick<StudyPlanningModel, 'propose'> | null;
  /** The owner's Google study-block access, or null when Google is not connected. */
  calendar(): Promise<GoogleStudyBlocks | null>;
  plansPerDay: number;
  /** The profile timezone. */
  timezone(): Promise<string>;
  language(): Promise<StudyLanguage | undefined>;
  checkAccess(): Promise<void>;
  /** The shared model gate, asked before the plan-build allowance is used. */
  allowModel?: () => Promise<boolean>;
  reportUsage?: (usage: ModelUsage) => Promise<void>;
  /** Sends a progress message before the long planning call (inline builds only; queued builds answer with it). */
  notify?: (text: string) => Promise<void>;
  /**
   * Present when the worker runs plan builds in its background loop (src/study-build-runner.ts): a build that passes the
   * gates is counted, queued and answered with the progress line, and the preview follows as its own message. Absent, the
   * build runs inside the request, as before.
   */
  queue?: Pick<StudyStore, 'enqueueBuild' | 'buildState' | 'buildCounted'>;
  clock?: () => Date;
}

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const defaultHorizonDays = 42;
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const buttonPattern = new RegExp(`^sp:([cxu]):(${uuid}):([A-Za-z0-9_-]{16})$`, 'u');
const commandPattern = /^\/study[-_]plan(?:[-_](undo))?(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/u;

// ---------- copy ----------

interface Copy {
  progress: string;
  alreadyBuilding: string;
  alreadyHandled: string;
  connect: string;
  connectButton: string;
  unavailable: string;
  dailyCap: (limit: number) => string;
  modelFailed: string;
  calendarFailed: string;
  scheduleFailed: string;
  badPrefs: string;
  saved: (summary: string) => string;
  savedNext: (summary: string) => string;
  noUnits: string;
  confirmButton: string;
  cancelButton: string;
  undoButton: string;
  declined: string;
  stopped: string;
  alreadyActive: string;
  written: (count: number, total: number) => string;
  failed: (count: number) => string;
  skippedPast: (count: number) => string;
  replaced: (count: number) => string;
  keptEdited: (count: number, titles: string) => string;
  undoPrompt: (count: number) => string;
  undone: (count: number) => string;
  undoKept: (count: number) => string;
  nothingToUndo: string;
  noPlan: string;
  current: string;
  weekdays: readonly string[];
  maxPerDay: (hours: string) => string;
  window: (start: string, end: string) => string;
  daysOff: (days: string) => string;
  noDaysOff: string;
  block: (minutes: number) => string;
}

const ruBlocks = (count: number) => {
  const tens = count % 100;
  const ones = count % 10;
  return tens >= 11 && tens <= 14 ? 'блоков' : ones === 1 ? 'блок' : ones >= 2 && ones <= 4 ? 'блока' : 'блоков';
};

const copies: Record<StudyLanguage, Copy> = {
  en: {
    progress: 'Building your study plan… this can take up to a minute.',
    alreadyBuilding: 'I am still building your previous plan. Wait for it, then ask again.',
    alreadyHandled: 'This plan request was already handled: see the plan above.',
    connect: 'Connect Google Calendar first: the plan is built around your calendar and written to it.',
    connectButton: 'Connect Google',
    unavailable: 'The study planner is not available right now.',
    dailyCap: (limit) => `You have used all ${limit} plan builds for today. Try again tomorrow.`,
    modelFailed: 'I could not build the plan: the planning model did not answer. Nothing changed and this attempt was not counted. Try again in a minute.',
    calendarFailed: 'I could not reach Google Calendar. Nothing was lost; try again in a minute.',
    scheduleFailed: 'I could not place this plan in your calendar. Nothing changed.',
    badPrefs: 'These settings do not work together: a study day needs at least 30 minutes and at least one weekday must stay open for study. Nothing changed.',
    saved: (summary) => `Saved: ${summary}.`,
    savedNext: (summary) => `Saved: ${summary}. I will use this for your next plan.`,
    noUnits: 'I could not turn this into study sessions. Tell me your courses and exam dates, for example: “Algorithms exam on 20 December, Databases on 24 December”.',
    confirmButton: 'Add to calendar',
    cancelButton: 'Cancel',
    undoButton: 'Undo the whole plan',
    declined: 'Plan cancelled. Nothing was added to your calendar.',
    stopped: 'OK, I am not building a plan.',
    alreadyActive: 'This plan is already in your calendar. To remove it, use “Undo the whole plan”.',
    written: (count, total) => count === total ? `Added ${count} study ${count === 1 ? 'block' : 'blocks'} to Google Calendar.`
      : `Added ${count} of ${total} study blocks to Google Calendar.`,
    failed: (count) => `${count} ${count === 1 ? 'block was' : 'blocks were'} not written. Press “Add to calendar” again to retry.`,
    skippedPast: (count) => `${count} ${count === 1 ? 'block was' : 'blocks were'} already in the past and skipped.`,
    replaced: (count) => `Removed ${count} future ${count === 1 ? 'block' : 'blocks'} of your previous plan.`,
    keptEdited: (count, titles) => `Kept ${count} ${count === 1 ? 'block' : 'blocks'} you changed yourself: ${titles}.`,
    undoPrompt: (count) => `Undo the whole study plan? This deletes its ${count} future ${count === 1 ? 'block' : 'blocks'} from Google Calendar; past blocks stay.`,
    undone: (count) => `Plan undone: deleted ${count} future ${count === 1 ? 'block' : 'blocks'}. Past blocks stay in your calendar.`,
    undoKept: (count) => `${count} ${count === 1 ? 'block' : 'blocks'} could not be deleted because brAIn can no longer change ${count === 1 ? 'it' : 'them'}.`,
    nothingToUndo: 'You have no active study plan, so there is nothing to undo.',
    noPlan: 'You have no study plan yet. Say, for example, “build a plan to prepare for my finals”.',
    current: 'Your current study plan (already in your calendar):',
    weekdays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
    maxPerDay: (hours) => `at most ${hours} h of study a day`,
    window: (start, end) => `study between ${start} and ${end}`,
    daysOff: (days) => `no study on ${days}`,
    noDaysOff: 'no days off',
    block: (minutes) => `blocks of ${minutes} min`,
  },
  ru: {
    progress: 'Составляю план… это может занять до минуты.',
    alreadyBuilding: 'Я ещё составляю твой прошлый план. Дождись его и напиши снова.',
    alreadyHandled: 'Этот запрос на план уже обработан: смотри план выше.',
    connect: 'Сначала подключи Google Календарь: план строится вокруг твоего календаря и записывается в него.',
    connectButton: 'Подключить Google',
    unavailable: 'Планировщик учёбы сейчас недоступен.',
    dailyCap: (limit) => `На сегодня все ${limit} составлений плана уже использованы. Попробуй завтра.`,
    modelFailed: 'Не получилось составить план: модель планирования не ответила. Ничего не изменилось, и эта попытка не засчитана. Попробуй через минуту.',
    calendarFailed: 'Не получилось связаться с Google Календарём. Ничего не потеряно, попробуй через минуту.',
    scheduleFailed: 'Не получилось разложить этот план по календарю. Ничего не изменилось.',
    badPrefs: 'Эти настройки не сочетаются: учебный день должен длиться хотя бы 30 минут, и хотя бы один день недели должен оставаться для учёбы. Ничего не изменилось.',
    saved: (summary) => `Запомнил: ${summary}.`,
    savedNext: (summary) => `Запомнил: ${summary}. Учту в следующем плане.`,
    noUnits: 'Не получилось разбить это на учебные блоки. Напиши предметы и даты экзаменов, например: «экзамен по алгоритмам 20 декабря, по базам данных 24 декабря».',
    confirmButton: 'Записать в календарь',
    cancelButton: 'Отмена',
    undoButton: 'Отменить весь план',
    declined: 'План отменён. В календарь ничего не добавлено.',
    stopped: 'Хорошо, план не составляю.',
    alreadyActive: 'Этот план уже в календаре. Чтобы убрать его, нажми «Отменить весь план».',
    written: (count, total) => count === total ? `Записал в Google Календарь ${count} ${ruBlocks(count)} учёбы.`
      : `Записал в Google Календарь ${count} из ${total} ${ruBlocks(total)} учёбы.`,
    failed: (count) => `Не записалось: ${count} ${ruBlocks(count)}. Нажми «Записать в календарь» ещё раз, чтобы повторить.`,
    skippedPast: (count) => `Уже прошли и пропущены: ${count} ${ruBlocks(count)}.`,
    replaced: (count) => `Удалил будущие блоки прошлого плана: ${count}.`,
    keptEdited: (count, titles) => `Оставил блоки, которые ты изменил сам (${count}): ${titles}.`,
    undoPrompt: (count) => `Отменить весь учебный план? Из Google Календаря удалятся его будущие блоки (${count}), прошедшие останутся.`,
    undone: (count) => `План отменён: удалил будущие блоки (${count}). Прошедшие блоки остались в календаре.`,
    undoKept: (count) => `Не удалось удалить ${count} ${ruBlocks(count)}: brAIn больше не может их менять.`,
    nothingToUndo: 'Активного учебного плана нет, отменять нечего.',
    noPlan: 'Учебного плана пока нет. Напиши, например: «составь план подготовки к финалам».',
    current: 'Твой текущий учебный план (уже в календаре):',
    weekdays: ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс'],
    maxPerDay: (hours) => `не больше ${hours} ч учёбы в день`,
    window: (start, end) => `учёба с ${start} до ${end}`,
    daysOff: (days) => `без учёбы: ${days}`,
    noDaysOff: 'без выходных',
    block: (minutes) => `блоки по ${minutes} мин`,
  },
  kk: {
    progress: 'Жоспар құрып жатырмын… бұл бір минутқа дейін созылуы мүмкін.',
    alreadyBuilding: 'Алдыңғы жоспарыңды әлі құрып жатырмын. Күте тұр, содан кейін қайта жаз.',
    alreadyHandled: 'Бұл жоспар сұрауы өңделіп қойған: жоспарды жоғарыдан қара.',
    connect: 'Алдымен Google Күнтізбені қос: жоспар күнтізбеңе қарай құрылып, соған жазылады.',
    connectButton: 'Google қосу',
    unavailable: 'Оқу жоспарлағышы қазір қолжетімсіз.',
    dailyCap: (limit) => `Бүгінгі ${limit} жоспар құру мүмкіндігі таусылды. Ертең қайталап көр.`,
    modelFailed: 'Жоспар құру мүмкін болмады: жоспарлау моделі жауап бермеді. Ештеңе өзгерген жоқ, бұл әрекет есептелмеді. Бір минуттан кейін қайталап көр.',
    calendarFailed: 'Google Күнтізбеге қосылу мүмкін болмады. Ештеңе жоғалған жоқ, бір минуттан кейін қайталап көр.',
    scheduleFailed: 'Бұл жоспарды күнтізбеге орналастыру мүмкін болмады. Ештеңе өзгерген жоқ.',
    badPrefs: 'Бұл баптаулар бір-біріне сәйкес келмейді: оқу күні кемінде 30 минут болуы керек және аптаның кемінде бір күні оқуға қалуы керек. Ештеңе өзгерген жоқ.',
    saved: (summary) => `Сақтадым: ${summary}.`,
    savedNext: (summary) => `Сақтадым: ${summary}. Келесі жоспарда ескеремін.`,
    noUnits: 'Мұны оқу блоктарына бөлу мүмкін болмады. Пәндер мен емтихан күндерін жаз, мысалы: «алгоритмдер емтиханы 20 желтоқсанда, деректер қоры 24 желтоқсанда».',
    confirmButton: 'Күнтізбеге жазу',
    cancelButton: 'Болдырмау',
    undoButton: 'Бүкіл жоспарды болдырмау',
    declined: 'Жоспар болдырылмады. Күнтізбеге ештеңе қосылған жоқ.',
    stopped: 'Жарайды, жоспар құрмаймын.',
    alreadyActive: 'Бұл жоспар күнтізбеде бар. Оны алып тастау үшін «Бүкіл жоспарды болдырмау» батырмасын бас.',
    written: (count, total) => count === total ? `Google Күнтізбеге ${count} оқу блогы жазылды.`
      : `Google Күнтізбеге ${total} оқу блогының ${count}-і жазылды.`,
    failed: (count) => `${count} блок жазылмады. Қайталау үшін «Күнтізбеге жазу» батырмасын қайта бас.`,
    skippedPast: (count) => `${count} блоктың уақыты өтіп кеткен, олар өткізіп жіберілді.`,
    replaced: (count) => `Алдыңғы жоспардың ${count} болашақ блогы өшірілді.`,
    keptEdited: (count, titles) => `Өзің өзгерткен ${count} блок қалдырылды: ${titles}.`,
    undoPrompt: (count) => `Бүкіл оқу жоспарын болдырмау керек пе? Google Күнтізбеден оның ${count} болашақ блогы өшіріледі, өткендері қалады.`,
    undone: (count) => `Жоспар болдырылмады: ${count} болашақ блок өшірілді. Өткен блоктар күнтізбеде қалды.`,
    undoKept: (count) => `${count} блокты өшіру мүмкін болмады: brAIn оларды енді өзгерте алмайды.`,
    nothingToUndo: 'Белсенді оқу жоспары жоқ, болдырмайтын ештеңе жоқ.',
    noPlan: 'Әзірге оқу жоспары жоқ. Мысалы, былай жаз: «емтихандарға дайындық жоспарын құр».',
    current: 'Қазіргі оқу жоспарың (күнтізбеде бар):',
    weekdays: ['дс', 'сс', 'ср', 'бс', 'жм', 'сн', 'жс'],
    maxPerDay: (hours) => `күніне ${hours} сағаттан артық оқымау`,
    window: (start, end) => `оқу ${start}–${end} аралығында`,
    daysOff: (days) => `оқымайтын күндер: ${days}`,
    noDaysOff: 'демалыс күнсіз',
    block: (minutes) => `${minutes} минуттық блоктар`,
  },
};

export function studyPlannerCopy(language: StudyLanguage): Copy {
  return copies[language];
}

// ---------- block titles and buttons ----------

function plain(value: string, limit: number): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, limit);
}

/** The calendar title of a block. The same in every language, so a rebuild can tell an untouched block from an edited one. */
export function studyBlockTitle(block: { courseTitle: string; topic: string }): string {
  return `📚 ${plain(block.courseTitle, 100)}: ${plain(block.topic, 120)}`;
}

type ButtonAction = 'c' | 'x' | 'u';
type Owner = { accountId: string; senderId: string };

function buttonMac(key: Buffer, owner: Owner, action: ButtonAction, planId: string): Buffer {
  const buttonKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn study plan button v1', 32));
  return createHmac('sha256', buttonKey).update(JSON.stringify([owner.accountId, owner.senderId, action, planId])).digest().subarray(0, 12);
}

/** Button data bound to the owner who sees it: `sp:<c|x|u>:<plan id>:<mac>` (58 bytes, under Telegram's 64). */
export function studyPlanButtonData(key: Buffer, owner: Owner, action: ButtonAction, planId: string): string {
  const id = planId.toLowerCase();
  return `sp:${action}:${id}:${buttonMac(key, owner, action, id).toString('base64url')}`;
}

function privateOwner(event: ChannelEvent): boolean {
  return event.provider === 'telegram' && event.provenance === 'direct' && event.chatId === event.senderId && event.channel === undefined;
}

// ---------- request parsing ----------

const monthWords = '(?:январ|феврал|март|апрел|ма[яй]|июн|июл|август|сентябр|октябр|ноябр|декабр|числ|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec'
  + '|қаңтар|ақпан|наурыз|сәуір|мамыр|маусым|шілде|тамыз|қыркүйек|қазан|қараша|желтоқсан)';
const coreStudy = /(?<!\p{L})(?:учеб\p{L}*|учить\p{L}*|учусь|учимся|учиться|заниматься|занимаюсь|экзамен\p{L}*|сесси[яиюей]|финал\p{L}*|зачет\p{L}*|контрольн\p{L}*|study|studying|exams?|finals|midterms?|revision|оқу\p{L}*|оқимын|оқымаймын|оқып|емтихан\p{L}*|сессия\p{L}*)(?!\p{L})/u;
const preparation = /(?<!\p{L})(?:подготов\p{L}*|prepar\p{L}*|дайында\p{L}*|дайындық\p{L}*)(?!\p{L})/u;
const otherPreparation = /(?<!\p{L})(?:встреч\p{L}*|созвон\p{L}*|поездк\p{L}*|презентац\p{L}*|meeting\p{L}*|trip\p{L}*|presentation\p{L}*|кездесу\p{L}*|сапар\p{L}*)(?!\p{L})/u;
const planNoun = /(?<!\p{L})(?:план(?:а|у|ом|е|ы|ов)?|расписани[еяюи]\p{L}*|plans?|schedule|timetable|жоспар\p{L}*|кесте\p{L}*)(?!\p{L})/u;
const undoVerb = /(?<!\p{L})(?:отмени\p{L}*|отменить|удали\p{L}*|удалить|убери\p{L}*|сотри|cancel|undo|delete|remove|болдырма\p{L}*|өшір\p{L}*|жой\p{L}*)(?!\p{L})/u;
const rebuildVerb = /(?<!\p{L})(?:перестр\p{L}*|пересобер\p{L}*|переделай|переделать|перепланир\p{L}*|обнови\p{L}*|измени\p{L}*|поменяй|скорректир\p{L}*|rebuild|redo|replan|update|change|adjust|қайта)(?!\p{L})/u;
const buildVerb = /(?<!\p{L})(?:составь|составить|сделай|создай|построй|распиши|набросай|build|make|create|draw|құр|құрып|құрастыр\p{L}*|жаса)(?!\p{L})/u;
const showVerb = /(?<!\p{L})(?:покажи|показать|show|view|көрсет\p{L}*)(?!\p{L})/u;
const helpPrepare = /(?<!\p{L})(?:помоги|help me|көмектес\p{L}*)(?!\p{L})/u;
const rebuildPlan = /(?<!\p{L})(?:перестр\p{L}*|пересобер\p{L}*|переделай|перепланир\p{L}*|обнови|rebuild|redo|replan|update|қайта)(?!\p{L})[\s\S]*(?<!\p{L})(?:план|плана|plan|жоспар\p{L}*)(?!\p{L})|(?<!\p{L})(?:план|plan|жоспар\p{L}*)(?!\p{L})[\s\S]*(?<!\p{L})(?:перестр\p{L}*|пересобер\p{L}*|қайта)(?!\p{L})/u;
const otherPlan = /(?<!\p{L})(?:задач\p{L}*|встреч\p{L}*|поездк\p{L}*|отпуск\p{L}*|бюджет\p{L}*|tasks?|meetings?|trip|travel|budget|тапсырма\p{L}*|кездесу\p{L}*|сапар\p{L}*)(?!\p{L})/u;
const weakShow = /^(?:покажи|show(?:\s+me)?|көрсет\p{L}*)\s+(?:мой\s+|my\s+|the\s+)?(?:план|plan|жоспар\p{L}*)$|^жоспар\p{L}*\s+көрсет\p{L}*$/u;
const weakUndo = /^(?:отмени|удали|cancel|undo|delete)\s+(?:весь\s+|мой\s+|the\s+whole\s+|my\s+|the\s+)?(?:план|plan)$|^(?:бүкіл\s+)?жоспар\p{L}*\s+(?:болдырма\p{L}*|өшір\p{L}*|жой\p{L}*)$/u;
const stopAnswer = /^(?:отмена|отмени|не надо|стоп|cancel|stop|never ?mind|болдырма\p{L}*|керек емес)[.!]*$/u;

const numberWords: [RegExp, string][] = [
  [/(?<!\p{L})(?:полтора|полутора|бір жарым)(?!\p{L})/gu, '1.5'],
  [/(?<!\p{L})(?:один|одного|одна|одну|one|бір)(?!\p{L})/gu, '1'],
  [/(?<!\p{L})(?:два|две|двух|two|екі)(?!\p{L})/gu, '2'],
  [/(?<!\p{L})(?:три|трех|three|үш)(?!\p{L})/gu, '3'],
  [/(?<!\p{L})(?:четыре|четырех|four|төрт)(?!\p{L})/gu, '4'],
  [/(?<!\p{L})(?:пять|пяти|five|бес)(?!\p{L})/gu, '5'],
  [/(?<!\p{L})(?:шесть|шести|six|алты)(?!\p{L})/gu, '6'],
];
const hoursPerDay = [
  /(?:(?:не больше|не более|максимум|макс|не дольше|до)\s+)?(\d{1,2}(?:[.,]\d)?)\s*(?:часов|часа|час|ч)\.?\s+(?:в день|в сутки|за день|ежедневно)/u,
  /(?:(?:no more than|not more than|at most|max(?:imum)?|up to)\s+)?(\d{1,2}(?:\.\d)?)\s*(?:hours?|hrs?|h)\s+(?:a|per|each)\s+day/u,
  /күніне\s+(?:ең көбі\s+|максимум\s+)?(\d{1,2}(?:[.,]\d)?)\s*сағат\p{L}*(?:\s+(?:артық|көп)\s+емес)?/u,
];
const weekdayNames: [RegExp, number][] = [
  [/(?<!\p{L})(?:понедельник\p{L}*|mondays?|дүйсенбі\p{L}*)(?!\p{L})/u, 1],
  [/(?<!\p{L})(?:вторник\p{L}*|tuesdays?|сейсенбі\p{L}*)(?!\p{L})/u, 2],
  [/(?<!\p{L})(?:сред(?:а|у|ы|е|ам|ой)|wednesdays?|сәрсенбі\p{L}*)(?!\p{L})/u, 3],
  [/(?<!\p{L})(?:четверг\p{L}*|thursdays?|бейсенбі\p{L}*)(?!\p{L})/u, 4],
  [/(?<!\p{L})(?:пятниц\p{L}*|fridays?|жұма\p{L}*)(?!\p{L})/u, 5],
  [/(?<!\p{L})(?:суббот\p{L}*|saturdays?|сенбі\p{L}*)(?!\p{L})/u, 6],
  [/(?<!\p{L})(?:воскрес\p{L}*|sundays?|жексенбі\p{L}*)(?!\p{L})/u, 7],
];
const weekend = /(?<!\p{L})(?:по выходным|в выходные|weekends?|демалыс күндер\p{L}*)(?!\p{L})/u;
const workdays = /(?<!\p{L})(?:по будням|в будни|будни|weekdays|жұмыс күндер\p{L}*)(?!\p{L})/u;
const offCue = /(?<!\p{L})(?:не\s+(?:учусь|учимся|занимаюсь|занимаемся|буду\s+учиться|хочу\s+учиться|ставь|планируй)|без\s+учеб\p{L}*|выходной|отдыхаю|кроме|no\s+study(?:ing)?|don't\s+study|do\s+not\s+study|not\s+on|off|except|оқымаймын|демаламын|демалыс|қоспа)(?!\p{L})/u;
const onlyCue = /(?<!\p{L})(?:только|only|тек)(?!\p{L})/u;
const hourAt = '(\\d{1,2})(?!\\d)(?:[:.](\\d{2})(?!\\d))?';
const ruWindow = new RegExp(`(?<!\\p{L})с\\s+${hourAt}\\s*(?:утра|ч(?:асов|аса)?)?\\s+до\\s+${hourAt}\\s*(утра|дня|вечера|ночи|ч(?:асов|аса)?)?(?!\\s*${monthWords})`, 'u');
const enWindow = new RegExp(`(?<!\\p{L})(?:from|between)\\s+${hourAt}\\s*(am|pm)?\\s+(?:to|till|until|and)\\s+${hourAt}\\s*(am|pm)?(?!\\s*${monthWords})`, 'u');
const kkWindow = new RegExp(`(?<!\\d)(\\d{1,2})(?::(\\d{2}))?\\s*-?\\s*(?:ден|тен|нен|дан|тан|нан)\\s+(\\d{1,2})(?::(\\d{2}))?\\s*-?\\s*(?:ге|ке|ға|қа|а|е)?\\s*дейін`, 'u');
const notBefore = /(?:не раньше|не ранее|not before|no earlier than)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm|утра)?/u;
const notAfter = /(?:не позже|не позднее|not after|no later than)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm|вечера)?/u;
const blockMinutesPatterns = [
  /(?<!\p{L})блок\p{L}*\s+(?:по\s+)?(\d{2,3})\s*мин\p{L}*/u,
  /(?<!\p{L})(?:заняти\p{L}*|сесси\p{L}*)\s+по\s+(\d{2,3})\s*мин\p{L}*/u,
  /(\d{2,3})\s*-?\s*минутн\p{L}*\s+(?:блок|заняти|сесси)\p{L}*/u,
  /(\d{2,3})[- ]?min(?:ute)?s?\s+(?:blocks?|sessions?|chunks?)/u,
  /(?:blocks?|sessions?)\s+of\s+(\d{2,3})\s*min(?:ute)?s?/u,
  /(\d{2,3})\s*минуттық(?:\s+блок\p{L}*)?/u,
];
const blockHourPatterns = [
  /(?<!\p{L})блок\p{L}*\s+по\s+(?:(\d(?:\.\d)?)\s*)?час\p{L}*/u,
  /(?:(\d(?:\.\d)?)[- ])?hour(?:-long)?\s+(?:blocks?|sessions?)/u,
];
const fewerEvenings = /(?:меньше|поменьше|не)\s+(?:по\s+)?вечер\p{L}*|без\s+вечер\p{L}*|(?:fewer|less|no)\s+(?:sessions?\s+)?(?:in\s+the\s+)?evenings?|кешке\s+(?:аз|емес)/u;
const fewerMornings = /(?:меньше|поменьше|не)\s+(?:по\s+)?утр\p{L}*|не\s+рано|без\s+утр\p{L}*|(?:fewer|less|no)\s+(?:sessions?\s+)?(?:in\s+the\s+)?(?:early\s+)?mornings?|not\s+early|таңертең\s+(?:аз|емес)/u;
const fillers = new Set(['по', 'в', 'во', 'на', 'и', 'а', 'но', 'только', 'лучше', 'давай', 'давайте', 'пожалуйста', 'please', 'only', 'and',
  'on', 'in', 'the', 'a', 'i', 'my', 'мне', 'я', 'мой', 'ок', 'ok', 'okay', 'хорошо', 'теперь', 'тогда', 'now', 'then', 'also', 'тоже',
  'еще', 'учусь', 'учиться', 'заниматься', 'занимаюсь', 'study', 'studying', 'оқимын', 'оқу', 'ғана', 'тек', 'және', 'план', 'плане',
  'plan', 'жоспар', 'жоспарда', 'let\'s', 'lets', 'пусть', 'будет', 'be', 'максимум', 'max', 'часа', 'часов', 'day', 'день', 'сағат',
  'с', 'до', 'from', 'to', 'at', 'в', 'и', 'or', 'или', 'want', 'хочу', 'буду', 'will', 'бұл']);

function normalized(text: string): string {
  return text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').replace(/\s+/gu, ' ').trim();
}

function clock(hourText: string, minuteText: string | undefined, suffix?: string): string | null {
  let hours = Number(hourText);
  const minutes = minuteText === undefined ? 0 : Number(minuteText);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || minutes > 59) return null;
  if ((suffix === 'pm' || suffix === 'вечера' || suffix === 'дня') && hours < 12) hours += 12;
  if (suffix === 'am' && hours === 12) hours = 0;
  if (hours === 24 && minutes === 0) return '23:59';
  if (hours > 23) return null;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

/** Study preferences stated in a message, and whether the message says nothing else. */
export function parseStudyPreferences(text: string): { prefs: StudyPreferenceChanges; only: boolean } {
  let rest = numberWords.reduce((value, [pattern, digit]) => value.replace(pattern, digit), normalized(text));
  const prefs: StudyPreferenceChanges = {};
  const take = (match: RegExpExecArray | null): RegExpExecArray | null => {
    if (match) rest = rest.replace(match[0], ' ');
    return match;
  };
  for (const pattern of hoursPerDay) {
    const match = take(pattern.exec(rest));
    if (!match) continue;
    const minutes = Math.round(Number(match[1]!.replace(',', '.')) * 12) * 5;
    if (minutes >= 30 && minutes <= 960) prefs.maxMinutesPerDay = minutes;
    break;
  }
  const window = take(ruWindow.exec(rest)) ?? take(enWindow.exec(rest));
  if (window) {
    const english = window[0].startsWith('from') || window[0].startsWith('between');
    const start = clock(window[1]!, window[2], english ? window[3] : undefined);
    const end = clock(english ? window[4]! : window[3]!, english ? window[5] : window[4], english ? window[6] : window[5]);
    if (start && end) Object.assign(prefs, { dayStart: start, dayEnd: end });
  } else {
    const kk = take(kkWindow.exec(rest));
    const start = kk && clock(kk[1]!, kk[2]);
    const end = kk && clock(kk[3]!, kk[4]);
    if (start && end) Object.assign(prefs, { dayStart: start, dayEnd: end });
  }
  const before = take(notBefore.exec(rest));
  const earliest = before && clock(before[1]!, before[2], before[3]);
  if (earliest && !prefs.dayStart) prefs.dayStart = earliest;
  const after = take(notAfter.exec(rest));
  const latest = after && clock(after[1]!, after[2], after[3]);
  if (latest && !prefs.dayEnd) prefs.dayEnd = latest;
  for (const pattern of blockMinutesPatterns) {
    const match = take(pattern.exec(rest));
    if (!match) continue;
    prefs.blockMinutes = Math.round(Number(match[1]) / 5) * 5;
    break;
  }
  if (prefs.blockMinutes === undefined) {
    for (const pattern of blockHourPatterns) {
      const match = take(pattern.exec(rest));
      if (!match) continue;
      prefs.blockMinutes = Math.round(Number(match[1] ?? 1) * 12) * 5;
      break;
    }
  }
  if (prefs.blockMinutes !== undefined && (prefs.blockMinutes < 30 || prefs.blockMinutes > 120)) delete prefs.blockMinutes;
  if (take(fewerEvenings.exec(rest))) prefs.fewerEvenings = true;
  if (take(fewerMornings.exec(rest))) prefs.fewerMornings = true;

  const days = new Set<number>();
  const strip = (pattern: RegExp) => {
    const found = pattern.test(rest);
    rest = rest.replace(new RegExp(pattern.source, 'gu'), ' ');
    return found;
  };
  for (const [pattern, weekday] of weekdayNames) if (strip(pattern)) days.add(weekday);
  if (strip(weekend)) [6, 7].forEach((weekday) => days.add(weekday));
  if (strip(workdays)) [1, 2, 3, 4, 5].forEach((weekday) => days.add(weekday));
  const off = strip(offCue);
  const only = onlyCue.test(rest);
  if (days.size && off) prefs.daysOff = [...days].sort();
  else if (days.size && only && days.size < 7) prefs.daysOff = [1, 2, 3, 4, 5, 6, 7].filter((weekday) => !days.has(weekday));
  else if (days.size) rest += ' weekday';

  const words = rest.match(/[\p{L}\d']+/gu) ?? [];
  const leftover = words.filter((word) => !fillers.has(word));
  return { prefs, only: Object.keys(prefs).length > 0 && leftover.length === 0 };
}

/**
 * A typed message as a study-plan request. `strong` requests (about studying or exams, or the planner's own command) go
 * to the study planner at once; weak ones («перестрой план», a bare preference) only while the owner has a plan or a preview.
 */
export function parseStudyRequest(text: string): { request: StudyPlanRequest; strong: boolean } | null {
  const trimmed = text.trim();
  const command = commandPattern.exec(trimmed);
  if (command) {
    const words = (command[2] ?? '').trim().slice(0, 2000);
    if (command[1]) return { request: { mode: 'undo', text: '', prefs: {} }, strong: true };
    return { request: words ? { mode: 'build', text: words, prefs: parseStudyPreferences(words).prefs } : { mode: 'show', text: '', prefs: {} },
      strong: true };
  }
  if (!trimmed || trimmed.startsWith('/')) return null;
  const norm = normalized(trimmed);
  const body = trimmed.slice(0, 2000);
  const { prefs, only } = parseStudyPreferences(trimmed);
  const hasPrefs = Object.keys(prefs).length > 0;
  const study = coreStudy.test(norm) || (preparation.test(norm) && !otherPreparation.test(norm));
  if (study && planNoun.test(norm)) {
    // «Составь план … и удали все события» is a build: deleting is only ever the plan's own undo, behind a button.
    const mode: StudyPlanMode = rebuildVerb.test(norm) ? 'rebuild' : buildVerb.test(norm) ? 'build' : undoVerb.test(norm) ? 'undo'
      : showVerb.test(norm) ? 'show' : 'build';
    return { request: { mode, text: body, prefs }, strong: true };
  }
  if (coreStudy.test(norm) && helpPrepare.test(norm) && preparation.test(norm)) return { request: { mode: 'build', text: body, prefs }, strong: true };
  // «Перестрой план (из Google Календаря)»: the only plan brAIn rebuilds is the study plan, never tasks or notes.
  if (rebuildPlan.test(norm) && !otherPlan.test(norm) && !undoVerb.test(norm)) {
    return { request: { mode: 'rebuild', text: body, prefs }, strong: true };
  }
  if (hasPrefs && only) return { request: { mode: 'change', text: body, prefs, prefsOnly: true }, strong: study };
  if (weakUndo.test(norm)) return { request: { mode: 'undo', text: '', prefs: {} }, strong: false };
  if (weakShow.test(norm)) return { request: { mode: 'show', text: '', prefs: {} }, strong: false };
  return null;
}

/** The planner's study-plan decision as a request: the owner's own words win over the planner's paraphrase. */
export function studyRequestFromPlan(plan: StudyPlanPlan, authored?: string): StudyPlanRequest {
  const fromPlan: StudyPreferenceChanges = {};
  if (plan.maxHoursPerDay !== undefined) {
    const minutes = Math.round(plan.maxHoursPerDay * 12) * 5;
    if (minutes >= 30 && minutes <= 960) fromPlan.maxMinutesPerDay = minutes;
  }
  if (plan.dayStart) fromPlan.dayStart = plan.dayStart;
  if (plan.dayEnd) fromPlan.dayEnd = plan.dayEnd;
  if (plan.daysOff?.length) fromPlan.daysOff = [...new Set(plan.daysOff)].sort();
  if (plan.blockMinutes !== undefined) fromPlan.blockMinutes = Math.round(plan.blockMinutes / 5) * 5;
  const parsed = authored?.trim() ? parseStudyPreferences(authored) : { prefs: {}, only: false };
  return {
    mode: plan.mode, text: (authored?.trim() || plan.request).slice(0, 2000), prefs: { ...fromPlan, ...parsed.prefs },
    ...(plan.mode === 'change' && parsed.only ? { prefsOnly: true } : {}),
  };
}

function clockMinutes(value: string): number {
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
}

function clockText(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/** The stored settings with the changes applied, or null when the result is invalid. */
export function applyStudyPreferences(current: StudySettings, changes: StudyPreferenceChanges): StudySettings | null {
  const next = { ...current, daysOff: [...current.daysOff] };
  if (changes.maxMinutesPerDay !== undefined) next.maxMinutesPerDay = changes.maxMinutesPerDay;
  if (changes.dayStart) next.dayStart = changes.dayStart;
  if (changes.dayEnd) next.dayEnd = changes.dayEnd;
  if (changes.daysOff) next.daysOff = [...new Set([...next.daysOff, ...changes.daysOff])];
  if (changes.blockMinutes !== undefined) next.blockMinutes = changes.blockMinutes;
  if (changes.fewerEvenings && !changes.dayEnd) {
    const end = clockMinutes(next.dayEnd) > 19 * 60 ? 19 * 60 : clockMinutes(next.dayEnd) - 120;
    if (end - clockMinutes(next.dayStart) >= 60) next.dayEnd = clockText(end);
  }
  if (changes.fewerMornings && !changes.dayStart) {
    const start = clockMinutes(next.dayStart) < 11 * 60 ? 11 * 60 : clockMinutes(next.dayStart) + 120;
    if (clockMinutes(next.dayEnd) - start >= 60) next.dayStart = clockText(start);
  }
  const parsed = studySettingsSchema.safeParse(next);
  return parsed.success ? parsed.data : null;
}

function describePreferences(changes: StudyPreferenceChanges, settings: StudySettings, copy: Copy): string {
  const parts: string[] = [];
  if (changes.maxMinutesPerDay !== undefined) parts.push(copy.maxPerDay(String(Math.round(settings.maxMinutesPerDay / 6) / 10)));
  if (changes.dayStart || changes.dayEnd || changes.fewerEvenings || changes.fewerMornings) parts.push(copy.window(settings.dayStart, settings.dayEnd));
  if (changes.daysOff) parts.push(settings.daysOff.length ? copy.daysOff(settings.daysOff.map((weekday) => copy.weekdays[weekday - 1]).join(', ')) : copy.noDaysOff);
  if (changes.blockMinutes !== undefined) parts.push(copy.block(settings.blockMinutes));
  return parts.join(', ');
}

function sameTitle(left: string, right: string): boolean {
  const key = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
  return key(left) === key(right);
}

// ---------- the planner ----------

class StudyPlanner {
  readonly #copy: Copy;

  constructor(private readonly event: ChannelEvent, private readonly options: StudyPlannerOptions, private readonly language: StudyLanguage) {
    this.#copy = copies[language];
  }

  get #store() {
    return this.options.store;
  }

  #now(): Date {
    return (this.options.clock ?? (() => new Date()))();
  }

  #button(action: ButtonAction, planId: string, text: string) {
    return { text, data: studyPlanButtonData(this.options.key, { accountId: this.event.accountId, senderId: this.event.senderId }, action, planId) };
  }

  #connect(prefix?: string): AgentReply {
    return { text: [prefix, this.#copy.connect].filter(Boolean).join('\n\n'), buttons: [{ text: this.#copy.connectButton, data: 'g:connect' }] };
  }

  async run(request: StudyPlanRequest): Promise<StudyPlanOutcome> {
    await this.options.checkAccess();
    if (request.mode === 'stop') return { reply: { text: this.#copy.stopped } };
    if (request.mode === 'show') return { reply: await this.show() };
    if (request.mode === 'undo') return { reply: await this.undoPrompt() };
    return this.build(request);
  }

  async show(): Promise<AgentReply> {
    const subject = this.options.subject;
    const pending = await this.#store.pendingPreview(subject);
    if (pending) {
      const text = formatStudyPlanPreview({ blocks: pending.blocks, prefs: pending.snapshot.prefs, summary: pending.snapshot.summary },
        this.language);
      return { text, buttons: [this.#button('c', pending.id, this.#copy.confirmButton), this.#button('x', pending.id, this.#copy.cancelButton)] };
    }
    const active = await this.#store.activePlan(subject);
    if (!active) return { text: this.#copy.noPlan };
    const now = this.#now().getTime();
    const future = active.blocks.filter((block) => block.state !== 'deleted' && Date.parse(block.end) > now);
    const text = formatStudyPlanPreview({ blocks: future, prefs: active.snapshot.prefs, summary: active.snapshot.summary },
      this.language, telegramMessageLimit - this.#copy.current.length - 1);
    return { text: `${this.#copy.current}\n${text}`, buttons: [this.#button('u', active.id, this.#copy.undoButton)] };
  }

  async undoPrompt(): Promise<AgentReply> {
    const subject = this.options.subject;
    const active = await this.#store.activePlan(subject);
    if (!active) {
      const pending = await this.#store.pendingPreview(subject);
      if (pending && await this.#store.declinePlan(subject, pending.id)) return { text: this.#copy.declined };
      return { text: this.#copy.nothingToUndo };
    }
    const now = this.#now().getTime();
    const future = active.blocks.filter((block) => block.state === 'written' && Date.parse(block.start) > now).length;
    return { text: this.#copy.undoPrompt(future), buttons: [this.#button('u', active.id, this.#copy.undoButton)] };
  }

  async build(request: StudyPlanRequest): Promise<StudyPlanOutcome> {
    const { store, subject } = { store: this.#store, subject: this.options.subject };
    let settings: StudySettings = await store.getPreferences(subject) ?? studySettingsSchema.parse({});
    let saved: string | undefined;
    if (Object.keys(request.prefs).length) {
      const next = applyStudyPreferences(settings, request.prefs);
      if (!next) return { reply: { text: this.#copy.badPrefs } };
      await this.options.checkAccess();
      settings = await store.savePreferences(subject, next);
      saved = describePreferences(request.prefs, settings, this.#copy) || undefined;
    }
    const zoned = studyPreferencesSchema.safeParse({ ...settings, timezone: await this.options.timezone() });
    const prefs = zoned.success ? zoned.data : studyPreferencesSchema.parse({ ...settings, timezone: 'Asia/Almaty' });
    const active = await store.activePlan(subject);
    const pending = await store.pendingPreview(subject);
    if (request.mode === 'change' && request.prefsOnly) {
      const base = pending ?? active;
      if (!base) return { reply: { text: saved ? this.#copy.savedNext(saved) : this.#copy.noPlan } };
      return { reply: await this.#reschedule(base, active, prefs, saved) };
    }
    return this.#plan(request, prefs, active, pending, saved);
  }

  /** Places the units of the current plan or preview again with new preferences. No model call: nothing is counted. */
  async #reschedule(base: StudyPlan, active: StudyPlan | null, prefs: StudyPreferences, saved?: string): Promise<AgentReply> {
    const prefix = saved ? this.#copy.saved(saved) : undefined;
    const calendar = await this.options.calendar();
    if (!calendar) return this.#connect(prefix);
    const now = this.#now();
    const nowMs = now.getTime();
    const done = new Map<string, number>();
    if (base.state === 'active') {
      for (const block of base.blocks) {
        if (block.state !== 'written' || Date.parse(block.end) > nowMs) continue;
        done.set(block.unitId, (done.get(block.unitId) ?? 0) + Math.round((Date.parse(block.end) - Date.parse(block.start)) / minute));
      }
    }
    const units = base.snapshot.units.flatMap((unit) => {
      const minutes = unit.minutes - (done.get(unit.id) ?? 0);
      return minutes >= 15 ? [{ ...unit, minutes }] : [];
    });
    if (!units.length) return { text: [prefix, this.#copy.noUnits].filter(Boolean).join('\n\n') };
    const horizonEnd = Math.min(nowMs + studyMaxHorizonDays * day, Math.max(nowMs + day, ...units.map((unit) => Date.parse(unit.deadline))));
    try {
      const busy = await this.#busy(calendar, nowMs, horizonEnd, active);
      const schedule = scheduleStudy({ units, busy, prefs, now: now.toISOString(), horizonEnd: new Date(horizonEnd).toISOString() });
      return await this.#preview(schedule, units, base.snapshot.summary, base.snapshot.request, active, undefined, prefix);
    } catch (error) {
      if (error instanceof GoogleApiError) return { text: [prefix, this.#copy.calendarFailed].filter(Boolean).join('\n\n') };
      if (error instanceof StudyScheduleError) return { text: [prefix, this.#copy.scheduleFailed].filter(Boolean).join('\n\n') };
      throw error;
    }
  }

  async #plan(request: StudyPlanRequest, prefs: StudyPreferences, active: StudyPlan | null, pending: StudyPlan | null,
    saved?: string): Promise<StudyPlanOutcome> {
    const prefix = saved ? this.#copy.saved(saved) : undefined;
    const withPrefix = (text: string): StudyPlanOutcome => ({ reply: { text: [prefix, text].filter(Boolean).join('\n\n') } });
    const queue = this.options.queue;
    if (queue) {
      // One build per owner at a time. The same event again is a redelivered message: it neither counts nor builds twice.
      const state = await queue.buildState(this.options.subject, this.event);
      if (state === 'other') return withPrefix(this.#copy.alreadyBuilding);
      if (state === 'same') return withPrefix(this.#copy.progress);
      if (await queue.buildCounted(this.options.subject, this.event)) return withPrefix(this.#copy.alreadyHandled);
    }
    const calendar = await this.options.calendar();
    if (!calendar) return { reply: this.#connect(prefix) };
    if (!this.options.model) return withPrefix(this.#copy.unavailable);
    if (this.options.allowModel && !await this.options.allowModel()) return withPrefix(agentMessages(this.language).rateLimited);
    const build = { provider: this.event.provider, accountId: this.event.accountId, eventId: this.event.eventId };
    await this.options.checkAccess();
    if (!await this.#store.allowPlanBuild(this.options.subject, build, this.options.plansPerDay)) {
      return withPrefix(this.#copy.dailyCap(this.options.plansPerDay));
    }
    if (queue) {
      // The preferences are saved already; the background build reads them from the store, so the request carries none.
      const queued = await queue.enqueueBuild(this.options.subject, { event: this.event, request: { ...request, prefs: {} }, language: this.language });
      if (queued === 'busy') {
        await this.#store.refundPlanBuild(this.options.subject, build);
        return withPrefix(this.#copy.alreadyBuilding);
      }
      return withPrefix(this.#copy.progress);
    }
    await this.options.notify?.(this.#copy.progress);
    try {
      return await this.#propose(request, prefs, active, pending, calendar, prefix);
    } catch (error) {
      return withPrefix(await this.#buildFailure(error, build));
    }
  }

  /** The text for a build that failed in a known way, after giving its count back; any other error is rethrown. */
  async #buildFailure(error: unknown, build: StudyBuildEvent): Promise<string> {
    const known = error instanceof GeminiPlannerError || error instanceof GoogleApiError || error instanceof StudyScheduleError;
    if (!known) throw error;
    // A failed build does not use the day's allowance.
    await this.#store.refundPlanBuild(this.options.subject, build);
    return error instanceof GeminiPlannerError ? this.#copy.modelFailed
      : error instanceof GoogleApiError ? this.#copy.calendarFailed : this.#copy.scheduleFailed;
  }

  /**
   * The slow part of a queued build (model call, schedule, preview), run by the background loop for an event the inbox loop
   * already counted. Preferences were saved when the build was accepted. A build that cannot run is given back.
   */
  async runQueued(request: StudyPlanRequest): Promise<StudyPlanOutcome> {
    const { store, subject } = { store: this.#store, subject: this.options.subject };
    const build = { provider: this.event.provider, accountId: this.event.accountId, eventId: this.event.eventId };
    await this.options.checkAccess();
    const settings: StudySettings = await store.getPreferences(subject) ?? studySettingsSchema.parse({});
    const zoned = studyPreferencesSchema.safeParse({ ...settings, timezone: await this.options.timezone() });
    const prefs = zoned.success ? zoned.data : studyPreferencesSchema.parse({ ...settings, timezone: 'Asia/Almaty' });
    const unavailable = async (reply: AgentReply): Promise<StudyPlanOutcome> => {
      await store.refundPlanBuild(subject, build);
      return { reply };
    };
    const calendar = await this.options.calendar();
    if (!calendar) return unavailable(this.#connect());
    if (!this.options.model) return unavailable({ text: this.#copy.unavailable });
    try {
      return await this.#propose(request, prefs, await store.activePlan(subject), await store.pendingPreview(subject), calendar);
    } catch (error) {
      return { reply: { text: await this.#buildFailure(error, build) } };
    }
  }

  async #propose(request: StudyPlanRequest, prefs: StudyPreferences, active: StudyPlan | null, pending: StudyPlan | null,
    calendar: GoogleStudyBlocks, prefix?: string): Promise<StudyPlanOutcome> {
    const { store, subject } = { store: this.#store, subject: this.options.subject };
    const now = this.#now();
    const nowMs = now.getTime();
    const maxEnd = nowMs + studyMaxHorizonDays * day;
    const base = pending ?? active;
    const kind = !base ? 'build' : request.mode === 'change' ? 'change' : request.mode === 'rebuild' || active ? 'rebuild' : 'build';
    // A change adds to the request the current plan was built from, so «сначала алгоритмы» keeps the courses and dates.
    const earlier = !request.continued && request.mode !== 'build' ? base?.snapshot.request ?? '' : '';
    const text = earlier ? `${earlier.slice(0, Math.max(0, 1999 - request.text.length))}\n${request.text}`.slice(0, 2000) : request.text.slice(0, 2000);

    const courses = (await store.listCourses(subject))
      .filter((course) => !course.examAt || Date.parse(course.examAt) > nowMs - day)
      .sort((left, right) => (left.examAt ? Date.parse(left.examAt) : Infinity) - (right.examAt ? Date.parse(right.examAt) : Infinity))
      .slice(0, maxPlanningCourses);
    const titles = new Map(courses.map((course) => [course.id, course.title]));
    const items = (await store.listItems(subject, { from: now })).flatMap((item) => {
      const course = titles.get(item.courseId);
      return course ? [{ course, kind: item.kind, title: item.title, dueAt: item.dueAt, notes: item.notes }] : [];
    }).slice(0, 200);
    const known = [...courses.map((course) => course.examAt), ...items.map((item) => item.dueAt)]
      .flatMap((value) => value ? [Date.parse(value)] : []).filter((value) => value > nowMs);
    let horizonEnd = Math.min(maxEnd, Math.max(nowMs + defaultHorizonDays * day, ...known));
    let busy = await this.#busy(calendar, nowMs, horizonEnd, active);
    const freeDays = studyCapacity({ busy, prefs, now: now.toISOString(), horizonEnd: new Date(horizonEnd).toISOString() })
      .map(({ date, freeMinutes }) => ({ date, freeMinutes })).slice(0, 400);
    const input: StudyPlanningInput = {
      now: now.toISOString(), timezone: prefs.timezone, language: this.language, request: { kind, text },
      courses: courses.map((course) => ({ title: course.title, examAt: course.examAt, priority: course.priority, topics: course.topics,
        notes: course.notes, source: course.source })),
      items, previousPlanSummary: base?.snapshot.summary ?? null, freeDays,
    };
    await this.options.checkAccess();
    const proposal = await this.options.model!.propose(input, this.options.reportUsage);
    await this.options.checkAccess();
    if (!proposal.units.length) {
      return proposal.questions?.length ? { questions: proposal.questions, request: text }
        : { reply: { text: [prefix, this.#copy.noUnits].filter(Boolean).join('\n\n') } };
    }

    // New courses named in the request are stored once, so a rebuild keeps them; a stored exam time is never replaced.
    let stored: StudyCourse[] = await store.listCourses(subject);
    for (const entry of proposal.courses) {
      const existing = stored.find((course) => sameTitle(course.title, entry.title));
      if (existing && (existing.examAt || !entry.examAt)) continue;
      const course = await store.upsertCourse(subject, { title: entry.title, source: existing?.source ?? 'chat',
        ...(existing ? {} : { priority: entry.priority }), ...(entry.examAt ? { examAt: entry.examAt } : {}) });
      stored = [...stored.filter((candidate) => candidate.id !== course.id), course];
    }
    const { units } = studyUnitsFromProposal(proposal, {
      courses: stored.map((course) => ({ id: course.id, title: course.title, examAt: course.examAt })),
      fallbackDeadline: new Date(horizonEnd).toISOString(), language: this.language,
    });
    if (!units.length) return { reply: { text: [prefix, this.#copy.noUnits].filter(Boolean).join('\n\n') } };
    const needed = Math.min(maxEnd, Math.max(...units.map((unit) => Date.parse(unit.deadline))));
    if (needed > horizonEnd) {
      busy = [...busy, ...await this.#busy(calendar, horizonEnd, needed, active)];
      horizonEnd = needed;
    }
    const schedule = scheduleStudy({ units, busy, prefs, now: now.toISOString(), horizonEnd: new Date(horizonEnd).toISOString() });
    return { reply: await this.#preview(schedule, units, proposal.summary, text, active, proposal.questions, prefix) };
  }

  /** Busy time of the primary calendar; unedited future blocks of the plan being replaced are free, because they will go. */
  async #busy(calendar: GoogleStudyBlocks, from: number, until: number, replacing: StudyPlan | null): Promise<BusyInterval[]> {
    if (until <= from) return [];
    const entries = await calendar.busy(new Date(from).toISOString(), new Date(until).toISOString());
    return entries.filter((entry) => !this.#freedByReplacement(entry, replacing)).map(({ start, end }) => ({ start, end }));
  }

  #freedByReplacement(entry: GoogleStudyBusy, replacing: StudyPlan | null): boolean {
    const block = entry.block;
    if (!block || !replacing || block.planId !== replacing.id) return false;
    const stored = replacing.blocks.find((candidate) => candidate.index === block.index);
    return Boolean(stored && stored.state === 'written' && studyBlockTitle(stored) === block.title
      && Date.parse(stored.start) === Date.parse(block.start) && Date.parse(stored.end) === Date.parse(block.end));
  }

  async #preview(schedule: StudySchedule, units: StudyUnit[], summary: string, request: string | undefined, active: StudyPlan | null,
    questions?: readonly string[], prefix?: string): Promise<AgentReply> {
    const limit = telegramMessageLimit - (prefix ? prefix.length + 2 : 0);
    const blocks = schedule.blocks.slice(0, maxStudyPlanBlocks);
    const text = formatStudyPlanPreview({ blocks, prefs: schedule.prefs, unplaced: schedule.unplaced, minutesByCourse: schedule.minutesByCourse,
      summary, ...(questions?.length ? { questions } : {}) }, this.language, limit);
    const shown = [prefix, text].filter(Boolean).join('\n\n');
    if (!blocks.length) return { text: shown };
    await this.options.checkAccess();
    const plan = await this.#store.createPreview(this.options.subject, {
      horizonStart: schedule.firstStart, horizonEnd: schedule.horizonEnd,
      snapshot: { units, prefs: schedule.prefs, summary: summary.slice(0, 300), ...(request ? { request: request.slice(0, 2000) } : {}) },
      blocks, replacesPlanId: active?.id ?? null,
    });
    return { text: shown, buttons: [this.#button('c', plan.id, this.#copy.confirmButton), this.#button('x', plan.id, this.#copy.cancelButton)] };
  }

  // ---------- buttons ----------

  async confirm(planId: string): Promise<AgentReply> {
    const { store, subject } = { store: this.#store, subject: this.options.subject };
    const expired = { text: agentMessages(this.language).buttonExpired };
    await this.options.checkAccess();
    let plan = await store.getPlan(subject, planId);
    if (!plan || (plan.state !== 'previewed' && plan.state !== 'active')) return expired;
    const calendar = await this.options.calendar();
    if (!calendar) return this.#connect();
    let replaced: StudyPlan | null = null;
    if (plan.state === 'previewed') {
      const confirmed = await store.confirmPlan(subject, plan.id);
      if (!confirmed) return expired;
      plan = confirmed.plan;
      replaced = confirmed.replaced;
    } else if (plan.replacesPlanId) {
      // A retried confirmation finishes what the first one started.
      const previous = await store.getPlan(subject, plan.replacesPlanId);
      replaced = previous?.state === 'replaced' ? previous : null;
    }
    const retry = [this.#button('c', plan.id, this.#copy.confirmButton), this.#button('u', plan.id, this.#copy.undoButton)];
    try {
      return await this.#write(plan, replaced, calendar, retry);
    } catch (error) {
      if (!(error instanceof GoogleApiError)) throw error;
      return { text: this.#copy.calendarFailed, buttons: retry };
    }
  }

  async #write(plan: StudyPlan, replaced: StudyPlan | null, calendar: GoogleStudyBlocks,
    retry: AgentReply['buttons']): Promise<AgentReply> {
    const { store, subject } = { store: this.#store, subject: this.options.subject };
    const now = this.#now().getTime();
    const window = (target: StudyPlan) => {
      const starts = target.blocks.map((block) => Date.parse(block.start));
      const ends = target.blocks.map((block) => Date.parse(block.end));
      return { from: Math.min(Date.parse(target.horizonStart), ...starts) - day, until: Math.max(Date.parse(target.horizonEnd), ...ends) + day };
    };
    const span = window(plan);
    const existing = new Map((await calendar.list(plan.id, new Date(span.from).toISOString(), new Date(span.until).toISOString()))
      .map((block) => [block.index, block]));
    let written = 0;
    let failed = 0;
    let past = 0;
    let stopped = false;
    for (const [position, block] of plan.blocks.entries()) {
      if (block.state === 'written') {
        written += 1;
        continue;
      }
      if (block.state === 'deleted') continue;
      if (position % 10 === 0) await this.options.checkAccess();
      const found = existing.get(block.index);
      if (!found && Date.parse(block.start) <= now) {
        past += 1;
        continue;
      }
      if (stopped) {
        failed += 1;
        continue;
      }
      let eventId = found?.id;
      if (!eventId) {
        try {
          eventId = (await calendar.create({ planId: plan.id, index: block.index, title: studyBlockTitle(block), start: block.start,
            end: block.end, timeZone: plan.snapshot.prefs.timezone })).id;
        } catch (error) {
          if (!(error instanceof GoogleApiError)) throw error;
          await store.updateBlock(subject, plan.id, block.index, { state: 'failed' });
          failed += 1;
          // Without access every later write fails the same way.
          if (error.status === 401 || error.status === 403) stopped = true;
          continue;
        }
      }
      await store.updateBlock(subject, plan.id, block.index, { state: 'written', googleEventId: eventId });
      written += 1;
    }

    const kept: string[] = [];
    let removed = 0;
    if (replaced) {
      const old = window(replaced);
      if (old.until > now) {
        for (const event of await calendar.list(replaced.id, new Date(now).toISOString(), new Date(old.until).toISOString())) {
          if (Date.parse(event.start) <= now) continue;
          const stored = replaced.blocks.find((candidate) => candidate.index === event.index);
          // Only a block that still has the title and times brAIn wrote is deleted; one the owner changed stays.
          const outcome = stored ? await calendar.remove(event, { title: studyBlockTitle(stored), start: stored.start, end: stored.end }) : 'kept';
          if (outcome === 'kept') {
            kept.push(plain(event.title, 80));
            continue;
          }
          if (outcome === 'deleted') removed += 1;
          await store.updateBlock(subject, replaced.id, event.index, { state: 'deleted' });
        }
      }
    }
    const lines = [this.#copy.written(written, plan.blocks.length - past)];
    if (past) lines.push(this.#copy.skippedPast(past));
    if (failed) lines.push(this.#copy.failed(failed));
    if (removed) lines.push(this.#copy.replaced(removed));
    if (kept.length) lines.push(this.#copy.keptEdited(kept.length, kept.slice(0, 5).join('; ') + (kept.length > 5 ? '…' : '')));
    return { text: lines.join('\n'), buttons: failed ? retry : [this.#button('u', plan.id, this.#copy.undoButton)] };
  }

  async decline(planId: string): Promise<AgentReply> {
    await this.options.checkAccess();
    if (await this.#store.declinePlan(this.options.subject, planId)) return { text: this.#copy.declined, edit: true };
    const plan = await this.#store.getPlan(this.options.subject, planId);
    if (plan?.state === 'active') return { text: this.#copy.alreadyActive, buttons: [this.#button('u', plan.id, this.#copy.undoButton)] };
    return { text: agentMessages(this.language).buttonExpired };
  }

  async undo(planId: string): Promise<AgentReply> {
    const { store, subject } = { store: this.#store, subject: this.options.subject };
    await this.options.checkAccess();
    const plan = await store.getPlan(subject, planId);
    if (!plan || plan.state !== 'active') return { text: this.#copy.nothingToUndo };
    const calendar = await this.options.calendar();
    if (!calendar) return this.#connect();
    const now = this.#now().getTime();
    const until = Math.max(Date.parse(plan.horizonEnd), ...plan.blocks.map((block) => Date.parse(block.end))) + day;
    let kept = 0;
    try {
      if (until > now) {
        for (const event of await calendar.list(plan.id, new Date(now).toISOString(), new Date(until).toISOString())) {
          // Past blocks stay: they are what the owner already studied.
          if (Date.parse(event.start) <= now) continue;
          const outcome = await calendar.remove(event);
          if (outcome === 'kept') {
            kept += 1;
            continue;
          }
          await store.updateBlock(subject, plan.id, event.index, { state: 'deleted' });
        }
      }
    } catch (error) {
      if (!(error instanceof GoogleApiError)) throw error;
      return { text: this.#copy.calendarFailed, buttons: [this.#button('u', plan.id, this.#copy.undoButton)] };
    }
    await store.undoPlan(subject, plan.id);
    const after = await store.getPlan(subject, plan.id);
    const deleted = (after ?? plan).blocks.filter((block) => block.state === 'deleted' && Date.parse(block.start) > now).length;
    return { text: [this.#copy.undone(deleted), ...(kept ? [this.#copy.undoKept(kept)] : [])].join('\n') };
  }
}

// ---------- entry points ----------

/** The `sp:` buttons (confirm, cancel, undo). Null for any other input. A button of another owner does nothing. */
export async function studyPlanButton(event: ChannelEvent, options: StudyPlannerOptions): Promise<AgentReply | null> {
  if (event.input.kind !== 'decision' || !event.input.data.startsWith('sp:')) return null;
  const language = await options.language() ?? event.languageHint ?? 'en';
  const expired = { text: agentMessages(language).buttonExpired };
  if (!privateOwner(event)) return expired;
  const match = buttonPattern.exec(event.input.data);
  if (!match) return expired;
  const [, action, planId, mac] = match as unknown as [string, ButtonAction, string, string];
  const expected = buttonMac(options.key, { accountId: event.accountId, senderId: event.senderId }, action, planId);
  const actual = Buffer.from(mac, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return expired;
  const planner = new StudyPlanner(event, options, language);
  return action === 'c' ? planner.confirm(planId) : action === 'x' ? planner.decline(planId) : planner.undo(planId);
}

/** Runs the slow part of an accepted plan build for the background loop. See StudyPlanner.runQueued. */
export function runStudyBuild(event: ChannelEvent, options: StudyPlannerOptions, language: StudyLanguage, request: StudyPlanRequest):
  Promise<StudyPlanOutcome> {
  return new StudyPlanner(event, options, language).runQueued(request);
}

/** The account hook for one event. */
export function studyPlanning(event: ChannelEvent, options: StudyPlannerOptions): StudyPlanning {
  return {
    route: async (text, pending) => {
      if (!privateOwner(event)) return null;
      const parsed = parseStudyRequest(text);
      if (parsed?.strong) return parsed.request;
      const continued = pending?.studyRequest;
      if (continued !== undefined) {
        if (stopAnswer.test(normalized(text))) return { mode: 'stop', text: '', prefs: {} };
        return { mode: 'build', text: `${continued}\n${text.trim()}`.slice(0, 2000), prefs: parseStudyPreferences(text).prefs, continued: true };
      }
      if (!parsed || pending?.other) return null;
      await options.checkAccess();
      const current = await options.store.activePlan(options.subject) ?? await options.store.pendingPreview(options.subject);
      return current ? parsed.request : null;
    },
    run: (request, language) => new StudyPlanner(event, options, language).run(request),
  };
}
