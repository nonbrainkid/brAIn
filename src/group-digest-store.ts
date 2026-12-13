import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';


export const retentionMs = 7 * 24 * 60 * 60_000;
export const summaryWindowMs = 24 * 60 * 60_000;
export const minSummaryGapMs = 2 * 60_000;
export const cooldownNoticeGapMs = 30_000;
export const maxSummariesPerDay = 30;
export const maxStoredPerDay = 3000;
export const maxSummaryMessages = 1500;
export const maxSummaryChars = 60_000;
const dailyRetryCooldownMs = 15 * 60_000;

export interface StoredGroupMessage { senderName: string; text: string; sentAt: Date }
export interface RecentMessages { messages: StoredGroupMessage[]; total: number; truncated: boolean }
export type SummaryClaim =
  | { kind: 'ok'; previous: { lastAt: Date | null; day: string | null; count: number } }
  | { kind: 'too-soon'; retryAfterMs: number }
  | { kind: 'daily-limit' | 'inactive' };
export interface ActiveGroup { chatKey: string; chatId: string; ownerId: string; title: string }

export class GroupDigestStore {
  readonly #chatKeyMac: Buffer;
  readonly #senderKeyMac: Buffer;
  readonly #subjectKey: Buffer;
  readonly #sealKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer, private readonly accountId: string) {
    if (key.length !== 32) throw new Error('Invalid group digest key');
    const derive = (purpose: string) => Buffer.from(hkdfSync('sha256', key, '', purpose, 32));
    this.#chatKeyMac = derive('brAIn group digest chat key v1');
    this.#senderKeyMac = derive('brAIn group digest sender key v1');
    this.#subjectKey = derive('brAIn erasure subject v1');
    this.#sealKey = derive('brAIn group digest seal v1');
  }

  chatKey(chatId: string): string {
    return createHmac('sha256', this.#chatKeyMac).update(JSON.stringify(['telegram', this.accountId, chatId])).digest('hex');
  }

  senderKey(chatId: string, senderId: string): string {
    return createHmac('sha256', this.#senderKeyMac).update(JSON.stringify(['telegram', this.accountId, chatId, senderId])).digest('hex');
  }

  /** Same value as privacySubject() for the owner, so account erasure can find the groups they activated. */
  ownerSubject(senderId: string): string {
    return createHmac('sha256', this.#subjectKey).update(JSON.stringify(['telegram', this.accountId, senderId])).digest('hex');
  }

  #seal(chatKey: string, purpose: string, value: string): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#sealKey, nonce).setAAD(Buffer.from(`${purpose}:${chatKey}`));
    const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
  }

  #unseal(chatKey: string, purpose: string, envelope: Buffer): string {
    const decipher = createDecipheriv('aes-256-gcm', this.#sealKey, envelope.subarray(0, 12))
      .setAAD(Buffer.from(`${purpose}:${chatKey}`));
    decipher.setAuthTag(envelope.subarray(12, 28));
    return Buffer.concat([decipher.update(envelope.subarray(28)), decipher.final()]).toString('utf8');
  }

  async isActive(chatKey: string): Promise<{ active: boolean; ownerSubject: string | null }> {
    const { rows } = await this.pool.query<{ active: boolean; owner_subject_key: string | null }>(
      'SELECT active, owner_subject_key FROM telegram_group_digests WHERE chat_key = $1', [chatKey]);
    return { active: rows[0]?.active ?? false, ownerSubject: rows[0]?.active ? rows[0].owner_subject_key : null };
  }

  async activate(chatId: string, title: string, ownerId: string, now: Date): Promise<'activated' | 'already'> {
    const chatKey = this.chatKey(chatId);
    const { rowCount } = await this.pool.query(`
      INSERT INTO telegram_group_digests (chat_key, owner_subject_key, sealed_chat_id, sealed_owner_id, sealed_title, active, activated_at)
      VALUES ($1, $2, $3, $4, $5, true, $6)
      ON CONFLICT (chat_key) DO UPDATE SET owner_subject_key = EXCLUDED.owner_subject_key,
        sealed_chat_id = EXCLUDED.sealed_chat_id, sealed_owner_id = EXCLUDED.sealed_owner_id,
        sealed_title = EXCLUDED.sealed_title, active = true, activated_at = EXCLUDED.activated_at
      WHERE telegram_group_digests.active = false
    `, [chatKey, this.ownerSubject(ownerId), this.#seal(chatKey, 'chat', chatId), this.#seal(chatKey, 'owner', ownerId),
      this.#seal(chatKey, 'title', title.slice(0, 200)), now]);
    return rowCount === 1 ? 'activated' : 'already';
  }

  /** Turns the group off and removes everything stored for it. Rate-limit counters stay so off/on cannot reset them. */
  async deactivate(chatKey: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM telegram_group_messages WHERE chat_key = $1', [chatKey]);
      await client.query('DELETE FROM telegram_group_optouts WHERE chat_key = $1', [chatKey]);
      await client.query(`
        UPDATE telegram_group_digests SET active = false, owner_subject_key = NULL, sealed_chat_id = NULL,
          sealed_owner_id = NULL, sealed_title = NULL WHERE chat_key = $1
      `, [chatKey]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async capture(chatId: string, message: { messageId: number; senderId: string; senderName: string; text: string; sentAt: Date },
    now: Date, dailyCap = maxStoredPerDay): Promise<boolean> {
    const chatKey = this.chatKey(chatId);
    const { rowCount } = await this.pool.query(`
      INSERT INTO telegram_group_messages (chat_key, message_id, sender_key, sealed_sender_name, sealed_text, sent_at, created_at, expires_at)
      SELECT $1, $2, $3, $4, $5, $6, $7, $8
      WHERE EXISTS (SELECT 1 FROM telegram_group_digests WHERE chat_key = $1 AND active)
        AND NOT EXISTS (SELECT 1 FROM telegram_group_optouts WHERE chat_key = $1 AND sender_key = $3)
        AND (SELECT count(*) FROM telegram_group_messages WHERE chat_key = $1
             AND created_at > $7::timestamptz - interval '1 day') < $9
      ON CONFLICT (chat_key, message_id) DO NOTHING
    `, [chatKey, message.messageId, this.senderKey(chatId, message.senderId),
      this.#seal(chatKey, 'name', message.senderName), this.#seal(chatKey, 'text', message.text),
      message.sentAt, now, new Date(message.sentAt.getTime() + retentionMs), dailyCap]);
    return rowCount === 1;
  }

  async optOut(chatId: string, senderId: string): Promise<void> {
    const chatKey = this.chatKey(chatId);
    const senderKey = this.senderKey(chatId, senderId);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`
        INSERT INTO telegram_group_optouts (chat_key, sender_key)
        SELECT $1, $2 WHERE EXISTS (SELECT 1 FROM telegram_group_digests WHERE chat_key = $1 AND active)
        ON CONFLICT DO NOTHING
      `, [chatKey, senderKey]);
      await client.query('DELETE FROM telegram_group_messages WHERE chat_key = $1 AND sender_key = $2', [chatKey, senderKey]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async optIn(chatId: string, senderId: string): Promise<void> {
    await this.pool.query('DELETE FROM telegram_group_optouts WHERE chat_key = $1 AND sender_key = $2',
      [this.chatKey(chatId), this.senderKey(chatId, senderId)]);
  }

  async claimSummary(chatKey: string, now: Date, limits = { gapMs: minSummaryGapMs, perDay: maxSummariesPerDay }): Promise<SummaryClaim> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{ summary_last_at: Date | null; summary_day: string | null; summary_day_count: number }>(`
        SELECT summary_last_at, to_char(summary_day, 'YYYY-MM-DD') AS summary_day, summary_day_count
        FROM telegram_group_digests WHERE chat_key = $1 AND active FOR UPDATE
      `, [chatKey]);
      const row = rows[0];
      if (!row) {
        await client.query('COMMIT');
        return { kind: 'inactive' };
      }
      const day = now.toISOString().slice(0, 10);
      const count = row.summary_day === day ? row.summary_day_count : 0;
      if (row.summary_last_at && now.getTime() - row.summary_last_at.getTime() < limits.gapMs) {
        await client.query('COMMIT');
        return { kind: 'too-soon', retryAfterMs: limits.gapMs - (now.getTime() - row.summary_last_at.getTime()) };
      }
      if (count >= limits.perDay) {
        await client.query('COMMIT');
        return { kind: 'daily-limit' };
      }
      await client.query(`
        UPDATE telegram_group_digests SET summary_last_at = $2, summary_day = $3::date, summary_day_count = $4 WHERE chat_key = $1
      `, [chatKey, now, day, count + 1]);
      await client.query('COMMIT');
      return { kind: 'ok', previous: { lastAt: row.summary_last_at, day: row.summary_day, count: row.summary_day_count } };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Gives back a summary slot after the model failed, so the retry the user was told about is not refused. */
  async refundSummary(chatKey: string, previous: { lastAt: Date | null; day: string | null; count: number }): Promise<void> {
    await this.pool.query(`
      UPDATE telegram_group_digests SET summary_last_at = $2, summary_day = $3::date, summary_day_count = $4 WHERE chat_key = $1
    `, [chatKey, previous.lastAt, previous.day, previous.count]);
  }

  /**
   * True when the "too early" notice may be posted: at most once per gap, so a group that keeps asking is not answered
   * every time but also does not look dead. The update is atomic, so concurrent processes cannot both win.
   */
  async claimCooldownNotice(chatKey: string, now: Date, gapMs = cooldownNoticeGapMs): Promise<boolean> {
    const { rowCount } = await this.pool.query(`
      UPDATE telegram_group_digests SET limit_notice_at = $2
      WHERE chat_key = $1 AND active AND (limit_notice_at IS NULL OR limit_notice_at <= $2::timestamptz - make_interval(secs => $3))
    `, [chatKey, now, gapMs / 1000]);
    return rowCount === 1;
  }

  /** True once per UTC day: the daily-limit notice is not repeated until tomorrow. */
  async claimDailyLimitNotice(chatKey: string, now: Date): Promise<boolean> {
    const { rowCount } = await this.pool.query(`
      UPDATE telegram_group_digests SET daily_notice_on = $2::date
      WHERE chat_key = $1 AND active AND daily_notice_on IS DISTINCT FROM $2::date
    `, [chatKey, now.toISOString().slice(0, 10)]);
    return rowCount === 1;
  }

  async recent(chatId: string, now: Date, limits = { messages: maxSummaryMessages, chars: maxSummaryChars }): Promise<RecentMessages> {
    return this.recentByKey(this.chatKey(chatId), now, limits);
  }

  async recentByKey(chatKey: string, now: Date, limits = { messages: maxSummaryMessages, chars: maxSummaryChars }): Promise<RecentMessages> {
    const since = new Date(now.getTime() - summaryWindowMs);
    const { rows } = await this.pool.query<{ sealed_sender_name: Buffer; sealed_text: Buffer; sent_at: Date }>(`
      SELECT sealed_sender_name, sealed_text, sent_at FROM telegram_group_messages
      WHERE chat_key = $1 AND sent_at > $2 AND sent_at <= $3 AND expires_at > $3
      ORDER BY sent_at DESC, message_id DESC LIMIT $4
    `, [chatKey, since, new Date(now.getTime() + 60_000), limits.messages + 1]);
    const total = await this.pool.query<{ count: string }>(`
      SELECT count(*) FROM telegram_group_messages WHERE chat_key = $1 AND sent_at > $2 AND sent_at <= $3 AND expires_at > $3
    `, [chatKey, since, new Date(now.getTime() + 60_000)]);
    const all = Number(total.rows[0]?.count ?? 0);
    const kept: StoredGroupMessage[] = [];
    let chars = 0;
    for (const row of rows.slice(0, limits.messages)) {
      const text = this.#unseal(chatKey, 'text', row.sealed_text);
      if (chars + text.length > limits.chars && kept.length > 0) break;
      chars += text.length;
      kept.push({ senderName: this.#unseal(chatKey, 'name', row.sealed_sender_name), text, sentAt: row.sent_at });
    }
    return { messages: kept.reverse(), total: all, truncated: kept.length < all };
  }

  async purgeExpired(now: Date): Promise<number> {
    const expired = await this.pool.query('DELETE FROM telegram_group_messages WHERE expires_at <= $1', [now]);
    const orphans = await this.pool.query(`
      DELETE FROM telegram_group_messages AS message WHERE NOT EXISTS (
        SELECT 1 FROM telegram_group_digests WHERE chat_key = message.chat_key AND active)
    `);
    await this.pool.query(`
      DELETE FROM telegram_group_optouts AS optout WHERE NOT EXISTS (
        SELECT 1 FROM telegram_group_digests WHERE chat_key = optout.chat_key AND active)
    `);
    return (expired.rowCount ?? 0) + (orphans.rowCount ?? 0);
  }

  async activeGroups(): Promise<ActiveGroup[]> {
    const { rows } = await this.pool.query<{ chat_key: string; sealed_chat_id: Buffer; sealed_owner_id: Buffer; sealed_title: Buffer }>(`
      SELECT chat_key, sealed_chat_id, sealed_owner_id, sealed_title FROM telegram_group_digests
      WHERE active AND sealed_chat_id IS NOT NULL AND sealed_owner_id IS NOT NULL AND sealed_title IS NOT NULL
    `);
    return rows.map((row) => ({
      chatKey: row.chat_key,
      chatId: this.#unseal(row.chat_key, 'chat', row.sealed_chat_id),
      ownerId: this.#unseal(row.chat_key, 'owner', row.sealed_owner_id),
      title: this.#unseal(row.chat_key, 'title', row.sealed_title),
    }));
  }

  /** Reserves today's daily digest for one group. Returns what to restore if sending fails, or null if it is not due. */
  async claimDaily(chatKey: string, localDate: string, now: Date): Promise<{ previousDay: string | null; previousClaim: Date | null } | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{ last_daily_digest_on: string | null; daily_claimed_at: Date | null }>(`
        SELECT to_char(last_daily_digest_on, 'YYYY-MM-DD') AS last_daily_digest_on, daily_claimed_at
        FROM telegram_group_digests WHERE chat_key = $1 AND active FOR UPDATE
      `, [chatKey]);
      const row = rows[0];
      const cooling = row?.daily_claimed_at && now.getTime() - row.daily_claimed_at.getTime() < dailyRetryCooldownMs;
      if (!row || row.last_daily_digest_on === localDate || cooling) {
        await client.query('COMMIT');
        return null;
      }
      await client.query('UPDATE telegram_group_digests SET last_daily_digest_on = $2::date, daily_claimed_at = $3 WHERE chat_key = $1',
        [chatKey, localDate, now]);
      await client.query('COMMIT');
      return { previousDay: row.last_daily_digest_on, previousClaim: row.daily_claimed_at };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Makes the digest due again after a failed send. The claim time is kept so retries wait out the cooldown. */
  async releaseDaily(chatKey: string, previousDay: string | null): Promise<void> {
    await this.pool.query('UPDATE telegram_group_digests SET last_daily_digest_on = $2::date WHERE chat_key = $1', [chatKey, previousDay]);
  }
}

/** Erases every group a subject activated. Runs inside the account erasure transaction. */
export async function deleteGroupDigests(client: Pick<PoolClient, 'query'>, subjectKey: string): Promise<void> {
  await client.query(`
    DELETE FROM telegram_group_messages WHERE chat_key IN (SELECT chat_key FROM telegram_group_digests WHERE owner_subject_key = $1)
  `, [subjectKey]);
  await client.query(`
    DELETE FROM telegram_group_optouts WHERE chat_key IN (SELECT chat_key FROM telegram_group_digests WHERE owner_subject_key = $1)
  `, [subjectKey]);
  await client.query(`
    UPDATE telegram_group_digests SET active = false, owner_subject_key = NULL, sealed_chat_id = NULL,
      sealed_owner_id = NULL, sealed_title = NULL WHERE owner_subject_key = $1
  `, [subjectKey]);
}

