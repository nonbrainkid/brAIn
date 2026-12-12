import { tap } from './commands.js';
import { z } from 'zod';
import type { AgentReply } from './agent.js';
import { agentMessages } from './agent-messages.js';
import type { ChannelEvent } from './channels.js';
import { bookingReviewButton } from './event-booking-review.js';
import { bookingSlot, openBookingIssueCount, type EventBooking, type EventBookingStore } from './event-booking-store.js';
import { assessEventQuote, quoteScopeKey, supplierQuoteIsCurrent, type EventQuote } from './event-quote-terms.js';
import type { EventSourcingBrief, EventSourcingIdentity, EventSourcingStore } from './event-sourcing-store.js';
import type { EventSupplierStore, SupplierContact } from './event-supplier-store.js';
import type { BotLanguage } from './telegram-profiles.js';

type Options = {
  store: Pick<EventSourcingStore, 'get'>;
  suppliers: Pick<EventSupplierStore, 'listForBrief'>;
  bookings: Pick<EventBookingStore, 'listForBrief'>;
  isActive: () => Promise<boolean>;
  checkLease: () => Promise<void>;
  settings: () => Promise<{ timezone: string; language?: BotLanguage }>;
  approvalKey?: Buffer;
  now?: Date;
};

const copy = {
  en: {
    title: 'Event status', missing: 'This event brief is unavailable.', changed: 'The brief changed. Open its current status again.',
    leads: 'Sourced leads', quotes: 'Recorded quotes', contacts: 'Supplier contacts', bookings: 'Bookings',
    noContacts: 'No supplier contact has been set up.', noBookings: 'No booking has been prepared.',
    abbreviated: 'Some records were omitted from this summary.',
    invited: 'Awaiting supplier opt-in', joined: 'Supplier opted in. Verify the contact.', bound: 'Consent verified', revoked: 'Consent withdrawn',
    expiredContact: 'Contact expired', changedScope: 'Brief scope changed. Review contact consent.', reply: 'Latest reply',
    newReply: 'New reply needs quote review', replyOverflow: 'Reply limit reached. Review this contact.', otherContactQuote: 'Quote belongs to another supplier contact',
    currentQuote: 'Current quote', expiredQuote: 'Quote expired', checkQuote: 'Quote terms need review', overBudget: 'Above approved budget',
    request: 'Request', counter: 'Counteroffer', booking: 'Booking offer', preview: 'Draft ready for review',
    sending: 'Sending. Delivery unverified.', sent: 'Accepted by Telegram', unknown: 'Delivery unverified',
    retryable: 'Telegram asked to retry later', rejected: 'Delivery rejected',
    prepare: 'Review booking proposal', review: 'Review booking', offered: 'Awaiting supplier confirmation', expiredBooking: 'Booking proposal expired',
    confirmed: 'Supplier booking confirmed', declined: 'Booking declined', withdrawn: 'Booking proposal withdrawn',
    calendarPending: 'Calendar verification pending', calendarVerified: 'Google Calendar verified', calendarChanged: 'Calendar event changed since verification',
    cancelled: 'Cancellation verified in Google Calendar', cancelling: 'Cancellation agreed. Calendar verification pending.',
    moving: 'Reschedule agreed. Calendar verification pending.', checkCancellation: 'Cancellation proposal requires review',
    checkMove: 'Reschedule proposal requires review', expiredCancellation: 'Cancellation proposal expired', expiredMove: 'Reschedule proposal expired',
    runMissing: 'Run sheet not prepared', runDraft: 'Run sheet draft ready for review', runShared: 'Run sheet awaiting supplier agreement',
    runAgreed: 'Run sheet agreed', runStale: 'Run sheet needs review', prep: 'Preparation', delivery: 'Delivery',
    receipt: 'Organizer receipt', recorded: 'recorded', pending: 'pending', complete: 'Event complete', issues: 'Open reports',
  },
  ru: {
    title: 'Ход мероприятия', missing: 'Этот бриф недоступен.', changed: 'Бриф обновился. Открой статус ещё раз.',
    leads: 'Кандидаты с источниками', quotes: 'Записанные сметы', contacts: 'Контакты исполнителей', bookings: 'Брони',
    noContacts: 'Контакты с исполнителями ещё не настроены.', noBookings: 'Бронь ещё не подготовлена.',
    abbreviated: 'Часть записей не вошла в сводку.',
    invited: 'Ждём согласия исполнителя', joined: 'Исполнитель согласился. Проверь контакт.', bound: 'Согласие подтверждено', revoked: 'Согласие отозвано',
    expiredContact: 'Срок контакта истёк', changedScope: 'Условия брифа изменились. Проверь согласие исполнителя.', reply: 'Последний ответ',
    newReply: 'Новый ответ нужно учесть в смете', replyOverflow: 'Лимит ответов исчерпан. Открой контакт.', otherContactQuote: 'Смета записана для другого контакта',
    currentQuote: 'Текущая смета', expiredQuote: 'Срок действия сметы истёк', checkQuote: 'Условия сметы нужно проверить', overBudget: 'Выше согласованного бюджета',
    request: 'Запрос', counter: 'Встречное предложение', booking: 'Предложение брони', preview: 'Черновик готов к проверке',
    sending: 'Отправляется. Доставка не подтверждена.', sent: 'Telegram принял сообщение', unknown: 'Доставка не подтверждена',
    retryable: 'Telegram попросил повторить позже', rejected: 'Отправка отклонена',
    prepare: 'Проверь предложение брони', review: 'Проверить условия брони', offered: 'Ждём подтверждения исполнителя', expiredBooking: 'Срок предложения брони истёк',
    confirmed: 'Исполнитель подтвердил бронь', declined: 'Исполнитель отклонил бронь', withdrawn: 'Предложение брони отозвано',
    calendarPending: 'Проверка в Календаре ещё не завершена', calendarVerified: 'Событие проверено в Google Календаре',
    calendarChanged: 'Событие в Календаре изменилось после проверки', cancelled: 'Отмена проверена в Google Календаре',
    cancelling: 'Отмена согласована. Ждём проверки в Календаре.', moving: 'Перенос согласован. Ждём проверки в Календаре.',
    checkCancellation: 'Предложение об отмене нужно проверить', checkMove: 'Предложение о переносе нужно проверить',
    expiredCancellation: 'Срок предложения об отмене истёк', expiredMove: 'Срок предложения о переносе истёк',
    runMissing: 'План работ ещё не составлен', runDraft: 'Черновик плана работ готов к проверке', runShared: 'Ждём согласия исполнителя с планом работ',
    runAgreed: 'План работ согласован', runStale: 'План работ нужно проверить', prep: 'Подготовка', delivery: 'Сдача',
    receipt: 'Приёмка', recorded: 'отмечено', pending: 'ожидается', complete: 'Мероприятие завершено', issues: 'Открытые проблемы',
  },
  kk: {
    title: 'Іс-шара барысы', missing: 'Бұл бриф қолжетімсіз.', changed: 'Бриф жаңарды. Күйін қайта аш.',
    leads: 'Дереккөзі бар кандидаттар', quotes: 'Жазылған бағалар', contacts: 'Орындаушылармен байланыс', bookings: 'Броньдар',
    noContacts: 'Орындаушымен байланыс әлі орнатылмаған.', noBookings: 'Бронь әлі дайындалмаған.',
    abbreviated: 'Кейбір жазбалар қысқаша мәліметке енбеді.',
    invited: 'Орындаушының келісімін күтеміз', joined: 'Орындаушы келісті. Байланысты тексер.', bound: 'Келісім расталды', revoked: 'Келісім кері қайтарылды',
    expiredContact: 'Байланыс мерзімі аяқталды', changedScope: 'Бриф шарттары өзгерді. Орындаушының келісімін тексер.', reply: 'Соңғы жауап',
    newReply: 'Баға ұсынысын жаңа жауапқа сай тексер', replyOverflow: 'Жауап шегіне жетті. Байланыс дерегін аш.', otherContactQuote: 'Баға ұсынысы басқа байланысқа тиесілі',
    currentQuote: 'Қазіргі баға ұсынысы', expiredQuote: 'Баға ұсынысының мерзімі аяқталды', checkQuote: 'Баға ұсынысының шарттарын тексер', overBudget: 'Бекітілген бюджеттен жоғары',
    request: 'Сұрау', counter: 'Қарсы ұсыныс', booking: 'Бронь ұсынысы', preview: 'Нобай тексеруге дайын',
    sending: 'Жіберіліп жатыр. Жеткізілгені расталмады.', sent: 'Telegram хабарламаны қабылдады', unknown: 'Жеткізілгені расталмады',
    retryable: 'Telegram кейін қайталап көруді сұрады', rejected: 'Жіберу қабылданбады',
    prepare: 'Бронь ұсынысын тексер', review: 'Бронь шарттарын тексеру', offered: 'Орындаушының растауын күтеміз', expiredBooking: 'Бронь ұсынысының мерзімі аяқталды',
    confirmed: 'Орындаушы броньды растады', declined: 'Орындаушы броньдан бас тартты', withdrawn: 'Бронь ұсынысы кері қайтарылды',
    calendarPending: 'Күнтізбедегі тексеру әлі аяқталмады', calendarVerified: 'Оқиға Google Күнтізбесінде тексерілді',
    calendarChanged: 'Күнтізбедегі оқиға тексеруден кейін өзгерді', cancelled: 'Бас тарту Google Күнтізбесінде тексерілді',
    cancelling: 'Бас тарту келісілді. Күнтізбедегі тексеруді күтеміз.', moving: 'Уақыт ауыстыру келісілді. Күнтізбедегі тексеруді күтеміз.',
    checkCancellation: 'Бас тарту ұсынысын тексер', checkMove: 'Уақыт ауыстыру ұсынысын тексер',
    expiredCancellation: 'Бас тарту ұсынысының мерзімі аяқталды', expiredMove: 'Уақыт ауыстыру ұсынысының мерзімі аяқталды',
    runMissing: 'Жұмыс жоспары әлі жасалмаған', runDraft: 'Жұмыс жоспарының нобайы тексеруге дайын', runShared: 'Жұмыс жоспарына орындаушының келісімін күтеміз',
    runAgreed: 'Жұмыс жоспары келісілді', runStale: 'Жұмыс жоспарын тексер', prep: 'Дайындық', delivery: 'Тапсыру',
    receipt: 'Қабылдау', recorded: 'белгіленді', pending: 'күтілуде', complete: 'Іс-шара аяқталды', issues: 'Ашық мәселелер',
  },
} satisfies Record<BotLanguage, Record<string, string>>;
type Copy = typeof copy.en;

