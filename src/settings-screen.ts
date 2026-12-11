import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import type { AgentReply } from './agent.js';
import type { ChannelEvent } from './channels.js';
import { maskPhone, type CallSettings } from './call-store.js';
import type { NoteStyle } from './second-brain.js';
import { formatPassEnd } from './stars-messages.js';

/**
 * «Мои подключения и правила»: one message that shows what is connected and which rules are on, with buttons that
 * change them. Nothing here talks to a provider directly: every button reuses the existing command handler
 * (/google, /connect, /calls, memory, Stars) through the delegates in SettingsOptions, so there is one implementation
 * of each action.
 */

export type SettingsLanguage = 'en' | 'ru' | 'kk';
export type SettingsReply = AgentReply & {
  /** Replace the message that carried the pressed button instead of sending a new one. */
  edit?: true;
  /** Sent after the edit, for what cannot live in an edited message (the share-contact keyboard). */
  followUp?: AgentReply;
};
export type Delegated = AgentReply | 'invoice-sent' | null;

export const googleTestingDays = 7;
export const googleReconnectHintDays = 2;
export const defaultMeetingReminderMinutes = 15;
export const defaultBriefingTime = '08:30';
export const defaultResearchBriefMinutes = 30;
const confirmMinutes = 10;
const day = 86_400_000;

export interface ProfileView {
  language?: SettingsLanguage;
  timezone: string;
  /** Effective values: the person's own setting, else the Notion default. null means off. */
  reminderMinutes: number | null;
  briefingTime: string | null;
}

export interface SettingsOptions {
  /** The inbox key. Button tags are derived from it and bound to the person's privacy subject. */
  key: Buffer;
  subject: string;
  now?: () => Date;
  /** Checks the job lease and the owner's access. Runs before anything is read or changed. */
  checkAccess(): Promise<void>;
  profile(): Promise<ProfileView>;
  saveProfile(changes: { reminderMinutes?: number | null; briefingTime?: string | null }): Promise<void>;
  /** True while the Google app is in Testing mode, where access ends 7 days after the person agreed. */
  googleTestingMode: boolean;
  google: {
    configured: boolean;
    status(): Promise<{ connectedAt?: Date; reconnectRequired: boolean } | null>;
    run(event: ChannelEvent): Promise<Delegated>;
  };
  notion: {
    configured: boolean;
    /** Connected by the operator: the person cannot disconnect it. */
    managed: boolean;
    connected(): Promise<boolean>;
    disconnect(): Promise<boolean>;
    run(event: ChannelEvent): Promise<Delegated>;
  };
  calls: {
    available: boolean;
    get(): Promise<CallSettings>;
    run(event: ChannelEvent): Promise<Delegated>;
  };
  notes: {
    style(): Promise<NoteStyle>;
    run(event: ChannelEvent): Promise<Delegated>;
  };
  memory: {
    count(): Promise<number>;
    run(event: ChannelEvent): Promise<Delegated>;
  };
  /** Present only while RESEARCH_ENABLED is on: the opt-in automatic brief before meetings. */
  research?: {
    briefMinutes(): Promise<number | null>;
    setBriefMinutes(minutes: number | null): Promise<void>;
  };
  access: {
    paidUntil(): Promise<Date | null>;
    /** Present only while Telegram Stars payments are enabled. */
    stars: { price: number; periodDays: number } | null;
    buy(event: ChannelEvent): Promise<Delegated>;
  };
}

// ---------- recognising the request ----------

