import { tap } from '../src/commands.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { agentMessages } from '../src/agent-messages.js';
import type { ChannelEvent } from '../src/channels.js';
import { eventBookingExecutionCommand } from '../src/event-booking-execution.js';
import { bookingReviewButton } from '../src/event-booking-review.js';
import type { EventBooking } from '../src/event-booking-store.js';
import { quoteScopeKey, type EventQuote } from '../src/event-quote-terms.js';
import type { EventSourcingBrief } from '../src/event-sourcing-store.js';
import { eventStatusCommand } from '../src/event-status.js';
import type { SupplierContact } from '../src/event-supplier-store.js';
import type { BotLanguage } from '../src/telegram-profiles.js';

const id = (number: number) => `12345678-1234-4abc-8def-${String(number).padStart(12, '0')}`;
const now = new Date('2030-10-01T10:00:00Z');
const deadline = '2030-10-02T10:00:00Z';
const context: ChannelEvent = { provider: 'telegram', accountId: 'test', senderId: '12345', chatId: '12345', eventId: '1',
  provenance: 'direct', receivedAt: now.toISOString(), input: { kind: 'text', text: `/event-status ${id(1)}` } };
const approvalKey = Buffer.alloc(32, 56);
const identity = { accountId: context.accountId, senderId: context.senderId };
const brief: EventSourcingBrief = {
  id: id(1), version: 3, title: 'Short exhibit', city: 'Almaty', role: 'photographer', timezone: 'Asia/Almaty',
  start: '2030-10-05T10:00:00Z', end: '2030-10-05T12:00:00Z', replyBy: deadline, budgetKzt: 70_000,
  deliverables: '60 photos', leads: ['a', 'b'].map((lead) => ({ id: lead, name: `Provider ${lead.toUpperCase()}`,
    sourceUrl: 'https://fixture.example', sourceKind: 'owner', observedOn: '2030-10-01' })),
};
const scopeKey = quoteScopeKey(brief);
const reply = { text: 'SECRET-RAW-REPLY', observedAt: now.toISOString() };
const contact = (number: number, lead: string, overrides: Partial<SupplierContact> = {}): SupplierContact => ({
  id: id(number), briefId: brief.id, leadId: lead, leadName: `Provider ${lead.toUpperCase()}`, state: 'bound', version: 1,
  recipientId: String(123000 + number), expiresAt: new Date(deadline), scopeKey, capMinor: 7_000_000, limit: 3,
  token: 'SECRET-CONTACT-TOKEN', replies: [reply], attempts: [], ...overrides,
});
const quote = (number: number, supplier: SupplierContact, overrides: Partial<EventQuote> = {}): EventQuote => ({
  id: id(number), amountMinor: 6_000_000, depositMinor: 1_000_000, coverageMinutes: 120, expiresAt: deadline, taxes: 'included', travel: 'included',
  scope: 'matches', deliverables: '60 photos', cancellation: 'PRIVATE-CANCELLATION-DETAIL', observedAt: now.toISOString(), scopeKey,
  leadId: supplier.leadId, evidenceKind: 'supplier-reply', supplierReply: { contactId: supplier.id, revision: 1 }, ...overrides,
});
const booking = (supplier: SupplierContact, overrides: Partial<EventBooking> = {}): EventBooking => ({
  id: id(15), briefId: brief.id, briefVersion: brief.version, contactId: supplier.id, recipientId: supplier.recipientId!,
  ownerId: context.senderId, supplierName: supplier.leadName, quoteId: id(14), eventTitle: brief.title, city: brief.city,
  timezone: brief.timezone, start: brief.start, end: brief.end, amountMinor: 6_000_000, scopeKey,
  termsText: 'SECRET-BOOKING-TERMS', calendarBinding: 'SECRET-CALENDAR-BINDING', expiresAt: new Date(deadline),
  state: 'confirmed', calendarState: 'pending', replyRevision: 1, ready: false, delivered: false, complete: false, ...overrides,
});

