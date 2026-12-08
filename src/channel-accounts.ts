import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { eraseSyntheticAccount, privacySubject } from './telegram-privacy.js';
import type { WhatsAppAddress } from './whatsapp-cloud.js';
import type { ChannelAccountSettings } from './config.js';

/**
 * One brAIn account across Telegram and WhatsApp (migration 057, docs/WHATSAPP.md).
 *
 * Every per-user store is keyed by values derived from (TELEGRAM_ACCOUNT_ID, sender id). A Telegram user is its own
 * canonical sender, so nothing of theirs moves. A WhatsApp sender resolves to one canonical sender id: the Telegram user
 * it was linked to (after that user confirmed in Telegram), or its own synthetic id for a WhatsApp-only account. The
 * worker then runs the message as that sender, and replies go back to WhatsApp.
 */

/** Synthetic ids start at 8e18. Telegram user ids have at most 52 significant bits, so the ranges never overlap. */
const syntheticBase = 8_000_000_000_000_000_000n;
const syntheticPattern = /^[89]\d{18}$/u;
const codeAlphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const codeTtlMs = 10 * 60_000;
const confirmTtlMs = 10 * 60_000;
const menuTtlMs = 10 * 60_000;
export const maxCodeAttempts = 3;
export const maxSenderFailuresPerHour = 5;
const dayMs = 86_400_000;
const guestBatch = 50;
export const defaultChannelAccountSettings: ChannelAccountSettings = { linkIdleDays: 90, guestRetentionDays: 30 };

/** True for a WhatsApp-only account's synthetic sender id. Such an id is never a Telegram chat. */
export function isChannelAccountSender(senderId: string): boolean {
  if (!syntheticPattern.test(senderId)) return false;
  const value = BigInt(senderId);
  return value >= syntheticBase && value < 2n ** 63n;
}

const telegramSender = /^[1-9]\d{0,15}$/u;
const storedAddress = z.object({ phone: z.string().regex(/^\d{6,20}$/u).optional(), userId: z.string().max(140).optional() })
  .refine((address) => Boolean(address.phone || address.userId));
const storedMenu = z.array(z.string().min(1).max(256)).min(1).max(100);

// Text that looks like a link code: three groups of four with separators, or one 12-character group after a keyword.
const codeText = /^(?:(?:\/link|link|код|code|кодты)\s*[:-]?\s*([0-9A-Za-z]{4})[-\s]?([0-9A-Za-z]{4})[-\s]?([0-9A-Za-z]{4})|([0-9A-Za-z]{4})-([0-9A-Za-z]{4})-([0-9A-Za-z]{4}))$/iu;

/** Normalized 12-character code (Crockford base32: O→0, I/L→1) or null when the text is not shaped like a code. */
export function parseLinkCode(text: string): string | null {
  const match = codeText.exec(text.trim());
  if (!match) return null;
  return [match[1] ?? match[4], match[2] ?? match[5], match[3] ?? match[6]].join('').toUpperCase()
    .replaceAll('O', '0').replaceAll('I', '1').replaceAll('L', '1');
}

