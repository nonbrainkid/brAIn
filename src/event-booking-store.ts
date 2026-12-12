import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { bookingExecutionInputSchema, bookingExecutionReminderClaimMs, bookingExecutionReminderLeadMs,
  bookingExecutionReminderWindowMs, bookingExecutionRole, bookingExecutionRoles, bookingExecutionSchema,
  bookingSlotSchema as slotSchema, bookingTimestampSchema as timestamp, exposeExecution, replaceExecutionReminder,
  type BookingExecution, type BookingExecutionReminderOutcome, type BookingExecutionReminderTarget,
  type BookingExecutionRole, type StoredExecutionPlan, type StoredExecutionReminder } from './event-booking-execution-state.js';
import { lockSupplierQuoteSource } from './event-supplier-store.js';
import { maxSupplierReplyRevision } from './event-quote-terms.js';
import { privacySubject } from './telegram-privacy.js';

export type { BookingExecutionPlan, BookingExecutionReminderOutcome, BookingExecutionReminderTarget, BookingExecutionRole }
  from './event-booking-execution-state.js';

const dayMs = 86_400_000;
const briefBookingLimit = 8;
const idSchema = z.uuid();
const senderId = z.string().regex(/^[1-9]\d{0,19}$/u);
const field = (limit: number) => z.string().trim().min(1).max(limit).refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value));
const plainText = (limit: number) => z.string().max(limit).refine((value) => value.trim().length > 0
  && !/[\p{Cc}\p{Bidi_Control}]/u.test(value.replace(/[\r\n\t]/gu, '')));
const timezone = field(100).refine((value) => {
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; }
  catch { return false; }
});
const bookingFields = z.object({
  briefId: idSchema, briefVersion: z.int().positive(), contactId: idSchema, recipientId: senderId,
  supplierName: field(75), quoteId: idSchema, eventTitle: field(100), city: field(60), timezone,
  start: timestamp, end: timestamp, termsText: plainText(2400), calendarBinding: field(128),
  amountMinor: z.int().positive().max(10_000_000_000), scopeKey: z.string().regex(/^[0-9a-f]{64}$/u),
  replacesBookingId: idSchema.optional(), replyRevision: z.int().min(0).max(maxSupplierReplyRevision).optional(),
});
const bookingInputSchema = bookingFields.extend({ expiresAt: z.date() }).refine(({ start, end, expiresAt }) => {
  const starts = Date.parse(start);
  const duration = Date.parse(end) - starts;
  return expiresAt.getTime() <= starts && duration > 0 && duration <= dayMs / 2;
});
const calendarSchema = z.object({ id: field(1024), url: z.url({ protocol: /^https$/u }).max(2048).optional() });
const calendarEtag = field(1024);
const changeFailure = z.enum(['stale', 'expired']);
const cancellationSchema = z.object({
  id: idSchema, etag: calendarEtag, expiresAt: timestamp,
  state: z.enum(['preview', 'offered', 'accepted', 'writing', 'cancelled', 'unapplied', 'declined', 'withdrawn']),
  claimToken: idSchema.optional(), failure: changeFailure.optional(),
}).refine(({ state, claimToken, failure }) => (state === 'writing') === (claimToken !== undefined)
  && (state === 'unapplied') === (failure !== undefined));
const rescheduleSchema = z.object({
  id: idSchema, etag: calendarEtag, expiresAt: timestamp,
  fromStart: timestamp, fromEnd: timestamp, toStart: timestamp, toEnd: timestamp,
  state: z.enum(['preview', 'offered', 'accepted', 'writing', 'applied', 'unapplied', 'declined', 'withdrawn']),
  claimToken: idSchema.optional(), failure: changeFailure.optional(),
}).refine(({ state, claimToken, failure }) => (state === 'writing') === (claimToken !== undefined)
  && (state === 'unapplied') === (failure !== undefined));
