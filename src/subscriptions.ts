import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import type { ChannelEvent } from './channels.js';
import { privacySubject } from './telegram-privacy.js';

type Provider = ChannelEvent['provider'];
export interface EntitlementIdentity { provider: Provider; accountId: string; senderId: string }
export type BootstrapAccess = (identity: EntitlementIdentity) => boolean;
export class SubscriptionInactiveError extends Error {}

export class SubscriptionAccess {
  private readonly encryptionKey: Buffer;

  constructor(private readonly pool: Pool, private readonly key: Buffer, private readonly bootstrap: BootstrapAccess = () => false) {
    this.encryptionKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn subscription sender v1', 32));
  }

  private subject(identity: EntitlementIdentity): string {
    return privacySubject(this.key, identity.provider, identity.accountId, identity.senderId);
  }

  async isActive(identity: EntitlementIdentity, db: Pick<Pool, 'query'> = this.pool): Promise<boolean> {
    const { rows } = await db.query<{ active: boolean }>(`
      SELECT active FROM subscription_access WHERE subject_key = $1 AND provider = $2 AND account_id = $3
    `, [this.subject(identity), identity.provider, identity.accountId]);
    return rows[0]?.active ?? this.bootstrap(identity);
  }

  async canAcceptPilotInvite(identity: EntitlementIdentity, db: Pick<Pool, 'query'> = this.pool): Promise<boolean> {
    if (identity.provider !== 'telegram' || this.bootstrap(identity)) return false;
    const existing = await db.query('SELECT 1 FROM subscription_access WHERE subject_key = $1', [this.subject(identity)]);
    return existing.rowCount === 0;
  }

  async grantPilotAccess(identity: EntitlementIdentity, db: Pick<Pool, 'query'>): Promise<boolean> {
    if (identity.provider !== 'telegram' || this.bootstrap(identity)) return false;
    const subject = this.subject(identity);
    const granted = await db.query(`
      INSERT INTO subscription_access (subject_key, provider, account_id, active, sealed_sender)
      VALUES ($1, $2, $3, true, $4)
      ON CONFLICT (subject_key) DO NOTHING
    `, [subject, identity.provider, identity.accountId, this.seal(subject, identity.senderId)]);
    return granted.rowCount === 1;
  }

  async set(identity: EntitlementIdentity, active: boolean): Promise<void> {
    const subject = this.subject(identity);
    const sealedSender = active ? this.seal(subject, identity.senderId) : null;
    await this.pool.query(`
      INSERT INTO subscription_access (subject_key, provider, account_id, active, sealed_sender)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (subject_key) DO UPDATE SET active = EXCLUDED.active, sealed_sender = EXCLUDED.sealed_sender,
        updated_at = statement_timestamp()
    `, [subject, identity.provider, identity.accountId, active, sealedSender]);
  }

  async restoreDestination(identity: EntitlementIdentity, db: Pick<Pool, 'query'> = this.pool): Promise<void> {
    const subject = this.subject(identity);
    await db.query(`
      UPDATE subscription_access SET sealed_sender = $2
      WHERE subject_key = $1 AND active = true AND sealed_sender IS NULL
    `, [subject, this.seal(subject, identity.senderId)]);
  }

  async activeSenders(provider: Provider, accountId: string, bootstrapSenders: Iterable<string>): Promise<string[]> {
    const assigned = new Map([...bootstrapSenders]
      .map((senderId) => [this.subject({ provider, accountId, senderId }), senderId]));
    const { rows } = await this.pool.query<{ subject_key: string; active: boolean; sealed_sender: Buffer | null }>(`
      SELECT subject_key, active, sealed_sender FROM subscription_access
      WHERE provider = $1 AND account_id = $2
    `, [provider, accountId]);
    for (const row of rows) {
      if (!row.active) assigned.delete(row.subject_key);
      if (row.active && row.sealed_sender) {
        const senderId = this.unseal(row.subject_key, row.sealed_sender);
        if (this.subject({ provider, accountId, senderId }) !== row.subject_key) throw new Error('Invalid subscription destination');
        assigned.set(row.subject_key, senderId);
      }
    }
    return [...assigned.values()];
  }

  private seal(subject: string, senderId: string): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, nonce).setAAD(Buffer.from(subject));
    const encrypted = Buffer.concat([cipher.update(senderId, 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
  }

  private unseal(subject: string, envelope: Buffer): string {
    const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, envelope.subarray(0, 12)).setAAD(Buffer.from(subject));
    decipher.setAuthTag(envelope.subarray(12, 28));
    return Buffer.concat([decipher.update(envelope.subarray(28)), decipher.final()]).toString('utf8');
  }
}
