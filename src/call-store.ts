import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';

export const defaultCallDelayMinutes = 15;
export const minCallDelayMinutes = 5;
export const maxCallDelayMinutes = 120;
export const maxCallsPerDay = 3;

const subjectKey = z.string().regex(/^[0-9a-f]{64}$/u);
const e164 = z.string().regex(/^\+[1-9]\d{6,14}$/u);
const reminderId = z.uuid();

export type CallSettings = {
  /** Verified E.164 number of the owner, or undefined. Only read when a call is actually placed. */
  phone?: string;
  callByDefault: boolean;
  delayMinutes: number;
};
export type CallClaim = 'call' | 'nudge' | 'skip';
export type CallNudgeReason = 'disabled' | 'no-number' | 'quiet-hours' | 'daily-cap';

/** Normalises a number Telegram shares ("79991234567", "+7 999 123-45-67") to E.164, or null. */
export function normalizePhone(raw: string): string | null {
  const digits = raw.replace(/[\s().-]/gu, '').replace(/^\+/u, '');
  if (!/^[1-9]\d{6,14}$/u.test(digits)) return null;
  return `+${digits}`;
}

export function maskPhone(phone: string): string {
  return `…${phone.slice(-2)}`;
}

export class CallStore {
  readonly #key: Buffer;

  constructor(private readonly pool: Pool, key: Buffer) {
    if (key.length !== 32) throw new Error('Invalid call settings key.');
    this.#key = Buffer.from(hkdfSync('sha256', key, '', 'brAIn reminder call phone v1', 32));
  }

  async get(subject: string): Promise<CallSettings> {
    const owner = subjectKey.parse(subject);
    const { rows: [row] } = await this.pool.query<{ sealed_phone: Buffer | null; call_by_default: boolean; delay_minutes: number }>(
      'SELECT sealed_phone, call_by_default, delay_minutes FROM reminder_call_settings WHERE subject_key = $1', [owner]);
    if (!row) return { callByDefault: false, delayMinutes: defaultCallDelayMinutes };
    const phone = row.sealed_phone ? this.#open(owner, row.sealed_phone) : undefined;
    return { ...(phone ? { phone } : {}), callByDefault: row.call_by_default, delayMinutes: row.delay_minutes };
  }