const uuid = z.uuid();
const usage = '/event_status <brief ID>';
const statusCommand = /^\/event-status(?:@[\w_]+)?(?:\s+([\s\S]+))?$/iu;

function parse(event: ChannelEvent): string | null {
  if (event.provider !== 'telegram' || event.provenance !== 'direct' || event.chatId !== event.senderId
    || !/^[1-9]\d{0,19}$/u.test(event.senderId)) return null;
  if (event.input.kind === 'decision') return event.input.data.startsWith('es:') ? event.input.data.slice(3) : null;
  if (event.input.kind !== 'text') return null;
  const command = statusCommand.exec(event.input.text.trim());
  return command ? command[1]?.trim() ?? '' : null;
}

function clean(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').slice(0, 90);
}

function contactStatus(contact: SupplierContact, currentScope: boolean, now: Date, words: Copy): string {
  if (contact.state === 'revoked') return words.revoked;
  if (contact.expiresAt <= now) return words.expiredContact;
  return currentScope ? words[contact.state] : words.changedScope;
}

type ContactProjection = {
  brief: EventSourcingBrief;
  contact: SupplierContact;
  quote?: EventQuote;
  scopeKey: string;
  canPrepare: boolean;
  replacement?: EventBooking;
  now: Date;
  language: BotLanguage;
};

