import { databasePool, inboxKey, requireEnv, telegramActiveUsers } from './config.js';
import { SubscriptionAccess, type EntitlementIdentity } from './subscriptions.js';

const [, , channel, sender, operation] = process.argv;
const valid = channel === 'telegram' && /^[1-9]\d{0,19}$/.test(sender ?? '')
  || channel === 'whatsapp' && /^user:[^\s\x00-\x1f\x7f]{1,256}$/u.test(sender ?? '');

if (!valid || !sender || (operation !== 'active' && operation !== 'inactive' && operation !== 'status')) {
  console.error('Use access:manage <telegram|whatsapp> <sender-id> <active|inactive|status>.');
  process.exitCode = 1;
} else {
  try {
    const accountId = requireEnv(channel === 'telegram' ? 'TELEGRAM_ACCOUNT_ID' : 'WHATSAPP_AGENT_ID');
    const identity: EntitlementIdentity = { provider: channel, accountId, senderId: sender };
    const bootstrap = telegramActiveUsers();
    const key = inboxKey();
    const pool = databasePool();
    try {
      const subscriptions = new SubscriptionAccess(pool, key, (current) => current.provider === 'telegram'
        ? bootstrap.has(current.senderId) : current.senderId === process.env.WHATSAPP_CREATOR_ID && process.env.WHATSAPP_SUBSCRIPTION_ACTIVE === 'true');
      if (operation !== 'status') await subscriptions.set(identity, operation === 'active');
      console.log(await subscriptions.isActive(identity) ? 'Subscription active.' : 'Subscription inactive.');
    } finally {
      await pool.end();
    }
  } catch {
    console.error('Could not manage subscription access. Check channel configuration, encryption key and database migrations.');
    process.exitCode = 1;
  }
}
