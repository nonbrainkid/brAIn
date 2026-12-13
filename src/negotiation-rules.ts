import { z } from 'zod';
import { normalizeEmailAddress } from './gmail-mime.js';
import { localClock, localMinute, unambiguousLocalMinute } from './reminders.js';
import { extractedTermsSchema, type ExtractedTerms } from './supplier-email-reply.js';

/**
 * Deterministic rules of the bounded negotiation mode. Nothing here talks to a model, a network or a database:
 * the mandate the owner confirmed is the only source of truth for what may be sent and for which amount.
 * A supplier's text only ever reaches these functions as data, and the numbers used in a decision must come from the
 * validated extraction AND appear literally in that text.
 */

export const maxSuppliers = 5;
export const maxFollowUps = 2;
export const maxRounds = 2;
/** Replies handled per supplier before brAIn stops reacting on its own. */
export const maxRepliesPerSupplier = 6;
export const quietStartHour = 21;
export const quietEndHour = 9;
export const defaultFollowUpHours = 24;
export const proposalMinutes = 60;
export const defaultLimits = { perHour: 6, perPass: 3 } as const;

const kzt = z.int().min(1).max(100_000_000);
const timestamp = z.iso.datetime({ offset: true });
const leadId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/u);
export const supplierLanguageSchema = z.enum(['ru', 'kk', 'en']);
export type SupplierLanguage = z.infer<typeof supplierLanguageSchema>;
export const supplierStateSchema = z.enum(['pending', 'awaiting', 'counter_planned', 'fits', 'needs_user', 'no_reply', 'stopped']);
export type SupplierState = z.infer<typeof supplierStateSchema>;
export const askReasons = ['no_terms', 'no_price', 'price_unverified', 'scope', 'coverage', 'expired', 'taxes', 'travel', 'deposit',
  'deposit_unverified', 'no_counter', 'over_after_rounds', 'injection', 'replies', 'send_failed', 'send_unknown', 'reply_in_gmail',
  'counter_invalid'] as const;
export type AskReason = typeof askReasons[number];

export const negotiationSupplierSchema = z.object({
  leadId,
  leadName: z.string().min(1).max(100),
  to: z.string().min(3).max(254),
  state: supplierStateSchema,
  language: supplierLanguageSchema,
  requestIds: z.array(z.uuid()).max(8),
  threadId: z.string().max(64).optional(),
  firstMessageId: z.string().max(260).optional(),
  subject: z.string().max(200).optional(),
  lastSentAt: timestamp.nullable(),
  lastReplyAt: timestamp.nullable(),
  followUps: z.int().min(0).max(maxFollowUps),
  rounds: z.int().min(0).max(maxRounds),
  replies: z.int().min(0).max(maxRepliesPerSupplier),
  lastQuoteKzt: kzt.nullable(),
  lastCounterKzt: kzt.nullable(),
  plannedCounterKzt: kzt.nullable(),
  pendingSend: z.object({ requestId: z.uuid(), kind: z.enum(['request', 'followup', 'counter']), amountKzt: kzt.optional() }).optional(),
  terms: extractedTermsSchema.optional(),
  note: z.enum(askReasons).optional(),
});
export type NegotiationSupplier = z.infer<typeof negotiationSupplierSchema>;

export const mustHaveSchema = z.object({
  taxesIncluded: z.boolean(),
  travelIncluded: z.boolean(),
  maxDepositPercent: z.int().min(0).max(100).nullable(),
  notes: z.string().max(200).nullable(),
});
export type MustHave = z.infer<typeof mustHaveSchema>;

export const mandatePayloadSchema = z.object({
  briefVersion: z.int().positive(),
  briefTitle: z.string().min(1).max(100),
  role: z.string().min(1).max(40),
  channel: z.literal('gmail'),
  ceilingKzt: kzt,
  totalBudgetKzt: kzt,
  floorKzt: kzt.nullable(),
  counterPercent: z.int().min(1).max(50).nullable(),
  followUpHours: z.int().min(2).max(96),
  mustHave: mustHaveSchema,
  language: supplierLanguageSchema,
  replyTo: z.string().max(254).optional(),
  pausedReason: z.enum(['fit', 'owner']).optional(),
  suppliers: z.array(negotiationSupplierSchema).min(1).max(maxSuppliers),
}).refine((value) => value.floorKzt === null || value.floorKzt <= Math.min(value.ceilingKzt, value.totalBudgetKzt),
  { message: 'The floor must not exceed the ceiling' });
