import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { activeExchangeMinutes } from './agent-contracts.js';
import type { ChannelEvent } from './channels.js';
import type { NoteWorkPrompt } from './note-work-command.js';

export interface PendingQuestion {
  input: Exclude<ChannelEvent['input'], { kind: 'decision' }>;
  receivedAt: string;
  question: string;
  sameRequest: boolean;
  forwardedMeetingText?: string;
  calendarCancellationTitle?: string;
  /** The request that started this clarification, kept while the author answers follow-up questions. */
  origin?: { input: Exclude<ChannelEvent['input'], { kind: 'decision' }>; receivedAt: string };
  /** Short typed answers the author already gave about the origin request, oldest first. */
  answers?: string[];
  /** The unreworded question, so the same question is never asked twice in a row. */
  asked?: string;
  /** How many times in a row that question has already been reworded. */
  repeats?: number;
}

export type ClarificationContext = Pick<PendingQuestion, 'calendarCancellationTitle' | 'origin' | 'answers' | 'asked' | 'repeats'>;

export interface Clarifications {
  claim(event: ChannelEvent): Promise<PendingQuestion | null>;
  save(event: ChannelEvent, question: string, context?: ClarificationContext): Promise<void>;
  release?(event: ChannelEvent): Promise<void>;
  /** Drops the pending question for this chat after the author cancels it. */
  discard?(event: ChannelEvent): Promise<void>;
}

export interface GroupGuestCountPrompt {
  sourceEventId: string;
  window: string;
  timezone: string;
  language: 'ru' | 'en' | 'kk';
}

function privateTelegramPromptOwner(event: ChannelEvent): event is ChannelEvent & { subjectKey: string } {
  return event.provider === 'telegram' && event.provenance === 'direct' && event.chatId === event.senderId
    && Boolean(event.subjectKey);
}

function promptBotId(eventId: string): string | undefined {
  // The Telegram ingress adapter prefixes updates with the authenticated physical bot ID.
  return /^([1-9]\d*):\d+$/u.exec(eventId)?.[1];
}

