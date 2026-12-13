import { z } from 'zod';
import { databasePool, inboxKey, requireEnv, telegramActiveUsers } from './config.js';
import { readPilotHealth } from './pilot-health.js';
import { SubscriptionAccess } from './subscriptions.js';
import { privacySubject } from './telegram-privacy.js';

async function main(): Promise<void> {
  const [flag, since, ...extra] = process.argv.slice(2);
  if (flag !== undefined && (flag !== '--since' || since === undefined || extra.length > 0
    || !z.iso.datetime({ offset: true }).safeParse(since).success || !Number.isFinite(Date.parse(since)))) {
    console.error('Usage: node dist/src/check-pilot.js [--since <ISO timestamp with timezone>]');
    process.exitCode = 2;
    return;
  }

  try {
    const accountId = requireEnv('TELEGRAM_ACCOUNT_ID');
    const key = inboxKey();
    const activeUsers = telegramActiveUsers();
    const pool = databasePool();
    try {
      const subscriptions = new SubscriptionAccess(pool, key);
      const senders = await subscriptions.activeSenders('telegram', accountId, activeUsers);
      const subjects = senders.map((id) => privacySubject(key, 'telegram', accountId, id));
      const health = await readPilotHealth(pool, accountId, subjects, since);
      console.log(JSON.stringify(health, null, 2));
      if (!health.ready) process.exitCode = 1;
    } finally {
      await pool.end();
    }
  } catch {
    console.error('Could not read Telegram pilot status. Check the account, database and migrations.');
    process.exitCode = 1;
  }
}

await main();
