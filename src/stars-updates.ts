import { z } from 'zod';
import type { PaymentRecord, PreCheckoutVerdict } from './stars.js';
import { formatPassEnd, languageFromTelegram, starsCopy } from './stars-messages.js';

const telegramId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const payer = z.object({ id: telegramId, language_code: z.unknown().optional() });
const preCheckout = z.object({
  id: z.string().min(1).max(256),
  from: payer,
  currency: z.string().max(16),
  total_amount: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  invoice_payload: z.string().max(512),
});
const paymentMessage = z.object({
  chat: z.object({ id: telegramId, type: z.literal('private') }),
  from: payer,
  successful_payment: z.object({
    currency: z.string().max(16),
    total_amount: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    invoice_payload: z.string().max(512),
    telegram_payment_charge_id: z.string().min(1).max(256),
  }),
});
const paymentUpdate = z.object({
  update_id: z.number().int().nonnegative(),
  pre_checkout_query: preCheckout.optional(),
  message: z.object({ successful_payment: z.unknown() }).passthrough().optional(),
});

/** Telegram cancels the payment if the pre-checkout answer takes longer than 10 seconds. */
export const preCheckoutDeadlineMs = 7_000;

export interface PaymentStore {
  checkPreCheckout(query: { fromId: string; currency: string; totalAmount: number; payload: string }): Promise<PreCheckoutVerdict>;
  recordPayment(payment: { fromId: string; currency: string; totalAmount: number; payload: string; chargeId: string }): Promise<PaymentRecord>;
  markNotified(chargeId: string): Promise<void>;
}

export interface PaymentBot {
  answerPreCheckoutQuery(queryId: string, answer: { ok: true } | { ok: false; errorMessage: string }): Promise<void>;
  sendText(chatId: string, text: string): Promise<void>;
}

/**
 * Handles the two payment updates directly at ingestion instead of through the inbox: the pre-checkout
 * answer has a 10 second deadline, and a payment must never wait behind model work. Returns true when
 * it consumed the update.
 */
export class StarsUpdateHandler {
  constructor(private readonly store: PaymentStore, private readonly bot: PaymentBot,
    private readonly timezone: (senderId: string) => Promise<string | undefined> = async () => undefined) {}

  async handle(update: unknown): Promise<boolean> {
    const parsed = paymentUpdate.safeParse(update);
    if (!parsed.success) return false;
    if (parsed.data.pre_checkout_query) {
      await this.#answerPreCheckout(parsed.data.pre_checkout_query);
      return true;
    }
    if (parsed.data.message && 'successful_payment' in parsed.data.message) {
      await this.#recordPayment(paymentMessage.safeParse(parsed.data.message));
      return true;
    }
    return false;
  }

  /** Never throws: the worst case is a rejection, which costs the user nothing. */
  async #answerPreCheckout(raw: z.infer<typeof preCheckout>): Promise<void> {
    const language = languageFromTelegram(raw.from.language_code);
    const copy = starsCopy(language);
    const rejection = (reason: 'unknown' | 'expired' | 'paid' | 'other') => ({ ok: false as const, errorMessage:
      reason === 'unknown' ? copy.rejectUnknown : reason === 'expired' ? copy.rejectExpired
        : reason === 'paid' ? copy.rejectPaid : copy.rejectOther });
    let timer: NodeJS.Timeout | undefined;
    const answer = await Promise.race([
      this.store.checkPreCheckout({ fromId: String(raw.from.id), currency: raw.currency, totalAmount: raw.total_amount,
        payload: raw.invoice_payload })
        .then((verdict) => verdict.ok ? { ok: true as const } : rejection(verdict.reason)),
      new Promise<ReturnType<typeof rejection>>((resolve) => {
        timer = setTimeout(() => resolve(rejection('other')), preCheckoutDeadlineMs);
      }),
    ]).catch(() => rejection('other')).finally(() => clearTimeout(timer));
    try {
      await this.bot.answerPreCheckoutQuery(raw.id, answer);
    } catch {
      console.error('Telegram pre-checkout answer failed');
    }
  }

  /** Throws when the payment could not be recorded, so the update is delivered again. */
  async #recordPayment(message: ReturnType<typeof paymentMessage.safeParse>): Promise<void> {
    if (!message.success) {
      console.error('Ignored a malformed Telegram payment message');
      return;
    }
    const { chat, from, successful_payment: paid } = message.data;
    if (chat.id !== from.id) return;
    const result = await this.store.recordPayment({ fromId: String(from.id), currency: paid.currency,
      totalAmount: paid.total_amount, payload: paid.invoice_payload, chargeId: paid.telegram_payment_charge_id });
    if (result.status === 'unmatched') {
      console.error('Telegram payment did not match a stored invoice and needs owner review');
      return;
    }
    if (!result.notify) return;
    const language = languageFromTelegram(from.language_code);
    const copy = starsCopy(language);
    const text = result.expiresAt
      ? copy.success(formatPassEnd(result.expiresAt, language, await this.timezone(String(from.id)).catch(() => undefined)))
      : copy.successPermanent;
    try {
      await this.bot.sendText(String(from.id), text);
      await this.store.markNotified(paid.telegram_payment_charge_id);
    } catch {
      // Access is already open. The confirmation is retried if Telegram delivers this update again.
      console.warn('Telegram payment confirmation could not be delivered');
    }
  }
}
