import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { maxSupplierReplyRevision as maxReplies } from './event-quote-terms.js';
import { privacySubject } from './telegram-privacy.js';

const dayMs = 86_400_000;
const maxAttempts = 24;
const briefContactLimit = 8;
const uuid = z.uuid();
const version = z.int().positive();
const sourceEvent = z.string().min(1).max(128);
const scopeKey = z.string().regex(/^[0-9a-f]{64}$/u);
const senderId = z.string().regex(/^[1-9]\d{0,19}$/u);
const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{32}$/u);
const codeSchema = z.string().regex(/^[0-9A-F]{8}$/u);
const timestamp = z.iso.datetime({ offset: true }).refine((value) => Number.isFinite(Date.parse(value)));
const text = z.string().max(2_200).refine((value) => value.trim().length > 0
  && !/[\p{Cc}\p{Bidi_Control}]/u.test(value.replace(/[\r\n\t]/gu, '')));
const amount = z.int().positive().max(10_000_000_000);
const identitySchema = z.object({ accountId: z.string().min(1).max(128), senderId });
const grantFields = z.object({
  briefId: uuid, leadId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/u),
  leadName: z.string().trim().min(1).max(75).refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value)),
  scopeKey, capMinor: amount, limit: z.int().min(1).max(3),
});
const createSchema = grantFields.extend({ briefVersion: version, expiresAt: z.date() });
const attemptFields = z.object({
  kind: z.enum(['request', 'counter', 'booking']), text, briefVersion: version, scopeKey, amountMinor: amount.optional(), quoteId: uuid.optional(),
  replyRevision: z.int().min(0).max(maxReplies).optional(),
});
function allowedFields(input: z.infer<typeof attemptFields>): boolean {
  return input.kind === 'request' ? input.amountMinor === undefined && input.quoteId === undefined && input.replyRevision === undefined
    : input.amountMinor !== undefined && input.quoteId !== undefined;
}
const proposalSchema = attemptFields.refine(allowedFields);
const attemptSchema = attemptFields.extend({
  id: uuid, state: z.enum(['preview', 'sending', 'sent', 'unknown', 'retryable', 'rejected']),
  messageId: z.int().positive().optional(), retryAt: timestamp.optional(),
}).refine(allowedFields);
const replySchema = z.object({ text, observedAt: timestamp, sourceKey: z.string().regex(/^[0-9a-f]{64}$/u) });
const payloadSchema = grantFields.extend({
  token: tokenSchema, recipientId: senderId.optional(), code: codeSchema.optional(),
  bindingReceipt: scopeKey.optional(),
  attempts: z.array(attemptSchema).max(maxAttempts), replies: z.array(replySchema).max(maxReplies),
  replyOverflow: z.literal(true).optional(),
});
const finishSchema = z.union([
  z.object({ state: z.literal('sent'), messageId: z.int().positive() }),
  z.object({ state: z.literal('retryable'), retryAt: timestamp }),
  z.object({ state: z.enum(['unknown', 'rejected']) }),
]);

export type EventSupplierIdentity = z.infer<typeof identitySchema>;
export type SupplierAttempt = z.infer<typeof attemptSchema>;
export type SupplierReply = Omit<z.infer<typeof replySchema>, 'sourceKey'>;
export type SupplierContact = z.infer<typeof grantFields> & {
  id: string;
  token: string;
  expiresAt: Date;
  state: 'invited' | 'joined' | 'bound' | 'revoked';
  version: number;
  recipientId?: string;
  attempts: SupplierAttempt[];
  replies: SupplierReply[];
  replyOverflow?: true;
};
export type SupplierGuestView = Pick<SupplierContact, 'id' | 'leadName' | 'expiresAt' | 'limit' | 'state'> & { code?: string };
type Payload = z.infer<typeof payloadSchema>;
type Queryable = Pick<Pool, 'query'>;
type AttemptView = { contact: SupplierContact; attempt: SupplierAttempt };

interface ContactRow {
  id: string;
  brief_id: string;
  owner_subject_key: string;
  recipient_subject_key: string | null;
  state: SupplierContact['state'];
  version: number;
  expires_at: Date;
  sealed_payload: Buffer;
}
type TimedContactRow = ContactRow & { observed_at: Date };

