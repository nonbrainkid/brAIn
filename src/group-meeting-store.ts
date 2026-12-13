import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { calendarInviteAddressKey } from './google-api.js';
import { privacySubject } from './telegram-privacy.js';

const timestamp = z.iso.datetime({ offset: true });
const identitySchema = z.object({ accountId: z.string().min(1).max(128), senderId: z.string().regex(/^[1-9]\d{0,19}$/u) });
const tokenPattern = /^[A-Za-z0-9_-]{32}$/u;
const slotIndex = z.int().min(0).max(2);
const slotSchema = z.object({ start: timestamp, end: timestamp }).refine(({ start, end }) => Date.parse(start) < Date.parse(end));
const emailSchema = z.email().max(254);
const createSchema = z.object({
  title: z.string().trim().min(1).max(180),
  timezone: z.string().min(1).max(100).refine((timezone) => {
    try { new Intl.DateTimeFormat('en', { timeZone: timezone }); return true; }
    catch { return false; }
  }),
  calendarBinding: z.string().min(1).max(128),
  slots: z.array(slotSchema).min(1).max(3)
    .refine((slots) => new Set(slots.map(({ start }) => Date.parse(start))).size === slots.length),
  size: z.int().min(1).max(5),
  /** Google addresses the organizer gave and FreeBusy confirmed: invited with the guests, never given a link. */
  colleagues: z.array(emailSchema).max(5).optional(),
});
const pollSchema = createSchema.extend({ tokens: z.array(z.string().regex(tokenPattern)).min(1).max(5) })
  .refine(({ tokens, size }) => tokens.length === size && new Set(tokens).size === size);
const voteSchema = z.array(slotIndex).max(3).refine((indices) => new Set(indices).size === indices.length);
const bookingSchema = z.object({ id: z.string().min(1).max(1024), url: z.url({ protocol: /^https$/u }).max(2048).optional() });
const dateId = z.uuid();
const versionSchema = z.int().positive().max(2_147_483_647);
const inviteConsentSchema = z.object({ email: emailSchema.nullable(), changedAt: timestamp });
const invitationEtag = z.string().min(1).max(1024).regex(/^[\x21-\x7e]+$/u)
  .refine((value) => value !== '*' && !value.includes(','));
const invitationSchema = z.object({
  id: dateId, etag: invitationEtag, approvalVersion: versionSchema,
  stage: z.enum(['preview', 'dispatching', 'verified']), expiresAt: timestamp,
  recipients: z.array(emailSchema).min(1).max(5).refine((emails) => new Set(emails).size === emails.length),
});
const moveSchema = z.object({ kind: z.literal('move'), start: timestamp, end: timestamp })
  .refine(({ start, end }) => Date.parse(start) < Date.parse(end));
const calendarChangeSchema = z.union([moveSchema, z.object({ kind: z.literal('cancel') })]);
const calendarChangeAttemptSchema = z.object({
  id: dateId, etag: invitationEtag, approvalVersion: versionSchema,
  stage: z.enum(['preview', 'dispatching', 'verified']), expiresAt: timestamp,
  from: slotSchema, change: calendarChangeSchema,
});
const calendarChangeJournalSchema = z.object({
  current: z.union([slotSchema, z.object({ cancelled: z.literal(true) })]).optional(),
  attempt: calendarChangeAttemptSchema.optional(),
});
const dayMs = 86_400_000;
const retentionMs = 7 * dayMs;
const approvalMs = 15 * 60_000;

export type GroupMeetingIdentity = z.infer<typeof identitySchema>;
export type GroupMeetingCreate = z.infer<typeof createSchema> & { expiresAt: Date };
type StoredState = 'open' | 'cancelled' | 'booking' | 'booked';
type Booking = z.infer<typeof bookingSchema>;
type Slot = z.infer<typeof slotSchema>;
type CalendarChangeJournal = z.infer<typeof calendarChangeJournalSchema>;
export type GroupMeetingCalendarChange = z.infer<typeof calendarChangeSchema>;
export type GroupMeeting = GroupMeetingCreate & {
  id: string;
  tokens: string[];
  state: StoredState | 'expired';
  version: number;
  replied: number;
  availableBySlot: number[];
  selectedSlot?: number;
  booking?: Booking;
  calendarChange?: Pick<CalendarChangeJournal, 'current'> & {
    attempt?: Omit<z.infer<typeof calendarChangeAttemptSchema>, 'expiresAt'>;
  };
};
export type GroupMeetingGuestView = Pick<GroupMeeting, 'title' | 'timezone' | 'slots' | 'state' | 'selectedSlot'> & {
  choices?: number[];
  invitationStatus?: 'consented' | 'dispatching' | 'recorded' | 'closed';
  currentSlot?: Slot;
  calendarCancelled?: true;
  changePending?: true;
};
type Invitation = z.infer<typeof invitationSchema>;
export type GroupInvitationSnapshot = {
  proposal: GroupMeeting;
  recipients: string[];
  attempt?: Omit<Invitation, 'expiresAt'>;
};