function contactLines({ brief, contact, quote, scopeKey, canPrepare, replacement, now, language }: ContactProjection) {
  const words = copy[language];
  const scope = contact.scopeKey === scopeKey && brief.leads.some(({ id }) => id === contact.leadId);
  const detail = [`${clean(contact.leadName)} · ${contactStatus(contact, scope, now, words)}`];
  const attempt = contact.attempts.at(-1);
  if (attempt) detail.push(`${words[attempt.kind]} · ${words[attempt.state]}`);
  const revision = contact.replies.length;
  if (revision) detail.push(`${words.reply} #${revision}`);
  if (contact.replyOverflow) detail.push(words.replyOverflow);
  else if (!quote && revision) detail.push(words.newReply);
  const assessment = quote && assessEventQuote(brief, quote, now);
  const fresh = quote && !contact.replyOverflow && supplierQuoteIsCurrent(quote, contact.id, revision);
  const active = contact.state === 'bound' && contact.recipientId && scope && contact.expiresAt > now && Date.parse(brief.start) > now.getTime();
  const occupiedAttempts = contact.attempts.filter(({ state }) => state === 'sent' || state === 'unknown' || state === 'sending');
  const canSend = active && !contact.replyOverflow && occupiedAttempts.length < contact.limit && occupiedAttempts.every(({ state }) => state === 'sent');
  let reviewQuote: EventQuote | undefined;
  if (quote && assessment && fresh) {
    const overBudget = assessment.overBudget || quote.amountMinor > contact.capMinor;
    const amount = (quote.amountMinor / 100).toLocaleString(language, { maximumFractionDigits: 2 }) + ' ₸';
    const status = assessment.expired ? words.expiredQuote : assessment.readyForComparison ? words.currentQuote : words.checkQuote;
    detail.push([status, amount, ...(overBudget ? [words.overBudget] : [])].join(' · '));
    if (canSend && canPrepare && assessment.readyForComparison && !overBudget && replacement?.recipientId !== contact.recipientId) {
      const command = replacement ? `/event_replace ${replacement.id}` : '/event_book';
      detail.push(`${command} ${contact.id} ${quote.id}`);
      if (!replacement) reviewQuote = quote;
    }
  } else if (quote && !contact.replyOverflow) detail.push(revision ? words.newReply : words.otherContactQuote);
  if (contact.state === 'joined' && scope && contact.expiresAt > now && Date.parse(brief.start) > now.getTime()) {
    detail.push(`${tap('event_bind', contact.id)}`);
  }
  const requestAwaitingReview = attempt?.kind === 'request' && (attempt.state === 'preview' || attempt.state === 'retryable');
  if (canSend && !revision && (!attempt || requestAwaitingReview) && Date.parse(brief.replyBy) > now.getTime()) {
    detail.push(`${tap('event_send_request', contact.id)}`);
  }
  detail.push(`${tap('event_supplier', contact.id)}`);
  return { lines: detail, reviewQuote };
}

