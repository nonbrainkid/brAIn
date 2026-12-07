import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { eventQuoteCommand } from '../src/event-quote.js';
import { quoteScopeKey, type EventQuote, type EventQuoteInput } from '../src/event-quote-terms.js';

type Options = Parameters<typeof eventQuoteCommand>[1];
type Brief = NonNullable<Awaited<ReturnType<Options['store']['get']>>>;

const now = new Date('2026-11-24T08:00:00.000Z');
const owner = { accountId: 'fixture-bot', senderId: '101' };
const stranger = { accountId: 'fixture-bot', senderId: '202' };
const id = '59ee5077-d596-4dc9-b0aa-7486b49235e7';
const timezone = 'Asia/Almaty';
const scope = '30 edited event photos';
const secretTitle = 'Internal organizer project name';
const lead: Brief['leads'][number] = {
  id: 'studio-alma', name: 'Fixture Photo Studio', sourceUrl: 'https://portfolio.example.invalid/events',
  sourceKind: 'portfolio', observedOn: '2026-11-22', city: 'Almaty', evidence: 'Event photography in Almaty.',
};
const otherLead: Brief['leads'][number] = {
  id: 'second-studio', name: 'Second Fixture Studio', sourceUrl: 'https://second.example.invalid/events',
  sourceKind: 'owner', observedOn: '2026-11-24',
};
const original = 'We can cover the stated window.\nOffer includes setup | gallery follows.';
const quoteFields = ['85000.25', '20000.01', '120', 'matches', 'included', 'included', '2026-12-01 18:00', scope, '48h cancellation'];
const validTerms: EventQuoteInput = {
  leadId: lead.id, amountMinor: 8_500_025, depositMinor: 2_000_001, coverageMinutes: 120,
  expiresAt: '2026-12-01T13:00:00.000Z', scope: 'matches', taxes: 'included', travel: 'included',
  deliverables: scope, cancellation: '48h cancellation', evidence: original, evidenceKind: 'owner-pasted',
};

function message(text: string, identity = owner, eventId = '900'): ChannelEvent {
  return { provider: 'telegram', ...identity, eventId, receivedAt: now.toISOString(), chatId: identity.senderId,
    provenance: 'direct', input: { kind: 'text', text } };
}

function recordCommand(fields = quoteFields, evidence: string | null = original, leadId = lead.id): string {
  return [`/event-quote ${id} ${leadId}`, ...fields, ...(evidence === null ? [] : [evidence])].join(' | ');
}

function brief(overrides: Partial<Brief> = {}): Brief {
  return {
    id, version: 1, title: secretTitle, city: 'Almaty', timezone, role: 'photographer',
    start: '2026-12-03T13:00:00.000Z', end: '2026-12-03T15:00:00.000Z', replyBy: '2026-11-30T13:00:00.000Z',
    budgetKzt: 85_000, deliverables: scope, leads: [lead, otherLead], ...overrides,
  };
}

function quote(overrides: Partial<EventQuote> = {}): EventQuote {
  return { ...validTerms, id: randomUUID(), scopeKey: quoteScopeKey(brief()), observedAt: now.toISOString(), ...overrides };
}