type Queryable = Pick<Pool, 'query'>;
type PollRow = {
  id: string;
  owner_subject_key: string;
  sealed_payload: Buffer;
  expires_at: Date;
  retain_until: Date;
  observed_at: Date;
  state: StoredState;
  version: number;
  selected_slot: number | null;
  sealed_booking: Buffer | null;
  sealed_invitation?: Buffer | null;
  sealed_calendar_change?: Buffer | null;
};
type SeatEnvelope = { seat: number; subject: string; value: string };
type OwnerRow = PollRow & { votes: SeatEnvelope[] };
type InvitationRow = OwnerRow & { consents: SeatEnvelope[] };
type GuestRow = PollRow & {
  seat: number;
  participant_subject_key: string | null;
  voted_at: Date | null;
  sealed_vote: Buffer | null;
  sealed_invite_consent?: Buffer | null;
};

const ownerProjection = `poll.*, statement_timestamp() AS observed_at,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('seat', seat, 'subject', participant_subject_key,
    'value', encode(sealed_vote, 'hex')) ORDER BY seat)
    FROM group_meeting_guests WHERE meeting_id = poll.id AND sealed_vote IS NOT NULL), '[]'::jsonb) AS votes`;
const invitationProjection = `${ownerProjection},
  COALESCE((SELECT jsonb_agg(jsonb_build_object('seat', seat, 'subject', participant_subject_key,
    'value', encode(sealed_invite_consent, 'hex')) ORDER BY seat)
    FROM group_meeting_guests WHERE meeting_id = poll.id AND sealed_invite_consent IS NOT NULL), '[]'::jsonb) AS consents`;

function sameCalendarChange(first: GroupMeetingCalendarChange, second: GroupMeetingCalendarChange): boolean {
  return first.kind === 'cancel' ? second.kind === 'cancel'
    : second.kind === 'move' && Date.parse(first.start) === Date.parse(second.start) && Date.parse(first.end) === Date.parse(second.end);
}

export async function deleteGroupMeetings(db: Queryable, subjectKey: string): Promise<void> {
  await db.query(`
    DELETE FROM group_meetings AS poll WHERE owner_subject_key = $1 OR EXISTS (
      SELECT 1 FROM group_meeting_guests WHERE meeting_id = poll.id AND participant_subject_key = $1
    )
  `, [subjectKey]);
}