function isPendingChange(state: string | undefined): boolean {
  return state === 'accepted' || state === 'writing';
}

function bookingProgress(booking: EventBooking, now: Date, words: Copy): string[] {
  const { active, proposal } = booking.execution ?? {};
  const slot = bookingSlot(booking);
  const current = (plan: NonNullable<typeof active>) => !plan.invalidated && Date.parse(plan.slot.start) === Date.parse(slot.start)
    && Date.parse(plan.slot.end) === Date.parse(slot.end);
  const plan = active ? current(active) ? words.runAgreed : words.runStale : words.runMissing;
  let proposed: string | undefined;
  if (!booking.complete && (proposal?.state === 'draft' || proposal?.state === 'shared')) {
    proposed = current(proposal) && Date.parse(proposal.expiresAt) > now.getTime()
      ? proposal.state === 'draft' ? words.runDraft : words.runShared : words.runStale;
  }
  const mark = (heading: string, done: boolean) => `${heading} · ${done ? words.recorded : words.pending}`;
  return [
    ...(proposed ? [active ? plan : proposed, ...(active ? [proposed] : [])] : [plan]),
    ...(booking.complete ? [words.complete] : [mark(words.prep, booking.ready), mark(words.delivery, booking.delivered), mark(words.receipt, false)]),
    `${tap('event_run', booking.id)}`,
  ];
}

function bookingLines(booking: EventBooking, contact: SupplierContact | undefined, now: Date, words: Copy): string[] {
  const open = `${tap('event_booking', booking.id)}`;
  let details: string[];
  if (booking.state === 'declined' || booking.state === 'withdrawn') details = [words[booking.state]];
  else if (booking.state === 'preview' || booking.state === 'offered') {
    const outdated = contact && (contact.replyOverflow || (booking.replyRevision ?? 0) !== contact.replies.length);
    if (booking.expiresAt <= now) details = [words.expiredBooking];
    else if (outdated) details = [words.newReply, `${tap('event_supplier', contact.id)}`];
    else details = [booking.state === 'preview' ? words.prepare : words.offered];
  } else if (booking.cancellation?.state === 'cancelled') details = [words.cancelled, `${tap('event_cancel_status', booking.id)}`];
  else if (isPendingChange(booking.cancellation?.state)) details = [words.cancelling, `${tap('event_cancel_status', booking.id)}`];
  else if (isPendingChange(booking.reschedule?.state)) details = [words.moving, `${tap('event_move_status', booking.id)}`];
  else {
    const stale = booking.cancellation?.failure === 'stale' || booking.reschedule?.failure === 'stale';
    const verified = booking.calendarState === 'verified' && booking.calendar;
    const calendar = stale ? words.calendarChanged : verified ? words.calendarVerified : words.calendarPending;
    details = [`${words.confirmed} · ${calendar}`];
    if (booking.cancellation?.state === 'preview' || booking.cancellation?.state === 'offered') {
      details.push(Date.parse(booking.cancellation.expiresAt) > now.getTime() ? words.checkCancellation : words.expiredCancellation,
        `${tap('event_cancel_status', booking.id)}`);
    }
    if (booking.reschedule?.state === 'preview' || booking.reschedule?.state === 'offered') {
      details.push(Date.parse(booking.reschedule.expiresAt) > now.getTime() ? words.checkMove : words.expiredMove,
        `${tap('event_move_status', booking.id)}`);
    }
    if (verified && !stale) details.push(...bookingProgress(booking, now, words));
  }
  const issues = booking.state === 'confirmed' ? openBookingIssueCount(booking) : 0;
  if (issues > 0) details.push(`${words.issues} · ${issues}`, `${tap('event_issues', booking.id)}`);
  return [clean(booking.supplierName), ...details, open];
}