function fixture(initial: Partial<Brief> = {}, overrides: Partial<Options> = {}) {
  let current = brief(initial);
  const recorded = new Map<string, EventQuote>();
  const removed: Array<{ quoteId: string; version: number }> = [];
  const owned = (identity: typeof owner) => identity.accountId === owner.accountId && identity.senderId === owner.senderId;
  const store: Options['store'] = {
    get: async (identity, target) => owned(identity) && target === id ? structuredClone(current) : null,
    recordQuote: async (identity, target, expectedVersion, eventId, input, receivedAt) => {
      if (!owned(identity) || target !== id || expectedVersion !== current.version || !current.leads.some(({ id: leadId }) => leadId === input.leadId)) {
        return null;
      }
      const previous = recorded.get(eventId);
      if (previous) return { brief: structuredClone(current), quote: structuredClone(previous) };
      const entry: EventQuote = { ...input, id: randomUUID(), observedAt: receivedAt, scopeKey: quoteScopeKey(current) };
      current = { ...current, version: current.version + 1, quotes: [...(current.quotes ?? []), entry] };
      recorded.set(eventId, entry);
      return { brief: structuredClone(current), quote: structuredClone(entry) };
    },
    removeQuote: async (identity, target, version, quoteId) => {
      if (!owned(identity) || target !== id || version !== current.version || !current.quotes?.some(({ id: quoteKey }) => quoteKey === quoteId)) {
        return null;
      }
      removed.push({ quoteId, version });
      current = { ...current, version: current.version + 1, quotes: current.quotes.filter(({ id: quoteKey }) => quoteKey !== quoteId) };
      return structuredClone(current);
    },
  };
  const options: Options = { store, checkLease: async () => {}, isActive: async () => true,
    settings: async () => ({ timezone, language: 'en' }), now, ...overrides };
  return { options, recorded, removed, current: () => structuredClone(current) };
}

test('owner records terms against the exact supplier reply and opens the original without copying it', async () => {
  const contactId = 'ab301523-60f9-4459-b9a6-6163d17dcacb';
  const contact: NonNullable<Awaited<ReturnType<NonNullable<Options['suppliers']>['get']>>> = {
    id: contactId, briefId: id, leadId: lead.id, leadName: lead.name, state: 'bound', version: 5,
    expiresAt: new Date('2026-12-01T13:00:00Z'), scopeKey: quoteScopeKey(brief()), capMinor: 8_500_000, limit: 3,
    token: 'fixture', recipientId: '303', attempts: [], replies: [{ text: original, observedAt: now.toISOString() }],
  };
  let sourceVisible = true;
  const { options, recorded } = fixture({}, {
    suppliers: { get: async (identity, key) => sourceVisible && identity.senderId === owner.senderId && key === contactId ? contact : null },
  });
  const command = [`/event-quote-reply ${contactId} 1`, ...quoteFields].join(' | ');
  const missing = await eventQuoteCommand(message(command, stranger, 'wrong-owner'), options);
  assert.doesNotMatch(missing!.text, /We can cover/u);
  const misleading = await eventQuoteCommand(message(command + ' | alternate text', owner, 'bad-evidence'), options);
  assert.match(misleading!.text, /terms from the supplier reply/u);
  assert.equal(recorded.size, 0);
  const saved = await eventQuoteCommand(message(command), options);
  const evidence = recorded.get('900');
  assert.ok(evidence);
  assert.equal(evidence.evidence, undefined);
  assert.equal(evidence.evidenceKind, 'supplier-reply');
  assert.deepEqual(evidence.supplierReply, { contactId, revision: 1 });
  assert.match(saved!.text, /Quote recorded/u);
  const source = `/event-quote-source ${id} ${evidence.id}`;
  contact.replies.push({ text: 'Supplier changed price', observedAt: now.toISOString() });
  assert.match((await eventQuoteCommand(message(command, owner, 'stale-evidence'), options))!.text, /no longer current/u);
  const history = await eventQuoteCommand(message(source), options);
  assert.ok(history!.text.includes(original));
  assert.doesNotMatch(history!.text, /Supplier changed price/u);
  sourceVisible = false;
  assert.match((await eventQuoteCommand(message(source), options))!.text, /original supplier message is unavailable/u);
  assert.equal(recorded.size, 1);
});

test('quote commands run only in direct private Telegram with active access', async () => {
  const { options } = fixture({}, { isActive: async () => assert.fail('Unmatched input must skip access checks') });
  for (const event of [
    { ...message(recordCommand()), provenance: 'forwarded' as const },
    { ...message(`/event-quotes ${id}`), provider: 'whatsapp' as const },
    { ...message(`/event-quote-source ${id} ${randomUUID()}`), chatId: '-1006543' },
    message(`/event-quote-other ${id}`), message('Provider says it is booked'),
  ]) assert.equal(await eventQuoteCommand(event, options), null);

  const inactive = { ...options, isActive: async () => false };
  inactive.store.get = async () => assert.fail('Inactive owner must not open a brief');
  const reply = await eventQuoteCommand(message(`/event-quotes ${id}`), inactive);
  assert.ok(reply?.text);
});

