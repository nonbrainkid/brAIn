import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { mandatePayloadSchema, type MandatePayload } from './negotiation-rules.js';
import { privacySubject } from './telegram-privacy.js';

export type NegotiationIdentity = { accountId: string; senderId: string };
export const mandateStates = ['proposed', 'active', 'paused', 'stopped', 'expired', 'completed'] as const;
export type MandateState = typeof mandateStates[number];
export const openMandateStates: readonly MandateState[] = ['proposed', 'active', 'paused'];

export type Mandate = MandatePayload & {
  id: string; briefId: string; state: MandateState; version: number; deadline: Date; confirmedAt: Date | null; createdAt: Date;
};

const auditDetailSchema = z.object({
  leadId: z.string().max(80).optional(),
  leadName: z.string().max(100).optional(),
  amountKzt: z.int().min(0).max(100_000_000).optional(),
  quoteKzt: z.int().min(0).max(100_000_000).optional(),
  round: z.int().min(0).max(10).optional(),
  requestId: z.uuid().optional(),
  reason: z.string().max(60).optional(),
  count: z.int().min(0).max(100).optional(),
});
export type AuditDetail = z.infer<typeof auditDetailSchema>;
export type AuditInput = { kind: string; autonomous: boolean; sent?: boolean; detail?: AuditDetail };
export type AuditEntry = { kind: string; autonomous: boolean; sent: boolean; at: Date; detail: AuditDetail };

export type ProposeResult = { kind: 'created'; mandate: Mandate } | { kind: 'busy'; mandate: Mandate } | { kind: 'limit' };

/** Persistence only. Every decision about what may be sent lives in negotiation-rules.ts and negotiation.ts. */
export interface NegotiationStoreApi {
  propose(identity: NegotiationIdentity, input: { briefId: string; deadline: Date; payload: MandatePayload }): Promise<ProposeResult>;
  get(identity: NegotiationIdentity, id: string): Promise<Mandate | null>;
  list(identity: NegotiationIdentity, states: readonly MandateState[]): Promise<Mandate[]>;
  /** Compare-and-set on version. Returns null when the mandate changed, so the caller rereads and decides again. */
  update(identity: NegotiationIdentity, id: string, version: number,
    next: { state?: MandateState; payload?: MandatePayload; confirm?: boolean }): Promise<Mandate | null>;
  audit(identity: NegotiationIdentity, mandateId: string, entry: AuditInput): Promise<void>;
  auditLog(identity: NegotiationIdentity, mandateId: string, limit?: number): Promise<AuditEntry[]>;
  /** Emails brAIn sent on its own (any mandate of this owner) since the given time. */
  sentSince(identity: NegotiationIdentity, since: Date): Promise<number>;
}

type Row = { id: string; brief_id: string; state: MandateState; sealed_payload: Buffer; version: number; deadline: Date;
  confirmed_at: Date | null; created_at: Date };
const columns = 'id, brief_id, state, sealed_payload, version, deadline, confirmed_at, created_at';
const maxOpenMandates = 10;
const retainDays = 30;

export async function deleteNegotiations(db: Pick<Pool, 'query'>, subjectKey: string): Promise<void> {
  await db.query('DELETE FROM negotiation_audit WHERE owner_subject_key = $1', [subjectKey]);
  await db.query('DELETE FROM negotiation_mandates WHERE owner_subject_key = $1', [subjectKey]);
}

export class NegotiationStore implements NegotiationStoreApi {
  readonly #key: Buffer;
  readonly #seal: Buffer;

  constructor(private readonly pool: Pool, key: Buffer) {
    if (key.length !== 32) throw new Error('Supplier negotiation requires a 32-byte encryption key');
    this.#key = Buffer.from(key);
    this.#seal = Buffer.from(hkdfSync('sha256', key, '', 'brAIn supplier negotiation v1', 32));
  }

  #subject(identity: NegotiationIdentity): string {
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