function isActiveBooking(booking: EventBooking, now: Date): boolean {
  if (booking.state === 'confirmed') return !booking.calendarReleased;
  return (booking.state === 'preview' || booking.state === 'offered') && booking.expiresAt > now;
}

type BookingReview = { key: Buffer; identity: EventSourcingIdentity };

function render(brief: EventSourcingBrief, contacts: SupplierContact[], bookings: EventBooking[], truncated: boolean,
  now: Date, language: BotLanguage, review?: BookingReview): AgentReply {
  const words = copy[language];
  const { id } = brief;
  const quotesByLead = new Map((brief.quotes ?? []).map((quote) => [quote.leadId, quote]));
  const contactsById = new Map(contacts.map((contact) => [contact.id, contact]));
  const replacement = bookings.find(({ calendarReleased }) => calendarReleased);
  const canPrepare = !truncated && !bookings.some((booking) => isActiveBooking(booking, now));
  const scopeKey = quoteScopeKey(brief);
  const items = [
    `${words.title} · ${clean(brief.title)}`,
    `${tap('event_show', id)}\n${words.leads} · ${brief.leads.length}\n${tap(brief.leads.length ? 'event_leads' : 'event_find', id)}\n`
      + `${words.quotes} · ${brief.quotes?.length ?? 0}\n${tap('event_quotes', id)}`,
    words.bookings,
  ];
  let length = items.join('\n\n').length;
  const add = (entry: string): boolean => {
    if (length + entry.length + 2 > 3_900) { truncated = true; return false; }
    items.push(entry);
    length += entry.length + 2;
    return true;
  };
  if (!bookings.length) add(words.noBookings);
  for (const booking of bookings) add(bookingLines(booking, contactsById.get(booking.contactId), now, words).join('\n'));
  add(words.contacts);
  if (!contacts.length) add(words.noContacts);
  const buttons: NonNullable<AgentReply['buttons']> = [];
  for (const contact of contacts) {
    const { lines, reviewQuote } = contactLines({ brief, contact, quote: quotesByLead.get(contact.leadId), scopeKey, canPrepare, replacement, now, language });
    if (add(lines.join('\n')) && review && reviewQuote && buttons.length < 5) {
      const name = Array.from(clean(contact.leadName).trim()).slice(0, 32).join('');
      buttons.push({ text: name ? `${words.review} · ${name}` : words.review,
        data: bookingReviewButton(review.key, review.identity, brief, contact, reviewQuote) });
    }
  }
  if (truncated) items.push(words.abbreviated);
  return { text: items.join('\n\n'), ...(buttons.length ? { buttons } : {}) };
}

export async function eventStatusCommand(event: ChannelEvent, options: Options): Promise<AgentReply | null> {
  const id = parse(event);
  if (id === null) return null;
  const parsed = uuid.safeParse(id);
  if (!parsed.success) return { text: usage };
  const identity = { accountId: event.accountId, senderId: event.senderId };
  const permitted = async () => { await options.checkLease(); return options.isActive(); };
  if (!await permitted()) return { text: agentMessages().inactive };
  const { language = 'en' } = await options.settings();
  const words = copy[language];
  const brief = await options.store.get(identity, parsed.data);
  if (!brief) return { text: words.missing };
  const [suppliers, bookings] = await Promise.all([
    options.suppliers.listForBrief(identity, brief.id),
    options.bookings.listForBrief(identity, brief.id),
  ]);
  const current = await options.store.get(identity, brief.id);
  if (!await permitted()) return { text: agentMessages(language).inactive };
  if (!current) return { text: words.missing };
  if (current.version !== brief.version) return { text: `${words.changed}\n${usage.replace('<brief ID>', brief.id)}` };
  const review = options.approvalKey && { key: options.approvalKey, identity };
  return render(current, suppliers.items, bookings.items, suppliers.truncated || bookings.truncated, options.now ?? new Date(), language, review);
}
