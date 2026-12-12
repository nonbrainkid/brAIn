import { tap } from './commands.js';
import { z } from 'zod';
import type { AgentReply } from './agent.js';
import type { ChannelEvent } from './channels.js';
import { isPrivateBookingEvent, packBookingRequestId, unpackBookingRequestId } from './event-booking-change-chat.js';
import { openBookingIssueCount, type BookingIssue, type BookingIssueAlertSettings, type EventBooking, type EventBookingIdentity,
  type EventBookingStore } from './event-booking-store.js';
import { localClock, localMinute } from './reminders.js';
import type { BotLanguage } from './telegram-profiles.js';

type Role = 'owner' | 'supplier';
type Options = {
  store: Pick<EventBookingStore, 'get' | 'guest' | 'reportIssue' | 'resolveIssue' | 'issueAlertSettings'>;
  checkLease(): Promise<void>;
  isActive(identity: EventBookingIdentity): Promise<boolean>;
  settings(identity: EventBookingIdentity): Promise<{ language?: BotLanguage }>;
};

type Command = { bookingId: string; role: Role } & (
  { kind: 'list' } | { kind: 'report'; text: string } | { kind: 'detail' | 'review' | 'resolve'; issueId: string }
  | { kind: 'alerts'; enabled?: boolean }
);
const uuid = z.uuid();
const alertUsage = '/event_issue_alerts <booking ID> [on|off]';