  #view(subject: string, row: Row): Mandate {
    const payload = mandatePayloadSchema.parse(this.#open(['mandate', subject, row.id], row.sealed_payload));
    return { ...payload, id: row.id, briefId: row.brief_id, state: row.state, version: row.version, deadline: row.deadline,
      confirmedAt: row.confirmed_at, createdAt: row.created_at };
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

  async propose(identity: NegotiationIdentity, input: { briefId: string; deadline: Date; payload: MandatePayload }): Promise<ProposeResult> {
    const subject = this.#subject(identity);
    const payload = mandatePayloadSchema.parse(input.payload);
    const id = randomUUID();
    return this.#tx(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`negotiation:${subject}`]);
      const { rows: [open] } = await client.query<Row>(`
        SELECT ${columns} FROM negotiation_mandates
        WHERE owner_subject_key = $1 AND brief_id = $2 AND state IN ('active', 'paused')
      `, [subject, input.briefId]);
      if (open) return { kind: 'busy', mandate: this.#view(subject, open) } as const;
      // An unconfirmed proposal for the same brief is replaced: it never authorised anything.
      await client.query("DELETE FROM negotiation_mandates WHERE owner_subject_key = $1 AND brief_id = $2 AND state = 'proposed'",
        [subject, input.briefId]);
      const { rows: [count] } = await client.query<{ count: string }>(`
        SELECT count(*) FROM negotiation_mandates WHERE owner_subject_key = $1 AND state IN ('proposed', 'active', 'paused')
      `, [subject]);
      if (Number(count?.count) >= maxOpenMandates) return { kind: 'limit' } as const;
      const { rows: [row] } = await client.query<Row>(`
        INSERT INTO negotiation_mandates (owner_subject_key, id, brief_id, sealed_payload, deadline)
        VALUES ($1, $2, $3, $4, $5) RETURNING ${columns}
      `, [subject, id, input.briefId, this.#sealJson(['mandate', subject, id], payload), input.deadline]);
      return { kind: 'created', mandate: this.#view(subject, row!) } as const;
    });
  }

  async get(identity: NegotiationIdentity, id: string): Promise<Mandate | null> {
    if (!z.uuid().safeParse(id).success) return null;
    const subject = this.#subject(identity);
    const { rows: [row] } = await this.pool.query<Row>(`SELECT ${columns} FROM negotiation_mandates WHERE owner_subject_key = $1 AND id = $2`,
      [subject, id]);
    return row ? this.#view(subject, row) : null;
  }

  async list(identity: NegotiationIdentity, states: readonly MandateState[]): Promise<Mandate[]> {
    const subject = this.#subject(identity);
    const { rows } = await this.pool.query<Row>(`
      SELECT ${columns} FROM negotiation_mandates WHERE owner_subject_key = $1 AND state = ANY($2::text[])
      ORDER BY created_at DESC LIMIT 20
    `, [subject, [...states]]);
    return rows.map((row) => this.#view(subject, row));
  }

  async update(identity: NegotiationIdentity, id: string, version: number,
    next: { state?: MandateState; payload?: MandatePayload; confirm?: boolean }): Promise<Mandate | null> {
    const subject = this.#subject(identity);
    const sealed = next.payload ? this.#sealJson(['mandate', subject, id], mandatePayloadSchema.parse(next.payload)) : null;
    const { rows: [row] } = await this.pool.query<Row>(`
      UPDATE negotiation_mandates SET state = COALESCE($4, state), sealed_payload = COALESCE($5, sealed_payload),
        confirmed_at = CASE WHEN $6 THEN statement_timestamp() ELSE confirmed_at END,
        version = version + 1, updated_at = statement_timestamp()
      WHERE owner_subject_key = $1 AND id = $2 AND version = $3 RETURNING ${columns}
    `, [subject, id, version, next.state ?? null, sealed, next.confirm === true]);
    return row ? this.#view(subject, row) : null;
  }

  async audit(identity: NegotiationIdentity, mandateId: string, entry: AuditInput): Promise<void> {
    const subject = this.#subject(identity);
    if (!/^[a-z_]{1,40}$/u.test(entry.kind)) throw new Error('Invalid negotiation audit kind');
    const detail = auditDetailSchema.parse(entry.detail ?? {});
    await this.pool.query(`
      INSERT INTO negotiation_audit (owner_subject_key, mandate_id, kind, autonomous, sent, sealed_detail)
      VALUES ($1, $2, $3, $4, $5, $6)
    `, [subject, mandateId, entry.kind, entry.autonomous, entry.sent === true,
      this.#sealJson(['audit', subject, mandateId, entry.kind], detail)]);
  }

  async auditLog(identity: NegotiationIdentity, mandateId: string, limit = 40): Promise<AuditEntry[]> {
    const subject = this.#subject(identity);
    const { rows } = await this.pool.query<{ kind: string; autonomous: boolean; sent: boolean; sealed_detail: Buffer; created_at: Date }>(`
      SELECT kind, autonomous, sent, sealed_detail, created_at FROM (
        SELECT * FROM negotiation_audit WHERE owner_subject_key = $1 AND mandate_id = $2 ORDER BY seq DESC LIMIT $3
      ) recent ORDER BY seq
    `, [subject, mandateId, Math.max(1, Math.min(limit, 200))]);
    return rows.map((row) => ({ kind: row.kind, autonomous: row.autonomous, sent: row.sent, at: row.created_at,
      detail: auditDetailSchema.parse(this.#open(['audit', subject, mandateId, row.kind], row.sealed_detail)) }));
  }

  async sentSince(identity: NegotiationIdentity, since: Date): Promise<number> {
    const { rows: [row] } = await this.pool.query<{ count: string }>(`
      SELECT count(*) FROM negotiation_audit WHERE owner_subject_key = $1 AND sent AND created_at > $2
    `, [this.#subject(identity), since]);
    return Number(row?.count ?? 0);
  }

  /** Ends mandates whose deadline passed long ago and drops closed ones (with their audit trail) after the retention. */
  async purge(): Promise<void> {
    await this.pool.query(`
      DELETE FROM negotiation_mandates
      WHERE (state IN ('stopped', 'expired', 'completed') AND updated_at < statement_timestamp() - make_interval(days => $1))
        OR (state = 'proposed' AND created_at < statement_timestamp() - interval '1 day')
        OR deadline < statement_timestamp() - make_interval(days => $1 * 2)
    `, [retainDays]);
  }
}
