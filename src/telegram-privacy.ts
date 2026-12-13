import { createHmac, hkdfSync, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { deleteChannelIdentities } from './channel-accounts.js';
import type { ChannelEvent } from './channels.js';
import { deleteEventBookings } from './event-booking-store.js';
import { deleteEventProviderListings } from './event-provider-listings.js';
import { deleteEventSourcing } from './event-sourcing-store.js';
import { deleteEventSuppliers } from './event-supplier-store.js';
import { deleteGoogleConnectionByOwnerKey, googleConnectionOwnerKey } from './google-oauth.js';
import { deleteGroupDigests } from './group-digest-store.js';
import { deleteGroupMeetings } from './group-meeting-store.js';
import { deleteMeetingCoordination } from './meeting-coordination-store.js';
import { deleteNegotiations } from './negotiation-store.js';
import { deleteNotionConnectionByOwnerKey, notionConnectionOwnerKey, type NotionConnectionIdentity } from './notion-oauth.js';
import { deleteSecondBrainData } from './second-brain.js';
import { deleteStudyData } from './study-store.js';
import { deleteVoiceData } from './voice-session-store.js';

const erasureCommand = /^\/delete-my-data(?:@[\w_]+)?$/u;
const confirmationCode = /^erase:[A-Za-z0-9_-]{22}$/;
const pseudonymousKey = z.string().regex(/^[0-9a-f]{64}$/u);

export const telegramErasureRestoreKeysSchema = z.strictObject({
  queueIdentity: pseudonymousKey,
  googleOwner: pseudonymousKey,
  notionOwner: pseudonymousKey,
  profileOwner: pseudonymousKey,
  usageOwner: pseudonymousKey,
  legacyActionOwner: pseudonymousKey,
  legacyClarificationOwner: pseudonymousKey,
  legacyConversationOwner: pseudonymousKey,
});

export type TelegramErasureRestoreKeys = z.infer<typeof telegramErasureRestoreKeysSchema>;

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

function restoreKeys(key: Buffer, identity: NotionConnectionIdentity, queueIdentity: Buffer): TelegramErasureRestoreKeys {
  const { accountId, senderId } = identity;
  const chatPrincipal = ['telegram', accountId, senderId, senderId];
  const digest = (purpose: string, parts: string[]) => identityHash(derive(key, purpose), parts).toString('hex');
  return {
    queueIdentity: queueIdentity.toString('hex'),
    googleOwner: googleConnectionOwnerKey(key, identity),
    notionOwner: notionConnectionOwnerKey(key, identity),
    profileOwner: digest('brAIn profile owner v1', [accountId, senderId]),
    usageOwner: digest('brAIn usage owner v1', ['telegram', accountId, senderId]),
    legacyActionOwner: digest('brAIn action owner v1', chatPrincipal),
    legacyClarificationOwner: digest('brAIn clarification owner v1', chatPrincipal),
    legacyConversationOwner: digest('brAIn conversation identity v1', chatPrincipal),
  };
}

/** Run inside the live erasure transaction or while applying a receipt to an offline restore. */
export async function purgeTelegramSubject(client: Pick<PoolClient, 'query'>, subject: string,
  keys: TelegramErasureRestoreKeys, excludeInboxId?: string): Promise<void> {
  const subjectKey = pseudonymousKey.parse(subject);
  const verified = telegramErasureRestoreKeysSchema.parse(keys);
  await deleteNotionConnectionByOwnerKey(client, verified.notionOwner);
  await deleteGoogleConnectionByOwnerKey(client, verified.googleOwner);
  await deleteSecondBrainData(client, subjectKey);
  await client.query('DELETE FROM second_brain_github_grants WHERE subject_key = $1', [subjectKey]);
  // Per-owner daily counters of embedding texts (migration 054): not content, but keyed by the same subject.
  await client.query('DELETE FROM second_brain_embedding_budget WHERE subject_key = $1', [subjectKey]);
  await client.query('DELETE FROM telegram_profiles WHERE owner_key = $1', [verified.profileOwner]);
  await client.query(`
    DELETE FROM ingress_inbox WHERE provider = 'telegram' AND identity_key = $1
      AND ($2::bigint IS NULL OR id <> $2)
  `, [Buffer.from(verified.queueIdentity, 'hex'), excludeInboxId ?? null]);
  await client.query('DELETE FROM notion_actions WHERE subject_key = $1 OR owner_key = $2', [subjectKey, verified.legacyActionOwner]);
  await client.query('DELETE FROM pending_clarifications WHERE subject_key = $1 OR owner_key = $2', [subjectKey, verified.legacyClarificationOwner]);
  await client.query('DELETE FROM conversation_memory WHERE subject_key = $1 OR owner_key = $2', [subjectKey, verified.legacyConversationOwner]);
  await client.query('DELETE FROM model_usage WHERE owner_key = $1', [verified.usageOwner]);
  await client.query('DELETE FROM model_request_limits WHERE owner_key = $1', [verified.usageOwner]);
  await client.query('DELETE FROM model_daily_requests WHERE owner_key = $1', [verified.usageOwner]);
  await client.query('DELETE FROM model_daily_notices WHERE owner_key = $1', [verified.usageOwner]);
  await client.query('DELETE FROM reminder_deliveries WHERE subject_key = $1', [subjectKey]);
  await client.query('DELETE FROM one_off_reminders WHERE subject_key = $1', [subjectKey]);
  await client.query('DELETE FROM reminder_call_attempts WHERE subject_key = $1', [subjectKey]);
  await client.query('DELETE FROM reminder_call_settings WHERE subject_key = $1', [subjectKey]);
  await client.query('DELETE FROM user_memory_prompts WHERE subject_key = $1', [subjectKey]);
  await client.query('DELETE FROM user_memories WHERE subject_key = $1', [subjectKey]);
  await client.query('DELETE FROM research_prompts WHERE subject_key = $1', [subjectKey]);
  await client.query('DELETE FROM research_usage WHERE subject_key = $1', [subjectKey]);
  await client.query('DELETE FROM research_settings WHERE subject_key = $1', [subjectKey]);
  await client.query('DELETE FROM emergency_sessions WHERE subject_key = $1', [subjectKey]);
  await deleteVoiceData(client, subjectKey);
  // Study planner courses, dated items, preferences, plans, blocks and build counters (migration 064).
  await deleteStudyData(client, subjectKey);
  await client.query('DELETE FROM calendar_rsvp_watches WHERE subject_key = $1', [subjectKey]);
  await deleteMeetingCoordination(client, subjectKey);
  await deleteGroupMeetings(client, subjectKey);
  await deleteGroupDigests(client, subjectKey);
  await deleteEventSourcing(client, subjectKey);
  await client.query('DELETE FROM supplier_email_requests WHERE owner_subject_key = $1', [subjectKey]);
  await client.query('DELETE FROM supplier_email_inbound WHERE owner_subject_key = $1', [subjectKey]);
  await deleteNegotiations(client, subjectKey);
  await deleteEventSuppliers(client, subjectKey);
  await deleteEventBookings(client, subjectKey);
  await deleteEventProviderListings(client, subjectKey);
  await client.query('DELETE FROM pilot_invitations WHERE target_subject_key = $1', [subjectKey]);
  await client.query('UPDATE subscription_access SET sealed_sender = NULL WHERE subject_key = $1', [subjectKey]);
  await client.query('DELETE FROM demo_guest_destinations WHERE subject_key = $1', [subjectKey]);
  await client.query('DELETE FROM telegram_erasure_confirmations WHERE subject_key = $1', [subjectKey]);
  // WhatsApp identities owned by or linked to this account, their queued messages and link codes (migration 057).
  await deleteChannelIdentities(client, subjectKey, excludeInboxId);
}

/**
 * Erases one WhatsApp-only (synthetic) account exactly like /delete_my_data erases an account: every per-user store, its
 * queued messages and link codes, and the receipt that lets an offline restore replay the erasure. Also used by the
 * retention of guest identities (channel-accounts.ts).
 */
export async function eraseSyntheticAccount(client: Pick<PoolClient, 'query'>, key: Buffer, own: NotionConnectionIdentity,
  excludeInboxId?: string): Promise<void> {
  const subject = privacySubject(key, 'telegram', own.accountId, own.senderId);
  const keys = restoreKeys(key, own, identityHash(derive(key, 'brAIn inbox identity v1'), ['telegram', own.accountId, own.senderId]));
  await purgeTelegramSubject(client, subject, keys, excludeInboxId);
  await client.query(`
    INSERT INTO telegram_erased_subjects (subject_key, restore_keys) VALUES ($1, $2::jsonb)
    ON CONFLICT (subject_key) DO UPDATE SET erased_at = statement_timestamp(), restore_keys = EXCLUDED.restore_keys
  `, [subject, keys]);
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
    return { text: 'Delete brAIn settings, history, notes and saved Google, Notion and GitHub access for this Telegram account? Confirm within 10 minutes.', data };
  }

  /**
   * `queued` names the inbox message being processed when it differs from the canonical event: a WhatsApp Cloud API
   * message that runs as its WhatsApp-only account. Linked WhatsApp identities are erased with the account, including
   * the data of their own WhatsApp-only account from before the link.
   */
  async erase(event: ChannelEvent, callbackData: string, excludeInboxId: string,
    queued?: { provider: ChannelEvent['provider']; accountId: string; eventId: string; senderId: string }): Promise<boolean> {
    const identity = ownerIdentity(event);
    if (!identity || event.input.kind !== 'decision' || event.input.data !== callbackData || !confirmationCode.test(callbackData)
        || !/^[1-9]\d{0,18}$/.test(excludeInboxId) || BigInt(excludeInboxId) > (2n ** 63n - 1n)) return false;

    const principal = [event.provider, identity.accountId, identity.senderId];
    const inboxIdentityKey = derive(this.#key, 'brAIn inbox identity v1');
    const queueIdentity = identityHash(inboxIdentityKey, principal);
    const source = queued ?? { provider: 'telegram' as const, accountId: event.accountId, eventId: event.eventId, senderId: identity.senderId };
    const sourceIdentity = queued ? identityHash(inboxIdentityKey, [queued.provider, queued.accountId, queued.senderId]) : queueIdentity;
    const subject = this.#subject(identity);
    return this.#transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [subject]);
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [sourceIdentity.readBigInt64BE().toString()]);
      const processing = await client.query(`
        SELECT id FROM ingress_inbox WHERE id = $1 AND provider = $5 AND account_id = $2
          AND event_id = $3 AND identity_key = $4 AND sealed_event IS NOT NULL AND lease_until > statement_timestamp()
        FOR UPDATE
      `, [excludeInboxId, source.accountId, source.eventId, sourceIdentity, source.provider]);
      if (processing.rowCount !== 1) return false;

      const consumed = await client.query(`
        DELETE FROM telegram_erasure_confirmations WHERE subject_key = $1
          AND confirmation_hash = $2 AND expires_at > statement_timestamp()
        RETURNING subject_key
      `, [subject, this.#confirmation(event, callbackData)]);
      if (consumed.rowCount !== 1) return false;

      const linked = await client.query<{ own_sender_id: string }>(
        'SELECT own_sender_id FROM channel_identities WHERE linked_subject_key = $1', [subject]);
      for (const { own_sender_id: ownSender } of linked.rows) {
        await eraseSyntheticAccount(client, this.#key, { accountId: identity.accountId, senderId: ownSender }, excludeInboxId);
      }
      const keys = restoreKeys(this.#key, identity, queueIdentity);
      await purgeTelegramSubject(client, subject, keys, excludeInboxId);
      await client.query(`
        INSERT INTO telegram_erased_subjects (subject_key, restore_keys) VALUES ($1, $2::jsonb)
        ON CONFLICT (subject_key) DO UPDATE SET erased_at = statement_timestamp(), restore_keys = EXCLUDED.restore_keys
      `, [subject, keys]);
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
