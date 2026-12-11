import { tap } from './commands.js';
import { z } from 'zod';
import type { AgentReply } from './agent.js';
import { agentMessages } from './agent-messages.js';
import type { ChannelEvent } from './channels.js';
import { syncBookingCalendar } from './event-booking-calendar.js';
import { bookingIssueAlertsLink, bookingIssueLink, eventBookingIssueCommand } from './event-booking-issue-chat.js';
import { formatBookingSlot } from './event-booking-change-chat.js';
import { parseBookingReview, verifyBookingReview } from './event-booking-review.js';
import type { BookingReceiptStatus } from './event-booking-receipt.js';
import { bookingDeliveryReferenceSchema, bookingSlot, openBookingIssueCount, type EventBooking, type EventBookingStore } from './event-booking-store.js';
import { assessEventQuote, quoteScopeKey, supplierQuoteIsCurrent, type EventQuote } from './event-quote-terms.js';
import type { EventSourcingBrief, EventSourcingIdentity, EventSourcingStore } from './event-sourcing-store.js';
import { deliverSupplierMessage } from './event-supplier.js';
import type { EventSupplierStore, SupplierAttempt, SupplierContact } from './event-supplier-store.js';
import type { GoogleWorkspace } from './google-api.js';
import { localClock, localMinute } from './reminders.js';
import { safeReplyUrl } from './reply-links.js';
import type { TelegramButton } from './telegram.js';
import type { BotLanguage } from './telegram-profiles.js';

type Calendar = Pick<GoogleWorkspace, 'binding' | 'readPrimaryBusy' | 'createEvent' | 'findEventByOperation'>;
type Options = {
  store: Pick<EventBookingStore, 'prepare' | 'get' | 'guest' | 'offer' | 'decide' | 'withdraw' | 'claimCalendar' | 'beginCalendarDispatch' | 'finishCalendar' | 'resetCalendar' | 'progress' | 'reportIssue' | 'resolveIssue' | 'issueAlertSettings'>;
  suppliers: Pick<EventSupplierStore, 'get' | 'prepare' | 'claim' | 'finish'>;
  briefs: Pick<EventSourcingStore, 'get'>;
  checkLease: () => Promise<void>;
  isActive: (identity: EventSourcingIdentity) => Promise<boolean>;
  settings: (identity: EventSourcingIdentity) => Promise<{ language?: BotLanguage; timezone: string }>;
  google: (identity: EventSourcingIdentity) => Promise<Calendar | undefined>;
  send: (chatId: string, text: string, buttons?: readonly TelegramButton[]) => Promise<{ messageId: number }>;
  notifyOwner?: (identity: EventSourcingIdentity, bookingId: string) => Promise<void>;
  ownerReceiptStatus?: (identity: EventSourcingIdentity, bookingId: string) => Promise<BookingReceiptStatus | null>;
  approvalKey?: Buffer;
  now?: Date;
};

const uuid = z.uuid();
const unavailable = { text: 'This booking is unavailable or the terms, quote, or consent changed.' };
const inactive = { text: agentMessages().inactive };
const useBooking = '/event_book <contact ID> <quote ID> | optional venue to share';
const useReplacement = '/event_replace <previous booking ID> <contact ID> <quote ID> | optional venue to share';

function parse(event: ChannelEvent): { action: string; args: string; review?: string } | null {
  if (event.provider !== 'telegram' || event.provenance !== 'direct' || event.chatId !== event.senderId
    || !/^[1-9]\d{0,19}$/u.test(event.senderId)) return null;
  if (event.input.kind === 'decision') {
    const review = parseBookingReview(event.input.data);
    if (review) return { action: 'event-book', args: `${review.contactId} ${review.quoteId}`, review: event.input.data };
    const owner = /^bo:([a-f0-9-]{36})$/u.exec(event.input.data);
    if (owner) return { action: 'offer', args: owner[1]! };
    const view = /^bv:([a-f0-9-]{36})$/u.exec(event.input.data);
    if (view) return { action: 'supplier-booking', args: view[1]! };
    const guest = /^ba:([a-f0-9-]{36}):(accept|decline)$/u.exec(event.input.data);
    return guest ? { action: guest[2]!, args: guest[1]! } : null;
  }
  if (event.input.kind !== 'text') return null;
  const text = event.input.text.trim();
  const cmd = /^\/(event-(?:book-stop|booking|book|replace|ready|complete|delivery)|supplier-(?:booking|delivered|delivery))(?:@\w+)?(?=\s|$)/iu.exec(text);
  return cmd ? { action: cmd[1]!.toLowerCase(), args: text.slice(cmd[0].length).trim() } : null;
}

