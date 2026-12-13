import { tap } from '../src/commands.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dispatchBookingExecutionReminders } from '../src/event-booking-execution-reminders.js';
import type { BookingExecutionReminderOutcome, BookingExecutionRole, EventBooking } from '../src/event-booking-store.js';
import { TelegramBotApiError } from '../src/telegram.js';

type Options = Parameters<typeof dispatchBookingExecutionReminders>[1];
const owner = { accountId: 'reminder-test-bot', senderId: '123' };
const bookingId = 'a7eed8d0-82d2-4e7c-9e33-aa5918bdbc22';
const planId = 'b3eed8d0-82d2-4e7c-9e33-aa5918bdbc22';
const now = Date.parse('2026-11-25T02:30:00Z');
const slot = { start: '2026-11-25T05:00:00Z', end: '2026-11-25T06:00:00Z' };

function booking(override: Partial<EventBooking> = {}): EventBooking {
  return {
    id: bookingId, ownerId: owner.senderId, recipientId: '456', state: 'confirmed', calendarState: 'verified',
    start: slot.start, end: slot.end, timezone: 'Asia/Almaty', calendar: { id: 'private-calendar-event', url: 'https://calendar.test/private' },
    calendarBinding: 'private-binding', scopeKey: '0'.repeat(64), termsText: 'Private contract',
    ready: false, delivered: false, complete: false, eventTitle: 'Private event',
    supplierName: 'Private name', city: 'Almaty', briefVersion: 1, briefId: bookingId,
    contactId: bookingId, quoteId: bookingId, amountMinor: 1000, expiresAt: new Date(slot.start),
    execution: { active: {
      id: planId, slot, state: 'agreed', expiresAt: slot.start, venueAccess: 'Private venue instructions',
      prepDue: '2026-11-25T03:00:00Z', deliveryDue: '2026-11-26T06:00:00Z',
      reminders: {
        owner: { state: 'sending', scheduledAt: '2026-11-25T02:30:00Z' },
        supplier: { state: 'sending', scheduledAt: '2026-11-26T05:30:00Z' },
      },
    } },
    ...override,
  };
}

function fixture(roles: BookingExecutionRole[] = ['owner']) {
  const visits: string[] = [];
  const messages: { chatId: string; text: string }[] = [];
  const results: { role: BookingExecutionRole; outcome: BookingExecutionReminderOutcome }[] = [];
  const store: Options['store'] = {
    async dueExecutionReminders(identity) {
      assert.deepEqual(identity, owner);
      visits.push('due');
      return roles.map((role) => ({ bookingId, planId, role }));
    },
    async claimExecutionReminder(identity, id, plan, role) {
      assert.deepEqual([identity, id, plan], [owner, bookingId, planId]);
      visits.push(`claim:${role}`);
      return { booking: booking(), token: `claim-${role}` };
    },
    async verifyExecutionReminderClaim(identity, id, plan, role, token) {
      assert.deepEqual([identity, id, plan, token], [owner, bookingId, planId, `claim-${role}`]);
      visits.push(`verify:${role}`);
      return booking();
    },
    async finishExecutionReminder(identity, id, plan, role, token, outcome) {
      assert.deepEqual([identity, id, plan, token], [owner, bookingId, planId, `claim-${role}`]);
      visits.push(`finish:${role}`);
      results.push({ role, outcome });
      return booking();
    },
  };
  const options: Options = {
    store,
    canSend: async () => true,
    async verifyCalendar(record) {
      assert.equal(record.calendar?.id, 'private-calendar-event');
      visits.push('calendar');
      return true;
    },
    async language({ accountId, senderId }) {
      assert.equal(accountId, owner.accountId);
      visits.push(`language:${senderId}`);
      return senderId === owner.senderId ? 'ru' : 'kk';
    },
    async send(chatId, text) {
      visits.push(`send:${chatId}`);
      messages.push({ chatId, text });
      return { messageId: messages.length };
    },
    now: () => now,
  };
  return { options, visits, messages, results };
}

