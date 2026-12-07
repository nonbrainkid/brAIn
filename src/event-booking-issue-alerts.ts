import type { Pool } from 'pg';
import type { EventBookingIdentity, EventBookingStore } from './event-booking-store.js';
import { rateLimitDelay } from './reminders.js';
import { TelegramBotApiError } from './telegram.js';
import { privacySubject } from './telegram-privacy.js';
import type { BotLanguage } from './telegram-profiles.js';

type Delivery = {
  canSend: () => Promise<boolean>;
  send: (chatId: string, text: string) => Promise<{ messageId: number }>;
  language?: BotLanguage;
};
type Alert = {
  booking_id: string;
  issue_id: string;
  consent_id: string;
  state: 'pending' | 'retryable';
  attempts: number;
  queued_at: Date;
  next_attempt_at: Date | null;
};
type DeliveryOutcome =
  | { state: 'sent'; messageId: string }
  | { state: 'retryable'; retryAt: Date }
  | { state: 'rejected' | 'uncertain' | 'suppressed' };

const copy = {
  en: 'Your supplier reported an issue with the booking.',
  ru: 'Поставщик сообщил о проблеме с бронированием.',
  kk: 'Жеткізуші бронь бойынша мәселе туралы хабарлады.',
} satisfies Record<BotLanguage, string>;
const deliveryWindow = 86_400_000;
const definitiveRejection = new Set([400, 401, 403, 404]);
const dueAlert = `
  alert.queued_at > statement_timestamp() - interval '24 hours'
  AND alert.attempts < 2
  AND (alert.state = 'pending' OR (alert.state = 'retryable' AND alert.next_attempt_at <= statement_timestamp()))
`;

async function deliver(owner: EventBookingIdentity, alert: Alert, delivery: Delivery): Promise<DeliveryOutcome> {
  const text = `${copy[delivery.language ?? 'en']}\n/event-issue-view ${alert.booking_id} ${alert.issue_id}`;
  try {
    const { messageId } = await delivery.send(owner.senderId, text);
    if (Number.isSafeInteger(messageId) && messageId > 0) return { state: 'sent', messageId: String(messageId) };
  } catch (error) {
    if (error instanceof TelegramBotApiError) {
      const delay = rateLimitDelay(error);
      if (delay !== null) {
        const next = Date.now() + delay;
        return alert.attempts === 0 && next < alert.queued_at.getTime() + deliveryWindow
          ? { state: 'retryable', retryAt: new Date(next) } : { state: 'rejected' };
      }
      if (definitiveRejection.has(error.status ?? 0)) return { state: 'rejected' };
    }
  }
  return { state: 'uncertain' };
}

export class EventBookingIssueAlerts {
  constructor(private readonly pool: Pool, private readonly key: Buffer, private readonly bookings: Pick<EventBookingStore, 'get'>) {}

