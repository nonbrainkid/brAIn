import { strict as assert } from 'node:assert';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg, { type PoolClient } from 'pg';
import { EventProviderListings } from '../src/event-provider-listings.js';
import { acquirePrivacyRuntime, withPrivacyRestoreLock } from '../src/privacy-restore-gate.js';
import { openPrivacyRecovery, preparePrivacyHandoff, readSystemIdentifier, reconcilePrivacyRecovery,
  sealPrivacyRecovery, validatePrivacyHandoff } from '../src/privacy-restore.js';

const legacy = { deployment: 'fixture-handoff', observedAt: '2026-11-25T12:00:00.000000Z', erasures: [], notes: [] };
const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;

test('privacy recovery accepts old exports and authenticates an exact handoff destination', () => {
  const key = randomBytes(32);
  assert.deepEqual(openPrivacyRecovery(sealPrivacyRecovery(legacy, key), key, legacy.deployment), legacy);
  const handoff = { id: randomUUID(), sourceSystemId: '91000000000000000001', targetSystemId: '42' };
  assert.throws(() => sealPrivacyRecovery({ ...legacy, handoff }, key));
  handoff.sourceSystemId = '-9223372036854775808';
  const sealed = sealPrivacyRecovery({ ...legacy, handoff }, key);
  assert.deepEqual(openPrivacyRecovery(sealed, key, legacy.deployment), { ...legacy, handoff });
  assert.throws(() => openPrivacyRecovery(sealed, key, 'unrelated-deployment'), /another deployment/u);
  const damaged = Buffer.from(sealed);
  damaged[damaged.length - 1] = damaged[damaged.length - 1]! ^ 1;
  assert.throws(() => openPrivacyRecovery(damaged, key, legacy.deployment), /authenticated and validated/u);
});

test('handoff requires a frozen source, an intended cluster, and an exact imported marker', { skip: !nativeUrl, timeout: 15_000 }, async () => {
  const schema = 'privacy_handoff_test_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
  const key = randomBytes(32);
  const inHandoffTransaction = async <T>(run: (client: PoolClient) => Promise<T>) => withPrivacyRestoreLock(pool, async (client) => {
    await client.query('BEGIN');
    try {
      const value = await run(client);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    for (const migration of ['002_actions.sql', '004_reminders.sql', '008_clarifications.sql', '010_privacy.sql', '012_subscriptions.sql',
      '018_second_brain.sql', '032_second_brain_forget.sql', '033_erasure_restore_keys.sql', '034_privacy_restore_hold.sql',
      '036_privacy_restore_handoff.sql', '036_privacy_restore_handoff.sql', '040_note_github_grants.sql', '041_group_meeting.sql',
      '045_event_provider_listings.sql', '048_telegram_stars.sql']) {
      await pool.query(await readFile(new URL('../../migrations/' + migration, import.meta.url), 'utf8'));
    }
    const cluster = await inHandoffTransaction(readSystemIdentifier);
    const different = cluster === '42' ? '43' : '42';
    const unreachable = cluster === '44' ? '45' : '44';
    const prepare = (destination: string) => inHandoffTransaction((client) => preparePrivacyHandoff(client, legacy.deployment, destination));

    await assert.rejects(prepare(cluster), /different PostgreSQL cluster/u);
    await assert.rejects(prepare('01'), /Invalid destination/u);
    await assert.rejects(prepare('9223372036854775808'), /Invalid destination/u);
    const running = await acquirePrivacyRuntime(pool);
    try {
      await assert.rejects(prepare(different), /Stop the runtime/u);
    } finally {
      await running();
    }

    const transfer = await prepare(different);
    assert.ok(transfer.handoff);
    assert.equal(transfer.handoff.sourceSystemId, cluster);
    assert.equal(transfer.handoff.targetSystemId, different);
    assert.deepEqual((await prepare(different)).handoff, transfer.handoff);
    await assert.rejects(prepare(unreachable), /different recovery or handoff/u);
    await assert.rejects(acquirePrivacyRuntime(pool), /hold is active/u);
    await assert.rejects(inHandoffTransaction((client) => validatePrivacyHandoff(client, transfer)), /not the authorized/u);
    await assert.rejects(inHandoffTransaction((client) => validatePrivacyHandoff(client, legacy)), /Use reconcile/u);

    // Represent a restored checkpoint minted on a different cluster.
    const imported = { ...transfer, handoff: { ...transfer.handoff, sourceSystemId: different, targetSystemId: cluster } };
    await pool.query(`UPDATE privacy_restore_hold SET handoff_source_system = $1, handoff_target_system = $2 WHERE id = true`,
      [different, cluster]);
    await assert.rejects(prepare(different), /different recovery or handoff/u);
    await assert.rejects(inHandoffTransaction((client) => validatePrivacyHandoff(client,
      { ...imported, handoff: { ...imported.handoff, id: randomUUID() } })), /does not match/u);
    await inHandoffTransaction((client) => validatePrivacyHandoff(client, imported));
    const seedGitHubGrant = () => pool.query('INSERT INTO second_brain_github_grants (subject_key,binding_key,generation) VALUES ($1,$2,$3)',
      ['a'.repeat(64), 'b'.repeat(64), randomUUID()]);
    const listings = new EventProviderListings(pool, key);
    const owner = { accountId: legacy.deployment, senderId: '102' };
    const candidate = { name: 'Handoff Studio', city: 'Astana', role: 'videographer' as const, sourceUrl: 'https://example.kz/portfolio' };
    const seedListing = async (update: number) => assert.equal(await listings.write({ ...owner, eventId: `123:${update}`,
      receivedAt: new Date().toISOString() }, candidate, async () => {}), 'published');
    await seedGitHubGrant();
    await seedListing(1);
    await inHandoffTransaction((client) => reconcilePrivacyRecovery(client, pool, key, legacy, false));
    assert.equal((await pool.query('SELECT 1 FROM second_brain_github_grants')).rowCount, 0);
    assert.equal(await listings.get(owner), null);
    await assert.rejects(acquirePrivacyRuntime(pool), /hold is active/u);
    await seedGitHubGrant();
    await seedListing(2);
    await inHandoffTransaction(async (client) => {
      await validatePrivacyHandoff(client, imported);
      await reconcilePrivacyRecovery(client, pool, key, imported);
    });
    assert.equal((await pool.query('SELECT 1 FROM second_brain_github_grants')).rowCount, 1);
    assert.equal((await listings.get(owner))?.name, candidate.name);
    const resumed = await acquirePrivacyRuntime(pool);
    await resumed();
    await assert.rejects(inHandoffTransaction((client) => validatePrivacyHandoff(client, imported)), /does not match/u);

    await pool.query('INSERT INTO privacy_restore_hold DEFAULT VALUES');
    await assert.rejects(prepare(different), /different recovery or handoff/u);
    await assert.rejects(inHandoffTransaction((client) => validatePrivacyHandoff(client, imported)), /does not match/u);
  } finally {
    try {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  }
});
