import assert from 'node:assert/strict';
import { shortId, tap } from '../src/commands.js';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { supplierQuoteFields } from '../src/event-quote.js';
import { quoteScopeKey, type EventQuote } from '../src/event-quote-terms.js';
import { eventSupplierCommand } from '../src/event-supplier.js';
import { TelegramBotApiError } from '../src/telegram.js';

type Options = Parameters<typeof eventSupplierCommand>[1];
type Store = Options['store'];
type Brief = NonNullable<Awaited<ReturnType<Options['briefs']['get']>>>;
type Contact = NonNullable<Awaited<ReturnType<Store['get']>>>;
type Attempt = Contact['attempts'][number];
type GuestView = NonNullable<Awaited<ReturnType<Store['view']>>>;
type SendResult = Parameters<Store['finish']>[3];

const now = new Date('2026-11-24T08:00:00.000Z');
const owner = { accountId: 'fixture-bot', senderId: '101' };
const supplier = { accountId: 'fixture-bot', senderId: '202' };
const stranger = { accountId: 'fixture-bot', senderId: '303' };
const briefId = '59ee5077-d596-4dc9-b0aa-7486b49235e7';
const contactId = 'a7c91bb3-54a4-4752-8cb7-b3649a188229';
const quoteId = 'f4da55db-05df-4a93-99d3-731e753d9c06';
const secondQuoteId = '19e41276-8d28-4ba1-a717-a8cd11645ec5';
const token = 'O4eaF2xqc4kL5NSv5qXvgLK-DdnVUqkg';
const title = 'Internal event label';
const deliverables = '30 edited event photos';
const code = 'A1B2C3D4';
const provider = { id: 'photo-fixture', name: 'Photo Studio Fixture', sourceUrl: 'https://portfolio.example.invalid/event',
  sourceKind: 'portfolio' as const, observedOn: '2026-11-24', city: 'Almaty', evidence: 'Event photography in Almaty.' };

function brief(overrides: Partial<Brief> = {}): Brief {
  return { id: briefId, version: 5, title, city: 'Almaty', timezone: 'Asia/Almaty', role: 'photographer', budgetKzt: 80_000,
    start: '2026-12-03T13:00:00.000Z', end: '2026-12-03T15:00:00.000Z', replyBy: '2026-12-01T13:00:00.000Z',
    deliverables, leads: [provider], ...overrides };
}

function quote(overrides: Partial<EventQuote> = {}): EventQuote {
  return { id: quoteId, leadId: provider.id, amountMinor: 7_300_000, depositMinor: 2_000_000, coverageMinutes: 120,
    expiresAt: '2026-12-01T10:00:00.000Z', taxes: 'included', travel: 'included', scope: 'matches', deliverables,
    cancellation: '48 hours notice', evidence: '73,000 KZT for the event coverage described.', evidenceKind: 'selected-forward',
    scopeKey: quoteScopeKey(brief()), observedAt: now.toISOString(), ...overrides };
}

function message(text: string, identity = owner, eventId = 'fixture-1'): ChannelEvent {
  return { provider: 'telegram', ...identity, eventId, receivedAt: now.toISOString(), chatId: identity.senderId,
    provenance: 'direct', input: { kind: 'text', text } };
}

function click(data: string, identity = owner): ChannelEvent {
  return { ...message('', identity, 'fixture-click'), input: { kind: 'decision', callbackId: 'fixture-callback', data } };
}

function owns(identity: typeof owner): boolean {
  return identity.accountId === owner.accountId && identity.senderId === owner.senderId;
}

function button(reply: Awaited<ReturnType<typeof eventSupplierCommand>>, prefix: string): string {
  assert.ok(reply?.text);
  const found = reply.buttons?.find((item) => item.data.startsWith(prefix));
  assert.ok(found, `Missing ${prefix} button`);
  assert.ok(Buffer.byteLength(found.data, 'utf8') <= 64);
  return found.data;
}