function viewFor({ current = brief, contacts = [], bookings = [], truncated = false, language = 'en' }: {
  current?: EventSourcingBrief; contacts?: SupplierContact[]; bookings?: EventBooking[]; truncated?: boolean; language?: BotLanguage;
} = {}) {
  const read = (actor: typeof identity, briefId: string) => {
    assert.deepEqual(actor, identity);
    assert.equal(briefId, brief.id);
  };
  return {
    now, approvalKey, isActive: async () => true, checkLease: async () => {}, settings: async () => ({ timezone: brief.timezone, language }),
    store: { get: async (...args: Parameters<typeof read>) => { read(...args); return current; } },
    suppliers: { listForBrief: async (...args: Parameters<typeof read>) => { read(...args); return { items: contacts, truncated }; } },
    bookings: { listForBrief: async (...args: Parameters<typeof read>) => { read(...args); return { items: bookings, truncated }; } },
  };
}

async function status(options = viewFor(), event = context) {
  return (await eventStatusCommand(event, options))?.text ?? '';
}

test('offers separate booking review buttons and fallback commands for both current eligible quotes', async () => {
  const first = contact(2, 'a');
  const second = contact(3, 'b');
  const firstQuote = quote(4, first);
  const secondQuote = quote(5, second);
  const current = { ...brief, quotes: [quote(6, first), firstQuote, secondQuote] };
  const options = viewFor({ current, contacts: [first, second] });
  const result = await eventStatusCommand(context, options);
  assert.ok(result);
  const summary = result.text;
  assert.match(summary, /Event status · Short exhibit/u);
  assert.equal(summary.match(/Current quote/g)?.length, 2);
  assert.ok(summary.includes(`/event_book ${first.id} ${firstQuote.id}`));
  assert.ok(summary.includes(`/event_book ${second.id} ${secondQuote.id}`));
  assert.ok(summary.includes(`${tap('event_supplier', first.id)}`));
  assert.ok(summary.includes(`${tap('event_quotes', brief.id)}`));
  assert.doesNotMatch(summary, /SECRET|PRIVATE-CANCELLATION|123002|123003/u);
  assert.deepEqual(result.buttons, [
    { text: 'Review booking · Provider A', data: bookingReviewButton(approvalKey, identity, current, first, firstQuote) },
    { text: 'Review booking · Provider B', data: bookingReviewButton(approvalKey, identity, current, second, secondQuote) },
  ]);
  assert.ok(result.buttons!.every(({ data }) => data.startsWith('evr:') && Buffer.byteLength(data) <= 64));
  assert.equal((await eventStatusCommand(context, { ...options, approvalKey: undefined }))?.buttons, undefined);
});