function terms(brief: EventSourcingBrief, quote: EventQuote, supplierName: string, language: BotLanguage, venue?: string): string {
  const clock = localClock(brief.timezone);
  const when = (instant: string) => localMinute(clock, Date.parse(instant)).replace('T', ' ');
  const money = (minor: number) => `${(minor / 100).toLocaleString(language, { maximumFractionDigits: 2 })} ₸`;
  return [`Supplier · ${supplierName}`, `City · ${brief.city}`, ...(venue ? [`Venue · ${venue}`] : []),
    `Coverage · ${when(brief.start)} – ${when(brief.end)} ${brief.timezone} · ${quote.coverageMinutes} min`,
    `Requested · ${brief.deliverables}`, `Quoted deliverables · ${quote.deliverables}`,
    `Total · ${money(quote.amountMinor)} · taxes and travel included`, `Deposit · ${money(quote.depositMinor!)}`,
    `Cancellation · ${quote.cancellation}`, `Offer valid until · ${when(quote.expiresAt!)} ${brief.timezone}`].join('\n');
}

function eligible(contact: SupplierContact, brief: EventSourcingBrief, quoteId: string, now: Date): EventQuote | undefined {
  if (contact.state !== 'bound' || !contact.recipientId || contact.expiresAt <= now || Date.parse(brief.start) <= now.getTime()
    || contact.scopeKey !== quoteScopeKey(brief) || !brief.leads.some(({ id }) => id === contact.leadId)) return undefined;
  const latest = brief.quotes?.filter(({ leadId }) => leadId === contact.leadId).at(-1);
  if (!latest || latest.id !== quoteId || latest.amountMinor > Math.min(contact.capMinor, brief.budgetKzt * 100)
    || !assessEventQuote(brief, latest, now).readyForComparison) return undefined;
  return latest;
}

function hasCurrentReply(booking: EventBooking, contact: SupplierContact): boolean {
  return !contact.replyOverflow && (booking.replyRevision ?? 0) === contact.replies.length;
}

function reviewSupplierReply(contactId: string, bookingId?: string): AgentReply {
  return { text: `Review the current supplier reply and record the updated quote before preparing a booking.\n${tap('event_supplier', contactId)}`
    + (bookingId ? `\nWithdraw the earlier proposal with ${tap('event_book_stop', bookingId)}` : '') };
}

function bookingMessage(booking: EventBooking): string {
  return `Review this booking offer and accept or decline the exact terms by ${booking.expiresAt.toISOString()}.\n\n${booking.termsText}\n\n${tap('supplier_booking', booking.id)}`;
}

const deliveryCopy = {
  en: { title: 'Delivery and receipt', report: 'Supplier reported delivery', reference: 'Link supplied by the supplier',
    receipt: 'Organizer acknowledged receipt', deadline: 'Agreed delivery deadline at acknowledgement', pending: 'pending', timeUnknown: 'recorded, time unknown' },
  ru: { title: 'Сдача и получение результата', report: 'Исполнитель сообщил о сдаче', reference: 'Ссылка от исполнителя',
    receipt: 'Организатор подтвердил получение', deadline: 'Согласованный срок сдачи на момент подтверждения', pending: 'ожидается', timeUnknown: 'записано, время неизвестно' },
  kk: { title: 'Нәтижені тапсыру және алу', report: 'Орындаушы тапсырғанын хабарлады', reference: 'Орындаушы берген сілтеме',
    receipt: 'Ұйымдастырушы алғанын растады', deadline: 'Растау кезіндегі келісілген тапсыру мерзімі', pending: 'күтілуде', timeUnknown: 'тіркелген, уақыты белгісіз' },
} as const;

