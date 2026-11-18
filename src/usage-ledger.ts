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

export class UsageLedger {
  readonly #identityKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer) {
    this.#identityKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn usage owner v1', 32));
  }

  #owner(event: UsageOwner): string {
    return createHmac('sha256', this.#identityKey)
      .update(JSON.stringify([event.provider, event.accountId, event.senderId])).digest('hex');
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
    await this.pool.query("DELETE FROM model_usage WHERE recorded_at < statement_timestamp() - interval '30 days'");
    await this.pool.query("DELETE FROM model_request_limits WHERE minute_bucket < statement_timestamp() - interval '2 minutes'");
  }
}
