import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { acquirePrivacyRuntime, PrivacyRestoreGateError, withPrivacyRestoreLock } from '../src/privacy-restore-gate.js';

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;

test('privacy restore gates startup and requires every runtime session to stop', { skip: !nativeUrl, timeout: 15_000 }, async () => {
  const schema = `privacy_restore_gate_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}`, max: 4 });
  const runtimePool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}`, application_name: schema });
  const releases: Array<() => Promise<void>> = [];
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await assert.rejects(acquirePrivacyRuntime(pool), { code: '42P01' });
    await pool.query(await readFile(new URL('../../migrations/034_privacy_restore_hold.sql', import.meta.url), 'utf8'));
    const worker = await acquirePrivacyRuntime(pool);
    releases.push(worker);
    const poller = await acquirePrivacyRuntime(pool);
    releases.push(poller);

    const assertRuntimeBlocksRestore = () => assert.rejects(withPrivacyRestoreLock(pool, async () => {
      assert.fail('Restore callback ran alongside a runtime session');
    }), (error) => error instanceof PrivacyRestoreGateError && /Stop the runtime/.test(error.message));
    await assertRuntimeBlocksRestore();
    await worker();
    await assertRuntimeBlocksRestore();
    await poller();
    await withPrivacyRestoreLock(pool, async (client) => {
      await assert.rejects(acquirePrivacyRuntime(pool), /restore is in progress/);
      await client.query('INSERT INTO privacy_restore_hold DEFAULT VALUES');
    });
    await assert.rejects(acquirePrivacyRuntime(pool), /restore hold is active/);
    await withPrivacyRestoreLock(pool, async (client) => {
      await client.query('DELETE FROM privacy_restore_hold WHERE id = true');
    });

    const lost = Promise.withResolvers<void>();
    const disconnected = await acquirePrivacyRuntime(runtimePool, lost.resolve);
    releases.push(disconnected);
    await assertRuntimeBlocksRestore();
    const terminated = await admin.query<{ terminated: boolean }>(`
      SELECT pg_terminate_backend(pid, 3000) AS terminated FROM pg_stat_activity
      WHERE datname = current_database() AND application_name = $1
    `, [schema]);
    assert.deepEqual(terminated.rows, [{ terminated: true }]);
    await lost.promise;
    await disconnected();
    assert.equal(await withPrivacyRestoreLock(pool, async () => 'released'), 'released');
  } finally {
    try {
      for (const release of releases) await release();
      await Promise.all([pool.end(), runtimePool.end()]);
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  }
});