function deliveryView(booking: EventBooking, language: BotLanguage): AgentReply {
  const words = deliveryCopy[language];
  const clock = localClock(booking.timezone);
  const when = (value: string) => `${localMinute(clock, Date.parse(value)).replace('T', ' ')} ${booking.timezone}`;
  const { delivery, receipt } = booking;
  return { text: [words.title,
    `${words.report} · ${delivery ? when(delivery.reportedAt) : booking.delivered ? words.timeUnknown : words.pending}`,
    ...(delivery?.reference ? [words.reference, delivery.reference] : []),
    `${words.receipt} · ${receipt ? when(receipt.acknowledgedAt) : booking.complete ? words.timeUnknown : words.pending}`,
    ...(receipt?.deliveryDue ? [`${words.deadline} · ${when(receipt.deliveryDue)}`] : []),
  ].join('\n') };
}

function deliveryStatus(attempt?: SupplierAttempt): string {
  switch (attempt?.state) {
    case 'sent': return `Telegram accepted the booking offer · ${attempt.messageId}`;
    case 'sending':
    case 'unknown': return 'Booking offer delivery is uncertain. Check with the supplier.';
    case 'retryable': return `Telegram rate-limited the offer. Retry the same approval after ${attempt.retryAt}.`;
    case 'rejected': return 'Booking offer dispatch was rejected.';
    default: return 'Booking offer awaiting dispatch.';
  }
}

function bookingAttempt(contact: SupplierContact | null, booking: EventBooking) {
  const message = bookingMessage(booking);
  return contact?.attempts.find((attempt) => attempt.kind === 'booking' && attempt.text === message);
}

function guestView(booking: EventBooking): AgentReply {
  const issueLink = bookingIssueLink(booking, 'supplier');
  const issues = issueLink ? [issueLink] : [];
  if (booking.cancellation?.state === 'cancelled') {
    return { text: ['Cancellation verified in Google Calendar.',
      `Last booked time · ${formatBookingSlot(booking.timezone, bookingSlot(booking))}`, '', 'Original agreed terms', booking.termsText,
      '', `Supplier delivery · ${booking.delivered ? 'recorded' : 'pending'}`, `${tap('supplier_delivery', booking.id)}`, ...issues].join('\n') };
  }
  if (booking.cancellation && ['accepted', 'writing'].includes(booking.cancellation.state)) {
    return { text: ['Cancellation accepted by both parties.', ...issues].join('\n') };
  }
  if (booking.reschedule?.state === 'accepted' || booking.reschedule?.state === 'writing') {
    return { text: ['Reschedule accepted by both parties. Calendar reschedule is pending verification.',
      `Last verified time · ${formatBookingSlot(booking.timezone, bookingSlot(booking))}`, ...issues].join('\n') };
  }
  if (booking.state === 'confirmed') {
    const time = booking.currentSlot ? `Current verified time · ${formatBookingSlot(booking.timezone, booking.currentSlot)}\nOriginal agreed terms\n` : '';
    const move = booking.reschedule?.state === 'unapplied'
      ? `The latest reschedule closed without applying the proposed time.\n/supplier_move ${booking.id} ${booking.reschedule.id}\n\n` : '';
    const cancellation = booking.cancellation?.state === 'unapplied'
      ? `The latest cancellation proposal is closed.\n/supplier_cancel ${booking.id} ${booking.cancellation.id}\n\n` : '';
    return { text: [`Booking confirmed.\n${move}${cancellation}${time}${booking.termsText}`, '',
      `${tap('supplier_delivered', booking.id)} [HTTPS link]`, `${tap('supplier_delivery', booking.id)}`, ...issues,
      ...(!booking.complete ? [`${tap('supplier_issue', booking.id)}`] : []),
      ...(booking.execution?.active ? [`${tap('supplier_run', booking.id)}`] : [])].join('\n') };
  }
  if (booking.state === 'declined') return { text: 'Booking declined.' };
  if (booking.state !== 'offered') return unavailable;
  return { text: bookingMessage(booking), buttons: [{ text: 'Accept exact booking terms', data: `ba:${booking.id}:accept` },
    { text: 'Decline booking', data: `ba:${booking.id}:decline` }] };
}