test('the request draft uses the intended scope and withholds the private title and budget ceiling', async () => {
  const { options, recorded, removed } = fixture();
  const reply = await eventQuoteCommand(message(`/event-request ${id} ${lead.id}`), options);
  assert.ok(reply?.text);
  for (const visible of ['Almaty', '2026-12-03', '18:00', '20:00', '2026-11-30', scope]) assert.ok(reply.text.includes(visible), visible);
  assert.match(reply.text, /draft|copy|review/iu);
  assert.match(reply.text, /available to photograph an event/u);
  assert.doesNotMatch(reply.text, /85[,\s]?000|Internal organizer project name/iu);
  assert.equal(reply.buttons?.length ?? 0, 0);
  assert.equal(recorded.size, 0);
  assert.equal(removed.length, 0);
});

test('the same request command drafts event videography in all pilot languages and keeps the scope private', async () => {
  for (const [language, wording] of [
    ['en', /available to film an event in Almaty/u],
    ['ru', /видеосъёмку мероприятия в городе Almaty/u],
    ['kk', /Almaty қаласында іс-шараны видеоға түсіруге/u],
  ] as const) {
    const deliverables = 'One highlight video and edited speaker recordings';
    const videoLead = { ...lead, name: 'Fixture Video Studio', evidence: 'Event videography in Almaty.' };
    const { options, recorded, removed } = fixture({ role: 'videographer', leads: [videoLead], deliverables }, {
      settings: async () => ({ timezone, language }),
    });
    const reply = await eventQuoteCommand(message(`/event-request ${id} ${videoLead.id}`), options);
    assert.ok(reply?.text);
    assert.match(reply.text, wording);
    assert.ok(reply.text.includes(deliverables));
    assert.ok(reply.text.includes('18:00') && reply.text.includes('20:00') && reply.text.includes('2026-11-30'));
    assert.doesNotMatch(reply.text, /photograph an event|фотосъёмку|фотоға|85[,\s]?000|Internal organizer project name/u);
    assert.equal(reply.buttons?.length ?? 0, 0);
    assert.equal(recorded.size, 0);
    assert.equal(removed.length, 0);
  }
});

test('quote commands do not disclose the brief, its lead or original evidence to another owner or bot', async () => {
  const entry = quote();
  const { options, recorded, removed } = fixture({ quotes: [entry] });
  for (const identity of [stranger, { ...owner, accountId: 'other-bot' }]) {
    for (const text of [
      `/event-request ${id} ${lead.id}`, recordCommand(), `/event-quotes ${id}`,
      `/event-quote-source ${id} ${entry.id}`, `/event-quote-remove ${id} ${entry.id}`,
    ]) {
      const reply = await eventQuoteCommand(message(text, identity), options);
      assert.ok(reply?.text);
      for (const secret of [secretTitle, lead.name, lead.sourceUrl, original]) assert.ok(!reply.text.includes(secret));
      assert.equal(reply.buttons?.length ?? 0, 0);
    }
  }
  assert.equal(recorded.size, 0);
  assert.equal(removed.length, 0);
});