const phrases: Array<[RegExp, SettingsLanguage]> = [
  [/^(?:покажи(?:те)?\s+|открой(?:те)?\s+)?(?:мои\s+|все\s+)?(?:настройки|подключения)(?:\s+и\s+правила)?$/iu, 'ru'],
  [/^(?:мои\s+)?подключения\s+и\s+правила$/iu, 'ru'],
  [/^что\s+(?:у\s+меня\s+)?(?:сейчас\s+)?(?:подключено|включено)(?:\s+у\s+меня)?$/iu, 'ru'],
  [/^(?:show\s+(?:me\s+)?|open\s+)?(?:my\s+)?(?:settings|connections)(?:\s+and\s+rules)?$/iu, 'en'],
  [/^what(?:['’]s|\s+is|\s+do\s+i\s+have)?\s+(?:currently\s+)?(?:connected|set\s+up|switched\s+on|turned\s+on)(?:\s+for\s+me)?$/iu, 'en'],
  [/^what\s+do\s+i\s+have\s+(?:connected|switched\s+on|turned\s+on)$/iu, 'en'],
  [/^(?:менің\s+)?(?:баптауларым|қосылымдарым)(?:\s+мен\s+ережелерім)?(?:ды\s+көрсет(?:ші)?)?$/iu, 'kk'],
  [/^баптауларымды\s+көрсет(?:ші)?$/iu, 'kk'],
  [/^(?:баптаулар|қосылымдар)$/iu, 'kk'],
  [/^менде\s+не\s+(?:қосылған|қосулы|қосып\s+қойылған)$/iu, 'kk'],
];

/** Whole short messages only, so a sentence that merely mentions settings still reaches the assistant. */
export function parseSettingsRequest(text: string): { language?: SettingsLanguage } | null {
  const value = text.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  if (/^\/settings(?:@[\w_]+)?(?:\s.*)?$/iu.test(value)) return {};
  if (value.length > 60) return null;
  const plain = value.replace(/[\s?!.…]+$/u, '');
  for (const [pattern, language] of phrases) if (pattern.test(plain)) return { language };
  return null;
}

// ---------- buttons bound to the person ----------

const confirmActions = new Set(['gD', 'nD', 'pD']);
const actionCodes = ['h', 'gc', 'gr', 'gd', 'gD', 'nc', 'nd', 'nD', 'r0', 'r1', 'b0', 'b1', 'c1', 'c0', 'd15', 'd30', 'd60',
  'pd', 'pD', 'm', 's', 'ns0', 'ns1', 'ns2', 'br0', 'br1'] as const;
type Action = typeof actionCodes[number];
const callbackPattern = /^st:([A-Za-z0-9]{1,3}):([A-Za-z0-9_-]{16})$/u;

function tagKey(key: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', key, '', 'brAIn settings buttons v1', 32));
}

function bucketAt(now: Date): number {
  return Math.floor(now.getTime() / (confirmMinutes * 60_000));
}

function tagFor(key: Buffer, subject: string, action: Action, bucket: number): string {
  return createHmac('sha256', tagKey(key)).update(JSON.stringify([subject, action, bucket])).digest('base64url').slice(0, 16);
}

function sameTag(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The action in a pressed button, or null when the button was not made for this person. The tag covers the privacy
 * subject of whoever pressed it, so a button copied to, or pressed by, another account never validates. Buttons that
 * confirm a deletion also expire after 10-20 minutes.
 */
export function verifySettingsButton(data: string, key: Buffer, subject: string, now: Date): Action | null {
  const match = callbackPattern.exec(data);
  const action = match?.[1] as Action | undefined;
  if (!match || !action || !actionCodes.includes(action)) return null;
  const bucket = bucketAt(now);
  const candidates = confirmActions.has(action) ? [bucket, bucket - 1] : [0];
  return candidates.some((value) => sameTag(match[2]!, tagFor(key, subject, action, value))) ? action : null;
}

// ---------- copy ----------

const languageNames = { en: 'English', ru: 'русский', kk: 'қазақша' } as const;

type Copy = {
  locale: string;
  title: string;
  expired: string;
  unavailable: string;
  googleOn: string;
  googleExpiry: (date: string) => string;
  googleHint: (expired: boolean) => string;
  googleReconnect: string;
  googleOff: string;
  googleMissing: string;
  notionOn: (managed: boolean) => string;
  notionOff: string;
  notionMissing: string;
  reminders: (minutes: number | null, briefing: string | null) => string;
  callsUnavailable: string;
  calls: (settings: CallSettings) => string;
  notes: (style: NoteStyle) => string;
  memory: (count: number) => string;
  research: (minutes: number | null) => string;
  accessInvited: string;
  accessPaid: (date: string) => string;
  accessPaidStars: (date: string, price: number, days: number) => string;
  locale_line: (language: string, timezone: string) => string;
  commands: string;
  footer: string;
  button: {
    connectGoogle: string; reconnectGoogle: string; disconnectGoogle: string;
    connectNotion: string; disconnectNotion: string;
    remindersOff: string; remindersOn: (minutes: number) => string;
    briefingOff: string; briefingOn: (time: string) => string;
    callsOn: string; callsOff: string; delay: (minutes: number, current: boolean) => string; removeNumber: string;
    noteStyle: (style: NoteStyle, current: boolean) => string;
    memory: string; renew: (price: number) => string; back: string; confirm: string;
    researchOn: (minutes: number) => string; researchOff: string;
  };
  confirmGoogle: string;
  confirmNotion: string;
  confirmNumber: (phone: string) => string;
  note: {
    googleOff: string; googleAlready: string; notionOff: string; notionAlready: string; notionManaged: string;
    remindersOff: string; remindersOn: (minutes: number) => string; briefingOff: string; briefingOn: (time: string) => string;
    numberRemoved: string; numberNone: string; callsUnavailable: string; noteStyle: (style: NoteStyle) => string;
    researchOn: (minutes: number) => string; researchOff: string;
  };
};

const en: Copy = {
  locale: 'en-GB',
  title: 'My connections and rules',
  expired: 'That button is no longer valid. Send /settings to see where things stand now.',
  unavailable: 'isn’t available on this server yet',
  googleOn: 'Google — connected: I use Tasks for to-dos, Calendar for meetings and Docs for note copies.',
  googleExpiry: (date) => `Access runs until ${date} (Google test mode).`,
  googleHint: (expired) => expired
    ? 'Google access has probably run out. Tap “Reconnect Google” and I’ll pick up where I left off.'
    : 'Google access ends soon. Reconnect it in advance so I don’t lose your calendar and tasks.',
  googleReconnect: 'Google — access has expired or was revoked. Reconnect it so I can see your calendar and tasks again.',
  googleOff: 'Google — not connected. Connect it and I’ll put tasks, meetings and notes there.',
  googleMissing: 'Google — not available on this server yet.',
  notionOn: (managed) => `Notion — connected${managed ? ' (set up by the owner)' : ''}.`,
  notionOff: 'Notion — not connected.',
  notionMissing: 'Notion — self-serve connection isn’t available on this server.',
  reminders: (minutes, briefing) => `Reminders — meetings: ${minutes === null ? 'off' : `${minutes} min before`}; morning briefing: ${briefing === null ? 'off' : `at ${briefing}`}.`,
  callsUnavailable: 'Calls for missed reminders — not available yet. For now I’ll just message you here.',
  calls: (s) => `Calls for missed reminders — ${s.callByDefault ? `on: I call if you haven’t tapped “Seen” within ${s.delayMinutes} min` : 'off'}; `
    + `${s.phone ? `verified number ${maskPhone(s.phone)}` : 'no verified number'}.`,
  notes: (style) => `Notes — style: ${({ verbatim: 'verbatim', clean: 'clean (no filler words)', polished: 'polished (clearer and structured)' })[style]}.`,
  memory: (count) => count === 0 ? 'Memory — nothing saved yet. Say “remember that…” and I will.' : `Memory — I remember ${count} ${count === 1 ? 'thing' : 'things'} about you.`,
  research: (minutes) => minutes === null ? 'Meeting briefs — off. I can send a short brief from your notes before a meeting.' : `Meeting briefs — on: a short brief from your notes ${minutes} min before meetings. I only search the web after you tap a button.`,
  accessInvited: 'Access — by invitation, no end date.',
  accessPaid: (date) => `Access — paid until ${date}.`,
  accessPaidStars: (date, price, days) => `Access — paid until ${date}. You can extend it for ${price} ⭐ (${days} days are added after that date).`,
  locale_line: (language, timezone) => `Language and time zone — ${language}, ${timezone}. Change them with /language and /timezone.`,
  commands: 'More: /reminders · /meet · /reminder 15 · /briefing 08:30 · /timezone Asia/Almaty · /language en · /note_style',
  footer: 'Tap a button below to change something.',
  button: {
    connectGoogle: 'Connect Google', reconnectGoogle: 'Reconnect Google', disconnectGoogle: 'Disconnect Google',
    connectNotion: 'Connect Notion', disconnectNotion: 'Disconnect Notion',
    remindersOff: 'Turn off meeting reminders', remindersOn: (minutes) => `Remind me ${minutes} min before meetings`,
    briefingOff: 'Turn off morning briefing', briefingOn: (time) => `Morning briefing at ${time}`,
    callsOn: 'Turn on calls', callsOff: 'Turn off calls', delay: (minutes, current) => `${current ? '✓ ' : ''}Call after ${minutes} min`,
    noteStyle: (style, current) => `${current ? '✓ ' : ''}Notes: ${style}`,
    removeNumber: 'Remove my number', memory: 'Show what you remember', renew: (price) => `Extend access — ${price} ⭐`,
    back: 'Cancel', confirm: 'Yes, do it',
    researchOn: (minutes) => `Brief me ${minutes} min before meetings`, researchOff: 'Turn off meeting briefs',
  },
  confirmGoogle: 'Disconnect Google? I’ll stop seeing your calendar and tasks and won’t write anything there. What’s already in Google stays where it is.',
  confirmNotion: 'Disconnect Notion? I’ll stop reading and changing your Notion pages. The pages themselves stay in Notion.',
  confirmNumber: (phone) => `Delete the number ${maskPhone(phone)}? Calls will be switched off too.`,
  note: {
    googleOff: 'Google is disconnected. Your records stay in Google.', googleAlready: 'Google wasn’t connected.',
    notionOff: 'Notion is disconnected. Your pages stay in Notion.', notionAlready: 'Notion wasn’t connected.',
    notionManaged: 'This Notion connection is managed by the owner, so I can’t disconnect it here.',
    remindersOff: 'Meeting reminders are off.', remindersOn: (minutes) => `I’ll remind you ${minutes} min before meetings.`,
    briefingOff: 'The morning briefing is off.', briefingOn: (time) => `I’ll send the morning briefing at ${time}.`,
    numberRemoved: 'Your number is deleted and calls are off.', numberNone: 'I don’t have a number saved.',
    callsUnavailable: 'Calls aren’t available yet.',
    noteStyle: (style) => `Note style is now ${style}.`,
    researchOn: (minutes) => `I’ll send a brief ${minutes} min before meetings.`, researchOff: 'Meeting briefs are off.',
  },
};

const ru: Copy = {
  locale: 'ru-RU',
  title: 'Мои подключения и правила',
  expired: 'Эта кнопка больше не действует. Отправьте /settings, чтобы увидеть актуальное состояние.',
  unavailable: 'пока недоступно на этом сервере',
  googleOn: 'Google — подключён: задачи кладу в Tasks, встречи в Calendar, копии заметок в Docs.',
  googleExpiry: (date) => `Доступ действует до ${date} (тестовый режим Google).`,
  googleHint: (expired) => expired
    ? 'Доступ к Google, похоже, закончился. Нажмите «Переподключить Google», и я продолжу с того же места.'
    : 'Доступ к Google скоро закончится. Переподключите его заранее, чтобы я не потерял календарь и задачи.',
  googleReconnect: 'Google — доступ истёк или отозван. Переподключите, и я снова увижу календарь и задачи.',
  googleOff: 'Google — не подключён. Подключите, и я буду ставить туда задачи, встречи и заметки.',
  googleMissing: 'Google — пока недоступен на этом сервере.',
  notionOn: (managed) => `Notion — подключён${managed ? ' (настроил владелец)' : ''}.`,
  notionOff: 'Notion — не подключён.',
  notionMissing: 'Notion — самостоятельное подключение на этом сервере недоступно.',
  reminders: (minutes, briefing) => `Напоминания — о встречах: ${minutes === null ? 'выключены' : `за ${minutes} мин.`}; утренняя сводка: ${briefing === null ? 'выключена' : `в ${briefing}`}.`,
  callsUnavailable: 'Звонки при пропущенном напоминании — пока недоступны. Пока просто напишу вам здесь.',
  calls: (s) => `Звонки при пропущенном напоминании — ${s.callByDefault ? `включены: позвоню, если не нажмёте «Прочитано» в течение ${s.delayMinutes} мин.` : 'выключены'}; `
    + `${s.phone ? `подтверждённый номер ${maskPhone(s.phone)}` : 'номер не подтверждён'}.`,
  notes: (style) => `Заметки — режим: ${({ verbatim: 'дословно', clean: 'чистка (без слов-паразитов)', polished: 'яснее и структурированно' })[style]}.`,
  memory: (count) => count === 0 ? 'Память — пока ничего не сохранено. Скажите «запомни, что…», и я запомню.' : `Память — помню о вас ${count} ${plural(count, 'вещь', 'вещи', 'вещей')}.`,
  research: (minutes) => minutes === null ? 'Подготовка к встречам — выключена. Могу присылать короткую справку из заметок перед встречей.' : `Подготовка к встречам — включена: за ${minutes} мин. пришлю короткую справку из заметок. В интернете ищу только после вашей кнопки.`,
  accessInvited: 'Доступ — по приглашению, без срока.',
  accessPaid: (date) => `Доступ — оплачен до ${date}.`,
  accessPaidStars: (date, price, days) => `Доступ — оплачен до ${date}. Можно продлить за ${price} ⭐ (${days} дн. добавятся после этой даты).`,
  locale_line: (language, timezone) => `Язык и часовой пояс — ${language}, ${timezone}. Меняются командами /language и /timezone.`,
  commands: 'Ещё: /reminders · /meet · /reminder 15 · /briefing 08:30 · /timezone Asia/Almaty · /language ru · /note_style',
  footer: 'Нажмите кнопку ниже, чтобы что-то изменить.',
  button: {
    connectGoogle: 'Подключить Google', reconnectGoogle: 'Переподключить Google', disconnectGoogle: 'Отключить Google',
    connectNotion: 'Подключить Notion', disconnectNotion: 'Отключить Notion',
    remindersOff: 'Выключить напоминания о встречах', remindersOn: (minutes) => `Напоминать за ${minutes} мин. до встреч`,
    briefingOff: 'Выключить утреннюю сводку', briefingOn: (time) => `Утренняя сводка в ${time}`,
    callsOn: 'Включить звонки', callsOff: 'Выключить звонки', delay: (minutes, current) => `${current ? '✓ ' : ''}Звонить через ${minutes} мин.`,
    noteStyle: (style, current) => `${current ? '✓ ' : ''}Заметки: ${({ verbatim: 'дословно', clean: 'чистка', polished: 'обработка' })[style]}`,
    removeNumber: 'Удалить мой номер', memory: 'Показать, что вы помните', renew: (price) => `Продлить доступ — ${price} ⭐`,
    back: 'Отмена', confirm: 'Да, выполнить',
    researchOn: (minutes) => `Готовить к встречам за ${minutes} мин.`, researchOff: 'Выключить подготовку к встречам',
  },
  confirmGoogle: 'Отключить Google? Я перестану видеть календарь и задачи и ничего туда не запишу. То, что уже есть в Google, останется на месте.',
  confirmNotion: 'Отключить Notion? Я перестану читать и менять ваши страницы в Notion. Сами страницы останутся в Notion.',
  confirmNumber: (phone) => `Удалить номер ${maskPhone(phone)}? Звонки тоже выключатся.`,
  note: {
    googleOff: 'Google отключён. Ваши записи остаются в Google.', googleAlready: 'Google и так не был подключён.',
    notionOff: 'Notion отключён. Ваши страницы остаются в Notion.', notionAlready: 'Notion и так не был подключён.',
    notionManaged: 'Это подключение Notion настроил владелец, поэтому отключить его здесь нельзя.',
    remindersOff: 'Напоминания о встречах выключены.', remindersOn: (minutes) => `Буду напоминать о встречах за ${minutes} мин.`,
    briefingOff: 'Утренняя сводка выключена.', briefingOn: (time) => `Буду присылать утреннюю сводку в ${time}.`,
    numberRemoved: 'Номер удалён, звонки выключены.', numberNone: 'Сохранённого номера нет.',
    callsUnavailable: 'Звонки пока недоступны.',
    noteStyle: (style) => `Режим заметок: ${style}.`,
    researchOn: (minutes) => `Буду присылать справку за ${minutes} мин. до встреч.`, researchOff: 'Подготовка к встречам выключена.',
  },
};

const kk: Copy = {
  locale: 'kk-KZ',
  title: 'Менің қосылымдарым мен ережелерім',
  expired: 'Бұл батырма енді жұмыс істемейді. Қазіргі жағдайды көру үшін /settings жіберіңіз.',
  unavailable: 'бұл серверде әзірге қолжетімсіз',
  googleOn: 'Google — қосулы: тапсырмаларды Tasks-қа, кездесулерді Calendar-ға, жазбалардың көшірмесін Docs-қа саламын.',
  googleExpiry: (date) => `Қолжетімділік ${date} дейін жарамды (Google сынақ режимі).`,
  googleHint: (expired) => expired
    ? 'Google қолжетімділігі біткен сияқты. «Google-ды қайта қосу» батырмасын басыңыз, мен тоқтаған жерден жалғастырамын.'
    : 'Google қолжетімділігі жақында бітеді. Күнтізбе мен тапсырмалар жоғалмауы үшін алдын ала қайта қосыңыз.',
  googleReconnect: 'Google — қолжетімділік біткен немесе кері қайтарылған. Қайта қосыңыз, мен күнтізбе мен тапсырмаларды қайта көремін.',
  googleOff: 'Google — қосылмаған. Қосыңыз, мен тапсырма, кездесу және жазбаларды сонда саламын.',
  googleMissing: 'Google — бұл серверде әзірге қолжетімсіз.',
  notionOn: (managed) => `Notion — қосулы${managed ? ' (иесі бапталған)' : ''}.`,
  notionOff: 'Notion — қосылмаған.',
  notionMissing: 'Notion — өз бетімен қосу бұл серверде қолжетімсіз.',
  reminders: (minutes, briefing) => `Еске салғыштар — кездесулер: ${minutes === null ? 'өшірулі' : `${minutes} мин бұрын`}; таңертеңгі шолу: ${briefing === null ? 'өшірулі' : `${briefing}-де`}.`,
  callsUnavailable: 'Өткізіліп алынған еске салғыштар үшін қоңыраулар — әзірге қолжетімсіз. Әзірге осы чатқа жазамын.',
  calls: (s) => `Өткізіліп алынған еске салғыштар үшін қоңыраулар — ${s.callByDefault ? `қосулы: ${s.delayMinutes} минут ішінде «Оқыдым» баспасаңыз, қоңырау шаламын` : 'өшірулі'}; `
    + `${s.phone ? `расталған нөмір ${maskPhone(s.phone)}` : 'расталған нөмір жоқ'}.`,
  notes: (style) => `Жазбалар — режим: ${({ verbatim: 'сөзбе-сөз', clean: 'тазалау (бос сөздерсіз)', polished: 'анығырақ және құрылымды' })[style]}.`,
  memory: (count) => count === 0 ? 'Есте сақтау — әзірге ештеңе жоқ. «Есіңде болсын, …» деңіз, мен сақтаймын.' : `Есте сақтау — сіз туралы ${count} дерек есімде.`,
  research: (minutes) => minutes === null ? 'Кездесуге дайындық — өшірулі. Кездесу алдында жазбаларыңыздан қысқа анықтама жібере аламын.' : `Кездесуге дайындық — қосулы: ${minutes} мин бұрын жазбаларыңыздан қысқа анықтама жіберемін. Интернеттен батырма басқаннан кейін ғана іздеймін.`,
  accessInvited: 'Қолжетімділік — шақыру бойынша, мерзімсіз.',
  accessPaid: (date) => `Қолжетімділік — ${date} дейін төленген.`,
  accessPaidStars: (date, price, days) => `Қолжетімділік — ${date} дейін төленген. ${price} ⭐ төлеп ұзартуға болады (сол күннен кейін ${days} күн қосылады).`,
  locale_line: (language, timezone) => `Тіл және уақыт белдеуі — ${language}, ${timezone}. /language және /timezone командаларымен өзгереді.`,
  commands: 'Тағы: /reminders · /meet · /reminder 15 · /briefing 08:30 · /timezone Asia/Almaty · /language kk · /note_style',
  footer: 'Бірдеңені өзгерту үшін төмендегі батырманы басыңыз.',
  button: {
    connectGoogle: 'Google-ды қосу', reconnectGoogle: 'Google-ды қайта қосу', disconnectGoogle: 'Google-ды ажырату',
    connectNotion: 'Notion-ды қосу', disconnectNotion: 'Notion-ды ажырату',
    remindersOff: 'Кездесу еске салғыштарын өшіру', remindersOn: (minutes) => `Кездесуден ${minutes} мин бұрын еске салу`,
    briefingOff: 'Таңертеңгі шолуды өшіру', briefingOn: (time) => `Таңертеңгі шолу ${time}-де`,
    callsOn: 'Қоңырауларды қосу', callsOff: 'Қоңырауларды өшіру', delay: (minutes, current) => `${current ? '✓ ' : ''}${minutes} мин кейін қоңырау шалу`,
    noteStyle: (style, current) => `${current ? '✓ ' : ''}Жазбалар: ${({ verbatim: 'сөзбе-сөз', clean: 'тазалау', polished: 'өңдеу' })[style]}`,
    removeNumber: 'Нөмірімді жою', memory: 'Не есіңде екенін көрсету', renew: (price) => `Қолжетімділікті ұзарту — ${price} ⭐`,
    back: 'Бас тарту', confirm: 'Иә, орындау',
    researchOn: (minutes) => `Кездесуден ${minutes} мин бұрын дайындау`, researchOff: 'Кездесуге дайындықты өшіру',
  },
  confirmGoogle: 'Google-ды ажыратайын ба? Күнтізбе мен тапсырмаларды көрмеймін және ештеңе жазбаймын. Google-да бұрыннан бар нәрсе орнында қалады.',
  confirmNotion: 'Notion-ды ажыратайын ба? Notion беттеріңізді оқымаймын және өзгертпеймін. Беттердің өзі Notion-да қалады.',
  confirmNumber: (phone) => `${maskPhone(phone)} нөмірін жойайын ба? Қоңыраулар да өшеді.`,
  note: {
    googleOff: 'Google ажыратылды. Жазбаларыңыз Google-да қалады.', googleAlready: 'Google қосылмаған еді.',
    notionOff: 'Notion ажыратылды. Беттеріңіз Notion-да қалады.', notionAlready: 'Notion қосылмаған еді.',
    notionManaged: 'Бұл Notion қосылымын иесі бапталған, сондықтан мұнда ажыратуға болмайды.',
    remindersOff: 'Кездесу еске салғыштары өшірулі.', remindersOn: (minutes) => `Кездесуден ${minutes} мин бұрын еске саламын.`,
    briefingOff: 'Таңертеңгі шолу өшірулі.', briefingOn: (time) => `Таңертеңгі шолуды ${time}-де жіберемін.`,
    numberRemoved: 'Нөмір жойылды, қоңыраулар өшірулі.', numberNone: 'Сақталған нөмір жоқ.',
    callsUnavailable: 'Қоңыраулар әзірге қолжетімсіз.',
    noteStyle: (style) => `Жазба режимі: ${style}.`,
    researchOn: (minutes) => `Кездесуден ${minutes} мин бұрын анықтама жіберемін.`, researchOff: 'Кездесуге дайындық өшірулі.',
  },
};

const copies: Record<SettingsLanguage, Copy> = { en, ru, kk };

function plural(count: number, one: string, few: string, many: string): string {
  const last = count % 10;
  const tens = count % 100;
  return tens >= 11 && tens <= 14 ? many : last === 1 ? one : last >= 2 && last <= 4 ? few : many;
}

// ---------- rendering ----------

/** «7 января 2027»: the Russian locale appends « г.», which would double the full stop that ends the sentence. */
function formatDate(date: Date, language: SettingsLanguage, timeZone: string): string {
  return formatPassEnd(date, language, timeZone).replace(/\s*г\.$/u, '');
}

export interface SettingsSnapshot {
  profile: ProfileView;
  google: { configured: boolean; connected: boolean; reconnectRequired: boolean; expiresAt?: Date };
  notion: { configured: boolean; connected: boolean; managed: boolean };
  calls: { available: boolean; settings: CallSettings };
  noteStyle: NoteStyle;
  memories: number;
  /** Minutes before a meeting for the automatic brief; undefined when the feature is not available here. */
  researchBrief?: number | null;
  access: { paidUntil: Date | null; stars: { price: number; periodDays: number } | null };
  now: Date;
}

function button(options: Pick<SettingsOptions, 'key' | 'subject'>, now: Date, text: string, action: Action) {
  const bucket = confirmActions.has(action) ? bucketAt(now) : 0;
  return { text, data: `st:${action}:${tagFor(options.key, options.subject, action, bucket)}` };
}

/** The settings message and its buttons. Every line is one section with its status. */
export function renderSettings(snapshot: SettingsSnapshot, language: SettingsLanguage, options: Pick<SettingsOptions, 'key' | 'subject'>,
  note?: string): AgentReply {
  const words = copies[language];
  const { google, notion, calls, access, profile, now } = snapshot;
  const press = (text: string, action: Action) => button(options, now, text, action);
  const lines: string[] = [words.title, ''];
  const buttons: AgentReply['buttons'] = [];
  if (note) lines.push(note, '');

  // Google
  const expired = google.expiresAt !== undefined && google.expiresAt.getTime() <= now.getTime();
  const expiresSoon = google.expiresAt !== undefined && google.expiresAt.getTime() - now.getTime() <= googleReconnectHintDays * day;
  if (!google.configured) lines.push(words.googleMissing);
  else if (!google.connected) {
    lines.push(words.googleOff);
    buttons.push(press(words.button.connectGoogle, 'gc'));
  } else if (google.reconnectRequired) {
    lines.push(words.googleReconnect);
    buttons.push(press(words.button.reconnectGoogle, 'gr'), press(words.button.disconnectGoogle, 'gd'));
  } else {
    lines.push(`${words.googleOn}${google.expiresAt ? ` ${words.googleExpiry(formatDate(google.expiresAt, language, profile.timezone))}` : ''}`);
    if (expiresSoon) lines.push(`  ${words.googleHint(expired)}`);
    buttons.push(press(words.button.reconnectGoogle, 'gr'), press(words.button.disconnectGoogle, 'gd'));
  }

  // Notion
  if (notion.connected) {
    lines.push(words.notionOn(notion.managed));
    if (!notion.managed) buttons.push(press(words.button.disconnectNotion, 'nd'));
  } else if (notion.configured) {
    lines.push(words.notionOff);
    buttons.push(press(words.button.connectNotion, 'nc'));
  } else lines.push(words.notionMissing);

  // Meeting reminders and the morning briefing
  lines.push(words.reminders(profile.reminderMinutes, profile.briefingTime));
  buttons.push(profile.reminderMinutes === null ? press(words.button.remindersOn(defaultMeetingReminderMinutes), 'r1')
    : press(words.button.remindersOff, 'r0'));
  buttons.push(profile.briefingTime === null ? press(words.button.briefingOn(defaultBriefingTime), 'b1') : press(words.button.briefingOff, 'b0'));

  // Calls
  if (!calls.available) lines.push(words.callsUnavailable);
  else {
    lines.push(words.calls(calls.settings));
    buttons.push(press(calls.settings.callByDefault ? words.button.callsOff : words.button.callsOn, calls.settings.callByDefault ? 'c0' : 'c1'));
    for (const minutes of [15, 30, 60] as const) {
      buttons.push(press(words.button.delay(minutes, calls.settings.delayMinutes === minutes), `d${minutes}`));
    }
    if (calls.settings.phone) buttons.push(press(words.button.removeNumber, 'pd'));
  }

  // Notes
  lines.push(words.notes(snapshot.noteStyle));
  (['verbatim', 'clean', 'polished'] as const).forEach((style, index) => {
    buttons.push(press(words.button.noteStyle(style, snapshot.noteStyle === style), (['ns0', 'ns1', 'ns2'] as const)[index]!));
  });

  // Memory
  lines.push(words.memory(snapshot.memories));
  if (snapshot.memories > 0) buttons.push(press(words.button.memory, 'm'));

  // Meeting briefs (only while research is enabled)
  if (snapshot.researchBrief !== undefined) {
    lines.push(words.research(snapshot.researchBrief));
    buttons.push(snapshot.researchBrief === null ? press(words.button.researchOn(defaultResearchBriefMinutes), 'br1') : press(words.button.researchOff, 'br0'));
  }

  // Access
  if (access.paidUntil) {
    const date = formatDate(access.paidUntil, language, profile.timezone);
    if (access.stars) {
      lines.push(words.accessPaidStars(date, access.stars.price, access.stars.periodDays));
      buttons.push(press(words.button.renew(access.stars.price), 's'));
    } else lines.push(words.accessPaid(date));
  } else lines.push(words.accessInvited);

  lines.push(words.locale_line(languageNames[profile.language ?? language], profile.timezone), words.commands, '', words.footer);
  return { text: lines.join('\n'), buttons };
}

function confirmation(text: string, confirmAction: Action, language: SettingsLanguage, options: Pick<SettingsOptions, 'key' | 'subject'>, now: Date): SettingsReply {
  const words = copies[language];
  return { text, edit: true, buttons: [button(options, now, words.button.confirm, confirmAction), button(options, now, words.button.back, 'h')] };
}

// ---------- the command ----------

function eligible(event: ChannelEvent): boolean {
  return event.provider === 'telegram' && event.provenance === 'direct' && event.chatId === event.senderId;
}

function asText(event: ChannelEvent, text: string): ChannelEvent {
  return { ...event, input: { kind: 'text', text } };
}

function asDecision(event: ChannelEvent, data: string): ChannelEvent {
  const callbackId = event.input.kind === 'decision' ? event.input.callbackId : 'settings';
  return { ...event, input: { kind: 'decision', callbackId, data } };
}

async function snapshotOf(options: SettingsOptions, now: Date): Promise<SettingsSnapshot> {
  const [profile, google, notionConnected, calls, memories, paidUntil, noteStyle, researchBrief] = await Promise.all([
    options.profile(),
    options.google.configured ? options.google.status() : Promise.resolve(null),
    options.notion.connected(),
    options.calls.get(),
    options.memory.count(),
    options.access.paidUntil(),
    options.notes.style(),
    options.research ? options.research.briefMinutes() : Promise.resolve(undefined),
  ]);
  const expiresAt = options.googleTestingMode && google?.connectedAt
    ? new Date(google.connectedAt.getTime() + googleTestingDays * day) : undefined;
  return {
    profile,
    google: { configured: options.google.configured, connected: google !== null, reconnectRequired: google?.reconnectRequired ?? false,
      ...(expiresAt ? { expiresAt } : {}) },
    notion: { configured: options.notion.configured, connected: notionConnected, managed: options.notion.managed },
    calls: { available: options.calls.available, settings: calls },
    noteStyle, memories, ...(researchBrief !== undefined ? { researchBrief } : {}), access: { paidUntil, stars: options.access.stars }, now,
  };
}

/**
 * /settings, natural phrases in Russian, Kazakh and English, and the buttons under the settings message.
 * Only direct private messages from the owner are considered; a button pressed by anyone else is refused before
 * anything is read or changed.
 */
export async function settingsCommand(event: ChannelEvent, options: SettingsOptions): Promise<SettingsReply | 'invoice-sent' | null> {
  const now = (options.now ?? (() => new Date()))();
  let action: Action | null = null;
  let phraseLanguage: SettingsLanguage | undefined;
  if (event.input.kind === 'decision') {
    if (!event.input.data.startsWith('st:')) return null;
    if (!eligible(event)) return { text: copies[event.languageHint ?? 'en'].expired };
    action = verifySettingsButton(event.input.data, options.key, options.subject, now);
    if (!action) return { text: copies[event.languageHint ?? 'en'].expired };
  } else if (event.input.kind === 'text') {
    if (!eligible(event)) return null;
    const request = parseSettingsRequest(event.input.text);
    if (!request) return null;
    phraseLanguage = request.language;
  } else return null;

  await options.checkAccess();
  const profile = await options.profile();
  const language: SettingsLanguage = profile.language ?? phraseLanguage ?? event.languageHint ?? 'en';
  const words = copies[language];
  const show = async (note?: string, edit = action !== null): Promise<SettingsReply> => {
    const reply = renderSettings(await snapshotOf(options, now), language, options, note);
    return edit ? { ...reply, edit: true } : reply;
  };

  const text = (value: string) => asText(event, value);
  const reuse = async (delegated: Promise<Delegated>): Promise<SettingsReply | 'invoice-sent'> => {
    const reply = await delegated;
    return reply === null ? show() : reply;
  };

  switch (action) {
    case null:
    case 'h':
      return show();
    case 'gc': return reuse(options.google.run(text('/google')));
    case 'gr': return reuse(options.google.run(text('/google-reconnect'))); // internal-command: never printed
    case 'nc': return reuse(options.notion.run(text('/connect')));
    case 'm': return reuse(options.memory.run(asDecision(event, `um:p:${language}`)));
    case 's': return reuse(options.access.buy(asDecision(event, 'pay:buy')));
    case 'gd': return confirmation(words.confirmGoogle, 'gD', language, options, now);
    case 'nd':
      return options.notion.managed ? show(words.note.notionManaged) : confirmation(words.confirmNotion, 'nD', language, options, now);
    case 'pd': {
      const { phone } = await options.calls.get();
      return phone ? confirmation(words.confirmNumber(phone), 'pD', language, options, now) : show(words.note.numberNone);
    }
    case 'gD': {
      const before = await options.google.status();
      await options.google.run(text('/google-disconnect')); // internal-command: never printed
      return show(before ? words.note.googleOff : words.note.googleAlready);
    }
    case 'nD': {
      if (options.notion.managed) return show(words.note.notionManaged);
      return show(await options.notion.disconnect() ? words.note.notionOff : words.note.notionAlready);
    }
    case 'pD': {
      if (!options.calls.available) return show(words.note.callsUnavailable);
      const { phone } = await options.calls.get();
      if (!phone) return show(words.note.numberNone);
      await options.calls.run(text('/calls remove'));
      return show(words.note.numberRemoved);
    }
    case 'ns0':
    case 'ns1':
    case 'ns2': {
      const style = (['verbatim', 'clean', 'polished'] as const)[Number(action.slice(2))]!;
      await options.notes.run(text(`/note-style ${style}`)); // internal-command: never printed
      return show(words.note.noteStyle(style));
    }
    case 'r0':
    case 'r1': {
      await options.saveProfile({ reminderMinutes: action === 'r0' ? null : defaultMeetingReminderMinutes });
      return show(action === 'r0' ? words.note.remindersOff : words.note.remindersOn(defaultMeetingReminderMinutes));
    }
    case 'br0':
    case 'br1': {
      if (!options.research) return show();
      await options.research.setBriefMinutes(action === 'br0' ? null : defaultResearchBriefMinutes);
      return show(action === 'br0' ? words.note.researchOff : words.note.researchOn(defaultResearchBriefMinutes));
    }
    case 'b0':
    case 'b1': {
      await options.saveProfile({ briefingTime: action === 'b0' ? null : defaultBriefingTime });
      return show(action === 'b0' ? words.note.briefingOff : words.note.briefingOn(defaultBriefingTime));
    }
    case 'c1':
    case 'c0':
    case 'd15':
    case 'd30':
    case 'd60': {
      if (!options.calls.available) return show(words.note.callsUnavailable);
      const command = action === 'c1' ? '/calls on' : action === 'c0' ? '/calls off' : `/calls ${action.slice(1)}`;
      const reply = await options.calls.run(text(command));
      if (reply === null || reply === 'invoice-sent') return show();
      // Calls were switched on but there is no number yet: the share-contact keyboard has to be its own message.
      if (reply.contactRequest) return { ...(await show()), followUp: reply };
      return show(reply.text);
    }
  }
}
