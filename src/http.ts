import { databasePool, inboxKey, requireEnv, telegramActiveUsers, telegramWebhookSecret, telegramWorkspaces } from './config.js';
import { Inbox } from './inbox.js';
import { configuredGoogleOnboarding, type GoogleConnectionIdentity } from './google-oauth.js';
import { googleConfirmationReply } from './google-commands.js';
import { configuredNotionOnboarding } from './notion-oauth.js';
import { acquirePrivacyRuntime, PrivacyRestoreGateError } from './privacy-restore-gate.js';
import { SubscriptionAccess } from './subscriptions.js';
import { notionConfirmationReply } from './telegram-notion-commands.js';
import { TelegramBot, telegramBotId } from './telegram.js';
import { makeHttp } from './webhook.js';

const pool = databasePool();
const key = inboxKey();
const inbox = new Inbox(pool, key);
const accountId = requireEnv('TELEGRAM_ACCOUNT_ID');
const onboarding = configuredNotionOnboarding(pool, key);
const google = configuredGoogleOnboarding(pool, key);
const secret = process.env.TELEGRAM_WEBHOOK_SECRET ? telegramWebhookSecret() : undefined;
const token = onboarding || google || secret ? requireEnv('TELEGRAM_BOT_TOKEN') : undefined;
const telegram = token ? new TelegramBot(token) : undefined;
const active = telegramActiveUsers();
const subscriptions = new SubscriptionAccess(pool, key, (identity) => active.has(identity.senderId));
const manuallyLinked = telegramWorkspaces();
const whatsappAccess = new SubscriptionAccess(pool, key, (identity) => {
  const waha = identity.accountId === `waha:${process.env.WAHA_SESSION?.trim() || 'default'}`
    && identity.senderId === process.env.WAHA_TEST_CHAT_ID?.trim();
  return process.env[waha ? 'WAHA_SUBSCRIPTION_ACTIVE' : 'WHATSAPP_SUBSCRIPTION_ACTIVE'] === 'true';
});
const googleAccess = async (identity: GoogleConnectionIdentity): Promise<boolean> => {
  if (identity.provider !== 'whatsapp') {
    return identity.accountId === accountId && subscriptions.isActive({ ...identity, provider: 'telegram' });
  }
  const matchesPilot = (identity.accountId === `waha:${process.env.WAHA_SESSION?.trim() || 'default'}`
      && identity.senderId === process.env.WAHA_TEST_CHAT_ID?.trim())
    || (identity.accountId === process.env.WHATSAPP_AGENT_ID?.trim() && identity.senderId === process.env.WHATSAPP_CREATOR_ID?.trim());
  return matchesPilot && whatsappAccess.isActive({ ...identity, provider: 'whatsapp' });
};
const app = makeHttp({
  accountId,
  secret,
  botId: secret && token ? telegramBotId(token) : undefined,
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
  google: google ? {
    complete: (state, code) => google.complete({ state, code }, googleAccess),
    cancel: (state) => google.cancel(state),
    notify: async ({ identity, confirmationCode }) => {
      const reply = googleConfirmationReply(confirmationCode);
      await telegram!.sendText(identity.senderId, reply.text, reply.buttons);
    },
  } : undefined,
});

let releasePrivacyRuntime: (() => Promise<void>) | undefined;
let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  try { await app.close(); }
  finally {
    await releasePrivacyRuntime?.();
    await pool.end();
  }
}

try {
  releasePrivacyRuntime = await acquirePrivacyRuntime(pool);
  await pool.query('SELECT 1 FROM ingress_inbox LIMIT 1');
  await app.listen({ host: process.env.HTTP_HOST ?? '127.0.0.1', port: Number(process.env.PORT ?? '3000') });
  console.log('brAIn HTTP listening');
  const stop = () => void shutdown().catch(() => {
    console.error('HTTP shutdown failed.');
    process.exitCode = 1;
  });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
} catch (error) {
  console.error(error instanceof PrivacyRestoreGateError ? error.message
    : 'HTTP startup failed. Check DB connection, migration and listen configuration.');
  await shutdown();
  process.exitCode = 1;
}
