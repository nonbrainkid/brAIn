import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import type { SubscriptionAccess } from './subscriptions.js';
import { privacySubject } from './telegram-privacy.js';

const invoicePayload = /^[A-Za-z0-9_-]{32}$/u;
const telegramUserId = /^[1-9]\d{0,19}$/u;
const invoiceLifetimeMs = 24 * 3_600_000;
// An unpaid invoice is shown again for a short while instead of piling up a row per tap.
const invoiceReuseMs = 3_600_000;
const unpaidRetentionDays = 7;

export type PreCheckoutVerdict = { ok: true } | { ok: false; reason: 'unknown' | 'expired' | 'paid' | 'other' };
export type PaymentRecord =
  | { status: 'granted'; expiresAt: Date | null; notify: true }
  | { status: 'unmatched'; notify: false }
  | { status: 'duplicate'; expiresAt: Date | null; notify: boolean; matched: boolean };
export type RefundResult =
  | { status: 'refunded'; expiresAt: Date | null }
  | { status: 'already-refunded' }
  | { status: 'missing' };

interface InvoiceRow {
  payload: string; subject_key: string; account_id: string; currency: string; amount: number;
  period_days: number; expires_at: Date; paid_at: Date | null;
}

/**
 * Invoices and payments for Telegram Stars. The invoice row is the only source of truth for what a
 * payload is worth: owner, amount, currency, period and expiry come from here, never from the update.
 */
export class StarPayments {
  readonly #accountId: string;
  readonly #sealKey: Buffer;

  constructor(private readonly pool: Pool, private readonly key: Buffer, private readonly subscriptions: SubscriptionAccess,
    settings: { accountId: string; price?: number; periodDays?: number }, private readonly now: () => Date = () => new Date()) {
    this.#accountId = settings.accountId;
    this.#price = settings.price;
    this.#periodDays = settings.periodDays;
    this.#sealKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn star payment sender v1', 32));
  }

  readonly #price: number | undefined;
  readonly #periodDays: number | undefined;

  #subject(senderId: string): string {
    return privacySubject(this.key, 'telegram', this.#accountId, senderId);
  }

  #identity(senderId: string) {
    return { provider: 'telegram' as const, accountId: this.#accountId, senderId };
  }

