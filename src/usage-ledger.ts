import { createHmac, hkdfSync } from 'node:crypto';
import type { Pool } from 'pg';
import type { ModelUsage } from './agent-contracts.js';
import type { ChannelEvent } from './channels.js';

export type UsageOwner = Pick<ChannelEvent, 'provider' | 'accountId' | 'senderId'>;

export interface UsageTotals {
  model: string;
  requests: number;
  inputTokens: number;
  inputTextTokens: number;
  inputAudioTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  voiceRequests: number;
  recordedVoiceSeconds: number;
}

type UsageTotalsRow = { model: string } & Record<Exclude<keyof UsageTotals, 'model'>, string>;

function count(value: string): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0) throw new Error('Invalid recorded model usage');
  return result;
}

function modalityCount(value: number | undefined, total: number): number | null {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 && value <= total ? value : null;
}

export type ModelAttempt = 'allowed' | 'minute-limit' | 'daily-limit';

const almatyOffsetMs = 5 * 60 * 60 * 1000;
const dayMs = 24 * 60 * 60 * 1000;
/** A user hears about the daily limit at most once per this window. */
export const dailyNoticeWindowMinutes = 10;

/** The calendar date (YYYY-MM-DD) in Asia/Almaty, which is UTC+5 all year with no DST. The daily cap resets at its midnight. */
export function almatyDay(now: Date): string {
  return new Date(now.getTime() + almatyOffsetMs).toISOString().slice(0, 10);
}