const copy = {
  en: {
    unavailable: 'This booking issue is unavailable.',
    invalid: 'Open the booking for the correct issue commands. A report needs the booking ID and up to 600 characters.',
    open: 'Open booking issues', resolved: 'Resolved issues', none: 'No open issues.',
    title: 'Booking issue', review: 'Review this exact issue before marking it resolved.',
    owner: 'Organizer', supplier: 'Supplier', unknown: 'Unknown author', unknownTime: 'Time unknown',
    marked: 'Booking issue marked resolved.', repeat: 'This booking issue was already resolved.', approve: 'Mark this issue resolved',
    saved: 'Booking issue recorded for review.', limit: 'This booking has reached its issue limit. Open the issue list to review the reports.',
    report: 'Report an issue', details: '<details>', earlier: 'Earlier resolved issues',
    resolvedAt: 'Resolved by the organizer',
    alerts: {
      title: 'Supplier issue alerts', on: 'on', off: 'off', latest: 'Latest alert', closed: 'This booking is closed to new reports.',
      permission: 'Get a brief Telegram alert in this chat for each new report from the booked supplier. Open the report in brAIn to read its details.',
      outcome: { pending: 'queued', sending: 'awaiting Telegram’s response', retryable: 'retry scheduled',
        sent: 'accepted by Telegram', rejected: 'rejected by Telegram', uncertain: 'Telegram acceptance unknown',
        suppressed: 'send skipped', expired: 'delivery window expired' },
    },
  },
  ru: {
    unavailable: 'Эта проблема бронирования недоступна.',
    invalid: 'Открой бронирование, чтобы увидеть команды. Для отчёта нужны ID бронирования и описание до 600 символов.',
    open: 'Открытые проблемы', resolved: 'Решённые проблемы', none: 'Открытых проблем нет.',
    title: 'Проблема бронирования', review: 'Проверь именно эту проблему, прежде чем отметить её решённой.',
    owner: 'Организатор', supplier: 'Исполнитель', unknown: 'Автор неизвестен', unknownTime: 'Время неизвестно',
    marked: 'Проблема отмечена решённой.', repeat: 'Эта проблема уже отмечена решённой.', approve: 'Отметить эту проблему решённой',
    saved: 'Проблема записана для проверки.', limit: 'Достигнут лимит проблем для этого бронирования. Проверь список отчётов.',
    report: 'Сообщить о проблеме', details: '<описание>', earlier: 'Ранее решённые проблемы',
    resolvedAt: 'Организатор отметил проблему решённой',
    alerts: {
      title: 'Оповещения о проблемах от исполнителя', on: 'включены', off: 'выключены', latest: 'Последнее оповещение',
      closed: 'Приём новых отчётов по этому бронированию закрыт.',
      permission: 'Получай в этом чате короткое оповещение о каждом новом отчёте от исполнителя. Данные отчёта можно прочитать в brAIn.',
      outcome: { pending: 'в очереди', sending: 'ожидается ответ Telegram', retryable: 'запланирована повторная отправка',
        sent: 'принято Telegram', rejected: 'отклонено Telegram', uncertain: 'подтверждение Telegram неизвестно',
        suppressed: 'отправка пропущена', expired: 'срок отправки истёк' },
    },
  },
  kk: {
    unavailable: 'Бұл бронь мәселесі қолжетімсіз.',
    invalid: 'Командаларды көру үшін броньды аш. Хабарлама үшін бронь ID-сі және 600 таңбаға дейінгі сипаттама қажет.',
    open: 'Ашық мәселелер', resolved: 'Шешілген мәселелер', none: 'Ашық мәселе жоқ.',
    title: 'Бронь мәселесі', review: 'Шешілді деп белгілемес бұрын осы мәселені тексер.',
    owner: 'Ұйымдастырушы', supplier: 'Орындаушы', unknown: 'Автор белгісіз', unknownTime: 'Уақыты белгісіз',
    marked: 'Мәселе шешілді деп белгіленді.', repeat: 'Бұл мәселе шешілді деп белгіленген.', approve: 'Осы мәселені шешілді деп белгілеу',
    saved: 'Мәселе тексеру үшін тіркелді.', limit: 'Бұл бронь бойынша мәселелер шегіне жетті. Тізімдегі хабарламаларды тексер.',
    report: 'Мәселе туралы хабарлау', details: '<сипаттама>', earlier: 'Бұрын шешілген мәселелер',
    resolvedAt: 'Ұйымдастырушы мәселені шешілді деп белгіледі',
    alerts: {
      title: 'Орындаушының мәселелері туралы хабарламалар', on: 'қосулы', off: 'өшірулі', latest: 'Соңғы хабарлама',
      closed: 'Бұл бронь бойынша жаңа есептерді қабылдау аяқталды.',
      permission: 'Орындаушының әр жаңа есебі туралы осы чатта қысқа хабарлама ал. Есептің толық мәліметін brAIn ішінде аш.',
      outcome: { pending: 'кезекте', sending: 'Telegram жауабы күтілуде', retryable: 'қайта жіберу жоспарланған',
        sent: 'Telegram қабылдады', rejected: 'Telegram қабылдамады', uncertain: 'Telegram қабылдағаны белгісіз',
        suppressed: 'жіберілмеді', expired: 'жіберу мерзімі аяқталды' },
    },
  },
} as const;
type Copy = typeof copy[BotLanguage];

