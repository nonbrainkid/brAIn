import { workspaceEvent } from './action-journal.js';
import { agentMessages } from './agent-messages.js';
import type { ChannelEvent } from './channels.js';
import type { Conversations } from './conversation-memory.js';
import { taskEntry } from './assistant-workspace.js';
import type { TaskListContext } from './google-task-context.js';
import { GoogleApiError, listGoogleTaskGroups, maxTasksPerListForLookup, type GoogleWorkspace } from './google-api.js';
import { GOOGLE_GMAIL_READONLY_SCOPE, GOOGLE_GMAIL_SEND_SCOPES, GoogleOAuthError, type GoogleConnectionIdentity, type GoogleOnboarding } from './google-oauth.js';
import { taskGroupDay } from './recent-task-group.js';
import { safeReplyUrl, type ReplyLink } from './reply-links.js';
import { expandedTaskMatches, isSafeUnquotedTaskReference, matchingTaskContexts, TaskQueryUnavailableError,
  taskPurposeReference, type ExpandTaskQuery } from './task-reference.js';
import type { TelegramButton } from './telegram.js';

interface ConnectionReply { text: string; buttons?: TelegramButton[]; links?: ReplyLink[] }
interface TaskListReply extends ConnectionReply { taskList?: TaskListContext }
interface GoogleConnectionCommandOptions {
  onboarding?: Pick<GoogleOnboarding, 'begin' | 'confirm' | 'disconnect'>;
  isActive(identity: GoogleConnectionIdentity): boolean | Promise<boolean>;
  checkLease(): Promise<void>;
  /** Feature flags for the optional Gmail permissions. Both off (or absent): /google_gmail is not a command. */
  gmail?: { sendEnabled: boolean; readRepliesEnabled: boolean };
}