test('distinguishes stale reply evidence from a quote attached to another contact', async () => {
  const first = contact(2, 'a', { replies: [reply, reply] });
  const second = contact(3, 'b', { replies: [] });
  const briefWithQuotes = { ...brief, quotes: [quote(4, first), quote(5, contact(6, 'b'))] };
  const result = await eventStatusCommand(context, viewFor({ current: briefWithQuotes, contacts: [first, second] }));
  assert.ok(result);
  const summary = result.text;
  assert.match(summary, /Latest reply #2\nNew reply needs quote review/u);
  assert.match(summary, /Provider B · Consent verified\nQuote belongs to another supplier contact/u);
  assert.doesNotMatch(summary, /Current quote|\/event_book /u);
  assert.equal(result.buttons, undefined);
});

test('withholds booking review when consent has no remaining or certain outbound capacity', async () => {
  const upcoming = { id: id(7), kind: 'request' as const, briefVersion: brief.version, scopeKey, text: 'Private request' };
  const first = contact(2, 'a', { attempts: [{ ...upcoming, state: 'sent', messageId: 42 }], limit: 1 });
  const second = contact(3, 'b', { attempts: [{ ...upcoming, state: 'unknown' }] });
  const result = await eventStatusCommand(context, viewFor({ current: { ...brief, quotes: [quote(4, first), quote(5, second)] },
    contacts: [first, second] }));
  assert.equal(result?.buttons, undefined);
  assert.doesNotMatch(result?.text ?? '', /\/event_book /u);
});

test('keeps confirmed booking independent of new replies and distinguishes Calendar and delivery states', async () => {
  const first = contact(2, 'a', { replies: [reply, reply] });
  const pending = booking(first, { issue: 'SECRET-ISSUE', calendarState: 'writing' });
  const pendingText = await status(viewFor({ contacts: [first], bookings: [pending] }));
  assert.match(pendingText, /Supplier booking confirmed · Calendar verification pending/u);
  assert.ok(pendingText.includes(`Open reports · 1\n${tap('event_issues', pending.id)}`));
  assert.ok(pendingText.includes(`${tap('event_booking', pending.id)}`));
  assert.doesNotMatch(pendingText, /Google Calendar verified|\/event_run |SECRET/u);
  const verified: EventBooking = { ...pending, calendarState: 'verified', calendar: { id: 'SECRET-EVENT-ID' }, ready: true,
    delivered: true, execution: { active: { id: id(16), state: 'agreed', slot: { start: brief.start, end: brief.end },
      prepDue: deadline, deliveryDue: '2030-10-06T01:00:00Z', expiresAt: deadline, venueAccess: 'SECRET-VENUE' } } };
  const verifiedText = await status(viewFor({ contacts: [first], bookings: [verified] }));
  assert.match(verifiedText, /Supplier booking confirmed · Google Calendar verified/u);
  assert.match(verifiedText, /Run sheet agreed\nPreparation · recorded\nDelivery · recorded\nOrganizer receipt · pending/u);
  assert.ok(verifiedText.includes(`${tap('event_run', verified.id)}`));
  assert.ok(verifiedText.includes(`Open reports · 1\n${tap('event_issues', verified.id)}`));
  assert.doesNotMatch(verifiedText, /SECRET/u);
  const moved: EventBooking = { ...verified, reschedule: { id: id(17), etag: 'secret', state: 'accepted', expiresAt: deadline,
    fromStart: brief.start, fromEnd: brief.end, toStart: '2030-10-05T13:00:00Z', toEnd: '2030-10-05T15:00:00Z' } };
  const movedText = await status(viewFor({ contacts: [first], bookings: [moved] }));
  assert.match(movedText, /Reschedule agreed\. Calendar verification pending\./u);
  assert.ok(movedText.includes(`Open reports · 1\n${tap('event_issues', moved.id)}`));
  assert.doesNotMatch(movedText, /Google Calendar verified|\/event_run /u);
  const expired = now.toISOString();
  const pausedText = await status(viewFor({ contacts: [first], bookings: [{ ...verified,
    cancellation: { id: id(18), etag: 'secret', state: 'offered', expiresAt: expired },
    execution: { proposal: { ...verified.execution!.active!, state: 'shared', expiresAt: expired } },
  }] }));
  assert.match(pausedText, /Cancellation proposal expired/u);
  assert.match(pausedText, /Run sheet needs review/u);
  assert.doesNotMatch(pausedText, /Run sheet awaiting supplier agreement/u);
});

const reports = [
  { id: id(21), text: 'SECRET-REPORT-OWNER', reportedBy: 'owner' as const, reportedAt: now.toISOString() },
  { id: id(22), text: 'SECRET-REPORT-SUPPLIER', reportedBy: 'supplier' as const, reportedAt: now.toISOString() },
  { id: id(23), text: 'SECRET-REPORT-RESOLVED', reportedBy: 'supplier' as const,
    reportedAt: now.toISOString(), resolvedAt: now.toISOString() },
];

test('the organizer summary shows the localized count of open reports and never echoes their bodies', async () => {
  const supplier = contact(2, 'a');
  const current = booking(supplier, { issues: reports, issue: reports[0]!.text });
  const summary = await status(viewFor({ contacts: [supplier], bookings: [current], language: 'ru' }));
  assert.ok(summary.includes(`Открытые проблемы · 2\n${tap('event_issues', current.id)}`));
  assert.doesNotMatch(summary, /SECRET|\/supplier_issues/u);

  const closed = await status(viewFor({ bookings: [{ ...current, issue: undefined, issues: [reports[2]!] }] }));
  assert.doesNotMatch(closed, /Open reports|SECRET|\/event_issues/u);
});

test('the private run sheets link each party to open reports before and after Calendar verification', async () => {
  const supplier = contact(2, 'a');
  let current = booking(supplier, { issues: reports, issue: reports[0]!.text, ready: true, delivered: true });
  const actor = (senderId: string) => ({ ...context, senderId, chatId: senderId });
  const view = async (senderId: string, command: string) => (await eventBookingExecutionCommand({
    ...actor(senderId), input: { kind: 'text', text: `/${command} ${current.id}` },
  }, {
    now, checkLease: async () => {}, isActive: async (caller) => caller.senderId === identity.senderId,
    store: {
      get: async (caller) => caller.senderId === identity.senderId ? current : null,
      guest: async (caller) => caller.senderId === supplier.recipientId ? current : null,
      prepareExecution: async () => assert.fail('A run sheet read prepared a plan'),
      decideExecution: async () => assert.fail('A run sheet read decided a plan'),
      setExecutionReminder: async () => assert.fail('A run sheet read changed a reminder'),
    },
  }))?.text ?? '';
  const organizer = () => view(identity.senderId, 'event-run');
  const guest = () => view(supplier.recipientId!, 'supplier-run');
  const verify = (ownerText: string, supplierText: string) => {
    assert.ok(ownerText.includes(`Open reports · 2\n${tap('event_issues', current.id)}`));
    assert.ok(supplierText.includes(`Open reports · 2\n${tap('supplier_issues', current.id)}`));
    assert.doesNotMatch(ownerText + supplierText, /SECRET|\/event_complete/u);
    assert.doesNotMatch(ownerText, /\/supplier_issues/u);
    assert.doesNotMatch(supplierText, /\/event_issues/u);
  };

  const unverifiedOwner = await organizer();
  const unverifiedGuest = await guest();
  assert.match(unverifiedOwner, /Calendar verification pending\./u);
  assert.match(unverifiedGuest, /Calendar verification pending\./u);
  verify(unverifiedOwner, unverifiedGuest);

  current = { ...current, calendarState: 'verified', calendar: { id: 'private' } };
  const guestWithoutPlan = await guest();
  assert.match(guestWithoutPlan, /has not prepared a shared run sheet/u);
  verify(await organizer(), guestWithoutPlan);

  current = { ...current, execution: { active: { id: id(26), state: 'agreed', slot: { start: brief.start, end: brief.end },
    prepDue: deadline, deliveryDue: '2030-10-06T01:00:00Z', expiresAt: deadline } } };
  const agreed = await organizer();
  assert.match(agreed, /Run sheet agreed\./u);
  verify(agreed, await guest());
  assert.doesNotMatch(await view('99999', 'supplier-run'), /Open reports|\/supplier_issues|SECRET/u);

  current = { ...current, issues: undefined, issue: 'SECRET-LEGACY-REPORT' };
  assert.match(await organizer(), /Open reports · 1/u);
  assert.doesNotMatch(await organizer(), /\/event_complete|SECRET/u);

  current = { ...current, issue: undefined, issues: [reports[2]!] };
  assert.ok((await organizer()).includes(`${tap('event_complete', current.id)}`));
  assert.doesNotMatch(await organizer(), /Open reports|\/event_issues|SECRET/u);
});

test('uses explicit replacement for a verified cancellation and respects active or uncertain bookings', async () => {
  const first = contact(2, 'a');
  const second = contact(3, 'b');
  const quotes = [quote(4, first), quote(5, second)];
  const current = { ...brief, quotes };
  const released = booking(first, { calendarReleased: true,
    cancellation: { id: id(18), etag: 'secret', expiresAt: deadline, state: 'cancelled' } });
  const releasedStatus = await eventStatusCommand(context, viewFor({ current, contacts: [first, second], bookings: [released] }));
  assert.equal(releasedStatus?.buttons, undefined);
  const releasedText = releasedStatus?.text ?? '';
  assert.match(releasedText, /Cancellation verified in Google Calendar/u);
  assert.ok(releasedText.includes(`/event_replace ${released.id} ${second.id} ${quotes[1]!.id}`));
  assert.ok(!releasedText.includes(`/event_replace ${released.id} ${first.id}`));
  assert.doesNotMatch(releasedText, /\/event_book |\/event_run /u);
  const uncertain = booking(first, { state: 'offered' });
  const uncertainStatus = await eventStatusCommand(context, viewFor({ current, contacts: [first, second], bookings: [uncertain] }));
  assert.equal(uncertainStatus?.buttons, undefined);
  const uncertainText = uncertainStatus?.text ?? '';
  assert.match(uncertainText, /Awaiting supplier confirmation/u);
  assert.doesNotMatch(uncertainText, /\/event_book |\/event_replace |Google Calendar verified/u);
});

test('validates navigation and rechecks ownership, access, and brief versions after subordinate reads', async () => {
  const options = viewFor({ language: 'ru' });
  const click: ChannelEvent = { ...context, input: { kind: 'decision', callbackId: 'cb', data: `es:${brief.id}` } };
  assert.match(await status(options, click), /Ход мероприятия/u);
  for (const event of [{ ...click, provenance: 'forwarded' }, { ...click, provider: 'whatsapp' }, { ...click, chatId: '555' }] as ChannelEvent[]) {
    assert.equal(await eventStatusCommand(event, options), null);
  }
  const bad: ChannelEvent = { ...context, input: { kind: 'text', text: '/event-status' } };
  assert.equal(await status(options, bad), '/event_status <brief ID>');
  let reads = 0;
  const deleted = { ...options, store: { get: async () => ++reads === 1 ? brief : null } };
  assert.equal((await eventStatusCommand(context, deleted))?.text, 'Этот бриф недоступен.');
  reads = 0;
  const changed = { ...options, store: { get: async () => ++reads === 1 ? brief : { ...brief, version: brief.version + 1 } } };
  assert.match(await status(changed), /^Бриф обновился\./u);
  let checks = 0;
  assert.equal(await status({ ...options, isActive: async () => ++checks === 1 }), agentMessages('ru').inactive);
  await assert.rejects(eventStatusCommand(context, { ...options, checkLease: async () => { throw new Error('lease lost'); } }), /lease lost/u);
});

test('preserves whole commands when the summary reaches the Telegram message limit', async () => {
  const contacts = Array.from({ length: 8 }, (_, n) => contact(300 + n, 'a', { leadName: 'Осень'.repeat(15) }));
  const bookings = Array.from({ length: 8 }, (_, n) => booking(contacts[n]!, { id: id(400 + n), calendarState: 'verified',
    calendar: { id: 'private' }, issue: 'private', ready: true }));
  const summary = await status(viewFor({ contacts, bookings, language: 'ru' }));
  assert.ok(summary.length <= 4_096);
  assert.match(summary, /Часть записей не вошла в сводку/u);
  assert.ok(summary.includes(`${tap('event_booking', bookings[0]!.id)}`));
  for (const line of summary.split('\n').filter((line) => line.startsWith('/'))) {
    assert.match(line, /^\/[a-z_]+_[0-9a-f]{8}$/u);
  }
});

test('caps localized review buttons and never offers a button for an omitted contact row', async () => {
  const contacts = Array.from({ length: 8 }, (_, n) => contact(30 + n, `lead-${n}`, { leadName: `Кандидат ${n} ${'🌿'.repeat(29)}` }));
  const quotes = contacts.map((supplier, n) => quote(40 + n, supplier));
  const current = { ...brief, quotes, leads: contacts.map((supplier) => ({ ...brief.leads[0]!, id: supplier.leadId, name: supplier.leadName })) };
  const options = viewFor({ current, contacts, language: 'ru' });
  const full = await eventStatusCommand(context, options);
  assert.ok(full?.text.includes(`/event_book ${contacts[5]!.id} ${quotes[5]!.id}`));
  assert.equal(full?.buttons?.length, 5);
  for (const button of full?.buttons ?? []) {
    assert.match(button.text, /^Проверить условия брони · Кандидат /u);
    assert.equal(Array.from(button.text.split(' · ')[1]!).length, 32);
  }

  const bookings = Array.from({ length: 18 }, (_, n) => booking(contacts[0]!, {
    id: id(100 + n), state: 'declined', supplierName: 'Архив '.repeat(15),
  }));
  const shortened = await eventStatusCommand(context, viewFor({ current, contacts, bookings, language: 'ru' }));
  assert.ok(shortened);
  assert.match(shortened.text, /Часть записей не вошла в сводку/u);
  const visible = contacts.flatMap((supplier, index) => {
    const offer = quotes[index]!;
    return shortened.text.includes(`/event_book ${supplier.id} ${offer.id}`)
      ? [bookingReviewButton(approvalKey, identity, current, supplier, offer)] : [];
  });
  assert.ok(visible.length > 0 && visible.length < 5, `Expected one to four review rows, got ${visible.length}`);
  assert.deepEqual(shortened.buttons?.map(({ data }) => data), visible);
});