type CalendarStatus = { text: string; link?: { start: number; end: number; url: string } };

/** A status line whose event reference is a tappable label (the raw Calendar URL is never printed). */
function calendarLine(prefix: string, calendar: EventBooking['calendar']): CalendarStatus {
  const url = safeReplyUrl(calendar?.url);
  if (!url) return { text: `${prefix}${calendar?.id}` };
  const label = 'Open event';
  return { text: `${prefix}${label}`, link: { start: prefix.length, end: prefix.length + label.length, url } };
}

async function calendarStatus(booking: EventBooking, owner: EventSourcingIdentity, options: Options): Promise<CalendarStatus> {
  const checkAccess = async () => {
    await options.checkLease();
    if (!await options.isActive(owner)) throw new Error('Organizer access expired');
  };
  try {
    const result = await syncBookingCalendar(booking, owner, { store: options.store, google: () => options.google(owner), checkAccess, now: options.now });
    switch (result.state) {
      case 'verified': return calendarLine('Google Calendar verified · ', result.booking.calendar);
      case 'conflict': return { text: 'Google Calendar has a conflicting event. The supplier’s booking is confirmed.' };
      case 'reconnect': return { text: 'Reconnect the original Google Calendar to verify the event.' };
      case 'issue': return { text: 'Review the booking issue before scheduling.' };
      case 'unavailable': return { text: 'Google Calendar is unavailable. Open booking status to check again.' };
      case 'pending': return { text: 'Calendar verification is pending.' };
    }
  } catch {
    return { text: 'Calendar verification is pending. Open booking status to check again.' };
  }
}