function parse(event: ChannelEvent): Command | 'invalid' | 'invalid-alerts' | null {
  if (!isPrivateBookingEvent(event)) return null;
  if (event.input.kind === 'decision') {
    if (!event.input.data.startsWith('bi:')) return null;
    const match = /^bi:r:([a-f0-9-]{36}):([A-Za-z0-9_-]{22})$/u.exec(event.input.data);
    const bookingId = match?.[1];
    const issueId = match && unpackBookingRequestId(match[2]!);
    return bookingId && issueId && uuid.safeParse(bookingId).success && uuid.safeParse(issueId).success
      ? { kind: 'resolve', bookingId, issueId, role: 'owner' } : 'invalid';
  }
  if (event.input.kind !== 'text') return null;
  const match = /^\/((?:event|supplier)-(?:issues|issue-view|issue)|event-(?:resolve|issue-alerts))(?:@\w+)?(?:\s+([\s\S]+))?$/iu.exec(event.input.text.trim());
  if (!match) return null;
  const name = match[1]!.toLowerCase();
  const role = name.startsWith('event-') ? 'owner' : 'supplier';
  const [rawBooking, tail] = /^(\S+)(?:\s+([\s\S]+))?$/u.exec(match[2]?.trim() ?? '')?.slice(1) ?? [];
  const bookingId = rawBooking?.toLowerCase();
  if (name === 'event-issue-alerts') {
    if (!bookingId || !uuid.safeParse(bookingId).success) return 'invalid-alerts';
    if (!tail) return { kind: 'alerts', bookingId, role };
    const setting = tail.toLowerCase();
    return setting === 'on' || setting === 'off' ? { kind: 'alerts', bookingId, role, enabled: setting === 'on' } : 'invalid-alerts';
  }
  if (!bookingId || !uuid.safeParse(bookingId).success) return 'invalid';
  if (name.endsWith('-issue')) {
    return tail && tail.length <= 600 && !/[\p{Cc}\p{Bidi_Control}]/u.test(tail.replace(/[\r\n\t]/gu, ''))
      ? { kind: 'report', bookingId, role, text: tail } : 'invalid';
  }
  if (!tail && (name.endsWith('-issues') || name === 'event-resolve')) return { kind: 'list', bookingId, role };
  if (tail && uuid.safeParse(tail).success && !name.endsWith('-issues')) {
    return { kind: name === 'event-resolve' ? 'review' : 'detail', bookingId, role, issueId: tail.toLowerCase() };
  }
  return 'invalid';
}

function prefix(role: Role): string {
  return role === 'owner' ? 'event' : 'supplier';
}

export function bookingIssueLink(booking: EventBooking, role: Role): string {
  const count = openBookingIssueCount(booking);
  return count || booking.issues?.length
    ? `${count ? `Open booking issues · ${count}` : 'Booking issue history'}\n${tap(`${prefix(role)}_issues`, booking.id)}` : '';
}

export function bookingIssueAlertsLink(bookingId: string): string {
  return `${tap('event_issue_alerts', bookingId)}`;
}

function detailLink(bookingId: string, issueId: string, role: Role): string {
  return `/${prefix(role)}_issue_view ${bookingId} ${issueId}`;
}

function issueView(booking: EventBooking, issue: BookingIssue, role: Role, words: Copy, review = false): AgentReply {
  const clock = localClock(booking.timezone);
  const when = (value: string) => `${localMinute(clock, Date.parse(value)).replace('T', ' ')} ${booking.timezone}`;
  const from = issue.reportedBy ? words[issue.reportedBy] : words.unknown;
  const text = [review ? words.review : words.title, booking.eventTitle,
    `${from} · ${issue.reportedAt ? when(issue.reportedAt) : words.unknownTime}`, '', issue.text,
    ...(issue.resolvedAt ? ['', `${words.resolvedAt} · ${when(issue.resolvedAt)}`] : []),
    '', `${tap(`${prefix(role)}_issues`, booking.id)}`,
    ...(!review && !issue.resolvedAt && role === 'owner' ? [`/event_resolve ${booking.id} ${issue.id}`] : [])].join('\n');
  return review ? { text, buttons: [{ text: words.approve, data: `bi:r:${booking.id}:${packBookingRequestId(issue.id)}` }] } : { text };
}

