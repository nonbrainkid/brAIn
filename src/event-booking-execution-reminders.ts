import { tap } from './commands.js';
import { bookingSlot, type BookingExecutionReminderOutcome, type BookingExecutionRole, type EventBooking,
  type EventBookingIdentity, type EventBookingStore } from './event-booking-store.js';
import { rateLimitDelay } from './reminders.js';
import { TelegramBotApiError } from './telegram.js';
import type { BotLanguage } from './telegram-profiles.js';

type ReminderOptions = {
  store: Pick<EventBookingStore, 'dueExecutionReminders' | 'claimExecutionReminder' | 'verifyExecutionReminderClaim' | 'finishExecutionReminder'>;
  canSend: () => Promise<boolean>;
  verifyCalendar: (booking: EventBooking) => Promise<boolean>;
  send: (chatId: string, text: string) => Promise<{ messageId: number }>;
  language?: (identity: EventBookingIdentity) => Promise<BotLanguage | undefined>;
  now?: () => number;
};

const copy = {
  en: { owner: 'Event preparation deadline', supplier: 'Event delivery deadline' },
  ru: { owner: 'Срок подготовки к мероприятию', supplier: 'Срок сдачи по мероприятию' },
  kk: { owner: 'Іс-шараға дайындық мерзімі', supplier: 'Іс-шара нәтижесін тапсыру мерзімі' },
} satisfies Record<BotLanguage, Record<BookingExecutionRole, string>>;

const definitiveFailures = new Set([400, 401, 403, 404]);

function deliveryTarget(booking: EventBooking, owner: EventBookingIdentity, bookingId: string, planId: string, role: BookingExecutionRole) {
  const plan = booking.execution?.active;
  const slot = bookingSlot(booking);
  if (booking.id !== bookingId || booking.ownerId !== owner.senderId || booking.state !== 'confirmed'
    || booking.calendarState !== 'verified' || !booking.calendar || booking.calendarReleased || booking.complete
    || plan?.id !== planId || plan.state !== 'agreed' || plan.invalidated || plan.reminders?.[role]?.state !== 'sending'
    || Date.parse(plan.slot.start) !== Date.parse(slot.start) || Date.parse(plan.slot.end) !== Date.parse(slot.end)
    || (role === 'owner' ? booking.ready : booking.delivered)) return null;

  const recipient = role === 'owner' ? owner.senderId : booking.recipientId;
  const deadline = Date.parse(role === 'owner' ? plan.prepDue : plan.deliveryDue);
  if (!/^[1-9]\d{0,19}$/u.test(recipient) || !Number.isFinite(deadline)) return null;
  return { recipient, deadline };
}

async function deliver(role: BookingExecutionRole, booking: EventBooking, target: { recipient: string; deadline: number },
  language: BotLanguage, options: ReminderOptions): Promise<BookingExecutionReminderOutcome> {
  const due = new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short', timeZone: booking.timezone }).format(target.deadline);
  const command = tap(role === 'owner' ? 'event_ready' : 'supplier_delivered', booking.id);
  const text = `${copy[language][role]} · ${due} · ${booking.timezone}\n${command}`;
  try {
    const { messageId } = await options.send(target.recipient, text);
    if (Number.isSafeInteger(messageId) && messageId > 0) return { state: 'sent', messageId };
  } catch (error) {
    if (error instanceof TelegramBotApiError) {
      const delay = rateLimitDelay(error);
      if (delay !== null) {
        const retryAt = new Date((options.now ?? Date.now)() + delay);
        return Number.isFinite(retryAt.getTime()) ? { state: 'retryable', retryAt } : { state: 'failed' };
      }
      if (definitiveFailures.has(error.status ?? 0)) return { state: 'failed' };
    }
  }
  return { state: 'uncertain' };
}

export async function dispatchBookingExecutionReminders(owner: EventBookingIdentity, options: ReminderOptions): Promise<void> {
  if (!await options.canSend()) return;
  const candidates = await options.store.dueExecutionReminders(owner);
  for (const { bookingId, planId, role } of candidates) {
    if (!await options.canSend()) return;
    const claim = await options.store.claimExecutionReminder(owner, bookingId, planId, role);
    if (!claim) continue;

    let outcome: BookingExecutionReminderOutcome = { state: 'withheld' };
    try {
      const target = deliveryTarget(claim.booking, owner, bookingId, planId, role);
      if (!target) continue;
      const language = await options.language?.({ accountId: owner.accountId, senderId: target.recipient }) ?? 'en';
      if (!await options.verifyCalendar(claim.booking) || !await options.canSend()) continue;

      // No asynchronous reads may follow the final claim check before starting transport.
      const current = await options.store.verifyExecutionReminderClaim(owner, bookingId, planId, role, claim.token);
      const verified = current && deliveryTarget(current, owner, bookingId, planId, role);
      if (!current || !verified || verified.recipient !== target.recipient || verified.deadline !== target.deadline
        || current.calendarBinding !== claim.booking.calendarBinding || current.calendar?.id !== claim.booking.calendar?.id
        || Date.parse(bookingSlot(current).start) !== Date.parse(bookingSlot(claim.booking).start)
        || Date.parse(bookingSlot(current).end) !== Date.parse(bookingSlot(claim.booking).end)) continue;
      outcome = await deliver(role, current, verified, language, options);
    } finally {
      await options.store.finishExecutionReminder(owner, bookingId, planId, role, claim.token, outcome);
    }
    if (outcome.state === 'retryable') return;
  }
}