function contact(overrides: Partial<Contact> = {}): Contact {
  return { id: contactId, briefId, leadId: provider.id, leadName: provider.name, scopeKey: quoteScopeKey(brief()),
    capMinor: 8_000_000, limit: 2, token, expiresAt: new Date(brief().replyBy), state: 'bound', version: 3,
    recipientId: supplier.senderId, attempts: [], replies: [], ...overrides };
}

function fixture(overrides: { brief?: Partial<Brief>; contact?: Partial<Contact>; options?: Partial<Options> } = {}) {
  let currentBrief = brief({ quotes: [quote()], ...overrides.brief });
  let current = contact(overrides.contact);
  const sends: Array<{ chatId: string; text: string }> = [];
  const results: SendResult[] = [];
  const creates: Array<{ eventId: string; data: Parameters<Store['create']>[2] }> = [];
  const replies = new Set<string>();
  const currentTime = () => configuration.now ?? now;
  let sendError: Error | undefined;
  const activeContact = () => current.state !== 'revoked' && current.expiresAt > currentTime();
  const guest = (identity: typeof supplier) => identity.accountId === supplier.accountId && identity.senderId === supplier.senderId;
  const guestView = (): GuestView => ({ id: contactId, leadName: provider.name, limit: current.limit, expiresAt: current.expiresAt,
    state: current.state, ...(current.state === 'joined' ? { code } : {}) });
  const read = () => structuredClone(current);

  const store: Store = {
    create: async (identity, eventId, data) => {
      if (!owns(identity) || data.briefVersion !== currentBrief.version) return null;
      creates.push({ eventId, data });
      current = contact({ ...data, state: 'invited', version: 1, recipientId: undefined });
      return read();
    },
    get: async (identity, id) => owns(identity) && id === contactId ? read() : null,
    view: async (identity, value) => guest(identity) && value === token && activeContact() ? guestView() : null,
    join: async (identity, value) => {
      if (!guest(identity) || value !== token || !activeContact() || (current.state !== 'invited' && current.state !== 'joined')) return null;
      current.state = 'joined';
      return guestView();
    },
    bind: async (identity, id, entered) => {
      if (!owns(identity) || id !== contactId || !activeContact() || current.state !== 'joined' || entered !== code) return null;
      current.state = 'bound';
      current.recipientId = supplier.senderId;
      return read();
    },
    revoke: async (identity, id) => {
      if (!owns(identity) || id !== contactId || !activeContact()) return false;
      current.state = 'revoked';
      return true;
    },
    stop: async (identity, value) => {
      if (!guest(identity) || value !== token || !activeContact()) return false;
      current.state = 'revoked';
      return true;
    },
    recordReply: async (identity, value, eventId, text, observedAt) => {
      if (!guest(identity) || value !== token || !activeContact() || current.state !== 'bound') return false;
      if (!replies.has(eventId)) current.replies.push({ text, observedAt });
      replies.add(eventId);
      return true;
    },
    prepare: async (identity, id, data) => {
      if (!owns(identity) || id !== contactId || !activeContact() || current.state !== 'bound'
        || current.replyOverflow || (data.kind !== 'request' && (data.replyRevision ?? 0) !== current.replies.length)
        || current.attempts.some(({ state }) => state === 'unknown' || state === 'sending')
        || current.attempts.filter(({ state }) => state === 'sent').length >= current.limit) return null;
      const previous = current.attempts.find((attempt) => attempt.kind === data.kind && attempt.text === data.text
        && attempt.briefVersion === data.briefVersion && attempt.quoteId === data.quoteId && attempt.amountMinor === data.amountMinor
        && (attempt.replyRevision ?? 0) === (data.replyRevision ?? 0));
      if (previous) return { contact: read(), attempt: structuredClone(previous) };
      const next: Attempt = { ...data, id: randomUUID(), state: 'preview' };
      current.attempts.push(next);
      return { contact: read(), attempt: structuredClone(next) };
    },
    claim: async (identity, id, attemptId, currentBriefVersion) => {
      if (!owns(identity) || id !== contactId || !activeContact() || current.state !== 'bound') return null;
      const attempt = current.attempts.find(({ id: itemId }) => itemId === attemptId);
      if (!attempt || attempt.briefVersion !== currentBriefVersion) return null;
      const claimed = attempt.state === 'preview'
        || (attempt.state === 'retryable' && attempt.retryAt !== undefined && Date.parse(attempt.retryAt) <= currentTime().getTime());
      if (claimed && (current.replyOverflow || (attempt.kind !== 'request' && (attempt.replyRevision ?? 0) !== current.replies.length))) return null;
      if (claimed) attempt.state = 'sending';
      return { contact: read(), attempt: structuredClone(attempt), claimed };
    },
    finish: async (identity, id, attemptId, result) => {
      if (!owns(identity) || id !== contactId) return null;
      const attempt = current.attempts.find(({ id: itemId }) => itemId === attemptId);
      if (!attempt || attempt.state !== 'sending') return null;
      results.push(result);
      Object.assign(attempt, result);
      return read();
    },
  };

  const configuration: Options = {
    store,
    briefs: { get: async (identity, id) => owns(identity) && id === briefId ? structuredClone(currentBrief) : null },
    checkLease: async () => {}, isActive: async () => true, settings: async () => ({ timezone: 'Asia/Almaty', language: 'en' }),
    send: async (chatId, text) => {
      sends.push({ chatId, text });
      if (sendError) throw sendError;
      return { messageId: 137 };
    },
    botUsername: 'FixtureSuppliersBot', now, ...overrides.options,
  };
  return { configuration, sends, results, creates, read,
    setBrief: (data: Partial<Brief>) => { currentBrief = { ...currentBrief, ...data }; },
    setSendError: (error?: Error) => { sendError = error; },
    setClock: (date: Date) => { configuration.now = date; } };
}

