import { databasePool, inboxKey, requireEnv, telegramActiveUsers, telegramWebhookSecret, telegramWorkspaces } from './config.js';
import { Inbox } from './inbox.js';
import { configuredNotionOnboarding } from './notion-oauth.js';
import { SubscriptionAccess } from './subscriptions.js';
import { notionConfirmationReply } from './telegram-notion-commands.js';
import { TelegramBot } from './telegram.js';
import { makeHttp } from './webhook.js';

const pool = databasePool();
const key = inboxKey();
const inbox = new Inbox(pool, key);
const accountId = requireEnv('TELEGRAM_ACCOUNT_ID');
const onboarding = configuredNotionOnboarding(pool, key);
const telegram = onboarding ? new TelegramBot(requireEnv('TELEGRAM_BOT_TOKEN')) : undefined;
const active = telegramActiveUsers();
const subscriptions = new SubscriptionAccess(pool, key, (identity) => active.has(identity.senderId));
const manuallyLinked = telegramWorkspaces();
const app = makeHttp({
  accountId,
  secret: process.env.TELEGRAM_WEBHOOK_SECRET ? telegramWebhookSecret() : undefined,
  enqueue: (event) => inbox.enqueue(event),
  notion: onboarding ? {
    complete: (state, code) => onboarding.complete({ state, code }, async (identity) =>
      identity.accountId === accountId && !manuallyLinked.has(identity.senderId)
      && await subscriptions.isActive({ ...identity, provider: 'telegram' })),
    notify: async ({ identity, confirmationCode }) => {
      const reply = notionConfirmationReply(confirmationCode);
      await telegram!.sendText(identity.senderId, reply.text, reply.buttons);
    },
    cancel: (state) => onboarding.cancel(state),
  } : undefined,
});

try {
  await pool.query('SELECT 1 FROM ingress_inbox LIMIT 1');
  await app.listen({ host: process.env.HTTP_HOST ?? '127.0.0.1', port: Number(process.env.PORT ?? '3000') });
  console.log('brAIn HTTP listening');
  const stop = () => void app.close().finally(() => pool.end());
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
} catch {
  console.error('HTTP startup failed. Check DB connection, migration and listen configuration.');
  await pool.end();
  process.exitCode = 1;
}
