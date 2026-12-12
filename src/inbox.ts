import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { ChannelEvent } from './channels.js';

export const MAX_ATTEMPTS = 5;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

interface ClaimedRow {
  id: string;
  provider: ChannelEvent['provider'];
  account_id: string;
  event_id: string;
  sealed_event: Buffer;
}

export interface InboxJob {
  id: string;
  leaseId: string;
  event: ChannelEvent;
}

export type AcceptedReplyKind = 'setup' | 'agent-text' | 'agent-voice' | 'confirmation' | 'input-provider-error' | 'note-lookup';

function eventBinding(provider: string, accountId: string, eventId: string): Buffer {
  return Buffer.from(JSON.stringify(['brAIn ingress v1', provider, accountId, eventId]));
}

export class Inbox {
  readonly #pool: Pool;
  readonly #key: Buffer;
  readonly #identitySecret: Buffer;

  constructor(pool: Pool, key: Buffer) {
    if (key.length !== 32) throw new Error('Inbox requires a 32-byte encryption key.');
    this.#pool = pool;
    this.#key = Buffer.from(key);
    this.#identitySecret = Buffer.from(hkdfSync('sha256', key, '', 'brAIn inbox identity v1', 32));
  }

  async enqueue(event: ChannelEvent): Promise<void> {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.#key, nonce);
    cipher.setAAD(eventBinding(event.provider, event.accountId, event.eventId));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(event), 'utf8'), cipher.final()]);
    const sealedEvent = Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
    const identity = createHmac('sha256', this.#identitySecret)
      .update(JSON.stringify([event.provider, event.accountId, event.senderId]))
      .digest();

    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      // Assign IDs in commit order for each sender so later jobs cannot overtake earlier ones.
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [identity.readBigInt64BE().toString()]);
      await client.query(`
        INSERT INTO ingress_inbox (provider, account_id, event_id, identity_key, sealed_event)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (provider, account_id, event_id) DO NOTHING
      `, [event.provider, event.accountId, event.eventId, identity, sealedEvent]);
      await client.query('COMMIT');
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        client.release(true);
        throw error;
      }
      client.release();
      throw error;
    }
    client.release();
  }

  async claim(route?: { provider: ChannelEvent['provider']; accountId: string }): Promise<InboxJob | null> {
    const leaseId = randomUUID();
    const routeCondition = route ? 'AND queued.provider = $3 AND queued.account_id = $4' : '';
    const params = route ? [MAX_ATTEMPTS, leaseId, route.provider, route.accountId] : [MAX_ATTEMPTS, leaseId];
    const { rows } = await this.#pool.query<ClaimedRow>(`
      WITH candidate AS (
        SELECT queued.id
        FROM ingress_inbox AS queued
        WHERE queued.sealed_event IS NOT NULL
          ${routeCondition}
          AND queued.available_at <= statement_timestamp()
          AND queued.content_expires_at > statement_timestamp()
          AND (queued.lease_until IS NULL OR queued.lease_until <= statement_timestamp())
          AND queued.attempts < $1
          AND NOT EXISTS (
            SELECT 1 FROM ingress_inbox AS earlier
            WHERE earlier.identity_key = queued.identity_key
              AND earlier.id < queued.id
              AND earlier.sealed_event IS NOT NULL
              AND earlier.content_expires_at > statement_timestamp()
              AND (earlier.lease_until > statement_timestamp()
                OR (earlier.attempts < $1 AND earlier.available_at < earlier.content_expires_at))
          )
        ORDER BY queued.available_at, queued.id
        LIMIT 1
        FOR UPDATE OF queued SKIP LOCKED
      )
      UPDATE ingress_inbox AS queued
      SET lease_id = $2,
          lease_until = LEAST(statement_timestamp() + interval '1 minute', queued.content_expires_at),
          attempts = queued.attempts + 1
      FROM candidate
      WHERE queued.id = candidate.id
      RETURNING queued.id::text, queued.provider, queued.account_id, queued.event_id, queued.sealed_event
    `, params);
    const row = rows[0];
    if (!row) return null;

    const nonce = row.sealed_event.subarray(0, NONCE_BYTES);
    const tag = row.sealed_event.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES);
    const encrypted = row.sealed_event.subarray(NONCE_BYTES + TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', this.#key, nonce);
    decipher.setAAD(eventBinding(row.provider, row.account_id, row.event_id));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    return { id: row.id, leaseId, event: JSON.parse(plaintext.toString('utf8')) as ChannelEvent };
  }

  async complete(id: string, leaseId: string): Promise<void> {
    await this.#pool.query(`
      UPDATE ingress_inbox
      SET sealed_event = NULL, lease_id = NULL, lease_until = NULL
      WHERE id = $1 AND lease_id = $2 AND lease_until > statement_timestamp()
    `, [id, leaseId]);
  }

  async completeWithReply(id: string, leaseId: string, kind: AcceptedReplyKind, providerSentAt?: string): Promise<void> {
    const epoch = providerSentAt ? Date.parse(providerSentAt) : NaN;
    const sentAt = Number.isFinite(epoch) ? new Date(epoch) : null;
    await this.#pool.query(`
      UPDATE ingress_inbox SET sealed_event = NULL, lease_id = NULL, lease_until = NULL,
        reply_accepted_at = statement_timestamp(), reply_kind = $3,
        provider_message_age_ms = CASE
          WHEN $4::timestamptz IS NOT NULL AND $4::timestamptz <= statement_timestamp()
               AND $4::timestamptz >= statement_timestamp() - interval '24 hours'
          THEN floor(extract(epoch FROM (statement_timestamp() - $4::timestamptz)) * 1000)::integer
          ELSE NULL
        END
      WHERE id = $1 AND lease_id = $2 AND lease_until > statement_timestamp()
        AND reply_accepted_at IS NULL
    `, [id, leaseId, kind, sentAt]);
  }

  async renew(id: string, leaseId: string): Promise<boolean> {
    const result = await this.#pool.query(`
      UPDATE ingress_inbox
      SET lease_until = LEAST(statement_timestamp() + interval '1 minute', content_expires_at)
      WHERE id = $1 AND lease_id = $2 AND lease_until > statement_timestamp()
    `, [id, leaseId]);
    return result.rowCount === 1;
  }

  async reserveReplyDispatch(id: string, leaseId: string): Promise<boolean> {
    // A send may already have happened when a worker loses its lease or crashes.
    // Only a definitive rejection may make this job available again.
    const result = await this.#pool.query(`
      UPDATE ingress_inbox SET available_at = content_expires_at
      WHERE id = $1 AND lease_id = $2 AND lease_until > statement_timestamp()
        AND sealed_event IS NOT NULL AND available_at < content_expires_at
    `, [id, leaseId]);
    return result.rowCount === 1;
  }

  async retry(id: string, leaseId: string, minDelaySeconds = 0, { keepLeaseIfExhausted = false } = {}): Promise<boolean> {
    const providerDelay = Number.isFinite(minDelaySeconds)
      ? Math.max(0, Math.min(Math.ceil(minDelaySeconds), 900))
      : 0;
    const retryAt = "statement_timestamp() + GREATEST(power(2, attempts), $4) * interval '1 second'";
    const result = await this.#pool.query(`
      UPDATE ingress_inbox
      SET sealed_event = CASE WHEN attempts >= $3 THEN NULL ELSE sealed_event END,
          available_at = LEAST(content_expires_at, ${retryAt}),
          lease_id = NULL,
          lease_until = NULL
      WHERE id = $1 AND lease_id = $2 AND lease_until > statement_timestamp()
        AND (NOT $5::boolean OR (attempts < $3 AND ${retryAt} < content_expires_at))
    `, [id, leaseId, MAX_ATTEMPTS, providerDelay, keepLeaseIfExhausted]);
    return result.rowCount === 1;
  }

  async purge(): Promise<void> {
    await this.#pool.query(`
      UPDATE ingress_inbox
      SET sealed_event = NULL, lease_id = NULL, lease_until = NULL
      WHERE sealed_event IS NOT NULL
        AND (content_expires_at <= statement_timestamp()
          OR (attempts >= $1 AND lease_until <= statement_timestamp()))
    `, [MAX_ATTEMPTS]);
    await this.#pool.query('DELETE FROM ingress_inbox WHERE dedupe_until <= statement_timestamp()');
  }
}
