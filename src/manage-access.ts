import { databasePool, inboxKey, requireEnv, telegramActiveUsers } from './config.js';
import { PilotEnrollmentStore, pilotCohorts, type PilotCohort } from './pilot-enrollment.js';
import { SubscriptionAccess, type EntitlementIdentity } from './subscriptions.js';

type AccessCommand =
  | { operation: 'report'; channel: 'telegram' }
  | { operation: 'list'; channel: 'telegram' }
  | { operation: 'invite'; channel: 'telegram'; sender: string; cohort: PilotCohort }
  | { operation: 'active' | 'inactive' | 'status'; channel: EntitlementIdentity['provider']; sender: string };

function parseCommand(args: readonly string[]): AccessCommand | null {
  const [channel, sender, operation, cohortName] = args;
  if (channel !== 'telegram' && channel !== 'whatsapp') return null;
  if (channel === 'telegram' && (sender === 'report' || sender === 'list') && args.length === 2) return sender === 'report' ? { channel, operation: 'report' } : { channel, operation: 'list' };
  const senderPattern = channel === 'telegram' ? /^[1-9]\d{0,19}$/u : /^user:[^\s\x00-\x1f\x7f]{1,256}$/u;
  if (!sender || !senderPattern.test(sender)) return null;
  if (channel === 'telegram' && operation === 'invite' && args.length === 4) {
    const cohort = pilotCohorts.find((candidate) => candidate === cohortName);
    return cohort ? { channel, sender, operation, cohort } : null;
  }
  if (args.length === 3 && (operation === 'active' || operation === 'inactive' || operation === 'status')) {
    return { channel, sender, operation };
  }
  return null;
}

const command = parseCommand(process.argv.slice(2));
if (!command) {
  console.error([
    'Use access:manage <telegram|whatsapp> <sender-id> <active|inactive|status>.',
    `Use access:manage telegram <sender-id> invite <${pilotCohorts.join('|')}>.`,
    'Use access:manage telegram report.',
    'Use access:manage telegram list.',
  ].join('\n'));
  process.exitCode = 1;
} else {
  try {
    const { channel, operation } = command;
    const accountId = requireEnv(channel === 'telegram' ? 'TELEGRAM_ACCOUNT_ID' : 'WHATSAPP_AGENT_ID');
    const bootstrap = telegramActiveUsers();
    const key = inboxKey();
    const pool = databasePool();
    try {
      const subscriptions = new SubscriptionAccess(pool, key, (current) => current.provider === 'telegram'
        ? bootstrap.has(current.senderId) : current.senderId === process.env.WHATSAPP_CREATOR_ID && process.env.WHATSAPP_SUBSCRIPTION_ACTIVE === 'true');
      if (operation === 'list') {
        const senders = await subscriptions.activeSenders('telegram', accountId, bootstrap);
        for (const senderId of senders.sort((a, b) => a.localeCompare(b))) console.log(senderId);
        console.error(`${senders.length} active members.`);
      } else if (operation === 'report') {
        const pilot = new PilotEnrollmentStore(pool, key, subscriptions);
        const rows = await pilot.report(accountId);
        console.log(JSON.stringify(rows.map(({ cohort, invited, joined, activated, repeatUsers, firstInviteDay }) => ({
          cohort, invited, joined, activated, repeatUsers, firstInviteDay,
        })), null, 2));
      } else if (operation === 'invite') {
        const pilot = new PilotEnrollmentStore(pool, key, subscriptions);
        const invitation = await pilot.issue({ accountId, senderId: command.sender }, command.cohort);
        if (invitation) {
          const payload = `pilot_${invitation.token}`;
          const username = process.env.TELEGRAM_BOT_USERNAME?.trim() ?? '';
          const link = /^[A-Za-z][A-Za-z0-9_]{4,31}$/u.test(username)
            ? `https://t.me/${username}?start=${payload}` : `/start ${payload}`;
          console.log(link);
          console.log(`Expires ${invitation.expiresAt.toISOString()}. Share privately with the intended recipient.`);
        } else {
          console.error('This account is unavailable for a pilot invitation. Check its access status.');
          process.exitCode = 1;
        }
      } else {
        const identity: EntitlementIdentity = { provider: channel, accountId, senderId: command.sender };
        if (operation !== 'status') await subscriptions.set(identity, operation === 'active');
        console.log(await subscriptions.isActive(identity) ? 'Subscription active.' : 'Subscription inactive.');
      }
    } finally {
      await pool.end();
    }
  } catch {
    console.error('Could not manage subscription access. Check channel configuration, encryption key and database migrations.');
    process.exitCode = 1;
  }
}