async function ownerStatus(booking: EventBooking, identity: EventSourcingIdentity, options: Options): Promise<AgentReply> {
  const previous = booking.replacesBookingId ? `\nPrevious booking · ${tap('event_booking', booking.replacesBookingId)}` : '';
  const contact = booking.state === 'preview' || booking.state === 'offered'
    ? await options.suppliers.get(identity, booking.contactId) : null;
  if (contact && !hasCurrentReply(booking, contact)) return reviewSupplierReply(booking.contactId, booking.id);
  if (booking.state === 'preview') {
    const heading = booking.replacesBookingId ? 'Review replacement booking terms' : 'Review booking terms';
    const original = booking.replacesBookingId ? await options.store.get(identity, booking.replacesBookingId) : null;
    const oldSlot = original && bookingSlot(original);
    const schedule = original && oldSlot && (Date.parse(oldSlot.start) !== Date.parse(booking.start) || Date.parse(oldSlot.end) !== Date.parse(booking.end))
      ? `\nPrevious booked time · ${formatBookingSlot(original.timezone, oldSlot)}\nThe replacement follows the current brief time shown below.` : '';
    return { text: `${heading} for Telegram account ${booking.recipientId}.${previous}${schedule}\n\n${bookingMessage(booking)}\n\nIf the supplier accepts, brAIn will send an update to this chat and check availability before adding “${booking.eventTitle}” to your private Calendar.\n${tap('event_book_stop', booking.id)}`,
      buttons: [{ text: 'Approve and send booking offer', data: `bo:${booking.id}` }] };
  }
  if (booking.state === 'offered') {
    const attempt = bookingAttempt(contact, booking);
    return { text: `Awaiting supplier confirmation.${previous}\n${deliveryStatus(attempt)}\n${tap('event_booking', booking.id)}\n${tap('event_book_stop', booking.id)}`,
      ...(!attempt || attempt.state === 'preview' || attempt.state === 'retryable' ? { buttons: [{ text: 'Check booking offer dispatch', data: `bo:${booking.id}` }] } : {}) };
  }
  if (booking.state !== 'confirmed') return { text: `Booking ${booking.state}.` };
  const issueLink = bookingIssueLink(booking, 'owner');
  const issues = [...(issueLink ? [issueLink] : []), bookingIssueAlertsLink(booking.id)];
  if (booking.cancellation?.state === 'cancelled') {
    return { text: [`Cancellation verified in Google Calendar.${previous}`,
      `Last booked time · ${formatBookingSlot(booking.timezone, bookingSlot(booking))}`, '', 'Original agreed terms', booking.termsText, '',
      `Organizer preparation · ${booking.ready ? 'ready' : 'pending'}`,
      `Supplier delivery · ${booking.delivered ? 'recorded' : 'pending'}`,
      ...issues,
      'Review any deposit or refund separately.', `/event_quote_source ${booking.briefId} ${booking.quoteId}`,
      `${tap('event_cancel_status', booking.id)}`,
      ...(booking.calendarReleased ? [`${tap('event_quotes', booking.briefId)}`, `/event_replace ${booking.id} <contact ID> <quote ID>`] : [])].join('\n') };
  }
  if (booking.cancellation?.state === 'accepted' || booking.cancellation?.state === 'writing') {
    return { text: ['Cancellation accepted by both parties.', 'Calendar cancellation is pending verification.',
      `${tap('event_cancel_status', booking.id)}`, ...issues].join('\n') };
  }
  if (booking.reschedule?.state === 'accepted' || booking.reschedule?.state === 'writing') {
    return { text: ['Reschedule accepted by both parties.', 'Calendar reschedule is pending verification.',
      `Last verified time · ${formatBookingSlot(booking.timezone, bookingSlot(booking))}`, `${tap('event_move_status', booking.id)}`, ...issues].join('\n') };
  }
  const staleMove = booking.reschedule?.state === 'unapplied' && booking.reschedule.failure === 'stale';
  const staleCancellation = booking.cancellation?.state === 'unapplied' && booking.cancellation.failure === 'stale';
  const changedCalendar = staleMove || staleCancellation;
  const schedule = changedCalendar
    ? calendarLine('Calendar event changed since verification · ', booking.calendar)
    : await calendarStatus(booking, identity, options);
  const receipt = await options.ownerReceiptStatus?.(identity, booking.id);
  const delivery = receipt === 'uncertain' ? ['Telegram delivery of the booking update could not be verified.']
    : receipt === 'rejected' || receipt === 'expired' ? ['The automatic booking update could not be delivered.'] : [];
  const slot = bookingSlot(booking);
  const time = changedCalendar || booking.currentSlot
    ? [`${changedCalendar ? 'Last' : 'Current'} verified time · ${formatBookingSlot(booking.timezone, slot)}`, '', 'Original agreed terms'] : [];
  const move = booking.reschedule?.state === 'unapplied'
    ? ['The latest reschedule closed without applying the proposed time.', `${tap('event_move_status', booking.id)}`] : [];
  const cancellation = booking.cancellation?.state === 'unapplied'
    ? ['The latest cancellation proposal is closed.', `${tap('event_cancel_status', booking.id)}`] : [];
  const canChange = booking.calendarState === 'verified' && !booking.complete && Date.parse(slot.start) > (options.now ?? new Date()).getTime();
  const heading = `Supplier booking confirmed.${previous}`;
  const link = schedule.link ? [{ offset: heading.length + 1 + schedule.link.start, length: schedule.link.end - schedule.link.start, url: schedule.link.url }] : [];
  return { text: [heading, schedule.text, ...move, ...cancellation, '', ...time, booking.termsText, '',
    `Organizer preparation · ${booking.ready ? 'ready' : 'pending'}`, `Supplier delivery · ${booking.delivered ? 'recorded' : 'pending'}`,
    `Organizer receipt · ${booking.complete ? 'complete' : 'pending'}`, ...delivery,
    ...issues, `${tap('event_ready', booking.id)}`,
    ...(!booking.complete && !openBookingIssueCount(booking) ? [`${tap('event_complete', booking.id)}`] : []),
    `${tap('event_delivery', booking.id)}`, ...(!booking.complete ? [`${tap('event_issue', booking.id)}`] : []),
    ...(booking.calendarState === 'verified' ? [`${tap('event_run', booking.id)}`] : []),
    ...(canChange ? [`${tap('event_move', booking.id)}`, `${tap('event_cancel', booking.id)}`] : []), `${tap('event_booking', booking.id)}`].join('\n'),
    ...(link.length ? { links: link } : {}) };
}

