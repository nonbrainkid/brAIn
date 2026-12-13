import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import type { ChannelEvent } from '../src/channels.js';
import type { DemoWindow } from '../src/demo-access.js';
import { OneOffReminders } from '../src/one-off-reminders.js';
import { SubscriptionAccess } from '../src/subscriptions.js';
import { privacySubject, purgeTelegramSubject } from '../src/telegram-privacy.js';

// A guest who sets a reminder at the demo must get it, also after the window; members and everyone else are unaffected.
const key = Buffer.alloc(32, 9);
const account = 'demo-reminder-bot';
const aliya = '100000002';
const timur = '100000003';
const window: DemoWindow = { from: new Date('2026-12-14T00:00:00+05:00'), until: new Date('2026-12-14T23:59:00+05:00') };
const inside = new Date('2026-12-14T12:00:00+05:00');
const reminderAt = new Date('2026-12-15T10:00:00+05:00');
const identity = (senderId: string) => ({ provider: 'telegram' as const, accountId: account, senderId });
const subject = (senderId: string) => privacySubject(key, 'telegram', account, senderId);
const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;

function event(senderId: string, eventId: string): ChannelEvent {
  return { provider: 'telegram', accountId: account, eventId, receivedAt: inside.toISOString(), chatId: senderId, senderId,
    provenance: 'direct', input: { kind: 'text', text: 'Напомни завтра в 10:00 позвонить Тимуру' } };
}

async function withSchema(run: (pool: pg.Pool) => Promise<void>): Promise<void> {
  const schema = `test_demo_reminders_${randomUUID().replaceAll('-', '')}`;
  const db = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    const migrations = new URL('../../migrations/', import.meta.url);
    for (const file of (await readdir(migrations)).filter((entry) => /^\d+_[a-z_]+\.sql$/.test(entry)).sort()) {
      await pool.query(await readFile(new URL(file, migrations), 'utf8'));
    }
    await run(pool);
  } finally {
    await pool.end();
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.end();
  }
}

async function remind(reminders: OneOffReminders, senderId: string, eventId: string) {
  const result = await reminders.schedule(subject(senderId), event(senderId, eventId), reminderAt,
    { message: 'Позвонить Тимуру', timezone: 'Asia/Almaty', language: 'ru' }, inside);
  assert.equal(typeof result, 'object');
}

async function deliver(subscriptions: SubscriptionAccess, reminders: OneOffReminders, at: Date): Promise<Array<[string, string]>> {
  // The reminders process: one-off delivery for every guest destination that is still valid.
  const sent: Array<[string, string]> = [];
  for (const senderId of await subscriptions.guestSenders(account, at)) {
    if (await subscriptions.isActive(identity(senderId))) continue;
    await reminders.dispatch(subject(senderId), () => subscriptions.guestDestinationActive(identity(senderId), at),
      async (message) => { sent.push([senderId, message]); }, () => at);
  }
  return sent;
}