// Full-message matches keep combined requests and write commands in the planning path.
const russianTasks = '(?:открытые |текущие )?(?:задачи|таски)';
const englishTasks = '(?:open |pending )?tasks';
const exact = (source: string) => new RegExp(`^(?:${source})$`, 'u');
const plainTaskRequests = {
  ru: [
    exact(`(?:покажи(?:те)?|перечисли|выведи) (?:(?:мне|мои|мне мои) )?${russianTasks}(?:,? пожалуйста)?`),
    exact(`какие (?:у меня )?(?:есть )?${russianTasks}(?: у меня)?(?: есть)?`),
    exact(`(?:а )?(?:мои )?${russianTasks}`),
    exact(`(?:а )?(?:мои )?${russianTasks},? (?:что|какие)(?: у меня)?(?: (?:есть|там|висят|остались))?`),
    exact(`(?:а )?что (?:у меня )?(?:есть |там )?(?:по|в|из) (?:задачам|таскам|задачах|тасках)`),
    /^список (?:моих |открытых )?(?:задач|тасков)$/u,
    /^(?:это (?:расписание|календарь)[,.;—-] )?я (?:про|спрашиваю про|имел[аи]? в виду) (?:задачи|таски)$/u,
  ],
  en: [
    exact(`(?:please )?(?:show(?: me)?|list|display) (?:my |the )?${englishTasks}(?: please)?`),
    exact(`what ${englishTasks} (?:do i have|are open)`),
    exact(`(?:(?:what (?:are|about)|i (?:mean|meant)) )?(?:my |the )?${englishTasks}`),
    exact(`what(?:'s| is) (?:in|on) (?:my |the )?(?:task list|${englishTasks})`),
    exact(`(?:my |the )?${englishTasks},? what do i have`),
    /^task list$/u,
  ],
  kk: [
    /^қандай (?:ашық )?тапсырмалар(?:ым)? бар$/u,
    /^(?:менің )?(?:ашық )?тапсырмалар(?:ым)?$/u,
    /^(?:(?:менің )?тапсырмалар(?:ым)?ды|тапсырмалар тізімін) көрсет(?:ші|іңіз)?$/u,
  ],
};
type TaskReplyLanguage = keyof typeof plainTaskRequests;
const sourceSuffix = / (?:из|в|from|in|on) (?:google tasks?|гугл(?:е|а)? таск(?:с|са|ах|сах)?)$/u;
const sourcePrefix = /^google tasks(?:-тағы|-тегі|-та|-те) /u;
const russianSearch = '(?:найди(?:те)?|найти|поищи|покажи(?:те)?|показать) (?:мне )?(?:мо(?:ю|й|и) )?';
const russianTask = '(?:задач[ау]|задачку|таску?|задани[ея])';
const taskListCopy = {
  ru: {
    connect: 'Google Tasks пока не подключён, поэтому я не вижу ваши задачи. Подключите Google кнопкой ниже или командой /google — и спросите ещё раз.',
    connectButton: 'Подключить Google',
    empty: 'В Google Tasks нет открытых задач.',
    heading: 'Google Tasks · открытые задачи',
    searchHeading: 'Google Tasks · найденные задачи',
    completedHeading: 'Google Tasks · уже выполнено',
    noMatch: 'Не нашёл подходящую открытую задачу в Google Tasks. Укажи ещё одну деталь или название списка.',
    noSearchMatch: 'Не нашёл подходящую задачу в Google Tasks. Укажи ещё одну деталь или название списка.',
    noDue: 'На этот срок открытых задач в Google Tasks нет.',
    overflow: '… Остальные задачи в Google Tasks.',
    unavailable: 'Google Tasks пока недоступен. Проверь подключение через /google и попробуй снова.',
  },
  en: {
    connect: 'Google Tasks isn’t connected yet, so I can’t see your tasks. Connect Google with the button below or /google, then ask again.',
    connectButton: 'Connect Google',
    empty: 'There are no open tasks in Google Tasks.',
    heading: 'Google Tasks · open tasks',
    searchHeading: 'Google Tasks · matching tasks',
    completedHeading: 'Google Tasks · already completed',
    noMatch: 'No matching open task in Google Tasks. Add another detail or name the list.',
    noSearchMatch: 'No matching task in Google Tasks. Add another detail or name the list.',
    noDue: 'There are no open Google Tasks due in that period.',
    overflow: '… See Google Tasks for the rest.',
    unavailable: 'Google Tasks is unavailable. Check the connection with /google and try again.',
  },
  kk: {
    connect: 'Google Tasks әлі қосылмаған, сондықтан тапсырмаларыңыз көрінбейді. Google-ды төмендегі түймемен немесе /google арқылы қосып, қайта сұраңыз.',
    connectButton: 'Google-ды қосу',
    empty: 'Google Tasks ішінде ашық тапсырма жоқ.',
    heading: 'Google Tasks · ашық тапсырмалар',
    searchHeading: 'Google Tasks · табылған тапсырмалар',
    completedHeading: 'Google Tasks · орындалған тапсырмалар',
    noMatch: 'Google Tasks ішінде сәйкес ашық тапсырма табылмады. Қосымша мәліметті немесе тізім атауын көрсет.',
    noSearchMatch: 'Google Tasks ішінде сәйкес тапсырма табылмады. Қосымша мәліметті немесе тізім атауын көрсет.',
    noDue: 'Бұл мерзімге ашық Google Tasks тапсырмасы жоқ.',
    overflow: '… Қалған тапсырмалар Google Tasks ішінде.',
    unavailable: 'Google Tasks әзірге қолжетімсіз. Байланысты /google арқылы тексеріп, қайталап көр.',
  },
};