function sameProposal(attempt: SupplierAttempt, proposal: z.infer<typeof proposalSchema>): boolean {
  return attempt.kind === proposal.kind && attempt.briefVersion === proposal.briefVersion && attempt.scopeKey === proposal.scopeKey
    && attempt.text === proposal.text && attempt.amountMinor === proposal.amountMinor && attempt.quoteId === proposal.quoteId
    && (attempt.replyRevision ?? 0) === (proposal.replyRevision ?? 0);
}

function allowsCurrentReply(payload: Payload, attempt: Pick<SupplierAttempt, 'kind' | 'replyRevision'>): boolean {
  return !payload.replyOverflow && (attempt.kind === 'request' || (attempt.replyRevision ?? 0) === payload.replies.length);
}

function consumesSlot(attempt: SupplierAttempt): boolean {
  return attempt.state === 'sending' || attempt.state === 'sent' || attempt.state === 'unknown';
}

function blocksAnotherSend(attempt: SupplierAttempt): boolean {
  return attempt.state === 'sending' || attempt.state === 'unknown';
}

export async function deleteEventSuppliers(db: Queryable, subjectKey: string): Promise<void> {
  await db.query('DELETE FROM event_supplier_contacts WHERE owner_subject_key = $1 OR recipient_subject_key = $1', [subjectKey]);
}

function supplierContentKey(key: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', key, '', 'brAIn event supplier content v1', 32));
}

function openSupplierPayload(row: Pick<ContactRow, 'id' | 'owner_subject_key' | 'sealed_payload'>, sealKey: Buffer): Payload {
  const envelope = row.sealed_payload;
  const cipher = createDecipheriv('aes-256-gcm', sealKey, envelope.subarray(0, 12))
    .setAAD(Buffer.from(JSON.stringify([row.id, row.owner_subject_key])));
  cipher.setAuthTag(envelope.subarray(12, 28));
  return payloadSchema.parse(JSON.parse(Buffer.concat([cipher.update(envelope.subarray(28)), cipher.final()]).toString('utf8')));
}

/** Call inside a transaction that already holds the parent brief row lock. */
export async function lockSupplierQuoteSource(db: PoolClient, key: Buffer, input: {
  contactId: string; ownerSubjectKey: string; briefId: string; recipientSubjectKey?: string;
}): Promise<{ expiresAt: Date; leadId: string; scopeKey: string; replyRevision: number } | null> {
  const { rows: [row] } = await db.query<Pick<ContactRow, 'id' | 'owner_subject_key' | 'sealed_payload' | 'expires_at'>>(`
    SELECT id, owner_subject_key, sealed_payload, expires_at FROM event_supplier_contacts
    WHERE id = $1 AND owner_subject_key = $2 AND brief_id = $3 AND state = 'bound'
      AND recipient_subject_key IS NOT NULL AND ($4::text IS NULL OR recipient_subject_key = $4)
      AND expires_at > statement_timestamp()
    FOR SHARE
  `, [input.contactId, input.ownerSubjectKey, input.briefId, input.recipientSubjectKey ?? null]);
  if (!row) return null;
  const payload = openSupplierPayload(row, supplierContentKey(key));
  return payload.recipientId && !payload.replyOverflow
    ? { expiresAt: row.expires_at, leadId: payload.leadId, scopeKey: payload.scopeKey, replyRevision: payload.replies.length } : null;
}