export class UsageLedger {
  readonly #identityKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer, private readonly clock: () => Date = () => new Date()) {
    this.#identityKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn usage owner v1', 32));
  }

  #owner(event: UsageOwner): string {
    return createHmac('sha256', this.#identityKey)
      .update(JSON.stringify([event.provider, event.accountId, event.senderId])).digest('hex');
  }

  #event(event: ChannelEvent): string {
    return createHmac('sha256', this.#identityKey)
      .update(JSON.stringify(['event', event.provider, event.accountId, event.eventId])).digest('hex');
  }

  /**
   * Counts one inbound event against the owner's daily cap. The same event is counted once however often its job is retried,
   * because the count is the number of distinct event rows. A transaction-scoped advisory lock per owner and day makes the
   * count and the insert one step, so two concurrent jobs cannot both take the last slot.
   */
  async allowDaily(event: ChannelEvent, limit: number): Promise<boolean> {
    const owner = this.#owner(event);
    const day = almatyDay(this.clock());
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`model-daily:${owner}:${day}`]);
      const known = await client.query('SELECT 1 FROM model_daily_requests WHERE owner_key = $1 AND day = $2::date AND event_key = $3',
        [owner, day, this.#event(event)]);
      let allowed = known.rowCount === 1;
      if (!allowed) {
        const { rows: [used] } = await client.query<{ used: string }>(
          'SELECT count(*)::text AS used FROM model_daily_requests WHERE owner_key = $1 AND day = $2::date', [owner, day]);
        if (Number(used?.used) < limit) {
          await client.query(`INSERT INTO model_daily_requests (owner_key, day, event_key) VALUES ($1, $2::date, $3)
            ON CONFLICT DO NOTHING`, [owner, day, this.#event(event)]);
          allowed = true;
        }
      }
      await client.query('COMMIT');
      return allowed;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** The per-minute check first. Only a request that passes it is counted against the daily cap. */
  async allowModelRequest(event: ChannelEvent, perMinute: number, perDay: number): Promise<ModelAttempt> {
    if (!await this.allowAttempt(event, perMinute)) return 'minute-limit';
    return await this.allowDaily(event, perDay) ? 'allowed' : 'daily-limit';
  }

  /** True when the "daily limit reached" reply may be sent now. It claims the slot, so the next 10 minutes return false. */
  async claimDailyNotice(event: UsageOwner): Promise<boolean> {
    const result = await this.pool.query(`
      INSERT INTO model_daily_notices (owner_key, notified_at) VALUES ($1, $2::timestamptz)
      ON CONFLICT (owner_key) DO UPDATE SET notified_at = EXCLUDED.notified_at
      WHERE model_daily_notices.notified_at <= EXCLUDED.notified_at - make_interval(mins => $3::int)
    `, [this.#owner(event), this.clock(), dailyNoticeWindowMinutes]);
    return result.rowCount === 1;
  }

  async allowAttempt(event: ChannelEvent, limit: number): Promise<boolean> {
    const result = await this.pool.query(`
      INSERT INTO model_request_limits (owner_key, minute_bucket, attempts)
      VALUES ($1, date_trunc('minute', statement_timestamp()), 1)
      ON CONFLICT (owner_key, minute_bucket) DO UPDATE SET attempts = model_request_limits.attempts + 1
      WHERE model_request_limits.attempts < $2
    `, [this.#owner(event), limit]);
    return result.rowCount === 1;
  }

  async record(event: ChannelEvent, usage: ModelUsage): Promise<void> {
    const owner = this.#owner(event);
    const voiceSeconds = event.input.kind === 'voice' ? event.input.durationSeconds : null;
    const textTokens = modalityCount(usage.inputTextTokens, usage.inputTokens);
    const audioTokens = modalityCount(usage.inputAudioTokens, usage.inputTokens);
    const hasValidBreakdown = (textTokens ?? 0) + (audioTokens ?? 0) <= usage.inputTokens;
    await this.pool.query(`
      INSERT INTO model_usage (owner_key,model,input_tokens,output_tokens,thinking_tokens,total_tokens,voice_seconds,
        input_text_tokens,input_audio_tokens)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
    `, [owner, usage.model, usage.inputTokens, usage.outputTokens, usage.thinkingTokens, usage.totalTokens, voiceSeconds,
      hasValidBreakdown ? textTokens : null, hasValidBreakdown ? audioTokens : null]);
  }

  async totals(owner: UsageOwner, from: Date, to: Date): Promise<UsageTotals[]> {
    const { rows } = await this.pool.query<UsageTotalsRow>(`
      SELECT model, count(*)::text AS requests,
        sum(input_tokens)::text AS "inputTokens",
        coalesce(sum(input_text_tokens), 0)::text AS "inputTextTokens",
        coalesce(sum(input_audio_tokens), 0)::text AS "inputAudioTokens",
        sum(output_tokens)::text AS "outputTokens", sum(thinking_tokens)::text AS "thinkingTokens",
        sum(total_tokens)::text AS "totalTokens", count(voice_seconds)::text AS "voiceRequests",
        coalesce(sum(voice_seconds), 0)::text AS "recordedVoiceSeconds"
      FROM model_usage
      WHERE owner_key = $1 AND recorded_at >= $2 AND recorded_at < $3
      GROUP BY model ORDER BY model
    `, [this.#owner(owner), from, to]);
    return rows.map((row) => ({
      model: row.model,
      requests: count(row.requests),
      inputTokens: count(row.inputTokens),
      inputTextTokens: count(row.inputTextTokens),
      inputAudioTokens: count(row.inputAudioTokens),
      outputTokens: count(row.outputTokens),
      thinkingTokens: count(row.thinkingTokens),
      totalTokens: count(row.totalTokens),
      voiceRequests: count(row.voiceRequests),
      recordedVoiceSeconds: count(row.recordedVoiceSeconds),
    }));
  }

  async purge(): Promise<void> {
    const oldest = almatyDay(new Date(this.clock().getTime() - 2 * dayMs));
    await this.pool.query('DELETE FROM model_daily_requests WHERE day < $1::date', [oldest]);
    await this.pool.query("DELETE FROM model_daily_notices WHERE notified_at < $1::timestamptz - interval '2 days'", [this.clock()]);
    await this.pool.query("DELETE FROM model_usage WHERE recorded_at < statement_timestamp() - interval '30 days'");
    await this.pool.query("DELETE FROM model_request_limits WHERE minute_bucket < statement_timestamp() - interval '2 minutes'");
  }
}
