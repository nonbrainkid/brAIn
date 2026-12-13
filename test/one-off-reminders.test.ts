import { tap } from '../src/commands.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import type { ChannelEvent } from '../src/channels.js';
import { formatReminderSchedule, OneOffReminders, oneOffReminderCommand,
  type TaskReminderSource, type TaskReminderVerification } from '../src/one-off-reminders.js';
import { TelegramBotApiError } from '../src/telegram.js';
import { privacySubject } from '../src/telegram-privacy.js';

const now = new Date('2026-11-20T20:00:00Z');
const id = '62cce49f-ac58-4b83-a604-d63b633aa518';
const key = Buffer.alloc(32, 13);

function event(text: string, eventId = '101', senderId = '121'): ChannelEvent {
  return { provider: 'telegram', accountId: 'qa-bot', chatId: senderId, senderId, eventId,
    provenance: 'direct', receivedAt: now.toISOString(), input: { kind: 'text', text } };
}

function click(data: string, senderId = '121'): ChannelEvent {
  return { ...event('', '102', senderId), input: { kind: 'decision', callbackId: 'seen', data } };
}

function settings(timezone = 'Asia/Almaty') {
  return { now, checkAccess: async () => {}, restoreDestination: async () => {},
    settings: async () => ({ timezone }) };
}

test('schedules an exact local minute from slash and direct RU, EN, and KK text', async () => {
  const options: Parameters<typeof oneOffReminderCommand>[1] = {
    ...settings(), subject: 'qa-subject',
    store: {
      async schedule(subject, request, scheduledAt, payload, currentTime) {
        assert.equal(subject, 'qa-subject');
        assert.equal(request.eventId, '101');
        assert.equal(currentTime, now);
        assert.equal(scheduledAt.toISOString(), '2026-11-22T14:30:00.000Z');
        assert.equal(payload.message, 'Routing and Switching · тапсырма');
        return { ...payload, id, scheduledAt, state: 'pending' };
      },
      pending: async () => assert.fail('Unexpected read'),
      recent: async () => assert.fail('Unexpected read'),
      cancel: async () => assert.fail('Unexpected cancellation'),
    },
  };
  const english = `Okay, I’ll remind you on Sunday 22 November at 19:30: Routing and Switching · тапсырма.\nTo cancel it, send ${tap('remind_cancel', id)}`;
  for (const [command, expected] of [
    ['/remind 2026-11-22 19:30 Routing and Switching · тапсырма', english],
    ['Напомни завтра в 19:30 Routing and Switching · тапсырма',
      `Хорошо, напомню в воскресенье, 22 ноября, в 19:30: Routing and Switching · тапсырма.\nЕсли передумаете, отправьте ${tap('remind_cancel', id)}`],
    ['Remind me tomorrow at 19:30 to Routing and Switching · тапсырма', english],
    ['Ертең сағат 19:30-да еске сал: Routing and Switching · тапсырма',
      `Жарайды, еске саламын — 22 қараша, жексенбі, сағат 19:30: Routing and Switching · тапсырма.\nТоқтату үшін ${tap('remind_cancel', id)} жіберіңіз.`],
  ] as const) {
    assert.equal((await oneOffReminderCommand(event(command), options))?.text, expected);
  }
});

test('only handles authored private Telegram text and declines ambiguous or invalid local times', async () => {
  const options: Parameters<typeof oneOffReminderCommand>[1] = {
    ...settings('America/New_York'), subject: 'qa-subject',
    store: {
      schedule: async () => assert.fail('Unexpected reminder write'),
      pending: async () => assert.fail('Unexpected read'),
      recent: async () => assert.fail('Unexpected read'),
      cancel: async () => assert.fail('Unexpected cancellation'),
    },
  };
  for (const request of [
    { ...event('/remind 2026-11-22 19:30 Send report'), provenance: 'forwarded' as const },
    { ...event('/remind 2026-11-22 19:30 Send report'), chatId: '-1000212' },
    { ...event('/remind 2026-11-22 19:30 Send report'), provider: 'whatsapp' as const },
    { ...event('placeholder'), input: { kind: 'voice' as const, fileId: 'voice', durationSeconds: 3 } },
    event('/note remind me tomorrow at 19:30 to send the report'),
    event('Напомни за 15 минут до каждой встречи'),
  ]) {
    assert.equal(await oneOffReminderCommand(request, options), null);
  }
  for (const text of [
    '/remind 2026-11-22 7 send a report',
    '/remind 2027-02-30 17:00 Send report',
    '/remind 2027-03-14 02:30 Send report',
    '/remind 2027-11-07 01:30 Send report',
    'Напомни завтра утром отправить отчёт',
    'Напомни завтра в 07:30 или 08:30 отправить отчёт',
  ]) {
    assert.ok((await oneOffReminderCommand(event(text), options))?.text);
  }
  await assert.rejects(oneOffReminderCommand(event('/remind 2026-11-22 19:30 fixture'), {
    ...options, checkAccess: async () => { throw new Error('Access removed'); },
  }), /Access removed/);
});

