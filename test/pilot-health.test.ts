import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { MAX_ATTEMPTS } from '../src/inbox.js';
import { PilotHeartbeat, readPilotHealth } from '../src/pilot-health.js';
import { SubscriptionAccess } from '../src/subscriptions.js';
import { privacySubject } from '../src/telegram-privacy.js';

test('rejects invalid readiness flags before reading the database configuration', () => {
  const cli = fileURLToPath(new URL('../src/check-pilot.js', import.meta.url));
  const timestamp = '2026-11-25T12:00:00.123456Z';
  for (const args of [
    ['--since'], ['--unknown'], ['--since', '2026-11-25'], ['--since', '2026-11-25T12:00:00'],
    ['--since', '2026-02-30T12:00:00Z'], ['--since', timestamp, 'extra'],
  ]) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      env: { ...process.env, TELEGRAM_ACCOUNT_ID: undefined, DATABASE_URL: undefined }, encoding: 'utf8',
    });
    assert.equal(result.status, 2, `Expected usage error for ${args.join(' ')}`);
    assert.match(result.stderr, /^Usage: .*--since/);
    assert.equal(result.stdout, '');
  }
});

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
if (nativeUrl) {
  test('reports quiet pilot progress, stale and failed loops, and only the active account backlog', async () => {
    const schema = `test_pilot_health_${randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Pool({ connectionString: nativeUrl });
    const db = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      for (const file of ['001_inbox.sql', '012_subscriptions.sql', '013_reply_latency.sql', '019_one_off_reminders.sql',
        '020_one_off_reminder_delivery.sql', '021_pilot_heartbeats.sql', '021_pilot_heartbeats.sql', '048_telegram_stars.sql']) {
        await db.query(await readFile(new URL(`../../migrations/${file}`, import.meta.url), 'utf8'));
      }

      const accountId = 'test-pilot';
      const key = Buffer.alloc(32, 6);
      const active = new SubscriptionAccess(db, key);
      await active.set({ provider: 'telegram', accountId, senderId: '201' }, true);
      await active.set({ provider: 'telegram', accountId, senderId: '202' }, false);
      const current = await active.activeSenders('telegram', accountId, ['202']);
      assert.deepEqual(current, ['201']);
      const subjects = current.map((senderId) => privacySubject(key, 'telegram', accountId, senderId));
      const missing = await readPilotHealth(db, accountId, subjects);
      assert.equal(missing.ready, false);
      assert.deepEqual(missing.components.map(({ status }) => status), ['missing', 'missing', 'missing']);

      const poller = new PilotHeartbeat(db, accountId, 'poller');
      await poller.record();
      await poller.record(1);
      await new PilotHeartbeat(db, accountId, 'worker').record();
      await new PilotHeartbeat(db, accountId, 'reminders').record();
      const quiet = await readPilotHealth(db, accountId, subjects);
      assert.equal(quiet.ready, true);
      assert.deepEqual(quiet.readyInbox, { count: 0, oldest_age_seconds: null });
      assert.deepEqual(quiet.overdueReminders, { count: 0, oldest_age_seconds: null });
      assert.ok(quiet.components.every(({ ageSeconds, loopErrors }) => ageSeconds !== null && ageSeconds >= 0 && loopErrors === 0));

      const { rows: [marker] } = await db.query<{ cutoff: string }>(`
        SELECT to_char(statement_timestamp() AT TIME ZONE 'UTC' - interval '5 seconds',
          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cutoff
      `);
      const cutoff = marker!.cutoff;
      await db.query(`
        UPDATE pilot_heartbeats SET observed_at = $2::timestamptz +
          CASE component WHEN 'poller' THEN interval '-1 microsecond'
            WHEN 'worker' THEN interval '0 seconds' ELSE interval '1 microsecond' END
        WHERE account_id = $1
      `, [accountId, cutoff]);
      assert.equal((await readPilotHealth(db, accountId, subjects)).ready, true);
      const precedingCutoff = await readPilotHealth(db, accountId, subjects, cutoff);
      assert.equal(precedingCutoff.ready, false);
      assert.deepEqual(precedingCutoff.components.map(({ status }) => status), ['stale', 'ok', 'ok']);
      assert.equal(precedingCutoff.components[0]?.reason, 'Last heartbeat preceded the requested cutoff.');
      await new PilotHeartbeat(db, accountId, 'poller').record();
      assert.equal((await readPilotHealth(db, accountId, subjects, cutoff)).ready, true);

      await db.query(`UPDATE pilot_heartbeats SET observed_at = statement_timestamp() - interval '120 seconds'
        WHERE component='poller' AND account_id=$1`, [accountId]);
      await new PilotHeartbeat(db, accountId, 'reminders').record(2);
      await new PilotHeartbeat(db, 'another-pilot', 'poller').record();
      await db.query(`
        INSERT INTO ingress_inbox
          (provider, account_id, event_id, identity_key, sealed_event, enqueued_at, available_at, content_expires_at,
           attempts, lease_id, lease_until)
        SELECT provider, scope, event_id, decode('10','hex'),
          CASE WHEN event_id = 'completed' THEN NULL ELSE decode('11','hex') END,
          statement_timestamp() - interval '50 seconds', statement_timestamp() + available_for,
          statement_timestamp() + expires_in, attempts,
          CASE WHEN event_id = 'leased' THEN $2::uuid END,
          CASE WHEN event_id = 'leased' THEN statement_timestamp() + interval '30 seconds' END
        FROM (VALUES
          ('telegram', $1, 'waiting', interval '-20 seconds', interval '10 minutes', 0),
          ('telegram', $1, 'delayed', interval '10 seconds', interval '10 minutes', 1),
          ('telegram', $1, 'expired', interval '-20 seconds', interval '-1 second', 0),
          ('telegram', $1, 'completed', interval '-20 seconds', interval '10 minutes', 1),
          ('telegram', $1, 'exhausted', interval '-20 seconds', interval '10 minutes', $3::int),
          ('telegram', $1, 'leased', interval '-20 seconds', interval '10 minutes', 1),
          ('telegram', 'another-pilot', 'other-account', interval '-20 seconds', interval '10 minutes', 0),
          ('whatsapp', $1, 'other-provider', interval '-20 seconds', interval '10 minutes', 0)
        ) AS fixture(provider, scope, event_id, available_for, expires_in, attempts)
      `, [accountId, randomUUID(), MAX_ATTEMPTS]);
      await db.query(`
        INSERT INTO one_off_reminders (subject_key, id, event_key, sealed_reminder, scheduled_at, next_attempt_at, state)
        SELECT subject, gen_random_uuid(), label, decode('11','hex'), statement_timestamp() + due,
          statement_timestamp() + due, state
        FROM (VALUES
          ($1::text, 'due', interval '-45 seconds', 'pending'),
          ($1, 'future', interval '15 minutes', 'pending'),
          ($1, 'sent', interval '-45 seconds', 'sent'),
          ($2, 'revoked', interval '-45 seconds', 'pending'),
          ($3, 'other', interval '-45 seconds', 'pending')
        ) AS fixture(subject, label, due, state)
      `, [subjects[0], privacySubject(key, 'telegram', accountId, '202'), privacySubject(key, 'telegram', 'another-pilot', '201')]);

      const degraded = await readPilotHealth(db, accountId, subjects);
      assert.equal(degraded.ready, false);
      assert.deepEqual(degraded.components.map(({ status }) => status), ['stale', 'ok', 'errors']);
      assert.equal(degraded.components.find(({ component }) => component === 'reminders')?.loopErrors, 2);
      assert.equal(degraded.readyInbox.count, 1);
      assert.ok((degraded.readyInbox.oldest_age_seconds ?? 0) >= 50);
      assert.equal(degraded.overdueReminders.count, 1);
      assert.ok((degraded.overdueReminders.oldest_age_seconds ?? 0) >= 45);
      assert.equal((await readPilotHealth(db, accountId, [])).overdueReminders.count, 0);
      const earlierMarker = new Date(Date.parse(cutoff) - 240_000).toISOString();
      const agedSinceEarlierMarker = await readPilotHealth(db, accountId, subjects, earlierMarker);
      assert.deepEqual(agedSinceEarlierMarker.components.map(({ status }) => status), ['stale', 'ok', 'errors']);

      await new PilotHeartbeat(db, accountId, 'poller').record();
      await new PilotHeartbeat(db, accountId, 'reminders').record();
      assert.equal((await readPilotHealth(db, accountId, subjects)).ready, true);
    } finally {
      await db.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  });
}
