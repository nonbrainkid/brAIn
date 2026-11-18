import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import type { ConversationTurn } from './agent-contracts.js';
import type { ChannelEvent } from './channels.js';

export interface Conversations {
  recent(event: ChannelEvent): Promise<ConversationTurn[]>;
  save(event: ChannelEvent, userText: string, replyText: string): Promise<void>;
  purge(): Promise<void>;
}

type ExchangeRow = { event_key: string; sealed_exchange: Buffer };

function bounded(text: string, limit: number): string {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '');
}

export class ConversationMemory implements Conversations {
  private readonly encryptionKey: Buffer;
  private readonly identityKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer) {
    if (key.length !== 32) throw new Error('Invalid conversation memory key.');
    this.encryptionKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn conversation encryption v1', 32));
    this.identityKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn conversation identity v1', 32));
  }

  private keys(event: ChannelEvent): [string, string] {
    const owner = this.digest([event.provider, event.accountId, event.chatId, event.senderId]);
    return [owner, this.digest(['event', owner, event.eventId])];
  }

  private digest(parts: string[]): string {
    return createHmac('sha256', this.identityKey).update(JSON.stringify(parts)).digest('hex');
  }

  async recent(event: ChannelEvent): Promise<ConversationTurn[]> {
    const [owner, request] = this.keys(event);
    const { rows } = await this.pool.query<ExchangeRow>(`
      SELECT event_key, sealed_exchange FROM (
        SELECT event_key, sealed_exchange, received_at, stored_at FROM conversation_memory
        WHERE owner_key = $1 AND event_key <> $2 AND expires_at > statement_timestamp()
        ORDER BY received_at DESC, stored_at DESC, event_key DESC LIMIT 6
      ) AS recent
      ORDER BY received_at, stored_at, event_key
    `, [owner, request]);

    return rows.flatMap((row) => {
      try {
        const sealed = row.sealed_exchange;
        const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, sealed.subarray(0, 12));
        decipher.setAAD(Buffer.from(JSON.stringify([owner, row.event_key])));
        decipher.setAuthTag(sealed.subarray(12, 28));
        return JSON.parse(Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString('utf8')) as ConversationTurn[];
      } catch {
        throw new Error('Conversation memory could not be read.');
      }
    });
  }

  async save(event: ChannelEvent, userText: string, replyText: string): Promise<void> {
    if (!userText.trim() || !replyText.trim()) return;
    const receivedAt = new Date(event.receivedAt).toISOString();
    const [owner, request] = this.keys(event);
    const exchange: ConversationTurn[] = [
      { role: 'user', text: bounded(userText, 2000), receivedAt },
      { role: 'assistant', text: bounded(replyText, 1800), receivedAt },
    ];
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, nonce);
    cipher.setAAD(Buffer.from(JSON.stringify([owner, request])));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(exchange), 'utf8'), cipher.final()]);
    const sealed = Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
    await this.pool.query(`
      INSERT INTO conversation_memory (owner_key, event_key, sealed_exchange, received_at, subject_key)
      VALUES ($1, $2, $3, $4, $5) ON CONFLICT (owner_key, event_key) DO NOTHING
    `, [owner, request, sealed, receivedAt, event.subjectKey ?? null]);
  }

  async purge(): Promise<void> {
    await this.pool.query('DELETE FROM conversation_memory WHERE expires_at <= statement_timestamp()');
  }
}
