import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import type { ChannelEvent } from './channels.js';
import { isDemoOpen, type AccessTier, type DemoWindow } from './demo-access.js';
import { privacySubject } from './telegram-privacy.js';

type Provider = ChannelEvent['provider'];
export interface EntitlementIdentity { provider: Provider; accountId: string; senderId: string }
export type BootstrapAccess = (identity: EntitlementIdentity) => boolean;
export class SubscriptionInactiveError extends Error {}
const guestRetentionMs = 30 * 24 * 60 * 60_000;

export class SubscriptionAccess {
  private readonly encryptionKey: Buffer;

  constructor(private readonly pool: Pool, private readonly key: Buffer, private readonly bootstrap: BootstrapAccess = () => false,
    readonly demo: DemoWindow | null = null, private readonly clock: () => Date = () => new Date()) {
    this.encryptionKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn subscription sender v1', 32));
  }

  private subject(identity: EntitlementIdentity): string {
    return privacySubject(this.key, identity.provider, identity.accountId, identity.senderId);
  }

  async isActive(identity: EntitlementIdentity, db: Pick<Pool, 'query'> = this.pool): Promise<boolean> {
    const { rows } = await db.query<{ active: boolean }>(`
      SELECT active AND (expires_at IS NULL OR expires_at > statement_timestamp()) AS active
      FROM subscription_access WHERE subject_key = $1 AND provider = $2 AND account_id = $3
    `, [this.subject(identity), identity.provider, identity.accountId]);
    return rows[0]?.active ?? this.bootstrap(identity);
  }

  /**
   * Who this is right now. Only 'member' means a real subscription; 'guest' is a Telegram sender who is not a member while the
   * Demo Day window is open. isActive() stays members-only so payments, invites, digests and reports never see guests.
   */
  async tier(identity: EntitlementIdentity, db: Pick<Pool, 'query'> = this.pool): Promise<AccessTier> {
    if (await this.isActive(identity, db)) return 'member';
    return identity.provider === 'telegram' && isDemoOpen(this.demo, this.clock()) ? 'guest' : 'none';
  }

  /** Members and open-window guests may use the private agent. Group digests and everything paid use isActive instead. */
  async hasAgentAccess(identity: EntitlementIdentity, db: Pick<Pool, 'query'> = this.pool): Promise<boolean> {
    return (await this.tier(identity, db)) !== 'none';
  }

  /** The open-window guest rule without a database read, for transactions that already checked membership. */
  guestWindowOpen(provider: Provider): boolean {
    return provider === 'telegram' && isDemoOpen(this.demo, this.clock());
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
        -- An owner decision replaces any paid period: active means permanent until the owner says otherwise.
        expires_at = NULL, renewal_offered_for = NULL, updated_at = statement_timestamp()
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
    const now = Date.now();
    const assigned = new Map([...bootstrapSenders]
      .map((senderId) => [this.subject({ provider, accountId, senderId }), senderId]));
    const { rows } = await this.pool.query<{ subject_key: string; active: boolean; expires_at: Date | null; sealed_sender: Buffer | null }>(`
      SELECT subject_key, active, expires_at, sealed_sender FROM subscription_access
      WHERE provider = $1 AND account_id = $2
    `, [provider, accountId]);
    for (const row of rows) {
      const lapsed = row.expires_at !== null && row.expires_at.getTime() <= now;
      if (!row.active || lapsed) assigned.delete(row.subject_key);
      if (row.active && !lapsed && row.sealed_sender) {
        const senderId = this.unseal(row.subject_key, row.sealed_sender);
        if (this.subject({ provider, accountId, senderId }) !== row.subject_key) throw new Error('Invalid subscription destination');
        assigned.set(row.subject_key, senderId);
      }
    }
    return [...assigned.values()];
  }

