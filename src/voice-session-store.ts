import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import type { CallFacts } from './voice-rules.js';
import type { VoiceLanguage } from './voice-twilio.js';

/**
 * Storage of the voice agent (migration 058). One row per call or call draft in voice_sessions; blocked numbers and the
 * spoken first name beside it. Everything personal is sealed with AES-256-GCM bound to the row; numbers are looked up
 * by HMAC. Caps are checked under one advisory lock, so two requests cannot both take the last allowed call.
 */

export type VoiceKind = 'live' | 'third-party' | 'screening';
export type VoiceOwner = { accountId: string; senderId: string; language: 'ru' | 'en' | 'kk'; timezone: string };
export type LiveBrief = { number: string };
export type ThirdPartyBrief = {
  number: string; goal: string; question: string; name: string; calleeLanguage: VoiceLanguage; callee?: string;
  source: 'typed' | 'screening';
};
export type ScreeningBrief = { caller: string | null; line: string };
export type TranscriptTurn = { speaker: 'brain' | 'other'; text: string };
export type PendingConfirmation = { confirm: string; decline?: string };
export type VoiceCaps = { dailyCalls: number; dailyMinutes: number; monthlyMinutes: number };
export type CapDenial = 'daily-cap' | 'minutes-cap';

export type VoiceSession = {
  id: string; subject: string; kind: VoiceKind; state: string; callSid: string | null; owner: VoiceOwner;
  brief: LiveBrief | ThirdPartyBrief | ScreeningBrief | null; transcript: TranscriptTurn[]; facts: CallFacts;
  pending: PendingConfirmation | null; transcriptOptIn: boolean; maxSeconds: number; turns: number; emptyTurns: number;
  answeredSeq: number; abandonedSeq: number; confirmedActions: number; outcome: string | null; durationSeconds: number | null;
  createdAt: Date; answeredAt: Date | null; endedAt: Date | null;
  /** The owner's one-time code of /call_me was accepted: only then does the call read data or run actions. */
  pinAccepted: boolean;
};

export const draftLifetimeMs = 60 * 60_000;
/** The /call_me code: 4 digits, valid for 10 minutes from the request, 3 answers at most, accepted once. */
export const pinLifetimeMs = 10 * 60_000;
export const maxPinAttempts = 3;
export type PinVerdict = 'ok' | 'wrong' | 'locked' | 'denied';
const retentionDays = 35;
const subjectKey = z.string().regex(/^[0-9a-f]{64}$/u);
const sessionId = z.uuid();
const e164 = z.string().regex(/^\+[1-9]\d{6,14}$/u);
const ownerSchema = z.strictObject({ accountId: z.string().min(1).max(128), senderId: z.string().regex(/^[1-9]\d{0,19}$/u),
  language: z.enum(['ru', 'en', 'kk']), timezone: z.string().min(1).max(64) });
const transcriptSchema = z.array(z.strictObject({ speaker: z.enum(['brain', 'other']), text: z.string().max(2000) })).max(200);
const factsSchema = z.strictObject({ price: z.string().max(120).optional(), date: z.string().max(120).optional(),
  availability: z.enum(['available', 'unavailable']).optional(), conditions: z.string().max(240).optional() });
const pendingSchema = z.strictObject({ confirm: z.string().min(1).max(64), decline: z.string().min(1).max(64).optional() });

type Row = {
  id: string; subject_key: string; kind: VoiceKind; state: string; call_sid: string | null; sealed_owner: Buffer;
  sealed_brief: Buffer | null; sealed_transcript: Buffer | null; sealed_facts: Buffer | null; sealed_pending: Buffer | null;
  transcript_opt_in: boolean; max_seconds: number; turns: number; empty_turns: number; answered_seq: number; abandoned_seq: number;
  confirmed_actions: number; outcome: string | null; duration_seconds: number | null; created_at: Date; answered_at: Date | null;
  ended_at: Date | null; pin_accepted_at: Date | null;
};