async function dispatchOffer(booking: EventBooking, identity: EventSourcingIdentity, options: Options): Promise<AgentReply> {
  const now = () => options.now ?? new Date();
  const [contact, brief] = await Promise.all([options.suppliers.get(identity, booking.contactId), options.briefs.get(identity, booking.briefId)]);
  if (contact && !hasCurrentReply(booking, contact)) return reviewSupplierReply(booking.contactId, booking.id);
  if (!contact || brief?.version !== booking.briefVersion || contact.recipientId !== booking.recipientId || booking.expiresAt <= now()) {
    return unavailable;
  }
  const quote = eligible(contact, brief, booking.quoteId, now());
  if (quote?.amountMinor !== booking.amountMinor) return unavailable;
  if (!supplierQuoteIsCurrent(quote, contact.id, contact.replies.length)) return reviewSupplierReply(booking.contactId, booking.id);
  const previous = bookingAttempt(contact, booking);
  if (previous && ['sending', 'sent', 'unknown', 'rejected'].includes(previous.state)) return ownerStatus(booking, identity, options);
  const blocks = (attempt: SupplierAttempt) => attempt.state === 'sending' || attempt.state === 'unknown';
  if (!previous && (contact.attempts.some(blocks) || contact.attempts.filter((attempt) => blocks(attempt) || attempt.state === 'sent').length >= contact.limit)) {
    return { text: 'The supplier’s message allowance is unavailable. Review the contact and any uncertain dispatch.' };
  }
  if ((await options.google(identity))?.binding !== booking.calendarBinding) return { text: 'Reconnect the original Google Calendar or withdraw this proposal and prepare it again.' };
  await options.checkLease();
  if (!await options.isActive(identity)) return inactive;
  const offered = await options.store.offer(identity, booking.id);
  if (!offered) {
    const latestContact = await options.suppliers.get(identity, booking.contactId);
    return latestContact && !hasCurrentReply(booking, latestContact) ? reviewSupplierReply(booking.contactId, booking.id) : unavailable;
  }
  if (offered.state !== 'offered') return ownerStatus(offered, identity, options);
  const prepared = await options.suppliers.prepare(identity, booking.contactId, { kind: 'booking', text: bookingMessage(offered),
    briefVersion: booking.briefVersion, scopeKey: booking.scopeKey, amountMinor: booking.amountMinor, quoteId: booking.quoteId,
    replyRevision: booking.replyRevision ?? 0 });
  if (prepared?.attempt.state === 'preview' || prepared?.attempt.state === 'retryable') {
    await options.checkLease();
    const claim = await options.suppliers.claim(identity, booking.contactId, prepared.attempt.id, booking.briefVersion);
    if (claim?.claimed) {
      const [current, updated] = await Promise.all([options.store.get(identity, booking.id), options.briefs.get(identity, booking.briefId)]);
      await options.checkLease();
      const organizerActive = await options.isActive(identity);
      const recipient = organizerActive ? await options.suppliers.get(identity, booking.contactId) : null;
      await options.checkLease();
      const currentQuote = recipient && updated && eligible(recipient, updated, booking.quoteId, now());
      const dispatchAllowed = organizerActive && current?.state === 'offered' && current.expiresAt > now()
        && recipient?.recipientId === booking.recipientId && hasCurrentReply(booking, recipient)
        && updated?.version === booking.briefVersion && currentQuote?.amountMinor === booking.amountMinor
        && supplierQuoteIsCurrent(currentQuote, recipient.id, recipient.replies.length)
        && (claim.attempt.replyRevision ?? 0) === (booking.replyRevision ?? 0);
      const result = dispatchAllowed ? await deliverSupplierMessage(() => options.send(booking.recipientId, claim.attempt.text,
        [{ text: 'Review booking terms', data: `bv:${booking.id}` }]), booking.expiresAt, now) : { state: 'rejected' as const };
      await options.suppliers.finish(identity, booking.contactId, prepared.attempt.id, result);
    }
  }
  const latest = await options.store.get(identity, booking.id);
  return latest ? ownerStatus(latest, identity, options) : unavailable;
}