export type MandatePayload = z.infer<typeof mandatePayloadSchema>;

/** The highest price brAIn may treat as fitting or offer in a counter. */
export function effectiveCeiling(mandate: Pick<MandatePayload, 'ceilingKzt' | 'totalBudgetKzt'>): number {
  return Math.min(mandate.ceilingKzt, mandate.totalBudgetKzt);
}

export function newSupplier(input: { leadId: string; leadName: string; to: string; language: SupplierLanguage }): NegotiationSupplier {
  return { ...input, state: 'pending', requestIds: [], lastSentAt: null, lastReplyAt: null, followUps: 0, rounds: 0, replies: 0,
    lastQuoteKzt: null, lastCounterKzt: null, plannedCounterKzt: null };
}

// ---------------------------------------------------------------------------------------------------------------------
// Mandate text the owner typed

export type MandateDraft = {
  briefId: string;
  suppliers: Array<{ leadId: string; to: string | null }>;
  ceilingKzt: number | null;
  totalBudgetKzt: number | null;
  floorKzt: number | null;
  counterPercent: number | null;
  deadlineLocal: string | null;
  followUpHours: number;
  language: SupplierLanguage | null;
  mustHave: MustHave;
};
export type MandateParseError = 'usage' | 'supplier' | 'address' | 'duplicate' | 'amount' | 'percent' | 'deadline' | 'hours'
  | 'language' | 'notes' | 'channel' | 'line' | 'too_many';
export type MandateParse = { ok: true; draft: MandateDraft } | { ok: false; error: MandateParseError; line?: string };

const keys: Array<[RegExp, keyof typeof handlers]> = [
  [/^(?:общий\s+бюджет|бюджет|total(?:\s+budget)?|budget|жалпы\s+бюджет)$/iu, 'total'],
  [/^(?:потолок|ceiling|max(?:imum)?|максимум|шек|жоғарғы\s+шек)$/iu, 'ceiling'],
  [/^(?:минимум|floor|min(?:imum)?|пол|төменгі\s+шек)$/iu, 'floor'],
  [/^(?:уступка|скидка|counter|discount|step|жеңілдік)$/iu, 'counter'],
  [/^(?:срок|deadline|until|до|мерзім)$/iu, 'deadline'],
  [/^(?:напомнить(?:\s+через)?|напоминание|follow[- ]?up|reminder|еске\s+салу)$/iu, 'followup'],
  [/^(?:язык|language|тіл)$/iu, 'language'],
  [/^(?:канал|channel|арна)$/iu, 'channel'],
  [/^(?:налоги|taxes|tax|салық)$/iu, 'taxes'],
  [/^(?:выезд|travel|жол\s+ақысы)$/iu, 'travel'],
  [/^(?:предоплата|deposit|prepayment|алдын\s+ала\s+төлем)$/iu, 'deposit'],
  [/^(?:обязательно|must(?:[- ]have)?|условия|conditions|міндетті)$/iu, 'notes'],
];
const handlers = { total: 0, ceiling: 0, floor: 0, counter: 0, deadline: 0, followup: 0, language: 0, channel: 0, taxes: 0, travel: 0,
  deposit: 0, notes: 0 } as const;

/** Whole tenge from "150000", "150 000", "150.000", "150,000" with an optional ₸ / тг / KZT. */
export function parseKzt(value: string): number | null {
  const text = value.replace(/[ \u202f\u2009]/gu, ' ').trim().replace(/\s*(?:₸|тг\.?|тенге|теңге|kzt)$/iu, '').trim();
  if (!/^(?:\d{1,3}(?:[ .,]\d{3})+|\d{1,9})$/u.test(text)) return null;
  const amount = Number(text.replace(/[ .,]/gu, ''));
  return Number.isSafeInteger(amount) && amount >= 1 && amount <= 100_000_000 ? amount : null;
}