  /** Creates (or briefly reuses) an unpaid invoice bound to one Telegram user. */
  async createInvoice(senderId: string): Promise<{ payload: string; amount: number; expiresAt: Date }> {
    if (!telegramUserId.test(senderId)) throw new Error('Invalid Telegram user');
    if (this.#price === undefined || this.#periodDays === undefined) throw new Error('Stars payments are not configured');
    const subject = this.#subject(senderId);
    const now = this.now();
    const { rows: [reusable] } = await this.pool.query<InvoiceRow>(`
      SELECT payload, expires_at FROM star_invoices
      WHERE subject_key = $1 AND paid_at IS NULL AND amount = $2 AND period_days = $3
        AND created_at > $4::timestamptz - $5 * interval '1 millisecond' AND expires_at > $4::timestamptz + interval '12 hours'
      ORDER BY created_at DESC LIMIT 1
    `, [subject, this.#price, this.#periodDays, now, invoiceReuseMs]);
    if (reusable) return { payload: reusable.payload, amount: this.#price, expiresAt: reusable.expires_at };
    const payload = randomBytes(24).toString('base64url');
    const expiresAt = new Date(now.getTime() + invoiceLifetimeMs);
    await this.pool.query(`
      INSERT INTO star_invoices (payload, subject_key, account_id, currency, amount, period_days, created_at, expires_at)
      VALUES ($1, $2, $3, 'XTR', $4, $5, $6, $7)
    `, [payload, subject, this.#accountId, this.#price, this.#periodDays, now, expiresAt]);
    return { payload, amount: this.#price, expiresAt };
  }

  /** Approves a pre_checkout_query only for an unpaid, unexpired invoice that this very user was sent. */
  async checkPreCheckout(query: { fromId: string; currency: string; totalAmount: number; payload: string }): Promise<PreCheckoutVerdict> {
    if (!telegramUserId.test(query.fromId) || !invoicePayload.test(query.payload)) return { ok: false, reason: 'unknown' };
    const { rows: [invoice] } = await this.pool.query<InvoiceRow>(`
      SELECT payload, subject_key, account_id, currency, amount, period_days, expires_at, paid_at
      FROM star_invoices WHERE payload = $1
    `, [query.payload]);
    // Another user's payload looks exactly like an unknown one, so payloads cannot be probed.
    if (!invoice || invoice.subject_key !== this.#subject(query.fromId) || invoice.account_id !== this.#accountId) {
      return { ok: false, reason: 'unknown' };
    }
    if (query.currency !== 'XTR' || invoice.currency !== 'XTR' || query.totalAmount !== invoice.amount) return { ok: false, reason: 'other' };
    if (invoice.paid_at) return { ok: false, reason: 'paid' };
    if (invoice.expires_at.getTime() <= this.now().getTime()) return { ok: false, reason: 'expired' };
    return { ok: true };
  }

  /**
   * Records a successful_payment and opens or extends access in one transaction. The charge ID is the
   * idempotency key: a redelivered update changes nothing and only reports whether the user still
   * needs the confirmation message.
   */
  async recordPayment(payment: { fromId: string; currency: string; totalAmount: number; payload: string; chargeId: string }):
  Promise<PaymentRecord> {
    if (!telegramUserId.test(payment.fromId) || !payment.chargeId || payment.chargeId.length > 256) throw new Error('Invalid payment');
    const subject = this.#subject(payment.fromId);
    const now = this.now();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [invoice] } = invoicePayload.test(payment.payload) ? await client.query<InvoiceRow>(`
        SELECT payload, subject_key, account_id, currency, amount, period_days, expires_at, paid_at
        FROM star_invoices WHERE payload = $1 FOR UPDATE
      `, [payment.payload]) : { rows: [] as InvoiceRow[] };
      // The money is already taken, so an invoice that expired meanwhile still counts. Anything that
      // does not match the payer, amount and currency we stored is parked for the owner instead.
      const matched = Boolean(invoice && invoice.subject_key === subject && invoice.account_id === this.#accountId
        && invoice.currency === 'XTR' && payment.currency === 'XTR' && invoice.amount === payment.totalAmount);
      const inserted = await client.query(`
        INSERT INTO star_payments (charge_id, payload, subject_key, account_id, sealed_user_id, currency, amount, status, granted_days, created_at)
        VALUES ($1, $2, $3, $4, $5, 'XTR', $6, $7, $8, $9)
        ON CONFLICT (charge_id) DO NOTHING
      `, [payment.chargeId, matched ? invoice!.payload : null, subject, this.#accountId, this.#seal(subject, payment.fromId),
        Math.max(1, Math.trunc(payment.totalAmount)), matched ? 'paid' : 'unmatched', matched ? invoice!.period_days : 0, now]);
      if (inserted.rowCount === 0) {
        const { rows: [existing] } = await client.query<{ status: string; period_end: Date | null; notified_at: Date | null; subject_key: string }>(`
          SELECT status, period_end, notified_at, subject_key FROM star_payments WHERE charge_id = $1
        `, [payment.chargeId]);
        await client.query('COMMIT');
        return { status: 'duplicate', expiresAt: existing?.period_end ?? null,
          notify: existing !== undefined && existing.subject_key === subject && existing.status === 'paid' && existing.notified_at === null,
          matched: existing?.status === 'paid' };
      }
      if (!matched) {
        await client.query('COMMIT');
        return { status: 'unmatched', notify: false };
      }
      const period = await this.subscriptions.grantPaid(this.#identity(payment.fromId), client, invoice!.period_days, now);
      await client.query('UPDATE star_payments SET period_start = $2, period_end = $3 WHERE charge_id = $1',
        [payment.chargeId, period.start, period.end]);
      await client.query('UPDATE star_invoices SET paid_at = coalesce(paid_at, $2) WHERE payload = $1', [invoice!.payload, now]);
      await client.query('COMMIT');
      return { status: 'granted', expiresAt: period.end, notify: true };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async markNotified(chargeId: string): Promise<void> {
    await this.pool.query('UPDATE star_payments SET notified_at = coalesce(notified_at, $2) WHERE charge_id = $1', [chargeId, this.now()]);
  }

  /**
   * Owner-only. Reverses the grant and asks Telegram to return the Stars inside one transaction, so a
   * Telegram failure leaves access and the record untouched.
   */
  async refund(chargeId: string, refundAtTelegram: (userId: string, chargeId: string) => Promise<void>): Promise<RefundResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [payment] } = await client.query<{ status: string; sealed_user_id: Buffer; subject_key: string; granted_days: number }>(`
        SELECT status, sealed_user_id, subject_key, granted_days FROM star_payments
        WHERE charge_id = $1 AND account_id = $2 FOR UPDATE
      `, [chargeId, this.#accountId]);
      if (!payment) {
        await client.query('ROLLBACK');
        return { status: 'missing' };
      }
      if (payment.status === 'refunded') {
        await client.query('ROLLBACK');
        return { status: 'already-refunded' };
      }
      const userId = this.#unseal(payment.subject_key, payment.sealed_user_id);
      if (this.#subject(userId) !== payment.subject_key) throw new Error('Invalid payment owner');
      const now = this.now();
      const expiresAt = payment.status === 'paid'
        ? await this.subscriptions.revokePaid(this.#identity(userId), client, payment.granted_days, now) : null;
      await client.query("UPDATE star_payments SET status = 'refunded', refunded_at = $2 WHERE charge_id = $1", [chargeId, now]);
      await refundAtTelegram(userId, chargeId);
      await client.query('COMMIT');
      return { status: 'refunded', expiresAt };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async purge(): Promise<void> {
    await this.pool.query(`
      DELETE FROM star_invoices WHERE paid_at IS NULL AND expires_at < $1::timestamptz - $2 * interval '1 day'
        AND NOT EXISTS (SELECT 1 FROM star_payments WHERE star_payments.payload = star_invoices.payload)
    `, [this.now(), unpaidRetentionDays]);
  }

  #seal(subject: string, senderId: string): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#sealKey, nonce).setAAD(Buffer.from(subject));
    const encrypted = Buffer.concat([cipher.update(senderId, 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
  }

  #unseal(subject: string, envelope: Buffer): string {
    const decipher = createDecipheriv('aes-256-gcm', this.#sealKey, envelope.subarray(0, 12)).setAAD(Buffer.from(subject));
    decipher.setAuthTag(envelope.subarray(12, 28));
    return Buffer.concat([decipher.update(envelope.subarray(28)), decipher.final()]).toString('utf8');
  }
}
