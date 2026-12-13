import type { AgentReply } from './agent.js';
import type { ChannelEvent } from './channels.js';
import { formatPassEnd, starsCopy, type StarsLanguage } from './stars-messages.js';

/** Callback data of every “pay” and “renew” button. Carries no amount: the price lives on the server. */
export const starsBuyData = 'pay:buy';

const buyCommand = /^\/buy(?:@[\w_]+)?$/u;
const supportCommand = /^\/paysupport(?:@[\w_]+)?$/u;
const termsCommand = /^\/terms(?:@[\w_]+)?$/u;
// Whole short messages only, so a sentence that merely mentions payment still reaches the assistant.
const buyPhrase = /^(?:(?:как|где)\s+(?:мне\s+)?(?:оплатить|заплатить|купить)(?:\s+доступ)?|оплатить\s+доступ|купить\s+доступ|how\s+(?:do\s+i|can\s+i|to)\s+(?:pay|buy)(?:\s+for\s+access)?|pay\s+for\s+access|buy\s+access|қалай\s+төлеймін|қолжетімділікке\s+төлеу)[\s?!.]*$/iu;

export interface StarsCommandOptions {
  price: number;
  periodDays: number;
  /** HTTPS link to the terms page, or null when no public origin is configured. */
  termsUrl: string | null;
  payments: { createInvoice(senderId: string): Promise<{ payload: string; amount: number }> };
  access: {
    isActive(): Promise<boolean>;
    /** End of the paid pass, or null when access does not lapse or is not open. */
    paidUntil(): Promise<Date | null>;
  };
  language(): Promise<StarsLanguage | undefined>;
  timezone?(): Promise<string | undefined>;
  checkLease(): Promise<void>;
  send: {
    text(chatId: string, text: string): Promise<void>;
    invoice(chatId: string, invoice: { title: string; description: string; payload: string; label: string; amount: number }): Promise<void>;
  };
}

export function isBuyRequest(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length <= 80 && (buyCommand.test(trimmed) || buyPhrase.test(trimmed));
}

/**
 * /buy, /paysupport, /terms, the pay button and a few plain “how do I pay” phrases. Private chats only.
 * Returns 'invoice-sent' once the invoice itself went out, so the caller sends nothing more.
 */
export async function starsCommand(event: ChannelEvent, options: StarsCommandOptions): Promise<AgentReply | 'invoice-sent' | null> {
  if (event.provider !== 'telegram' || event.provenance !== 'direct' || event.chatId !== event.senderId) return null;
  let kind: 'buy' | 'support' | 'terms' | null = null;
  if (event.input.kind === 'decision') {
    if (event.input.data === starsBuyData) kind = 'buy';
  } else if (event.input.kind === 'text') {
    const text = event.input.text.trim();
    kind = supportCommand.test(text) ? 'support' : termsCommand.test(text) ? 'terms' : isBuyRequest(text) ? 'buy' : null;
  }
  if (!kind) return null;
  const language = (await options.language()) ?? event.languageHint;
  const copy = starsCopy(language);
  if (kind === 'support') return { text: copy.paysupport(event.senderId) };
  if (kind === 'terms') return { text: copy.terms(options.periodDays, options.price, options.termsUrl) };

  const until = await options.access.paidUntil();
  if (!until && await options.access.isActive()) return { text: copy.alreadyOpen };
  await options.checkLease();
  const invoice = await options.payments.createInvoice(event.senderId);
  const note = until ? `${copy.paidUntilNote(formatPassEnd(until, language, await options.timezone?.()))}\n\n` : '';
  await options.send.text(event.chatId, `${note}${copy.beforeInvoice(invoice.amount, options.periodDays, options.termsUrl)}`);
  await options.send.invoice(event.chatId, { title: copy.invoiceTitle, description: copy.invoiceDescription(options.periodDays),
    payload: invoice.payload, label: copy.invoiceLabel, amount: invoice.amount });
  return 'invoice-sent';
}