function parseYes(value: string): boolean | null {
  if (/^(?:да|yes|включ[её]н[ыоа]?|included|обязательно|иә|кіреді|required)$/iu.test(value.trim())) return true;
  if (/^(?:нет|no|не\s+важно|неважно|any|все\s+равно|всё\s+равно|жоқ|маңызды\s+емес)$/iu.test(value.trim())) return false;
  return null;
}

const contactLike = /@|https?:|www\.|(?:\+?\d[\s()-]*){7,}/iu;

function keyHandler(key: string): keyof typeof handlers | undefined {
  const clean = key.trim().replace(/\s+/gu, ' ');
  return keys.find(([pattern]) => pattern.test(clean))?.[1];
}

/** "потолок: 150000", "потолок = 150000" or "потолок 150000". */
function splitKey(line: string): { handler: keyof typeof handlers; value: string } | null {
  const pair = /^([^:=]{1,40}?)\s*[:=]\s*(.+)$/u.exec(line);
  if (pair) {
    const handler = keyHandler(pair[1]!);
    if (handler) return { handler, value: pair[2]!.trim() };
  }
  const words = line.split(/\s+/u);
  for (let count = Math.min(3, words.length - 1); count >= 1; count -= 1) {
    const handler = keyHandler(words.slice(0, count).join(' '));
    if (handler) return { handler, value: words.slice(count).join(' ').replace(/^[:=]\s*/u, '') };
  }
  return null;
}

