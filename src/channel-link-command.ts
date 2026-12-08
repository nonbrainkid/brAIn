import type { AgentReply } from './agent.js';
import type { ChannelAccounts } from './channel-accounts.js';
import { formatLinkCode, isChannelAccountSender } from './channel-accounts.js';
import type { ChannelEvent } from './channels.js';
import { maskWhatsAppAddress, type WhatsAppAddress, type WhatsAppLanguage } from './whatsapp-cloud.js';

/**
 * Account linking commands that run as the canonical account (docs/WHATSAPP.md):
 * /link-whatsapp issues a one-time code in Telegram; the Yes/No confirmation buttons (wl:y|n:<token>) are accepted only
 * from Telegram, the channel that issued the code; /unlink-whatsapp and /notify-via work in both channels.
 */

const linkCommand = /^\/link[-_]whatsapp(?:@[\w_]+)?$/iu;
const linkPhrase = /^(?:(?:привяжи|подключи|привязать|подключить|связать)\s+(?:мой\s+|мне\s+)?(?:whatsapp|вотсап|ватсап|вацап|уатсап)|link\s+(?:my\s+)?whatsapp|connect\s+(?:my\s+)?whatsapp|whatsapp(?:-?ты)?\s+(?:байланыстыр|қос)(?:у)?)[\s.!]*$/iu;
const unlinkCommand = /^\/unlink[-_]whatsapp(?:@[\w_]+)?$/iu;
const unlinkPhrase = /^(?:(?:отвяжи|отключи)\s+(?:мой\s+)?(?:whatsapp|вотсап|ватсап)|unlink\s+(?:my\s+)?whatsapp)[\s.!]*$/iu;
const notifyCommand = /^\/notify[-_]via(?:@[\w_]+)?(?:\s+(whatsapp|telegram))?$/iu;
const notifyPhrase = /^(?:присылай|отправляй|шли)\s+напоминания\s+в\s+(whatsapp|вотсап|ватсап|telegram|телеграм|телеграмм)[\s.!]*$/iu;
/**
 * Telegram notice to the owner after a linked WhatsApp number lapsed (idle for WHATSAPP_LINK_IDLE_DAYS, or another WhatsApp
 * user writes from it): the number is a guest from then on until the owner links it again.
 */
export function linkLapsedNotice(address: WhatsAppAddress, reason: 'idle' | 'user-changed', language: WhatsAppLanguage | undefined): string {
  const number = maskWhatsAppAddress(address);
  if (language === 'en') {
    return reason === 'idle'
      ? `WhatsApp ${number} was unlinked because of inactivity, link it again: /link-whatsapp`
      : `WhatsApp ${number} was unlinked: a different WhatsApp user is writing from it. If that is you, link it again: /link-whatsapp`;
  }
  return reason === 'idle'
    ? `WhatsApp ${number} отвязан из-за неактивности, привяжите заново: /link-whatsapp`
    : `WhatsApp ${number} отвязан: с этого номера пишет другой пользователь WhatsApp. Если это вы, привяжите заново: /link-whatsapp`;
}

export const linkDecision = /^wl:([yn]):([A-Za-z0-9_-]{22})$/u;