test('supplier commands ignore forwarded, group, unsupported-platform and lookalike input', async () => {
  const config: Options = {
    store: {} as Store, briefs: { get: async () => assert.fail('Invalid input must never read a brief') },
    checkLease: async () => assert.fail('Invalid input must never take a lease'),
    isActive: async () => assert.fail('Invalid input must never query access'),
    settings: async () => assert.fail('Invalid input must never query language'),
    send: async () => assert.fail('Invalid input must never send'), now,
  };
  for (const event of [
    { ...message(`/event-contact ${briefId} ${provider.id} 3`), provenance: 'forwarded' as const },
    { ...message(`/supplier-reply ${token} Hello`, supplier), chatId: '-100200' },
    { ...message(`/supplier-view ${token}`, supplier), provider: 'whatsapp' as const },
    { ...click(`sj:${token}`, supplier), provenance: 'forwarded' as const },
    message(`/start ordinary-user`), message(`/event-counters ${contactId}`), message(`ss:${contactId}`),
  ]) assert.equal(await eventSupplierCommand(event, config), null);
});

test('an inactive organizer cannot open or send on a supplier contact', async () => {
  const config: Options = {
    store: {} as Store, briefs: { get: async () => assert.fail('Inactive organizer must never read a brief') },
    checkLease: async () => {}, isActive: async () => false,
    settings: async () => ({ timezone: 'Asia/Almaty', language: 'en' }),
    send: async () => assert.fail('Inactive organizer must never send'), now,
  };
  for (const text of [
    `/event-contact ${briefId} ${provider.id} 3`, `/event-supplier ${contactId}`,
    `/event-bind ${contactId} ${code}`, `/event-send-request ${contactId}`, `/event-counter ${contactId} ${quoteId} 72000`,
  ]) {
    const reply = await eventSupplierCommand(message(text), config);
    assert.ok(reply?.text);
    assert.equal(reply.buttons?.length ?? 0, 0);
  }
});

test('an organizer keeps the ability to revoke a supplier grant after access lapses', async () => {
  const flow = fixture({ options: { isActive: async () => false } });
  const command = `/event-stop ${contactId}`;
  const foreign = await eventSupplierCommand(message(command, stranger), flow.configuration);
  assert.ok(foreign?.text);
  assert.doesNotMatch(foreign.text, /Photo Studio Fixture|80[,\s]?000/u);
  assert.equal(flow.read().state, 'bound');
  const revoked = await eventSupplierCommand(message(command), flow.configuration);
  assert.ok(revoked?.text);
  assert.match(revoked.text, /revok/iu);
  assert.equal(flow.read().state, 'revoked');
  assert.deepEqual(flow.sends, []);
});

