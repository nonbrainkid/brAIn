import type { ChannelEvent } from './channels.js';
import { GoogleApiError, type GoogleWorkspace } from './google-api.js';
import { GoogleOAuthError, type GoogleConnectionIdentity, type GoogleOnboarding } from './google-oauth.js';
import type { TelegramButton } from './telegram.js';

interface ConnectionReply { text: string; buttons?: TelegramButton[] }
interface GoogleConnectionCommandOptions {
  onboarding?: Pick<GoogleOnboarding, 'begin' | 'confirm' | 'disconnect'>;
  isActive(identity: GoogleConnectionIdentity): boolean | Promise<boolean>;
  checkLease(): Promise<void>;
}

export async function googleTaskListCommand(event: ChannelEvent, workspace?: GoogleWorkspace): Promise<ConnectionReply | null> {
  if (event.provenance !== 'direct' || event.chatId !== event.senderId || event.input.kind !== 'text'
    || !/^\/tasks(?:@[\w_]+)?$/u.test(event.input.text.trim())) return null;
  if (!workspace) return { text: 'Подключи Google через /google, чтобы открыть список задач.' };
  try {
    const tasks = (await workspace.listTasks(undefined, { limit: 21 })).filter((task) => task.status === 'needsAction');
    if (!tasks.length) return { text: 'В основном списке Google Tasks нет открытых задач.' };
    const lines = tasks.slice(0, 20).map((task) => `• ${task.title.replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, ' ').slice(0, 120)}${task.due ? ` · ${task.due}` : ''}`);
    return { text: ['Google Tasks · основной список', ...lines, ...(tasks.length > 20 ? ['… Остальные задачи в Google Tasks.'] : [])].join('\n') };
  } catch (error) {
    if (!(error instanceof GoogleApiError)) throw error;
    return { text: 'Google Tasks пока недоступен. Проверь подключение через /google и попробуй снова.' };
  }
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