const copy: Record<WhatsAppLanguage, {
  unavailable: string;
  fromWhatsApp: string;
  code: (code: string, link: string | null) => string;
  alreadyLinked: (number: string) => string;
  unlinked: (number: string) => string;
  notLinked: string;
  notifyUsage: string;
  notify: (channel: 'whatsapp' | 'telegram') => string;
  linked: (number: string) => string;
  declined: (number: string) => string;
  expired: string;
  conflict: string;
  confirmOnlyInTelegram: string;
  linkedNotice: string;
  prompt: (number: string) => string;
  yes: string;
  no: string;
}> = {
  ru: {
    unavailable: 'WhatsApp пока не подключён к brAIn.',
    fromWhatsApp: 'Код для привязки выдаётся в Telegram: откройте бота brAIn и отправьте /link-whatsapp.',
    code: (code, link) => [`Код для привязки WhatsApp: ${code}`,
      `Отправьте его в WhatsApp-чат brAIn в течение 10 минут${link ? ` (${link})` : ''}. Код одноразовый.`,
      'Потом я спрошу здесь, в Telegram, привязать ли номер, и покажу его. Никому не пересылайте этот код.'].join('\n'),
    alreadyLinked: (number) => `К аккаунту уже привязан WhatsApp ${number}. Отвязать: /unlink-whatsapp`,
    unlinked: (number) => `WhatsApp ${number} отвязан. Данные остались в аккаунте, а этот номер снова отдельный аккаунт.`,
    notLinked: 'WhatsApp не привязан. Привязать: /link-whatsapp в Telegram.',
    notifyUsage: 'Куда присылать напоминания и сводки: /notify-via whatsapp или /notify-via telegram.',
    notify: (channel) => channel === 'whatsapp'
      ? 'Напоминания и сводки буду присылать в WhatsApp. Если с последнего сообщения там прошло больше 24 часов, пришлю в Telegram.'
      : 'Напоминания и сводки буду присылать в Telegram.',
    linked: (number) => `Готово: WhatsApp ${number} привязан. Там доступны ваши заметки, задачи, память и подключения. Отвязать: /unlink-whatsapp`,
    declined: (number) => `Привязка ${number} отменена. Код больше не действует.`,
    expired: 'Это подтверждение уже недействительно. Для нового кода отправьте /link-whatsapp.',
    conflict: 'Не получилось: к аккаунту или к этому номеру уже привязан другой WhatsApp/Telegram. Сначала отвяжите его.',
    confirmOnlyInTelegram: 'Привязку подтверждают только в Telegram, где был выдан код.',
    linkedNotice: 'WhatsApp привязан к вашему аккаунту brAIn. Здесь теперь доступны ваши заметки, задачи и память.',
    prompt: (number) => [`Привязать WhatsApp ${number} к вашему аккаунту brAIn?`,
      'С этого номера будут доступны ваши заметки, задачи, память и подключения.',
      'Если вы не отправляли код с этого номера, нажмите «Нет».'].join('\n'),
    yes: 'Да',
    no: 'Нет',
  },
  kk: {
    unavailable: 'WhatsApp әзірге brAIn-ға қосылмаған.',
    fromWhatsApp: 'Байланыстыру коды Telegram-да беріледі: brAIn ботын ашып, /link-whatsapp жіберіңіз.',
    code: (code, link) => [`WhatsApp байланыстыру коды: ${code}`,
      `Оны 10 минут ішінде brAIn WhatsApp-чатына жіберіңіз${link ? ` (${link})` : ''}. Код бір реттік.`,
      'Содан кейін осы Telegram-да нөмірді көрсетіп, растауды сұраймын. Кодты ешкімге жібермеңіз.'].join('\n'),
    alreadyLinked: (number) => `Аккаунтқа WhatsApp ${number} байланыстырылған. Ажырату: /unlink-whatsapp`,
    unlinked: (number) => `WhatsApp ${number} ажыратылды. Деректер аккаунтта қалды, бұл нөмір қайтадан бөлек аккаунт.`,
    notLinked: 'WhatsApp байланыстырылмаған. Байланыстыру: Telegram-да /link-whatsapp.',
    notifyUsage: 'Еске салуларды қайда жіберу: /notify-via whatsapp немесе /notify-via telegram.',
    notify: (channel) => channel === 'whatsapp'
      ? 'Еске салулар мен шолуларды WhatsApp-қа жіберемін. Соңғы хабардан 24 сағаттан көп өтсе, Telegram-ға жіберемін.'
      : 'Еске салулар мен шолуларды Telegram-ға жіберемін.',
    linked: (number) => `Дайын: WhatsApp ${number} байланыстырылды. Ажырату: /unlink-whatsapp`,
    declined: (number) => `${number} байланыстыру тоқтатылды. Код енді жарамсыз.`,
    expired: 'Бұл растау енді жарамсыз. Жаңа код үшін /link-whatsapp жіберіңіз.',
    conflict: 'Болмады: аккаунтқа немесе бұл нөмірге басқа WhatsApp/Telegram байланыстырылған. Алдымен оны ажыратыңыз.',
    confirmOnlyInTelegram: 'Байланыстыру тек код берілген Telegram-да расталады.',
    linkedNotice: 'WhatsApp brAIn аккаунтыңызға байланыстырылды. Енді мұнда жазбаларыңыз, тапсырмаларыңыз және жадыңыз қолжетімді.',
    prompt: (number) => [`WhatsApp ${number} нөмірін brAIn аккаунтыңызға байланыстыру керек пе?`,
      'Бұл нөмірден жазбаларыңыз, тапсырмаларыңыз, жадыңыз және қосылымдарыңыз қолжетімді болады.',
      'Егер кодты бұл нөмірден жібермесеңіз, «Жоқ» басыңыз.'].join('\n'),
    yes: 'Иә',
    no: 'Жоқ',
  },
  en: {
    unavailable: 'WhatsApp is not connected to brAIn yet.',
    fromWhatsApp: 'Link codes are issued in Telegram: open the brAIn bot and send /link-whatsapp.',
    code: (code, link) => [`WhatsApp link code: ${code}`,
      `Send it to the brAIn WhatsApp chat within 10 minutes${link ? ` (${link})` : ''}. It works once.`,
      'Then I will ask you here in Telegram, showing the number, whether to link it. Never forward this code.'].join('\n'),
    alreadyLinked: (number) => `WhatsApp ${number} is already linked to this account. Unlink: /unlink-whatsapp`,
    unlinked: (number) => `WhatsApp ${number} was unlinked. Your data stays in this account; that number is a separate account again.`,
    notLinked: 'No WhatsApp is linked. Link one with /link-whatsapp in Telegram.',
    notifyUsage: 'Where reminders and briefs go: /notify-via whatsapp or /notify-via telegram.',
    notify: (channel) => channel === 'whatsapp'
      ? 'Reminders and briefs will go to WhatsApp. If more than 24 hours passed since your last WhatsApp message, they go to Telegram.'
      : 'Reminders and briefs will go to Telegram.',
    linked: (number) => `Done: WhatsApp ${number} is linked. Your notes, tasks, memory and connections are available there. Unlink: /unlink-whatsapp`,
    declined: (number) => `Linking ${number} was cancelled. The code no longer works.`,
    expired: 'This confirmation is no longer valid. Send /link-whatsapp for a new code.',
    conflict: 'That did not work: this account or that number is already linked elsewhere. Unlink it first.',
    confirmOnlyInTelegram: 'Linking is confirmed only in Telegram, where the code was issued.',
    linkedNotice: 'WhatsApp is linked to your brAIn account. Your notes, tasks and memory are available here now.',
    prompt: (number) => [`Link WhatsApp ${number} to your brAIn account?`,
      'That number will see your notes, tasks, memory and connections.',
      'If you did not send the code from that number, tap “No”.'].join('\n'),
    yes: 'Yes',
    no: 'No',
  },
};