export function parseMandateText(rest: string): MandateParse {
  const lines = rest.replace(/\r\n?/gu, '\n').split('\n').map((line) => line.trim()).filter(Boolean);
  const head = lines.shift()?.split(/\s+/u) ?? [];
  const briefId = head[0]?.toLowerCase();
  if (!briefId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(briefId)) return { ok: false, error: 'usage' };
  // Suppliers may also follow the brief ID on the first line.
  if (head.length > 1) lines.unshift(head.slice(1).join(' '));
  const draft: MandateDraft = { briefId, suppliers: [], ceilingKzt: null, totalBudgetKzt: null, floorKzt: null, counterPercent: null,
    deadlineLocal: null, followUpHours: defaultFollowUpHours, language: null,
    mustHave: { taxesIncluded: false, travelIncluded: false, maxDepositPercent: null, notes: null } };
  for (const line of lines) {
    const pair = /^([^:=]{1,40}?)\s*[:=]\s*(.+)$/u.exec(line);
    const keyed = splitKey(line);
    const handler = keyed?.handler;
    if (!keyed || !handler) {
      // "<lead ID> [<email>]" or a comma separated list of such entries.
      for (const entry of line.split(/[,;]\s*/u).filter(Boolean)) {
        const match = /^([A-Za-z0-9_-]{1,80})(?:\s+(\S+))?$/u.exec(entry.trim());
        if (!match) return { ok: false, error: pair ? 'line' : 'supplier', line: line.slice(0, 60) };
        const address = match[2] === undefined ? null : normalizeEmailAddress(match[2]);
        if (match[2] !== undefined && !address) return { ok: false, error: 'address', line: entry.slice(0, 60) };
        if (draft.suppliers.some(({ leadId: id }) => id === match[1])) return { ok: false, error: 'duplicate', line: match[1]! };
        draft.suppliers.push({ leadId: match[1]!, to: address });
        if (draft.suppliers.length > maxSuppliers) return { ok: false, error: 'too_many' };
      }
      continue;
    }
    const value = keyed.value;
    if (handler === 'total' || handler === 'ceiling' || handler === 'floor') {
      const amount = parseKzt(value);
      if (amount === null) return { ok: false, error: 'amount', line: line.slice(0, 60) };
      if (handler === 'total') draft.totalBudgetKzt = amount;
      else if (handler === 'ceiling') draft.ceilingKzt = amount;
      else draft.floorKzt = amount;
    } else if (handler === 'counter' || handler === 'deposit') {
      const match = /^(\d{1,3})\s*%?$/u.exec(value);
      const percent = match ? Number(match[1]) : NaN;
      if (handler === 'counter' && !(percent >= 1 && percent <= 50)) return { ok: false, error: 'percent', line: line.slice(0, 60) };
      if (handler === 'deposit' && !(percent >= 0 && percent <= 100)) return { ok: false, error: 'percent', line: line.slice(0, 60) };
      if (handler === 'counter') draft.counterPercent = percent;
      else draft.mustHave.maxDepositPercent = percent;
    } else if (handler === 'deadline') {
      const match = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?$/u.exec(value);
      if (!match) return { ok: false, error: 'deadline', line: line.slice(0, 60) };
      draft.deadlineLocal = `${match[1]}T${match[2] ?? '23:59'}`;
    } else if (handler === 'followup') {
      const match = /^(\d{1,2})\s*(?:ч|час\p{L}*|h|hours?|сағ\p{L}*)?$/iu.exec(value);
      const hours = match ? Number(match[1]) : NaN;
      if (!(hours >= 2 && hours <= 96)) return { ok: false, error: 'hours', line: line.slice(0, 60) };
      draft.followUpHours = hours;
    } else if (handler === 'language') {
      const language = /^(?:ru|рус\p{L}*|russian|орыс\p{L}*)$/iu.test(value) ? 'ru'
        : /^(?:kk|kz|каз\p{L}*|kazakh|қаз\p{L}*)$/iu.test(value) ? 'kk'
        : /^(?:en|англ\p{L}*|english|ағылш\p{L}*)$/iu.test(value) ? 'en' : null;
      if (!language) return { ok: false, error: 'language', line: line.slice(0, 60) };
      draft.language = language;
    } else if (handler === 'channel') {
      // Only the owner's Gmail can be used on its own. Telegram suppliers keep their consented, per-message flow.
      if (!/^(?:gmail|email|e-mail|почта|почтой|пошта)$/iu.test(value)) return { ok: false, error: 'channel', line: line.slice(0, 60) };
    } else if (handler === 'taxes' || handler === 'travel') {
      const yes = parseYes(value);
      if (yes === null) return { ok: false, error: 'line', line: line.slice(0, 60) };
      if (handler === 'taxes') draft.mustHave.taxesIncluded = yes;
      else draft.mustHave.travelIncluded = yes;
    } else {
      // Notes go into the request email: never a phone, an address or a link.
      if (value.length > 200 || contactLike.test(value) || /[\p{Cc}\p{Cf}]/u.test(value)) return { ok: false, error: 'notes' };
      draft.mustHave.notes = value;
    }
  }
  if (!draft.suppliers.length) return { ok: false, error: 'supplier' };
  return { ok: true, draft };
}

export function localDeadline(local: string, timezone: string): number | null {
  return unambiguousLocalMinute(localClock(timezone), local);
}

// ---------------------------------------------------------------------------------------------------------------------
// Numbers in untrusted text

const multipliers: Array<[RegExp, number]> = [
  [/^\s*(?:млн|миллион\p{L}*|mln|million)(?![\p{L}\p{N}])/iu, 1_000_000],
  [/^\s*(?:тыс|тысяч\p{L}*|мың|k|к|thousand)(?![\p{L}\p{N}])/iu, 1_000],
];

