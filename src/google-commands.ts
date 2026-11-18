import { workspaceEvent } from './action-journal.js';
import type { ChannelEvent } from './channels.js';
import type { Conversations } from './conversation-memory.js';
import { GoogleApiError, type GoogleWorkspace } from './google-api.js';
import { GoogleOAuthError, type GoogleConnectionIdentity, type GoogleOnboarding } from './google-oauth.js';
import type { TelegramButton } from './telegram.js';

interface ConnectionReply { text: string; buttons?: TelegramButton[] }
interface GoogleConnectionCommandOptions {
  onboarding?: Pick<GoogleOnboarding, 'begin' | 'confirm' | 'disconnect'>;
  isActive(identity: GoogleConnectionIdentity): boolean | Promise<boolean>;
  checkLease(): Promise<void>;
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
    /^список (?:моих |открытых )?(?:задач|тасков)$/u,
    /^(?:это (?:расписание|календарь)[,.;—-] )?я (?:про|спрашиваю про|имел[аи]? в виду) (?:задачи|таски)$/u,
  ],
  en: [
    exact(`(?:please )?(?:show(?: me)?|list|display) (?:my |the )?${englishTasks}(?: please)?`),
    exact(`what ${englishTasks} (?:do i have|are open)`),
    exact(`(?:(?:what (?:are|about)|i (?:mean|meant)) )?(?:my |the )?${englishTasks}`),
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
const taskListCopy = {
  ru: {
    connect: 'Подключи Google через /google, чтобы открыть список задач.',
    empty: 'В основном списке Google Tasks нет открытых задач.',
    heading: 'Google Tasks · основной список',
    overflow: '… Остальные задачи в Google Tasks.',
    unavailable: 'Google Tasks пока недоступен. Проверь подключение через /google и попробуй снова.',
  },
  en: {
    connect: 'Connect Google with /google to see your tasks.',
    empty: 'There are no open tasks in your main Google Tasks list.',
    heading: 'Google Tasks · main list',
    overflow: '… See Google Tasks for the rest.',
    unavailable: 'Google Tasks is unavailable. Check the connection with /google and try again.',
  },
  kk: {
    connect: 'Тапсырмалар тізімін көру үшін /google арқылы Google-ды қос.',
    empty: 'Google Tasks негізгі тізімінде ашық тапсырма жоқ.',
    heading: 'Google Tasks · негізгі тізім',
    overflow: '… Қалған тапсырмалар Google Tasks ішінде.',
    unavailable: 'Google Tasks әзірге қолжетімсіз. Байланысты /google арқылы тексеріп, қайталап көр.',
  },
};

function taskListRequest(text: string): { language: TaskReplyLanguage; explicitGoogle: boolean } | null {
  const trimmed = text.trim();
  if (/^\/tasks(?:@[\w_]+)?$/u.test(trimmed)) return { language: 'ru', explicitGoogle: true };
  if (trimmed.length > 200 || /[\r\n]/u.test(trimmed)) return null;
  const normalized = trimmed.normalize('NFKC').replace(/\s+/gu, ' ').replace(/[?!.,]+$/u, '').toLowerCase();
  const request = normalized.replace(sourcePrefix, '').replace(sourceSuffix, '');
  const language = (Object.keys(plainTaskRequests) as TaskReplyLanguage[])
    .find((key) => plainTaskRequests[key].some((pattern) => pattern.test(request)));
  return language ? { language, explicitGoogle: request !== normalized } : null;
}

export async function googleTaskListCommand(event: ChannelEvent, workspace?: GoogleWorkspace): Promise<ConnectionReply | null> {
  if (event.provenance !== 'direct' || event.chatId !== event.senderId || event.input.kind !== 'text') return null;
  const request = taskListRequest(event.input.text);
  if (!request) return null;
  const copy = taskListCopy[request.language];
  if (!workspace) return request.explicitGoogle ? { text: copy.connect } : null;
  try {
    const tasks = (await workspace.listTasks(undefined, { limit: 21 })).filter((task) => task.status === 'needsAction');
    if (!tasks.length) return { text: copy.empty };
    const lines = tasks.slice(0, 20).map((task) => `• ${task.title.replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, ' ').slice(0, 120)}${task.due ? ` · ${task.due}` : ''}`);
    return { text: [copy.heading, ...lines, ...(tasks.length > 20 ? [copy.overflow] : [])].join('\n') };
  } catch (error) {
    if (!(error instanceof GoogleApiError)) throw error;
    return { text: copy.unavailable };
  }
}

export function recordGoogleTaskListRead(conversations: Pick<Conversations, 'save'>, event: ChannelEvent,
  subjectKey: string, workspaceKey?: string): Promise<void> {
  const scope = workspaceEvent({ ...event, subjectKey }, workspaceKey);
  return conversations.save(scope, '[Requested Google Tasks list]', '[Task list reply]');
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
  const disconnect = /^\/google-disconnect(?:@[\w_]+)?$/u.test(text);
  const callback = event.input.kind === 'decision' && /^gc:/u.test(event.input.data) ? event.input.data.slice(3) : undefined;
  if (!command && !disconnect && callback === undefined) return null;
  if (event.provenance !== 'direct' || event.chatId !== event.senderId || (callback !== undefined && event.provider !== 'telegram')) {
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
      return { text: 'Google подключён. Можно записывать задачи в Google Tasks, встречи в Calendar и заметки в Docs. Для смены аккаунта отправь /google-disconnect.' };
    } catch (error) {
      if (!(error instanceof GoogleOAuthError)) throw error;
      return { text: 'Этот код уже использован или истёк. Отправь /google, чтобы проверить подключение или получить ссылку.' };
    }
  }
  const result = await options.onboarding.begin(identity);
  switch (result.kind) {
    case 'connected':
      return { text: 'Google уже подключён в этом чате. Чтобы сменить аккаунт или обновить доступ после его отзыва, отправь /google-disconnect, затем /google.' };
    case 'authorize':
      return { text: `Открой ссылку, выбери Google-аккаунт и дай доступ к Google Tasks, Calendar и Docs. Затем подтверди подключение в этом чате.\n${result.url}` };
    case 'exchanging':
      return { text: 'Google обрабатывает авторизацию. Дождись страницы с кодом подтверждения.' };
    case 'awaiting_confirmation':
      return googleConfirmationReply(result.confirmationCode, event.provider);
  }
}