function validMessageId(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export class ClarificationStore implements Clarifications {
  private readonly encryptionKey: Buffer;
  private readonly identityKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer) {
    this.encryptionKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn clarification v1', 32));
    this.identityKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn clarification owner v1', 32));
  }

  private digest(value: string): string {
    return createHmac('sha256', this.identityKey).update(value).digest('hex');
  }

  private keys(event: ChannelEvent) {
    const owner = this.digest(JSON.stringify([event.provider, event.accountId, event.chatId, event.senderId]));
    return [owner, this.digest(JSON.stringify([owner, event.eventId]))] as const;
  }

  private noteWorkOwner(event: ChannelEvent & { subjectKey: string }, messageId: number): string {
    const botId = promptBotId(event.eventId) ?? null;
    return this.digest(JSON.stringify(['note-work-prompt', event.accountId, botId, event.chatId, event.senderId, event.subjectKey, messageId]));
  }

  private groupGuestCountOwner(event: ChannelEvent, messageId: number | undefined): string | null {
    const botId = promptBotId(event.eventId);
    if (!botId || !privateTelegramPromptOwner(event) || !validMessageId(messageId)) return null;
    return this.digest(JSON.stringify(['group-guest-count-prompt', event.accountId, botId, event.chatId,
      event.senderId, event.subjectKey, messageId]));
  }

  private noteWorkSource(subject: string, noteId: string): string {
    return `nw:${this.digest(JSON.stringify(['note-work-source', subject, noteId.toLowerCase()]))}`;
  }

  private seal(owner: string, request: string, value: unknown): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, nonce);
    cipher.setAAD(Buffer.from(`${owner}:${request}`));
    const sealed = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), sealed]);
  }

  private unseal<T>(owner: string, request: string, payload: Buffer): T {
    const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, payload.subarray(0, 12));
    decipher.setAAD(Buffer.from(`${owner}:${request}`));
    decipher.setAuthTag(payload.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(payload.subarray(28)), decipher.final()]).toString('utf8')) as T;
  }

  async claim(event: ChannelEvent): Promise<PendingQuestion | null> {
    const [owner, request] = this.keys(event);
    const { rows } = await this.pool.query<{ payload: Buffer; request_key: string }>(`
      UPDATE pending_clarifications SET reply_key = CASE WHEN request_key = $2 THEN reply_key ELSE $2 END
      WHERE owner_key = $1 AND expires_at > statement_timestamp()
        AND (request_key = $2 OR reply_key IS NULL OR reply_key = $2)
      RETURNING request_key, payload
    `, [owner, request]);
    const row = rows[0];
    if (!row) return null;
    const content = this.unseal<Omit<PendingQuestion, 'sameRequest'>>(owner, row.request_key, row.payload);
    return { ...content, sameRequest: row.request_key === request };
  }

  async save(event: ChannelEvent, question: string, context?: ClarificationContext): Promise<void> {
    if (event.input.kind === 'decision') return;
    const [owner, request] = this.keys(event);
    const payload = this.seal(owner, request, { input: event.input, receivedAt: event.receivedAt, question,
      forwardedMeetingText: event.forwardedMeetingText, ...context });
    await this.pool.query(`
      INSERT INTO pending_clarifications (owner_key, request_key, payload, expires_at, subject_key)
      VALUES ($1, $2, $3, statement_timestamp() + make_interval(mins => $5), $4)
      ON CONFLICT (owner_key) DO UPDATE SET request_key = EXCLUDED.request_key,
        reply_key = NULL, payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at, subject_key = EXCLUDED.subject_key
      WHERE pending_clarifications.request_key <> EXCLUDED.request_key
    `, [owner, request, payload, event.subjectKey ?? null, activeExchangeMinutes]);
  }

  async saveNoteWorkPrompt(event: ChannelEvent, messageId: number, prompt: NoteWorkPrompt): Promise<void> {
    if (!privateTelegramPromptOwner(event) || !validMessageId(messageId)) return;
    if (event.input.kind === 'decision'
      ? event.input.data.toLowerCase() !== `n:w:${prompt.noteId.toLowerCase()}`
      : !validMessageId(event.noteWorkPromptMessageId)) return;
    const owner = this.noteWorkOwner(event, messageId);
    const request = this.noteWorkSource(event.subjectKey, prompt.noteId);
    const payload = this.seal(owner, request, prompt);
    await this.pool.query(`
      INSERT INTO pending_clarifications (owner_key, request_key, payload, expires_at, subject_key)
      SELECT $1, $2, $3, statement_timestamp() + interval '10 minutes', note.subject_key
      FROM second_brain_notes AS note
      WHERE note.subject_key = $4 AND note.id = $5 AND note.status = 'open'
        AND date_trunc('milliseconds', note.updated_at) = $6::timestamptz
      FOR SHARE OF note
      ON CONFLICT (owner_key) DO NOTHING
    `, [owner, request, payload, event.subjectKey, prompt.noteId, prompt.lastEditedAt]);
  }

  async claimNoteWorkPrompt(event: ChannelEvent): Promise<NoteWorkPrompt | null> {
    if (!privateTelegramPromptOwner(event) || event.input.kind === 'decision' || !validMessageId(event.noteWorkPromptMessageId)) return null;
    const owner = this.noteWorkOwner(event, event.noteWorkPromptMessageId);
    const reply = this.digest(JSON.stringify([owner, event.eventId]));
    const { rows: [row] } = await this.pool.query<{ payload: Buffer; request_key: string }>(`
      UPDATE pending_clarifications SET reply_key = $2
      WHERE owner_key = $1 AND subject_key = $3 AND expires_at > statement_timestamp()
        AND (reply_key IS NULL OR reply_key = $2)
      RETURNING request_key, payload
    `, [owner, reply, event.subjectKey]);
    return row ? this.unseal<NoteWorkPrompt>(owner, row.request_key, row.payload) : null;
  }

  async saveGroupGuestCountPrompt(event: ChannelEvent, messageId: number, prompt: GroupGuestCountPrompt): Promise<void> {
    if (event.input.kind === 'decision' || prompt.sourceEventId !== event.eventId || !Number.isFinite(Date.parse(event.receivedAt))) return;
    const owner = this.groupGuestCountOwner(event, messageId);
    if (!owner) return;
    const request = `gp:${this.digest(JSON.stringify([owner, event.eventId]))}`;
    const payload = this.seal(owner, request, prompt);
    const client = await this.pool.connect();
    let discard = false;
    try {
      // Use a fresh snapshot after waiting for another transaction's erasure lock.
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [event.subjectKey]);
      await client.query(`
        INSERT INTO pending_clarifications (owner_key, request_key, payload, expires_at, subject_key)
        SELECT $1, $2, $3, statement_timestamp() + interval '10 minutes', $4
        WHERE NOT EXISTS (SELECT 1 FROM telegram_erased_subjects WHERE subject_key = $4 AND erased_at >= $5)
        ON CONFLICT (owner_key) DO NOTHING
      `, [owner, request, payload, event.subjectKey, event.receivedAt]);
      await client.query('COMMIT');
    } catch (error) {
      try { await client.query('ROLLBACK'); }
      catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  async readGroupGuestCountPrompt(event: ChannelEvent): Promise<GroupGuestCountPrompt | null> {
    if (event.input.kind === 'decision') return null;
    const owner = this.groupGuestCountOwner(event, event.groupGuestCountPromptMessageId);
    if (!owner) return null;
    const reply = this.digest(JSON.stringify([owner, event.eventId]));
    const { rows: [row] } = await this.pool.query<{ payload: Buffer; request_key: string }>(`
      SELECT request_key, payload FROM pending_clarifications
      WHERE owner_key = $1 AND subject_key = $3 AND expires_at > statement_timestamp()
        AND (reply_key IS NULL OR reply_key = $2)
    `, [owner, reply, event.subjectKey]);
    return row ? this.unseal<GroupGuestCountPrompt>(owner, row.request_key, row.payload) : null;
  }

  async claimGroupGuestCountPrompt(event: ChannelEvent): Promise<GroupGuestCountPrompt | null> {
    if (event.input.kind !== 'text') return null;
    const owner = this.groupGuestCountOwner(event, event.groupGuestCountPromptMessageId);
    if (!owner) return null;
    const reply = this.digest(JSON.stringify([owner, event.eventId]));
    const { rows: [row] } = await this.pool.query<{ payload: Buffer; request_key: string }>(`
      UPDATE pending_clarifications SET reply_key = $2
      WHERE owner_key = $1 AND subject_key = $3 AND expires_at > statement_timestamp()
        AND (reply_key IS NULL OR reply_key = $2)
      RETURNING request_key, payload
    `, [owner, reply, event.subjectKey]);
    return row ? this.unseal<GroupGuestCountPrompt>(owner, row.request_key, row.payload) : null;
  }

  async scrubNoteWorkPrompts(client: Pick<PoolClient, 'query'>, subject: string, noteId: string): Promise<void> {
    await client.query('DELETE FROM pending_clarifications WHERE subject_key = $1 AND request_key = $2',
      [subject, this.noteWorkSource(subject, noteId)]);
  }

  async purge(): Promise<void> {
    await this.pool.query('DELETE FROM pending_clarifications WHERE expires_at <= statement_timestamp()');
  }

  async release(event: ChannelEvent): Promise<void> {
    const [owner, request] = this.keys(event);
    await this.pool.query('UPDATE pending_clarifications SET reply_key = NULL WHERE owner_key = $1 AND reply_key = $2', [owner, request]);
  }

  async discard(event: ChannelEvent): Promise<void> {
    const [owner] = this.keys(event);
    // Note-work and guest-count prompts use separate reply-bound owner keys and stay untouched.
    await this.pool.query('DELETE FROM pending_clarifications WHERE owner_key = $1', [owner]);
  }
}