  async dispatch(owner: EventBookingIdentity, delivery: Delivery): Promise<void> {
    if (!await delivery.canSend()) return;
    const subject = privacySubject(this.key, 'telegram', owner.accountId, owner.senderId);
    const { rows } = await this.pool.query<Alert>(`
      SELECT alert.booking_id, alert.issue_id, alert.consent_id, alert.state, alert.attempts, alert.queued_at, alert.next_attempt_at
      FROM event_booking_issue_alerts AS alert
      JOIN event_bookings AS booking ON booking.id = alert.booking_id
      JOIN event_booking_issue_alert_preferences AS preference ON preference.booking_id = booking.id
      WHERE booking.owner_subject_key = $1 AND booking.state = 'confirmed' AND booking.retained_until > statement_timestamp()
        AND preference.enabled AND preference.consent_id = alert.consent_id AND ${dueAlert}
      ORDER BY alert.queued_at, alert.booking_id, alert.issue_id LIMIT 8
    `, [subject]);
    for (const alert of rows) {
      if (!await delivery.canSend()) return;
      const { rows: [claim] } = await this.pool.query<{ booking_revision: string }>(`
        UPDATE event_booking_issue_alerts AS alert
        SET state = 'sending', attempts = alert.attempts + 1, updated_at = statement_timestamp(), next_attempt_at = NULL
        FROM event_bookings AS booking
        JOIN event_booking_issue_alert_preferences AS preference ON preference.booking_id = booking.id
        WHERE alert.booking_id = booking.id AND booking.id = $1 AND alert.issue_id = $2 AND booking.owner_subject_key = $3
          AND booking.state = 'confirmed' AND booking.retained_until > statement_timestamp()
          AND preference.enabled AND preference.consent_id = alert.consent_id AND alert.consent_id = $4
          AND alert.state = $5 AND alert.attempts = $6 AND ${dueAlert}
        RETURNING booking.xmin::text AS booking_revision
      `, [alert.booking_id, alert.issue_id, subject, alert.consent_id, alert.state, alert.attempts]);
      if (!claim) continue;

      let readiness: 'send' | 'release' | 'suppress';
      try { readiness = await this.#preflight(owner, subject, alert, claim.booking_revision, delivery); }
      catch (error) {
        await this.#release(alert);
        throw error;
      }
      if (readiness === 'release') {
        await this.#release(alert);
        continue;
      }
      if (readiness === 'suppress') {
        await this.#finish(alert, { state: 'suppressed' });
        continue;
      }

      // An ambiguous or interrupted send stays claimed and never becomes eligible again.
      const outcome = await deliver(owner, alert, delivery);
      await this.#finish(alert, outcome);
      if (outcome.state === 'retryable') return;
    }
  }

  async #preflight(owner: EventBookingIdentity, subject: string, alert: Alert, revision: string, delivery: Delivery) {
    const booking = await this.bookings.get(owner, alert.booking_id);
    if (!booking || booking.id !== alert.booking_id || booking.state !== 'confirmed' || booking.ownerId !== owner.senderId || booking.complete
      || ['accepted', 'writing', 'cancelled'].includes(booking.cancellation?.state ?? '')
      || !booking.issues?.some((issue) => issue.id === alert.issue_id && issue.reportedBy === 'supplier' && !issue.resolvedAt)) {
      return 'suppress';
    }
    if (!await delivery.canSend()) return 'release';

    // The revision fences a booking change after decrypting its report. A concurrent
    // update can retry before sending, and revoking consent invalidates the claim.
    const { rows: [current] } = await this.pool.query<{ same_revision: boolean; fresh: boolean }>(`
      SELECT booking.xmin::text = $6 AS same_revision,
        alert.queued_at > statement_timestamp() - interval '24 hours' AS fresh
      FROM event_booking_issue_alerts AS alert
      JOIN event_bookings AS booking ON booking.id = alert.booking_id
      JOIN event_booking_issue_alert_preferences AS preference ON preference.booking_id = booking.id
      WHERE booking.id = $1 AND alert.issue_id = $2 AND booking.owner_subject_key = $3
        AND alert.consent_id = $4 AND alert.attempts = $5 AND alert.state = 'sending'
        AND booking.state = 'confirmed' AND booking.retained_until > statement_timestamp()
        AND preference.enabled AND preference.consent_id = alert.consent_id
    `, [alert.booking_id, alert.issue_id, subject, alert.consent_id, alert.attempts + 1, revision]);
    if (!current) return 'suppress';
    return current.same_revision && current.fresh ? 'send' : 'release';
  }

  async #release(alert: Alert): Promise<void> {
    await this.pool.query(`
      WITH preference AS MATERIALIZED (
        SELECT enabled, consent_id FROM event_booking_issue_alert_preferences WHERE booking_id = $1 FOR SHARE
      )
      UPDATE event_booking_issue_alerts AS alert
      SET state = CASE WHEN preference.enabled AND preference.consent_id = alert.consent_id THEN $5::text ELSE 'suppressed' END,
        attempts = attempts - 1, updated_at = statement_timestamp(),
        next_attempt_at = CASE WHEN preference.enabled AND preference.consent_id = alert.consent_id THEN $6::timestamptz ELSE NULL END
      FROM preference
      WHERE alert.booking_id = $1 AND alert.issue_id = $2 AND alert.consent_id = $3 AND alert.attempts = $4
        AND alert.state = 'sending'
    `, [alert.booking_id, alert.issue_id, alert.consent_id, alert.attempts + 1, alert.state, alert.next_attempt_at]);
  }

  async #finish(alert: Alert, outcome: DeliveryOutcome): Promise<void> {
    await this.pool.query(`
      WITH preference AS MATERIALIZED (
        SELECT 1 FROM event_booking_issue_alert_preferences
        WHERE booking_id = $1 AND consent_id = $3 AND enabled
        FOR SHARE
      ), target AS (
        SELECT CASE WHEN $5::text = 'retryable' AND NOT EXISTS (SELECT 1 FROM preference)
          THEN 'suppressed' ELSE $5::text END AS state
      )
      UPDATE event_booking_issue_alerts AS alert
      SET state = target.state, updated_at = statement_timestamp(),
        next_attempt_at = CASE WHEN target.state = 'retryable' THEN $6::timestamptz ELSE NULL END, message_id = $7::bigint
      FROM target
      WHERE booking_id = $1 AND issue_id = $2 AND consent_id = $3 AND attempts = $4 AND alert.state = 'sending'
    `, [alert.booking_id, alert.issue_id, alert.consent_id, alert.attempts + 1, outcome.state,
      outcome.state === 'retryable' ? outcome.retryAt : null, outcome.state === 'sent' ? outcome.messageId : null]);
  }
}