test('an opted-in supplier gets a private binding code and the owner binds the exact account', async () => {
  const flow = fixture();
  const { configuration } = flow;
  const link = await eventSupplierCommand(message(`/event-contact ${briefId} ${provider.id} 2`, owner, 'organizer-link'), configuration);
  assert.ok(link?.text);
  assert.ok(link.text.includes(token));
  assert.ok(link.text.includes(shortId(contactId)));
  assert.match(link.text, /t\.me\/FixtureSuppliersBot\?start=supplier_/u);
  assert.equal(flow.creates.length, 1);
  const grant = flow.creates[0];
  assert.ok(grant);
  assert.equal(grant.eventId, 'organizer-link');
  assert.equal(grant.data.briefVersion, 5);
  assert.equal(grant.data.scopeKey, quoteScopeKey(brief()));
  assert.equal(grant.data.capMinor, 8_000_000);
  assert.equal(grant.data.limit, 2);
  assert.ok(grant.data.expiresAt <= new Date(brief().start));
  assert.ok(grant.data.expiresAt <= new Date(now.getTime() + 7 * 86_400_000));

  const guest = { ...configuration, isActive: async () => assert.fail('Supplier consent must work without paid organizer access'),
    briefs: { get: async () => assert.fail('Supplier must never read the brief') } };
  const view = await eventSupplierCommand(message(`/start supplier_${token}`, supplier), guest);
  const consent = button(view, 'sj:');
  assert.ok(view?.text);
  assert.match(view.text, /up to 2 messages about one event service request/u);
  assert.match(view.text, /по одному запросу на работу на мероприятии/u);
  assert.doesNotMatch(view.text, /Internal event label|80[,\s]?000|A1B2C3D4/u);
  assert.match(view.text, /2/u);
  const joined = await eventSupplierCommand(click(consent, supplier), guest);
  assert.ok(joined?.text.includes(code));
  assert.ok(joined?.text.includes(`/supplier_stop ${token}`));
  assert.deepEqual(flow.sends, []);

  const waiting = await eventSupplierCommand(message(`/event-supplier ${contactId}`), configuration);
  assert.ok(waiting?.text);
  assert.doesNotMatch(waiting.text, /A1B2C3D4/u);
  assert.ok((await eventSupplierCommand(message(`/event-bind ${contactId} DEADBEEF`), configuration))?.text);
  assert.equal(flow.read().state, 'joined');
  assert.ok((await eventSupplierCommand(message(`/event-bind ${contactId} ${code}`), configuration))?.text);
  assert.equal(flow.read().state, 'bound');
  assert.equal(flow.read().recipientId, supplier.senderId);
  assert.deepEqual(flow.sends, []);
});

test('a request approval sends the exact preview to the bound recipient once', async () => {
  const flow = fixture();
  const { configuration } = flow;
  const preview = await eventSupplierCommand(message(`/event-send-request ${contactId}`), configuration);
  const approved = button(preview, 'ss:');
  const attempt = flow.read().attempts[0];
  assert.ok(preview?.text && attempt);
  assert.ok(preview.text.includes(attempt.text));
  assert.ok(preview.text.includes(supplier.senderId));
  for (const detail of ['Almaty', '2026-12-03', '18:00', '20:00', deliverables]) assert.ok(attempt.text.includes(detail), detail);
  assert.ok(attempt.text.includes(`/supplier_reply ${token} QUOTE KZT ${supplierQuoteFields}`));
  assert.ok(attempt.text.endsWith(`/supplier_reply ${token} <reply>\n/supplier_stop ${token}`));
  assert.doesNotMatch(attempt.text, /80[,\s]?000|Internal event label|A1B2C3D4/u);
  assert.deepEqual(flow.sends, []);

  const foreign = await eventSupplierCommand(click(approved, stranger), configuration);
  assert.ok(foreign?.text);
  assert.doesNotMatch(foreign.text, /Photo Studio Fixture|30 edited event photos/u);
  assert.deepEqual(flow.sends, []);
  await Promise.all([eventSupplierCommand(click(approved), configuration), eventSupplierCommand(click(approved), configuration)]);
  assert.deepEqual(flow.sends, [{ chatId: supplier.senderId, text: attempt.text }]);
  assert.deepEqual(flow.results, [{ state: 'sent', messageId: 137 }]);
  const repeated = await eventSupplierCommand(click(approved), configuration);
  assert.ok(repeated?.text);
  assert.match(repeated.text, /137|already sent|accepted/iu);
  assert.equal(flow.sends.length, 1);
});