/** Every amount a person could mean by the numbers written in the text ("150 000", "150.000", "150к", "1,5 млн"). */
export function amountsInText(text: string): Set<number> {
  const found = new Set<number>();
  const clean = text.replace(/[ \u202f\u2009]/gu, ' ');
  for (const match of clean.matchAll(/\d+(?:[ .,]\d+)*/gu)) {
    const token = match[0];
    const after = clean.slice((match.index ?? 0) + token.length, (match.index ?? 0) + token.length + 12);
    const multiplier = multipliers.find(([pattern]) => pattern.test(after))?.[1] ?? 1;
    const candidates = new Set<number>();
    if (/^\d{1,3}(?:[ .,]\d{3})+$/u.test(token)) candidates.add(Number(token.replace(/[ .,]/gu, '')));
    const decimal = /^(\d+)[.,](\d{1,2})$/u.exec(token);
    if (decimal) candidates.add(Number(`${decimal[1]}.${decimal[2]}`));
    for (const part of token.split(' ')) {
      if (/^\d+$/u.test(part)) candidates.add(Number(part));
      const grouped = /^\d{1,3}(?:[.,]\d{3})+$/u.test(part) ? Number(part.replace(/[.,]/gu, '')) : null;
      if (grouped !== null) candidates.add(grouped);
      const partDecimal = /^(\d+)[.,](\d{1,2})$/u.exec(part);
      if (partDecimal) candidates.add(Number(`${partDecimal[1]}.${partDecimal[2]}`));
    }
    for (const value of candidates) {
      const scaled = Math.round(value * multiplier * 100) / 100;
      if (Number.isSafeInteger(scaled) && scaled > 0) found.add(scaled);
    }
  }
  return found;
}

export function amountInText(text: string, amount: number): boolean {
  return amountsInText(text).has(amount);
}

function depositVerified(text: string, amountKzt: number, depositKzt: number): boolean {
  if (amountInText(text, depositKzt)) return true;
  return [...text.matchAll(/(\d{1,3})\s*%/gu)].some(([, percent]) => Math.round(amountKzt * Number(percent) / 100) === depositKzt);
}

// ---------------------------------------------------------------------------------------------------------------------
// Decisions

export type ReplyDecision =
  | { kind: 'injection' }
  | { kind: 'ask'; reason: AskReason }
  | { kind: 'fits'; amountKzt: number; unknowns: Array<'taxes' | 'travel' | 'deposit' | 'expiry' | 'cancellation'> }
  | { kind: 'counter'; amountKzt: number; round: number; quoteKzt: number }
  | { kind: 'over'; quoteKzt: number };

/**
 * The counter-offer amount, or null when none is allowed. Round 1 is the ceiling, or counterPercent below the quote
 * when that is set; the last round is the ceiling as a final offer. Never above the ceiling, never below the floor,
 * always below the supplier's own price.
 */
export function counterOffer(mandate: Pick<MandatePayload, 'ceilingKzt' | 'totalBudgetKzt' | 'floorKzt' | 'counterPercent'>,
  quoteKzt: number, round: number): number | null {
  if (!Number.isSafeInteger(quoteKzt) || quoteKzt <= 0 || !Number.isInteger(round) || round < 1 || round > maxRounds) return null;
  const ceiling = effectiveCeiling(mandate);
  const floor = mandate.floorKzt ?? 1;
  if (quoteKzt <= ceiling || floor > ceiling) return null;
  let target = round >= maxRounds || mandate.counterPercent === null ? ceiling
    : Math.floor(quoteKzt * (100 - mandate.counterPercent) / 100);
  target = Math.min(target, ceiling);
  if (target >= 10_000) target = Math.floor(target / 1_000) * 1_000;
  target = Math.max(target, floor);
  return target >= floor && target <= ceiling && target < quoteKzt ? target : null;
}