test('only a direct private voice transcript can request a natural reminder', async () => {
  const voice = { ...event(''), input: { kind: 'voice' as const, fileId: 'voice', durationSeconds: 3 } };
  const voiceTranscript = 'Напомни завтра в 19:30 send the Expo slides Айданаға';
  let writes = 0;
  const options: Parameters<typeof oneOffReminderCommand>[1] = {
    ...settings(), subject: 'qa-subject', voiceTranscript,
    store: {
      async schedule(_subject, request, scheduledAt, payload) {
        writes += 1;
        assert.equal(request, voice);
        assert.equal(scheduledAt.toISOString(), '2026-11-22T14:30:00.000Z');
        assert.equal(payload.message, 'send the Expo slides Айданаға');
        return { ...payload, id, scheduledAt, state: 'pending' };
      },
      pending: async () => assert.fail('Unexpected read'),
      recent: async () => assert.fail('Unexpected read'),
      cancel: async () => assert.fail('Unexpected cancellation'),
    },
  };
  assert.match((await oneOffReminderCommand(voice, options))!.text,
    /^Хорошо, напомню в воскресенье, 22 ноября, в 19:30: send the Expo slides Айданаға\.\nЕсли передумаете, отправьте \/remind_cancel_/u);
  for (const input of [
    { ...voice, provenance: 'forwarded' as const },
    { ...voice, chatId: '123' },
    { ...voice, provider: 'whatsapp' as const },
  ]) assert.equal(await oneOffReminderCommand(input, options), null);
  for (const transcript of ['/reminders', `/remind-cancel ${id}`, '/remind 2026-11-22 19:30 fixture',
    `Запиши заметку: «${voiceTranscript}»`]) {
    assert.equal(await oneOffReminderCommand(voice, { ...options, voiceTranscript: transcript }), null);
  }
  assert.match((await oneOffReminderCommand(voice, { ...options, voiceTranscript: 'Напомни завтра в три отправить отчёт' }))!.text,
    /точное время/u);
  let checks = 0;
  await assert.rejects(oneOffReminderCommand(voice, { ...options, checkAccess: async () => {
    if (++checks === 2) throw new Error('Access removed before the write');
  } }), /Access removed before the write/u);
  assert.equal(writes, 1);
});

async function withReminderSchema(nativeUrl: string, run: (pool: pg.Pool) => Promise<void>): Promise<void> {
  const schema = `test_one_off_reminders_${randomUUID().replaceAll('-', '')}`;
  const db = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    await pool.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
    await pool.query(await readFile(new URL('../../migrations/019_one_off_reminders.sql', import.meta.url), 'utf8'));
    await pool.query(await readFile(new URL('../../migrations/046_one_off_reminder_acknowledgements.sql', import.meta.url), 'utf8'));
    await pool.query(await readFile(new URL('../../migrations/049_reminder_calls.sql', import.meta.url), 'utf8'));
    await run(pool);
  } finally {
    await pool.end();
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.end();
  }
}

async function migrateDelivery(pool: pg.Pool): Promise<void> {
  await pool.query(await readFile(new URL('../../migrations/020_one_off_reminder_delivery.sql', import.meta.url), 'utf8'));
}

async function migrateTaskLinks(pool: pg.Pool): Promise<void> {
  await pool.query(await readFile(new URL('../../migrations/035_task_deadline_reminders.sql', import.meta.url), 'utf8'));
}

test('keeps all pending cancellation links and caps long multilingual status replies for Telegram', async () => {
  const timezone = 'America/Argentina/ComodRivadavia';
  const fixture = { id, message: '🌍'.repeat(120), timezone, language: 'ru' as const, scheduledAt: now };
  const reply = await oneOffReminderCommand(event('/reminders'), {
    ...settings(timezone), subject: 'qa-subject', settings: async () => ({ timezone, language: 'ru' }),
    store: {
      schedule: async () => assert.fail('Unexpected write'),
      pending: async () => Array.from({ length: 10 }, () => ({ ...fixture, state: 'pending' })),
      recent: async () => Array.from({ length: 3 }, () => ({ ...fixture, state: 'unknown' })),
      cancel: async () => assert.fail('Unexpected cancellation'),
    },
  });
  assert.ok(reply);
  assert.ok(reply.text.length <= 4_096);
  assert.equal(reply.text, reply.text.toWellFormed());
  assert.match(reply.text, /Доставку не удалось подтвердить/u);
  assert.equal((reply.text.match(/\/remind_cancel_/gu) ?? []).length, 10);
});

