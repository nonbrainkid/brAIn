import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { privacySubject } from './telegram-privacy.js';

export type EmailIdentity = { accountId: string; senderId: string };
export type EmailState = 'draft' | 'sending' | 'sent' | 'failed' | 'unknown' | 'cancelled';

const payloadSchema = z.object({
  leadName: z.string().min(1).max(100),
  to: z.string().min(3).max(254),
  subject: z.string().min(1).max(200),
  body: z.string().min(1).max(4000),
  replyTo: z.string().max(254).optional(),
  messageId: z.string().min(3).max(260),
  gmailId: z.string().max(64).optional(),
  threadId: z.string().max(64).optional(),
  /** Number of supplier replies already attached to this request. */
  replies: z.int().min(0).max(24).default(0),
});
const inboundSchema = z.object({ text: z.string().max(6000), from: z.string().max(320).optional(), subject: z.string().max(300).optional(),
  messageId: z.string().max(300).optional(), source: z.enum(['telegram', 'gmail']),
  /** Requests the reply could belong to, when the owner has to pick one. */
  candidates: z.array(z.uuid()).max(5).optional(),
  /** Terms the model extracted. Re-validated by the reader; nothing here is trusted. */
  terms: z.unknown().optional() });

export type EmailRequest = z.infer<typeof payloadSchema> & {
  id: string; briefId: string; leadId: string; state: EmailState; version: number; sentAt: Date | null; expiresAt: Date;
};
export type InboundReply = z.infer<typeof inboundSchema> & { id: string; requestId: string | null };
export type EmailDraftInput = { briefId: string; leadId: string; leadName: string; to: string; subject: string; body: string;
  replyTo?: string; messageId: string; expiresAt: Date };
export type SendClaim = { kind: 'claimed'; request: EmailRequest } | { kind: 'limit' } | { kind: 'stale'; request: EmailRequest | null };

type Row = { id: string; brief_id: string; lead_id: string; state: EmailState; sealed_payload: Buffer; version: number;
  sent_at: Date | null; expires_at: Date };
type InboundRow = { id: string; request_id: string | null; sealed_payload: Buffer };

const maxOpenRequests = 30;
const inboundMinutes = 60;
const draftDays = 7;
const retainDays = 30;

/** In-memory shape used by tests; the Postgres store below is the production implementation. */
export interface SupplierEmailStoreApi {
  createDraft(identity: EmailIdentity, input: EmailDraftInput): Promise<EmailRequest | null>;
  get(identity: EmailIdentity, id: string): Promise<EmailRequest | null>;
  list(identity: EmailIdentity): Promise<EmailRequest[]>;
  edit(identity: EmailIdentity, id: string, version: number, body: string): Promise<EmailRequest | null>;
  cancel(identity: EmailIdentity, id: string): Promise<boolean>;
  claim(identity: EmailIdentity, id: string, version: number, perDay: number): Promise<SendClaim>;
  finish(identity: EmailIdentity, id: string, result: { state: 'sent'; gmailId: string; threadId: string } | { state: 'failed' | 'unknown' }): Promise<void>;
  countReply(identity: EmailIdentity, id: string): Promise<void>;
  saveInbound(identity: EmailIdentity, input: z.infer<typeof inboundSchema>, requestId?: string): Promise<string>;
  getInbound(identity: EmailIdentity, id: string): Promise<InboundReply | null>;
  bindInbound(identity: EmailIdentity, id: string, requestId: string, terms?: unknown): Promise<boolean>;
  deleteInbound(identity: EmailIdentity, id: string): Promise<void>;
}

export class SupplierEmailStore implements SupplierEmailStoreApi {
  readonly #key: Buffer;
  readonly #seal: Buffer;