export function formatLinkCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}`;
}

export interface ResolvedIdentity {
  identityKey: string;
  address: WhatsAppAddress;
  /** The sender id this message runs as: a linked Telegram user id or the WhatsApp-only synthetic id. */
  canonicalSenderId: string;
  ownSenderId: string;
  linked: boolean;
  notifyHere: boolean;
  /** Callback data of a numbered-text menu that is still fresh, else null. */
  menu: string[] | null;
  /**
   * Set when this very message found the link no longer valid and dropped it (the sender is treated as an unlinked guest):
   * the owner must be told in Telegram. Never set twice for one link.
   */
  linkLapsed?: { ownerSenderId: string; reason: LinkLapse };
}

export type LinkLapse = 'idle' | 'user-changed';

export type RedeemResult =
  | { status: 'limited' }
  | { status: 'invalid' }
  | { status: 'expired' }
  | { status: 'used' }
  | { status: 'already-linked' }
  | { status: 'pending'; ownerSenderId: string; token: string };

export type ConfirmResult =
  | { status: 'linked'; identityKey: string; address: WhatsAppAddress }
  | { status: 'declined'; address: WhatsAppAddress | null }
  | { status: 'expired' }
  | { status: 'conflict' };

export type NotificationRoute =
  | { channel: 'telegram' }
  | { channel: 'whatsapp'; identityKey: string; address: WhatsAppAddress; lastInboundAt: Date | null; telegramFallback: boolean }
  | { channel: 'none' };

interface IdentityRow {
  identity_key: string;
  sealed_address: Buffer;
  own_sender_id: string;
  own_subject_key: string;
  linked_subject_key: string | null;
  sealed_linked_sender: Buffer | null;
  notify_here: boolean;
  last_inbound_at: Date | null;
  sealed_menu: Buffer | null;
  menu_expires_at: Date | null;
  linked_at: Date | null;
  linked_user_hash: string | null;
}

const identityColumns = `identity_key, sealed_address, own_sender_id, own_subject_key, linked_subject_key, sealed_linked_sender,
  notify_here, last_inbound_at, sealed_menu, menu_expires_at, linked_at, linked_user_hash`;

function derive(key: Buffer, purpose: string): Buffer {
  return Buffer.from(hkdfSync('sha256', key, '', purpose, 32));
}

function digest(key: Buffer, parts: unknown[]): string {
  return createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex');
}

function sameHex(left: string, right: string): boolean {
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

/** Inbox identity of a principal, exactly as Inbox.enqueue derives it, so an erasure can drop queued messages. */
export function inboxIdentityKey(key: Buffer, provider: string, accountId: string, senderId: string): Buffer {
  return createHmac('sha256', derive(key, 'brAIn inbox identity v1')).update(JSON.stringify([provider, accountId, senderId])).digest();
}

/**
 * Erasure of one privacy subject: its WhatsApp identities (own or linked), their queued messages, link codes and
 * attempt counters. Runs inside the erasure transaction and when an offline restore replays an erasure receipt.
 */
export async function deleteChannelIdentities(client: Pick<PoolClient, 'query'>, subjectKey: string, excludeInboxId?: string): Promise<void> {
  const owned = 'SELECT identity_key FROM channel_identities WHERE linked_subject_key = $1 OR own_subject_key = $1';
  await client.query(`
    DELETE FROM ingress_inbox WHERE provider = 'whatsapp' AND identity_key IN (
      SELECT queue_identity FROM channel_identities WHERE linked_subject_key = $1 OR own_subject_key = $1)
      AND ($2::bigint IS NULL OR id <> $2)
  `, [subjectKey, excludeInboxId ?? null]);
  await client.query(`DELETE FROM channel_link_attempts WHERE sender_key IN (${owned})`, [subjectKey]);
  await client.query(`DELETE FROM channel_link_codes WHERE owner_subject_key = $1 OR identity_key IN (${owned})`, [subjectKey]);
  await client.query('DELETE FROM channel_identities WHERE linked_subject_key = $1 OR own_subject_key = $1', [subjectKey]);
}

export class ChannelAccounts {
  readonly #key: Buffer;
  readonly #identityKey: Buffer;
  readonly #sealKey: Buffer;
  readonly #codeKey: Buffer;
  readonly #confirmKey: Buffer;
  readonly #userKey: Buffer;
  readonly #settings: ChannelAccountSettings;

  constructor(private readonly pool: Pool, key: Buffer, private readonly telegramAccount: string,
    private readonly clock: () => Date = () => new Date(), settings: Partial<ChannelAccountSettings> = {}) {
    if (key.length !== 32) throw new Error('Channel accounts require a 32-byte key.');
    this.#settings = { ...defaultChannelAccountSettings, ...settings };
    this.#key = Buffer.from(key);
    this.#identityKey = derive(key, 'brAIn channel identity v1');
    this.#sealKey = derive(key, 'brAIn channel seal v1');
    this.#codeKey = derive(key, 'brAIn channel link code v1');
    this.#confirmKey = derive(key, 'brAIn channel link confirm v1');
    this.#userKey = derive(key, 'brAIn channel linked user v1');
  }

  /** Privacy subject of a canonical sender: the same key every per-user store already uses. */
  subject(senderId: string): string {
    return privacySubject(this.#key, 'telegram', this.telegramAccount, senderId);
  }

  identityKey(senderRef: string): string {
    return digest(this.#identityKey, ['whatsapp', senderRef]);
  }

  /**
   * Finds or creates the WhatsApp identity of an inbound message and records the message time for the 24-hour window.
   * A first message creates a WhatsApp-only account with a fresh synthetic sender id.
   */
  async resolve(input: { senderRef: string; address: WhatsAppAddress; receivedAt: string; queueIdentity: Buffer }): Promise<ResolvedIdentity> {
    const identityKey = this.identityKey(input.senderRef);
    const receivedAt = new Date(input.receivedAt);
    let row = await this.#row(identityKey);
    for (let attempt = 0; !row && attempt < 3; attempt += 1) {
      const own = (syntheticBase + randomBytes(8).readBigUInt64BE() % (2n ** 60n)).toString();
      await this.pool.query(`
        INSERT INTO channel_identities (identity_key, provider, sealed_address, own_sender_id, own_subject_key, queue_identity)
        VALUES ($1, 'whatsapp', $2, $3, $4, $5)
        ON CONFLICT DO NOTHING
      `, [identityKey, this.#seal(input.address, identityKey), own, this.subject(own), input.queueIdentity]);
      row = await this.#row(identityKey);
    }
    if (!row) throw new Error('WhatsApp identity could not be created');
    // Judged before this message is recorded: its own arrival must not count as activity of the old link.
    let lapsed: ResolvedIdentity['linkLapsed'];
    const owner = this.#linkedSender(row);
    const lapse = owner === null ? null : this.#lapse(row, input.address);
    if (owner !== null && lapse && await this.#dropLink(row.identity_key, row.linked_subject_key!)) {
      lapsed = { ownerSenderId: owner, reason: lapse };
    }
    const previous = this.#address(row);
    const address: WhatsAppAddress = {
      ...(input.address.phone ?? previous.phone ? { phone: input.address.phone ?? previous.phone } : {}),
      ...(input.address.userId ?? previous.userId ? { userId: input.address.userId ?? previous.userId } : {}),
    };
    const { rows: [updated] } = await this.pool.query<IdentityRow>(`
      UPDATE channel_identities SET sealed_address = $2, queue_identity = $3,
        last_inbound_at = CASE WHEN $4::timestamptz <= statement_timestamp() + interval '5 minutes'
          THEN GREATEST(last_inbound_at, $4::timestamptz) ELSE last_inbound_at END
      WHERE identity_key = $1
      RETURNING ${identityColumns}
    `, [identityKey, this.#seal(address, identityKey), input.queueIdentity, Number.isFinite(receivedAt.getTime()) ? receivedAt : null]);
    if (!updated) throw new Error('WhatsApp identity disappeared');
    return { ...this.#resolved(updated), ...(lapsed ? { linkLapsed: lapsed } : {}) };
  }

  /**
   * Why a link must not be trusted any more, or null. WhatsApp numbers are recycled, so a link that saw no message for
   * linkIdleDays lapses; and a message that carries another business-scoped user id than the one seen when the link was
   * confirmed comes from someone else.
   */
  #lapse(row: IdentityRow, address: WhatsAppAddress): LinkLapse | null {
    if (row.linked_user_hash && address.userId && !sameHex(row.linked_user_hash, this.#userHash(address.userId))) return 'user-changed';
    const last = Math.max(row.last_inbound_at?.getTime() ?? 0, row.linked_at?.getTime() ?? 0);
    return last > 0 && this.clock().getTime() - last > this.#settings.linkIdleDays * dayMs ? 'idle' : null;
  }

  /** Clears the link of one identity. True only for the call that actually cleared it (so the owner is told once). */
  async #dropLink(identityKey: string, linkedSubject: string): Promise<boolean> {
    const result = await this.pool.query(`
      UPDATE channel_identities SET linked_subject_key = NULL, sealed_linked_sender = NULL, linked_at = NULL, linked_user_hash = NULL,
        notify_here = false, sealed_menu = NULL, menu_expires_at = NULL
      WHERE identity_key = $1 AND linked_subject_key = $2
    `, [identityKey, linkedSubject]);
    return result.rowCount === 1;
  }

  #userHash(userId: string): string {
    return digest(this.#userKey, ['whatsapp-user', userId]);
  }

  async #row(identityKey: string, client: Pick<Pool, 'query'> = this.pool, lock = false): Promise<IdentityRow | null> {
    const { rows: [row] } = await client.query<IdentityRow>(
      `SELECT ${identityColumns} FROM channel_identities WHERE identity_key = $1${lock ? ' FOR UPDATE' : ''}`, [identityKey]);
    return row ?? null;
  }

  #resolved(row: IdentityRow): ResolvedIdentity {
    const linkedSender = this.#linkedSender(row);
    const menu = row.sealed_menu && row.menu_expires_at && row.menu_expires_at.getTime() > this.clock().getTime()
      ? storedMenu.parse(JSON.parse(this.#open(row.sealed_menu, `menu:${row.identity_key}`))) : null;
    return {
      identityKey: row.identity_key,
      address: this.#address(row),
      canonicalSenderId: linkedSender ?? row.own_sender_id,
      ownSenderId: row.own_sender_id,
      linked: linkedSender !== null,
      notifyHere: row.notify_here && linkedSender !== null,
      menu,
    };
  }

  #linkedSender(row: IdentityRow): string | null {
    if (!row.linked_subject_key || !row.sealed_linked_sender) return null;
    const sender = this.#open(row.sealed_linked_sender, `linked:${row.identity_key}:${row.linked_subject_key}`);
    if (!telegramSender.test(sender) || this.subject(sender) !== row.linked_subject_key) throw new Error('Invalid linked account');
    return sender;
  }

  #address(row: IdentityRow): WhatsAppAddress {
    return storedAddress.parse(JSON.parse(this.#open(row.sealed_address, `address:${row.identity_key}`)));
  }

  /**
   * A one-time code for linking WhatsApp to this Telegram account: 12 characters from a 32-letter alphabet (60 bits),
   * valid for 10 minutes and once. Only keyed hashes are stored. A new code replaces the previous one.
   */
  async issueCode(ownerSenderId: string): Promise<{ code: string; expiresAt: Date } | { linked: WhatsAppAddress }> {
    if (!telegramSender.test(ownerSenderId)) throw new Error('Link codes are issued only to Telegram accounts');
    const owner = this.subject(ownerSenderId);
    // A silent number's link has lapsed even if no message has arrived to say so: "link again" must work.
    await this.pool.query(`
      UPDATE channel_identities SET linked_subject_key = NULL, sealed_linked_sender = NULL, linked_at = NULL, linked_user_hash = NULL,
        notify_here = false, sealed_menu = NULL, menu_expires_at = NULL
      WHERE linked_subject_key = $1
        AND GREATEST(COALESCE(last_inbound_at, linked_at), linked_at) < $2::timestamptz - $3::int * interval '1 day'
    `, [owner, this.clock(), this.#settings.linkIdleDays]);
    const existing = await this.linkedTo(ownerSenderId);
    if (existing) return { linked: existing.address };
    const expiresAt = new Date(this.clock().getTime() + codeTtlMs);
    for (let attempt = 0; ; attempt += 1) {
      // byte & 31 is uniform over the 32-letter alphabet.
      const code = [...randomBytes(12)].map((byte) => codeAlphabet[byte & 31]).join('');
      try {
        await this.pool.query(`
          INSERT INTO channel_link_codes (locator_hash, secret_hash, owner_subject_key, sealed_owner, expires_at)
          VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (owner_subject_key) DO UPDATE SET locator_hash = EXCLUDED.locator_hash, secret_hash = EXCLUDED.secret_hash,
            sealed_owner = EXCLUDED.sealed_owner, attempts = 0, expires_at = EXCLUDED.expires_at, identity_key = NULL,
            confirm_hash = NULL, confirm_expires_at = NULL, created_at = statement_timestamp()
        `, [this.#locator(code), this.#secret(code), owner, this.#sealText(ownerSenderId, `owner:${owner}`), expiresAt]);
        return { code, expiresAt };
      } catch (error) {
        // Another owner's code holds the same 4-character locator: draw again.
        if ((error as { code?: unknown }).code !== '23505' || attempt >= 4) throw error;
      }
    }
  }

  /**
   * A code sent from WhatsApp. Success never links: it creates a pending confirmation that only the code's owner can
   * accept in Telegram, where the masked number is shown. Failures count per sender (5 an hour) and per code (3).
   */
  async redeemCode(identity: Pick<ResolvedIdentity, 'identityKey' | 'linked'>, code: string): Promise<RedeemResult> {
    if (identity.linked) return { status: 'already-linked' };
    return this.#transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`channel-link:${identity.identityKey}`]);
      const { rows: [counter] } = await client.query<{ failures: number }>(`
        SELECT failures FROM channel_link_attempts
        WHERE sender_key = $1 AND window_started_at > $2::timestamptz - interval '1 hour'
      `, [identity.identityKey, this.clock()]);
      if ((counter?.failures ?? 0) >= maxSenderFailuresPerHour) return { status: 'limited' } as const;
      const fail = async (): Promise<void> => {
        await client.query(`
          INSERT INTO channel_link_attempts (sender_key, window_started_at, failures) VALUES ($1, $2, 1)
          ON CONFLICT (sender_key) DO UPDATE SET
            failures = CASE WHEN channel_link_attempts.window_started_at > $2::timestamptz - interval '1 hour'
              THEN channel_link_attempts.failures + 1 ELSE 1 END,
            window_started_at = CASE WHEN channel_link_attempts.window_started_at > $2::timestamptz - interval '1 hour'
              THEN channel_link_attempts.window_started_at ELSE $2::timestamptz END
        `, [identity.identityKey, this.clock()]);
      };
      if (!/^[0-9A-HJKMNP-TV-Z]{12}$/u.test(code)) {
        await fail();
        return { status: 'invalid' } as const;
      }
      const { rows: [row] } = await client.query<{
        secret_hash: string; owner_subject_key: string; sealed_owner: Buffer; attempts: number; expires_at: Date; identity_key: string | null;
      }>(`
        SELECT secret_hash, owner_subject_key, sealed_owner, attempts, expires_at, identity_key
        FROM channel_link_codes WHERE locator_hash = $1 FOR UPDATE
      `, [this.#locator(code)]);
      if (!row) {
        await fail();
        return { status: 'invalid' } as const;
      }
      if (!sameHex(row.secret_hash, this.#secret(code))) {
        await fail();
        if (row.attempts + 1 >= maxCodeAttempts) await client.query('DELETE FROM channel_link_codes WHERE locator_hash = $1', [this.#locator(code)]);
        else await client.query('UPDATE channel_link_codes SET attempts = attempts + 1 WHERE locator_hash = $1', [this.#locator(code)]);
        return { status: 'invalid' } as const;
      }
      if (row.identity_key !== null) return { status: 'used' } as const;
      if (row.expires_at.getTime() <= this.clock().getTime()) return { status: 'expired' } as const;
      const ownerSenderId = this.#openText(row.sealed_owner, `owner:${row.owner_subject_key}`);
      if (!telegramSender.test(ownerSenderId) || this.subject(ownerSenderId) !== row.owner_subject_key) throw new Error('Invalid link code owner');
      const token = randomBytes(16).toString('base64url');
      await client.query(`
        UPDATE channel_link_codes SET identity_key = $2, confirm_hash = $3, confirm_expires_at = $4
        WHERE locator_hash = $1 AND identity_key IS NULL
      `, [this.#locator(code), identity.identityKey, this.#confirmation(row.owner_subject_key, token),
        new Date(this.clock().getTime() + confirmTtlMs)]);
      return { status: 'pending', ownerSenderId, token } as const;
    });
  }

  /** The masked address waiting for the owner's answer, to show in the Telegram confirmation. */
  async pendingAddress(ownerSenderId: string, token: string): Promise<WhatsAppAddress | null> {
    const owner = this.subject(ownerSenderId);
    const { rows: [pending] } = await this.pool.query<{ identity_key: string }>(`
      SELECT identity_key FROM channel_link_codes WHERE owner_subject_key = $1 AND confirm_hash = $2
        AND confirm_expires_at > $3
    `, [owner, this.#confirmation(owner, token), this.clock()]);
    const row = pending ? await this.#row(pending.identity_key) : null;
    return row ? this.#address(row) : null;
  }

  /** The owner's Yes/No in Telegram. Single use: the pending code is consumed either way. */
  async confirmLink(ownerSenderId: string, token: string, accept: boolean): Promise<ConfirmResult> {
    if (!telegramSender.test(ownerSenderId) || !/^[A-Za-z0-9_-]{22}$/u.test(token)) return { status: 'expired' };
    const owner = this.subject(ownerSenderId);
    return this.#transaction(async (client) => {
      const { rows: [pending] } = await client.query<{ identity_key: string }>(`
        DELETE FROM channel_link_codes WHERE owner_subject_key = $1 AND confirm_hash = $2 AND confirm_expires_at > $3
        RETURNING identity_key
      `, [owner, this.#confirmation(owner, token), this.clock()]);
      if (!pending) return { status: 'expired' } as const;
      const row = await this.#row(pending.identity_key, client, true);
      if (!row) return { status: 'expired' } as const;
      const address = this.#address(row);
      if (!accept) return { status: 'declined', address } as const;
      if (row.linked_subject_key !== null) return { status: 'conflict' } as const;
      const taken = await client.query('SELECT 1 FROM channel_identities WHERE linked_subject_key = $1', [owner]);
      if (taken.rowCount) return { status: 'conflict' } as const;
      await client.query(`
        UPDATE channel_identities SET linked_subject_key = $2, sealed_linked_sender = $3, linked_at = $4::timestamptz,
          linked_user_hash = $5, notify_here = false, sealed_menu = NULL, menu_expires_at = NULL
        WHERE identity_key = $1 AND linked_subject_key IS NULL
      `, [row.identity_key, owner, this.#sealText(ownerSenderId, `linked:${row.identity_key}:${owner}`), this.clock(),
        address.userId ? this.#userHash(address.userId) : null]);
      return { status: 'linked', identityKey: row.identity_key, address } as const;
    });
  }

  async linkedTo(ownerSenderId: string): Promise<{ identityKey: string; address: WhatsAppAddress; notifyHere: boolean; lastInboundAt: Date | null } | null> {
    const { rows: [row] } = await this.pool.query<IdentityRow>(
      `SELECT ${identityColumns} FROM channel_identities WHERE linked_subject_key = $1`, [this.subject(ownerSenderId)]);
    if (!row || this.#linkedSender(row) !== ownerSenderId) return null;
    return { identityKey: row.identity_key, address: this.#address(row), notifyHere: row.notify_here, lastInboundAt: row.last_inbound_at };
  }

  /** Unlink from the Telegram side. The account keeps its data; the WhatsApp number returns to its own account. */
  async unlinkOwner(ownerSenderId: string): Promise<WhatsAppAddress | null> {
    const linked = await this.linkedTo(ownerSenderId);
    if (!linked) return null;
    await this.pool.query(`
      UPDATE channel_identities SET linked_subject_key = NULL, sealed_linked_sender = NULL, linked_at = NULL, linked_user_hash = NULL,
        notify_here = false, sealed_menu = NULL, menu_expires_at = NULL
      WHERE identity_key = $1 AND linked_subject_key = $2
    `, [linked.identityKey, this.subject(ownerSenderId)]);
    return linked.address;
  }

  /** Unlink from the WhatsApp side. */
  async unlinkIdentity(identityKey: string): Promise<boolean> {
    const result = await this.pool.query(`
      UPDATE channel_identities SET linked_subject_key = NULL, sealed_linked_sender = NULL, linked_at = NULL, linked_user_hash = NULL,
        notify_here = false, sealed_menu = NULL, menu_expires_at = NULL
      WHERE identity_key = $1 AND linked_subject_key IS NOT NULL
    `, [identityKey]);
    return result.rowCount === 1;
  }

  /** Where reminders and briefs of a linked account go. False when no WhatsApp number is linked. */
  async setNotifyChannel(ownerSenderId: string, channel: 'whatsapp' | 'telegram'): Promise<boolean> {
    const linked = await this.linkedTo(ownerSenderId);
    if (!linked) return false;
    await this.pool.query('UPDATE channel_identities SET notify_here = $2 WHERE identity_key = $1 AND linked_subject_key = $3',
      [linked.identityKey, channel === 'whatsapp', this.subject(ownerSenderId)]);
    return true;
  }

  /**
   * Where a proactive message (reminder, brief) for a canonical sender goes: Telegram by default; the linked WhatsApp
   * when the owner chose it (Telegram stays the fallback); the own WhatsApp for a WhatsApp-only account.
   */
  async notificationRoute(senderId: string): Promise<NotificationRoute> {
    if (isChannelAccountSender(senderId)) {
      const { rows: [row] } = await this.pool.query<IdentityRow>(
        `SELECT ${identityColumns} FROM channel_identities WHERE own_sender_id = $1`, [senderId]);
      if (!row) return { channel: 'none' };
      return { channel: 'whatsapp', identityKey: row.identity_key, address: this.#address(row), lastInboundAt: row.last_inbound_at,
        telegramFallback: false };
    }
    const linked = await this.linkedTo(senderId);
    if (!linked?.notifyHere) return { channel: 'telegram' };
    return { channel: 'whatsapp', identityKey: linked.identityKey, address: linked.address, lastInboundAt: linked.lastInboundAt,
      telegramFallback: true };
  }

  /** Stores the options of a numbered menu, or clears it when a newer message went out without one. */
  async setMenu(identityKey: string, menu: readonly string[] | null): Promise<void> {
    if (!menu?.length) {
      await this.pool.query(`UPDATE channel_identities SET sealed_menu = NULL, menu_expires_at = NULL
        WHERE identity_key = $1 AND sealed_menu IS NOT NULL`, [identityKey]);
      return;
    }
    await this.pool.query('UPDATE channel_identities SET sealed_menu = $2, menu_expires_at = $3 WHERE identity_key = $1', [
      identityKey, this.#sealText(JSON.stringify(storedMenu.parse([...menu])), `menu:${identityKey}`),
      new Date(this.clock().getTime() + menuTtlMs),
    ]);
  }

  async purge(): Promise<void> {
    await this.pool.query(`DELETE FROM channel_link_codes WHERE expires_at <= $1
      AND (confirm_expires_at IS NULL OR confirm_expires_at <= $1)`, [this.clock()]);
    await this.pool.query("DELETE FROM channel_link_attempts WHERE window_started_at <= $1::timestamptz - interval '1 hour'", [this.clock()]);
    await this.pool.query(`UPDATE channel_identities SET sealed_menu = NULL, menu_expires_at = NULL
      WHERE menu_expires_at <= $1`, [this.clock()]);
    await this.purgeGuests();
  }

  /**
   * Erases guest identities: unlinked, no access ever granted (no subscription or pilot invitation of their own account) and
   * no message for guestRetentionDays. Each goes through the same erasure as /delete-my-data for its synthetic sender
   * (all per-user stores, queued messages, link codes, and the receipt an offline restore replays). Returns how many.
   */
  async purgeGuests(): Promise<number> {
    const now = this.clock();
    const eligible = `
      linked_subject_key IS NULL AND COALESCE(last_inbound_at, created_at) < $1::timestamptz - $2::int * interval '1 day'
      AND NOT EXISTS (SELECT 1 FROM subscription_access WHERE subscription_access.subject_key = channel_identities.own_subject_key)
      AND NOT EXISTS (SELECT 1 FROM pilot_invitations WHERE pilot_invitations.target_subject_key = channel_identities.own_subject_key)`;
    const { rows } = await this.pool.query<{ own_sender_id: string }>(
      `SELECT own_sender_id FROM channel_identities WHERE ${eligible} ORDER BY COALESCE(last_inbound_at, created_at) LIMIT ${guestBatch}`,
      [now, this.#settings.guestRetentionDays]);
    let erased = 0;
    for (const { own_sender_id: senderId } of rows) {
      erased += await this.#transaction(async (client) => {
        // Re-checked under the row lock: a guest granted access or writing a moment ago is kept.
        const { rowCount } = await client.query(
          `SELECT 1 FROM channel_identities WHERE own_sender_id = $3 AND ${eligible} FOR UPDATE`,
          [now, this.#settings.guestRetentionDays, senderId]);
        if (rowCount !== 1) return 0;
        await eraseSyntheticAccount(client, this.#key, { accountId: this.telegramAccount, senderId });
        return 1;
      });
    }
    return erased;
  }

  #locator(code: string): string {
    return digest(this.#codeKey, ['locator', code.slice(0, 4)]);
  }

  #secret(code: string): string {
    return digest(this.#codeKey, ['secret', code.slice(0, 4), code.slice(4)]);
  }

  #confirmation(ownerSubject: string, token: string): string {
    return digest(this.#confirmKey, [ownerSubject, token]);
  }

  #seal(address: WhatsAppAddress, identityKey: string): Buffer {
    return this.#sealText(JSON.stringify(storedAddress.parse(address)), `address:${identityKey}`);
  }

  #sealText(text: string, binding: string): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#sealKey, nonce).setAAD(Buffer.from(binding));
    const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
  }

  #open(envelope: Buffer, binding: string): string {
    return this.#openText(envelope, binding);
  }

  #openText(envelope: Buffer, binding: string): string {
    const decipher = createDecipheriv('aes-256-gcm', this.#sealKey, envelope.subarray(0, 12)).setAAD(Buffer.from(binding));
    decipher.setAuthTag(envelope.subarray(12, 28));
    return Buffer.concat([decipher.update(envelope.subarray(28)), decipher.final()]).toString('utf8');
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
      try { await client.query('ROLLBACK'); } catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  }
}