const rescheduleInput = z.object({ etag: calendarEtag, start: timestamp, end: timestamp, expectedSlot: slotSchema.optional() });
const issueSchema = plainText(600);
const maxOpenBookingIssues = 5;
const maxBookingIssueHistory = 25;
const issueSourceEvent = z.string().min(1).max(128);
const bookingIssueSchema = z.object({
  id: idSchema, text: issueSchema, reportedBy: bookingExecutionRole.optional(), reportedAt: timestamp.optional(),
  resolvedAt: timestamp.optional(),
});
export const bookingDeliveryReferenceSchema = z.string().max(1200).refine((value) => {
  const authority = /^https:\/\/([^/?#]+)/iu.exec(value)?.[1];
  if (!authority || authority.includes('@') || /[\\\s\p{Cc}\p{Cf}]/u.test(value)) return false;
  const url = URL.parse(value);
  return url?.protocol === 'https:' && Boolean(url.hostname) && !url.username && !url.password;
});
const deliverySchema = z.object({ reportedAt: timestamp, reference: bookingDeliveryReferenceSchema.optional() });
const receiptSchema = z.object({ acknowledgedAt: timestamp, deliveryDue: timestamp.optional() });
const payloadSchema = bookingFields.extend({
  ownerId: senderId, ready: z.boolean(), delivered: z.boolean(), complete: z.boolean(), issue: issueSchema.optional(),
  issues: z.array(bookingIssueSchema).max(maxBookingIssueHistory).optional(),
  calendar: calendarSchema.optional(), cancellation: cancellationSchema.optional(),
  currentSlot: slotSchema.optional(), reschedule: rescheduleSchema.optional(), execution: bookingExecutionSchema.optional(),
  delivery: deliverySchema.optional(), receipt: receiptSchema.optional(),
});
const identitySchema = z.object({ accountId: z.string().min(1).max(128), senderId });

export type BookingInput = z.infer<typeof bookingInputSchema>;
export type EventBookingIdentity = z.infer<typeof identitySchema>;
export type BookingIssue = z.infer<typeof bookingIssueSchema>;
type StoredBookingCancellation = z.infer<typeof cancellationSchema>;
export type BookingCancellation = Omit<StoredBookingCancellation, 'claimToken'>;
export type BookingReschedule = Omit<z.infer<typeof rescheduleSchema>, 'claimToken'>;
type BookingSlot = z.infer<typeof slotSchema>;
export type EventBooking = BookingInput & {
  id: string;
  ownerId: string;
  state: 'preview' | 'offered' | 'confirmed' | 'declined' | 'withdrawn';
  calendarState: 'pending' | 'preparing' | 'writing' | 'verified';
  calendar?: z.infer<typeof calendarSchema>;
  calendarReleased?: boolean;
  cancellation?: BookingCancellation;
  reschedule?: BookingReschedule;
  currentSlot?: BookingSlot;
  execution?: BookingExecution;
  ready: boolean;
  delivered: boolean;
  complete: boolean;
  delivery?: z.infer<typeof deliverySchema>;
  receipt?: z.infer<typeof receiptSchema>;
  issue?: string;
  issues?: BookingIssue[];
};
type Payload = Omit<z.infer<typeof payloadSchema>, 'issue'>;
type ChangeKind = 'cancellation' | 'reschedule';
type Change<K extends ChangeKind> = NonNullable<Payload[K]>;
type Queryable = Pick<Pool, 'query'>;
type Principal = 'owner' | 'supplier';
type ReportBookingIssueResult = { kind: 'saved'; issue: BookingIssue } | { kind: 'limit' };
export type BookingIssueAlertSettings = {
  enabled: boolean;
  latest?: 'pending' | 'sending' | 'retryable' | 'sent' | 'rejected' | 'uncertain' | 'suppressed' | 'expired';
};

interface BookingRow {
  id: string;
  brief_id: string;
  owner_subject_key: string;
  recipient_subject_key: string;
  state: EventBooking['state'];
  calendar_state: EventBooking['calendarState'];
  calendar_cancelled_at: Date | null;
  calendar_claim_token: string | null;
  calendar_claim_until: Date | null;
  expires_at: Date;
  retained_until: Date;
  sealed_payload: Buffer;
}
type TimedBookingRow = BookingRow & { observed_at: Date };

function cancellationAgreed(request: BookingCancellation): boolean {
  return request.state === 'accepted' || request.state === 'writing' || request.state === 'cancelled';
}

function liveProposal(request: BookingCancellation | BookingReschedule, now: number): boolean {
  return (request.state === 'preview' || request.state === 'offered') && Date.parse(request.expiresAt) > now;
}

function rescheduleAgreed(request: BookingReschedule): boolean {
  return request.state === 'accepted' || request.state === 'writing';
}

function rescheduleCutoff(request: BookingReschedule): number {
  return Math.min(Date.parse(request.fromStart), Date.parse(request.toStart));
}

export function bookingSlot(booking: BookingSlot & { currentSlot?: BookingSlot }): BookingSlot {
  return booking.currentSlot ?? { start: booking.start, end: booking.end };
}

export function openBookingIssueCount(booking: Pick<EventBooking, 'issue' | 'issues'>): number {
  return booking.issues?.filter((issue) => !issue.resolvedAt).length ?? Number(Boolean(booking.issue));
}

function sameSlot(left: BookingSlot, right: BookingSlot): boolean {
  return Date.parse(left.start) === Date.parse(right.start) && Date.parse(left.end) === Date.parse(right.end);
}

function executionBlocked(booking: Payload): boolean {
  return booking.complete || (booking.cancellation ? cancellationAgreed(booking.cancellation) : false)
    || (booking.reschedule ? rescheduleAgreed(booking.reschedule) : false);
}

function validExecutionSlot(payload: Payload, plan: StoredExecutionPlan): boolean {
  return !plan.invalidated && sameSlot(bookingSlot(payload), plan.slot);
}

function executionReminderAllowed(payload: Payload, plan: StoredExecutionPlan, role: BookingExecutionRole): boolean {
  return !executionBlocked(payload) && validExecutionSlot(payload, plan) && !(role === 'owner' ? payload.ready : payload.delivered);
}

function reminderWindowEnd(reminder: StoredExecutionReminder): number {
  return Date.parse(reminder.scheduledAt) + bookingExecutionReminderWindowMs;
}

function reminderWorkAt(payload: Payload, plan: StoredExecutionPlan, role: BookingExecutionRole): number {
  const reminder = plan.reminders?.[role];
  if (reminder?.state === 'sending') return Date.parse(reminder.claimedAt) + bookingExecutionReminderClaimMs;
  if (reminder?.state === 'pending' && executionReminderAllowed(payload, plan, role)) return Date.parse(reminder.nextAt);
  return Infinity;
}

function sameExecutionPlan(plan: StoredExecutionPlan, input: z.infer<typeof bookingExecutionInputSchema>): boolean {
  return !plan.invalidated && sameSlot(plan.slot, input.expectedSlot) && Date.parse(plan.prepDue) === Date.parse(input.prepDue)
    && Date.parse(plan.deliveryDue) === Date.parse(input.deliveryDue) && plan.venueAccess === input.venueAccess;
}

function exposedChange<T extends { claimToken?: string }>(request: T): Omit<T, 'claimToken'> {
  const { claimToken: _claimToken, ...visible } = request;
  return visible;
}

function sameBooking(row: BookingRow, payload: Payload, input: BookingInput): boolean {
  const { expiresAt, ...details } = input;
  const previous = bookingFields.parse(payload);
  return row.expires_at.getTime() === expiresAt.getTime()
    && JSON.stringify({ ...previous, replyRevision: previous.replyRevision ?? 0 }) === JSON.stringify({ ...details, replyRevision: details.replyRevision ?? 0 });
}

export async function deleteEventBookings(db: Queryable, subjectKey: string): Promise<void> {
  await db.query('DELETE FROM event_bookings WHERE owner_subject_key = $1 OR recipient_subject_key = $1', [subjectKey]);
}

export class EventBookingStore {
  readonly #key: Buffer;
  readonly #sealKey: Buffer;
  readonly #issueKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer, private readonly executionClock?: () => Date) {
    if (key.length !== 32) throw new Error('Event booking requires a 32-byte encryption key');
    this.#key = Buffer.from(key);
    this.#sealKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn event booking content v1', 32));
    this.#issueKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn event booking issue ID v1', 32));
  }

  async prepare(identity: EventBookingIdentity, input: BookingInput): Promise<EventBooking | null> {
    const parsed = bookingInputSchema.safeParse(input);
    if (!parsed.success) return null;
    const request = parsed.data;
    const { expiresAt, ...fields } = request;
    const owner = this.#subject(identity);
    const supplier = this.#subject({ ...identity, senderId: request.recipientId });
    if (owner === supplier) return null;
    return this.#transaction(async (client) => {
      const briefVersion = await this.#briefVersion(client, owner, request.briefId, true);
      if (briefVersion === undefined) return null;
      const consent = await lockSupplierQuoteSource(client, this.#key, { contactId: request.contactId, ownerSubjectKey: owner,
        briefId: request.briefId, recipientSubjectKey: supplier });
      const { rows: [prior] } = await client.query<TimedBookingRow>(`
        SELECT *, statement_timestamp() AS observed_at FROM event_bookings
        WHERE brief_id = $1 AND owner_subject_key = $2 AND state IN ('preview', 'offered', 'confirmed')
          AND calendar_cancelled_at IS NULL FOR UPDATE
      `, [request.briefId, owner]);
      if (prior?.state === 'confirmed') return sameBooking(prior, this.#open(prior), request) ? this.#booking(prior) : null;
      if (briefVersion !== request.briefVersion || !consent || expiresAt > consent.expiresAt
        || consent.replyRevision !== (request.replyRevision ?? 0)) return null;
      if (prior && prior.expires_at > prior.observed_at) {
        return sameBooking(prior, this.#open(prior), request) ? this.#booking(prior) : null;
      }

      // Check release after the live row lock, so a concurrent verified cancellation cannot bypass the explicit link.
      const { rows: [released] } = await client.query<TimedBookingRow>(`
        SELECT *, statement_timestamp() AS observed_at FROM event_bookings
        WHERE brief_id = $1 AND owner_subject_key = $2 AND calendar_cancelled_at IS NOT NULL
        ORDER BY calendar_cancelled_at DESC, id DESC LIMIT 1 FOR UPDATE
      `, [request.briefId, owner]);
      if (released?.id !== request.replacesBookingId) return null;
      if (released) {
        const previous = this.#open(released);
        if (released.recipient_subject_key === supplier || previous.quoteId === request.quoteId
          || previous.cancellation?.state !== 'cancelled') return null;
      }
      if (prior) {
        await client.query("UPDATE event_bookings SET state = 'withdrawn' WHERE id = $1", [prior.id]);
      }

      const id = randomUUID();
      const payload: Payload = { ...fields, ownerId: identity.senderId, ready: false, delivered: false, complete: false };
      const retainedUntil = new Date(Date.parse(fields.end) + 30 * dayMs);
      const row = { id, brief_id: request.briefId, owner_subject_key: owner, recipient_subject_key: supplier };
      const { rows: [created] } = await client.query<BookingRow>(`
        INSERT INTO event_bookings (id, brief_id, owner_subject_key, recipient_subject_key, expires_at, retained_until, sealed_payload)
        SELECT $1, $2, $3, $4, $5, $6, $7 WHERE $5::timestamptz > statement_timestamp()
        RETURNING *
      `, [id, request.briefId, owner, supplier, expiresAt, retainedUntil, this.#seal(row, payload)]);
      return created ? this.#booking(created, payload) : null;
    });
  }

  /** Ids that start with a short id from a tapped command, among this requester's own records only. At most `limit`. */
  /** Both sides of a booking: the organizer's own and the bookings offered to this supplier. Each command still checks its own role. */
  async idsByPrefix(identity: EventBookingIdentity, prefix: string, limit = 7): Promise<string[]> {
    if (!/^[0-9a-f]{8,12}$/u.test(prefix)) return [];
    const { rows } = await this.pool.query<{ id: string }>(`
      SELECT id FROM event_bookings
      WHERE (owner_subject_key = $1 OR recipient_subject_key = $1) AND retained_until > statement_timestamp()
        AND replace(id::text, '-', '') LIKE $2
      ORDER BY expires_at DESC, id LIMIT $3
    `, [this.#subject(identity), `${prefix}%`, limit]);
    return rows.map((row) => row.id);
  }

  async get(identity: EventBookingIdentity, id: string): Promise<EventBooking | null> {
    if (!idSchema.safeParse(id).success) return null;
    const row = await this.#find(this.pool, this.#subject(identity), id, 'owner');
    return row ? this.#booking(row) : null;
  }

  async listForBrief(identity: EventBookingIdentity, briefId: string): Promise<{ items: EventBooking[]; truncated: boolean }> {
    if (!idSchema.safeParse(briefId).success) return { items: [], truncated: false };
    const { rows } = await this.pool.query<BookingRow>(`
      SELECT booking.* FROM event_bookings booking
      JOIN event_sourcing_briefs brief ON brief.id = booking.brief_id AND brief.owner_subject_key = booking.owner_subject_key
      WHERE booking.owner_subject_key = $1 AND booking.brief_id = $2
        AND brief.sealed_payload IS NOT NULL AND brief.expires_at > statement_timestamp()
        AND booking.retained_until > statement_timestamp()
      ORDER BY (booking.calendar_cancelled_at IS NULL AND (booking.state = 'confirmed'
          OR (booking.state IN ('preview', 'offered') AND booking.expires_at > statement_timestamp()))) DESC,
        booking.calendar_cancelled_at DESC NULLS LAST,
        CASE WHEN booking.calendar_cancelled_at IS NULL THEN booking.expires_at END DESC NULLS LAST,
        booking.id DESC
      LIMIT $3
    `, [this.#subject(identity), briefId, briefBookingLimit + 1]);
    return { items: rows.slice(0, briefBookingLimit).map((row) => this.#booking(row)), truncated: rows.length > briefBookingLimit };
  }

  async guest(identity: EventBookingIdentity, id: string): Promise<EventBooking | null> {
    if (!idSchema.safeParse(id).success) return null;
    const supplier = this.#subject(identity);
    return this.#transaction(async (client) => {
      const row = await this.#find(client, supplier, id, 'supplier');
      if (!row) return null;
      if (row.state === 'confirmed') return this.#booking(row);
      if (!['offered', 'declined'].includes(row.state) || !(await this.#liveGrant(client, row))) return null;
      const current = await this.#find(client, supplier, id, 'supplier');
      return current && ['offered', 'declined', 'confirmed'].includes(current.state)
        && (current.state === 'confirmed' || current.expires_at > current.observed_at) ? this.#booking(current) : null;
    });
  }

  async offer(identity: EventBookingIdentity, id: string): Promise<EventBooking | null> {
    if (!idSchema.safeParse(id).success) return null;
    const owner = this.#subject(identity);
    return this.#transaction(async (client) => {
      const preview = await this.#find(client, owner, id, 'owner');
      if (!preview) return null;
      if (preview.state === 'confirmed') return this.#booking(preview);
      if (!['preview', 'offered'].includes(preview.state) || !(await this.#liveGrant(client, preview))) return null;
      const row = await this.#find(client, owner, id, 'owner', true);
      if (!row) return null;
      if (row.state === 'confirmed') return this.#booking(row);
      if (row.expires_at <= row.observed_at) return null;
      if (row.state === 'offered') return this.#booking(row);
      if (row.state !== 'preview') return null;
      return this.#write(client, row, this.#open(row), { state: 'offered', requireLive: true });
    });
  }

  async decide(identity: EventBookingIdentity, id: string, decision: 'accept' | 'decline'): Promise<EventBooking | null> {
    if (!idSchema.safeParse(id).success || (decision !== 'accept' && decision !== 'decline')) return null;
    const supplier = this.#subject(identity);
    const result = decision === 'accept' ? 'confirmed' : 'declined';
    return this.#transaction(async (client) => {
      const offer = await this.#find(client, supplier, id, 'supplier');
      if (!offer) return null;
      if (offer.state === 'confirmed' && result === 'confirmed') return this.#booking(offer);
      if (!['offered', 'declined'].includes(offer.state) || !(await this.#liveGrant(client, offer))) return null;
      const row = await this.#find(client, supplier, id, 'supplier', true);
      if (!row) return null;
      if (row.state === result && (row.state === 'confirmed' || row.expires_at > row.observed_at)) return this.#booking(row);
      if (row.state !== 'offered' || row.expires_at <= row.observed_at) return null;
      return this.#write(client, row, this.#open(row), { state: result, requireLive: true });
    });
  }

  async withdraw(identity: EventBookingIdentity, id: string): Promise<boolean> {
    if (!idSchema.safeParse(id).success) return false;
    return this.#transaction(async (client) => {
      const row = await this.#find(client, this.#subject(identity), id, 'owner', true);
      if (!row) return false;
      if (row.state === 'withdrawn') return true;
      if (!['preview', 'offered'].includes(row.state)) return false;
      return Boolean(await this.#write(client, row, this.#open(row), { state: 'withdrawn' }));
    });
  }

  async claimCalendar(identity: EventBookingIdentity, id: string): Promise<{ booking: EventBooking; token: string | null } | null> {
    if (!idSchema.safeParse(id).success) return null;
    return this.#transaction(async (client) => {
      const row = await this.#find(client, this.#subject(identity), id, 'owner', true);
      if (!row || row.state !== 'confirmed') return null;
      const payload = this.#open(row);
      if (row.calendar_state === 'writing' || row.calendar_state === 'verified'
        || (row.calendar_claim_until && row.calendar_claim_until > row.observed_at)) {
        return { booking: this.#booking(row, payload), token: null };
      }
      if (openBookingIssueCount(payload) || Date.parse(payload.start) <= row.observed_at.getTime()) return null;
      const token = randomUUID();
      const { rows: [saved] } = await client.query<BookingRow>(`
        UPDATE event_bookings SET calendar_state = 'preparing', calendar_claim_token = $2,
          calendar_claim_until = statement_timestamp() + interval '90 seconds'
        WHERE id = $1 AND retained_until > statement_timestamp() RETURNING *
      `, [row.id, token]);
      return saved ? { booking: this.#booking(saved, payload), token } : null;
    });
  }

  async beginCalendarDispatch(identity: EventBookingIdentity, id: string, token: string): Promise<boolean> {
    if (!idSchema.safeParse(id).success || !idSchema.safeParse(token).success) return false;
    return this.#transaction(async (client) => {
      const row = await this.#find(client, this.#subject(identity), id, 'owner', true);
      if (row?.state !== 'confirmed' || row.calendar_state !== 'preparing' || row.calendar_claim_token !== token) return false;
      const payload = this.#open(row);
      if (openBookingIssueCount(payload)) return false;
      const result = await client.query(`
        UPDATE event_bookings SET calendar_state = 'writing', calendar_claim_until = NULL
        WHERE id = $1 AND calendar_claim_until > statement_timestamp() AND $2::timestamptz > statement_timestamp()
          AND retained_until > statement_timestamp()
      `, [id, payload.start]);
      return result.rowCount === 1;
    });
  }

  async finishCalendar(identity: EventBookingIdentity, id: string, result: z.infer<typeof calendarSchema>): Promise<EventBooking | null> {
    const parsed = calendarSchema.safeParse(result);
    if (!idSchema.safeParse(id).success || !parsed.success) return null;
    return this.#transaction(async (client) => {
      const row = await this.#find(client, this.#subject(identity), id, 'owner', true);
      if (!row || row.state !== 'confirmed') return null;
      const payload = this.#open(row);
      if (row.calendar_state === 'verified') return payload.calendar?.id === parsed.data.id ? this.#booking(row, payload) : null;
      if (row.calendar_state !== 'writing') return null;
      return this.#write(client, row, { ...payload, calendar: parsed.data }, { calendarState: 'verified' });
    });
  }

  async resetCalendar(identity: EventBookingIdentity, id: string, token: string, phase: 'preparing' | 'writing'): Promise<void> {
    if (!idSchema.safeParse(id).success || !idSchema.safeParse(token).success) return;
    await this.pool.query(`
      UPDATE event_bookings SET calendar_state = 'pending', calendar_claim_token = NULL, calendar_claim_until = NULL
      WHERE owner_subject_key = $1 AND id = $2 AND state = 'confirmed' AND calendar_state = $3
        AND calendar_claim_token = $4 AND retained_until > statement_timestamp()
    `, [this.#subject(identity), id, phase, token]);
  }

  async expiredCalendarPreparations(identity: EventBookingIdentity): Promise<EventBooking[]> {
    const { rows } = await this.pool.query<TimedBookingRow>(`
      SELECT *, statement_timestamp() AS observed_at FROM event_bookings
      WHERE owner_subject_key = $1 AND state = 'confirmed' AND calendar_state = 'preparing'
        AND calendar_claim_until <= statement_timestamp() AND retained_until > statement_timestamp()
      ORDER BY calendar_claim_until, id LIMIT 8
    `, [this.#subject(identity)]);
    const recoverable: EventBooking[] = [];
    for (const row of rows) {
      const booking = this.#booking(row);
      if (booking.issue || Date.parse(booking.start) <= row.observed_at.getTime()) {
        await this.resetCalendar(identity, row.id, row.calendar_claim_token!, 'preparing');
      } else {
        recoverable.push(booking);
      }
    }
    return recoverable;
  }

  async prepareCancellation(identity: EventBookingIdentity, id: string, etag: string, expectedSlot?: BookingSlot): Promise<EventBooking | null> {
    const parsed = calendarEtag.safeParse(etag);
    const slot = slotSchema.optional().safeParse(expectedSlot);
    if (!idSchema.safeParse(id).success || !parsed.success || parsed.data !== etag || !slot.success) return null;
    return this.#transaction(async (client) => {
      const row = await this.#find(client, this.#subject(identity), id, 'owner', true);
      if (row?.state !== 'confirmed' || row.calendar_state !== 'verified') return null;
      const payload = this.#open(row);
      const now = row.observed_at.getTime();
      const current = bookingSlot(payload);
      const start = Date.parse(current.start);
      if (!payload.calendar || payload.complete || start <= now || (slot.data && !sameSlot(slot.data, current))) return null;
      if (payload.reschedule && (rescheduleAgreed(payload.reschedule) || liveProposal(payload.reschedule, now))) return null;
      const prior = payload.cancellation;
      if (prior && cancellationAgreed(prior)) return null;
      if (prior && liveProposal(prior, now)) {
        return prior.etag === etag ? this.#booking(row, payload) : null;
      }
      const expiresAt = new Date(Math.min(start, now + dayMs)).toISOString();
      return this.#write(client, row, { ...payload, cancellation: { id: randomUUID(), etag, expiresAt, state: 'preview' } },
        { changeDeadline: expiresAt });
    });
  }

  async offerCancellation(identity: EventBookingIdentity, id: string, requestId: string): Promise<EventBooking | null> {
    return this.#mutateChange('cancellation', identity, id, requestId, 'owner', (request, _payload, now) => {
      if (Date.parse(request.expiresAt) <= now) return null;
      if (request.state === 'offered') return { request };
      return request.state === 'preview' ? { request: { ...request, state: 'offered' }, deadline: request.expiresAt } : null;
    });
  }

  async decideCancellation(identity: EventBookingIdentity, id: string, requestId: string, decision: 'accept' | 'decline'): Promise<EventBooking | null> {
    if (decision !== 'accept' && decision !== 'decline') return null;
    return this.#mutateChange('cancellation', identity, id, requestId, 'supplier', (request, _payload, now) => {
      if ((decision === 'accept' && (cancellationAgreed(request) || request.state === 'unapplied'))
        || (decision === 'decline' && request.state === 'declined')) {
        return { request };
      }
      if (request.state !== 'offered' || Date.parse(request.expiresAt) <= now) return null;
      return { request: { ...request, state: decision === 'accept' ? 'accepted' : 'declined' }, deadline: request.expiresAt };
    });
  }

  async withdrawCancellation(identity: EventBookingIdentity, id: string, requestId: string): Promise<EventBooking | null> {
    return this.#mutateChange('cancellation', identity, id, requestId, 'owner', (request) => {
      if (request.state === 'withdrawn') return { request };
      return request.state === 'preview' || request.state === 'offered' ? { request: { ...request, state: 'withdrawn' } } : null;
    });
  }

  async claimCancellation(identity: EventBookingIdentity, id: string, requestId: string):
    Promise<{ booking: EventBooking; claimed: boolean; token: string | null } | null> {
    let token: string | null = null;
    const booking = await this.#mutateChange('cancellation', identity, id, requestId, 'owner', (request, payload, now) => {
      if (request.state === 'writing' || request.state === 'cancelled') return { request };
      const { start } = bookingSlot(payload);
      if (request.state !== 'accepted' || Date.parse(start) <= now) return null;
      token = randomUUID();
      return { request: { ...request, state: 'writing', claimToken: token }, deadline: start };
    });
    return booking ? { booking, claimed: token !== null, token } : null;
  }

  async finishCancellation(identity: EventBookingIdentity, id: string, requestId: string,
    evidence: 'reserved-dispatch' | 'verified-existing' = 'reserved-dispatch'): Promise<EventBooking | null> {
    return this.#mutateChange('cancellation', identity, id, requestId, 'owner', (request) => {
      if (request.state === 'cancelled') return { request, releaseCalendar: true };
      const verifiable = request.state === 'writing' || (request.state === 'accepted' && evidence === 'verified-existing');
      return verifiable ? { request: { ...request, state: 'cancelled', claimToken: undefined }, releaseCalendar: true } : null;
    });
  }

  async resetCancellation(identity: EventBookingIdentity, id: string, requestId: string, token: string): Promise<EventBooking | null> {
    if (!idSchema.safeParse(token).success) return null;
    return this.#mutateChange('cancellation', identity, id, requestId, 'owner', (request) => {
      if (request.state !== 'writing' || request.claimToken !== token) return null;
      return { request: { ...request, state: 'accepted', claimToken: undefined } };
    });
  }

  async failCancellation(identity: EventBookingIdentity, id: string, requestId: string,
    failure: z.infer<typeof changeFailure>, claimToken?: string): Promise<EventBooking | null> {
    if (!changeFailure.safeParse(failure).success || (claimToken !== undefined && !idSchema.safeParse(claimToken).success)) return null;
    return this.#mutateChange('cancellation', identity, id, requestId, 'owner', (request, payload, now) => {
      const unwritten = request.state === 'accepted' && claimToken === undefined;
      const rejected = request.state === 'writing' && failure === 'stale' && claimToken !== undefined && request.claimToken === claimToken;
      if (!unwritten && !rejected) return null;
      if (failure === 'expired' && Date.parse(bookingSlot(payload).start) > now) return null;
      return { request: { ...request, state: 'unapplied', claimToken: undefined, failure } };
    });
  }

  async prepareReschedule(identity: EventBookingIdentity, id: string,
    input: z.infer<typeof rescheduleInput>): Promise<EventBooking | null> {
    const parsed = rescheduleInput.safeParse(input);
    if (!idSchema.safeParse(id).success || !parsed.success || parsed.data.etag !== input.etag) return null;
    const { etag, start, end, expectedSlot } = parsed.data;
    const toStart = Date.parse(start);
    const toEnd = Date.parse(end);
    return this.#transaction(async (client) => {
      const row = await this.#find(client, this.#subject(identity), id, 'owner', true);
      if (row?.state !== 'confirmed' || row.calendar_state !== 'verified') return null;
      const payload = this.#open(row);
      const now = row.observed_at.getTime();
      const current = bookingSlot(payload);
      const fromStart = Date.parse(current.start);
      const duration = Date.parse(current.end) - fromStart;
      if (!payload.calendar || payload.complete || fromStart <= now || toStart <= now || toStart === fromStart
        || toEnd - toStart !== duration || (expectedSlot && !sameSlot(expectedSlot, current))) return null;
      const cancellation = payload.cancellation;
      if (cancellation && (cancellationAgreed(cancellation) || liveProposal(cancellation, now))) return null;
      const prior = payload.reschedule;
      if (prior && rescheduleAgreed(prior)) return null;
      if (prior && liveProposal(prior, now)) {
        return prior.etag === etag && sameSlot({ start: prior.toStart, end: prior.toEnd }, { start, end })
          ? this.#booking(row, payload) : null;
      }
      const expiresAt = new Date(Math.min(fromStart, toStart, now + dayMs)).toISOString();
      return this.#write(client, row, { ...payload, reschedule: { id: randomUUID(), etag, expiresAt, state: 'preview',
        fromStart: current.start, fromEnd: current.end, toStart: new Date(toStart).toISOString(), toEnd: new Date(toEnd).toISOString() } },
      { changeDeadline: expiresAt });
    });
  }

  async offerReschedule(identity: EventBookingIdentity, id: string, requestId: string): Promise<EventBooking | null> {
    return this.#mutateChange('reschedule', identity, id, requestId, 'owner', (request, _payload, now) => {
      if (!liveProposal(request, now)) return null;
      if (request.state === 'offered') return { request };
      return { request: { ...request, state: 'offered' }, deadline: request.expiresAt };
    });
  }

  async decideReschedule(identity: EventBookingIdentity, id: string, requestId: string, decision: 'accept' | 'decline'): Promise<EventBooking | null> {
    if (decision !== 'accept' && decision !== 'decline') return null;
    return this.#mutateChange('reschedule', identity, id, requestId, 'supplier', (request, _payload, now) => {
      if ((decision === 'accept' && (rescheduleAgreed(request) || request.state === 'applied' || request.state === 'unapplied'))
        || (decision === 'decline' && request.state === 'declined')) return { request };
      if (request.state !== 'offered' || Date.parse(request.expiresAt) <= now) return null;
      return decision === 'accept'
        ? { request: { ...request, state: 'accepted' }, deadline: request.expiresAt, retainThrough: request.toEnd }
        : { request: { ...request, state: 'declined' }, deadline: request.expiresAt };
    });
  }

  async withdrawReschedule(identity: EventBookingIdentity, id: string, requestId: string): Promise<EventBooking | null> {
    return this.#mutateChange('reschedule', identity, id, requestId, 'owner', (request) => {
      if (request.state === 'withdrawn') return { request };
      return request.state === 'preview' || request.state === 'offered' ? { request: { ...request, state: 'withdrawn' } } : null;
    });
  }

  async claimReschedule(identity: EventBookingIdentity, id: string, requestId: string):
    Promise<{ booking: EventBooking; claimed: boolean; token: string | null } | null> {
    let token: string | null = null;
    const booking = await this.#mutateChange('reschedule', identity, id, requestId, 'owner', (request, payload, now) => {
      if (request.state === 'writing' || request.state === 'applied') return { request };
      const current = bookingSlot(payload);
      const limit = rescheduleCutoff(request);
      if (request.state !== 'accepted' || limit <= now || !sameSlot(current, { start: request.fromStart, end: request.fromEnd })) return null;
      token = randomUUID();
      return { request: { ...request, state: 'writing', claimToken: token }, deadline: new Date(limit).toISOString() };
    });
    return booking ? { booking, claimed: token !== null, token } : null;
  }

  async finishReschedule(identity: EventBookingIdentity, id: string, requestId: string): Promise<EventBooking | null> {
    return this.#mutateChange('reschedule', identity, id, requestId, 'owner', (request) => {
      if (request.state === 'applied') return { request };
      if (request.state !== 'writing') return null;
      return { request: { ...request, state: 'applied', claimToken: undefined }, currentSlot: { start: request.toStart, end: request.toEnd } };
    });
  }

  async resetReschedule(identity: EventBookingIdentity, id: string, requestId: string, token: string): Promise<EventBooking | null> {
    if (!idSchema.safeParse(token).success) return null;
    return this.#mutateChange('reschedule', identity, id, requestId, 'owner', (request) => {
      if (request.state !== 'writing' || request.claimToken !== token) return null;
      return { request: { ...request, state: 'accepted', claimToken: undefined } };
    });
  }

  async failReschedule(identity: EventBookingIdentity, id: string, requestId: string,
    failure: z.infer<typeof changeFailure>, claimToken?: string): Promise<EventBooking | null> {
    if (!changeFailure.safeParse(failure).success || (claimToken !== undefined && !idSchema.safeParse(claimToken).success)) return null;
    return this.#mutateChange('reschedule', identity, id, requestId, 'owner', (request, _payload, now) => {
      const unwritten = request.state === 'accepted' && claimToken === undefined;
      // A reserved request can close only when its dispatcher observed a definitive rejection.
      const rejected = request.state === 'writing' && failure === 'stale' && claimToken !== undefined && request.claimToken === claimToken;
      if (!unwritten && !rejected) return null;
      if (failure === 'expired' && rescheduleCutoff(request) > now) return null;
      return { request: { ...request, state: 'unapplied', claimToken: undefined, failure } };
    });
  }

  async prepareExecution(identity: EventBookingIdentity, id: string,
    input: z.infer<typeof bookingExecutionInputSchema>): Promise<EventBooking | null> {
    const parsed = bookingExecutionInputSchema.safeParse(input);
    if (!parsed.success) return null;
    return this.#withExecutionRow(identity, id, 'owner', async (client, row, booking, now) => {
      const slot = bookingSlot(booking);
      const start = Date.parse(slot.start);
      const end = Date.parse(slot.end);
      const { expectedSlot, prepDue, deliveryDue, venueAccess } = parsed.data;
      const preparation = Date.parse(prepDue);
      const delivery = Date.parse(deliveryDue);
      if (executionBlocked(booking) || !sameSlot(slot, expectedSlot) || start <= now
        || preparation <= now || preparation > start || delivery < end || delivery > end + 30 * dayMs) return null;
      const execution = booking.execution ?? {};
      const previous = execution.proposal;
      const liveDraft = previous && !previous.invalidated && Date.parse(previous.expiresAt) > now
        && (previous.state === 'draft' || previous.state === 'shared');
      if (liveDraft) return sameExecutionPlan(previous, parsed.data) ? this.#booking(row, booking) : null;
      const active = execution.active;
      // Replaying the same agreed terms leaves its reminder choices intact.
      if (active && sameExecutionPlan(active, parsed.data)) {
        return previous ? this.#write(client, row, { ...booking, execution: { active } }) : this.#booking(row, booking);
      }
      const expiresAt = new Date(Math.min(preparation, now + dayMs)).toISOString();
      const proposal: StoredExecutionPlan = { id: randomUUID(), slot, prepDue, deliveryDue, venueAccess, expiresAt, state: 'draft' };
      return this.#write(client, row, { ...booking, execution: { ...execution, proposal } }, { changeDeadline: expiresAt });
    });
  }

  async decideExecution(identity: EventBookingIdentity, id: string, planId: string,
    action: 'share' | 'withdraw' | 'accept' | 'decline'): Promise<EventBooking | null> {
    if (!idSchema.safeParse(planId).success || !['share', 'withdraw', 'accept', 'decline'].includes(action)) return null;
    const role = action === 'share' || action === 'withdraw' ? 'owner' : 'supplier';
    return this.#withExecutionRow(identity, id, role, async (client, row, booking, now) => {
      const execution = booking.execution;
      const proposal = execution?.proposal;
      const active = execution?.active;
      if (active?.id === planId && action === 'accept') return this.#booking(row, booking);
      if (proposal?.id !== planId) return null;
      if ((action === 'withdraw' && proposal.state === 'withdrawn') || (action === 'decline' && proposal.state === 'declined')) {
        return this.#booking(row, booking);
      }
      if (action === 'withdraw' && (proposal.state === 'draft' || proposal.state === 'shared')) {
        return this.#write(client, row, { ...booking, execution: { active, proposal: { ...proposal, state: 'withdrawn' } } });
      }
      if (executionBlocked(booking) || !validExecutionSlot(booking, proposal) || Date.parse(proposal.expiresAt) <= now) return null;
      if (action === 'share' && proposal.state === 'shared') return this.#booking(row, booking);
      if (action === 'share' ? proposal.state !== 'draft' : proposal.state !== 'shared') return null;
      const update = action === 'accept' ? { active: { ...proposal, state: 'agreed' as const } }
        : { active, proposal: { ...proposal, state: action === 'share' ? 'shared' as const : 'declined' as const } };
      return this.#write(client, row, { ...booking, execution: update }, { changeDeadline: proposal.expiresAt });
    });
  }

  async setExecutionReminder(identity: EventBookingIdentity, id: string, planId: string, role: BookingExecutionRole,
    enabled: boolean): Promise<EventBooking | null> {
    if (!idSchema.safeParse(planId).success || !bookingExecutionRole.safeParse(role).success || typeof enabled !== 'boolean') return null;
    return this.#withExecutionRow(identity, id, role, async (client, row, booking, now) => {
      const active = booking.execution?.active;
      if (active?.id !== planId) return null;
      const previous = active.reminders?.[role];
      if (!enabled) {
        if (previous?.state === 'sending' && !previous.disabled) {
          return this.#storeExecutionReminder(client, row, booking, active, role, { ...previous, disabled: true });
        }
        if (previous?.state !== 'pending') return this.#booking(row, booking);
        return this.#storeExecutionReminder(client, row, booking, active, role, { state: 'off', scheduledAt: previous.scheduledAt });
      }
      if (!executionReminderAllowed(booking, active, role)) return null;
      if (previous?.state === 'pending' || (previous?.state === 'sending' && !previous.disabled)) return this.#booking(row, booking);
      if (previous && previous.state !== 'off') return null;
      const at = Date.parse(role === 'owner' ? active.prepDue : active.deliveryDue) - bookingExecutionReminderLeadMs;
      if (at <= now) return null;
      const scheduledAt = new Date(at).toISOString();
      return this.#storeExecutionReminder(client, row, booking, active, role, { state: 'pending', scheduledAt, nextAt: scheduledAt, attempts: 0 });
    });
  }

  async dueExecutionReminders(identity: EventBookingIdentity): Promise<BookingExecutionReminderTarget[]> {
    const { rows } = await this.pool.query<TimedBookingRow>(`
      SELECT *, COALESCE($2::timestamptz, statement_timestamp()) AS observed_at FROM event_bookings
      WHERE owner_subject_key = $1 AND execution_next_at <= COALESCE($2::timestamptz, statement_timestamp())
        AND retained_until > COALESCE($2::timestamptz, statement_timestamp()) AND state = 'confirmed' AND calendar_state = 'verified'
      ORDER BY execution_next_at, id LIMIT 24
    `, [this.#subject(identity), this.executionClock?.() ?? null]);
    return rows.flatMap((row) => {
      const booking = this.#open(row);
      const plan = booking.execution?.active;
      return plan ? bookingExecutionRoles.flatMap((role) => reminderWorkAt(booking, plan, role) <= row.observed_at.getTime()
        ? [{ bookingId: row.id, planId: plan.id, role }] : []) : [];
    });
  }

  async claimExecutionReminder(identity: EventBookingIdentity, id: string, planId: string, role: BookingExecutionRole):
    Promise<{ booking: EventBooking; token: string } | null> {
    if (!idSchema.safeParse(planId).success || !bookingExecutionRole.safeParse(role).success) return null;
    return this.#withExecutionRow(identity, id, 'owner', async (client, row, booking, now) => {
      const active = booking.execution?.active;
      const reminder = active?.reminders?.[role];
      if (active?.id !== planId || !reminder || reminderWorkAt(booking, active, role) > now) return null;
      if (reminder.state === 'sending') {
        // A crash may have occurred after Telegram accepted the send.
        await this.#storeExecutionReminder(client, row, booking, active, role, { state: 'uncertain', scheduledAt: reminder.scheduledAt });
        return null;
      }
      if (reminder.state !== 'pending') return null;
      if (reminderWindowEnd(reminder) <= now) {
        await this.#storeExecutionReminder(client, row, booking, active, role, { state: 'missed', scheduledAt: reminder.scheduledAt });
        return null;
      }
      const token = randomUUID();
      const claimed = await this.#storeExecutionReminder(client, row, booking, active, role, {
        state: 'sending', scheduledAt: reminder.scheduledAt, claimToken: token, claimedAt: new Date(now).toISOString(), attempts: reminder.attempts + 1,
      });
      return claimed ? { booking: claimed, token } : null;
    });
  }

  async verifyExecutionReminderClaim(identity: EventBookingIdentity, id: string, planId: string, role: BookingExecutionRole,
    token: string): Promise<EventBooking | null> {
    if (!idSchema.safeParse(id).success || !idSchema.safeParse(planId).success || !idSchema.safeParse(token).success
      || !bookingExecutionRole.safeParse(role).success) return null;
    const row = await this.#find(this.pool, this.#subject(identity), id, 'owner');
    if (row?.state !== 'confirmed' || row.calendar_state !== 'verified') return null;
    const booking = this.#open(row);
    const active = booking.execution?.active;
    const reminder = active?.reminders?.[role];
    const now = this.executionClock?.().getTime() ?? row.observed_at.getTime();
    if (active?.id !== planId || reminder?.state !== 'sending' || reminder.claimToken !== token || reminder.disabled
      || row.retained_until.getTime() <= now || reminderWindowEnd(reminder) <= now
      || Date.parse(reminder.claimedAt) + bookingExecutionReminderClaimMs <= now || !executionReminderAllowed(booking, active, role)) return null;
    return this.#booking(row, booking);
  }

  async finishExecutionReminder(identity: EventBookingIdentity, id: string, planId: string, role: BookingExecutionRole,
    token: string, outcome: BookingExecutionReminderOutcome): Promise<EventBooking | null> {
    if (!idSchema.safeParse(planId).success || !idSchema.safeParse(token).success || !bookingExecutionRole.safeParse(role).success
      || !['sent', 'failed', 'uncertain', 'retryable', 'withheld'].includes(outcome.state)) return null;
    return this.#withExecutionRow(identity, id, 'owner', async (client, row, booking, now) => {
      const active = booking.execution?.active;
      const reminder = active?.reminders?.[role];
      if (active?.id !== planId || reminder?.state !== 'sending' || reminder.claimToken !== token) return null;
      const { scheduledAt, attempts } = reminder;
      let next: StoredExecutionReminder;
      if (outcome.state === 'sent') {
        const messageId = outcome.messageId;
        if (typeof messageId !== 'number' || !Number.isSafeInteger(messageId) || messageId <= 0) return null;
        next = { state: 'sent', scheduledAt, messageId };
      } else if (outcome.state === 'withheld') {
        const window = reminderWindowEnd(reminder);
        const nextAt = new Date(Math.min(now + 30_000, window)).toISOString();
        next = reminder.disabled ? { state: 'off', scheduledAt } : now >= window ? { state: 'missed', scheduledAt }
          : { state: 'pending', scheduledAt, nextAt, attempts: attempts - 1 };
      } else if (outcome.state === 'retryable') {
        const retryAt = outcome.retryAt?.getTime();
        next = !reminder.disabled && attempts < 2 && retryAt !== undefined && retryAt > now && retryAt < reminderWindowEnd(reminder)
          ? { state: 'pending', scheduledAt, nextAt: new Date(retryAt).toISOString(), attempts } : { state: 'failed', scheduledAt };
      } else {
        next = { state: outcome.state, scheduledAt };
      }
      return this.#storeExecutionReminder(client, row, booking, active, role, next);
    });
  }

  async issueAlertSettings(owner: EventBookingIdentity, id: string, enabled?: boolean): Promise<BookingIssueAlertSettings | null> {
    if (!idSchema.safeParse(id).success || (enabled !== undefined && typeof enabled !== 'boolean')) return null;
    return this.#withIssueRow<BookingIssueAlertSettings>(this.#subject(owner), id, 'owner', async (client, row, booking) => {
      const closed = booking.complete || booking.cancellation?.state === 'cancelled';
      if (enabled === true) {
        if (closed) return null;
        await client.query(`
          INSERT INTO event_booking_issue_alert_preferences AS preference (booking_id, consent_id, enabled)
          VALUES ($1, $2, true)
          ON CONFLICT (booking_id) DO UPDATE SET consent_id = EXCLUDED.consent_id, enabled = true
          WHERE NOT preference.enabled
        `, [row.id, randomUUID()]);
      } else if (enabled === false) {
        await this.#disableIssueAlerts(client, row.id);
      }
      const { rows: [settings] } = await client.query<{ enabled: boolean; latest: BookingIssueAlertSettings['latest'] | null }>(`
        SELECT EXISTS (
          SELECT 1 FROM event_booking_issue_alert_preferences WHERE booking_id = $1 AND enabled
        ) AS enabled, (
          SELECT CASE
            WHEN state = 'sending' AND updated_at <= statement_timestamp() - interval '2 minutes' THEN 'uncertain'
            WHEN state IN ('pending', 'retryable') AND queued_at <= statement_timestamp() - interval '24 hours' THEN 'expired'
            ELSE state
          END
          FROM event_booking_issue_alerts WHERE booking_id = $1
          ORDER BY queued_at DESC, issue_id DESC LIMIT 1
        ) AS latest
      `, [row.id]);
      const { enabled: active, latest } = settings!;
      return { enabled: !closed && active, ...(latest ? { latest } : {}) };
    });
  }

  async reportIssue(identity: EventBookingIdentity, id: string, role: BookingExecutionRole, text: string,
    sourceEventId: string): Promise<ReportBookingIssueResult | null> {
    const note = issueSchema.safeParse(text);
    const source = issueSourceEvent.safeParse(sourceEventId);
    if (!note.success || !source.success || !idSchema.safeParse(id).success || !bookingExecutionRole.safeParse(role).success) return null;
    const subject = this.#subject(identity);
    return this.#withIssueRow<ReportBookingIssueResult>(subject, id, role, async (client, row, booking, now) => {
      const issueId = this.#issueId('report', row.id, subject, role, source.data);
      const issues = booking.issues ?? [];
      const earlier = issues.find((issue) => issue.id === issueId);
      if (earlier) return { kind: 'saved', issue: earlier };
      if (booking.complete || booking.cancellation?.state === 'cancelled') return null;
      if (issues.length >= maxBookingIssueHistory || openBookingIssueCount(booking) >= maxOpenBookingIssues) return { kind: 'limit' };
      const issue: BookingIssue = { id: issueId, text: note.data, reportedBy: role, reportedAt: now };
      if (!await this.#write(client, row, { ...booking, issues: [...issues, issue] })) return null;
      if (role === 'supplier') await client.query(`
        INSERT INTO event_booking_issue_alerts (booking_id, issue_id, consent_id)
        SELECT booking_id, $2, consent_id FROM event_booking_issue_alert_preferences
        WHERE booking_id = $1 AND enabled
      `, [row.id, issue.id]);
      return { kind: 'saved', issue };
    });
  }

  async resolveIssue(identity: EventBookingIdentity, id: string, issueId: string): Promise<'resolved' | 'already-resolved' | null> {
    if (!idSchema.safeParse(id).success || !idSchema.safeParse(issueId).success) return null;
    const target = issueId.toLowerCase();
    return this.#withIssueRow<'resolved' | 'already-resolved'>(this.#subject(identity), id, 'owner', async (client, row, booking, now) => {
      const issues = booking.issues ?? [];
      const issue = issues.find((entry) => entry.id === target);
      if (!issue) return null;
      if (issue.resolvedAt) return 'already-resolved';
      const next = issues.map((entry) => entry.id === target ? { ...entry, resolvedAt: now } : entry);
      if (!await this.#write(client, row, { ...booking, issues: next })) return null;
      await this.#suppressIssueAlerts(client, row.id, target);
      return 'resolved';
    });
  }

  async progress(identity: EventBookingIdentity, id: string, step: 'ready' | 'delivered' | 'complete',
    text?: string): Promise<EventBooking | null> {
    if (!idSchema.safeParse(id).success || !['ready', 'delivered', 'complete'].includes(step)) return null;
    if (text !== undefined && (step !== 'delivered' || !bookingDeliveryReferenceSchema.safeParse(text).success)) return null;
    const role = step === 'delivered' ? 'supplier' : 'owner';
    return this.#transaction(async (client) => {
      const row = await this.#find(client, this.#subject(identity), id, role, true);
      if (!row || row.state !== 'confirmed') return null;
      const payload = this.#open(row);
      if ((payload.cancellation && cancellationAgreed(payload.cancellation)) || (payload.reschedule && rescheduleAgreed(payload.reschedule))) return null;
      if (step === 'complete' && (!payload.ready || !payload.delivered || openBookingIssueCount(payload))) return null;
      if (step === 'delivered' && payload.delivered && text !== undefined && text !== payload.delivery?.reference) return null;
      if (payload[step]) return this.#booking(row, payload);
      if (step === 'ready') return this.#write(client, row, { ...payload, ready: true });
      const { rows: [clock] } = await client.query<{ recorded_at: Date }>('SELECT clock_timestamp() AS recorded_at');
      const recordedAt = clock!.recorded_at.toISOString();
      if (step === 'delivered') {
        const delivery = { reportedAt: recordedAt, ...(text === undefined ? {} : { reference: text }) };
        return this.#write(client, row, { ...payload, delivered: true, delivery });
      }
      const plan = payload.execution?.active;
      const receipt = { acknowledgedAt: recordedAt,
        ...(plan?.state === 'agreed' && validExecutionSlot(payload, plan) ? { deliveryDue: plan.deliveryDue } : {}) };
      return this.#write(client, row, { ...payload, complete: true, receipt });
    });
  }

  async purge(): Promise<void> {
    await this.pool.query('DELETE FROM event_bookings WHERE retained_until <= statement_timestamp()');
  }

  async #withIssueRow<T>(subject: string, id: string, role: Principal,
    operation: (client: PoolClient, row: TimedBookingRow, booking: Payload, now: string) => Promise<T | null>): Promise<T | null> {
    return this.#transaction(async (client) => {
      const row = await this.#find(client, subject, id, role, true);
      if (row?.state !== 'confirmed') return null;
      const { rows: [clock] } = await client.query<{ observed_at: Date }>('SELECT clock_timestamp() AS observed_at');
      const now = clock!.observed_at;
      if (row.retained_until <= now) return null;
      return operation(client, row, this.#open(row), now.toISOString());
    });
  }

  async #suppressIssueAlerts(client: PoolClient, bookingId: string, issueId?: string): Promise<void> {
    await client.query(`
      UPDATE event_booking_issue_alerts SET state = 'suppressed', next_attempt_at = NULL, updated_at = statement_timestamp()
      WHERE booking_id = $1 AND ($2::uuid IS NULL OR issue_id = $2) AND state IN ('pending', 'retryable')
    `, [bookingId, issueId ?? null]);
  }

  async #disableIssueAlerts(client: PoolClient, bookingId: string): Promise<void> {
    await client.query(`
      UPDATE event_booking_issue_alert_preferences SET enabled = false, consent_id = $2 WHERE booking_id = $1 AND enabled
    `, [bookingId, randomUUID()]);
    await this.#suppressIssueAlerts(client, bookingId);
  }

  async #withExecutionRow<T>(identity: EventBookingIdentity, id: string, role: BookingExecutionRole,
    operation: (client: PoolClient, row: TimedBookingRow, booking: Payload, now: number) => Promise<T | null>): Promise<T | null> {
    if (!idSchema.safeParse(id).success) return null;
    return this.#transaction(async (client) => {
      const row = await this.#find(client, this.#subject(identity), id, role, true);
      if (row?.state !== 'confirmed' || row.calendar_state !== 'verified') return null;
      // Read the database clock after acquiring the row lock, so waiting cannot extend a deadline.
      const now = (this.executionClock?.() ?? (await client.query<{ observed_at: Date }>(
        'SELECT clock_timestamp() AS observed_at')).rows[0]!.observed_at).getTime();
      if (row.retained_until.getTime() <= now) return null;
      const booking = this.#open(row);
      return booking.calendar ? operation(client, row, booking, now) : null;
    });
  }

  async #storeExecutionReminder(client: PoolClient, row: BookingRow, booking: Payload, active: StoredExecutionPlan,
    role: BookingExecutionRole, reminder: StoredExecutionReminder): Promise<EventBooking | null> {
    return this.#write(client, row, { ...booking, execution: { ...booking.execution,
      active: replaceExecutionReminder(active, role, reminder) } });
  }

  async #mutateChange<K extends ChangeKind>(kind: K, identity: EventBookingIdentity, id: string, requestId: string, principal: 'owner' | 'supplier',
    update: (request: Change<K>, payload: Payload, now: number) =>
      { request: Change<K>; deadline?: string; currentSlot?: BookingSlot; retainThrough?: string; releaseCalendar?: true } | null,
  ): Promise<EventBooking | null> {
    if (!idSchema.safeParse(id).success || !idSchema.safeParse(requestId).success) return null;
    return this.#transaction(async (client) => {
      const row = await this.#find(client, this.#subject(identity), id, principal, true);
      if (row?.state !== 'confirmed' || row.calendar_state !== 'verified') return null;
      const payload = this.#open(row);
      const request = payload[kind];
      if (!payload.calendar || payload.complete || request?.id !== requestId) return null;
      const now = row.observed_at.getTime();
      const { cancellation, reschedule } = payload;
      if (kind === 'cancellation' && reschedule && (rescheduleAgreed(reschedule) || liveProposal(reschedule, now))) return null;
      if (kind === 'reschedule' && cancellation && (cancellationAgreed(cancellation) || liveProposal(cancellation, now))) return null;
      const next = update(request, payload, now);
      if (!next) return null;
      if (next.request === request && (!next.releaseCalendar || row.calendar_cancelled_at)) return this.#booking(row, payload);
      return this.#write(client, row, { ...payload, [kind]: next.request, ...(next.currentSlot ? { currentSlot: next.currentSlot } : {}) },
        { changeDeadline: next.deadline, retainThrough: next.retainThrough, releaseCalendar: next.releaseCalendar });
    });
  }

  async #briefVersion(client: PoolClient, owner: string, briefId: string, exclusive = false): Promise<number | undefined> {
    const { rows: [brief] } = await client.query<{ version: number }>(`
      SELECT version FROM event_sourcing_briefs WHERE id = $1 AND owner_subject_key = $2
        AND sealed_payload IS NOT NULL AND expires_at > statement_timestamp()
      ${exclusive ? 'FOR UPDATE' : 'FOR SHARE'}
    `, [briefId, owner]);
    return brief?.version;
  }

  async #liveGrant(client: PoolClient, row: TimedBookingRow): Promise<boolean> {
    if (row.expires_at <= row.observed_at) return false;
    const payload = this.#open(row);
    // The same lock order is used for creation and conversion, including brief updates that erase contacts and bookings.
    const current = await this.#briefVersion(client, row.owner_subject_key, row.brief_id);
    if (current !== payload.briefVersion) return false;
    const consent = await lockSupplierQuoteSource(client, this.#key, { contactId: payload.contactId,
      ownerSubjectKey: row.owner_subject_key, briefId: row.brief_id, recipientSubjectKey: row.recipient_subject_key });
    return consent?.replyRevision === (payload.replyRevision ?? 0);
  }

  async #find(db: Queryable, subject: string, id: string, principal: Principal, lock = false): Promise<TimedBookingRow | undefined> {
    const match = principal === 'owner' ? 'owner_subject_key = $1' : 'recipient_subject_key = $1';
    const { rows: [row] } = await db.query<TimedBookingRow>(`
      SELECT *, statement_timestamp() AS observed_at FROM event_bookings
      WHERE id = $2 AND ${match} AND retained_until > statement_timestamp() ${lock ? 'FOR UPDATE' : ''}
    `, [subject, id]);
    return row;
  }

  async #write(client: PoolClient, row: BookingRow, payload: Payload, options: {
    state?: EventBooking['state']; calendarState?: EventBooking['calendarState']; requireLive?: boolean;
    changeDeadline?: string; retainThrough?: string; releaseCalendar?: true;
  } = {}): Promise<EventBooking | null> {
    if (payload.execution) {
      const current = bookingSlot(payload);
      const invalidate = (plan?: StoredExecutionPlan): StoredExecutionPlan | undefined =>
        !plan || plan.invalidated || sameSlot(current, plan.slot) ? plan : { ...plan, invalidated: true };
      payload = { ...payload, execution: { active: invalidate(payload.execution.active), proposal: invalidate(payload.execution.proposal) } };
    }
    const plan = payload.execution?.active;
    const state = options.state ?? row.state;
    const calendarState = options.calendarState ?? row.calendar_state;
    const due = plan && state === 'confirmed' && calendarState === 'verified'
      ? Math.min(...bookingExecutionRoles.map((role) => reminderWorkAt(payload, plan, role))) : Infinity;
    const { rows: [saved] } = await client.query<BookingRow>(`
      UPDATE event_bookings SET state = $2, calendar_state = $3, sealed_payload = $4,
        calendar_claim_token = CASE WHEN $3 = 'verified' THEN NULL ELSE calendar_claim_token END,
        retained_until = GREATEST(retained_until, $7::timestamptz + interval '30 days'),
        calendar_cancelled_at = CASE WHEN $8::boolean THEN COALESCE(calendar_cancelled_at, statement_timestamp()) ELSE calendar_cancelled_at END,
        execution_next_at = $9::timestamptz
      WHERE id = $1 AND retained_until > statement_timestamp() AND (NOT $5::boolean OR expires_at > statement_timestamp())
        AND ($6::timestamptz IS NULL OR $6::timestamptz > statement_timestamp())
      RETURNING *
    `, [row.id, state, calendarState, this.#seal(row, payload), options.requireLive ?? false,
      options.changeDeadline ?? null, options.retainThrough ?? null, options.releaseCalendar ?? false,
      Number.isFinite(due) ? new Date(due) : null]);
    if (!saved) return null;
    if (options.releaseCalendar) await this.#disableIssueAlerts(client, row.id);
    return this.#booking(saved, payload);
  }

  #booking(row: BookingRow, payload = this.#open(row)): EventBooking {
    const { cancellation, reschedule, execution, issues, ...fields } = payload;
    const openIssue = issues?.find((issue) => !issue.resolvedAt);
    return { ...fields, ...(cancellation ? { cancellation: exposedChange(cancellation) } : {}),
      ...(reschedule ? { reschedule: exposedChange(reschedule) } : {}), id: row.id, state: row.state,
      ...(execution ? { execution: exposeExecution(execution) } : {}),
      ...(issues?.length ? { issues } : {}), ...(openIssue ? { issue: openIssue.text } : {}),
      ...(row.calendar_cancelled_at && cancellation?.state === 'cancelled' ? { calendarReleased: true } : {}),
      calendarState: row.calendar_state, expiresAt: row.expires_at };
  }

  #associated(row: Pick<BookingRow, 'id' | 'owner_subject_key' | 'recipient_subject_key' | 'brief_id'>): Buffer {
    return Buffer.from(JSON.stringify([row.id, row.owner_subject_key, row.recipient_subject_key, row.brief_id]));
  }

  #seal(row: Pick<BookingRow, 'id' | 'owner_subject_key' | 'recipient_subject_key' | 'brief_id'>, payload: Payload): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#sealKey, nonce).setAAD(this.#associated(row));
    const openIssue = payload.issues?.find((issue) => !issue.resolvedAt);
    // Preserve the old completion and dispatch guard for readers that only understand the single issue field.
    const stored = openIssue ? { ...payload, issue: openIssue.text } : payload;
    const value = Buffer.concat([cipher.update(JSON.stringify(stored), 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), value]);
  }

  #open(row: BookingRow): Payload {
    const envelope = row.sealed_payload;
    const cipher = createDecipheriv('aes-256-gcm', this.#sealKey, envelope.subarray(0, 12)).setAAD(this.#associated(row));
    cipher.setAuthTag(envelope.subarray(12, 28));
    const { issue, ...payload } = payloadSchema.parse(JSON.parse(Buffer.concat([cipher.update(envelope.subarray(28)), cipher.final()]).toString('utf8')));
    if (!issue || payload.issues) return payload;
    return { ...payload, issues: [{ id: this.#issueId('legacy', row.id, issue), text: issue }] };
  }

  #issueId(kind: 'legacy' | 'report', ...scope: string[]): string {
    const digest = createHmac('sha256', this.#issueKey).update(JSON.stringify([kind, ...scope])).digest().subarray(0, 16);
    // Use an application-defined UUID so the exact report can fit in a Telegram callback.
    digest[6] = (digest[6]! & 0x0f) | 0x80;
    digest[8] = (digest[8]! & 0x3f) | 0x80;
    const hex = digest.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  #subject(identity: EventBookingIdentity): string {
    const { accountId, senderId } = identitySchema.parse(identity);
    return privacySubject(this.#key, 'telegram', accountId, senderId);
  }

  async #transaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); }
      catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  }
}