export async function eventBookingCommand(event: ChannelEvent, options: Options): Promise<AgentReply | null> {
  const issue = await eventBookingIssueCommand(event, options);
  if (issue) return issue;
  const command = parse(event);
  if (!command) return null;
  const identity = { accountId: event.accountId, senderId: event.senderId };
  const { action } = command;
  const supplier = action.startsWith('supplier-') || action === 'accept' || action === 'decline';
  const preparing = action === 'event-book' || action === 'event-replace';
  const replacing = action === 'event-replace';
  const usage = replacing ? useReplacement : useBooking;
  const [id, tail] = /^([^\s]+)(?:\s+([\s\S]+))?$/u.exec(command.args)?.slice(1) ?? [];
  if (!id || !uuid.safeParse(id).success || (tail && !preparing && action !== 'supplier-delivered')) {
    return { text: preparing ? usage : unavailable.text };
  }
  if (!supplier && action !== 'event-book-stop' && !await options.isActive(identity)) return inactive;
  await options.checkLease();
  const { store } = options;
  if (preparing) {
    const [rawIds, rawVenue, extra] = (tail ?? '').split('|');
    const ids = rawIds?.trim().split(/\s+/u) ?? [];
    const contactId = replacing ? ids[0] : id;
    const quoteId = replacing ? ids[1] : ids[0];
    const venue = rawVenue?.trim();
    if (ids.length !== (replacing ? 2 : 1) || !contactId || !quoteId || !uuid.safeParse(contactId).success || !uuid.safeParse(quoteId).success
      || extra !== undefined || (venue && (venue.length > 160 || /[\p{Cc}\p{Cf}]/u.test(venue)))) {
      return { text: usage };
    }
    const previous = replacing ? await store.get(identity, id) : null;
    if (replacing) {
      if (!previous) return unavailable;
      if (!previous.calendarReleased || previous.cancellation?.state !== 'cancelled') {
        return { text: `The original booking must be cancelled and verified in Google Calendar before you can prepare a replacement.\n${tap('event_cancel_status', previous.id)}` };
      }
    }
    const contact = await options.suppliers.get(identity, contactId);
    if (!contact?.recipientId) return unavailable;
    if (previous && (previous.briefId !== contact.briefId || previous.recipientId === contact.recipientId)) {
      return { text: 'Choose a different supplier with a current quote for the same brief.' };
    }
    const brief = await options.briefs.get(identity, contact.briefId);
    const now = options.now ?? new Date();
    const quote = brief && eligible(contact, brief, quoteId, now);
    if (command.review && (!brief || !quote || !options.approvalKey
      || !verifyBookingReview(options.approvalKey, command.review, identity, brief, contact, quote))) {
      return brief ? { text: `This review is no longer current. Open the latest event status.\n${tap('event_status', brief.id)}` } : unavailable;
    }
    if (!brief || !quote) return { text: 'Choose the latest complete, unexpired quote for this supplier with matching scope and within the approved budget.' };
    const replyRevision = contact.replies.length;
    if (contact.replyOverflow || !supplierQuoteIsCurrent(quote, contact.id, replyRevision)) return reviewSupplierReply(contact.id);
    const google = await options.google(identity);
    if (!google?.readPrimaryBusy) return { text: 'Connect your Google Calendar with /google before preparing the booking.' };
    const { language = 'en' } = await options.settings(identity);
    const expiresAt = new Date(Math.min(contact.expiresAt.getTime(), Date.parse(brief.start), Date.parse(quote.expiresAt!)));
    await options.checkLease();
    if (!await options.isActive(identity)) return inactive;
    const proposal = await store.prepare(identity, { briefId: brief.id, briefVersion: brief.version, contactId: contact.id,
      recipientId: contact.recipientId, supplierName: contact.leadName, quoteId: quote.id, eventTitle: brief.title, city: brief.city, timezone: brief.timezone,
      start: brief.start, end: brief.end, termsText: terms(brief, quote, contact.leadName, language, venue), calendarBinding: google.binding,
      amountMinor: quote.amountMinor, scopeKey: contact.scopeKey, replyRevision, expiresAt, ...(previous ? { replacesBookingId: previous.id } : {}) });
    if (command.review && proposal && proposal.state !== 'preview') {
      return { text: `Open the saved booking status.\n${tap('event_booking', proposal.id)}` };
    }
    return proposal ? ownerStatus(proposal, identity, options) : { text: replacing
      ? 'The replacement could not be opened. Check the latest cancellation, any active proposal, and current supplier consent.'
      : 'The booking could not be opened. Check for an active proposal or use /event_replace after a verified cancellation.' };
  }

  const booking = supplier ? await store.guest(identity, id) : await store.get(identity, id);
  if (!booking) return unavailable;
  if (action === 'event-delivery' || action === 'supplier-delivery') {
    if (booking.state !== 'confirmed') return unavailable;
    const { language } = await options.settings(identity);
    await options.checkLease();
    if (!supplier && !await options.isActive(identity)) return inactive;
    return deliveryView(booking, language ?? event.languageHint ?? 'en');
  }
  if (action === 'supplier-booking') return guestView(booking);
  if (action === 'accept' || action === 'decline') {
    if (booking.cancellation?.state === 'cancelled') return guestView(booking);
    const owner = { accountId: identity.accountId, senderId: booking.ownerId };
    if (action === 'accept' && booking.state !== 'confirmed' && !await options.isActive(owner)) return unavailable;
    await options.checkLease();
    const decided = await store.decide(identity, id, action);
    if (!decided) return unavailable;
    if (decided.state === 'confirmed') {
      await calendarStatus(decided, owner, options);
      await options.notifyOwner?.(owner, id).catch(() => undefined);
      return guestView(decided);
    }
    return { text: 'Booking declined.' };
  }
  if (action === 'offer') return booking.state === 'preview' || booking.state === 'offered'
    ? dispatchOffer(booking, identity, options) : ownerStatus(booking, identity, options);
  if (action === 'event-booking') return ownerStatus(booking, identity, options);
  if (action === 'event-book-stop') return await store.withdraw(identity, id) ? { text: 'Booking proposal withdrawn.' } : unavailable;
  const mark = action === 'event-ready' ? 'ready' : action === 'event-complete' ? 'complete' : 'delivered';
  if (mark === 'delivered' && tail !== undefined && !bookingDeliveryReferenceSchema.safeParse(tail).success) {
    return { text: `Use ${tap('supplier_delivered', id)} followed by one HTTPS link, or send the command by itself.` };
  }
  const updated = await store.progress(identity, id, mark, tail);
  return updated ? { text: { ready: 'Organizer preparation recorded.', delivered: `Supplier delivery recorded.\n${tap('supplier_delivery', id)}`,
    complete: `Organizer receipt recorded. Event marked complete.\n${tap('event_delivery', id)}` }[mark] }
    : { text: 'That update is unavailable for this booking. Check its current status and outstanding steps.' };
}
