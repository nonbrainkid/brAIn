import { open, writeFile } from 'node:fs/promises';
import type { PoolClient } from 'pg';
import { databasePool, inboxKey, requireEnv } from './config.js';
import { PrivacyRestoreGateError, withPrivacyRecoveryReadLock, withPrivacyRestoreLock } from './privacy-restore-gate.js';
import { maxPrivacyRecoveryBytes, openPrivacyRecovery, preparePrivacyHandoff, PrivacyRecoveryError, readPrivacyRecovery,
  readSystemIdentifier, reconcilePrivacyRecovery, sealPrivacyRecovery, validatePrivacyHandoff } from './privacy-restore.js';

type RecoveryCommand =
  | { kind: 'hold' | 'identify' }
  | { kind: 'export' | 'apply' | 'reconcile'; path: string }
  | { kind: 'checkpoint'; path: string; targetSystemId: string };

function parseCommand(args: string[]): RecoveryCommand {
  const [kind, path, targetSystemId] = args;
  if ((kind === 'hold' || kind === 'identify') && args.length === 1) return { kind };
  if ((kind === 'export' || kind === 'apply' || kind === 'reconcile') && args.length === 2 && path) {
    return { kind, path };
  }
  if (kind === 'checkpoint' && args.length === 3 && path && targetSystemId) return { kind, path, targetSystemId };
  throw new PrivacyRecoveryError('Usage: privacy:restore identify | hold | export <file> | checkpoint <file> <target system ID> | apply <file> | reconcile <file>');
}

async function inTransaction<T>(client: PoolClient, begin: string, run: () => Promise<T>): Promise<T> {
  await client.query(begin);
  try {
    const result = await run();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

async function readRecoveryFile(path: string): Promise<Buffer> {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxPrivacyRecoveryBytes) throw new PrivacyRecoveryError('Invalid privacy recovery file.');
    const result = Buffer.alloc(stat.size + 1);
    let received = 0;
    while (received < result.length) {
      const { bytesRead } = await file.read(result, received, result.length - received, received);
      if (!bytesRead) break;
      received += bytesRead;
    }
    if (received !== stat.size) throw new PrivacyRecoveryError('Privacy recovery file changed while being read.');
    return result.subarray(0, received);
  } finally {
    await file.close();
  }
}

async function main(args: string[]) {
  const command = parseCommand(args);
  const pool = databasePool();
  try {
    if (command.kind === 'identify') {
      const client = await pool.connect();
      try {
        console.log(await readSystemIdentifier(client));
      } finally {
        client.release();
      }
      return;
    }
    const deployment = requireEnv('TELEGRAM_ACCOUNT_ID');
    const key = inboxKey();
    switch (command.kind) {
      case 'hold':
        await withPrivacyRestoreLock(pool, async (client) => {
          await client.query('INSERT INTO privacy_restore_hold (id) VALUES (true) ON CONFLICT (id) DO NOTHING');
        });
        console.log('Database on privacy recovery hold.');
        break;
      case 'export': {
        const data = await withPrivacyRecoveryReadLock(pool, (client) => inTransaction(client, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
          async () => {
            const hold = await client.query('SELECT id FROM privacy_restore_hold WHERE id = true');
            if (hold.rowCount) throw new PrivacyRecoveryError('Use the authoritative database for an export.');
            return readPrivacyRecovery(client, deployment);
          }));
        await writeFile(command.path, sealPrivacyRecovery(data, key), { flag: 'wx', mode: 0o600 });
        console.log(`Privacy recovery file exported at ${data.observedAt} with ${data.erasures.length} account markers and ${data.notes.length} note receipts.`);
        break;
      }
      case 'checkpoint':
        await withPrivacyRestoreLock(pool, (client) => inTransaction(client, 'BEGIN ISOLATION LEVEL REPEATABLE READ', async () => {
          const data = await preparePrivacyHandoff(client, deployment, command.targetSystemId);
          // A write failure rolls back the new hold. A file left by a failed commit cannot match a copied checkpoint.
          await writeFile(command.path, sealPrivacyRecovery(data, key), { flag: 'wx', mode: 0o600, flush: true });
        }));
        console.log('Handoff recovery file saved. Source database is held for the final dump.');
        break;
      case 'apply':
      case 'reconcile': {
        const data = openPrivacyRecovery(await readRecoveryFile(command.path), key, deployment);
        const releaseHold = command.kind === 'apply';
        const result = await withPrivacyRestoreLock(pool, (client) => inTransaction(client, 'BEGIN', async () => {
          if (releaseHold) await validatePrivacyHandoff(client, data);
          return reconcilePrivacyRecovery(client, pool, key, data, releaseHold);
        }));
        const outcome = releaseHold ? 'Handoff applied. Hold released.' : 'Privacy history reconciled. Hold remains active.';
        console.log(`${outcome} Accounts cleared ${result.accounts}, notes removed ${result.removedNotes}, note receipts checked ${result.receipts}.`);
        break;
      }
    }
  } finally {
    await pool.end();
  }
}

try { await main(process.argv.slice(2)); }
catch (error) {
  // Never print connection strings, note data, keys, or PostgreSQL details.
  console.error(error instanceof PrivacyRecoveryError || error instanceof PrivacyRestoreGateError ? error.message
    : 'Privacy recovery could not be completed. Check the offline database, recovery file and explicit environment.');
  process.exitCode = 1;
}
