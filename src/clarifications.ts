import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import type { ChannelEvent } from './channels.js';

export interface PendingQuestion {
  input: Exclude<ChannelEvent['input'], { kind: 'decision' }>;
  receivedAt: string;
  question: string;
  sameRequest: boolean;
  forwardedMeetingText?: string;
}

export interface Clarifications {
  claim(event: ChannelEvent): Promise<PendingQuestion | null>;
  save(event: ChannelEvent, question: string): Promise<void>;
  release?(event: ChannelEvent): Promise<void>;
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
    const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, row.payload.subarray(0, 12));
    decipher.setAAD(Buffer.from(`${owner}:${row.request_key}`));
    decipher.setAuthTag(row.payload.subarray(12, 28));
    const content = JSON.parse(Buffer.concat([decipher.update(row.payload.subarray(28)), decipher.final()]).toString('utf8')) as Omit<PendingQuestion, 'sameRequest'>;
    return { ...content, sameRequest: row.request_key === request };
  }

  async save(event: ChannelEvent, question: string): Promise<void> {
    if (event.input.kind === 'decision') return;
    const [owner, request] = this.keys(event);
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, nonce);
    cipher.setAAD(Buffer.from(`${owner}:${request}`));
    const content = JSON.stringify({ input: event.input, receivedAt: event.receivedAt, question,
      forwardedMeetingText: event.forwardedMeetingText });
    const sealed = Buffer.concat([cipher.update(content), cipher.final()]);
    const payload = Buffer.concat([nonce, cipher.getAuthTag(), sealed]);
    await this.pool.query(`
      INSERT INTO pending_clarifications (owner_key, request_key, payload, expires_at, subject_key)
      VALUES ($1, $2, $3, statement_timestamp() + interval '10 minutes', $4)
      ON CONFLICT (owner_key) DO UPDATE SET request_key = EXCLUDED.request_key,
        reply_key = NULL, payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at, subject_key = EXCLUDED.subject_key
      WHERE pending_clarifications.request_key <> EXCLUDED.request_key
    `, [owner, request, payload, event.subjectKey ?? null]);
  }

  async purge(): Promise<void> {
    await this.pool.query('DELETE FROM pending_clarifications WHERE expires_at <= statement_timestamp()');
  }

  async release(event: ChannelEvent): Promise<void> {
    const [owner, request] = this.keys(event);
    await this.pool.query('UPDATE pending_clarifications SET reply_key = NULL WHERE owner_key = $1 AND reply_key = $2', [owner, request]);
  }
}
