import { createHmac, hkdfSync, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { ChannelEvent } from './channels.js';
import { deleteGoogleConnectionInTransaction } from './google-oauth.js';
import { deleteNotionConnectionInTransaction, type NotionConnectionIdentity } from './notion-oauth.js';
import { deleteSecondBrainData } from './second-brain.js';

const erasureCommand = /^\/delete-my-data(?:@[\w_]+)?$/u;
const confirmationCode = /^erase:[A-Za-z0-9_-]{22}$/;

function derive(key: Buffer, purpose: string): Buffer {
  return Buffer.from(hkdfSync('sha256', key, '', purpose, 32));
}

function identityHash(key: Buffer, parts: string[]): Buffer {
  return createHmac('sha256', key).update(JSON.stringify(parts)).digest();
}

export function privacySubject(key: Buffer, provider: ChannelEvent['provider'], accountId: string, senderId: string): string {
  return identityHash(derive(key, 'brAIn erasure subject v1'), [provider, accountId, senderId]).toString('hex');
}

function ownerIdentity(event: ChannelEvent): NotionConnectionIdentity | null {
  if (event.provider !== 'telegram' || event.provenance !== 'direct' || event.chatId !== event.senderId
      || !/^[1-9]\d{0,19}$/.test(event.senderId) || !event.accountId || event.accountId.length > 128) return null;
  return { accountId: event.accountId, senderId: event.senderId };
}

export class TelegramPrivacy {
  readonly #key: Buffer;
  readonly #confirmationKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer) {
    if (key.length !== 32) throw new Error('Invalid Telegram privacy key');
    this.#key = Buffer.from(key);
    this.#confirmationKey = derive(key, 'brAIn erasure confirmation v1');
  }

  async begin(event: ChannelEvent): Promise<{ text: string; data: string }> {
    const identity = ownerIdentity(event);
    if (!identity || event.input.kind !== 'text' || !erasureCommand.test(event.input.text.trim())) {
      throw new Error('Erasure requires a direct private Telegram command');
    }
    const data = `erase:${randomBytes(16).toString('base64url')}`;
    const subject = this.#subject(identity);
    await this.pool.query(`
      INSERT INTO telegram_erasure_confirmations (subject_key, confirmation_hash, expires_at)
      VALUES ($1, $2, statement_timestamp() + interval '10 minutes')
      ON CONFLICT (subject_key) DO UPDATE
        SET confirmation_hash = EXCLUDED.confirmation_hash, expires_at = EXCLUDED.expires_at
    `, [subject, this.#confirmation(event, data)]);
    return { text: 'Delete brAIn settings, history, notes and saved Google and Notion access for this Telegram account? Confirm within 10 minutes.', data };
  }

  async erase(event: ChannelEvent, callbackData: string, excludeInboxId: string): Promise<boolean> {
    const identity = ownerIdentity(event);
    if (!identity || event.input.kind !== 'decision' || event.input.data !== callbackData || !confirmationCode.test(callbackData)
        || !/^[1-9]\d{0,18}$/.test(excludeInboxId) || BigInt(excludeInboxId) > (2n ** 63n - 1n)) return false;

    const principal = [event.provider, identity.accountId, identity.senderId];
    const queueIdentity = identityHash(derive(this.#key, 'brAIn inbox identity v1'), principal);
    const subject = this.#subject(identity);
    return this.#transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [subject]);
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [queueIdentity.readBigInt64BE().toString()]);
      const processing = await client.query(`
        SELECT id FROM ingress_inbox WHERE id = $1 AND provider = 'telegram' AND account_id = $2
          AND event_id = $3 AND identity_key = $4 AND sealed_event IS NOT NULL AND lease_until > statement_timestamp()
        FOR UPDATE
      `, [excludeInboxId, event.accountId, event.eventId, queueIdentity]);
      if (processing.rowCount !== 1) return false;

      const consumed = await client.query(`
        DELETE FROM telegram_erasure_confirmations WHERE subject_key = $1
          AND confirmation_hash = $2 AND expires_at > statement_timestamp()
        RETURNING subject_key
      `, [subject, this.#confirmation(event, callbackData)]);
      if (consumed.rowCount !== 1) return false;

      await this.#deleteStoredData(client, identity, event.chatId, subject, queueIdentity, excludeInboxId);
      await client.query(`
        INSERT INTO telegram_erased_subjects (subject_key) VALUES ($1)
        ON CONFLICT (subject_key) DO UPDATE SET erased_at = statement_timestamp()
      `, [subject]);
      return true;
    });
  }

  async hasErased(identity: NotionConnectionIdentity): Promise<boolean> {
    return await this.erasedAt(identity) !== null;
  }

  async erasedAt(identity: NotionConnectionIdentity): Promise<Date | null> {
    const { rows: [row] } = await this.pool.query<{ erased_at: Date }>(
      'SELECT erased_at FROM telegram_erased_subjects WHERE subject_key = $1', [this.#subject(identity)],
    );
    return row?.erased_at ?? null;
  }

  async purge(): Promise<void> {
    await this.pool.query('DELETE FROM telegram_erasure_confirmations WHERE expires_at <= statement_timestamp()');
  }

  async #deleteStoredData(client: PoolClient, identity: NotionConnectionIdentity, chatId: string, subject: string,
    queueIdentity: Buffer, excludeInboxId: string): Promise<void> {
    await deleteNotionConnectionInTransaction(client, this.#key, identity);
    await deleteGoogleConnectionInTransaction(client, this.#key, identity);
    await deleteSecondBrainData(client, subject);
    const { accountId, senderId } = identity;
    const profileOwner = identityHash(derive(this.#key, 'brAIn profile owner v1'), [accountId, senderId]).toString('hex');
    const usageOwner = identityHash(derive(this.#key, 'brAIn usage owner v1'), ['telegram', accountId, senderId]).toString('hex');
    const chatPrincipal = ['telegram', accountId, chatId, senderId];
    const legacyActionOwner = identityHash(derive(this.#key, 'brAIn action owner v1'), chatPrincipal).toString('hex');
    const legacyClarificationOwner = identityHash(derive(this.#key, 'brAIn clarification owner v1'), chatPrincipal).toString('hex');
    const legacyConversationOwner = identityHash(derive(this.#key, 'brAIn conversation identity v1'), chatPrincipal).toString('hex');

    await client.query('DELETE FROM telegram_profiles WHERE owner_key = $1', [profileOwner]);
    await client.query(`
      DELETE FROM ingress_inbox WHERE provider = 'telegram' AND account_id = $1 AND identity_key = $2 AND id <> $3
    `, [accountId, queueIdentity, excludeInboxId]);
    await client.query('DELETE FROM notion_actions WHERE subject_key = $1 OR owner_key = $2', [subject, legacyActionOwner]);
    await client.query('DELETE FROM pending_clarifications WHERE subject_key = $1 OR owner_key = $2', [subject, legacyClarificationOwner]);
    await client.query('DELETE FROM conversation_memory WHERE subject_key = $1 OR owner_key = $2', [subject, legacyConversationOwner]);
    await client.query('DELETE FROM model_usage WHERE owner_key = $1', [usageOwner]);
    await client.query('DELETE FROM model_request_limits WHERE owner_key = $1', [usageOwner]);
    await client.query('DELETE FROM reminder_deliveries WHERE subject_key = $1', [subject]);
    await client.query('UPDATE subscription_access SET sealed_sender = NULL WHERE subject_key = $1', [subject]);
  }

  async #transaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        discard = true;
      }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  #subject(identity: NotionConnectionIdentity): string {
    return privacySubject(this.#key, 'telegram', identity.accountId, identity.senderId);
  }

  #confirmation(event: ChannelEvent, data: string): string {
    return identityHash(this.#confirmationKey, [event.provider, event.accountId, event.chatId, event.senderId, data]).toString('hex');
  }
}
