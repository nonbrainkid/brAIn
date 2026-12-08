import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { oneOffReminderCommand } from '../src/one-off-reminders.js';

const id = '62cce49f-ac58-4b83-a604-d63b633aa518';

function event(text: string, receivedAt: string): ChannelEvent {
  return { provider: 'telegram', accountId: 'qa-bot', chatId: '121', senderId: '121', eventId: '1',
    provenance: 'direct', receivedAt, input: { kind: 'text', text } };
}

/** Runs one request at `nowIso` in `timezone` and returns what was scheduled (as a UTC instant) and what was said. */
async function ask(text: string, nowIso: string, timezone = 'Asia/Almaty') {
  let scheduledAt: string | undefined;
  let message: string | undefined;
  const now = new Date(nowIso);
  const reply = await oneOffReminderCommand(event(text, nowIso), {
    subject: 'qa-subject', now, checkAccess: async () => {}, restoreDestination: async () => {},
    settings: async () => ({ timezone }),
    store: {
      async schedule(_subject, _event, at, payload) {
        scheduledAt = at.toISOString();
        message = payload.message;
        return { ...payload, id, scheduledAt: at, state: 'pending' };
      },
      pending: async () => assert.fail('Unexpected read'),
      recent: async () => assert.fail('Unexpected read'),
      cancel: async () => assert.fail('Unexpected cancellation'),
    },
  });
  return { scheduledAt, message, text: reply?.text };
}

// Asia/Almaty is UTC+5 all year, so 10:00Z is 15:00 local.
test('a time without a day means today when the time is still ahead', async () => {
  const result = await ask('Напомни в 18:00 про курсовую', '2026-12-08T10:00:00Z');
  assert.equal(result.scheduledAt, '2026-12-08T13:00:00.000Z');
  assert.equal(result.message, 'про курсовую');
  assert.match(result.text ?? '', /^Хорошо, напомню сегодня в 18:00: про курсовую\./u);
});

test('a time that has already passed today means tomorrow, and the answer says so', async () => {
  const result = await ask('напомни мне в 14:00, позвонить маме', '2026-12-08T10:00:00Z');
  assert.equal(result.scheduledAt, '2026-12-09T09:00:00.000Z');
  assert.match(result.text ?? '', /^Хорошо, напомню завтра в 14:00: позвонить маме\./u);
});

test('the time must be at least a minute ahead to count as today', async () => {
  // 15:01 local is exactly 60 seconds ahead of 15:00:00 and still today.
  assert.equal((await ask('Напомни в 15:01 проверить плиту', '2026-12-08T10:00:00Z')).scheduledAt, '2026-12-08T10:01:00.000Z');
  // One second later it is only 59 seconds ahead, so it moves to tomorrow.
  assert.equal((await ask('Напомни в 15:01 проверить плиту', '2026-12-08T10:00:01Z')).scheduledAt, '2026-12-09T10:01:00.000Z');
  // The current minute is already over.
  assert.equal((await ask('Напомни в 15:00 проверить плиту', '2026-12-08T10:00:30Z')).scheduledAt, '2026-12-09T10:00:00.000Z');
});

test('around midnight the day follows the person’s time zone, not UTC', async () => {
  // 23:59:30 local on 8 December (18:59:30Z).
  const late = '2026-12-08T18:59:30Z';
  const early = await ask('Напомни в 00:10 выключить свет', late);
  assert.equal(early.scheduledAt, '2026-12-08T19:10:00.000Z'); // 00:10 local on 9 December
  assert.match(early.text ?? '', /завтра в 00:10/u);
  const tooClose = await ask('Напомни в 23:59 выключить свет', late);
  assert.equal(tooClose.scheduledAt, '2026-12-09T18:59:00.000Z'); // 30 s ahead is too close: tomorrow
  assert.match(tooClose.text ?? '', /завтра в 23:59/u);
  // 23:30 local: 23:59 is still ahead today.
  assert.equal((await ask('Напомни в 23:59 выключить свет', '2026-12-08T18:30:00Z')).scheduledAt, '2026-12-08T18:59:00.000Z');
  // 00:05 local on 9 December: today is already the 9th.
  const after = await ask('Напомни в 00:30 выпить воду', '2026-12-08T19:05:00Z');
  assert.equal(after.scheduledAt, '2026-12-08T19:30:00.000Z');
  assert.match(after.text ?? '', /сегодня в 00:30/u);
  // The same instant is still 8 December in New York, so the day is not borrowed from Almaty.
  const newYork = await ask('Напомни в 20:00 выпить воду', '2026-12-09T00:30:00Z', 'America/New_York');
  assert.equal(newYork.scheduledAt, '2026-12-09T01:00:00.000Z');
  assert.match(newYork.text ?? '', /сегодня в 20:00/u);
});

test('English and Kazakh time-only phrases choose the day the same way', async () => {
  const english = await ask('Remind me at 18:00 to submit the coursework', '2026-12-08T10:00:00Z');
  assert.equal(english.scheduledAt, '2026-12-08T13:00:00.000Z');
  assert.match(english.text ?? '', /^Okay, I’ll remind you today at 18:00: submit the coursework\./u);
  const englishTomorrow = await ask('remind me at 09:00: stand-up', '2026-12-08T10:00:00Z');
  assert.equal(englishTomorrow.scheduledAt, '2026-12-09T04:00:00.000Z');
  assert.match(englishTomorrow.text ?? '', /tomorrow at 09:00/u);
  const kazakh = await ask('Сағат 18:00-де еске сал: курстық жұмыс', '2026-12-08T10:00:00Z');
  assert.equal(kazakh.scheduledAt, '2026-12-08T13:00:00.000Z');
  assert.match(kazakh.text ?? '', /^Жарайды, еске саламын — бүгін сағат 18:00: курстық жұмыс\./u);
});

test('explicit days keep working and a time-only request without text asks for the usage', async () => {
  const explicit = await ask('Напомни завтра в 14:00 про курсовую', '2026-12-08T10:00:00Z');
  assert.equal(explicit.scheduledAt, '2026-12-09T09:00:00.000Z');
  assert.match(explicit.text ?? '', /в среду, 9 декабря, в 14:00/u);
  const today = await ask('Напомни сегодня в 18:00 про курсовую', '2026-12-08T10:00:00Z');
  assert.equal(today.scheduledAt, '2026-12-08T13:00:00.000Z');
  assert.match(today.text ?? '', /во вторник, 8 декабря, в 18:00/u);
  const bare = await ask('Напомни в 18:00', '2026-12-08T10:00:00Z');
  assert.equal(bare.scheduledAt, undefined);
  assert.match(bare.text ?? '', /Напишите день и точное время/u);
  assert.equal((await ask('Напомни про курсовую', '2026-12-08T10:00:00Z')).text, undefined);
});
