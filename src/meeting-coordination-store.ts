import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { privacySubject } from './telegram-privacy.js';

const timestamp = z.iso.datetime({ offset: true });
const tokenPattern = /^[A-Za-z0-9_-]{32}$/u;
const slotSchema = z.object({ start: timestamp, end: timestamp }).refine(({ start, end }) => Date.parse(start) < Date.parse(end));
const inputSchema = z.object({
  title: z.string().trim().min(1).max(180),
  timezone: z.string().min(1).max(100).refine((timezone) => {
    try { new Intl.DateTimeFormat('en', { timeZone: timezone }); return true; }
    catch { return false; }
  }),
  calendarBinding: z.string().min(1).max(128),
  slots: z.array(slotSchema)
    .min(1).max(3).refine((slots) => new Set(slots.map(({ start }) => Date.parse(start))).size === slots.length),
});
const sealedProposalSchema = inputSchema.extend({ token: z.string().regex(tokenPattern) });
const bookingSchema = z.object({ id: z.string().min(1).max(1024), url: z.url({ protocol: /^https$/u }).max(2048).optional() });
const identitySchema = z.object({ accountId: z.string().min(1).max(128), senderId: z.string().regex(/^[1-9]\d{0,19}$/u) });
const invitationEmail = z.email().max(254);
const invitationEtag = z.string().min(1).max(1024).regex(/^[\x21-\x7e]+$/u)
  .refine((etag) => etag !== '*' && !etag.includes(','));
const proposalVersion = z.int().positive();
const approvalLifetimeMs = 15 * 60_000;
const dayMs = 24 * 60 * 60_000;
const invitationAttemptSchema = z.object({
  id: z.uuid(), etag: invitationEtag, approvalVersion: proposalVersion,
  stage: z.enum(['preview', 'dispatching', 'verified']), expiresAt: timestamp,
});
const invitationSchema = z.object({
  email: invitationEmail.nullable(), consentAt: timestamp, attempt: invitationAttemptSchema.optional(),
});
const meetingChangeSchema = z.union([slotSchema.safeExtend({ kind: z.literal('move') }), z.object({ kind: z.literal('cancel') })]);
const meetingChangeAttemptSchema = invitationAttemptSchema.extend({ change: meetingChangeSchema, from: slotSchema });
const meetingChangeJournalSchema = z.object({
  current: z.union([slotSchema, z.object({ cancelled: z.literal(true) })]).optional(),
  attempt: meetingChangeAttemptSchema.optional(),
});

export type MeetingCoordinationIdentity = z.infer<typeof identitySchema>;
export type MeetingCoordinationCreate = z.infer<typeof inputSchema> & { expiresAt: Date };
type InvitationRecord = z.infer<typeof invitationSchema>;
export type MeetingInvitation = { email: string; attempt?: Omit<z.infer<typeof invitationAttemptSchema>, 'expiresAt'> };
export type MeetingChange = z.infer<typeof meetingChangeSchema>;
type MeetingChangeRecord = z.infer<typeof meetingChangeJournalSchema>;
export type MeetingChangeJournal = Pick<MeetingChangeRecord, 'current'> & {
  attempt?: Omit<z.infer<typeof meetingChangeAttemptSchema>, 'expiresAt'>;
};
type StoredState = 'open' | 'answered' | 'cancelled' | 'booking' | 'booked';
export type MeetingProposal = MeetingCoordinationCreate & {
  id: string;
  token: string;
  state: StoredState | 'expired';
  version: number;
  selectedSlot?: number | null;
  booking?: z.infer<typeof bookingSchema>;
  invitation?: MeetingInvitation;
  meetingChange?: MeetingChangeJournal;
};
export type MeetingGuestView = Pick<MeetingProposal, 'title' | 'timezone' | 'slots' | 'expiresAt' | 'selectedSlot'>
  & { state: 'open' | 'answered' };
export type MeetingGuestStatus = Pick<MeetingProposal, 'title' | 'timezone'> & {
  state: 'proposal-cancelled' | 'proposal-expired' | 'reservation-pending' | 'reserved' | 'invitation-pending'
    | 'invitation-recorded' | 'change-pending' | 'moved' | 'meeting-cancelled';
  slot?: z.infer<typeof slotSchema>;
};