export function decideOnReply(input: {
  mandate: MandatePayload; supplier: NegotiationSupplier; terms: ExtractedTerms | null; text: string; injection: boolean;
  brief: { start: string; end: string; timezone: string }; now: Date;
}): ReplyDecision {
  const { mandate, supplier, terms, text } = input;
  if (input.injection) return { kind: 'injection' };
  if (supplier.replies >= maxRepliesPerSupplier) return { kind: 'ask', reason: 'replies' };
  if (!terms) return { kind: 'ask', reason: 'no_terms' };
  if (terms.amountKzt === null) return { kind: 'ask', reason: 'no_price' };
  // The model's number must be one the supplier actually wrote.
  if (!amountInText(text, terms.amountKzt)) return { kind: 'ask', reason: 'price_unverified' };
  if (terms.scope !== 'matches') return { kind: 'ask', reason: 'scope' };
  const briefMinutes = Math.round((Date.parse(input.brief.end) - Date.parse(input.brief.start)) / 60_000);
  if (terms.coverageMinutes !== null && terms.coverageMinutes < briefMinutes) return { kind: 'ask', reason: 'coverage' };
  const today = localMinute(localClock(input.brief.timezone), input.now.getTime()).slice(0, 10);
  if (terms.expiresOn !== null && terms.expiresOn < today) return { kind: 'ask', reason: 'expired' };
  const must = mandate.mustHave;
  if (must.taxesIncluded && terms.taxes === 'excluded') return { kind: 'ask', reason: 'taxes' };
  if (must.travelIncluded && terms.travel === 'excluded') return { kind: 'ask', reason: 'travel' };
  if (must.maxDepositPercent !== null && terms.depositKzt !== null && terms.depositKzt > 0) {
    if (!depositVerified(text, terms.amountKzt, terms.depositKzt)) return { kind: 'ask', reason: 'deposit_unverified' };
    if (terms.depositKzt * 100 > terms.amountKzt * must.maxDepositPercent) return { kind: 'ask', reason: 'deposit' };
  }
  if (terms.amountKzt <= effectiveCeiling(mandate)) {
    const unknowns: Array<'taxes' | 'travel' | 'deposit' | 'expiry' | 'cancellation'> = [];
    if (must.taxesIncluded && terms.taxes === 'unknown') unknowns.push('taxes');
    if (must.travelIncluded && terms.travel === 'unknown') unknowns.push('travel');
    if (terms.depositKzt === null) unknowns.push('deposit');
    if (terms.expiresOn === null) unknowns.push('expiry');
    if (terms.cancellation === null) unknowns.push('cancellation');
    return { kind: 'fits', amountKzt: terms.amountKzt, unknowns };
  }
  if (supplier.rounds >= maxRounds) return { kind: 'over', quoteKzt: terms.amountKzt };
  const amount = counterOffer(mandate, terms.amountKzt, supplier.rounds + 1);
  return amount === null ? { kind: 'ask', reason: 'no_counter' }
    : { kind: 'counter', amountKzt: amount, round: supplier.rounds + 1, quoteKzt: terms.amountKzt };
}

export type DueAction = { kind: 'request' } | { kind: 'followup' } | { kind: 'counter'; amountKzt: number } | { kind: 'no_reply' }
  | { kind: 'invalid_counter' };

/** What the scheduler may do for one supplier right now, ignoring quiet hours and rate limits. */
export function dueAction(mandate: MandatePayload, supplier: NegotiationSupplier, now: Date): DueAction | null {
  if (supplier.pendingSend) return null;
  if (supplier.state === 'pending') return { kind: 'request' };
  if (supplier.state === 'counter_planned') {
    const amount = supplier.plannedCounterKzt;
    const floor = mandate.floorKzt ?? 1;
    // Rechecked against the current mandate right before sending: never above the ceiling, never below the floor.
    if (amount === null || amount > effectiveCeiling(mandate) || amount < floor || supplier.rounds >= maxRounds
      || (supplier.lastQuoteKzt !== null && amount >= supplier.lastQuoteKzt)) return { kind: 'invalid_counter' };
    return { kind: 'counter', amountKzt: amount };
  }
  if (supplier.state !== 'awaiting' || !supplier.lastSentAt) return null;
  const answered = supplier.lastReplyAt !== null && Date.parse(supplier.lastReplyAt) >= Date.parse(supplier.lastSentAt);
  if (answered || now.getTime() - Date.parse(supplier.lastSentAt) < mandate.followUpHours * 3_600_000) return null;
  return supplier.followUps < maxFollowUps ? { kind: 'followup' } : { kind: 'no_reply' };
}

export function inQuietHours(now: Date, timezone: string): boolean {
  const hour = Number(localMinute(localClock(timezone), now.getTime()).slice(11, 13));
  return hour >= quietStartHour || hour < quietEndHour;
}