if (nativeUrl) {
  test('a guest reminder set during the window is delivered after the window, and the destination is sealed', async () => {
    await withSchema(async (pool) => {
      const subscriptions = new SubscriptionAccess(pool, key, () => false, window, () => inside);
      const reminders = new OneOffReminders(pool, key);
      await subscriptions.rememberGuest(identity(aliya), window);
      await subscriptions.rememberGuest(identity(aliya), window); // a second event changes nothing
      await remind(reminders, aliya, 'e1');
      assert.equal(Number((await pool.query('SELECT count(*) FROM demo_guest_destinations')).rows[0].count), 1);
      const { rows: [row] } = await pool.query('SELECT * FROM demo_guest_destinations');
      assert.ok(!Buffer.from(row.sealed_sender).includes(Buffer.from(aliya)), 'the sender ID is not stored in the clear');
      assert.equal(row.subject_key, subject(aliya));
      assert.equal(row.expires_at.toISOString(), new Date(window.until.getTime() + 30 * 86_400_000).toISOString());
      assert.equal(Number((await pool.query('SELECT count(*) FROM subscription_access')).rows[0].count), 0, 'a guest never enters subscription_access');
      assert.equal(await subscriptions.canAcceptPilotInvite(identity(aliya)), true);

      assert.deepEqual(await deliver(subscriptions, reminders, new Date('2026-12-15T09:00:00+05:00')), [], 'not due yet');
      const sent = await deliver(subscriptions, reminders, new Date('2026-12-15T10:00:30+05:00'));
      assert.deepEqual(sent.map(([sender]) => sender), [aliya]);
      assert.match(sent[0]![1], /Позвонить Тимуру/u);
      assert.equal((await deliver(subscriptions, reminders, new Date('2026-12-15T10:01:00+05:00'))).length, 0, 'delivered once');
    });
  });

  test('purging removes a guest 30 days after the window and their reminders are then skipped silently', async () => {
    await withSchema(async (pool) => {
      const subscriptions = new SubscriptionAccess(pool, key, () => false, window, () => inside);
      const reminders = new OneOffReminders(pool, key);
      await subscriptions.rememberGuest(identity(aliya), window);
      await remind(reminders, aliya, 'e1');
      const before = new Date(window.until.getTime() + 29 * 86_400_000);
      const after = new Date(window.until.getTime() + 31 * 86_400_000);
      await subscriptions.purgeGuestDestinations(before);
      assert.equal(await subscriptions.guestDestinationActive(identity(aliya), before), true);
      assert.deepEqual(await subscriptions.guestSenders(account, after), [], 'expired destinations are never used');
      assert.equal(await subscriptions.guestDestinationActive(identity(aliya), after), false);
      await subscriptions.purgeGuestDestinations(after);
      assert.equal(Number((await pool.query('SELECT count(*) FROM demo_guest_destinations')).rows[0].count), 0);
      assert.deepEqual(await deliver(subscriptions, reminders, after), []);
    });
  });

  test('erasing a guest removes the destination at once and the pending reminder is not delivered', async () => {
    await withSchema(async (pool) => {
      const subscriptions = new SubscriptionAccess(pool, key, () => false, window, () => inside);
      const reminders = new OneOffReminders(pool, key);
      for (const [sender, eventId] of [[aliya, 'e1'], [timur, 'e2']] as const) {
        await subscriptions.rememberGuest(identity(sender), window);
        await remind(reminders, sender, eventId);
      }
      const hex = 'a'.repeat(64);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await purgeTelegramSubject(client, subject(aliya), { queueIdentity: hex, googleOwner: hex, notionOwner: hex, profileOwner: hex,
          usageOwner: hex, legacyActionOwner: hex, legacyClarificationOwner: hex, legacyConversationOwner: hex });
        await client.query('COMMIT');
      } finally {
        client.release();
      }
      assert.equal(await subscriptions.guestDestinationActive(identity(aliya), inside), false);
      const sent = await deliver(subscriptions, reminders, new Date('2026-12-15T10:00:30+05:00'));
      assert.deepEqual(sent.map(([sender]) => sender), [timur], 'only the guest who did not erase gets a reminder');
    });
  });

  test('a member keeps the member destination, and a guest destination never makes someone a member', async () => {
    await withSchema(async (pool) => {
      const subscriptions = new SubscriptionAccess(pool, key, () => false, window, () => inside);
      const reminders = new OneOffReminders(pool, key);
      await subscriptions.rememberGuest(identity(aliya), window);
      await subscriptions.set(identity(aliya), true); // later becomes a member
      await subscriptions.set(identity(timur), true);
      await remind(reminders, aliya, 'e1');
      assert.deepEqual(await subscriptions.guestSenders(account, inside), [], 'the member loop owns members');
      assert.deepEqual((await deliver(subscriptions, reminders, new Date('2026-12-15T10:00:30+05:00'))), []);
      assert.deepEqual((await subscriptions.activeSenders('telegram', account, [])).sort(), [aliya, timur]);
      assert.equal(await subscriptions.tier(identity(aliya)), 'member');
      // The member loop still delivers.
      const sent: string[] = [];
      await reminders.dispatch(subject(aliya), () => subscriptions.isActive(identity(aliya)), async (message) => { sent.push(message); },
        () => new Date('2026-12-15T10:00:30+05:00'));
      assert.equal(sent.length, 1);
    });
  });
}
