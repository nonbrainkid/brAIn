import assert from 'node:assert/strict';
import test from 'node:test';
import { assessEventQuote, eventQuoteInputSchema, eventQuoteSchema, parseKztMinor, quoteScopeKey } from '../src/event-quote-terms.js';
import type { EventQuote, EventQuoteInput } from '../src/event-quote-terms.js';

const brief = {
  title: 'Internal production name', role: 'photographer', city: 'Almaty', timezone: 'Asia/Almaty',
  start: '2026-12-03T18:00:00+05:00', end: '2026-12-03T20:00:00+05:00',
  deliverables: '30 edited event photos', budgetKzt: 85_000,
};
const input: EventQuoteInput = {
  leadId: 'portfolio-photographer', amountMinor: 8_500_000, depositMinor: 2_000_000, coverageMinutes: 120,
  expiresAt: '2026-12-01T18:00:00+05:00', taxes: 'included', travel: 'included', scope: 'matches',
  deliverables: '30 edited event photos', cancellation: 'Refundable up to 48 hours before the event',
  evidence: '  На 3 декабря свободен.\r\n\t85 000 ₸ вместе с выездом.\n', evidenceKind: 'selected-forward',
};
const quote: EventQuote = { ...input, id: '8b5f969d-80a9-475b-a399-53811c0872ce',
  observedAt: '2026-11-24T09:00:00Z', scopeKey: quoteScopeKey(brief) };
const now = new Date('2026-11-24T12:00:00Z');

test('KZT parsing yields exact minor units without rounding or alternate amount syntax', () => {
  for (const [value, minor] of [
    ['0', 0], ['0.01', 1], ['0.5', 50], ['85000', 8_500_000], ['85000.09', 8_500_009],
    ['85000.10', 8_500_010], ['99999999.99', 9_999_999_999], ['100000000.00', 10_000_000_000],
  ] as const) assert.equal(parseKztMinor(value), minor, value);

  for (const value of ['1.234', '1e3', '85000,50', '85 000', '85,000', '85000 ₸', '+85000', '-1', '0001',
    '0x20', 'Infinity', '100000000.01', '100000001', '', '  ']) assert.equal(parseKztMinor(value), null, value);
});

test('quote schemas preserve original evidence and enforce bounded and honest field values', () => {
  assert.equal(eventQuoteInputSchema.parse(input).evidence, input.evidence);
  assert.equal(eventQuoteSchema.parse(quote).scopeKey, quote.scopeKey);
  assert.equal(eventQuoteInputSchema.parse({ ...input, depositMinor: 0 }).depositMinor, 0);
  assert.equal(eventQuoteInputSchema.parse({ ...input, depositMinor: null }).depositMinor, null);
  assert.equal(eventQuoteInputSchema.parse({ ...input, evidence: '👩‍👧' }).evidence, '👩‍👧');

  for (const patch of [{ amountMinor: 0 }, { amountMinor: 90.5 }, { amountMinor: 10_000_000_001 },
    { depositMinor: -1 }, { depositMinor: input.amountMinor + 1 }, { coverageMinutes: 721 }, { coverageMinutes: 0 },
    { expiresAt: '2026-12-01T18:00:00' }, { taxes: 'maybe' }, { leadId: '../../other' },
    { deliverables: 'x'.repeat(241) }, { cancellation: 'x'.repeat(161) }, { evidence: 'x'.repeat(2_201) },
    { evidence: '\t\n' }, { evidence: 'misread\u202E' }, { evidence: '\u001b[1m' }, { evidenceKind: 'verified-vendor' }]) {
    assert.equal(eventQuoteInputSchema.safeParse({ ...input, ...patch }).success, false, JSON.stringify(patch).slice(0, 75));
  }
  assert.equal(eventQuoteSchema.safeParse({ ...quote, depositMinor: input.amountMinor + 1 }).success, false);
  assert.equal(eventQuoteSchema.safeParse({ ...quote, scopeKey: 'unbound' }).success, false);
});

test('scope keys normalize city aliases and offsets while reacting to material scope changes', () => {
  const alias = { ...brief, city: 'Алматы қаласы, Қазақстан', start: '2026-12-03T13:00:00Z', end: '2026-12-03T15:00:00Z',
    budgetKzt: 120_000, title: 'Revised internal name' };
  assert.equal(quoteScopeKey(alias), quote.scopeKey);

  for (const patch of [{ city: 'Astana' }, { timezone: 'UTC' }, { start: '2026-12-03T18:10:00+05:00' },
    { end: '2026-12-03T19:59:00+05:00' }, { deliverables: '31 edited event photos' }, { role: 'videographer' }, { role: 'av' }]) {
    assert.notEqual(quoteScopeKey({ ...brief, ...patch }), quote.scopeKey, JSON.stringify(patch));
  }
});

test('assessment separates exact scope, duration, expiry and budget checks', () => {
  assert.deepEqual(assessEventQuote(brief, quote, now), { matchesScope: true, coverageMatches: true, overBudget: false,
    expired: false, expiryUnknown: false, feesKnownIncluded: true, readyForComparison: true });
  const over = assessEventQuote(brief, { ...quote, amountMinor: quote.amountMinor + 1 }, now);
  assert.equal(over.overBudget, true);
  assert.equal(over.readyForComparison, true);
  const changed = assessEventQuote({ ...brief, deliverables: '30 edited photos and same-day previews' }, quote, now);
  assert.equal(changed.matchesScope, false);
  assert.equal(changed.coverageMatches, true);
  assert.equal(changed.readyForComparison, false);
  const shorter = assessEventQuote(brief, { ...quote, coverageMinutes: 119 }, now);
  assert.equal(shorter.matchesScope, true);
  assert.equal(shorter.coverageMatches, false);
  assert.equal(shorter.readyForComparison, false);
  const expiry = assessEventQuote(brief, quote, new Date(quote.expiresAt!));
  assert.equal(expiry.expired, true);
  assert.equal(expiry.readyForComparison, false);
});

test('incomplete, incompatible and stale offers remain inspectable with comparison disabled', () => {
  for (const patch of [{ scope: 'unknown' }, { scope: 'differs' }, { cancellation: null }, { depositMinor: null },
    { taxes: 'excluded' }, { travel: 'unknown' }, { expiresAt: null }] as const) {
    const result = assessEventQuote(brief, { ...quote, ...patch }, now);
    assert.equal(result.readyForComparison, false, JSON.stringify(patch));
  }
  const unknownExpiry = assessEventQuote(brief, { ...quote, expiresAt: null }, now);
  assert.equal(unknownExpiry.expiryUnknown, true);
  assert.equal(unknownExpiry.expired, false);
  assert.equal(assessEventQuote(brief, quote, new Date('invalid')).readyForComparison, false);
});