/** Language of a supplier's own words. Header lines of a forwarded email are ignored. */
export function detectSupplierLanguage(text: string): SupplierLanguage | null {
  const body = text.split('\n').filter((line) => !/^\s*(?:from|to|subject|date|cc|reply-to|от|кому|тема|дата|копия)\s*:/iu.test(line)).join('\n');
  const kazakh = (body.match(/[әғқңөұүһі]/giu) ?? []).length;
  const cyrillic = (body.match(/[а-яё]/giu) ?? []).length;
  const latin = (body.match(/[a-z]/giu) ?? []).length;
  if (kazakh >= 2 && cyrillic + kazakh >= latin) return 'kk';
  if (cyrillic > 0 && cyrillic >= latin) return 'ru';
  if (latin > 0) return 'en';
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Supplier-facing wording. Templates are the deterministic fallback for anything a model drafts.

export function supplierMoney(amountKzt: number, language: SupplierLanguage): string {
  return `${amountKzt.toLocaleString(language === 'en' ? 'en-US' : 'ru-RU')} ₸`;
}

export function inclusiveNote(mustHave: Pick<MustHave, 'taxesIncluded' | 'travelIncluded'>, language: SupplierLanguage): string {
  const { taxesIncluded: taxes, travelIncluded: travel } = mustHave;
  if (!taxes && !travel) return '';
  if (language === 'en') return taxes && travel ? ' including taxes and travel' : taxes ? ' including taxes' : ' including travel';
  if (language === 'kk') return taxes && travel ? ' (салық пен жол ақысын қоса алғанда)' : taxes ? ' (салықты қоса алғанда)' : ' (жол ақысын қоса алғанда)';
  return taxes && travel ? ' с учётом налогов и выезда' : taxes ? ' с учётом налогов' : ' с учётом выезда';
}

export function followUpText(language: SupplierLanguage, replyBy: string): string {
  if (language === 'en') {
    return `Hello,\n\nA gentle reminder about our request below. Could you let us know if you are available and on what terms? We would be glad to hear from you by ${replyBy}.\n\nThank you!`;
  }
  if (language === 'kk') {
    return `Сәлеметсіз бе!\n\nТөмендегі сұрауымыз туралы еске саламыз. Қолыңыз бос па және шарттарыңыз қандай екенін айтып жібересіз бе? ${replyBy} дейін жауап берсеңіз, қуанамыз.\n\nРақмет!`;
  }
  return `Здравствуйте!\n\nНапоминаем о нашем запросе ниже. Подскажите, пожалуйста, получится ли у вас и на каких условиях? Будем рады ответу до ${replyBy}.\n\nСпасибо!`;
}

export function counterText(language: SupplierLanguage, amountKzt: number, final: boolean, inclusive: string): string {
  const amount = supplierMoney(amountKzt, language);
  if (language === 'en') {
    const offer = final ? `We can offer ${amount}${inclusive}, which is the maximum of our budget for this work.`
      : `Our budget for this work is ${amount}${inclusive}.`;
    return `Hello,\n\nThank you for your offer. ${offer} Would you be able to do it for this amount on the same terms?\n\nWe would be glad to hear back from you in reply to this email. The organiser will make the final decision.\n\nThank you!`;
  }
  if (language === 'kk') {
    const offer = final ? `Біз ${amount}${inclusive} ұсына аламыз — бұл осы жұмысқа арналған бюджетіміздің ең жоғарғы шегі.`
      : `Бұл жұмысқа арналған бюджетіміз — ${amount}${inclusive}.`;
    return `Сәлеметсіз бе!\n\nҰсынысыңызға рақмет. ${offer} Осы сомаға сол шарттармен орындай аласыз ба?\n\nОсы хатқа жауап берсеңіз, қуанамыз. Соңғы шешімді ұйымдастырушы шығарады.\n\nРақмет!`;
  }
  const offer = final ? `Можем предложить ${amount}${inclusive} — это максимум нашего бюджета на эту работу.`
    : `Наш бюджет на эту работу — ${amount}${inclusive}.`;
  return `Здравствуйте!\n\nСпасибо за ваше предложение. ${offer} Получится ли у вас выполнить её за эту сумму на тех же условиях?\n\nБудем рады вашему ответу на это письмо. Окончательное решение примет организатор.\n\nСпасибо!`;
}

/** Words an autonomous email must never contain: payment, booking commitments, contacts, other channels. */
const bannedStems = [
  // ru
  'предоплат', 'оплат', 'перевед', 'перевод', 'карт', 'реквизит', 'счёт', 'счет', 'телефон', 'адрес', 'подтвержд', 'брон', 'принима',
  'соглас', 'договорил', 'задат', 'аванс',
  // kk
  'төле', 'карта', 'аудар', 'мекенжай', 'раста', 'бронда', 'келісеміз', 'келістік', 'қабылда',
  // en
  'deposit', 'prepay', 'pay', 'card', 'transfer', 'wire', 'bank', 'invoice', 'phone', 'address', 'confirm', 'accept', 'agree', 'book',
  'advance', 'contract',
  // channels and links
  'whatsapp', 'telegram', 'viber', 'http', 'www.',
];

function amountForms(amountKzt: number): string[] {
  const plain = String(amountKzt);
  const grouped = plain.replace(/\B(?=(\d{3})+(?!\d))/gu, ' ');
  return [...new Set([grouped.replaceAll(' ', ' '), grouped.replaceAll(' ', '\u202f'), grouped, grouped.replaceAll(' ', ','),
    grouped.replaceAll(' ', '.'), plain])].sort((a, b) => b.length - a.length);
}

/**
 * Accepts a model-drafted email body only if it is plain polite text in the expected language that mentions the counter
 * amount and no other number, no contact, link, payment or commitment. Returns the cleaned body or null (use the template).
 */
export function acceptDraft(text: unknown, context: { language: SupplierLanguage; amountKzt: number }): string | null {
  if (typeof text !== 'string') return null;
  const body = text.replace(/\r\n?/gu, '\n').replace(/[ \t]+\n/gu, '\n').trim();
  if (body.length < 40 || body.length > 1200) return null;
  if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/u.test(body)) return null;
  if (/[@<>{}[\]\\|`$]/u.test(body)) return null;
  const lower = body.toLowerCase();
  if (bannedStems.some((stem) => lower.includes(stem))) return null;
  let rest = body;
  let mentioned = false;
  for (const form of amountForms(context.amountKzt)) {
    if (rest.includes(form)) mentioned = true;
    rest = rest.split(form).join(' ');
  }
  if (!mentioned || /\d/u.test(rest)) return null;
  const kazakh = (body.match(/[әғқңөұүһі]/giu) ?? []).length;
  const cyrillic = (body.match(/[а-яё]/giu) ?? []).length;
  const latin = (body.match(/[a-z]/giu) ?? []).length;
  if (context.language === 'en' && !(latin > 20 && cyrillic === 0)) return null;
  if (context.language === 'ru' && !(cyrillic > 20 && latin === 0 && kazakh === 0)) return null;
  if (context.language === 'kk' && !(kazakh >= 2 && latin === 0)) return null;
  return body;
}

// ---------------------------------------------------------------------------------------------------------------------
// Owner commands

const stopPatterns = [
  /^(?:стоп|останови(?:ть)?|прекрати(?:ть)?|отмени(?:ть)?)\s+(?:все\s+)?(?:авто)?(?:переговоры|торг|торги)$/iu,
  /^(?:stop|cancel|halt)\s+(?:all\s+)?(?:the\s+)?(?:negotiations?|negotiating|auto[- ]?negotiations?)$/iu,
  /^(?:келіссөзді|келіссөздерді|саудаласуды)\s+(?:тоқтат|доғар)$/iu,
  /^(?:тоқтат|доғар)\s+(?:келіссөзді|келіссөздерді|саудаласуды)$/iu,
];

export function isStopNegotiationsText(text: string): boolean {
  const clean = text.trim().replace(/[.!…]+$/u, '').replace(/\s+/gu, ' ');
  return clean.length <= 60 && stopPatterns.some((pattern) => pattern.test(clean));
}
