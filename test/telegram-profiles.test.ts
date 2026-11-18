import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { TelegramProfiles } from '../src/telegram-profiles.js';

const key = Buffer.alloc(32, 21);
const identity = { accountId: 'telegram-fixture', senderId: '120' };
const chatId = '120';

test('notification proposal persists only a typed settings patch and scoped digests', async () => {
  const parameters: unknown[][] = [];
  const pool = { query: async (_sql: string, values: unknown[]) => { parameters.push(values); return { rowCount: 1 }; } } as unknown as pg.Pool;
  const profiles = new TelegramProfiles(pool, key);
  const issued = await profiles.proposeNotification(identity, chatId, { kind: 'reminder', minutes: 15 });
  const replacement = await profiles.proposeNotification(identity, chatId, { kind: 'briefing', time: null });
  assert.match(issued, /^[A-Za-z0-9_-]{22}$/u);
  assert.notEqual(issued, replacement);
  assert.deepEqual(parameters[0], [parameters[1]?.[0], '{"reminderMinutes":15}', parameters[0]?.[2]]);
  assert.equal(parameters[1]?.[1], '{"briefingTime":null}');
  assert.match(String(parameters[0]?.[0]), /^[a-f0-9]{64}$/u);
  assert.match(String(parameters[0]?.[2]), /^[a-f0-9]{64}$/u);
  assert.notEqual(parameters[0]?.[2], parameters[1]?.[2]);
  assert.ok(!parameters.flat().includes(identity.senderId) && !parameters.flat().includes(identity.accountId));
  assert.ok(!parameters.flat().includes(issued) && !parameters.flat().includes(replacement));

  const eventId = 'synthetic-confirmation-event';
  await profiles.confirmNotification(identity, chatId, replacement, eventId);
  await profiles.confirmNotification(identity, '121', replacement, eventId);
  await profiles.confirmNotification({ ...identity, accountId: 'other-bot' }, chatId, replacement, eventId);
  await profiles.confirmNotification({ ...identity, senderId: '121' }, chatId, replacement, eventId);
  await profiles.confirmNotification(identity, chatId, replacement, 'other-event');
  assert.deepEqual(parameters[2]?.slice(0, 2), [parameters[1]?.[0], parameters[1]?.[2]]);
  assert.match(String(parameters[2]?.[2]), /^[a-f0-9]{64}$/u);
  assert.notEqual(parameters[2]?.[2], parameters[1]?.[2]);
  assert.notEqual(parameters[3]?.[1], parameters[2]?.[1]);
  assert.notEqual(parameters[4]?.[1], parameters[2]?.[1]);
  assert.notEqual(parameters[5]?.[1], parameters[2]?.[1]);
  assert.equal(parameters[6]?.[1], parameters[2]?.[1]);
  assert.notEqual(parameters[6]?.[2], parameters[2]?.[2]);
  assert.ok(!parameters.flat().includes(eventId));
});