function issueList(booking: EventBooking, role: Role, words: Copy): AgentReply {
  const open = booking.issues?.filter((issue) => !issue.resolvedAt) ?? [];
  const resolved = booking.issues?.filter((issue) => issue.resolvedAt)
    .sort((left, right) => Date.parse(right.resolvedAt!) - Date.parse(left.resolvedAt!)) ?? [];
  const lines = [booking.eventTitle, `${words.open} · ${open.length}`];
  const append = (issue: BookingIssue, max: number) => {
    const preview = [...issue.text.replace(/\s+/gu, ' ')];
    const label = issue.reportedBy ? words[issue.reportedBy] : words.unknown;
    lines.push(`• ${label} · ${preview.slice(0, max).join('')}${preview.length > max ? '…' : ''}`,
      detailLink(booking.id, issue.id, role));
  };
  if (!open.length) lines.push(words.none);
  for (const issue of open) append(issue, 72);
  if (resolved.length) {
    lines.push('', words.resolved);
    for (const issue of resolved.slice(0, 5)) append(issue, 24);
    if (resolved.length > 5) {
      lines.push(words.earlier, ...resolved.slice(5).map(({ id }) => detailLink(booking.id, id, role)));
    }
  }
  if (!booking.complete && booking.cancellation?.state !== 'cancelled') {
    lines.push('', words.report, tap(`${prefix(role)}_issue`, booking.id));
  }
  if (role === 'owner') lines.push('', words.alerts.title, bookingIssueAlertsLink(booking.id));
  return { text: lines.join('\n') };
}

function alertSettingsView(booking: EventBooking, settings: BookingIssueAlertSettings, words: Copy): AgentReply {
  const { title, on, off, latest, permission, closed, outcome } = words.alerts;
  const canEnable = !booking.complete && booking.cancellation?.state !== 'cancelled';
  return { text: [`${title} · ${settings.enabled ? on : off}`, booking.eventTitle, canEnable ? permission : closed,
    ...(settings.latest ? [`${latest} · ${outcome[settings.latest]}`] : []),
    ...(canEnable ? [tap('event_issue_alerts', booking.id, settings.enabled ? 'off' : 'on')] : [])].join('\n') };
}

export async function eventBookingIssueCommand(event: ChannelEvent, options: Options): Promise<AgentReply | null> {
  const command = parse(event);
  if (!command) return null;
  const fallback = copy[event.languageHint ?? 'en'];
  if (command === 'invalid') return { text: fallback.invalid };
  if (command === 'invalid-alerts') return { text: alertUsage };
  const actor = { accountId: event.accountId, senderId: event.senderId };
  const { bookingId, role } = command;
  await options.checkLease();
  if (role === 'owner' && !await options.isActive(actor)) return { text: fallback.unavailable };
  const { store } = options;
  const booking = await (role === 'owner' ? store.get(actor, bookingId) : store.guest(actor, bookingId));
  if (booking?.state !== 'confirmed') return { text: fallback.unavailable };
  const { language } = await options.settings(actor);
  const words = copy[language ?? event.languageHint ?? 'en'];
  if (command.kind === 'list') return issueList(booking, role, words);
  if (command.kind === 'review' || command.kind === 'detail') {
    const issue = booking.issues?.find(({ id }) => id === command.issueId);
    if (!issue || (command.kind === 'review' && issue.resolvedAt)) return { text: words.unavailable };
    return issueView(booking, issue, role, words, command.kind === 'review');
  }
  await options.checkLease();
  if (!await options.isActive({ accountId: actor.accountId, senderId: booking.ownerId })) return { text: words.unavailable };
  if (command.kind === 'alerts') {
    const alerts = await store.issueAlertSettings(actor, bookingId, command.enabled);
    return alerts ? alertSettingsView(booking, alerts, words) : { text: words.unavailable };
  }
  if (command.kind === 'report') {
    const outcome = await store.reportIssue(actor, bookingId, role, command.text, event.eventId);
    if (!outcome) return { text: words.unavailable };
    if (outcome.kind === 'limit') return { text: `${words.limit}\n${tap(`${prefix(role)}_issues`, bookingId)}` };
    return { text: `${outcome.issue.resolvedAt ? words.repeat : words.saved}\n${detailLink(bookingId, outcome.issue.id, role)}` };
  }
  const result = await store.resolveIssue(actor, bookingId, command.issueId);
  if (!result) return { text: words.unavailable };
  return { text: `${result === 'resolved' ? words.marked : words.repeat}\n${tap(`${prefix(role)}_issues`, bookingId)}` };
}