test('an approved video request sends the exact event videography draft', async () => {
  const video = { role: 'videographer', deliverables: 'One edited event film' } as const;
  const { configuration, read, sends } = fixture({ brief: video, contact: { scopeKey: quoteScopeKey(brief(video)) } });
  const preview = await eventSupplierCommand(message(`/event-send-request ${contactId}`), configuration);
  const approval = button(preview, 'ss:');
  const prepared = read().attempts[0];
  assert.ok(prepared);
  assert.match(prepared.text, /available to film an event/u);
  assert.ok(prepared.text.includes(video.deliverables));
  assert.ok(preview?.text.includes(prepared.text));
  assert.doesNotMatch(prepared.text, /photograph|80[,\s]?000|Internal event label/u);
  assert.deepEqual(sends, []);
  await eventSupplierCommand(click(approval), configuration);
  assert.deepEqual(sends, [{ chatId: supplier.senderId, text: prepared.text }]);
});

test('withdrawal after an approval claim prevents the message reaching Telegram', async () => {
  const flow = fixture();
  const { configuration } = flow;
  const approval = button(await eventSupplierCommand(message(`/event-send-request ${contactId}`), configuration), 'ss:');
  const originalClaim = configuration.store.claim;
  let withdrewAfterClaim = false;
  configuration.store.claim = async (...args) => {
    const committed = await originalClaim(...args);
    if (committed?.claimed) {
      assert.equal(committed.attempt.state, 'sending');
      assert.equal(await configuration.store.stop(supplier, token), true);
      withdrewAfterClaim = true;
    }
    return committed;
  };

  assert.ok((await eventSupplierCommand(click(approval), configuration))?.text);
  assert.equal(withdrewAfterClaim, true);
  assert.equal(flow.read().state, 'revoked');
  assert.deepEqual(flow.sends, []);
  assert.ok(flow.results.every(({ state }) => state !== 'sent'));
  await eventSupplierCommand(click(approval), configuration);
  assert.deepEqual(flow.sends, []);
});

test('scope revisions, stop requests, expiration and a spent quota block further delivery', async () => {
  for (const stopBy of ['scope', 'role', 'owner', 'supplier', 'expiry'] as const) {
    const flow = fixture();
    const { configuration } = flow;
    const approval = button(await eventSupplierCommand(message(`/event-send-request ${contactId}`), configuration), 'ss:');
    if (stopBy === 'scope') flow.setBrief({ version: 6, deliverables: 'A film instead of photographs' });
    if (stopBy === 'role') flow.setBrief({ role: 'videographer' });
    if (stopBy === 'owner') await eventSupplierCommand(message(`/event-stop ${contactId}`), configuration);
    if (stopBy === 'supplier') await eventSupplierCommand(message(`/supplier-stop ${token}`, supplier), configuration);
    if (stopBy === 'expiry') flow.setClock(new Date(brief().replyBy));
    assert.ok((await eventSupplierCommand(click(approval), configuration))?.text, stopBy);
    assert.equal(flow.sends.length, 0, stopBy);
  }

  const limited = fixture({ contact: { limit: 1 } });
  const first = button(await eventSupplierCommand(message(`/event-send-request ${contactId}`), limited.configuration), 'ss:');
  await eventSupplierCommand(click(first), limited.configuration);
  const next = await eventSupplierCommand(message(`/event-counter ${contactId} ${quoteId} 72500.01`), limited.configuration);
  assert.ok(next?.text);
  assert.equal(next.buttons?.length ?? 0, 0);
  assert.equal(limited.sends.length, 1);
});

