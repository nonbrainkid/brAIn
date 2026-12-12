import { createHash } from 'node:crypto';
import { z } from 'zod';
import { eventCityKey } from './event-provider-directory.js';

const maxAmountMinor = 100_000_000 * 100;
export const maxSupplierReplyRevision = 24;
export const maxForwardedQuoteText = 2_200;
export const isEventQuoteCapture = (text: string) => /^\/event-quote(?:@\w+)?(?=\s|$)/iu.test(text.trim());
/** Same capture of a forwarded message for the email-reply command (supplier-email.ts). */
export const supplierEmailCapturePattern = /^\/event-email-reply(?:@\w+)?(?=\s|$)/iu;
const timestamp = z.iso.datetime({ offset: true }).refine((value) => Number.isFinite(Date.parse(value)));
const termsText = (limit: number) => z.string().trim().min(1).max(limit).refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value));
const fees = z.enum(['included', 'excluded', 'unknown']);
const evidence = z.string().max(maxForwardedQuoteText).refine((value) => value.trim().length > 0
  && !/[\p{Cc}\p{Bidi_Control}]/u.test(value.replace(/[\r\n\t]/gu, '')));
const supplierReply = z.object({ contactId: z.uuid(), revision: z.int().min(1).max(maxSupplierReplyRevision) });
const quoteFields = z.object({
  leadId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/u),
  amountMinor: z.int().positive().max(maxAmountMinor),
  depositMinor: z.int().nonnegative().max(maxAmountMinor).nullable(),
  coverageMinutes: z.int().min(1).max(720),
  expiresAt: timestamp.nullable(),
  taxes: fees,
  travel: fees,
  scope: z.enum(['matches', 'differs', 'unknown']),
  deliverables: termsText(240),
  cancellation: termsText(160).nullable(),
  evidence: evidence.optional(),
  evidenceKind: z.enum(['selected-forward', 'owner-pasted', 'supplier-reply']),
  supplierReply: supplierReply.optional(),
});

function validDeposit({ amountMinor, depositMinor }: z.infer<typeof quoteFields>): boolean {
  return depositMinor === null || depositMinor <= amountMinor;
}

const depositRule = { path: ['depositMinor'], message: 'Deposit must not exceed the quoted amount' };
const evidenceRule = { path: ['evidenceKind'], message: 'Use one original quote source' };

function validEvidence(quote: z.infer<typeof quoteFields>): boolean {
  return quote.evidenceKind === 'supplier-reply' ? quote.supplierReply !== undefined && quote.evidence === undefined
    : quote.supplierReply === undefined && quote.evidence !== undefined;
}

export const eventQuoteInputSchema = quoteFields.refine(validDeposit, depositRule).refine(validEvidence, evidenceRule);
export const eventQuoteSchema = quoteFields.extend({
  id: z.uuid(),
  observedAt: timestamp,
  scopeKey: z.string().regex(/^[a-f0-9]{64}$/u),
}).refine(validDeposit, depositRule).refine(validEvidence, evidenceRule);

export type EventQuoteInput = z.infer<typeof eventQuoteInputSchema>;
export type EventQuote = z.infer<typeof eventQuoteSchema>;

export function supplierQuoteIsCurrent(quote: Pick<EventQuote, 'supplierReply'>, contactId: string, revision: number): boolean {
  const source = quote.supplierReply;
  return source ? source.contactId === contactId && source.revision === revision : revision === 0;
}

type BriefScope = { role: string; city: string; timezone: string; start: string; end: string; deliverables: string };

export function quoteScopeKey(brief: BriefScope): string {
  const scope = [brief.role, eventCityKey(brief.city), brief.timezone, Date.parse(brief.start), Date.parse(brief.end),
    brief.deliverables.trim().normalize('NFC')];
  return createHash('sha256').update(JSON.stringify(scope)).digest('hex');
}

export function parseKztMinor(value: string): number | null {
  const match = /^(0|[1-9]\d{0,8})(?:\.(\d{1,2}))?$/u.exec(value.trim());
  if (!match) return null;
  const whole = Number(match[1]);
  const minor = whole * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  return minor <= maxAmountMinor ? minor : null;
}

export function assessEventQuote(brief: BriefScope & { budgetKzt: number }, quote: Pick<EventQuote,
  'scope' | 'scopeKey' | 'coverageMinutes' | 'amountMinor' | 'expiresAt' | 'taxes' | 'travel' | 'depositMinor' | 'cancellation'>, now: Date) {
  const matchesScope = quote.scope === 'matches' && quote.scopeKey === quoteScopeKey(brief);
  const coverageMatches = Date.parse(brief.end) - Date.parse(brief.start) === quote.coverageMinutes * 60_000;
  const overBudget = quote.amountMinor > brief.budgetKzt * 100;
  const expiryUnknown = quote.expiresAt === null;
  const expired = quote.expiresAt !== null && Date.parse(quote.expiresAt) <= now.getTime();
  const feesKnownIncluded = quote.taxes === 'included' && quote.travel === 'included';
  const readyForComparison = Number.isFinite(now.getTime()) && matchesScope && coverageMatches && feesKnownIncluded
    && !expiryUnknown && !expired && quote.depositMinor !== null && quote.cancellation !== null;
  return { matchesScope, coverageMatches, overBudget, expired, expiryUnknown, feesKnownIncluded, readyForComparison };
}
