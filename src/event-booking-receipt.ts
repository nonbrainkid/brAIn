import { tap } from './commands.js';
import type { Pool } from 'pg';
import { z } from 'zod';
import { bookingSlot, type EventBooking, type EventBookingIdentity, type EventBookingStore } from './event-booking-store.js';
import { rateLimitDelay } from './reminders.js';
import { TelegramBotApiError } from './telegram.js';
import { privacySubject } from './telegram-privacy.js';
import type { BotLanguage } from './telegram-profiles.js';

type ReceiptState = 'pending' | 'sending' | 'retryable' | 'sent' | 'rejected' | 'uncertain';
export type BookingReceiptStatus = ReceiptState | 'expired';
type Receipt = { state: ReceiptState; attempts: number; queued_at: Date; next_attempt_at: Date | null };
type Delivery = {
  canSend: () => Promise<boolean>;
  send: (chatId: string, text: string) => Promise<{ messageId: number }>;
  language?: BotLanguage;
};

const idSchema = z.uuid();
const day = 86_400_000;
const copy = {
  en: { heading: 'Booking confirmed by the supplier.', verified: 'The private Calendar event is verified.', check: 'Open the booking to check Calendar status.',
    cancelling: 'Cancellation accepted by both parties.', cancelled: 'Booking cancellation verified in Google Calendar.' },
  ru: { heading: 'Исполнитель подтвердил бронирование.', verified: 'Запись в личном календаре проверена.', check: 'Открой бронирование, чтобы проверить статус записи в календаре.',
    cancelling: 'Обе стороны согласились отменить бронирование.', cancelled: 'Отмена бронирования подтверждена в Google Calendar.' },
  kk: { heading: 'Орындаушы брондауды растады.', verified: 'Жеке күнтізбедегі жазба тексерілді.', check: 'Күнтізбедегі жазба күйін көру үшін брондауды аш.',
    cancelling: 'Екі тарап та брондауды болдырмауға келісті.', cancelled: 'Брондаудың күші жойылғаны Google Calendar-да расталды.' },
};

function textFor(booking: EventBooking, language: BotLanguage): string {
  const words = copy[language];
  const format = new Intl.DateTimeFormat(language, { timeZone: booking.timezone, dateStyle: 'medium', timeStyle: 'short' });
  const time = `${booking.eventTitle} · ${format.format(new Date(bookingSlot(booking).start))} · ${booking.timezone}`;
  if (booking.cancellation && ['accepted', 'writing', 'cancelled'].includes(booking.cancellation.state)) {
    const heading = booking.cancellation.state === 'cancelled' ? words.cancelled : words.cancelling;
    return [heading, time, `${tap('event_cancel_status', booking.id)}`].join('\n');
  }
  return [words.heading, time, booking.calendarState === 'verified' ? words.verified : words.check, `${tap('event_booking', booking.id)}`].join('\n');
}

export class EventBookingReceipts {
  constructor(private readonly pool: Pool, private readonly key: Buffer, private readonly bookings: Pick<EventBookingStore, 'get'>) {}