const purposeQuestions = {
  ru: exact(`(?:(?:где|как называется|какая) (?:у меня )?|(?:можешь )?${russianSearch})${russianTask}(?<purpose>[ ,]+.+)`),
  en: /^(?:(?:where(?: is|'s)|what is) (?:the |my )?|(?:can you |could you )?(?:find|show)(?: me)? (?:the |my )?)task(?<purpose>[ ,]+.+)$/u,
  kk: /^(?<purpose>.+?) (?:деген|керек) тапсырма(?:ны|м)? (?:қайда|қайсы|тап|көрсет)(?:шы|ші)?$/u,
};
const dueQuestions = {
  ru: /^(?:(?:какие|покажи|перечисли) (?:(?:у меня|мои|мне) )?)?(?:задачи|таски) (?:со сроком |на |к )?(?<period>.+)$/u,
  en: /^(?:(?:what|which|show(?: me)?|list) (?:my |the )?)?tasks(?: are)? (?:due )?(?:on |for )?(?<period>.+)$/u,
  kk: /^(?<period>.+?) (?:қандай |менің )?тапсырмалар(?:ым)?(?: бар|ды көрсет(?:ші)?)?$/u,
};
const topicQuestion = /^(?:а )?что (?:(?:мне )?(?:надо|нужно) (?:сделать|сдать|закончить)|у меня (?:висит|осталось)) по (.+)$/u;
const listQuestion = /^(.*) (?:из списка|в списке|from (?:the )?list|in (?:the )?list) (.+)$/u;
const taskQueries = {
  ru: exact(`(?:(?:можешь )?${russianSearch}(?:${russianTask}|задачи|таски)|(?:есть ли|есть) у меня ${russianTask}|(?:где|какая|какие) (?:у меня )?(?:задача|задачи|таск|таски)),? (?:про|по|о|с|где|котор\\p{L}+|связанн\\p{L}+ с) (.+)`),
  en: /^(?:(?:can you |could you )?(?:find|show)(?: me)? (?:my |the )?tasks?|do i have (?:a |any )?tasks?|which (?:of my )?tasks?(?: (?:is|are))?) (?:about|for|related to|where|that) (.+)$/u,
  kk: /^(.+) (?:туралы|бойынша) тапсырма(?:ны|ларды) (?:тап|көрсет)(?:шы|ші|ыңыз|іңіз)?$/u,
};
const bareSearches = {
  ru: exact(`(?:можешь )?${russianSearch}${russianTask} (.+)`),
  en: /^(?:can you |could you )?(?:find|look up|show)(?: me)? (?:my |the )?task (.+)$/u,
};
const visibleRefinements = {
  ru: /^(?:(?:нет|не та),? )?(?:я (?:про|имел[аи]? в виду) )?(?:та|ту|та задача|ту задачу|тот таск),? ((?:где|про|по|с|которую|в которой) .+)$/u,
  en: /^(?:no,? )?(?:i (?:mean|meant) )?the (?:task|one) ((?:where|that|which|about|for|with) .+)$/u,
  kk: /^(?:жоқ,? )?(?:мен )?(?:ана|сол) (.+) (?:туралы|бойынша) тапсырманы (?:айттым|айтып тұрмын)$/u,
};
const topicRefinements = {
  ru: /^(?:а |нет,? я )(?:про|по|насчет|насчёт) (.+)$/u,
  en: /^(?:and |what |how )(?:about|for) (.+)$/u,
  kk: /^ал (.+) (?:туралы|бойынша)(?: ше|-ше)?$/u,
};
const otherView = /^(?:calendar|schedule|meetings?|events?|notes?|расписани[еяю]|календар[ьюяе]|встреч[аеуиамх]*|заметк[аиуемх]*|кездесу(?:лер)?|жазба(?:лар)?)$/u;

type TaskListRequest = { language: TaskReplyLanguage; explicitGoogle: boolean; query?: string; list?: string; period?: string;
  refinement?: 'visible' | 'topic'; includeCompleted?: true };

// Everyday spelling: «седня», «чо есть», «завтро». Only whole words change, so titles and names stay intact.
const casualWords: Array<[RegExp, string]> = [
  [/(?<!\p{L})(?:седня|сёдня|сення|седни|сёдни|сегодн)(?!\p{L})/gu, 'сегодня'],
  [/(?<!\p{L})(?:завтро|завтря)(?!\p{L})/gu, 'завтра'],
  [/(?<!\p{L})(?:чо|чё|че|шо|що)(?!\p{L})/gu, 'что'],
  [/(?<!\p{L})(?:тасочки|таскы)(?!\p{L})/gu, 'таски'],
];
const googleLead = /^(?:google|гугл)[ -](?=tasks?(?!\p{L})|таск|задач)/u;

function taskListRequest(text: string): TaskListRequest | null {
  const trimmed = text.trim();
  if (/^\/tasks(?:@[\w_]+)?$/u.test(trimmed)) return { language: 'ru', explicitGoogle: true };
  if (trimmed.length > 200 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(trimmed)) return null;
  const normalized = casualWords.reduce((value, [pattern, word]) => value.replace(pattern, word),
    trimmed.normalize('NFKC').replace(/\s+/gu, ' ').replace(/[?!.,]+$/u, '').toLowerCase());
  const request = normalized.replace(sourcePrefix, '').replace(googleLead, '').replace(sourceSuffix, '');
  const explicitGoogle = request !== normalized;
  const topic = topicQuestion.exec(request)?.[1];
  if (topic && isSafeUnquotedTaskReference(topic, 'search')) return { language: 'ru', explicitGoogle, query: topic };
  for (const language of Object.keys(purposeQuestions) as TaskReplyLanguage[]) {
    const purpose = purposeQuestions[language].exec(request)?.groups?.purpose;
    const query = purpose && (language === 'kk' ? purpose.trim() : taskPurposeReference(purpose.trim()));
    if (query && isSafeUnquotedTaskReference(query, 'search')) return { language, explicitGoogle, query, includeCompleted: true };
  }
  for (const language of Object.keys(taskQueries) as TaskReplyLanguage[]) {
    const query = taskQueries[language].exec(request)?.[1];
    if (query && isSafeUnquotedTaskReference(query, 'search')) return { language, explicitGoogle, query, includeCompleted: true };
  }
  for (const language of ['ru', 'en'] as const) {
    const query = bareSearches[language].exec(request)?.[1];
    if (query && isSafeUnquotedTaskReference(query, 'search')) return { language, explicitGoogle, query, includeCompleted: true };
  }
  const list = listQuestion.exec(request);
  const listName = list?.[2] && isSafeUnquotedTaskReference(list[2], 'search') ? list[2] : undefined;
  const plain = listName ? list![1]! : request;
  const language = (Object.keys(plainTaskRequests) as TaskReplyLanguage[])
    .find((key) => plainTaskRequests[key].some((pattern) => pattern.test(plain)));
  if (language) return { language, explicitGoogle, list: listName };
  for (const language of Object.keys(dueQuestions) as TaskReplyLanguage[]) {
    const period = dueQuestions[language].exec(request)?.groups?.period;
    if (period) return { language, explicitGoogle, period };
  }
  if (/^(?:show(?: me)?|list|what are) (?:my |the )?overdue tasks$/u.test(request)) {
    return { language: 'en', explicitGoogle, period: 'overdue' };
  }
  if (/^(?:покажи |какие у меня |какие )просроченные (?:задачи|таски)$/u.test(request)) {
    return { language: 'ru', explicitGoogle, period: 'overdue' };
  }
  for (const language of Object.keys(visibleRefinements) as TaskReplyLanguage[]) {
    const detail = visibleRefinements[language].exec(request)?.[1];
    if (detail) {
      const query = taskPurposeReference(detail) ?? detail.replace(/^(?:где|про|по|с|where|that|which|about|for|with) /u, '');
      if (isSafeUnquotedTaskReference(query, 'search')) return { language, explicitGoogle, query, refinement: 'visible' };
    }
    const query = topicRefinements[language].exec(request)?.[1];
    if (query && !otherView.test(query) && isSafeUnquotedTaskReference(query, 'search')) {
      return { language, explicitGoogle, query, includeCompleted: true, ...(explicitGoogle ? {} : { refinement: 'topic' }) };
    }
  }
  return null;
}

function taskDueWindow(period: string, receivedAt: string, timezone: string): { from?: string; through: string } | null {
  const today = taskGroupDay('today', receivedAt, timezone);
  if (!today) return null;
  const date = new Date(today + 'T00:00:00Z');
  const shift = (days: number) => new Date(date.getTime() + days * 86_400_000).toISOString().slice(0, 10);
  if (period === 'overdue') return { through: shift(-1) };
  if (/^(?:this week|этой неделе|эту неделю|осы аптада|осы апта)$/u.test(period)) {
    const fromMonday = (date.getUTCDay() + 6) % 7;
    return { from: shift(-fromMonday), through: shift(6 - fromMonday) };
  }
  const day = taskGroupDay(period, receivedAt, timezone);
  return day ? { from: day, through: day } : null;
}

export async function googleTaskListCommand(event: ChannelEvent, workspace?: GoogleWorkspace, expand?: ExpandTaskQuery,
  timezone: () => Promise<string> = async () => 'Asia/Almaty',
  recentList?: () => Promise<TaskListContext | undefined>): Promise<TaskListReply | null> {
  if (event.provenance !== 'direct' || event.chatId !== event.senderId || event.input.kind !== 'text') return null;
  const request = taskListRequest(event.input.text);
  if (!request) return null;
  let narrowed: ReadonlySet<string> | undefined;
  if (request.refinement) {
    if (event.provider !== 'telegram' || !workspace) return null;
    const visible = await recentList?.();
    const ids = visible?.flatMap((item) => item?.id.startsWith(`gtask:${workspace.binding}:`) ? [item.id] : []);
    if (!ids?.length) return null;
    if (request.refinement === 'visible') narrowed = new Set(ids);
  }
  const due = request.period ? taskDueWindow(request.period, event.receivedAt, await timezone()) : null;
  if (request.period && !due) return null;
  const copy = taskListCopy[request.language];
  // Tasks live in Google Tasks. Without it, say so plainly and offer the connection instead of searching another store.
  if (!workspace) return { text: copy.connect, ...(event.provider === 'telegram' ? { buttons: [{ text: copy.connectButton, data: 'g:connect' }] } : {}) };
  try {
    const thorough = { limit: maxTasksPerListForLookup, requireComplete: true };
    const groups = await listGoogleTaskGroups(workspace, request.query || request.list || due ? thorough : { limit: 21 });
    const clean = (value: string, limit: number) => value.replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, ' ').slice(0, limit);
    const records = (group: typeof groups, status: 'needsAction' | 'completed') => group
      .filter(({ list }) => !request.list || list.title.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase() === request.list)
      .flatMap(({ list, tasks }) => tasks.filter((task) => task.status === status
        && (!due || task.due && task.due <= due.through && (!due.from || task.due >= due.from))
        && (!narrowed || narrowed.has(taskEntry(workspace.binding, task).id)))
        .map((task) => ({ list, task, title: task.title, notes: task.notes, listTitle: list.title })));
    const open = records(groups, 'needsAction');
    let matches = request.query ? matchingTaskContexts(request.query, open, 'search') : open;
    if (!matches.length && request.query) {
      let archiveError: GoogleApiError | undefined;
      const completed = request.includeCompleted
        ? records(await listGoogleTaskGroups(workspace, { ...thorough, showCompleted: true }).catch((error: unknown) => {
          if (!(error instanceof GoogleApiError)) throw error;
          archiveError = error;
          return [];
        }), 'completed') : [];
      matches = matchingTaskContexts(request.query, completed, 'search');
      if (!matches.length && expand) {
        matches = await expandedTaskMatches(request.query, [...open, ...completed], expand, 'search');
        const openMatches = matches.filter(({ task }) => task.status === 'needsAction');
        if (openMatches.length) matches = openMatches;
      }
      if (!matches.length && archiveError) throw archiveError;
    }
    if (!matches.length) return { text: request.includeCompleted ? copy.noSearchMatch : request.query || request.list
      ? copy.noMatch : due ? copy.noDue : copy.empty };
    const completed = matches[0]?.task.status === 'completed';
    const shown = matches.slice(0, 20);
    const taskList = event.provider === 'telegram' && !completed ? shown.map(({ task }) => {
      const entry = taskEntry(workspace.binding, task);
      return entry.lastEditedAt ? { id: entry.id, etag: entry.lastEditedAt } : null;
    }) : [];
    const hasContext = taskList.some(Boolean);
    const lines = shown.map(({ list, task }, index) => `${hasContext ? (index + 1) + '.' : '•'} ${clean(task.title, 120)}${task.due ? ` · ${task.due}` : ''}${groups.length > 1 ? ` · ${clean(list.title, 45)}` : ''}`);
    return { text: [completed ? copy.completedHeading : request.query || request.list || due ? copy.searchHeading : copy.heading, ...lines,
      ...(matches.length > 20 ? [copy.overflow] : [])].join('\n'),
      ...(hasContext ? { taskList } : {}) };
  } catch (error) {
    if (error instanceof TaskQueryUnavailableError) return { text: agentMessages(request.language).taskQueryUnavailable };
    if (!(error instanceof GoogleApiError)) throw error;
    return { text: copy.unavailable };
  }
}

export function recordGoogleTaskListRead(conversations: Pick<Conversations, 'save'>, event: ChannelEvent,
  subjectKey: string, workspaceKey?: string, taskList?: TaskListContext): Promise<void> {
  const scope = workspaceEvent({ ...event, subjectKey }, workspaceKey);
  return taskList ? conversations.save(scope, '[Requested Google Tasks list]', '[Task list reply]', taskList)
    : conversations.save(scope, '[Requested Google Tasks list]', '[Task list reply]');
}

/** The sign-in link is a short tappable label that may only point at Google's authorize endpoint. */
function googleAuthorizeReply(sentences: string, authorizeUrl: string): ConnectionReply {
  const label = 'Подключить Google';
  const url = safeReplyUrl(authorizeUrl, 'google-oauth');
  return url ? { text: `${sentences}\n\n${label}`, links: [{ offset: sentences.length + 2, length: label.length, url, policy: 'google-oauth' }] }
    : { text: sentences };
}

export function googleConfirmationReply(code: string, provider: ChannelEvent['provider'] = 'telegram'): ConnectionReply {
  return {
    text: `Подтверди подключение Google в течение 10 минут. Можно отправить /google ${code}`,
    ...(provider === 'telegram' ? { buttons: [{ text: 'Подключить Google', data: `gc:${code}` }] } : {}),
  };
}

export async function googleConnectionCommand(event: ChannelEvent, options: GoogleConnectionCommandOptions): Promise<ConnectionReply | null> {
  const text = event.input.kind === 'text' ? event.input.text.trim() : '';
  const command = /^\/(?:google|google-connect)(?:@[\w_]+)?(?:\s+(\S+))?$/u.exec(text);
  const reconnect = /^\/google-reconnect(?:@[\w_]+)?$/u.test(text);
  const disconnect = /^\/google-disconnect(?:@[\w_]+)?$/u.test(text);
  const callback = event.input.kind === 'decision' && /^gc:/u.test(event.input.data) ? event.input.data.slice(3) : undefined;
  const gmailCommand = /^\/google-gmail(-read)?(?:@[\w_]+)?$/u.exec(text);
  const gmailRead = gmailCommand?.[1] !== undefined;
  const gmailAllowed = gmailRead ? options.gmail?.readRepliesEnabled === true : options.gmail?.sendEnabled === true;
  if (gmailCommand && !gmailAllowed) return null;
  // The “Connect Google” button under a reply starts the same flow as /google.
  const connectButton = event.input.kind === 'decision' && event.input.data === 'g:connect';
  if (!command && !reconnect && !disconnect && callback === undefined && !gmailCommand && !connectButton) return null;
  if (event.provenance !== 'direct' || event.chatId !== event.senderId
    || ((callback !== undefined || connectButton) && event.provider !== 'telegram')) {
    return { text: 'Подключение Google доступно в личном чате с ботом.' };
  }
  if (!options.onboarding) return { text: 'Подключение Google пока недоступно. Администратору нужно настроить Google OAuth.' };
  const identity = { provider: event.provider, accountId: event.accountId, senderId: event.senderId };
  if (!await options.isActive(identity)) return { text: 'Доступ к brAIn для этого аккаунта не активирован.' };
  await options.checkLease();
  if (disconnect) {
    const removed = await options.onboarding.disconnect(identity);
    return { text: removed
      ? 'Связь brAIn с Google отключена. Твои записи остаются в Google. Чтобы подключить аккаунт снова, отправь /google.'
      : 'В этом чате Google ещё не подключён. Для подключения отправь /google.' };
  }
  const code = callback ?? command?.[1];
  if (code !== undefined) {
    try {
      await options.onboarding.confirm(identity, code);
      return { text: 'Google подключён. Можно записывать задачи в Google Tasks, встречи в Calendar и заметки в Docs. Для смены аккаунта отправь /google_reconnect.' };
    } catch (error) {
      if (!(error instanceof GoogleOAuthError)) throw error;
      return { text: 'Этот код уже использован или истёк. Отправь /google, чтобы проверить подключение или получить ссылку.' };
    }
  }
  // Incremental authorization: the Gmail permission is asked for only here, never in the default connection.
  const extras = !gmailCommand ? [] : gmailRead ? [GOOGLE_GMAIL_READONLY_SCOPE] : [...GOOGLE_GMAIL_SEND_SCOPES];
  const result = await options.onboarding.begin(identity, reconnect || gmailCommand !== null, extras);
  switch (result.kind) {
    case 'connected':
      return { text: 'Google подключён в этом чате. Чтобы сменить аккаунт или заново выдать доступ, отправь /google_reconnect.' };
    case 'unavailable':
      return { text: 'Пока не удалось проверить доступ к Google. Попробуй /google через минуту. Чтобы начать новое подключение, отправь /google_reconnect.' };
    case 'authorize': {
      const redirect = new URL(result.url).searchParams.get('redirect_uri');
      const local = redirect && ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(redirect).hostname);
      if (gmailCommand) return googleAuthorizeReply([
        gmailRead
          ? 'Чтобы читать ответы исполнителей в Gmail, нужно ограниченное разрешение Google «просмотр почты» (оно требует отдельной проверки приложения). brAIn будет читать только ветку письма, которое ты сам отправил через него, и только по твоей команде.'
          : 'Чтобы отправлять письма исполнителям из твоего Gmail, нужны два разрешения: «отправлять письма от твоего имени» (читать почту brAIn не сможет) и «видеть твой адрес почты» (чтобы ответы приходили тебе). Каждое письмо уйдёт только после твоего нажатия «Отправить».',
        'Открой ссылку, выбери тот же аккаунт Google, отметь разрешение и подтверди подключение в этом чате. Остальные разрешения останутся прежними.',
      ].join('\n\n'), result.url);
      return googleAuthorizeReply([
        ...(result.replacing ? ['Новое подключение Google заменит сохранённый доступ после подтверждения.'] : []),
        'brAIn сможет читать задачи и основной календарь, менять твои задачи и поддерживаемые личные события, создавать и менять свои копии заметок в Google Docs.',
        'Чтобы отключить связь в чате, отправь /google_disconnect. Чтобы отозвать разрешение у Google, открой настройки подключений своего аккаунта Google.',
        local ? 'Открой ссылку в браузере на компьютере, где запущен brAIn. После выбора аккаунта подтверди подключение здесь.'
          : 'Открой ссылку, выбери аккаунт и затем подтверди подключение в этом чате.',
      ].join('\n\n'), result.url);
    }
    case 'exchanging':
      return { text: 'Google обрабатывает авторизацию. Дождись страницы с кодом подтверждения.' };
    case 'awaiting_confirmation':
      return googleConfirmationReply(result.confirmationCode, event.provider);
  }
}