export function channelLinkCopy(language: WhatsAppLanguage | undefined) {
  return copy[language ?? 'ru'];
}

/** The question sent to the code's owner in Telegram after a WhatsApp number presented the code. */
export function linkConfirmationPrompt(address: WhatsAppAddress, token: string, language?: WhatsAppLanguage): AgentReply {
  const words = channelLinkCopy(language);
  return { text: words.prompt(maskWhatsAppAddress(address)),
    buttons: [{ text: words.yes, data: `wl:y:${token}` }, { text: words.no, data: `wl:n:${token}` }] };
}

export interface ChannelLinkOptions {
  accounts: Pick<ChannelAccounts, 'issueCode' | 'unlinkOwner' | 'setNotifyChannel' | 'confirmLink'>;
  enabled: boolean;
  /** Public business number, for a wa.me link next to the code. */
  displayNumber?: string;
  checkLease: () => Promise<void>;
  language: () => Promise<WhatsAppLanguage | undefined>;
  /** Best effort message to the WhatsApp chat after the owner confirmed. */
  notifyWhatsApp?: (identityKey: string, address: WhatsAppAddress, text: string) => Promise<void>;
}

export async function channelLinkCommand(event: ChannelEvent, options: ChannelLinkOptions): Promise<AgentReply | null> {
  if (event.provider !== 'telegram' || event.provenance !== 'direct' || event.chatId !== event.senderId) return null;
  const text = event.input.kind === 'text' ? event.input.text.trim() : '';
  const decision = event.input.kind === 'decision' ? linkDecision.exec(event.input.data) : null;
  const link = linkCommand.test(text) || linkPhrase.test(text);
  const unlink = unlinkCommand.test(text) || unlinkPhrase.test(text);
  const notify = notifyCommand.exec(text) ?? notifyPhrase.exec(text);
  if (!decision && !link && !unlink && !notify) return null;
  const words = channelLinkCopy((await options.language()) ?? event.languageHint);
  const fromWhatsApp = event.channel === 'whatsapp';

  if (decision) {
    // The confirmation must come from the channel that issued the code, by its owner.
    if (fromWhatsApp || isChannelAccountSender(event.senderId)) return { text: words.confirmOnlyInTelegram };
    await options.checkLease();
    const result = await options.accounts.confirmLink(event.senderId, decision[2]!, decision[1] === 'y');
    if (result.status === 'expired') return { text: words.expired };
    if (result.status === 'conflict') return { text: words.conflict };
    if (result.status === 'declined') return { text: words.declined(result.address ? maskWhatsAppAddress(result.address) : 'WhatsApp') };
    await options.notifyWhatsApp?.(result.identityKey, result.address, words.linkedNotice)
      .catch(() => console.warn('WhatsApp link notice could not be delivered'));
    return { text: words.linked(maskWhatsAppAddress(result.address)) };
  }
  if (!options.enabled) return { text: words.unavailable };
  if (link) {
    if (fromWhatsApp || isChannelAccountSender(event.senderId)) return { text: words.fromWhatsApp };
    await options.checkLease();
    const issued = await options.accounts.issueCode(event.senderId);
    if ('linked' in issued) return { text: words.alreadyLinked(maskWhatsAppAddress(issued.linked)) };
    const code = formatLinkCode(issued.code);
    const url = options.displayNumber ? `https://wa.me/${options.displayNumber}?text=${encodeURIComponent(code)}` : null;
    return { text: words.code(code, url) };
  }
  if (unlink) {
    if (isChannelAccountSender(event.senderId)) return { text: words.notLinked };
    await options.checkLease();
    const address = await options.accounts.unlinkOwner(event.senderId);
    return { text: address ? words.unlinked(maskWhatsAppAddress(address)) : words.notLinked };
  }
  const target = notify?.[1]?.toLowerCase();
  if (!target) return { text: words.notifyUsage };
  if (isChannelAccountSender(event.senderId)) return { text: words.notLinked };
  const channel = /^(?:whatsapp|вотсап|ватсап)$/u.test(target) ? 'whatsapp' as const : 'telegram' as const;
  await options.checkLease();
  return { text: await options.accounts.setNotifyChannel(event.senderId, channel) ? words.notify(channel) : words.notLinked };
}