test('invalid preferences and callback tokens are rejected before storage', async () => {
  const pool = { query: async () => assert.fail('Unexpected storage access') } as unknown as pg.Pool;
  const profiles = new TelegramProfiles(pool, key);
  await assert.rejects(profiles.proposeNotification(identity, chatId, { kind: 'reminder', minutes: 0 }));
  await assert.rejects(profiles.proposeNotification(identity, chatId, { kind: 'briefing', time: '24:00' }));
  assert.equal(await profiles.confirmNotification(identity, chatId, 'invalid token', '1'), false);
  assert.equal(await profiles.confirmNotification(identity, chatId, 'abcdefghijklmnopqrstuv', ''), false);
});

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
if (nativeUrl) {
  test('native notification confirmations apply once and replay receipts only for the same ingress event', async () => {
    const schema = `test_notification_${randomUUID().replaceAll('-', '')}`;
    const owner = new pg.Pool({ connectionString: nativeUrl });
    const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
    let created = false;
    try {
      await owner.query(`CREATE SCHEMA ${schema}`);
      created = true;
      const current = await pool.query<{ schema: string }>('SELECT current_schema() AS schema');
      assert.equal(current.rows[0]?.schema, schema);
      const migrations = new URL('../../migrations/', import.meta.url);
      await pool.query(await readFile(new URL('007_telegram_profiles.sql', migrations), 'utf8'));
      const migration = await readFile(new URL('014_notification_preferences.sql', migrations), 'utf8');
      await pool.query(migration);
      await pool.query(migration);
      const profiles = new TelegramProfiles(pool, key);
      await profiles.update(identity, { timezone: 'Asia/Almaty', reminderMinutes: 10 });

      const reminder = await profiles.proposeNotification(identity, chatId, { kind: 'reminder', minutes: 15 });
      await pool.query("UPDATE telegram_profiles SET pending_notification_expires_at = statement_timestamp() + interval '1 minute'");
      assert.deepEqual(await profiles.get(identity), { timezone: 'Asia/Almaty', reminderMinutes: 10 });
      assert.equal(await profiles.confirmNotification(identity, '121', reminder, '1'), false);
      assert.equal(await profiles.confirmNotification({ ...identity, senderId: '121' }, chatId, reminder, '1'), false);
      assert.equal(await profiles.confirmNotification({ ...identity, accountId: 'other' }, chatId, reminder, '1'), false);
      const eventIds = ['1', '2'] as const;
      const concurrent = await Promise.all(eventIds.map((eventId) => profiles.confirmNotification(identity, chatId, reminder, eventId)));
      assert.deepEqual(concurrent.toSorted(), [false, true]);
      const acceptedEventId = concurrent[0] ? eventIds[0] : eventIds[1];
      const receipt = await pool.query(`SELECT pending_notification, pending_notification_expires_at,
        pending_notification_expires_at > statement_timestamp() + interval '14 minutes' AS full_window FROM telegram_profiles`);
      assert.equal(receipt.rows[0]?.pending_notification, null);
      assert.equal(receipt.rows[0]?.full_window, true);
      assert.equal(await profiles.confirmNotification(identity, chatId, reminder, acceptedEventId), true);
      assert.equal(await profiles.confirmNotification(identity, '121', reminder, acceptedEventId), false);
      assert.equal(await profiles.confirmNotification(identity, chatId, reminder, '3'), false);
      assert.equal((await pool.query('SELECT pending_notification_expires_at FROM telegram_profiles'))
        .rows[0]?.pending_notification_expires_at.getTime(), receipt.rows[0]?.pending_notification_expires_at.getTime());
      assert.deepEqual(await profiles.get(identity), { timezone: 'Asia/Almaty', reminderMinutes: 15 });

      const stale = await profiles.proposeNotification(identity, chatId, { kind: 'reminder', minutes: 20 });
      const briefing = await profiles.proposeNotification(identity, chatId, { kind: 'briefing', time: '08:30' });
      assert.equal(await profiles.confirmNotification(identity, chatId, stale, '4'), false);
      assert.equal(await profiles.confirmNotification(identity, chatId, reminder, acceptedEventId), false);
      assert.equal(await profiles.confirmNotification(identity, chatId, briefing, '5'), true);
      await pool.query("UPDATE telegram_profiles SET pending_notification_expires_at = statement_timestamp() - interval '1 second'");
      assert.equal(await profiles.confirmNotification(identity, chatId, briefing, '5'), false);
      const superseded = await profiles.proposeNotification(identity, chatId, { kind: 'reminder', minutes: 30 });
      await profiles.update(identity, { reminderMinutes: null });
      assert.equal(await profiles.confirmNotification(identity, chatId, superseded, '6'), false);

      const expired = await profiles.proposeNotification(identity, chatId, { kind: 'briefing', time: null });
      await pool.query("UPDATE telegram_profiles SET pending_notification_expires_at = statement_timestamp() - interval '1 second'");
      assert.equal(await profiles.confirmNotification(identity, chatId, expired, '7'), false);
      await profiles.purgeNotificationProposals();
      assert.deepEqual((await pool.query(`SELECT pending_notification, pending_notification_hash,
        pending_notification_expires_at FROM telegram_profiles`)).rows, [{
        pending_notification: null, pending_notification_hash: null, pending_notification_expires_at: null,
      }]);
      assert.deepEqual(await profiles.get(identity), { timezone: 'Asia/Almaty', reminderMinutes: null, briefingTime: '08:30' });

      const cleared = await profiles.proposeNotification(identity, chatId, { kind: 'briefing', time: null });
      await profiles.clear(identity);
      assert.equal(await profiles.confirmNotification(identity, chatId, cleared, '8'), false);
      assert.deepEqual(await profiles.get(identity), {});
    } finally {
      await pool.end();
      try {
        if (created) await owner.query(`DROP SCHEMA ${schema} CASCADE`);
      } finally {
        await owner.end();
      }
    }
  });
}