test('acknowledgement callbacks require direct private Telegram and a transactional verifier', async () => {
  const data = `ra:${id}:${'A'.repeat(22)}`;
  let writes = 0;
  const options: Parameters<typeof oneOffReminderCommand>[1] = {
    ...settings(), subject: 'qa-subject',
    store: {
      schedule: async () => assert.fail('Unexpected reminder write'),
      pending: async () => assert.fail('Unexpected read'),
      recent: async () => assert.fail('Unexpected read'),
      cancel: async () => assert.fail('Unexpected cancellation'),
      acknowledge: async () => { writes += 1; return true; },
    },
  };
  for (const request of [
    { ...click(data), provenance: 'forwarded' as const },
    { ...click(data), chatId: '123' },
    { ...click(data), provider: 'whatsapp' as const },
    event(data),
    click('different-command'),
  ]) assert.equal(await oneOffReminderCommand(request, options), null);
  assert.match((await oneOffReminderCommand(click(data), options))!.text, /unavailable/u);
  assert.equal(writes, 0);
  const verifyAcknowledgement = async () => {};
  assert.match((await oneOffReminderCommand(click(data), { ...options, verifyAcknowledgement }))!.text, /Marked as read/u);
  assert.equal(writes, 1);
});

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
if (nativeUrl) {
  test('native signed reminder acknowledgement records the first owner click and preserves delivery uncertainty', async () => {
    await withReminderSchema(nativeUrl, async (pool) => {
      await migrateDelivery(pool);
      const store = new OneOffReminders(pool, key);
      const subject = privacySubject(key, 'telegram', 'qa-bot', '121');
      const outsider = privacySubject(key, 'telegram', 'qa-bot', '222');
      const scheduledAt = new Date(Date.now() - 500);
      const scheduled = await store.schedule(subject, event('/remind'), scheduledAt,
        { message: 'Scheduled action', timezone: 'Asia/Almaty', language: 'en' }, new Date(scheduledAt.getTime() - 60_000));
      assert.ok(typeof scheduled === 'object');
      const row = async () => (await pool.query<{ state: string; acknowledged_at: Date | null }>(
        'SELECT state, acknowledged_at FROM one_off_reminders WHERE subject_key = $1 AND id = $2',
        [subject, scheduled.id])).rows[0]!;
      let verifyCalls = 0;
      const verifyAcknowledgement = async () => { verifyCalls += 1; };
      const options = { ...settings(), now: new Date(), subject, store, verifyAcknowledgement };
      const { promise: button, resolve: supplyButton } = Promise.withResolvers<{ text: string; data: string }>();
      const { promise: sendResponse, resolve: finishSend } = Promise.withResolvers<void>();
      const dispatch = store.dispatch(subject, async () => true, async (_message, buttons) => {
        supplyButton(buttons[0]!);
        await sendResponse;
        throw new TelegramBotApiError('Timed out');
      });
      let data: string;
      let first: Date;
      try {
        const action = await Promise.race([button, dispatch.then(() => assert.fail('Missing reminder button'))]);
        assert.equal(action.text, 'Seen');
        assert.match(action.data, /^ra:[a-f0-9-]{36}:[A-Za-z0-9_-]{22}$/u);
        assert.ok(Buffer.byteLength(action.data) <= 64);
        data = action.data;
        const forged = data.slice(0, -1) + (data.endsWith('A') ? 'B' : 'A');
        assert.equal(await store.acknowledge(outsider, data, verifyAcknowledgement), false);
        assert.equal(await store.acknowledge(subject, forged, verifyAcknowledgement), false);
        assert.equal(verifyCalls, 0);
        await assert.rejects(store.acknowledge(subject, data, async () => { throw new Error('Access revoked'); }), /Access revoked/u);
        assert.deepEqual(await row(), { state: 'sending', acknowledged_at: null });
        const confirms = await Promise.all([
          oneOffReminderCommand(click(data), options), oneOffReminderCommand(click(data), options),
        ]);
        assert.ok(confirms.every((reply) => reply?.text === 'Marked as read.'));
        const marked = await row();
        assert.equal(marked.state, 'sending');
        assert.ok(marked.acknowledged_at);
        first = marked.acknowledged_at;
        assert.match((await oneOffReminderCommand(event('/reminders'), options))!.text, /Sending[^\n]*Acknowledged by you/u);
      } finally {
        finishSend();
        await dispatch;
      }
      assert.deepEqual(await row(), { state: 'unknown', acknowledged_at: first! });
      assert.equal(await store.acknowledge(subject, data!, verifyAcknowledgement), true);
      assert.deepEqual(await row(), { state: 'unknown', acknowledged_at: first! });
      const list = (await oneOffReminderCommand(event('/reminders'), options))!.text;
      assert.match(list, /Delivery uncertain[^\n]*Acknowledged by you[^\n]*Asia\/Almaty/u);
      assert.doesNotMatch(list, /schedule a new alert/u);

      for (const [state, attempts] of [['pending', 1], ['cancelled', 1], ['failed', 1], ['missed', 1], ['unknown', 0]] as const) {
        await pool.query('UPDATE one_off_reminders SET state = $1, attempts = $2, acknowledged_at = NULL', [state, attempts]);
        assert.equal(await store.acknowledge(subject, data!, verifyAcknowledgement), false);
        assert.equal((await row()).acknowledged_at, null);
      }
      await pool.query("UPDATE one_off_reminders SET state = 'sent', attempts = 1, scheduled_at = statement_timestamp() - interval '8 days'");
      assert.equal(await store.acknowledge(subject, data!, verifyAcknowledgement), false);
      assert.equal((await row()).acknowledged_at, null);
      await pool.query("UPDATE one_off_reminders SET scheduled_at = statement_timestamp() - interval '1 second'");
      assert.equal(await store.acknowledge(subject, data!, verifyAcknowledgement), true);
      assert.ok((await row()).acknowledged_at);
    });
  });

  test('native one-off reminders scope, encrypt, dedupe, cancel, and verify access before sending', async () => {
    await withReminderSchema(nativeUrl, async (pool) => {
      await migrateDelivery(pool);
      const store = new OneOffReminders(pool, key);
      const subject = privacySubject(key, 'telegram', 'qa-bot', '121');
      const options = { ...settings(), subject, store };
      const sendCommand = (text: string, eventId: string) => oneOffReminderCommand(event(text, eventId), options);
      const request = '/remind 2026-11-21 01:01 Reminder dedupe fixture';
      const [first, duplicate] = await Promise.all([sendCommand(request, '1'), sendCommand(request, '1')]);
      assert.equal(first?.text, duplicate?.text);
      const reminder = (await store.pending(subject, now))[0]!;
      assert.equal(await store.cancel('different-subject', reminder.id), false);
      const { rows: stored } = await pool.query('SELECT event_key, sealed_reminder FROM one_off_reminders');
      assert.equal(stored.length, 1);
      assert.match(stored[0].event_key, /^[0-9a-f]{64}$/u);
      assert.doesNotMatch(stored[0].sealed_reminder.toString(), /Reminder dedupe fixture/u);
      assert.match((await sendCommand('/reminders', '2'))!.text, /Reminder dedupe fixture/u);
      assert.match((await sendCommand('/remind 2026-11-21 00:59 Past', '3'))!.text, /future/u);
      assert.equal((await store.pending(subject, now)).length, 1);

      const at = (time: string) => () => new Date(`2026-11-20T20:${time}Z`);
      const active = async () => true;
      const sends: string[] = [];
      const send = async (message: string) => { sends.push(message); };
      await store.dispatch(subject, active, send, at('00:59'));
      assert.deepEqual(sends, []);
      await Promise.all([store.dispatch(subject, active, send, at('01:00')), store.dispatch(subject, active, send, at('01:00'))]);
      await store.dispatch(subject, active, send, at('01:30'));
      assert.deepEqual(sends, ['Reminder: Reminder dedupe fixture']);
      assert.equal((await store.pending(subject, now)).length, 0);

      await sendCommand('/remind 2026-11-21 01:02 Cancel fixture', '4');
      const cancelledId = (await store.pending(subject, now))[0]!.id;
      const cancel = '/remind-cancel ' + cancelledId;
      assert.match((await sendCommand(cancel, '5'))!.text, /cancelled/u);
      assert.match((await sendCommand(cancel, '5'))!.text, /cancelled/u);
      await store.dispatch(subject, active, send, at('02:00'));

      await sendCommand('/remind 2026-11-21 01:03 Revoked fixture', '6');
      await store.dispatch(subject, async () => false, send, at('03:00'));
      await store.dispatch(subject, active, send, at('03:30'));
      assert.equal(sends.length, 1);
      assert.match((await oneOffReminderCommand(event('/reminders'), { ...options, now: at('03:30')() }))!.text,
        /Could not send[^\n]*Revoked fixture|Revoked fixture[^\n]*Could not send/u);

      await sendCommand('/remind 2026-11-21 01:04 Retry fixture', '7');
      let attempts = 0;
      const rateLimited = async (message: string) => {
        if (attempts++ === 0) throw new TelegramBotApiError('Rejected', 429, 30);
        await send(message);
      };
      await store.dispatch(subject, active, rateLimited, at('04:00'));
      await store.dispatch(subject, active, rateLimited, at('04:29'));
      assert.equal(attempts, 1);
      await store.dispatch(subject, active, rateLimited, at('04:30'));
      assert.equal(attempts, 2);
      assert.equal(sends[1], 'Reminder: Retry fixture');

      await sendCommand('/remind 2026-11-21 01:05 Unknown fixture', '8');
      await store.dispatch(subject, active, async () => { throw new TelegramBotApiError('Timed out'); }, at('05:00'));
      await store.dispatch(subject, active, send, at('05:30'));
      assert.equal(sends.length, 2);

      await sendCommand('/remind 2026-11-21 01:06 Erased fixture', '9');
      await store.dispatch(subject, async () => {
        await pool.query('DELETE FROM one_off_reminders WHERE subject_key = $1', [subject]);
        await pool.query('INSERT INTO telegram_erased_subjects VALUES ($1, $2)', [subject, now]);
        return true;
      }, send, at('06:00'));
      assert.equal(sends.length, 2);
      assert.equal(await sendCommand(request, '1'), null);
      assert.equal((await store.pending(subject, now)).length, 0);
      assert.deepEqual(await store.recent(subject, at('06:00')()), []);
    });
  });

  test('native delivery migration preserves pending rows and surfaces interrupted legacy sends without retrying', async () => {
    await withReminderSchema(nativeUrl, async (pool) => {
      const subject = 'legacy-subject';
      const previouslyClaimed = randomUUID();
      const stillScheduled = randomUUID();
      await pool.query(`
        INSERT INTO one_off_reminders (subject_key, id, event_key, sealed_reminder, scheduled_at, state, attempts, next_attempt_at)
        VALUES ($1, $2, 'event-a', $4, $5, 'claimed', 1, $5), ($1, $3, 'event-b', $4, $6, 'pending', 0, $6)
      `, [subject, previouslyClaimed, stillScheduled, Buffer.alloc(1), now, new Date(now.getTime() + 60_000)]);
      await migrateDelivery(pool);
      await migrateDelivery(pool);

      const store = new OneOffReminders(pool, key);
      await store.dispatch(subject, async () => true, async () => assert.fail('Unexpected retry'), () => now);
      const { rows } = await pool.query('SELECT id, state, attempts FROM one_off_reminders WHERE subject_key = $1', [subject]);
      assert.deepEqual(rows.find((row) => row.id === previouslyClaimed), { id: previouslyClaimed, state: 'unknown', attempts: 1 });
      assert.deepEqual(rows.find((row) => row.id === stillScheduled), { id: stillScheduled, state: 'pending', attempts: 0 });
    });
  });

  test('native reminders recover pending work and expose missed and uncertain outcomes in the owner chat', async () => {
    await withReminderSchema(nativeUrl, async (pool) => {
      await migrateDelivery(pool);
      const store = new OneOffReminders(pool, key);
      const subject = privacySubject(key, 'telegram', 'qa-bot', '121');
      const options = { ...settings(), subject, store };
      const at = (minute: number, seconds = 0) => new Date(now.getTime() + minute * 60_000 + seconds * 1000);
      const requests = [
        ['/remind 2026-11-21 01:01 Recover before send', '1'],
        ['/remind 2026-11-21 01:10 Cancel during access check', '2'],
        ['/remind 2026-11-21 01:20 Crash during send', '3'],
        ['/remind 2026-11-21 01:30 Missed during outage', '4'],
        ['/remind 2026-11-21 01:40 Future fixture', '5'],
      ] as const;
      for (const [request, eventId] of requests) {
        assert.match((await oneOffReminderCommand(event(request, eventId), options))!.text, /Okay, I’ll remind you/u);
      }
      const pending = await store.pending(subject, now);
      const retryId = pending.find(({ message }) => message === 'Recover before send')!.id;
      const cancelId = pending.find(({ message }) => message === 'Cancel during access check')!.id;
      const sendingId = pending.find(({ message }) => message === 'Crash during send')!.id;
      const missedId = pending.find(({ message }) => message === 'Missed during outage')!.id;
      const futureId = pending.find(({ message }) => message === 'Future fixture')!.id;
      const sends: string[] = [];
      const send = async (message: string) => { sends.push(message); };
      const active = async () => true;

      await store.dispatch(subject, async () => { throw new Error('Access lookup temporarily failed'); }, send, () => at(1))
        .catch((error: unknown) => assert.match(String(error), /Access lookup temporarily failed/u));
      const readState = async (id: string) => {
        const { rows } = await pool.query('SELECT state, attempts FROM one_off_reminders WHERE subject_key = $1 AND id = $2', [subject, id]);
        return rows[0];
      };
      assert.deepEqual(await readState(retryId), { state: 'pending', attempts: 0 });
      assert.deepEqual(sends, []);

      const restarted = new OneOffReminders(pool, key);
      await Promise.all([store.dispatch(subject, active, send, () => at(1, 15)), restarted.dispatch(subject, active, send, () => at(1, 15))]);
      assert.deepEqual(sends, ['Reminder: Recover before send']);
      assert.deepEqual(await readState(retryId), { state: 'sent', attempts: 1 });
      await restarted.dispatch(subject, async () => {
        assert.equal(await store.cancel(subject, cancelId), true);
        return true;
      }, send, () => at(10));
      assert.deepEqual(await readState(cancelId), { state: 'cancelled', attempts: 0 });

      // Persist the last state a process could leave after crossing the send boundary.
      await pool.query(`UPDATE one_off_reminders SET state = 'sending', attempts = 1, dispatch_deadline = $3
        WHERE subject_key = $1 AND id = $2`, [subject, sendingId, at(20, 30)]);
      await restarted.dispatch(subject, active, send, () => at(20, 29));
      assert.deepEqual(await readState(sendingId), { state: 'sending', attempts: 1 });
      await restarted.dispatch(subject, active, send, () => at(20, 30));
      assert.deepEqual(await readState(sendingId), { state: 'unknown', attempts: 1 });

      const atExpiry = { ...options, now: at(35) };
      const reply = (await oneOffReminderCommand(event('/reminders'), atExpiry))!.text;
      assert.match(reply, /Missed[^\n]*Missed during outage|Missed during outage[^\n]*Missed/u);
      assert.match(reply, /Delivery uncertain[^\n]*Crash during send|Crash during send[^\n]*Delivery uncertain/u);
      assert.match(reply, /Sent to Telegram[^\n]*Recover before send|Recover before send[^\n]*Sent to Telegram/u);
      assert.match(reply, /Future fixture/u);
      assert.equal((reply.match(/\/remind_cancel_/gu) ?? []).length, 1);
      assert.doesNotMatch(reply, /Cancel during access check/u);

      const otherSubject = privacySubject(key, 'telegram', 'qa-bot', '122');
      const otherReply = (await oneOffReminderCommand(event('/reminders', '1', '122'), { ...atExpiry, subject: otherSubject }))!.text;
      assert.doesNotMatch(otherReply, /Missed during outage|Crash during send|Recover before send|Future fixture/u);

      await restarted.dispatch(subject, active, send, () => at(35));
      assert.deepEqual(await readState(missedId), { state: 'missed', attempts: 0 });
      assert.deepEqual(sends, ['Reminder: Recover before send']);

      let resultDuringSend: unknown;
      await store.dispatch(subject, active, async (message) => {
        const { rows } = await pool.query('SELECT dispatch_deadline FROM one_off_reminders WHERE subject_key = $1 AND id = $2',
          [subject, futureId]);
        assert.deepEqual(rows[0]?.dispatch_deadline, at(40, 30));
        await send(message);
        await restarted.dispatch(subject, active, send, () => at(40, 30));
        resultDuringSend = await readState(futureId);
      }, () => at(40));
      assert.deepEqual(sends, ['Reminder: Recover before send', 'Reminder: Future fixture']);
      assert.deepEqual(resultDuringSend, { state: 'unknown', attempts: 1 });
      assert.deepEqual(await readState(futureId), { state: 'unknown', attempts: 1 });
      assert.deepEqual(await store.recent(subject, new Date(at(40).getTime() + 8 * 86_400_000)), []);
    });
  });

  test('native task reminders verify the sealed source at dispatch and preserve the window and send attempts on transient reads', async () => {
    await withReminderSchema(nativeUrl, async (pool) => {
      await migrateDelivery(pool);
      await migrateTaskLinks(pool);
      const subject = privacySubject(key, 'telegram', 'qa-bot', '121');
      const at = (seconds: number) => new Date(now.getTime() + seconds * 1000);
      const request = event('/remind-task 1 01:01 Second list report', '1');
      const task = { binding: 'account-fixture', listId: 'second-list', taskId: 'same-id', dueDay: '2026-11-22' };
      const content = { language: 'en' as const, timezone: 'Asia/Almaty', message: 'Second list report · due 2026-11-22', task };
      const store = new OneOffReminders(pool, key);
      const created = await store.schedule(subject, request, at(60), content, now);
      assert.equal(typeof created, 'object');
      assert.deepEqual(await store.findForEvent(subject, request), created);
      assert.equal(await store.findForEvent('other-subject', request), null);
      assert.equal(await store.findForEvent(subject, { ...request, accountId: 'other-bot' }), null);
      assert.deepEqual(await store.schedule(subject, request, at(120), { ...content, task: { ...task, dueDay: '2026-11-23' } }, now), created);
      const [{ ciphertext }] = (await pool.query('SELECT encode(sealed_reminder, \'escape\') AS ciphertext FROM one_off_reminders')).rows;
      assert.doesNotMatch(ciphertext, /account-fixture|second-list|same-id|2026-11-22/u);

      const reads: TaskReminderSource[] = [];
      const sends: string[] = [];
      const url = 'https://tasks.google.com/task/same-id?sa=6';
      const readTask = async (source: TaskReminderSource): Promise<TaskReminderVerification> => {
        reads.push(source);
        return reads.length === 1 ? { status: 'retry' } : { status: 'ready', url };
      };
      const active = async () => true;
      const sentLinks: unknown[] = [];
      const send = async (message: string, _buttons: unknown, links?: unknown) => { sends.push(message); sentLinks.push(links); };
      const getDelivery = async () => (await pool.query('SELECT state, attempts, next_attempt_at FROM one_off_reminders')).rows[0];
      await store.dispatch(subject, active, send, () => at(59), readTask);
      assert.deepEqual(reads, []);
      await store.dispatch(subject, active, send, () => at(60), readTask);
      assert.deepEqual(await getDelivery(), { state: 'pending', attempts: 0, next_attempt_at: at(90) });
      assert.deepEqual(reads, [task]);
      assert.deepEqual(sends, []);
      const restarted = new OneOffReminders(pool, key);
      await restarted.dispatch(subject, active, send, () => at(89), readTask);
      assert.deepEqual(reads, [task]);
      await Promise.all([store.dispatch(subject, active, send, () => at(90), readTask),
        restarted.dispatch(subject, active, send, () => at(90), readTask)]);
      await restarted.dispatch(subject, active, send, () => at(91), readTask);
      assert.ok(reads.length >= 2);
      for (const source of reads) assert.deepEqual(source, task);
      assert.deepEqual(sends, ['Reminder: Second list report · due 2026-11-22\nOpen task']);
      assert.deepEqual(sentLinks, [[{ offset: 'Reminder: Second list report · due 2026-11-22\n'.length, length: 'Open task'.length, url }]]);
      assert.deepEqual(await getDelivery(), { state: 'sent', attempts: 1, next_attempt_at: at(60) });
      assert.equal((await store.findForEvent(subject, request))?.message, content.message);
    });
  });

  test('native dispatch claims a database-written timestamp with microsecond precision once', async () => {
    await withReminderSchema(nativeUrl, async (pool) => {
      await migrateDelivery(pool);
      await migrateTaskLinks(pool);
      const store = new OneOffReminders(pool, key);
      const subject = privacySubject(key, 'telegram', 'qa-bot', '121');
      const request = event('/remind-task 1 01:01 Report');
      const task = { binding: 'account-fixture', listId: 'list-fixture', taskId: 'task-fixture', dueDay: '2026-11-22' };
      await store.schedule(subject, request, new Date(now.getTime() + 60_000),
        { language: 'en', timezone: 'Asia/Almaty', task, message: 'Report' }, now);
      const { rows: [written] } = await pool.query(`
        UPDATE one_off_reminders SET scheduled_at = database_clock.instant,
          next_attempt_at = database_clock.instant + interval '123 microseconds'
        FROM (SELECT date_trunc('milliseconds', clock_timestamp()) AS instant) AS database_clock
        RETURNING next_attempt_at::text AS precise, next_attempt_at
      `);
      assert.match(written!.precise, /\.\d{3}123[+-]/u);
      const dispatchAt = () => new Date(written!.next_attempt_at.getTime() + 1);
      const active = async () => true;
      const verify = async (source: TaskReminderSource) => {
        assert.deepEqual(source, task);
        return { status: 'ready' } as const;
      };
      const sends: string[] = [];
      const send = async (message: string) => { sends.push(message); };
      const restarted = new OneOffReminders(pool, key);
      await Promise.all([store.dispatch(subject, active, send, dispatchAt, verify),
        restarted.dispatch(subject, active, send, dispatchAt, verify)]);
      assert.deepEqual(sends, ['Reminder: Report']);
      assert.deepEqual((await pool.query('SELECT state, attempts FROM one_off_reminders')).rows, [{ state: 'sent', attempts: 1 }]);
    });
  });

  test('native task reminder delivery omits missing or unsafe links and keeps the acknowledgement button', async () => {
    await withReminderSchema(nativeUrl, async (pool) => {
      await migrateDelivery(pool);
      await migrateTaskLinks(pool);
      const store = new OneOffReminders(pool, key);
      const subject = privacySubject(key, 'telegram', 'qa-bot', '121');
      const task = { binding: 'account-fixture', listId: 'list-fixture', taskId: 'task-fixture', dueDay: '2026-11-22' };
      const content = { language: 'en' as const, timezone: 'Asia/Almaty', task, message: 'Report' };
      const seen: string[] = [];
      for (const [index, url] of [undefined, 'https://tasks.google.com.invalid/task/task-fixture'].entries()) {
        const when = new Date(now.getTime() + (index + 1) * 60_000);
        await store.schedule(subject, event('/remind-task 1 01:01 Report', String(index + 1)), when, content, now);
        await store.dispatch(subject, async () => true, async (message, buttons) => {
          assert.equal(message, 'Reminder: Report');
          assert.equal(buttons.length, 1);
          assert.match(buttons[0]!.data, /^ra:/u);
          seen.push(buttons[0]!.data);
        }, () => when, async () => ({ status: 'ready', ...(url ? { url } : {}) }));
      }
      assert.equal(new Set(seen).size, 2);
      assert.deepEqual((await pool.query('SELECT DISTINCT state, attempts FROM one_off_reminders')).rows,
        [{ state: 'sent', attempts: 1 }]);
    });
  });

  test('native task reminders show a tappable label in every language, never a raw URL, and keep the seen button', async () => {
    await withReminderSchema(nativeUrl, async (pool) => {
      await migrateDelivery(pool);
      await migrateTaskLinks(pool);
      const store = new OneOffReminders(pool, key);
      const subject = privacySubject(key, 'telegram', 'qa-bot', '121');
      const task = { binding: 'account-fixture', listId: 'list-fixture', taskId: 'task-fixture', dueDay: '2026-11-22' };
      const url = 'https://tasks.google.com/task/task-fixture?sa=6';
      const cases = [
        { language: 'ru' as const, text: 'Напоминаю: Сдать отчёт 🚀', label: 'Открыть задачу', message: 'Сдать отчёт 🚀' },
        { language: 'kk' as const, text: 'Еске саламын: Есепті тапсыру', label: 'Тапсырманы ашу', message: 'Есепті тапсыру' },
        { language: 'en' as const, text: 'Reminder: Submit report', label: 'Open task', message: 'Submit report' },
      ];
      let index = 0;
      for (const { language, text, label, message } of cases) {
        for (const taskUrl of [url, 'https://example.test/task', undefined]) {
          index += 1;
          const when = new Date(now.getTime() + index * 60_000);
          await store.schedule(subject, event('/remind-task 1 01:01 Report', String(index)), when, { language, timezone: 'Asia/Almaty', task, message }, now);
          const sent: { message: string; buttons: { text: string; data: string }[]; links?: { offset: number; length: number; url: string }[] }[] = [];
          await store.dispatch(subject, async () => true, async (body, buttons, links) => { sent.push({ message: body, buttons, links }); },
            () => when, async () => ({ status: 'ready', ...(taskUrl ? { url: taskUrl } : {}) }));
          assert.equal(sent.length, 1);
          const [{ message: body, buttons, links }] = sent as [typeof sent[number]];
          assert.doesNotMatch(body, /https?:|tasks\.google/u);
          assert.equal(buttons.length, 1);
          assert.match(buttons[0]!.data, /^ra:/u);
          if (taskUrl === url) {
            assert.equal(body, `${text}\n${label}`);
            assert.equal(links?.length, 1);
            assert.equal(links![0]!.url, url);
            assert.equal(body.slice(links![0]!.offset, links![0]!.offset + links![0]!.length), label);
            assert.equal(links![0]!.offset, text.length + 1);
          } else {
            assert.equal(body, text);
            assert.equal(links, undefined);
          }
        }
      }
    });
  });

  test('native task reminders surface inactive sources, stay safe on replay, and recheck access after looking up the task', async () => {
    await withReminderSchema(nativeUrl, async (pool) => {
      await migrateDelivery(pool);
      await migrateTaskLinks(pool);
      const subject = privacySubject(key, 'telegram', 'qa-bot', '121');
      const at = (seconds: number) => new Date(now.getTime() + seconds * 1000);
      const store = new OneOffReminders(pool, key);
      const content = { language: 'en' as const, timezone: 'Asia/Almaty', message: 'Pinned task · due 2026-11-22',
        task: { binding: 'account-fixture', listId: 'second-list', taskId: 'same-id', dueDay: '2026-11-22' } };
      const skip = event('/remind-task 1 01:01 Pinned task', '1');
      const unverified = event('/remind-task 1 01:02 Without verifier', '2');
      const revoked = event('/remind-task 1 01:03 Revocation during lookup', '3');
      const missed = event('/remind-task 1 01:04 Source stays offline', '4');
      await store.schedule(subject, skip, at(60), content, now);
      await store.schedule(subject, unverified, at(120), { ...content, message: 'Without verifier' }, now);
      await store.schedule(subject, revoked, at(180), { ...content, message: 'Revocation during lookup' }, now);
      await store.schedule(subject, missed, at(240), { ...content, message: 'Source stays offline' }, now);
      const active = async () => true;
      const neverSend = async () => assert.fail('A task with an unverified source cannot send a reminder');
      await store.dispatch(subject, active, neverSend, () => at(60), async () => ({ status: 'stale' }));
      await migrateDelivery(pool);
      await migrateTaskLinks(pool);
      assert.deepEqual((await pool.query('SELECT state, attempts, task_source_changed FROM one_off_reminders WHERE scheduled_at = $1', [at(60)])).rows,
        [{ state: 'failed', attempts: 0, task_source_changed: true }]);
      const replay = await store.findForEvent(subject, skip);
      assert.equal(replay?.state, 'source_changed');
      assert.equal(replay?.task?.dueDay, '2026-11-22');
      assert.match(formatReminderSchedule(replay!, 'en')!.text, /Skipped.*Google Tasks[^\n]*2026-11-21 01:01[^\n]*\nPinned task/u);
      const list = (await oneOffReminderCommand(event('/reminders'), { ...settings(), subject, store, now: at(60) }))!.text;
      assert.match(list, /Skipped[^\n]*Pinned task/u);

      await store.dispatch(subject, active, neverSend, () => at(120));
      assert.equal((await store.findForEvent(subject, unverified))?.state, 'source_changed');
      let canSend = true;
      await store.dispatch(subject, async () => canSend, neverSend, () => at(180), async () => {
        canSend = false;
        return { status: 'ready', url: 'https://tasks.google.com/task/same-id' };
      });
      assert.equal((await store.findForEvent(subject, revoked))?.state, 'failed');
      await store.dispatch(subject, active, neverSend, () => at(240 + 299), async () => ({ status: 'retry' }));
      await store.dispatch(subject, active, neverSend, () => at(240 + 300), async () => assert.fail('Expired task was checked again'));
      assert.equal((await store.findForEvent(subject, missed))?.state, 'missed');
      assert.deepEqual((await pool.query('SELECT DISTINCT attempts FROM one_off_reminders')).rows, [{ attempts: 0 }]);
    });
  });
}