interface ProposalRow {
  id: string;
  owner_subject_key: string;
  participant_subject_key: string | null;
  sealed_payload: Buffer;
  state: StoredState;
  version: number;
  expires_at: Date;
  selected_slot: number | null;
  sealed_booking: Buffer | null;
  sealed_invitation?: Buffer | null;
  sealed_meeting_change?: Buffer | null;
  meeting_change_retain_until?: Date | null;
  expired?: boolean;
}

type TimedProposalRow = ProposalRow & { observed_at: Date };
type Queryable = Pick<Pool, 'query'>;

function retainedThrough(instant: number): Date {
  return new Date((Math.ceil(instant / dayMs) + 7) * dayMs);
}

function sameChange(a: MeetingChange, b: MeetingChange): boolean {
  return a.kind === 'cancel' ? b.kind === 'cancel'
    : b.kind === 'move' && Date.parse(a.start) === Date.parse(b.start) && Date.parse(a.end) === Date.parse(b.end);
}

export async function deleteMeetingCoordination(db: Queryable, subjectKey: string): Promise<void> {
  await db.query('DELETE FROM meeting_coordination WHERE owner_subject_key = $1 OR participant_subject_key = $1', [subjectKey]);
}

export class MeetingCoordinationStore {
  readonly #key: Buffer;
  readonly #sealKey: Buffer;
  readonly #indexKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer) {
    if (key.length !== 32) throw new Error('Meeting coordination requires a 32-byte encryption key');
    this.#key = Buffer.from(key);
    this.#sealKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn meeting coordination content v1', 32));
    this.#indexKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn meeting coordination lookup v1', 32));
  }

  async prepare(identity: MeetingCoordinationIdentity, sourceEventId: string, input: MeetingCoordinationCreate, receivedAt: string): Promise<MeetingProposal | null> {
    const owner = this.#subject(identity);
    const source = this.#lookup('source', owner, z.string().min(1).max(128).parse(sourceEventId));
    const time = timestamp.parse(receivedAt);
    const proposal = inputSchema.parse(input);
    const expiry = new Date(Math.min(z.date().parse(input.expiresAt).getTime(), ...proposal.slots.map(({ start }) => Date.parse(start))));
    return this.#transaction(async (client) => {
      if (!await this.#lockSubject(client, owner, time)) return null;
      const previous = await this.#proposalForSource(client, owner, source);
      if (previous) return previous;

      const id = randomUUID();
      const token = randomBytes(24).toString('base64url');
      const payload = this.#seal(id, owner, 'proposal', { ...proposal, token });
      const { rows: [saved] } = await client.query<ProposalRow>(`
        INSERT INTO meeting_coordination (id, owner_subject_key, source_key, token_hash, sealed_payload, expires_at)
        SELECT $1, $2, $3, $4, $5, $6::timestamptz WHERE $6::timestamptz > statement_timestamp()
        RETURNING *
      `, [id, owner, source, this.#token(identity.accountId, token), payload, expiry]);
      return saved ? this.#read(saved) : null;
    });
  }

  async findByRequest(identity: MeetingCoordinationIdentity, sourceEventId: string): Promise<MeetingProposal | null> {
    const owner = this.#subject(identity);
    const source = this.#lookup('source', owner, z.string().min(1).max(128).parse(sourceEventId));
    return this.#proposalForSource(this.pool, owner, source);
  }

  /** Ids that start with a short id from a tapped command, among this requester's own records only. At most `limit`. */
  async idsByPrefix(identity: MeetingCoordinationIdentity, prefix: string, limit = 7): Promise<string[]> {
    if (!/^[0-9a-f]{8,12}$/u.test(prefix)) return [];
    const { rows } = await this.pool.query<{ id: string }>(`
      SELECT id FROM meeting_coordination
      WHERE owner_subject_key = $1 AND replace(id::text, '-', '') LIKE $2
      ORDER BY expires_at DESC, id LIMIT $3
    `, [this.#subject(identity), `${prefix}%`, limit]);
    return rows.map((row) => row.id);
  }

  async get(identity: MeetingCoordinationIdentity, id: string): Promise<MeetingProposal | null> {
    if (!z.uuid().safeParse(id).success) return null;
    const { rows: [row] } = await this.pool.query<ProposalRow>(`
      SELECT *, expires_at <= statement_timestamp() AS expired FROM meeting_coordination
      WHERE owner_subject_key = $1 AND id = $2
    `, [this.#subject(identity), id]);
    return row ? this.#read(row) : null;
  }

  async cancel(identity: MeetingCoordinationIdentity, id: string): Promise<MeetingProposal | null> {
    if (!z.uuid().safeParse(id).success) return null;
    const { rows: [row] } = await this.pool.query<ProposalRow>(`
      UPDATE meeting_coordination SET state = 'cancelled', version = version + (state <> 'cancelled')::int
      WHERE owner_subject_key = $1 AND id = $2 AND state IN ('open', 'answered', 'cancelled')
        AND expires_at > statement_timestamp()
      RETURNING *
    `, [this.#subject(identity), id]);
    return row ? this.#read(row) : null;
  }

  async view(identity: MeetingCoordinationIdentity, token: string): Promise<MeetingGuestView | null> {
    if (!tokenPattern.test(token)) return null;
    const row = await this.#forGuest(this.pool, this.#subject(identity), this.#token(identity.accountId, token));
    return row ? this.#guestView(row) : null;
  }

  async guestStatus(identity: MeetingCoordinationIdentity, token: string): Promise<MeetingGuestStatus | null> {
    if (!tokenPattern.test(token)) return null;
    const { rows: [row] } = await this.pool.query<ProposalRow>(`
      SELECT id, owner_subject_key, participant_subject_key, sealed_payload, state, selected_slot,
        sealed_invitation, sealed_meeting_change FROM meeting_coordination
      WHERE token_hash = $1 AND participant_subject_key = $2 AND owner_subject_key <> $2
        AND (state IN ('cancelled', 'booking', 'booked')
          OR (state = 'answered' AND expires_at <= statement_timestamp()))
        AND (expires_at > statement_timestamp() - interval '7 days'
          OR meeting_change_retain_until > statement_timestamp())
    `, [this.#token(identity.accountId, token), this.#subject(identity)]);
    if (!row) return null;

    const { title, timezone, slots } = this.#readPayload(row);
    const details = { title, timezone };
    if (row.state === 'cancelled') return { ...details, state: 'proposal-cancelled' };
    if (row.state === 'answered') return { ...details, state: 'proposal-expired' };
    if (row.state === 'booking') return { ...details, state: 'reservation-pending' };

    const change = this.#readMeetingChange(row);
    const current = change?.current;
    if (current && 'cancelled' in current) return { ...details, state: 'meeting-cancelled' };
    const slot = current ?? (row.selected_slot === null ? undefined : slots[row.selected_slot]);
    if (!slot) return null;
    if (change?.attempt?.stage === 'dispatching') return { ...details, slot, state: 'change-pending' };
    if (current) return { ...details, slot, state: 'moved' };
    const invitation = this.#readInvitation(row)?.attempt?.stage;
    if (invitation === 'dispatching') return { ...details, slot, state: 'invitation-pending' };
    if (invitation === 'verified') return { ...details, slot, state: 'invitation-recorded' };
    return { ...details, slot, state: 'reserved' };
  }

  async vote(identity: MeetingCoordinationIdentity, token: string, slotIndex: number | null, receivedAt: string): Promise<MeetingGuestView | null> {
    if (!tokenPattern.test(token) || (slotIndex !== null && (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex > 2))) return null;
    const participant = this.#subject(identity);
    const time = timestamp.parse(receivedAt);
    return this.#transaction(async (client) => {
      if (!await this.#lockSubject(client, participant, time)) return null;
      const row = await this.#forGuest(client, participant, this.#token(identity.accountId, token), true);
      if (!row) return null;
      const view = this.#guestView(row);
      if (row.state === 'answered') return row.selected_slot === slotIndex ? view : null;
      if (slotIndex !== null && slotIndex >= view.slots.length) return null;
      const { rows: [saved] } = await client.query<ProposalRow>(`
        UPDATE meeting_coordination SET participant_subject_key = $2, selected_slot = $3, state = 'answered', version = version + 1
        WHERE id = $1 AND state = 'open' AND expires_at > statement_timestamp()
        RETURNING *
      `, [row.id, participant, slotIndex]);
      return saved ? this.#guestView(saved) : null;
    });
  }

  async beginBooking(identity: MeetingCoordinationIdentity, id: string): Promise<{ proposal: MeetingProposal; claimed: boolean } | null> {
    if (!z.uuid().safeParse(id).success) return null;
    const { rows: [row] } = await this.pool.query<ProposalRow>(`
      UPDATE meeting_coordination SET state = 'booking', version = version + 1
      WHERE owner_subject_key = $1 AND id = $2 AND state = 'answered' AND selected_slot IS NOT NULL
        AND expires_at > statement_timestamp()
      RETURNING *
    `, [this.#subject(identity), id]);
    if (row) return { proposal: this.#read(row), claimed: true };
    const proposal = await this.get(identity, id);
    return proposal?.state === 'booking' || proposal?.state === 'booked' ? { proposal, claimed: false } : null;
  }

  async finishBooking(identity: MeetingCoordinationIdentity, id: string, event: z.infer<typeof bookingSchema>): Promise<MeetingProposal | null> {
    if (!z.uuid().safeParse(id).success) return null;
    const owner = this.#subject(identity);
    const booking = bookingSchema.parse(event);
    const { rows: [row] } = await this.pool.query<ProposalRow>(`
      UPDATE meeting_coordination SET state = 'booked', sealed_booking = $3, version = version + 1
      WHERE owner_subject_key = $1 AND id = $2 AND state = 'booking'
      RETURNING *
    `, [owner, id, this.#seal(id.toLowerCase(), owner, 'booking', booking)]);
    if (row) return this.#read(row);
    const previous = await this.get(identity, id);
    return previous?.booking?.id === booking.id ? previous : null;
  }

  async resetBooking(identity: MeetingCoordinationIdentity, id: string): Promise<void> {
    if (!z.uuid().safeParse(id).success) return;
    await this.pool.query(`
      UPDATE meeting_coordination SET state = 'answered', version = version + 1
      WHERE owner_subject_key = $1 AND id = $2 AND state = 'booking'
    `, [this.#subject(identity), id]);
  }

  async setInvitationAddress(identity: MeetingCoordinationIdentity, token: string, email: string | null, receivedAt: string):
    Promise<'saved' | 'withdrawn' | 'unavailable' | 'locked'> {
    if (!tokenPattern.test(token) || !invitationEmail.nullable().safeParse(email).success) return 'unavailable';
    const guest = this.#subject(identity);
    const time = timestamp.parse(receivedAt);
    return this.#transaction(async (client) => {
      if (!await this.#lockSubject(client, guest, time)) return 'unavailable';
      const { rows: [row] } = await client.query<ProposalRow>(`
        SELECT * FROM meeting_coordination
        WHERE token_hash = $1 AND participant_subject_key = $2 AND owner_subject_key <> $2
          AND selected_slot IS NOT NULL AND state IN ('answered', 'booking', 'booked')
          AND expires_at > statement_timestamp()
        FOR UPDATE
      `, [this.#token(identity.accountId, token), guest]);
      if (!row) return 'unavailable';
      const previous = this.#readInvitation(row);
      if (previous?.attempt && previous.attempt.stage !== 'preview') return 'locked';
      if (previous?.email === null) return email === null ? 'withdrawn' : 'unavailable';
      if (previous && Date.parse(time) < Date.parse(previous.consentAt)) return 'unavailable';
      if (previous?.email === email) return 'saved';
      const saved = await this.#writeInvitation(client, row, { email, consentAt: time }, { active: true });
      return saved ? (email === null ? 'withdrawn' : 'saved') : 'unavailable';
    });
  }

  async prepareInvitation(identity: MeetingCoordinationIdentity, id: string, expectedVersion: number, etag: string): Promise<MeetingProposal | null> {
    if (!proposalVersion.safeParse(expectedVersion).success || !invitationEtag.safeParse(etag).success) return null;
    return this.#transaction(async (client) => {
      const row = await this.#bookedInvitation(client, identity, id);
      if (!row || row.expires_at <= row.observed_at) return null;
      const invitation = this.#readInvitation(row);
      if (!invitation?.email) return null;
      const previous = invitation.attempt;
      if (previous && previous.stage !== 'preview') return null;
      if (previous?.etag === etag && row.version === previous.approvalVersion
        && Date.parse(previous.expiresAt) > row.observed_at.getTime()
        && (expectedVersion === row.version || expectedVersion === row.version - 1)) return this.#read(row);
      if (expectedVersion !== row.version) return null;

      const expiresAt = new Date(Math.min(row.observed_at.getTime() + approvalLifetimeMs, row.expires_at.getTime())).toISOString();
      const attempt = { id: randomUUID(), etag, approvalVersion: row.version + 1, stage: 'preview' as const, expiresAt };
      const saved = await this.#writeInvitation(client, row, { ...invitation, attempt }, { active: true, deadline: expiresAt });
      return saved ? this.#read(saved) : null;
    });
  }

  async claimInvitation(identity: MeetingCoordinationIdentity, id: string, approvalVersion: number):
    Promise<{ proposal: MeetingProposal; claimed: boolean } | null> {
    return this.#transaction(async (client) => {
      const row = await this.#bookedInvitation(client, identity, id);
      if (!row) return null;
      const invitation = this.#readInvitation(row);
      const attempt = invitation?.attempt;
      if (!invitation?.email || !attempt || attempt.approvalVersion !== approvalVersion) return null;
      if (attempt.stage !== 'preview') return { proposal: this.#read(row), claimed: false };
      if (row.version !== approvalVersion || Date.parse(attempt.expiresAt) <= row.observed_at.getTime()) return null;
      const saved = await this.#writeInvitation(client, row, { ...invitation, attempt: { ...attempt, stage: 'dispatching' } },
        { active: true, deadline: attempt.expiresAt });
      return saved ? { proposal: this.#read(saved), claimed: true } : null;
    });
  }

  async finishInvitation(identity: MeetingCoordinationIdentity, id: string, approvalVersion: number): Promise<MeetingProposal | null> {
    return this.#transaction(async (client) => {
      const row = await this.#bookedInvitation(client, identity, id);
      if (!row) return null;
      const invitation = this.#readInvitation(row);
      const attempt = invitation?.attempt;
      if (!invitation?.email || !attempt || attempt.approvalVersion !== approvalVersion || attempt.stage === 'preview') return null;
      if (attempt.stage === 'verified') return this.#read(row);
      const slot = this.#selectedSlot(row);
      if (!slot) return null;
      const retainUntil = retainedThrough(Math.max(Date.parse(slot.end), row.observed_at.getTime()));
      const saved = await this.#writeInvitation(client, row, { ...invitation, attempt: { ...attempt, stage: 'verified' } }, { retainUntil });
      return saved ? this.#read(saved) : null;
    });
  }

  async resetInvitation(identity: MeetingCoordinationIdentity, id: string, approvalVersion: number): Promise<void> {
    await this.#transaction(async (client) => {
      const row = await this.#bookedInvitation(client, identity, id);
      if (!row) return;
      const invitation = this.#readInvitation(row);
      if (invitation?.attempt?.stage !== 'dispatching' || invitation.attempt.approvalVersion !== approvalVersion) return;
      await this.#writeInvitation(client, row, { email: invitation.email, consentAt: invitation.consentAt });
    });
  }

  async prepareMeetingChange(identity: MeetingCoordinationIdentity, id: string, expectedVersion: number, etag: string, change: MeetingChange):
    Promise<MeetingProposal | null> {
    const request = meetingChangeSchema.safeParse(change);
    if (!request.success || !proposalVersion.safeParse(expectedVersion).success || !invitationEtag.safeParse(etag).success) return null;
    return this.#transaction(async (client) => {
      const row = await this.#forMeetingChange(client, identity, id);
      if (!row) return null;
      const journal = this.#readMeetingChange(row);
      const current = journal?.current;
      if (current && 'cancelled' in current) return null;
      const from = current ?? this.#selectedSlot(row);
      if (!from) return null;
      const now = row.observed_at.getTime();
      const startsAt = Date.parse(from.start);
      if (startsAt <= now) return null;

      let deadline = Math.min(now + approvalLifetimeMs, startsAt);
      if (request.data.kind === 'move') {
        const targetStart = Date.parse(request.data.start);
        const duration = Date.parse(from.end) - startsAt;
        // The chat accepts dates up to 14 local days ahead, which may span a clock change.
        if (targetStart <= now || targetStart > now + 16 * dayMs || targetStart === startsAt
          || Date.parse(request.data.end) - targetStart !== duration) return null;
        deadline = Math.min(deadline, targetStart);
      }

      const previous = journal?.attempt;
      if (previous?.stage === 'dispatching') return null;
      if (previous?.stage === 'preview' && previous.etag === etag && sameChange(previous.change, request.data)
        && row.version === previous.approvalVersion && Date.parse(previous.expiresAt) > now
        && (expectedVersion === row.version || expectedVersion === row.version - 1)) return this.#read(row);
      if (expectedVersion !== row.version) return null;

      const expiresAt = new Date(deadline).toISOString();
      const attempt = { id: randomUUID(), etag, approvalVersion: row.version + 1, stage: 'preview' as const,
        change: request.data, from, expiresAt };
      const saved = await this.#writeMeetingChange(client, row, { ...journal, attempt }, row.meeting_change_retain_until, expiresAt);
      return saved ? this.#read(saved) : null;
    });
  }

  async claimMeetingChange(identity: MeetingCoordinationIdentity, id: string, approvalVersion: number):
    Promise<{ proposal: MeetingProposal; claimed: boolean } | null> {
    return this.#transaction(async (client) => {
      const row = await this.#forMeetingChange(client, identity, id);
      if (!row) return null;
      const journal = this.#readMeetingChange(row);
      const attempt = journal?.attempt;
      if (!attempt || attempt.approvalVersion !== approvalVersion) return null;
      if (attempt.stage !== 'preview') return { proposal: this.#read(row), claimed: false };
      if (row.version !== approvalVersion || Date.parse(attempt.expiresAt) <= row.observed_at.getTime()) return null;
      const latestEnd = Math.max(Date.parse(attempt.from.end), row.observed_at.getTime(),
        attempt.change.kind === 'move' ? Date.parse(attempt.change.end) : 0);
      const retainUntil = new Date(Math.max(row.meeting_change_retain_until.getTime(), retainedThrough(latestEnd).getTime()));
      const saved = await this.#writeMeetingChange(client, row, { ...journal, attempt: { ...attempt, stage: 'dispatching' } },
        retainUntil, attempt.expiresAt);
      return saved ? { proposal: this.#read(saved), claimed: true } : null;
    });
  }

  async finishMeetingChange(identity: MeetingCoordinationIdentity, id: string, approvalVersion: number): Promise<MeetingProposal | null> {
    return this.#transaction(async (client) => {
      const row = await this.#forMeetingChange(client, identity, id);
      if (!row) return null;
      const attempt = this.#readMeetingChange(row)?.attempt;
      if (!attempt || attempt.approvalVersion !== approvalVersion || attempt.stage === 'preview') return null;
      if (attempt.stage === 'verified') return this.#read(row);
      const { change } = attempt;
      const current = change.kind === 'move' ? { start: change.start, end: change.end } : { cancelled: true as const };
      const retainUntil = retainedThrough(Math.max(change.kind === 'move' ? Date.parse(change.end) : 0, row.observed_at.getTime()));
      const saved = await this.#writeMeetingChange(client, row, { current, attempt: { ...attempt, stage: 'verified' } }, retainUntil);
      return saved ? this.#read(saved) : null;
    });
  }

  async resetMeetingChange(identity: MeetingCoordinationIdentity, id: string, approvalVersion: number): Promise<void> {
    await this.#transaction(async (client) => {
      const row = await this.#forMeetingChange(client, identity, id);
      if (!row) return;
      const journal = this.#readMeetingChange(row);
      const attempt = journal?.attempt;
      if (attempt?.stage !== 'dispatching' || attempt.approvalVersion !== approvalVersion) return;
      const retainUntil = retainedThrough(Math.max(Date.parse(attempt.from.end), row.observed_at.getTime()));
      await this.#writeMeetingChange(client, row, { current: journal?.current }, retainUntil);
    });
  }

  async purge(): Promise<void> {
    await this.pool.query(`
      DELETE FROM meeting_coordination WHERE expires_at <= statement_timestamp() - interval '7 days'
        AND (meeting_change_retain_until IS NULL OR meeting_change_retain_until <= statement_timestamp())
    `);
  }

  async #proposalForSource(db: Queryable, owner: string, source: Buffer): Promise<MeetingProposal | null> {
    const { rows: [row] } = await db.query<ProposalRow>(`
      SELECT *, expires_at <= statement_timestamp() AS expired FROM meeting_coordination
      WHERE owner_subject_key = $1 AND source_key = $2
    `, [owner, source]);
    return row ? this.#read(row) : null;
  }

  async #forGuest(db: Queryable, subject: string, tokenHash: Buffer, lock = false): Promise<ProposalRow | undefined> {
    const { rows: [row] } = await db.query<ProposalRow>(`
      SELECT * FROM meeting_coordination
      WHERE token_hash = $1 AND owner_subject_key <> $2
        AND (participant_subject_key IS NULL OR participant_subject_key = $2)
        AND state IN ('open', 'answered') AND expires_at > statement_timestamp()
      ${lock ? 'FOR UPDATE' : ''}
    `, [tokenHash, subject]);
    return row;
  }

  #guestView(row: ProposalRow): MeetingGuestView {
    const { title, timezone, slots } = this.#readPayload(row);
    return { title, timezone, slots, expiresAt: row.expires_at, state: row.state === 'open' ? 'open' : 'answered',
      ...(row.participant_subject_key === null ? {} : { selectedSlot: row.selected_slot }) };
  }

  #read(row: ProposalRow): MeetingProposal {
    const payload = this.#readPayload(row);
    const invitation = this.#readInvitation(row);
    const publicInvitation: MeetingInvitation | undefined = invitation?.email ? { email: invitation.email } : undefined;
    if (publicInvitation && invitation?.attempt) {
      const { id, etag, approvalVersion, stage } = invitation.attempt;
      publicInvitation.attempt = { id, etag, approvalVersion, stage };
    }
    const journal = this.#readMeetingChange(row);
    const publicJournal: MeetingChangeJournal = {};
    if (journal?.current) publicJournal.current = journal.current;
    if (journal?.attempt) {
      const { expiresAt: _expiresAt, ...attempt } = journal.attempt;
      publicJournal.attempt = attempt;
    }
    return { ...payload, id: row.id, expiresAt: row.expires_at, version: row.version,
      state: row.expired && (row.state === 'open' || row.state === 'answered') ? 'expired' : row.state,
      ...(row.participant_subject_key === null ? {} : { selectedSlot: row.selected_slot }),
      ...(row.sealed_booking ? { booking: bookingSchema.parse(this.#unseal(row.id, row.owner_subject_key, 'booking', row.sealed_booking)) } : {}),
      ...(publicInvitation ? { invitation: publicInvitation } : {}),
      ...(publicJournal.current || publicJournal.attempt ? { meetingChange: publicJournal } : {}),
    };
  }

  #readPayload(row: ProposalRow): z.infer<typeof sealedProposalSchema> {
    return sealedProposalSchema.parse(this.#unseal(row.id, row.owner_subject_key, 'proposal', row.sealed_payload));
  }

  #selectedSlot(row: ProposalRow): z.infer<typeof slotSchema> | undefined {
    return row.selected_slot === null ? undefined : this.#readPayload(row).slots[row.selected_slot];
  }

  async #bookedInvitation(client: PoolClient, identity: MeetingCoordinationIdentity, id: string): Promise<TimedProposalRow | undefined> {
    if (!z.uuid().safeParse(id).success) return undefined;
    const { rows: [row] } = await client.query<TimedProposalRow>(`
      SELECT *, statement_timestamp() AS observed_at FROM meeting_coordination
      WHERE owner_subject_key = $1 AND id = $2 AND state = 'booked'
        AND selected_slot IS NOT NULL AND participant_subject_key IS NOT NULL
      FOR UPDATE
    `, [this.#subject(identity), id]);
    return row;
  }

  #invitationPurpose(row: ProposalRow): string {
    return JSON.stringify(['invitation', row.participant_subject_key, row.selected_slot]);
  }

  #readInvitation(row: ProposalRow): InvitationRecord | undefined {
    if (!row.sealed_invitation) return undefined;
    return invitationSchema.parse(this.#unseal(row.id, row.owner_subject_key, this.#invitationPurpose(row), row.sealed_invitation));
  }

  async #writeInvitation(client: PoolClient, row: ProposalRow, invitation: InvitationRecord,
    { active = false, deadline, retainUntil }: { active?: boolean; deadline?: string; retainUntil?: Date } = {}):
    Promise<ProposalRow | undefined> {
    const envelope = this.#seal(row.id, row.owner_subject_key, this.#invitationPurpose(row), invitation);
    const retentionUpdate = retainUntil ? ', meeting_change_retain_until = $6' : '';
    const { rows: [saved] } = await client.query<ProposalRow>(`
      UPDATE meeting_coordination SET sealed_invitation = $3, version = version + 1 ${retentionUpdate}
      WHERE id = $1 AND version = $2 AND (NOT $4::boolean OR expires_at > statement_timestamp())
        AND ($5::timestamptz IS NULL OR $5::timestamptz > statement_timestamp())
      RETURNING *
    `, [row.id, row.version, envelope, active, deadline ?? null, ...(retainUntil ? [retainUntil] : [])]);
    return saved;
  }

  async #forMeetingChange(client: PoolClient, identity: MeetingCoordinationIdentity, id: string):
    Promise<(TimedProposalRow & { meeting_change_retain_until: Date }) | undefined> {
    const row = await this.#bookedInvitation(client, identity, id);
    const retainUntil = row?.meeting_change_retain_until;
    if (!row || !retainUntil || retainUntil <= row.observed_at || this.#readInvitation(row)?.attempt?.stage !== 'verified') return undefined;
    return { ...row, meeting_change_retain_until: retainUntil };
  }

  #meetingChangePurpose(row: ProposalRow): string {
    return JSON.stringify(['meeting-change', row.participant_subject_key, row.selected_slot]);
  }

  #readMeetingChange(row: ProposalRow): MeetingChangeRecord | undefined {
    if (!row.sealed_meeting_change) return undefined;
    return meetingChangeJournalSchema.parse(this.#unseal(row.id, row.owner_subject_key, this.#meetingChangePurpose(row), row.sealed_meeting_change));
  }

  async #writeMeetingChange(client: PoolClient, row: ProposalRow, journal: MeetingChangeRecord, retainUntil: Date, deadline?: string):
    Promise<ProposalRow | undefined> {
    const envelope = this.#seal(row.id, row.owner_subject_key, this.#meetingChangePurpose(row), journal);
    const { rows: [saved] } = await client.query<ProposalRow>(`
      UPDATE meeting_coordination
      SET sealed_meeting_change = $3, meeting_change_retain_until = $4, version = version + 1
      WHERE id = $1 AND version = $2 AND meeting_change_retain_until > statement_timestamp()
        AND ($5::timestamptz IS NULL OR $5::timestamptz > statement_timestamp())
      RETURNING *
    `, [row.id, row.version, envelope, retainUntil, deadline ?? null]);
    return saved;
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

  #subject(identity: MeetingCoordinationIdentity): string {
    const { accountId, senderId } = identitySchema.parse(identity);
    return privacySubject(this.#key, 'telegram', accountId, senderId);
  }

  #token(accountId: string, token: string): Buffer { return this.#lookup('token', accountId, token); }

  #lookup(purpose: string, ...parts: string[]): Buffer {
    return createHmac('sha256', this.#indexKey).update(JSON.stringify([purpose, ...parts])).digest();
  }

  async #lockSubject(client: PoolClient, subject: string, receivedAt: string): Promise<boolean> {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [subject]);
    const erased = await client.query('SELECT 1 FROM telegram_erased_subjects WHERE subject_key = $1 AND erased_at >= $2', [subject, receivedAt]);
    return !erased.rowCount;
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