const columns = `id, subject_key, kind, state, call_sid, sealed_owner, sealed_brief, sealed_transcript, sealed_facts, sealed_pending,
  transcript_opt_in, max_seconds, turns, empty_turns, answered_seq, abandoned_seq, confirmed_actions, outcome, duration_seconds,
  created_at, answered_at, ended_at, pin_accepted_at`;

export class VoiceSessionStore {
  readonly #key: Buffer;
  readonly #lookup: Buffer;
  readonly #pinKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer) {
    if (key.length !== 32) throw new Error('Invalid voice agent key.');
    this.#key = Buffer.from(hkdfSync('sha256', key, '', 'brAIn voice agent content v1', 32));
    this.#lookup = Buffer.from(hkdfSync('sha256', key, '', 'brAIn voice agent lookup v1', 32));
    this.#pinKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn voice call pin v1', 32));
  }

  /** Keyed hash of a call code, bound to its session: a leaked row cannot be brute-forced without the key. */
  #pinHash(id: string, pin: string): Buffer {
    return createHmac('sha256', this.#pinKey).update(JSON.stringify(['pin', id, pin])).digest();
  }

  /**
   * The code spoken or keyed in at the start of the owner's own call. Single use (the hash is deleted on success), at most
   * maxPinAttempts answers (silence counts), and only until pin_expires_at. Compared in constant time under a row lock.
   * 'locked' and 'denied' both mean: hang up.
   */
  async verifyPin(id: string, code: string | null, now: Date): Promise<PinVerdict> {
    if (!sessionId.safeParse(id).success) return 'denied';
    return this.#transaction(async (client) => {
      const { rows: [row] } = await client.query<{ pin_hash: Buffer | null; pin_attempts: number; pin_expires_at: Date | null }>(`
        SELECT pin_hash, pin_attempts, pin_expires_at FROM voice_sessions
        WHERE id = $1 AND kind = 'live' AND state = 'active' AND pin_accepted_at IS NULL FOR UPDATE`, [id]);
      if (!row?.pin_hash || !row.pin_expires_at) return 'denied' as const;
      if (row.pin_expires_at.getTime() <= now.getTime()) {
        await client.query('UPDATE voice_sessions SET pin_hash = NULL WHERE id = $1', [id]);
        return 'denied' as const;
      }
      if (row.pin_attempts >= maxPinAttempts) return 'locked' as const;
      const given = this.#pinHash(id, code !== null && /^\d{4}$/u.test(code) ? code : 'none');
      const match = code !== null && /^\d{4}$/u.test(code) && timingSafeEqual(given, row.pin_hash);
      if (match) {
        await client.query('UPDATE voice_sessions SET pin_hash = NULL, pin_accepted_at = $2 WHERE id = $1', [id, now]);
        return 'ok' as const;
      }
      const attempts = row.pin_attempts + 1;
      await client.query('UPDATE voice_sessions SET pin_attempts = $2::int, pin_hash = CASE WHEN $2::int >= $3::int THEN NULL ELSE pin_hash END WHERE id = $1',
        [id, attempts, maxPinAttempts]);
      return attempts >= maxPinAttempts ? 'locked' as const : 'wrong' as const;
    });
  }

  /** A short, non-reversible tag of a number for counting in logs. Never the number itself. */
  numberTag(number: string): string {
    return createHmac('sha256', this.#lookup).update(`tag:${number}`).digest('hex').slice(0, 8);
  }

  // ---------- caps ----------

  async #capDenial(client: Pick<PoolClient, 'query'>, subject: string, kind: VoiceKind, caps: VoiceCaps, now: Date): Promise<CapDenial | null> {
    const { rows: [count] } = await client.query<{ calls: string }>(`
      SELECT count(*) AS calls FROM voice_sessions
      WHERE subject_key = $1 AND kind = $2 AND state NOT IN ('draft', 'cancelled') AND created_at > $3::timestamptz - interval '24 hours'
    `, [subject, kind, now]);
    if (Number(count?.calls ?? 0) >= caps.dailyCalls) return 'daily-cap';
    const { rows: [minutes] } = await client.query<{ day: string; month: string }>(`
      SELECT COALESCE(sum(billed) FILTER (WHERE created_at > $1::timestamptz - interval '24 hours'), 0) AS day,
             COALESCE(sum(billed) FILTER (WHERE created_at >= date_trunc('month', $1::timestamptz, 'UTC')), 0) AS month
      FROM (
        SELECT created_at, CASE WHEN duration_seconds IS NOT NULL THEN ceil(duration_seconds / 60.0)
          WHEN state IN ('placing', 'active') THEN ceil(max_seconds / 60.0) ELSE 0 END AS billed
        FROM voice_sessions
        WHERE created_at >= LEAST($1::timestamptz - interval '24 hours', date_trunc('month', $1::timestamptz, 'UTC'))
      ) AS calls
    `, [now]);
    if (Number(minutes?.day ?? 0) >= caps.dailyMinutes || Number(minutes?.month ?? 0) >= caps.monthlyMinutes) return 'minutes-cap';
    return null;
  }

  async #transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); }
      catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  // ---------- creating calls ----------

  /** A third-party call waiting for the owner's button. Nothing is dialled and nothing is counted yet. */
  async createDraft(subject: string, owner: VoiceOwner, brief: ThirdPartyBrief, now: Date, maxSeconds: number,
    id: string = randomUUID()): Promise<string> {
    const owned = subjectKey.parse(subject);
    // A repeated request (the same inbox event) gets the same id and keeps the first draft.
    await this.pool.query(`
      INSERT INTO voice_sessions (id, subject_key, kind, state, sealed_owner, sealed_brief, max_seconds, created_at, expires_at)
      VALUES ($1, $2, 'third-party', 'draft', $3, $4, $5, $6, $6::timestamptz + $7 * interval '1 millisecond')
      ON CONFLICT (id) DO NOTHING
    `, [sessionId.parse(id), owned, this.#seal('owner', id, ownerSchema.parse(owner)), this.#seal('brief', id, brief), maxSeconds, now,
      draftLifetimeMs]);
    return id;
  }

  /** The brief of a live draft of this owner, for showing it again. */
  async draft(subject: string, id: string, now: Date): Promise<ThirdPartyBrief | null> {
    if (!sessionId.safeParse(id).success) return null;
    const { rows: [row] } = await this.pool.query<Row>(`SELECT ${columns} FROM voice_sessions
      WHERE id = $1 AND subject_key = $2 AND kind = 'third-party' AND state = 'draft' AND expires_at > $3`, [id, subjectKey.parse(subject), now]);
    return row?.sealed_brief ? this.#open('brief', row.id, row.sealed_brief) as ThirdPartyBrief : null;
  }

  /**
   * The owner pressed «Позвонить». Single use: the draft becomes 'placing' only if it is this owner's, still within its hour
   * and the caps allow one more call. The caller then contacts the provider and reports with bindCall or failPlacement.
   */
  async takeDraft(subject: string, id: string, now: Date, caps: VoiceCaps, transcriptOptIn: boolean):
    Promise<{ ok: true; owner: VoiceOwner; brief: ThirdPartyBrief; maxSeconds: number } | { ok: false; reason: 'expired' | 'used' | CapDenial }> {
    const owned = subjectKey.parse(subject);
    if (!sessionId.safeParse(id).success) return { ok: false, reason: 'expired' };
    return this.#transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('brAIn voice caps', 0))");
      const { rows: [row] } = await client.query<Row & { expires_at: Date }>(`SELECT ${columns}, expires_at FROM voice_sessions
        WHERE id = $1 AND subject_key = $2 AND kind = 'third-party' FOR UPDATE`, [id, owned]);
      if (!row) return { ok: false as const, reason: 'expired' as const };
      if (row.state !== 'draft') return { ok: false as const, reason: 'used' as const };
      if (row.expires_at.getTime() <= now.getTime()) return { ok: false as const, reason: 'expired' as const };
      const denial = await this.#capDenial(client, owned, 'third-party', caps, now);
      if (denial) return { ok: false as const, reason: denial };
      await client.query(`UPDATE voice_sessions SET state = 'placing', transcript_opt_in = $2, created_at = $3,
        expires_at = $3::timestamptz + interval '${retentionDays} days' WHERE id = $1`, [id, transcriptOptIn, now]);
      return { ok: true as const, owner: this.#owner(row), brief: this.#open('brief', row.id, row.sealed_brief!) as ThirdPartyBrief,
        maxSeconds: row.max_seconds };
    });
  }

  async cancelDraft(subject: string, id: string): Promise<boolean> {
    if (!sessionId.safeParse(id).success) return false;
    const result = await this.pool.query(`UPDATE voice_sessions SET state = 'cancelled', sealed_brief = NULL
      WHERE id = $1 AND subject_key = $2 AND state = 'draft'`, [id, subjectKey.parse(subject)]);
    return result.rowCount === 1;
  }

  /** The owner's own call from Telegram (/call_me). Counted from the start. `pin` is the 4-digit code sent to the owner in Telegram. */
  async createLive(subject: string, owner: VoiceOwner, brief: LiveBrief, now: Date, maxSeconds: number, caps: VoiceCaps,
    id: string = randomUUID(), pin?: string): Promise<{ ok: true; id: string } | { ok: false; reason: CapDenial | 'duplicate' }> {
    const owned = subjectKey.parse(subject);
    sessionId.parse(id);
    return this.#transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('brAIn voice caps', 0))");
      // A repeated request (the same inbox event) never places a second call.
      if ((await client.query('SELECT 1 FROM voice_sessions WHERE id = $1', [id])).rowCount) return { ok: false as const, reason: 'duplicate' as const };
      const denial = await this.#capDenial(client, owned, 'live', caps, now);
      if (denial) return { ok: false as const, reason: denial };
      await client.query(`
        INSERT INTO voice_sessions (id, subject_key, kind, state, sealed_owner, sealed_brief, max_seconds, created_at, expires_at,
          pin_hash, pin_expires_at)
        VALUES ($1, $2, 'live', 'placing', $3, $4, $5, $6, $6::timestamptz + interval '${retentionDays} days', $7,
          CASE WHEN $7::bytea IS NULL THEN NULL ELSE $6::timestamptz + $8 * interval '1 millisecond' END)
      `, [id, owned, this.#seal('owner', id, ownerSchema.parse(owner)), this.#seal('brief', id, { number: e164.parse(brief.number) }),
        maxSeconds, now, pin !== undefined && /^\d{4}$/u.test(pin) ? this.#pinHash(id, pin) : null, pinLifetimeMs]);
      return { ok: true as const, id };
    });
  }

  /** An unknown caller reached a brAIn line. Counted like any call; the caller's number stays sealed. */
  async createScreening(subject: string, owner: VoiceOwner, brief: ScreeningBrief, callSid: string, now: Date, maxSeconds: number,
    caps: VoiceCaps): Promise<{ ok: true; id: string } | { ok: false; reason: CapDenial | 'duplicate' }> {
    const owned = subjectKey.parse(subject);
    const id = randomUUID();
    return this.#transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('brAIn voice caps', 0))");
      const existing = await client.query('SELECT 1 FROM voice_sessions WHERE call_sid = $1', [callSid]);
      if (existing.rowCount) return { ok: false as const, reason: 'duplicate' as const };
      const denial = await this.#capDenial(client, owned, 'screening', caps, now);
      if (denial) return { ok: false as const, reason: denial };
      await client.query(`
        INSERT INTO voice_sessions (id, subject_key, kind, state, call_sid, sealed_owner, sealed_brief, max_seconds, created_at,
          answered_at, expires_at)
        VALUES ($1, $2, 'screening', 'active', $3, $4, $5, $6, $7, $7, $7::timestamptz + interval '${retentionDays} days')
      `, [id, owned, callSid, this.#seal('owner', id, ownerSchema.parse(owner)), this.#seal('brief', id, brief), maxSeconds, now]);
      return { ok: true as const, id };
    });
  }

  /** The provider accepted the call: remember its sid so only webhooks of this very call are served. */
  async bindCall(id: string, callSid: string): Promise<boolean> {
    const result = await this.pool.query(`UPDATE voice_sessions SET call_sid = $2
      WHERE id = $1 AND (call_sid IS NULL OR call_sid = $2) AND state IN ('placing', 'active')`, [sessionId.parse(id), callSid]);
    return result.rowCount === 1;
  }

  /** The provider refused the call. The owner already got the failure as the reply, so no summary follows. */
  async failPlacement(id: string, reason: string, now: Date): Promise<void> {
    await this.pool.query(`UPDATE voice_sessions SET state = 'failed', outcome = $2, ended_at = $3, duration_seconds = 0,
      summary_sent_at = $3 WHERE id = $1 AND state = 'placing'`, [sessionId.parse(id), outcomeCode(reason), now]);
  }

  // ---------- webhooks ----------

  async session(id: string): Promise<VoiceSession | null> {
    if (!sessionId.safeParse(id).success) return null;
    const { rows: [row] } = await this.pool.query<Row>(`SELECT ${columns} FROM voice_sessions WHERE id = $1`, [id]);
    return row ? this.#view(row) : null;
  }

  async sessionByCall(callSid: string): Promise<VoiceSession | null> {
    if (!/^CA[0-9a-fA-F]{32}$/u.test(callSid)) return null;
    const { rows: [row] } = await this.pool.query<Row>(`SELECT ${columns} FROM voice_sessions WHERE call_sid = $1`, [callSid]);
    return row ? this.#view(row) : null;
  }

  /**
   * The answer webhook of an outbound call. The first sid seen is bound (the REST response may arrive after the call is
   * answered); afterwards only that sid is accepted. Returns false for any other call.
   */
  async answered(id: string, callSid: string, now: Date): Promise<boolean> {
    if (!sessionId.safeParse(id).success) return false;
    const result = await this.pool.query(`UPDATE voice_sessions SET call_sid = $2, state = 'active', answered_at = COALESCE(answered_at, $3)
      WHERE id = $1 AND (call_sid IS NULL OR call_sid = $2) AND state IN ('placing', 'active')`, [id, callSid, now]);
    return result.rowCount === 1;
  }

  /** Saves one spoken exchange. expectedTurns guards against a duplicated webhook. */
  async saveTurn(id: string, expectedTurns: number, update: { transcript: TranscriptTurn[]; facts?: CallFacts; turns: number;
    emptyTurns: number }): Promise<boolean> {
    const result = await this.pool.query(`UPDATE voice_sessions SET sealed_transcript = $3, sealed_facts = COALESCE($4, sealed_facts),
      turns = $5, empty_turns = $6 WHERE id = $1 AND turns = $2 AND state = 'active'`, [
      sessionId.parse(id), expectedTurns, this.#seal('transcript', id, transcriptSchema.parse(update.transcript.slice(-200))),
      update.facts ? this.#seal('facts', id, factsSchema.parse(update.facts)) : null, update.turns, update.emptyTurns]);
    return result.rowCount === 1;
  }

  async countEmpty(id: string): Promise<number> {
    const { rows: [row] } = await this.pool.query<{ empty_turns: number }>(`UPDATE voice_sessions SET empty_turns = empty_turns + 1
      WHERE id = $1 AND state = 'active' RETURNING empty_turns`, [sessionId.parse(id)]);
    return row?.empty_turns ?? Number.MAX_SAFE_INTEGER;
  }

  /** The end of a call, reported by the status callback or decided by brAIn. Idempotent. */
  async end(id: string, outcome: string, now: Date, durationSeconds?: number): Promise<void> {
    await this.pool.query(`UPDATE voice_sessions SET state = CASE WHEN state = 'placing' AND $2 <> 'completed' THEN 'failed' ELSE 'ended' END,
      outcome = COALESCE(outcome, $2), ended_at = COALESCE(ended_at, $3),
      duration_seconds = COALESCE($4, duration_seconds, CASE WHEN answered_at IS NULL THEN 0
        ELSE GREATEST(0, ceil(extract(epoch FROM ($3::timestamptz - answered_at))))::integer END)
      WHERE id = $1 AND state IN ('placing', 'active', 'ended', 'failed')`,
    [sessionId.parse(id), outcomeCode(outcome), now, durationSeconds ?? null]);
  }

  // ---------- the owner's live call: utterance in, worker's answer out ----------

  /** The next utterance number for the worker. Clears the pending confirmation: it is answered by this utterance or dropped. */
  async nextLiveTurn(id: string): Promise<number | null> {
    const { rows: [row] } = await this.pool.query<{ turns: number }>(`UPDATE voice_sessions SET turns = turns + 1, sealed_pending = NULL,
      sealed_reply = NULL WHERE id = $1 AND kind = 'live' AND state = 'active' RETURNING turns`, [sessionId.parse(id)]);
    return row?.turns ?? null;
  }

  /** The worker's spoken answer. False when the caller has hung up or stopped waiting: the answer then goes to Telegram. */
  async answerLiveTurn(id: string, seq: number, reply: string, pending: PendingConfirmation | null, confirmed: boolean): Promise<boolean> {
    const result = await this.pool.query(`UPDATE voice_sessions SET sealed_reply = $3, sealed_pending = $4, answered_seq = $2,
      confirmed_actions = confirmed_actions + $5::integer
      WHERE id = $1 AND kind = 'live' AND state = 'active' AND turns = $2 AND answered_seq < $2 AND abandoned_seq < $2`, [
      sessionId.parse(id), seq, this.#seal('reply', id, { text: reply.slice(0, 4000) }),
      pending ? this.#seal('pending', id, pendingSchema.parse(pending)) : null, confirmed ? 1 : 0]);
    return result.rowCount === 1;
  }

  async countConfirmed(id: string): Promise<void> {
    await this.pool.query('UPDATE voice_sessions SET confirmed_actions = confirmed_actions + 1 WHERE id = $1', [sessionId.parse(id)]);
  }

  async liveReply(id: string, seq: number): Promise<string | null> {
    const { rows: [row] } = await this.pool.query<{ sealed_reply: Buffer | null }>(`SELECT sealed_reply FROM voice_sessions
      WHERE id = $1 AND answered_seq = $2 AND sealed_reply IS NOT NULL`, [sessionId.parse(id), seq]);
    return row?.sealed_reply ? (this.#open('reply', id, row.sealed_reply) as { text: string }).text : null;
  }

  /** Polls for the worker's answer for at most waitMs. */
  async waitForLiveReply(id: string, seq: number, waitMs: number, pollMs = 250): Promise<string | null> {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const reply = await this.liveReply(id, seq);
      if (reply !== null || Date.now() >= deadline) return reply;
      await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(1, deadline - Date.now()))));
    }
  }

  /** The caller stopped waiting for utterance seq. False when the answer arrived in the meantime (then speak it). */
  async abandonLiveTurn(id: string, seq: number): Promise<boolean> {
    const result = await this.pool.query(`UPDATE voice_sessions SET abandoned_seq = $2
      WHERE id = $1 AND answered_seq < $2 AND abandoned_seq < $2`, [sessionId.parse(id), seq]);
    return result.rowCount === 1;
  }

  // ---------- blocked numbers ----------

  #numberHash(subject: string, number: string): Buffer {
    return createHmac('sha256', this.#lookup).update(JSON.stringify(['blocked', subject, number])).digest();
  }

  async isBlocked(subject: string, number: string): Promise<boolean> {
    const owned = subjectKey.parse(subject);
    const result = await this.pool.query('SELECT 1 FROM voice_blocked_numbers WHERE subject_key = $1 AND number_hash = $2',
      [owned, this.#numberHash(owned, number)]);
    return result.rowCount === 1;
  }

  async block(subject: string, number: string): Promise<void> {
    const owned = subjectKey.parse(subject);
    const hash = this.#numberHash(owned, number);
    await this.pool.query(`INSERT INTO voice_blocked_numbers (subject_key, number_hash, sealed_number) VALUES ($1, $2, $3)
      ON CONFLICT (subject_key, number_hash) DO NOTHING`, [owned, hash, this.#seal('blocked', `${owned}:${hash.toString('hex')}`, { number })]);
  }

  async unblock(subject: string, number: string): Promise<boolean> {
    const owned = subjectKey.parse(subject);
    const result = await this.pool.query('DELETE FROM voice_blocked_numbers WHERE subject_key = $1 AND number_hash = $2',
      [owned, this.#numberHash(owned, number)]);
    return result.rowCount === 1;
  }

  async blocked(subject: string): Promise<string[]> {
    const owned = subjectKey.parse(subject);
    const { rows } = await this.pool.query<{ number_hash: Buffer; sealed_number: Buffer }>(`SELECT number_hash, sealed_number
      FROM voice_blocked_numbers WHERE subject_key = $1 ORDER BY created_at DESC LIMIT 50`, [owned]);
    return rows.map((row) => (this.#open('blocked', `${owned}:${row.number_hash.toString('hex')}`, row.sealed_number) as { number: string }).number);
  }

  // ---------- spoken name ----------

  async name(subject: string): Promise<string | null> {
    const owned = subjectKey.parse(subject);
    const { rows: [row] } = await this.pool.query<{ sealed_name: Buffer | null }>('SELECT sealed_name FROM voice_settings WHERE subject_key = $1', [owned]);
    return row?.sealed_name ? (this.#open('name', owned, row.sealed_name) as { name: string }).name : null;
  }

  async setName(subject: string, name: string | null): Promise<void> {
    const owned = subjectKey.parse(subject);
    await this.pool.query(`INSERT INTO voice_settings (subject_key, sealed_name) VALUES ($1, $2)
      ON CONFLICT (subject_key) DO UPDATE SET sealed_name = EXCLUDED.sealed_name, updated_at = statement_timestamp()`,
    [owned, name === null ? null : this.#seal('name', owned, { name })]);
  }

  // ---------- summaries and retention ----------

  /** Ended calls whose Telegram summary has not been sent yet, oldest first. */
  async unsummarized(now: Date, limit = 10): Promise<VoiceSession[]> {
    // Calls that never reported their end (webhook unreachable) are closed once they cannot be running any more.
    await this.pool.query(`UPDATE voice_sessions SET state = 'ended', outcome = COALESCE(outcome, 'lost'), ended_at = $1
      WHERE state IN ('placing', 'active') AND created_at < $1::timestamptz - (max_seconds + 600) * interval '1 second'`, [now]);
    const { rows } = await this.pool.query<Row>(`SELECT ${columns} FROM voice_sessions
      WHERE summary_sent_at IS NULL AND state IN ('ended', 'failed') ORDER BY ended_at LIMIT $1`, [limit]);
    return rows.map((row) => this.#view(row));
  }

  /**
   * After the summary: the spoken turns are deleted unless the owner asked for the transcript. A screened call keeps the
   * caller's (at most two) answers until it expires, so «Перезвонить» can still say what the call was about.
   */
  async summarized(id: string, now: Date): Promise<void> {
    await this.pool.query(`UPDATE voice_sessions SET summary_sent_at = $2, sealed_reply = NULL, sealed_pending = NULL,
      sealed_transcript = CASE WHEN transcript_opt_in OR kind = 'screening' THEN sealed_transcript ELSE NULL END
      WHERE id = $1`, [sessionId.parse(id), now]);
  }

  async purge(now = new Date()): Promise<void> {
    await this.pool.query("DELETE FROM voice_sessions WHERE expires_at <= $1 OR (state IN ('draft', 'cancelled') AND created_at <= $1::timestamptz - interval '1 day')", [now]);
  }

  // ---------- sealing ----------

  #view(row: Row): VoiceSession {
    const open = <T>(purpose: string, value: Buffer | null, schema: z.ZodType<T>, fallback: T): T =>
      value ? schema.parse(this.#open(purpose, row.id, value)) : fallback;
    return {
      id: row.id, subject: row.subject_key, kind: row.kind, state: row.state, callSid: row.call_sid, owner: this.#owner(row),
      brief: row.sealed_brief ? this.#open('brief', row.id, row.sealed_brief) as VoiceSession['brief'] : null,
      transcript: open('transcript', row.sealed_transcript, transcriptSchema, []),
      facts: open('facts', row.sealed_facts, factsSchema, {}) as CallFacts,
      pending: open('pending', row.sealed_pending, pendingSchema.nullable(), null) as PendingConfirmation | null,
      transcriptOptIn: row.transcript_opt_in, maxSeconds: row.max_seconds, turns: row.turns, emptyTurns: row.empty_turns,
      answeredSeq: row.answered_seq, abandonedSeq: row.abandoned_seq, confirmedActions: row.confirmed_actions, outcome: row.outcome,
      durationSeconds: row.duration_seconds, createdAt: row.created_at, answeredAt: row.answered_at, endedAt: row.ended_at,
      pinAccepted: row.pin_accepted_at !== null,
    };
  }

  #owner(row: Pick<Row, 'id' | 'sealed_owner'>): VoiceOwner {
    return ownerSchema.parse(this.#open('owner', row.id, row.sealed_owner));
  }

  #seal(purpose: string, binding: string, value: unknown): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, nonce).setAAD(Buffer.from(JSON.stringify(['voice', purpose, binding])));
    const sealed = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), sealed]);
  }

  #open(purpose: string, binding: string, envelope: Buffer): unknown {
    const decipher = createDecipheriv('aes-256-gcm', this.#key, envelope.subarray(0, 12))
      .setAAD(Buffer.from(JSON.stringify(['voice', purpose, binding])));
    decipher.setAuthTag(envelope.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(envelope.subarray(28)), decipher.final()]).toString('utf8'));
  }
}

/** A stable session id for one inbox request, so a retried job finds the call it already started. */
export function voiceRequestId(key: Buffer, subject: string, eventId: string, purpose: string): string {
  // A purpose-specific key (HKDF), not the master key itself, as every other module derives its keys.
  const requestKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn voice request id v1', 32));
  const digest = createHmac('sha256', requestKey).update(JSON.stringify(['brAIn voice request v1', purpose, subject, eventId])).digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-${(8 + (Number.parseInt(digest[16]!, 16) & 3)).toString(16)}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

/** Provider statuses and brAIn's own reasons as short codes for the outcome column. */
export function outcomeCode(value: string): string {
  const code = value.toLowerCase().replace(/[^a-z-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 40);
  return code || 'unknown';
}

export async function deleteVoiceData(db: Pick<PoolClient, 'query'>, subject: string): Promise<void> {
  await db.query('DELETE FROM voice_sessions WHERE subject_key = $1', [subject]);
  await db.query('DELETE FROM voice_blocked_numbers WHERE subject_key = $1', [subject]);
  await db.query('DELETE FROM voice_settings WHERE subject_key = $1', [subject]);
}