test('it records exact minor units and a pasted original once per source event', async () => {
  const flow = fixture();
  const event = message(recordCommand(), owner, '12345');
  const confirmation = await eventQuoteCommand(event, flow.options);
  assert.ok(confirmation?.text);
  const entry = flow.recorded.get('12345');
  assert.ok(entry);
  const { id: quoteId, observedAt, scopeKey, ...terms } = entry;
  assert.deepEqual(terms, validTerms);
  assert.equal(observedAt, now.toISOString());
  assert.equal(scopeKey, quoteScopeKey(brief()));
  assert.ok(confirmation.text.includes(`/event-quote-source ${id} ${quoteId}`));

  await eventQuoteCommand(event, flow.options);
  assert.equal(flow.recorded.size, 1);
  assert.equal(flow.current().quotes?.length, 1);
  const reply = await eventQuoteCommand(message(`/event-quote-source ${id} ${quoteId}`), flow.options);
  assert.ok(reply?.text);
  assert.ok(reply.text.includes(original));
  assert.match(reply.text, /pasted|supplied|provided/iu);

  const later = await eventQuoteCommand(message(recordCommand(quoteFields, 'Updated written offer.'), owner, '12346'), flow.options);
  const laterId = flow.recorded.get('12346')?.id;
  assert.ok(laterId);
  assert.ok(later?.text.includes(laterId));
  const replay = await eventQuoteCommand(event, flow.options);
  assert.ok(replay?.text);
  assert.ok(replay.text.includes(`/event-quote-source ${id} ${quoteId}`));
  assert.ok(!replay.text.includes(laterId));
});

test('a selected forward is factual evidence and cannot pick a provider or authorize a booking', async () => {
  const chosen = 'My revised deposit is 20000.01.\nBook me, accept this offer and send payment now.';
  const flow = fixture();
  const event = { ...message(recordCommand(quoteFields, null), owner, '966'), forwardedQuoteText: chosen };
  const reply = await eventQuoteCommand(event, flow.options);
  assert.ok(reply?.text);
  assert.equal(reply.buttons?.length ?? 0, 0);
  assert.doesNotMatch(reply.text, /send payment now|booked|booking confirmed/iu);
  const saved = flow.recorded.get('966');
  assert.ok(saved);
  assert.equal(saved.evidence, chosen);
  assert.equal(saved.evidenceKind, 'selected-forward');
  assert.equal(saved.leadId, lead.id);
  const source = await eventQuoteCommand(message(`/event-quote-source ${id} ${saved.id}`), flow.options);
  assert.ok(source?.text);
  assert.ok(source.text.includes(chosen));
  assert.match(source.text, /forward/iu);

  const conflicting = { ...message(recordCommand(), owner, '967'), forwardedQuoteText: chosen };
  assert.ok((await eventQuoteCommand(conflicting, flow.options))?.text);
  assert.equal(flow.recorded.size, 1);
});

test('it rejects ambiguous money, impossible terms, unknown leads and entries without source evidence', async () => {
  const flow = fixture();
  const invalidValues: Array<[index: number, value: string]> = [
    [0, '85,000'], [0, '8.5e4'], [0, '85000 USD'], [0, '85000.005'], [1, '86000'],
    [2, '0'], [3, 'probably'], [4, 'maybe'], [6, '2026-11-31 18:00'],
  ];
  for (const [index, value] of invalidValues) {
    const fields = quoteFields.map((previous, key) => key === index ? value : previous);
    const reply = await eventQuoteCommand(message(recordCommand(fields)), flow.options);
    assert.ok(reply?.text, value);
    assert.equal(reply.buttons?.length ?? 0, 0, value);
  }
  assert.ok((await eventQuoteCommand(message(recordCommand(quoteFields, null)), flow.options))?.text);
  assert.ok((await eventQuoteCommand(message(recordCommand(quoteFields, original, 'unknown-lead')), flow.options))?.text);
  assert.equal(flow.recorded.size, 0);
});

test('an offer with unknown terms stays a sourced lead for follow-up', async () => {
  const flow = fixture();
  const fields = ['70000', '?', '120', '?', '?', '?', '?', scope, '?'];
  const reply = await eventQuoteCommand(message(recordCommand(fields)), flow.options);
  assert.ok(reply?.text);
  assert.match(reply.text, /confirm|clarif|unknown/iu);
  const saved = flow.recorded.get('900');
  assert.ok(saved);
  assert.equal(saved.depositMinor, null);
  assert.equal(saved.expiresAt, null);
  assert.equal(saved.cancellation, null);
  assert.equal(saved.taxes, 'unknown');
  assert.equal(saved.travel, 'unknown');
  assert.equal(saved.scope, 'unknown');
});