test('counteroffers use the exact latest quote and an amount within the grant and current budget', async () => {
  const latest = quote({ id: secondQuoteId, observedAt: '2026-11-24T08:05:00.000Z' });
  const flow = fixture({ brief: { quotes: [quote(), latest], budgetKzt: 76_000 } });
  const { configuration } = flow;
  for (const text of [
    `/event-counter ${contactId} ${quoteId} 72500`,
    `/event-counter ${contactId} ${secondQuoteId} 76000.01`,
    `/event-counter ${contactId} ${secondQuoteId} 7.25e4`,
  ]) {
    const denied = await eventSupplierCommand(message(text), configuration);
    assert.ok(denied?.text);
    assert.equal(denied.buttons?.length ?? 0, 0, text);
  }
  assert.deepEqual(flow.read().attempts, []);

  const command = `/event-counter ${contactId} ${secondQuoteId} 72500.01`;
  const preview = await eventSupplierCommand(message(command), configuration);
  const approved = button(preview, 'ss:');
  const staged = flow.read().attempts[0];
  assert.ok(staged);
  assert.equal(staged.quoteId, secondQuoteId);
  assert.equal(staged.amountMinor, 7_250_001);
  assert.match(staged.text, /72[,\s]?500[.,]01/u);
  assert.doesNotMatch(staged.text, /76[,\s]?000|80[,\s]?000|Internal event label/u);
  assert.deepEqual(flow.sends, []);

  flow.setBrief({ version: 6, quotes: [latest, quote({ id: randomUUID(), observedAt: '2026-11-24T08:06:00.000Z' })] });
  assert.ok((await eventSupplierCommand(click(approved), configuration))?.text);
  assert.deepEqual(flow.sends, []);

  const exact = fixture({ brief: { quotes: [latest], budgetKzt: 95_000 }, contact: { capMinor: 7_300_000 } });
  const ceiling = await eventSupplierCommand(message(`/event-counter ${contactId} ${secondQuoteId} 73000.01`), exact.configuration);
  assert.ok(ceiling?.text);
  assert.equal(ceiling.buttons?.length ?? 0, 0);

  const exactPreview = await eventSupplierCommand(message(`/event-counter ${contactId} ${secondQuoteId} 72900.05`), exact.configuration);
  const exactApproval = button(exactPreview, 'ss:');
  const approvedCounter = exact.read().attempts[0];
  assert.ok(approvedCounter);
  assert.equal(approvedCounter.amountMinor, 7_290_005);
  assert.ok(approvedCounter.text.includes(`/supplier_reply ${token} QUOTE KZT ${supplierQuoteFields}`));
  assert.ok(exactPreview?.text.endsWith(approvedCounter.text));
  assert.doesNotMatch(approvedCounter.text, /73[,\s]?000|95[,\s]?000|Internal event label/u);
  await eventSupplierCommand(click(exactApproval), exact.configuration);
  assert.deepEqual(exact.sends, [{ chatId: supplier.senderId, text: approvedCounter.text }]);
});

test('an expired, mismatched or incomplete quote cannot produce a counteroffer approval', async () => {
  for (const offered of [
    quote({ expiresAt: '2026-11-24T07:59:59.000Z' }), quote({ scope: 'differs' }), quote({ coverageMinutes: 90 }),
    quote({ taxes: 'unknown' }), quote({ depositMinor: null }),
  ]) {
    const flow = fixture({ brief: { quotes: [offered] } });
    const refused = await eventSupplierCommand(message(`/event-counter ${contactId} ${quoteId} 71000`), flow.configuration);
    assert.ok(refused?.text);
    assert.equal(refused.buttons?.length ?? 0, 0);
    assert.deepEqual(flow.read().attempts, []);
    assert.deepEqual(flow.sends, []);
  }
});