test('sends each role only its own localized deadline after a final claim read', async () => {
  const { options, visits, messages, results } = fixture(['owner', 'supplier']);
  await dispatchBookingExecutionReminders(owner, options);
  assert.deepEqual(visits, ['due', 'claim:owner', 'language:123', 'calendar', 'verify:owner', 'send:123', 'finish:owner',
    'claim:supplier', 'language:456', 'calendar', 'verify:supplier', 'send:456', 'finish:supplier']);
  assert.deepEqual(messages.map(({ chatId }) => chatId), ['123', '456']);
  const [preparation, delivery] = messages.map(({ text }) => text);
  assert.match(preparation!, /Срок подготовки[^\n]+08:00[^\n]+Asia\/Almaty/u);
  assert.match(preparation!, new RegExp(`\\n${tap('event_ready', bookingId)}$`, 'u'));
  assert.match(delivery!, /нәтижесін тапсыру[^\n]+11:00[^\n]+Asia\/Almaty/u);
  assert.match(delivery!, new RegExp(`\\n${tap('supplier_delivered', bookingId)}$`, 'u'));
  assert.doesNotMatch(messages.map(({ text }) => text).join('\n'), /Private|private|https:|456|123/u);
  assert.deepEqual(results, [{ role: 'owner', outcome: { state: 'sent', messageId: 1 } },
    { role: 'supplier', outcome: { state: 'sent', messageId: 2 } }]);
});

test('withholds a claimed reminder when access is revoked during the Calendar read', async () => {
  const { options, visits, messages, results } = fixture();
  let authorized = true;
  options.canSend = async () => authorized;
  options.verifyCalendar = async () => {
    authorized = false;
    return true;
  };
  await dispatchBookingExecutionReminders(owner, options);
  assert.equal(messages.length, 0);
  assert.ok(!visits.includes('verify:owner'));
  assert.deepEqual(results, [{ role: 'owner', outcome: { state: 'withheld' } }]);
});

test('skips the due query when the organizer cannot send', async () => {
  const { options, visits, messages, results } = fixture();
  options.canSend = async () => false;
  await dispatchBookingExecutionReminders(owner, options);
  assert.deepEqual([visits, messages, results], [[], [], []]);
});

test('withholds a reminder removed or retargeted between Calendar and dispatch', async () => {
  for (const current of [null, booking({ calendarBinding: 'another-binding' }), booking({ recipientId: '789' }),
    booking({ delivered: true })]) {
    const { options, messages, results } = fixture(['supplier']);
    options.store.verifyExecutionReminderClaim = async () => current;
    await dispatchBookingExecutionReminders(owner, options);
    assert.deepEqual(messages, []);
    assert.deepEqual(results, [{ role: 'supplier', outcome: { state: 'withheld' } }]);
  }
});

test('records a known absence of transport when Calendar verification fails', async () => {
  const { options, messages, results } = fixture();
  const error = new Error('Could not reach Calendar');
  options.verifyCalendar = async () => { throw error; };
  await assert.rejects(dispatchBookingExecutionReminders(owner, options), error);
  assert.deepEqual(messages, []);
  assert.deepEqual(results, [{ role: 'owner', outcome: { state: 'withheld' } }]);
});

test('records Telegram rate limits without retrying or claiming another reminder in the same batch', async () => {
  const { options, visits, results } = fixture(['owner', 'supplier']);
  options.send = async () => { throw new TelegramBotApiError('Rate limit', 429, 17); };
  await dispatchBookingExecutionReminders(owner, options);
  assert.ok(!visits.includes('claim:supplier'));
  assert.deepEqual(results, [{ role: 'owner', outcome: { state: 'retryable', retryAt: new Date(now + 17_000) } }]);
});

test('distinguishes a definite Telegram rejection from an uncertain delivery', async () => {
  const cases = [
    [new TelegramBotApiError('Blocked', 403), 'failed'],
    [new TelegramBotApiError('Provider error', 502), 'uncertain'],
    [Object.assign(new Error('Transport failed'), { status: 429 }), 'uncertain'],
  ] as const;
  for (const [error, expected] of cases) {
    const { options, results } = fixture();
    options.send = async () => { throw error; };
    await dispatchBookingExecutionReminders(owner, options);
    assert.deepEqual(results, [{ role: 'owner', outcome: { state: expected } }]);
  }
});

test('records an invalid send receipt as uncertain', async () => {
  const { options, results } = fixture();
  options.send = async () => ({ messageId: 0 });
  await dispatchBookingExecutionReminders(owner, options);
  assert.deepEqual(results, [{ role: 'owner', outcome: { state: 'uncertain' } }]);
});