export class GroupMeetingStore {
  readonly #key: Buffer;
  readonly #sealKey: Buffer;
  readonly #lookupKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer) {
    if (key.length !== 32) throw new Error('Group meetings require a 32-byte encryption key');
    this.#key = Buffer.from(key);
    this.#sealKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn group meeting content v1', 32));
    this.#lookupKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn group meeting lookup v1', 32));
  }

  async prepare(identity: GroupMeetingIdentity, sourceEventId: string, input: GroupMeetingCreate,
    receivedAt: string): Promise<GroupMeeting | null> {
    const owner = this.#subject(identity);
    const source = this.#sourceKey(owner, sourceEventId);
    const poll = createSchema.parse(input);
    const expiresAt = new Date(Math.min(z.date().parse(input.expiresAt).getTime(), ...poll.slots.map(({ start }) => Date.parse(start))));
    const retainUntil = new Date(expiresAt.getTime() + retentionMs);
    return this.#transaction(async (client) => {
      if (!await this.#lockSubject(client, owner, receivedAt)) return null;
      const previous = await this.#bySource(client, owner, source);
      if (previous) return previous.retain_until > previous.observed_at ? this.#ownerView(previous) : null;

      const id = randomUUID();
      const tokens = Array.from({ length: poll.size }, () => randomBytes(24).toString('base64url'));
      const envelope = this.#seal(id, owner, 'poll', { ...poll, tokens });
      const inserted = await client.query(`
        INSERT INTO group_meetings (id, owner_subject_key, source_key, sealed_payload, expires_at, retain_until)
        SELECT $1, $2, $3, $4, $5::timestamptz, $6 WHERE $5::timestamptz > statement_timestamp()
      `, [id, owner, source, envelope, expiresAt, retainUntil]);
      if (!inserted.rowCount) return null;
      await client.query(`
        INSERT INTO group_meeting_guests (meeting_id, seat, token_hash)
        SELECT $1, ordinality - 1, token_hash FROM unnest($2::bytea[]) WITH ORDINALITY AS hashes(token_hash, ordinality)
      `, [id, tokens.map((token) => this.#tokenKey(identity.accountId, token))]);
      return { ...poll, id, tokens, expiresAt, state: 'open', version: 1, replied: 0, availableBySlot: poll.slots.map(() => 0) };
    });
  }

  async findByRequest(identity: GroupMeetingIdentity, sourceEventId: string): Promise<GroupMeeting | null> {
    const owner = this.#subject(identity);
    const row = await this.#bySource(this.pool, owner, this.#sourceKey(owner, sourceEventId));
    return row && row.retain_until > row.observed_at ? this.#ownerView(row) : null;
  }

  /** Ids that start with a short id from a tapped command, among this requester's own records only. At most `limit`. */
  async idsByPrefix(identity: GroupMeetingIdentity, prefix: string, limit = 7): Promise<string[]> {
    if (!/^[0-9a-f]{8,12}$/u.test(prefix)) return [];
    const { rows } = await this.pool.query<{ id: string }>(`
      SELECT id FROM group_meetings
      WHERE owner_subject_key = $1 AND retain_until > statement_timestamp() AND replace(id::text, '-', '') LIKE $2
      ORDER BY expires_at DESC, id LIMIT $3
    `, [this.#subject(identity), `${prefix}%`, limit]);
    return rows.map((row) => row.id);
  }

  async get(identity: GroupMeetingIdentity, id: string): Promise<GroupMeeting | null> {
    if (!dateId.safeParse(id).success) return null;
    const row = await this.#owned(this.pool, this.#subject(identity), id);
    return row ? this.#ownerView(row) : null;
  }

  async close(identity: GroupMeetingIdentity, id: string): Promise<GroupMeeting | null> {
    if (!dateId.safeParse(id).success) return null;
    const owner = this.#subject(identity);
    return this.#transaction(async (client) => {
      const result = await client.query(`
        UPDATE group_meetings SET state = 'cancelled', version = version + (state = 'open')::integer
        WHERE owner_subject_key = $1 AND id = $2 AND retain_until > statement_timestamp()
          AND (state = 'cancelled' OR (state = 'open' AND expires_at > statement_timestamp()))
      `, [owner, id]);
      if (!result.rowCount) return null;
      const row = await this.#owned(client, owner, id);
      return row ? this.#ownerView(row) : null;
    });
  }

  async view(identity: GroupMeetingIdentity, token: string): Promise<GroupMeetingGuestView | null> {
    if (!tokenPattern.test(token)) return null;
    const row = await this.#guest(this.pool, this.#subject(identity), this.#tokenKey(identity.accountId, token));
    return row ? this.#guestView(row) : null;
  }

  async vote(identity: GroupMeetingIdentity, token: string, choices: number[], receivedAt: string): Promise<GroupMeetingGuestView | null> {
    const parsed = voteSchema.safeParse(choices);
    if (!tokenPattern.test(token) || !parsed.success) return null;
    const ordered = parsed.data.toSorted((a, b) => a - b);
    const participant = this.#subject(identity);
    const tokenHash = this.#tokenKey(identity.accountId, token);
    return this.#transaction(async (client) => {
      if (!await this.#lockSubject(client, participant, receivedAt)) return null;
      const { rows: [link] } = await client.query<{ meeting_id: string }>(
        'SELECT meeting_id FROM group_meeting_guests WHERE token_hash = $1', [tokenHash]);
      if (!link || !await this.#lockPoll(client, link.meeting_id)) return null;
      const row = await this.#guest(client, participant, tokenHash);
      if (!row) return null;
      const view = this.#guestView(row);
      if (view.state !== 'open' || ordered.some((index) => index >= view.slots.length)) return null;
      const unchanged = view.choices?.length === ordered.length && view.choices.every((choice, i) => choice === ordered[i]);
      if (row.voted_at && row.voted_at.getTime() >= Date.parse(receivedAt)) return unchanged ? view : null;

      const envelope = unchanged ? row.sealed_vote : this.#seal(row.id, participant, `vote:${row.seat}`, ordered);
      const saved = await client.query(`
        UPDATE group_meeting_guests AS link SET participant_subject_key = $3, voted_at = $4, sealed_vote = $5
        FROM group_meetings AS poll WHERE link.meeting_id = poll.id AND poll.id = $1 AND link.seat = $2
          AND poll.state = 'open' AND poll.expires_at > statement_timestamp()
      `, [row.id, row.seat, participant, receivedAt, envelope]);
      if (!saved.rowCount) return null;
      if (!unchanged) await client.query('UPDATE group_meetings SET version = version + 1 WHERE id = $1', [row.id]);
      return { ...view, choices: ordered };
    });
  }

  async beginBooking(identity: GroupMeetingIdentity, id: string, index: number, expectedVersion: number,
    receivedAt: string): Promise<GroupMeeting | null> {
    if (!dateId.safeParse(id).success || !slotIndex.safeParse(index).success || !versionSchema.safeParse(expectedVersion).success) return null;
    const owner = this.#subject(identity);
    return this.#transaction(async (client) => {
      if (!await this.#lockSubject(client, owner, receivedAt) || !await this.#lockPoll(client, id, owner)) return null;
      const row = await this.#owned(client, owner, id);
      if (!row || row.state !== 'open' || row.version !== expectedVersion || row.expires_at <= row.observed_at) return null;
      const poll = this.#ownerView(row);
      const slot = poll.slots[index];
      if (!slot || poll.replied !== poll.size || poll.availableBySlot[index] !== poll.size) return null;
      const retainUntil = new Date(Date.parse(slot.end) + retentionMs);
      const claimed = await client.query(`
        UPDATE group_meetings SET state = 'booking', selected_slot = $2, version = version + 1,
          retain_until = GREATEST(retain_until, $3::timestamptz)
        WHERE id = $1 AND state = 'open' AND expires_at > statement_timestamp()
      `, [id, index, retainUntil]);
      return claimed.rowCount ? { ...poll, state: 'booking', selectedSlot: index, version: poll.version + 1 } : null;
    });
  }

  async finishBooking(identity: GroupMeetingIdentity, id: string, claimVersion: number, booking: Booking): Promise<GroupMeeting | null> {
    if (!dateId.safeParse(id).success || !versionSchema.safeParse(claimVersion).success) return null;
    const owner = this.#subject(identity);
    const reservation = bookingSchema.parse(booking);
    const envelope = this.#seal(id.toLowerCase(), owner, 'booking', reservation);
    return this.#transaction(async (client) => {
      const result = await client.query(`
        UPDATE group_meetings SET state = 'booked', sealed_booking = $4, version = version + 1
        WHERE owner_subject_key = $1 AND id = $2 AND version = $3 AND state = 'booking' AND retain_until > statement_timestamp()
      `, [owner, id, claimVersion, envelope]);
      const saved = await this.#owned(client, owner, id);
      if (!saved) return null;
      const resultView = this.#ownerView(saved);
      return result.rowCount || (resultView.state === 'booked' && resultView.version === claimVersion + 1
        && resultView.booking?.id === reservation.id) ? resultView : null;
    });
  }

  async resetBooking(identity: GroupMeetingIdentity, id: string, claimVersion: number): Promise<void> {
    if (!dateId.safeParse(id).success || !versionSchema.safeParse(claimVersion).success) return;
    await this.pool.query(`
      UPDATE group_meetings SET state = 'open', selected_slot = NULL, version = version + 1
      WHERE owner_subject_key = $1 AND id = $2 AND version = $3 AND state = 'booking'
    `, [this.#subject(identity), id, claimVersion]);
  }

  async readInvitation(identity: GroupMeetingIdentity, id: string): Promise<GroupInvitationSnapshot | null> {
    if (!dateId.safeParse(id).success) return null;
    const row = await this.#ownedInvitation(this.pool, this.#subject(identity), id);
    return row ? this.#invitationSnapshot(row) : null;
  }

  async setInvitationConsent(identity: GroupMeetingIdentity, token: string, email: string | null, receivedAt: string):
    Promise<'saved' | 'withdrawn' | 'locked' | 'duplicate' | 'unavailable'> {
    const address = emailSchema.nullable().safeParse(email?.trim() ?? null);
    if (!tokenPattern.test(token) || !address.success) return 'unavailable';
    const normalizedEmail = address.data?.replace(/@[^@]+$/u, (domain) => domain.toLowerCase()) ?? null;
    const participant = this.#subject(identity);
    const tokenHash = this.#tokenKey(identity.accountId, token);
    return this.#transaction(async (client) => {
      if (!await this.#lockSubject(client, participant, receivedAt)) return 'unavailable';
      const { rows: [link] } = await client.query<{ meeting_id: string }>(`
        SELECT meeting_id FROM group_meeting_guests WHERE token_hash = $1 AND participant_subject_key = $2
      `, [tokenHash, participant]);
      if (!link || !await this.#lockPoll(client, link.meeting_id)) return 'unavailable';
      const row = await this.#guest(client, participant, tokenHash);
      if (!row || row.state !== 'booked' || row.participant_subject_key !== participant || row.selected_slot === null) return 'unavailable';
      const attempt = this.#readInvitation(row);
      if (attempt && attempt.stage !== 'preview') return 'locked';
      const slot = this.#readPoll(row).slots[row.selected_slot];
      if (!slot || Date.parse(slot.start) <= row.observed_at.getTime() || Date.parse(receivedAt) < (row.voted_at?.getTime() ?? Infinity)) {
        return 'unavailable';
      }
      const previous = this.#readConsent(row.id, participant, row.seat, row.sealed_invite_consent);
      const unchanged = (previous?.email ?? null) === normalizedEmail;
      const outcome = normalizedEmail === null ? 'withdrawn' : 'saved';
      if (previous && Date.parse(previous.changedAt) >= Date.parse(receivedAt)) return unchanged ? outcome : 'unavailable';
      if (normalizedEmail !== null && !unchanged) {
        const key = calendarInviteAddressKey(normalizedEmail);
        const { rows: consents } = await client.query<{ seat: number; participant_subject_key: string; sealed_invite_consent: Buffer }>(`
          SELECT seat, participant_subject_key, sealed_invite_consent FROM group_meeting_guests
          WHERE meeting_id = $1 AND seat <> $2 AND sealed_invite_consent IS NOT NULL
        `, [row.id, row.seat]);
        if (consents.some((seat) => {
          const existing = this.#readConsent(row.id, seat.participant_subject_key, seat.seat, seat.sealed_invite_consent)?.email;
          return existing && calendarInviteAddressKey(existing) === key;
        })) {
          return 'duplicate';
        }
      }
      const envelope = this.#seal(row.id, participant, `invite-consent:${row.seat}`, { email: normalizedEmail, changedAt: receivedAt });
      const result = await client.query(`
        UPDATE group_meeting_guests SET sealed_invite_consent = $4
        WHERE meeting_id = $1 AND seat = $2 AND participant_subject_key = $3 AND $5::timestamptz > statement_timestamp()
      `, [row.id, row.seat, participant, envelope, slot.start]);
      if (!result.rowCount) return 'unavailable';
      if (!unchanged) await client.query('UPDATE group_meetings SET sealed_invitation = NULL, version = version + 1 WHERE id = $1', [row.id]);
      return outcome;
    });
  }

  async prepareInvitation(identity: GroupMeetingIdentity, id: string, expectedVersion: number, etag: string):
    Promise<GroupInvitationSnapshot | null> {
    if (!dateId.safeParse(id).success || !versionSchema.safeParse(expectedVersion).success || !invitationEtag.safeParse(etag).success) return null;
    const owner = this.#subject(identity);
    return this.#transaction(async (client) => {
      if (!await this.#lockPoll(client, id, owner)) return null;
      const row = await this.#ownedInvitation(client, owner, id);
      if (!row || row.version !== expectedVersion) return null;
      const snapshot = this.#invitationSnapshot(row);
      const prior = this.#readInvitation(row);
      if (prior && prior.stage !== 'preview') return snapshot;
      const start = snapshot.proposal.selectedSlot === undefined ? undefined : snapshot.proposal.slots[snapshot.proposal.selectedSlot]?.start;
      if (!start || Date.parse(start) <= row.observed_at.getTime() || !snapshot.recipients.length) return null;
      if (prior?.etag === etag && Date.parse(prior.expiresAt) > row.observed_at.getTime()) return snapshot;
      const expiresAt = new Date(Math.min(Date.parse(start), row.observed_at.getTime() + approvalMs)).toISOString();
      return this.#writeInvitation(client, row, { id: randomUUID(), etag, approvalVersion: row.version + 1,
        stage: 'preview', expiresAt, recipients: snapshot.recipients }, expiresAt);
    });
  }

  async claimInvitation(identity: GroupMeetingIdentity, id: string, approvalVersion: number, receivedAt: string):
    Promise<{ snapshot: GroupInvitationSnapshot; claimed: boolean } | null> {
    if (!dateId.safeParse(id).success || !versionSchema.safeParse(approvalVersion).success) return null;
    const owner = this.#subject(identity);
    return this.#transaction(async (client) => {
      if (!await this.#lockSubject(client, owner, receivedAt) || !await this.#lockPoll(client, id, owner)) return null;
      const row = await this.#ownedInvitation(client, owner, id);
      const attempt = row && this.#readInvitation(row);
      if (!row || !attempt || attempt.approvalVersion !== approvalVersion) return null;
      if (attempt.stage !== 'preview') return { snapshot: this.#invitationSnapshot(row), claimed: false };
      if (row.version !== approvalVersion || Date.parse(attempt.expiresAt) <= row.observed_at.getTime()) return null;
      const snapshot = await this.#writeInvitation(client, row, { ...attempt, stage: 'dispatching' }, attempt.expiresAt);
      return snapshot ? { snapshot, claimed: true } : null;
    });
  }

  async finishInvitation(identity: GroupMeetingIdentity, id: string, approvalVersion: number): Promise<GroupInvitationSnapshot | null> {
    if (!dateId.safeParse(id).success || !versionSchema.safeParse(approvalVersion).success) return null;
    const owner = this.#subject(identity);
    return this.#transaction(async (client) => {
      if (!await this.#lockPoll(client, id, owner)) return null;
      const row = await this.#ownedInvitation(client, owner, id);
      const attempt = row && this.#readInvitation(row);
      if (!row || !attempt || attempt.approvalVersion !== approvalVersion || attempt.stage === 'preview') return null;
      if (attempt.stage === 'verified') return this.#invitationSnapshot(row);
      return this.#writeInvitation(client, row, { ...attempt, stage: 'verified' });
    });
  }

  async resetInvitation(identity: GroupMeetingIdentity, id: string, approvalVersion: number): Promise<void> {
    if (!dateId.safeParse(id).success || !versionSchema.safeParse(approvalVersion).success) return;
    const owner = this.#subject(identity);
    await this.#transaction(async (client) => {
      if (!await this.#lockPoll(client, id, owner)) return;
      const row = await this.#ownedInvitation(client, owner, id);
      const attempt = row && this.#readInvitation(row);
      if (row && attempt?.approvalVersion === approvalVersion && attempt.stage === 'dispatching') await this.#writeInvitation(client, row, null);
    });
  }

  async prepareCalendarChange(identity: GroupMeetingIdentity, id: string, expectedVersion: number, etag: string,
    change: GroupMeetingCalendarChange): Promise<GroupInvitationSnapshot | null> {
    const proposed = calendarChangeSchema.safeParse(change);
    if (!dateId.safeParse(id).success || !versionSchema.safeParse(expectedVersion).success
      || !invitationEtag.safeParse(etag).success || !proposed.success) return null;
    return this.#transaction(async (client) => {
      const row = await this.#forCalendarChange(client, identity, id);
      if (!row) return null;
      const journal = this.#readCalendarChange(row);
      const prior = journal?.attempt;
      const current = journal?.current;
      if (prior?.stage === 'dispatching' || (current && 'cancelled' in current)) return null;
      const from = current ?? (row.selected_slot === null ? undefined : this.#readPoll(row).slots[row.selected_slot]);
      const now = row.observed_at.getTime();
      if (!from || Date.parse(from.start) <= now) return null;

      let deadline = Math.min(now + approvalMs, Date.parse(from.start));
      if (proposed.data.kind === 'move') {
        const start = Date.parse(proposed.data.start);
        if (start <= now || start > now + 16 * dayMs || start === Date.parse(from.start)
          || Date.parse(proposed.data.end) - start !== Date.parse(from.end) - Date.parse(from.start)) return null;
        deadline = Math.min(deadline, start);
      }

      if (prior?.stage === 'preview' && prior.etag === etag && prior.approvalVersion === row.version
        && Date.parse(prior.expiresAt) > now && sameCalendarChange(prior.change, proposed.data)
        && (expectedVersion === row.version || expectedVersion === row.version - 1)) return this.#invitationSnapshot(row);
      if (expectedVersion !== row.version) return null;
      const expiresAt = new Date(deadline).toISOString();
      return this.#writeCalendarChange(client, row, {
        ...journal, attempt: { id: randomUUID(), etag, approvalVersion: row.version + 1, stage: 'preview',
          expiresAt, from, change: proposed.data },
      }, row.retain_until, expiresAt);
    });
  }

  async claimCalendarChange(identity: GroupMeetingIdentity, id: string, approvalVersion: number, receivedAt: string):
    Promise<{ snapshot: GroupInvitationSnapshot; claimed: boolean } | null> {
    if (!dateId.safeParse(id).success || !versionSchema.safeParse(approvalVersion).success) return null;
    return this.#transaction(async (client) => {
      if (!await this.#lockSubject(client, this.#subject(identity), receivedAt)) return null;
      const row = await this.#forCalendarChange(client, identity, id);
      if (!row) return null;
      const journal = this.#readCalendarChange(row);
      const attempt = journal?.attempt;
      if (attempt?.approvalVersion !== approvalVersion) return null;
      if (attempt.stage !== 'preview') return { snapshot: this.#invitationSnapshot(row), claimed: false };
      if (row.version !== approvalVersion || Date.parse(attempt.expiresAt) <= row.observed_at.getTime()) return null;

      const latestEnd = Math.max(Date.parse(attempt.from.end), attempt.change.kind === 'move' ? Date.parse(attempt.change.end) : 0);
      const retainUntil = new Date(Math.max(row.retain_until.getTime(), latestEnd + retentionMs));
      const saved = await this.#writeCalendarChange(client, row, { ...journal, attempt: { ...attempt, stage: 'dispatching' } },
        retainUntil, attempt.expiresAt);
      return saved ? { snapshot: saved, claimed: true } : null;
    });
  }

  async finishCalendarChange(identity: GroupMeetingIdentity, id: string, approvalVersion: number): Promise<GroupInvitationSnapshot | null> {
    if (!dateId.safeParse(id).success || !versionSchema.safeParse(approvalVersion).success) return null;
    return this.#transaction(async (client) => {
      const row = await this.#forCalendarChange(client, identity, id);
      if (!row) return null;
      const attempt = this.#readCalendarChange(row)?.attempt;
      if (attempt?.approvalVersion !== approvalVersion || attempt.stage === 'preview') return null;
      if (attempt.stage === 'verified') return this.#invitationSnapshot(row);
      const { change } = attempt;
      const current = change.kind === 'move' ? { start: change.start, end: change.end } : { cancelled: true as const };
      return this.#writeCalendarChange(client, row, { current, attempt: { ...attempt, stage: 'verified' } }, row.retain_until);
    });
  }

  async resetCalendarChange(identity: GroupMeetingIdentity, id: string, approvalVersion: number): Promise<void> {
    if (!dateId.safeParse(id).success || !versionSchema.safeParse(approvalVersion).success) return;
    await this.#transaction(async (client) => {
      const row = await this.#forCalendarChange(client, identity, id);
      if (!row) return;
      const journal = this.#readCalendarChange(row);
      if (journal?.attempt?.approvalVersion !== approvalVersion || journal.attempt.stage !== 'dispatching') return;
      await this.#writeCalendarChange(client, row, journal.current ? { current: journal.current } : null, row.retain_until);
    });
  }

  async purge(): Promise<void> {
    await this.pool.query('DELETE FROM group_meetings WHERE retain_until <= statement_timestamp()');
  }

  async #bySource(db: Queryable, owner: string, source: Buffer): Promise<OwnerRow | undefined> {
    const { rows: [row] } = await db.query<OwnerRow>(`
      SELECT ${ownerProjection} FROM group_meetings AS poll WHERE owner_subject_key = $1 AND source_key = $2
    `, [owner, source]);
    return row;
  }

  async #owned(db: Queryable, owner: string, id: string): Promise<OwnerRow | undefined> {
    const { rows: [row] } = await db.query<OwnerRow>(`
      SELECT ${ownerProjection} FROM group_meetings AS poll
      WHERE owner_subject_key = $1 AND id = $2 AND retain_until > statement_timestamp()
    `, [owner, id]);
    return row;
  }

  async #ownedInvitation(db: Queryable, owner: string, id: string): Promise<InvitationRow | undefined> {
    const { rows: [row] } = await db.query<InvitationRow>(`
      SELECT ${invitationProjection} FROM group_meetings AS poll
      WHERE owner_subject_key = $1 AND id = $2 AND state = 'booked' AND retain_until > statement_timestamp()
    `, [owner, id]);
    return row;
  }

  async #writeInvitation(client: PoolClient, row: InvitationRow, attempt: Invitation | null, deadline?: string):
    Promise<GroupInvitationSnapshot | null> {
    const envelope = attempt && this.#seal(row.id, row.owner_subject_key, 'invitation', attempt);
    const written = await client.query(`
      UPDATE group_meetings SET sealed_invitation = $4, version = version + 1
      WHERE id = $1 AND owner_subject_key = $2 AND version = $3 AND state = 'booked'
        AND retain_until > statement_timestamp() AND ($5::timestamptz IS NULL OR $5::timestamptz > statement_timestamp())
    `, [row.id, row.owner_subject_key, row.version, envelope, deadline ?? null]);
    return written.rowCount ? this.#invitationSnapshot({ ...row, sealed_invitation: envelope, version: row.version + 1 }) : null;
  }

  async #forCalendarChange(client: PoolClient, identity: GroupMeetingIdentity, id: string): Promise<InvitationRow | undefined> {
    const owner = this.#subject(identity);
    if (!await this.#lockPoll(client, id, owner)) return;
    const row = await this.#ownedInvitation(client, owner, id);
    return row && this.#readInvitation(row)?.stage === 'verified' ? row : undefined;
  }

  async #writeCalendarChange(client: PoolClient, row: InvitationRow, journal: CalendarChangeJournal | null, retainUntil: Date,
    deadline?: string): Promise<GroupInvitationSnapshot | null> {
    const envelope = journal && this.#seal(row.id, row.owner_subject_key, 'calendar-change', journal);
    const written = await client.query(`
      UPDATE group_meetings SET sealed_calendar_change = $4, version = version + 1, retain_until = $5
      WHERE id = $1 AND owner_subject_key = $2 AND version = $3 AND state = 'booked'
        AND retain_until > statement_timestamp() AND ($6::timestamptz IS NULL OR $6::timestamptz > statement_timestamp())
    `, [row.id, row.owner_subject_key, row.version, envelope, retainUntil, deadline ?? null]);
    return written.rowCount ? this.#invitationSnapshot({ ...row, sealed_calendar_change: envelope,
      version: row.version + 1, retain_until: retainUntil }) : null;
  }

  async #guest(db: Queryable, participant: string, token: Buffer): Promise<GuestRow | undefined> {
    const { rows: [row] } = await db.query<GuestRow>(`
      SELECT poll.*, statement_timestamp() AS observed_at, link.*
      FROM group_meeting_guests AS link JOIN group_meetings AS poll ON poll.id = link.meeting_id
      WHERE link.token_hash = $1 AND poll.owner_subject_key <> $2 AND poll.retain_until > statement_timestamp()
        AND (link.participant_subject_key = $2 OR (
          link.participant_subject_key IS NULL AND poll.state = 'open' AND poll.expires_at > statement_timestamp()
          AND NOT EXISTS (SELECT 1 FROM group_meeting_guests WHERE meeting_id = poll.id AND participant_subject_key = $2)
        ))
    `, [token, participant]);
    return row;
  }

  #state(row: PollRow): GroupMeeting['state'] {
    return row.state === 'open' && row.expires_at <= row.observed_at ? 'expired' : row.state;
  }

  #ownerView(row: OwnerRow): GroupMeeting {
    const poll = this.#readPoll(row);
    const availableBySlot = poll.slots.map(() => 0);
    for (const { subject, seat, value } of row.votes) {
      for (const index of this.#readVote(row.id, subject, seat, Buffer.from(value, 'hex'))) {
        const count = availableBySlot[index];
        if (count === undefined) throw new Error('Stored vote refers to an unavailable group meeting slot');
        availableBySlot[index] = count + 1;
      }
    }
    const journal = this.#readCalendarChange(row);
    const calendarChange: GroupMeeting['calendarChange'] = journal && { current: journal.current };
    if (calendarChange && journal?.attempt) {
      const { expiresAt: _expiresAt, ...attempt } = journal.attempt;
      calendarChange.attempt = attempt;
    }
    return { ...poll, id: row.id, expiresAt: row.expires_at, state: this.#state(row), version: row.version,
      replied: row.votes.length, availableBySlot, ...(row.selected_slot === null ? {} : { selectedSlot: row.selected_slot }),
      ...(row.sealed_booking ? { booking: bookingSchema.parse(this.#unseal(row.id, row.owner_subject_key, 'booking', row.sealed_booking)) } : {}),
      ...(calendarChange ? { calendarChange } : {}) };
  }

  #guestView(row: GuestRow): GroupMeetingGuestView {
    const { title, timezone, slots } = this.#readPoll(row);
    const choices = row.participant_subject_key && row.sealed_vote
      ? this.#readVote(row.id, row.participant_subject_key, row.seat, row.sealed_vote) : undefined;
    const invitationStatus = this.#guestInvitationStatus(row);
    const journal = this.#readCalendarChange(row);
    const current = journal?.current;
    return { title, timezone, slots, state: this.#state(row), ...(choices ? { choices } : {}),
      ...(row.state === 'booked' && row.selected_slot !== null ? { selectedSlot: row.selected_slot } : {}),
      ...(invitationStatus ? { invitationStatus } : {}),
      ...(current ? 'cancelled' in current ? { calendarCancelled: true } : { currentSlot: current } : {}),
      ...(journal?.attempt?.stage === 'dispatching' ? { changePending: true } : {}) };
  }

  #guestInvitationStatus(row: GuestRow): GroupMeetingGuestView['invitationStatus'] {
    if (row.state !== 'booked' || !row.participant_subject_key) return;
    const consent = this.#readConsent(row.id, row.participant_subject_key, row.seat, row.sealed_invite_consent);
    const attempt = this.#readInvitation(row);
    if (attempt && attempt.stage !== 'preview') {
      if (!consent?.email || !attempt.recipients.includes(consent.email)) return 'closed';
      return attempt.stage === 'verified' ? 'recorded' : 'dispatching';
    }
    return consent?.email ? 'consented' : undefined;
  }

  #invitationSnapshot(row: InvitationRow): GroupInvitationSnapshot {
    const consented = row.consents.flatMap(({ subject, seat, value }) => {
      const email = this.#readConsent(row.id, subject, seat, Buffer.from(value, 'hex'))?.email;
      return email ? [email] : [];
    });
    const seen = new Set(consented.map(calendarInviteAddressKey));
    const recipients = [...consented, ...(this.#readPoll(row).colleagues ?? []).filter((email) => {
      const key = calendarInviteAddressKey(email);
      return !seen.has(key) && seen.add(key);
    })].slice(0, 5);
    const invitation = this.#readInvitation(row);
    if (!invitation) return { proposal: this.#ownerView(row), recipients };
    const { id, etag, approvalVersion, stage, recipients: approved } = invitation;
    return { proposal: this.#ownerView(row), recipients, attempt: { id, etag, approvalVersion, stage, recipients: approved } };
  }

  #readPoll(row: PollRow): z.infer<typeof pollSchema> {
    return pollSchema.parse(this.#unseal(row.id, row.owner_subject_key, 'poll', row.sealed_payload));
  }

  #readVote(id: string, subject: string, seat: number, envelope: Buffer): number[] {
    return voteSchema.parse(this.#unseal(id, subject, `vote:${seat}`, envelope));
  }

  #readConsent(id: string, subject: string, seat: number, envelope?: Buffer | null): z.infer<typeof inviteConsentSchema> | undefined {
    return envelope ? inviteConsentSchema.parse(this.#unseal(id, subject, `invite-consent:${seat}`, envelope)) : undefined;
  }

  #readInvitation(row: PollRow): Invitation | undefined {
    return row.sealed_invitation ? invitationSchema.parse(this.#unseal(row.id, row.owner_subject_key, 'invitation', row.sealed_invitation)) : undefined;
  }

  #readCalendarChange(row: PollRow): CalendarChangeJournal | undefined {
    return row.sealed_calendar_change
      ? calendarChangeJournalSchema.parse(this.#unseal(row.id, row.owner_subject_key, 'calendar-change', row.sealed_calendar_change)) : undefined;
  }

  #seal(id: string, subject: string, purpose: string, value: unknown): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#sealKey, nonce).setAAD(Buffer.from(JSON.stringify([id, subject, purpose])));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
  }

  #unseal(id: string, subject: string, purpose: string, envelope: Buffer): unknown {
    const decipher = createDecipheriv('aes-256-gcm', this.#sealKey, envelope.subarray(0, 12))
      .setAAD(Buffer.from(JSON.stringify([id, subject, purpose])));
    decipher.setAuthTag(envelope.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(envelope.subarray(28)), decipher.final()]).toString('utf8'));
  }

  #subject(identity: GroupMeetingIdentity): string {
    const { accountId, senderId } = identitySchema.parse(identity);
    return privacySubject(this.#key, 'telegram', accountId, senderId);
  }

  #sourceKey(owner: string, source: string): Buffer {
    return this.#lookup('source', owner, z.string().min(1).max(128).parse(source));
  }

  #tokenKey(accountId: string, token: string): Buffer { return this.#lookup('token', accountId, token); }

  #lookup(purpose: string, ...parts: string[]): Buffer {
    return createHmac('sha256', this.#lookupKey).update(JSON.stringify([purpose, ...parts])).digest();
  }

  async #lockSubject(client: PoolClient, subject: string, receivedAt: string): Promise<boolean> {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [subject]);
    const erased = await client.query('SELECT 1 FROM telegram_erased_subjects WHERE subject_key = $1 AND erased_at >= $2',
      [subject, timestamp.parse(receivedAt)]);
    return !erased.rowCount;
  }

  async #lockPoll(client: PoolClient, id: string, owner?: string): Promise<boolean> {
    const locked = await client.query(`SELECT id FROM group_meetings WHERE id = $1 AND ($2::text IS NULL OR owner_subject_key = $2) FOR UPDATE`,
      [id, owner ?? null]);
    return locked.rowCount === 1;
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