  async status(owner: EventBookingIdentity, bookingId: string): Promise<BookingReceiptStatus | null> {
    if (!idSchema.safeParse(bookingId).success) return null;
    const { rows: [row] } = await this.pool.query<{ state: BookingReceiptStatus }>(`
      SELECT CASE
        WHEN receipt.state = 'sending' AND receipt.updated_at <= statement_timestamp() - interval '2 minutes' THEN 'uncertain'
        WHEN receipt.state IN ('pending', 'retryable') AND receipt.queued_at <= statement_timestamp() - interval '24 hours' THEN 'expired'
        ELSE receipt.state
      END AS state
      FROM event_booking_owner_receipts AS receipt JOIN event_bookings AS booking ON booking.id = receipt.booking_id
      WHERE booking.owner_subject_key = $1 AND booking.id = $2 AND booking.retained_until > statement_timestamp()
    `, [this.#subject(owner), bookingId]);
    return row?.state ?? null;
  }

  async dispatch(owner: EventBookingIdentity, delivery: Delivery, bookingId?: string): Promise<void> {
    if (bookingId !== undefined && !idSchema.safeParse(bookingId).success) return;
    if (!await delivery.canSend()) return;
    const subject = this.#subject(owner);
    const { rows } = await this.pool.query<Receipt & { booking_id: string }>(`
      SELECT receipt.booking_id, receipt.state, receipt.attempts, receipt.queued_at, receipt.next_attempt_at
      FROM event_booking_owner_receipts AS receipt JOIN event_bookings AS booking ON booking.id = receipt.booking_id
      WHERE booking.owner_subject_key = $1 AND ($2::uuid IS NULL OR booking.id = $2) AND booking.state = 'confirmed'
        AND booking.retained_until > statement_timestamp() AND receipt.queued_at > statement_timestamp() - interval '24 hours'
        AND (receipt.state = 'pending' OR (receipt.state = 'retryable' AND receipt.next_attempt_at <= statement_timestamp()))
      ORDER BY receipt.queued_at, receipt.booking_id LIMIT 8
    `, [subject, bookingId ?? null]);
    for (const receipt of rows) {
      if (!await delivery.canSend()) return;
      const id = receipt.booking_id;
      const { rowCount } = await this.pool.query(`
        UPDATE event_booking_owner_receipts AS receipt SET state = 'sending', attempts = receipt.attempts + 1,
          updated_at = statement_timestamp(), next_attempt_at = NULL
        FROM event_bookings AS booking
        WHERE booking.id = receipt.booking_id AND booking.id = $1 AND booking.owner_subject_key = $2
          AND booking.state = 'confirmed' AND booking.retained_until > statement_timestamp()
          AND receipt.state = $3 AND receipt.attempts = $4 AND receipt.attempts < 2
          AND receipt.queued_at > statement_timestamp() - interval '24 hours'
          AND (receipt.state = 'pending' OR (receipt.state = 'retryable' AND receipt.next_attempt_at <= statement_timestamp()))
      `, [id, subject, receipt.state, receipt.attempts]);
      if (rowCount !== 1) continue;
      const attempts = receipt.attempts + 1;
      let text: string | undefined;
      try {
        const booking = await delivery.canSend() ? await this.bookings.get(owner, id) : null;
        if (booking?.state === 'confirmed' && booking.ownerId === owner.senderId) {
          text = textFor(booking, delivery.language ?? 'en');
        }
      } finally {
        if (!text) await this.pool.query(`
          UPDATE event_booking_owner_receipts SET state = $2, attempts = $3, next_attempt_at = $4, updated_at = statement_timestamp()
          WHERE booking_id = $1 AND state = 'sending' AND attempts = $5
        `, [id, receipt.state, receipt.attempts, receipt.next_attempt_at, attempts]);
      }
      if (!text) continue;
      let state: ReceiptState = 'uncertain';
      let messageId: string | undefined;
      let retryAt: Date | undefined;
      try {
        const accepted = await delivery.send(owner.senderId, text);
        if (Number.isSafeInteger(accepted.messageId) && accepted.messageId > 0) {
          state = 'sent';
          messageId = String(accepted.messageId);
        }
      } catch (error) {
        if (error instanceof TelegramBotApiError) {
          const delay = rateLimitDelay(error);
          if (delay !== null) {
            const next = Date.now() + delay;
            state = attempts < 2 && next < receipt.queued_at.getTime() + day ? 'retryable' : 'rejected';
            if (state === 'retryable') retryAt = new Date(next);
          } else if ([400, 401, 403, 404].includes(error.status ?? 0)) state = 'rejected';
        }
      }
      await this.pool.query(`
        UPDATE event_booking_owner_receipts SET state = $3, updated_at = statement_timestamp(), next_attempt_at = $4, message_id = $5
        WHERE booking_id = $1 AND attempts = $2 AND state = 'sending'
      `, [id, attempts, state, retryAt ?? null, messageId ?? null]);
      if (state === 'retryable') return;
    }
  }

  #subject(owner: EventBookingIdentity): string {
    return privacySubject(this.key, 'telegram', owner.accountId, owner.senderId);
  }
}