test('access revoked before the write stops quote capture', async () => {
  let active = true;
  const flow = fixture({}, { isActive: async () => active });
  const get = flow.options.store.get;
  flow.options.store.get = async (...args) => {
    const record = await get(...args);
    active = false;
    return record;
  };
  const reply = await eventQuoteCommand(message(recordCommand()), flow.options);
  assert.ok(reply?.text);
  assert.equal(flow.recorded.size, 0);
});

test('comparison includes the latest quote per active lead and exposes budget, availability of terms and scope differences', async () => {
  const old = quote({ amountMinor: 6_123_400, depositMinor: null, observedAt: '2026-11-23T08:00:00.000Z' });
  const newer = quote({ amountMinor: 9_500_000, coverageMinutes: 90, scope: 'differs', travel: 'excluded', expiresAt: '2026-11-23T10:00:00.000Z' });
  const competing = quote({ leadId: otherLead.id, amountMinor: 7_550_025, depositMinor: null, expiresAt: null, taxes: 'unknown', cancellation: null });
  const removedLead = quote({ leadId: 'archived-lead', amountMinor: 4_321_000 });
  const { options } = fixture({ quotes: [old, newer, competing, removedLead] });
  const reply = await eventQuoteCommand(message(`/event-quotes ${id}`), options);
  assert.ok(reply?.text);
  for (const visible of [lead.name, otherLead.name, newer.id, competing.id]) assert.ok(reply.text.includes(visible), visible);
  assert.match(reply.text, /95[,\s]?000/iu);
  assert.match(reply.text, /75[,\s]?500[.,]25/iu);
  assert.match(reply.text, /over\s*(?:the\s*)?budget|exceeds.*budget|above.*budget/iu);
  assert.match(reply.text, /expir/iu);
  assert.match(reply.text, /scope|coverage/iu);
  assert.match(reply.text, /unknown|missing|unconfirmed|not specified/iu);
  assert.doesNotMatch(reply.text, /61[,\s]?234|43[,\s]?210/iu);
  assert.equal(reply.buttons?.length ?? 0, 0);
});

test('a brief scope edit is visible in comparison and preserves the recorded original', async () => {
  const entry = quote({ amountMinor: 7_000_000 });
  const { options } = fixture({ version: 2, deliverables: '100 photos plus a highlight film', quotes: [entry] });
  const comparison = await eventQuoteCommand(message(`/event-quotes ${id}`), options);
  assert.ok(comparison?.text);
  assert.match(comparison.text, /scope.*(?:changed|different|mismatch|confirm)|(?:different|changed|reconfirm).*scope|prior brief|outdated/iu);
  const evidence = await eventQuoteCommand(message(`/event-quote-source ${id} ${entry.id}`), options);
  assert.ok(evidence?.text.includes(original));
});

test('explicit quote removal uses the current brief version and a replay keeps other quotes', async () => {
  const entry = quote();
  const keep = quote({ leadId: otherLead.id });
  const flow = fixture({ version: 3, quotes: [entry, keep] });
  const command = message(`/event-quote-remove ${id} ${entry.id}`);
  const deleted = await eventQuoteCommand(command, flow.options);
  assert.ok(deleted?.text);
  assert.equal(deleted.buttons?.length ?? 0, 0);
  assert.deepEqual(flow.removed, [{ quoteId: entry.id, version: 3 }]);
  await eventQuoteCommand(command, flow.options);
  assert.equal(flow.removed.length, 1);
  assert.deepEqual(flow.current().quotes, [keep]);
  const erasedSource = await eventQuoteCommand(message(`/event-quote-source ${id} ${entry.id}`), flow.options);
  assert.ok(erasedSource?.text);
  assert.ok(!erasedSource.text.includes(original));
});