export class EventSupplierStore {
  readonly #key: Buffer;
  readonly #sealKey: Buffer;
  readonly #indexKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer) {
    if (key.length !== 32) throw new Error('Supplier coordination requires a 32-byte encryption key');
    this.#key = Buffer.from(key);
    this.#sealKey = supplierContentKey(key);
    this.#indexKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn event supplier lookup v1', 32));
  }

  async create(identity: EventSupplierIdentity, sourceEventId: string, input: z.infer<typeof createSchema>,
    receivedAt: string): Promise<SupplierContact | null> {
    const request = createSchema.safeParse(input);
    const source = sourceEvent.safeParse(sourceEventId);
    const authored = timestamp.safeParse(receivedAt);
    if (!request.success || !source.success || !authored.success) return null;
    const { briefVersion, expiresAt, ...grant } = request.data;
    const owner = this.#subject(identity);
    const sourceKey = this.#lookup('source', owner, source.data);
    return this.#transaction(async (client) => {
      if (!(await this.#authorAllowed(client, owner, authored.data))) return null;
      const { rows: [prior] } = await client.query<ContactRow>(`
        SELECT * FROM event_supplier_contacts WHERE owner_subject_key = $1 AND source_key = $2
      `, [owner, sourceKey]);
      if (prior) return this.#contact(prior);
      if (!(await this.#currentBrief(client, owner, grant.briefId, briefVersion))) return null;

      const id = randomUUID();
      const token = randomBytes(24).toString('base64url');
      const payload: Payload = { ...grant, token, attempts: [], replies: [] };
      const { rows: [created] } = await client.query<ContactRow>(`
        INSERT INTO event_supplier_contacts (id, brief_id, owner_subject_key, source_key, token_key, expires_at, sealed_payload)
        SELECT $1, $2, $3, $4, $5, $6, $7 WHERE $6::timestamptz > statement_timestamp()
          AND $6::timestamptz <= statement_timestamp() + interval '7 days'
        RETURNING *
      `, [id, grant.briefId, owner, sourceKey, this.#tokenKey(identity, token), expiresAt, this.#seal(id, owner, payload)]);
      return created ? this.#contact(created, payload) : null;
    });
  }

  /** Ids that start with a short id from a tapped command, among this requester's own records only. At most `limit`. */
  async idsByPrefix(identity: EventSupplierIdentity, prefix: string, limit = 7): Promise<string[]> {
    if (!/^[0-9a-f]{8,12}$/u.test(prefix)) return [];
    const { rows } = await this.pool.query<{ id: string }>(`
      SELECT id FROM event_supplier_contacts
      WHERE owner_subject_key = $1 AND replace(id::text, '-', '') LIKE $2
      ORDER BY expires_at DESC, id LIMIT $3
    `, [this.#subject(identity), `${prefix}%`, limit]);
    return rows.map((row) => row.id);
  }

  async get(identity: EventSupplierIdentity, id: string): Promise<SupplierContact | null> {
    if (!uuid.safeParse(id).success) return null;
    const { rows: [row] } = await this.pool.query<ContactRow>(`
      SELECT * FROM event_supplier_contacts WHERE owner_subject_key = $1 AND id = $2
    `, [this.#subject(identity), id]);
    return row ? this.#contact(row) : null;
  }

  async listForBrief(identity: EventSupplierIdentity, briefId: string): Promise<{ items: SupplierContact[]; truncated: boolean }> {
    if (!uuid.safeParse(briefId).success) return { items: [], truncated: false };
    const { rows } = await this.pool.query<ContactRow>(`
      SELECT contact.* FROM event_supplier_contacts contact
      JOIN event_sourcing_briefs brief ON brief.id = contact.brief_id AND brief.owner_subject_key = contact.owner_subject_key
      WHERE contact.owner_subject_key = $1 AND contact.brief_id = $2
        AND brief.sealed_payload IS NOT NULL AND brief.expires_at > statement_timestamp()
        AND contact.expires_at > statement_timestamp() - interval '7 days'
      ORDER BY (contact.state <> 'revoked' AND contact.expires_at > statement_timestamp()) DESC,
        CASE contact.state WHEN 'bound' THEN 0 WHEN 'joined' THEN 1 WHEN 'invited' THEN 2 ELSE 3 END,
        contact.expires_at DESC, contact.id DESC
      LIMIT $3
    `, [this.#subject(identity), briefId, briefContactLimit + 1]);
    return { items: rows.slice(0, briefContactLimit).map((row) => this.#contact(row)), truncated: rows.length > briefContactLimit };
  }

  async view(identity: EventSupplierIdentity, token: string): Promise<SupplierGuestView | null> {
    if (!tokenSchema.safeParse(token).success) return null;
    const row = await this.#guestRow(this.pool, identity, token, false);
    if (!row || row.state === 'revoked') return null;
    const payload = this.#open(row);
    return row.state === 'invited' || payload.recipientId === identity.senderId ? this.#guest(row, payload) : null;
  }

  async join(identity: EventSupplierIdentity, token: string, receivedAt: string): Promise<SupplierGuestView | null> {
    const authored = timestamp.safeParse(receivedAt);
    if (!tokenSchema.safeParse(token).success || !authored.success) return null;
    const subject = this.#subject(identity);
    return this.#transaction(async (client) => {
      if (!(await this.#authorAllowed(client, subject, authored.data))) return null;
      const row = await this.#guestRow(client, identity, token);
      if (!row || row.state === 'revoked') return null;
      const payload = this.#open(row);
      if (row.state !== 'invited') return payload.recipientId === identity.senderId ? this.#guest(row, payload) : null;
      const joined = { ...payload, recipientId: identity.senderId, code: randomBytes(4).toString('hex').toUpperCase() };
      const saved = await this.#write(client, row, joined, { state: 'joined', recipient: subject });
      return saved ? this.#guest(saved, joined) : null;
    });
  }

  async bind(identity: EventSupplierIdentity, id: string, code: string): Promise<SupplierContact | null> {
    const value = codeSchema.safeParse(code.toUpperCase());
    if (!uuid.safeParse(id).success || !value.success) return null;
    return this.#transaction(async (client) => {
      const row = await this.#ownerRow(client, this.#subject(identity), id);
      if (!row || (row.state !== 'joined' && row.state !== 'bound') || row.expires_at <= row.observed_at) return null;
      const payload = this.#open(row);
      if (!payload.recipientId || this.#subject({ ...identity, senderId: payload.recipientId }) !== row.recipient_subject_key) return null;
      const receipt = this.#lookup('bind', row.id, value.data);
      if (row.state === 'bound') return payload.bindingReceipt && timingSafeEqual(Buffer.from(payload.bindingReceipt, 'hex'), receipt)
        ? this.#contact(row, payload) : null;
      if (!payload.code || !timingSafeEqual(Buffer.from(payload.code), Buffer.from(value.data))) return null;
      const bound = { ...payload, code: undefined, bindingReceipt: receipt.toString('hex') };
      const saved = await this.#write(client, row, bound, { state: 'bound' });
      return saved ? this.#contact(saved, bound) : null;
    });
  }

  async revoke(identity: EventSupplierIdentity, id: string): Promise<boolean> {
    if (!uuid.safeParse(id).success) return false;
    return this.#transaction(async (client) => {
      const row = await this.#ownerRow(client, this.#subject(identity), id);
      return row ? await this.#revoke(client, row) : false;
    });
  }

  async stop(identity: EventSupplierIdentity, token: string): Promise<boolean> {
    if (!tokenSchema.safeParse(token).success) return false;
    return this.#transaction(async (client) => {
      const row = await this.#guestRow(client, identity, token);
      return row?.recipient_subject_key ? await this.#revoke(client, row) : false;
    });
  }

  async recordReply(identity: EventSupplierIdentity, token: string, sourceEventId: string, replyText: string,
    receivedAt: string): Promise<boolean> {
    const source = sourceEvent.safeParse(sourceEventId);
    const authored = timestamp.safeParse(receivedAt);
    const supplied = text.safeParse(replyText);
    if (!tokenSchema.safeParse(token).success || !source.success || !authored.success || !supplied.success) return false;
    const subject = this.#subject(identity);
    return this.#transaction(async (client) => {
      if (!(await this.#authorAllowed(client, subject, authored.data))) return false;
      const row = await this.#guestRow(client, identity, token);
      if (!row || row.state !== 'bound') return false;
      const payload = this.#open(row);
      if (payload.recipientId !== identity.senderId) return false;
      const sourceKey = this.#lookup('reply', subject, row.id, source.data).toString('hex');
      if (payload.replies.some((reply) => reply.sourceKey === sourceKey)) return true;
      if (payload.replies.length >= maxReplies) {
        if (!payload.replyOverflow) await this.#write(client, row, { ...payload, replyOverflow: true });
        return false;
      }
      // The position is a stable reply revision, including for late Telegram updates.
      const replies = [...payload.replies, { text: supplied.data, observedAt: authored.data, sourceKey }];
      return Boolean(await this.#write(client, row, { ...payload, replies }));
    });
  }

  async prepare(identity: EventSupplierIdentity, id: string, input: z.infer<typeof proposalSchema>): Promise<AttemptView | null> {
    const parsed = proposalSchema.safeParse(input);
    if (!uuid.safeParse(id).success || !parsed.success) return null;
    const proposal = parsed.data;
    const owner = this.#subject(identity);
    return this.#transaction(async (client) => {
      const row = await this.#sendRow(client, owner, id, proposal.briefVersion);
      if (!row) return null;
      const payload = this.#open(row);
      if (payload.scopeKey !== proposal.scopeKey || !allowsCurrentReply(payload, proposal)
        || (proposal.amountMinor !== undefined && proposal.amountMinor > payload.capMinor)) return null;
      const prior = payload.attempts.find((attempt) => sameProposal(attempt, proposal));
      if (prior) return { contact: this.#contact(row, payload), attempt: prior };
      if (payload.attempts.length >= maxAttempts || payload.attempts.filter(consumesSlot).length >= payload.limit
        || payload.attempts.some(blocksAnotherSend)) return null;
      const attempt: SupplierAttempt = { ...proposal, id: randomUUID(), state: 'preview' };
      const next = { ...payload, attempts: [...payload.attempts, attempt] };
      const saved = await this.#write(client, row, next);
      return saved ? { contact: this.#contact(saved, next), attempt } : null;
    });
  }

  async claim(identity: EventSupplierIdentity, contactId: string, attemptId: string, currentBriefVersion: number):
    Promise<(AttemptView & { claimed: boolean }) | null> {
    if (!uuid.safeParse(contactId).success || !uuid.safeParse(attemptId).success || !version.safeParse(currentBriefVersion).success) return null;
    const owner = this.#subject(identity);
    return this.#transaction(async (client) => {
      const row = await this.#sendRow(client, owner, contactId, currentBriefVersion);
      if (!row) return null;
      const payload = this.#open(row);
      const attempt = payload.attempts.find((entry) => entry.id === attemptId.toLowerCase());
      if (!attempt || !payload.recipientId || attempt.briefVersion !== currentBriefVersion || attempt.scopeKey !== payload.scopeKey
        || this.#subject({ ...identity, senderId: payload.recipientId }) !== row.recipient_subject_key
        || (attempt.amountMinor !== undefined && attempt.amountMinor > payload.capMinor)) return null;
      const waiting = { contact: this.#contact(row, payload), attempt, claimed: false };
      if (attempt.state !== 'preview' && attempt.state !== 'retryable') return waiting;
      if (!allowsCurrentReply(payload, attempt)) return null;
      if (attempt.state === 'retryable' && (!attempt.retryAt || Date.parse(attempt.retryAt) > row.observed_at.getTime())) return waiting;
      // A lost or interrupted send is never reclaimed. Consent does not authorize resending it.
      if (payload.attempts.some(blocksAnotherSend) || payload.attempts.filter(consumesSlot).length >= payload.limit) return null;
      const sending: SupplierAttempt = { ...attempt, state: 'sending', retryAt: undefined };
      const next = { ...payload, attempts: payload.attempts.map((entry) => entry.id === attempt.id ? sending : entry) };
      const saved = await this.#write(client, row, next);
      return saved ? { contact: this.#contact(saved, next), attempt: sending, claimed: true } : null;
    });
  }

  async finish(identity: EventSupplierIdentity, contactId: string, attemptId: string,
    result: z.infer<typeof finishSchema>): Promise<SupplierContact | null> {
    const parsed = finishSchema.safeParse(result);
    if (!uuid.safeParse(contactId).success || !uuid.safeParse(attemptId).success || !parsed.success) return null;
    return this.#transaction(async (client) => {
      const row = await this.#ownerRow(client, this.#subject(identity), contactId);
      if (!row) return null;
      const payload = this.#open(row);
      const attempt = payload.attempts.find((entry) => entry.id === attemptId.toLowerCase());
      if (!attempt) return null;
      if (attempt.state !== 'sending') return this.#contact(row, payload);
      const finished: SupplierAttempt = { ...attempt, ...parsed.data };
      const next = { ...payload, attempts: payload.attempts.map((entry) => entry.id === attempt.id ? finished : entry) };
      const saved = await this.#write(client, row, next, { requireLive: false });
      return saved ? this.#contact(saved, next) : null;
    });
  }

  async purge(): Promise<void> {
    await this.pool.query("DELETE FROM event_supplier_contacts WHERE expires_at <= statement_timestamp() - interval '7 days'");
  }

  async #authorAllowed(client: PoolClient, subject: string, receivedAt: string): Promise<boolean> {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [subject]);
    const allowed = await client.query(`
      SELECT 1 WHERE $2::timestamptz > statement_timestamp() - interval '7 days'
        AND NOT EXISTS (SELECT 1 FROM telegram_erased_subjects WHERE subject_key = $1 AND erased_at >= $2)
    `, [subject, receivedAt]);
    return Boolean(allowed.rowCount);
  }

  async #currentBrief(client: PoolClient, owner: string, briefId: string, briefVersion: number): Promise<boolean> {
    const brief = await client.query(`
      SELECT 1 FROM event_sourcing_briefs WHERE owner_subject_key = $1 AND id = $2 AND version = $3
        AND sealed_payload IS NOT NULL AND expires_at > statement_timestamp()
      FOR SHARE
    `, [owner, briefId, briefVersion]);
    return brief.rowCount === 1;
  }

  async #sendRow(client: PoolClient, owner: string, id: string, briefVersion: number): Promise<TimedContactRow | null> {
    const { rows: [parent] } = await client.query<Pick<ContactRow, 'brief_id'>>(`
      SELECT brief_id FROM event_supplier_contacts WHERE owner_subject_key = $1 AND id = $2
    `, [owner, id]);
    // Match the brief erasure lock order so the erasure trigger and approvals cannot interleave.
    if (!parent || !(await this.#currentBrief(client, owner, parent.brief_id, briefVersion))) return null;
    const row = await this.#ownerRow(client, owner, id);
    return row?.state === 'bound' && row.expires_at > row.observed_at ? row : null;
  }

  async #ownerRow(client: PoolClient, owner: string, id: string): Promise<TimedContactRow | undefined> {
    const { rows: [row] } = await client.query<TimedContactRow>(`
      SELECT *, statement_timestamp() AS observed_at FROM event_supplier_contacts
      WHERE owner_subject_key = $1 AND id = $2 FOR UPDATE
    `, [owner, id]);
    return row;
  }

  async #guestRow(db: Queryable, identity: EventSupplierIdentity, token: string, lock = true): Promise<ContactRow | undefined> {
    const { rows: [row] } = await db.query<ContactRow>(`
      SELECT * FROM event_supplier_contacts WHERE token_key = $1 AND owner_subject_key <> $2
        AND (recipient_subject_key IS NULL OR recipient_subject_key = $2) AND expires_at > statement_timestamp()
      ${lock ? 'FOR UPDATE' : ''}
    `, [this.#tokenKey(identity, token), this.#subject(identity)]);
    return row;
  }

  async #revoke(client: PoolClient, row: ContactRow): Promise<boolean> {
    if (row.state === 'revoked') return true;
    const payload = { ...this.#open(row), recipientId: undefined, code: undefined, bindingReceipt: undefined };
    return Boolean(await this.#write(client, row, payload, { state: 'revoked', requireLive: false }));
  }

  async #write(client: PoolClient, row: ContactRow, payload: Payload, options: {
    state?: SupplierContact['state']; recipient?: string; requireLive?: boolean;
  } = {}): Promise<ContactRow | undefined> {
    const { rows: [saved] } = await client.query<ContactRow>(`
      UPDATE event_supplier_contacts SET sealed_payload = $3, version = version + 1,
        state = $4, recipient_subject_key = $5
      WHERE id = $1 AND version = $2 AND (NOT $6::boolean OR expires_at > statement_timestamp())
      RETURNING *
    `, [row.id, row.version, this.#seal(row.id, row.owner_subject_key, payload), options.state ?? row.state,
      options.recipient ?? row.recipient_subject_key, options.requireLive ?? true]);
    return saved;
  }

  #contact(row: ContactRow, payload = this.#open(row)): SupplierContact {
    const { code: _code, bindingReceipt: _bindingReceipt, recipientId, replies, ...rest } = payload;
    return { ...rest, id: row.id, state: row.state, version: row.version, expiresAt: row.expires_at,
      ...(row.state === 'bound' && recipientId !== undefined ? { recipientId } : {}),
      replies: replies.map(({ text, observedAt }) => ({ text, observedAt })),
    };
  }

  #guest(row: ContactRow, payload: Payload): SupplierGuestView {
    return { id: row.id, leadName: payload.leadName, expiresAt: row.expires_at, state: row.state, limit: payload.limit,
      ...(row.state === 'joined' && payload.code !== undefined ? { code: payload.code } : {}),
    };
  }

  #seal(id: string, owner: string, payload: Payload): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#sealKey, nonce).setAAD(Buffer.from(JSON.stringify([id, owner])));
    const value = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), value]);
  }

  #open(row: ContactRow): Payload {
    return openSupplierPayload(row, this.#sealKey);
  }

  #subject(identity: EventSupplierIdentity): string {
    const parsed = identitySchema.parse(identity);
    return privacySubject(this.#key, 'telegram', parsed.accountId, parsed.senderId);
  }

  #tokenKey(identity: EventSupplierIdentity, token: string): Buffer {
    return this.#lookup('token', identity.accountId, token);
  }

  #lookup(purpose: string, ...values: string[]): Buffer {
    return createHmac('sha256', this.#indexKey).update(JSON.stringify([purpose, ...values])).digest();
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