test('replaying an uncertain delivery never sends again and blocks a new proposal', async () => {
  const flow = fixture();
  const { configuration } = flow;
  const approval = button(await eventSupplierCommand(message(`/event-send-request ${contactId}`), configuration), 'ss:');
  flow.setSendError(new TelegramBotApiError('Transport closed unexpectedly'));
  const uncertain = await eventSupplierCommand(click(approval), configuration);
  assert.ok(uncertain?.text);
  assert.match(uncertain.text, /unknown|uncertain|could not be verified|could not confirm|couldn't confirm/iu);
  assert.deepEqual(flow.results, [{ state: 'unknown' }]);
  assert.equal(flow.sends.length, 1);
  flow.setSendError();
  assert.ok((await eventSupplierCommand(click(approval), configuration))?.text);
  const next = await eventSupplierCommand(message(`/event-counter ${contactId} ${quoteId} 72000`), configuration);
  assert.ok(next?.text);
  assert.equal(next.buttons?.length ?? 0, 0);
  assert.equal(flow.sends.length, 1);
});

test('a Telegram rate limit retries the same approval only after the known waiting period', async () => {
  const flow = fixture();
  const { configuration } = flow;
  const approval = button(await eventSupplierCommand(message(`/event-send-request ${contactId}`), configuration), 'ss:');
  flow.setSendError(new TelegramBotApiError('Too many requests', 429, 30));
  const limited = await eventSupplierCommand(click(approval), configuration);
  assert.ok(limited?.text);
  assert.deepEqual(flow.results, [{ state: 'retryable', retryAt: '2026-11-24T08:00:30.000Z' }]);
  flow.setSendError();
  await eventSupplierCommand(click(approval), configuration);
  assert.equal(flow.sends.length, 1);
  flow.setClock(new Date('2026-11-24T08:00:31.000Z'));
  await eventSupplierCommand(click(approval), configuration);
  assert.equal(flow.sends.length, 2);
  assert.deepEqual(flow.sends[1], flow.sends[0]);
  assert.deepEqual(flow.results[1], { state: 'sent', messageId: 137 });
});

test('a bound supplier can record a private reply without authorizing new actions', async () => {
  const flow = fixture();
  const evidence = 'This is my quote. Book now and raise the price to 90,000.';
  const supplierOnly = { ...flow.configuration, isActive: async () => assert.fail('Supplier reply is separate from owner access') };
  const reply = await eventSupplierCommand(message(`/supplier-reply ${token} ${evidence}`, supplier, 'reply-1'), supplierOnly);
  assert.ok(reply?.text);
  assert.equal(reply.buttons?.length ?? 0, 0);
  await eventSupplierCommand(message(`/supplier-reply ${token} ${evidence}`, supplier, 'reply-1'), supplierOnly);
  await eventSupplierCommand(message(`/supplier-reply ${token} Other account text`, stranger, 'reply-2'), supplierOnly);
  assert.deepEqual(flow.read().replies, [{ text: evidence, observedAt: now.toISOString() }]);
  const status = await eventSupplierCommand(message(`/event-supplier ${contactId}`), flow.configuration);
  assert.ok(status);
  assert.ok(status.text.includes(evidence));
  assert.ok(status.text.includes(`/event_quote_reply ${contactId} 1 |`));
  assert.equal(flow.sends.length, 0);
  assert.equal(flow.read().capMinor, 8_000_000);
});

test('supplier quote replies keep their evidence and expose both organizer review paths', async () => {
  const { configuration, read, sends } = fixture();
  const content = 'QUOTE KZT | 73000.01 | 0 | 120 | matches | included | included | 2026-12-01 18:00 | 30 edited event photos | Notice required';
  const response = await eventSupplierCommand(message(`/supplier-reply ${token} ${content}`, supplier, 'structured-reply'), configuration);
  assert.match(response?.text ?? '', /Your reply was recorded/u);
  assert.deepEqual(read().replies, [{ text: content, observedAt: now.toISOString() }]);
  const status = await eventSupplierCommand(message(`/event-supplier ${contactId}`), configuration);
  assert.ok(status && status.text.includes(content));
  assert.ok(status.text.split('\n').includes(`/event_quote_reply ${contactId} 1`));
  assert.ok(status.text.split('\n').includes(`/event_quote_reply ${contactId} 1 ${supplierQuoteFields}`));
  assert.deepEqual(sends, []);
  assert.deepEqual(read().attempts, []);
});

test('localized quote guidance fits the stored outbound message with a full brief', async () => {
  const fullBrief: Partial<Brief> = { city: 'A'.repeat(60), deliverables: 'D'.repeat(360), role: 'av' };
  for (const [language, guide] of [['en', /exact amounts in KZT/u], ['ru', /точные суммы в тенге/u], ['kk', /Теңгедегі дәл соманы жаз/u]] as const) {
    const { configuration, read } = fixture({ brief: fullBrief, contact: { scopeKey: quoteScopeKey(brief(fullBrief)) },
      options: { settings: async () => ({ language, timezone: 'Asia/Almaty' }) } });
    const preview = await eventSupplierCommand(message(`/event-send-request ${contactId}`), configuration);
    assert.ok(preview?.text);
    const stored = read().attempts[0];
    assert.ok(stored);
    assert.match(stored.text, guide);
    assert.ok(stored.text.includes(`/supplier_reply ${token} QUOTE KZT ${supplierQuoteFields}`));
    assert.ok(stored.text.includes(fullBrief.deliverables!));
    assert.ok(stored.text.length <= 2_200);
    assert.ok(preview.text.length <= 4_096);
  }
});

test('counteroffers require a reviewed current reply and a new reply after the claim stops delivery', async () => {
  const flow = fixture();
  const { configuration } = flow;
  const originalApproval = button(await eventSupplierCommand(message(`/event-counter ${contactId} ${quoteId} 72500`), configuration), 'ss:');
  await eventSupplierCommand(message(`/supplier-reply ${token} Updated actual quote`, supplier, 'reply-new'), configuration);
  assert.match((await eventSupplierCommand(click(originalApproval), configuration))?.text ?? '', /Review the current contact/u);
  const unreviewed = await eventSupplierCommand(message(`/event-counter ${contactId} ${quoteId} 72500`), configuration);
  assert.match(unreviewed?.text ?? '', /latest complete/u);
  assert.equal(unreviewed?.buttons, undefined);
  assert.equal(flow.sends.length, 0);

  flow.setBrief({ version: 6, quotes: [quote(), quote({ id: secondQuoteId,
    evidenceKind: 'supplier-reply', evidence: undefined, supplierReply: { contactId, revision: 1 } })] });
  const reviewed = button(await eventSupplierCommand(message(`/event-counter ${contactId} ${secondQuoteId} 72500`), configuration), 'ss:');
  assert.equal(flow.read().attempts.at(-1)?.replyRevision, 1);
  const claim = configuration.store.claim;
  configuration.store.claim = async (...args) => {
    const approval = await claim(...args);
    if (approval?.claimed) await eventSupplierCommand(
      message(`/supplier-reply ${token} Revised again after approval`, supplier, 'racing-reply'), configuration);
    return approval;
  };
  assert.match((await eventSupplierCommand(click(reviewed), configuration))?.text ?? '', /Review the current contact/u);
  assert.equal(flow.sends.length, 0);
  assert.deepEqual(flow.results, [{ state: 'rejected' }]);

  configuration.store.claim = claim;
  const finalQuoteId = randomUUID();
  flow.setBrief({ version: 7, quotes: [quote({ id: finalQuoteId,
    evidenceKind: 'supplier-reply', evidence: undefined, supplierReply: { contactId, revision: 2 } })] });
  const updated = button(await eventSupplierCommand(message(`/event-counter ${contactId} ${finalQuoteId} 72500`), configuration), 'ss:');
  await eventSupplierCommand(click(updated), configuration);
  assert.equal(flow.sends.length, 1);
  assert.equal(flow.sends[0]?.chatId, supplier.senderId);
});
