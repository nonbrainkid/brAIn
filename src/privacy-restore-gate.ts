import type { Pool, PoolClient } from 'pg';

const restoreLock = 'brAIn privacy restore gate v1';

export class PrivacyRestoreGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PrivacyRestoreGateError';
  }
}

async function acquireLock(pool: Pool, shared: boolean, onLost?: () => void) {
  const client = await pool.connect();
  const suffix = shared ? '_shared' : '';
  let held = false;
  let lost = false;
  let closed = false;
  const connectionLost = () => {
    if (closed || lost) return;
    lost = true;
    if (held) onLost?.();
  };
  client.on('error', connectionLost);
  client.on('end', connectionLost);

  const release = async () => {
    if (closed) return;
    closed = true;
    try {
      if (held && !lost) await client.query(`SELECT pg_advisory_unlock${suffix}(hashtextextended($1, 0))`, [restoreLock]);
    } catch {
      // Discarding the session releases any lock whose explicit unlock failed.
    } finally {
      client.release(true);
    }
  };

  const assertConnected = () => {
    if (lost) throw new PrivacyRestoreGateError('Privacy restore lock connection was lost.');
  };

  try {
    const { rows } = await client.query<{ held: boolean }>(
      `SELECT pg_try_advisory_lock${suffix}(hashtextextended($1, 0)) AS held`, [restoreLock],
    );
    held = rows[0]?.held === true;
    assertConnected();
    if (!held) throw new PrivacyRestoreGateError(shared
      ? 'Privacy restore is in progress. Runtime startup is blocked.'
      : 'Stop the runtime and any other privacy restore before continuing.');
    return { client, release, assertConnected };
  } catch (error) {
    await release();
    throw error;
  }
}

async function withPrivacyLock<T>(pool: Pool, shared: boolean, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const lock = await acquireLock(pool, shared);
  try {
    const result = await run(lock.client);
    lock.assertConnected();
    return result;
  } finally {
    await lock.release();
  }
}

export function withPrivacyRestoreLock<T>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  return withPrivacyLock(pool, false, run);
}

export function withPrivacyRecoveryReadLock<T>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  return withPrivacyLock(pool, true, run);
}

function exitOnGateLoss(): void {
  console.error('Privacy restore lock connection was lost. Stopping the runtime.');
  process.exit(1);
}

export async function acquirePrivacyRuntime(pool: Pool, onLost: () => void = exitOnGateLoss): Promise<() => Promise<void>> {
  let started = false;
  const lock = await acquireLock(pool, true, () => { if (started) onLost(); });
  try {
    const { rows } = await lock.client.query('SELECT id FROM privacy_restore_hold WHERE id = true');
    lock.assertConnected();
    if (rows.length) throw new PrivacyRestoreGateError('Privacy restore hold is active. Runtime startup is blocked.');
    started = true;
    return lock.release;
  } catch (error) {
    await lock.release();
    throw error;
  }
}