  /**
   * Adds a paid period inside the caller's transaction. A new period starts when the current one ends,
   * so renewing early never loses days. Access that never lapses (invite, owner grant, env list) is left
   * alone and reported with a null end.
   */
  async grantPaid(identity: EntitlementIdentity, db: Pick<Pool, 'query'>, days: number, now: Date):
  Promise<{ start: Date; end: Date | null }> {
    const subject = this.subject(identity);
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [subject]);
    const { rows: [row] } = await db.query<{ active: boolean; expires_at: Date | null }>(`
      SELECT active, expires_at FROM subscription_access
      WHERE subject_key = $1 AND provider = $2 AND account_id = $3 FOR UPDATE
    `, [subject, identity.provider, identity.accountId]);
    if ((row?.active && row.expires_at === null) || (!row && this.bootstrap(identity))) return { start: now, end: null };
    const current = row?.active && row.expires_at && row.expires_at.getTime() > now.getTime() ? row.expires_at : now;
    const end = new Date(current.getTime() + days * 86_400_000);
    await db.query(`
      INSERT INTO subscription_access (subject_key, provider, account_id, active, sealed_sender, expires_at)
      VALUES ($1, $2, $3, true, $4, $5)
      ON CONFLICT (subject_key) DO UPDATE SET active = true, sealed_sender = EXCLUDED.sealed_sender,
        expires_at = EXCLUDED.expires_at, updated_at = statement_timestamp()
    `, [subject, identity.provider, identity.accountId, this.seal(subject, identity.senderId), end]);
    return { start: current, end };
  }

  /** Takes a refunded period back. Access that never lapses is not touched. Returns the new end, if any. */
  async revokePaid(identity: EntitlementIdentity, db: Pick<Pool, 'query'>, days: number, now: Date): Promise<Date | null> {
    const subject = this.subject(identity);
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [subject]);
    const { rows: [row] } = await db.query<{ active: boolean; expires_at: Date | null }>(`
      SELECT active, expires_at FROM subscription_access
      WHERE subject_key = $1 AND provider = $2 AND account_id = $3 FOR UPDATE
    `, [subject, identity.provider, identity.accountId]);
    if (!row?.active || row.expires_at === null) return null;
    const end = new Date(row.expires_at.getTime() - days * 86_400_000);
    await db.query(`
      UPDATE subscription_access SET expires_at = $2, active = $3, updated_at = statement_timestamp()
      WHERE subject_key = $1
    `, [subject, end, end.getTime() > now.getTime()]);
    return end;
  }

  /** Paid access ending within the window whose renewal offer has not been sent for this end date. */
  async renewalCandidates(provider: Provider, accountId: string, now: Date, windowDays: number):
  Promise<Array<{ senderId: string; expiresAt: Date }>> {
    const { rows } = await this.pool.query<{ subject_key: string; expires_at: Date; sealed_sender: Buffer }>(`
      SELECT subject_key, expires_at, sealed_sender FROM subscription_access
      WHERE provider = $1 AND account_id = $2 AND active AND sealed_sender IS NOT NULL
        AND expires_at > $3 AND expires_at <= $3::timestamptz + $4 * interval '1 day'
        AND renewal_offered_for IS DISTINCT FROM expires_at
    `, [provider, accountId, now, windowDays]);
    return rows.map((row) => {
      const senderId = this.unseal(row.subject_key, row.sealed_sender);
      if (this.subject({ provider, accountId, senderId }) !== row.subject_key) throw new Error('Invalid subscription destination');
      return { senderId, expiresAt: row.expires_at };
    });
  }

  /** Marks the offer as sent; false means another process already did or the end date changed. */
  async claimRenewalOffer(identity: EntitlementIdentity, expiresAt: Date): Promise<boolean> {
    const result = await this.pool.query(`
      UPDATE subscription_access SET renewal_offered_for = expires_at
      WHERE subject_key = $1 AND provider = $2 AND account_id = $3 AND active AND expires_at = $4
        AND renewal_offered_for IS DISTINCT FROM expires_at
    `, [this.subject(identity), identity.provider, identity.accountId, expiresAt]);
    return result.rowCount === 1;
  }

  async releaseRenewalOffer(identity: EntitlementIdentity): Promise<void> {
    await this.pool.query('UPDATE subscription_access SET renewal_offered_for = NULL WHERE subject_key = $1',
      [this.subject(identity)]);
  }

  /** When paid access ends, or null for access that does not lapse or is not active. */
  async paidUntil(identity: EntitlementIdentity): Promise<Date | null> {
    const { rows: [row] } = await this.pool.query<{ expires_at: Date | null }>(`
      SELECT expires_at FROM subscription_access
      WHERE subject_key = $1 AND provider = $2 AND account_id = $3 AND active AND expires_at > statement_timestamp()
    `, [this.subject(identity), identity.provider, identity.accountId]);
    return row?.expires_at ?? null;
  }

  /** Remembers where to deliver a guest's reminders. Guests are never written to subscription_access. */
  async rememberGuest(identity: EntitlementIdentity, window: DemoWindow, db: Pick<Pool, 'query'> = this.pool): Promise<void> {
    if (identity.provider !== 'telegram') return;
    const subject = this.subject(identity);
    await db.query(`
      INSERT INTO demo_guest_destinations (subject_key, provider, account_id, sealed_sender, last_seen_window_start, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (subject_key) DO UPDATE SET sealed_sender = EXCLUDED.sealed_sender, last_seen_window_start = EXCLUDED.last_seen_window_start,
        expires_at = EXCLUDED.expires_at, updated_at = statement_timestamp()
      WHERE demo_guest_destinations.last_seen_window_start IS DISTINCT FROM EXCLUDED.last_seen_window_start
        OR demo_guest_destinations.expires_at IS DISTINCT FROM EXCLUDED.expires_at
    `, [subject, identity.provider, identity.accountId, this.seal(subject, identity.senderId), window.from,
      new Date(window.until.getTime() + guestRetentionMs)]);
  }

  /** Guests whose reminders may still be delivered, including after the window ended. Members are excluded: their destination wins. */
  async guestSenders(accountId: string, now: Date = this.clock()): Promise<string[]> {
    const { rows } = await this.pool.query<{ subject_key: string; sealed_sender: Buffer }>(`
      SELECT g.subject_key, g.sealed_sender FROM demo_guest_destinations g
      WHERE g.provider = 'telegram' AND g.account_id = $1 AND g.expires_at > $2
        AND NOT EXISTS (SELECT 1 FROM subscription_access s WHERE s.subject_key = g.subject_key AND s.active)
    `, [accountId, now]);
    const senders: string[] = [];
    for (const row of rows) {
      const senderId = this.unseal(row.subject_key, row.sealed_sender);
      if (this.subject({ provider: 'telegram', accountId, senderId }) !== row.subject_key) throw new Error('Invalid guest destination');
      senders.push(senderId);
    }
    return senders;
  }

  async guestDestinationActive(identity: EntitlementIdentity, now: Date = this.clock()): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      'SELECT 1 FROM demo_guest_destinations WHERE subject_key = $1 AND provider = $2 AND account_id = $3 AND expires_at > $4',
      [this.subject(identity), identity.provider, identity.accountId, now]);
    return rowCount === 1;
  }

  async purgeGuestDestinations(now: Date = this.clock()): Promise<void> {
    await this.pool.query('DELETE FROM demo_guest_destinations WHERE expires_at <= $1', [now]);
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