  /** Stores the owner's verified number. The caller must already have checked contact.user_id against the sender. */
  async setPhone(subject: string, phone: string): Promise<void> {
    const owner = subjectKey.parse(subject);
    const number = e164.parse(phone);
    await this.pool.query(`
      INSERT INTO reminder_call_settings (subject_key, sealed_phone, verified_at) VALUES ($1, $2, statement_timestamp())
      ON CONFLICT (subject_key) DO UPDATE SET sealed_phone = EXCLUDED.sealed_phone, verified_at = statement_timestamp(),
        updated_at = statement_timestamp()
    `, [owner, this.#seal(owner, number)]);
  }

  /** Deletes the number and switches the default rule off: there is nothing left to call. */
  async removePhone(subject: string): Promise<boolean> {
    const owner = subjectKey.parse(subject);
    const result = await this.pool.query(`
      UPDATE reminder_call_settings SET sealed_phone = NULL, verified_at = NULL, call_by_default = false,
        updated_at = statement_timestamp()
      WHERE subject_key = $1 AND sealed_phone IS NOT NULL
    `, [owner]);
    return result.rowCount === 1;
  }

  async setRule(subject: string, rule: { callByDefault?: boolean; delayMinutes?: number }): Promise<void> {
    const owner = subjectKey.parse(subject);
    const delay = rule.delayMinutes === undefined ? null
      : z.number().int().min(minCallDelayMinutes).max(maxCallDelayMinutes).parse(rule.delayMinutes);
    await this.pool.query(`
      INSERT INTO reminder_call_settings (subject_key, call_by_default, delay_minutes)
      VALUES ($1, COALESCE($2, false), COALESCE($3, ${defaultCallDelayMinutes}))
      ON CONFLICT (subject_key) DO UPDATE SET call_by_default = COALESCE($2, reminder_call_settings.call_by_default),
        delay_minutes = COALESCE($3, reminder_call_settings.delay_minutes), updated_at = statement_timestamp()
    `, [owner, rule.callByDefault ?? null, delay]);
  }

  /**
   * Records the decision for one reminder BEFORE anything is sent. The primary key makes it happen once:
   * a repeated scheduler pass gets 'skip'. A reminder acknowledged in the meantime also gets 'skip'
   * (the acknowledgement and this claim serialise on the same per-subject lock).
   * 'call' means the caller may now contact the provider; the daily cap can turn it into 'nudge'.
   */
  async claim(subject: string, id: string, intent: { call: true } | { call: false; reason: CallNudgeReason }, now: Date): Promise<CallClaim> {
    const owner = subjectKey.parse(subject);
    if (!reminderId.safeParse(id).success) return 'skip';
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [owner]);
      const live = await client.query(`
        SELECT 1 FROM one_off_reminders WHERE subject_key = $1 AND id = $2 AND state = 'sent' AND acknowledged_at IS NULL FOR UPDATE
      `, [owner, id]);
      if (!live.rowCount) {
        await client.query('COMMIT');
        return 'skip';
      }
      let state: 'claimed' | 'nudged' = intent.call ? 'claimed' : 'nudged';
      let reason: string | null = intent.call ? null : intent.reason;
      if (intent.call) {
        const { rows: [count] } = await client.query<{ calls: string }>(`
          SELECT count(*) AS calls FROM reminder_call_attempts
          WHERE subject_key = $1 AND state IN ('claimed', 'called', 'failed') AND created_at > $2::timestamptz - interval '24 hours'
        `, [owner, now]);
        if (Number(count?.calls ?? 0) >= maxCallsPerDay) {
          state = 'nudged';
          reason = 'daily-cap';
        }
      }
      const inserted = await client.query(`
        INSERT INTO reminder_call_attempts (subject_key, reminder_id, state, reason, created_at) VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (subject_key, reminder_id) DO NOTHING
      `, [owner, id, state, reason, now]);
      await client.query('COMMIT');
      return inserted.rowCount !== 1 ? 'skip' : state === 'claimed' ? 'call' : 'nudge';
    } catch (error) {
      try { await client.query('ROLLBACK'); }
      catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  async finish(subject: string, id: string, outcome: 'called' | 'failed', reason?: string): Promise<void> {
    await this.pool.query(`
      UPDATE reminder_call_attempts SET state = $3, reason = $4 WHERE subject_key = $1 AND reminder_id = $2 AND state = 'claimed'
    `, [subjectKey.parse(subject), reminderId.parse(id), outcome, reason?.slice(0, 40) ?? null]);
  }

  async markFollowup(subject: string, id: string): Promise<void> {
    await this.pool.query(`
      UPDATE reminder_call_attempts SET followup_sent_at = statement_timestamp() WHERE subject_key = $1 AND reminder_id = $2
    `, [subjectKey.parse(subject), reminderId.parse(id)]);
  }

  async purge(now = new Date()): Promise<void> {
    await this.pool.query("DELETE FROM reminder_call_attempts WHERE created_at <= $1::timestamptz - interval '14 days'", [now]);
  }

  #seal(owner: string, phone: string): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, nonce).setAAD(Buffer.from(JSON.stringify(['reminder-call-phone', owner])));
    const sealed = Buffer.concat([cipher.update(phone, 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), sealed]);
  }

  #open(owner: string, envelope: Buffer): string {
    const decipher = createDecipheriv('aes-256-gcm', this.#key, envelope.subarray(0, 12))
      .setAAD(Buffer.from(JSON.stringify(['reminder-call-phone', owner])));
    decipher.setAuthTag(envelope.subarray(12, 28));
    return e164.parse(Buffer.concat([decipher.update(envelope.subarray(28)), decipher.final()]).toString('utf8'));
  }
}