  constructor(private readonly pool: Pool, key: Buffer, private readonly clock: () => Date = () => new Date()) {
    if (key.length !== 32) throw new Error('Supplier email requires a 32-byte encryption key');
    this.#key = Buffer.from(key);
    this.#seal = Buffer.from(hkdfSync('sha256', key, '', 'brAIn supplier email content v1', 32));
  }

  #subject(identity: EmailIdentity): string {
    return privacySubject(this.#key, 'telegram', identity.accountId, identity.senderId);
  }

  #sealJson(tag: readonly string[], value: object): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#seal, nonce);
    cipher.setAAD(Buffer.from(JSON.stringify(tag)));
    const text = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), text]);
  }

  #open(tag: readonly string[], message: Buffer): unknown {
    const decipher = createDecipheriv('aes-256-gcm', this.#seal, message.subarray(0, 12));
    decipher.setAAD(Buffer.from(JSON.stringify(tag)));
    decipher.setAuthTag(message.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(message.subarray(28)), decipher.final()]).toString('utf8')) as unknown;
  }

  #view(subject: string, row: Row): EmailRequest {
    const payload = payloadSchema.parse(this.#open(['request', subject, row.id], row.sealed_payload));
    return { ...payload, id: row.id, briefId: row.brief_id, leadId: row.lead_id, state: row.state, version: row.version,
      sentAt: row.sent_at, expiresAt: row.expires_at };
  }

  async #tx<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  async createDraft(identity: EmailIdentity, input: EmailDraftInput): Promise<EmailRequest | null> {
    const subject = this.#subject(identity);
    const id = randomUUID();
    const payload = payloadSchema.parse({ leadName: input.leadName, to: input.to, subject: input.subject, body: input.body,
      ...(input.replyTo ? { replyTo: input.replyTo } : {}), messageId: input.messageId });
    return this.#tx(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [subject]);
      await client.query('DELETE FROM supplier_email_requests WHERE owner_subject_key = $1 AND expires_at < statement_timestamp() - make_interval(days => $2)',
        [subject, retainDays]);
      const { rows: [open] } = await client.query<{ count: string }>(
        "SELECT count(*) FROM supplier_email_requests WHERE owner_subject_key = $1 AND state <> 'cancelled'", [subject]);
      if (Number(open?.count) >= maxOpenRequests) return null;
      const { rows: [row] } = await client.query<Row>(`
        INSERT INTO supplier_email_requests (owner_subject_key, id, brief_id, lead_id, sealed_payload, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, brief_id, lead_id, state, sealed_payload, version, sent_at, expires_at
      `, [subject, id, input.briefId, input.leadId, this.#sealJson(['request', subject, id], payload), input.expiresAt]);
      return row ? this.#view(subject, row) : null;
    });
  }

  async get(identity: EmailIdentity, id: string): Promise<EmailRequest | null> {
    if (!z.uuid().safeParse(id).success) return null;
    const subject = this.#subject(identity);
    const { rows: [row] } = await this.pool.query<Row>(`
      SELECT id, brief_id, lead_id, state, sealed_payload, version, sent_at, expires_at FROM supplier_email_requests
      WHERE owner_subject_key = $1 AND id = $2
    `, [subject, id]);
    return row ? this.#view(subject, row) : null;
  }

  async list(identity: EmailIdentity): Promise<EmailRequest[]> {
    const subject = this.#subject(identity);
    const { rows } = await this.pool.query<Row>(`
      SELECT id, brief_id, lead_id, state, sealed_payload, version, sent_at, expires_at FROM supplier_email_requests
      WHERE owner_subject_key = $1 AND state <> 'cancelled' ORDER BY created_at DESC LIMIT $2
    `, [subject, maxOpenRequests]);
    return rows.map((row) => this.#view(subject, row));
  }

  async edit(identity: EmailIdentity, id: string, version: number, body: string): Promise<EmailRequest | null> {
    const subject = this.#subject(identity);
    return this.#tx(async (client) => {
      const { rows: [row] } = await client.query<Row>(`
        SELECT id, brief_id, lead_id, state, sealed_payload, version, sent_at, expires_at FROM supplier_email_requests
        WHERE owner_subject_key = $1 AND id = $2 FOR UPDATE
      `, [subject, id]);
      if (!row || row.state !== 'draft' || row.version !== version || row.expires_at <= this.clock()) return null;
      const payload = payloadSchema.parse({ ...this.#view(subject, row), body });
      const { rows: [saved] } = await client.query<Row>(`
        UPDATE supplier_email_requests SET sealed_payload = $3, version = version + 1, updated_at = statement_timestamp()
        WHERE owner_subject_key = $1 AND id = $2
        RETURNING id, brief_id, lead_id, state, sealed_payload, version, sent_at, expires_at
      `, [subject, id, this.#sealJson(['request', subject, id], payload)]);
      return saved ? this.#view(subject, saved) : null;
    });
  }

  async cancel(identity: EmailIdentity, id: string): Promise<boolean> {
    const result = await this.pool.query(`
      UPDATE supplier_email_requests SET state = 'cancelled', updated_at = statement_timestamp()
      WHERE owner_subject_key = $1 AND id = $2 AND state = 'draft'
    `, [this.#subject(identity), id]);
    return result.rowCount === 1;
  }

  /** Atomic: draft at this exact version, under the daily limit, becomes 'sending'. A second tap finds 'sending' and is stale. */
  async claim(identity: EmailIdentity, id: string, version: number, perDay: number): Promise<SendClaim> {
    const subject = this.#subject(identity);
    return this.#tx(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [subject]);
      const { rows: [row] } = await client.query<Row>(`
        SELECT id, brief_id, lead_id, state, sealed_payload, version, sent_at, expires_at FROM supplier_email_requests
        WHERE owner_subject_key = $1 AND id = $2 FOR UPDATE
      `, [subject, id]);
      if (!row) return { kind: 'stale', request: null } as const;
      if (row.state !== 'draft' || row.version !== version || row.expires_at <= this.clock()) {
        return { kind: 'stale', request: this.#view(subject, row) } as const;
      }
      const { rows: [used] } = await client.query<{ count: string }>(`
        SELECT count(*) FROM supplier_email_requests
        WHERE owner_subject_key = $1 AND sent_at > statement_timestamp() - interval '24 hours'
      `, [subject]);
      if (Number(used?.count) >= perDay) return { kind: 'limit' } as const;
      const { rows: [claimed] } = await client.query<Row>(`
        UPDATE supplier_email_requests SET state = 'sending', sent_at = statement_timestamp(), updated_at = statement_timestamp()
        WHERE owner_subject_key = $1 AND id = $2
        RETURNING id, brief_id, lead_id, state, sealed_payload, version, sent_at, expires_at
      `, [subject, id]);
      return claimed ? { kind: 'claimed', request: this.#view(subject, claimed) } as const : { kind: 'stale', request: null } as const;
    });
  }

  async finish(identity: EmailIdentity, id: string,
    result: { state: 'sent'; gmailId: string; threadId: string } | { state: 'failed' | 'unknown' }): Promise<void> {
    const subject = this.#subject(identity);
    await this.#tx(async (client) => {
      const { rows: [row] } = await client.query<Row>(`
        SELECT id, brief_id, lead_id, state, sealed_payload, version, sent_at, expires_at FROM supplier_email_requests
        WHERE owner_subject_key = $1 AND id = $2 AND state = 'sending' FOR UPDATE
      `, [subject, id]);
      if (!row) return;
      const payload = payloadSchema.parse({ ...this.#view(subject, row),
        ...(result.state === 'sent' ? { gmailId: result.gmailId, threadId: result.threadId } : {}) });
      // A failed send does not use up the daily allowance: only attempts that may have reached Gmail count.
      await client.query(`
        UPDATE supplier_email_requests SET state = $3, sealed_payload = $4, updated_at = statement_timestamp(),
          sent_at = CASE WHEN $3 = 'failed' THEN NULL ELSE sent_at END,
          expires_at = GREATEST(expires_at, statement_timestamp() + make_interval(days => $5))
        WHERE owner_subject_key = $1 AND id = $2
      `, [subject, id, result.state, this.#sealJson(['request', subject, id], payload), draftDays * 4]);
    });
  }

  async countReply(identity: EmailIdentity, id: string): Promise<void> {
    const subject = this.#subject(identity);
    await this.#tx(async (client) => {
      const { rows: [row] } = await client.query<Row>(`
        SELECT id, brief_id, lead_id, state, sealed_payload, version, sent_at, expires_at FROM supplier_email_requests
        WHERE owner_subject_key = $1 AND id = $2 FOR UPDATE
      `, [subject, id]);
      if (!row) return;
      const view = this.#view(subject, row);
      const payload = payloadSchema.parse({ ...view, replies: Math.min(24, view.replies + 1) });
      await client.query('UPDATE supplier_email_requests SET sealed_payload = $3 WHERE owner_subject_key = $1 AND id = $2',
        [subject, id, this.#sealJson(['request', subject, id], payload)]);
    });
  }

  async saveInbound(identity: EmailIdentity, input: z.infer<typeof inboundSchema>, requestId?: string): Promise<string> {
    const subject = this.#subject(identity);
    const id = randomUUID();
    const payload = inboundSchema.parse(input);
    await this.#tx(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [subject]);
      await client.query('DELETE FROM supplier_email_inbound WHERE owner_subject_key = $1 AND expires_at < statement_timestamp()', [subject]);
      await client.query(`
        DELETE FROM supplier_email_inbound WHERE owner_subject_key = $1 AND id IN (
          SELECT id FROM supplier_email_inbound WHERE owner_subject_key = $1 ORDER BY created_at DESC OFFSET 9)
      `, [subject]);
      await client.query(`
        INSERT INTO supplier_email_inbound (owner_subject_key, id, request_id, sealed_payload, expires_at)
        VALUES ($1, $2, $3, $4, statement_timestamp() + make_interval(mins => $5))
      `, [subject, id, requestId ?? null, this.#sealJson(['inbound', subject, id], payload), inboundMinutes]);
    });
    return id;
  }

  async getInbound(identity: EmailIdentity, id: string): Promise<InboundReply | null> {
    if (!z.uuid().safeParse(id).success) return null;
    const subject = this.#subject(identity);
    const { rows: [row] } = await this.pool.query<InboundRow>(`
      SELECT id, request_id, sealed_payload FROM supplier_email_inbound
      WHERE owner_subject_key = $1 AND id = $2 AND expires_at > statement_timestamp()
    `, [subject, id]);
    return row ? { ...inboundSchema.parse(this.#open(['inbound', subject, row.id], row.sealed_payload)), id: row.id, requestId: row.request_id } : null;
  }

  async bindInbound(identity: EmailIdentity, id: string, requestId: string, terms?: unknown): Promise<boolean> {
    const subject = this.#subject(identity);
    const current = await this.getInbound(identity, id);
    if (!current) return false;
    const { id: _id, requestId: _request, ...rest } = current;
    const result = await this.pool.query(`
      UPDATE supplier_email_inbound SET request_id = $3, sealed_payload = $4
      WHERE owner_subject_key = $1 AND id = $2 AND expires_at > statement_timestamp()
    `, [subject, id, requestId, this.#sealJson(['inbound', subject, id], inboundSchema.parse({ ...rest, ...(terms === undefined ? {} : { terms }) }))]);
    return result.rowCount === 1;
  }

  async deleteInbound(identity: EmailIdentity, id: string): Promise<void> {
    await this.pool.query('DELETE FROM supplier_email_inbound WHERE owner_subject_key = $1 AND id = $2', [this.#subject(identity), id]);
  }
}
