import { demoWindowFromEnv } from './demo-access.js';
import { isChannelAccountSender } from './channel-accounts.js';
import { brainWebAppSettings, databasePool, inboxKey, requireEnv, telegramActiveUsers, telegramWebhookSecret, telegramWorkspaces,
  voiceAgentSettings, whatsappCloudAccountId, whatsappCloudSettings } from './config.js';
import { defaultGeminiModel } from './gemini.js';
import { configuredGroupDigest, configuredGroupSummarizer } from './group-digest-runtime.js';
import { Inbox } from './inbox.js';
import { configuredGoogleOnboarding, type GoogleConnectionIdentity } from './google-oauth.js';
import { googleConfirmationReply } from './google-commands.js';
import { configuredNotionOnboarding } from './notion-oauth.js';
import { acquirePrivacyRuntime, PrivacyRestoreGateError } from './privacy-restore-gate.js';
import { emergencyHelpEnabled, EmergencyState, EmergencyUpdates } from './emergency.js';
import { configuredStarsUpdates } from './stars-config.js';
import { SubscriptionAccess } from './subscriptions.js';
import { notionConfirmationReply } from './telegram-notion-commands.js';
import { TelegramBot, telegramBotId } from './telegram.js';
import { privacySubject } from './telegram-privacy.js';
import { SecondBrain } from './second-brain.js';
import { TelegramProfiles } from './telegram-profiles.js';
import { VoiceSessionStore } from './voice-session-store.js';
import { GeminiCallBrain } from './voice-third-party.js';
import { makeHttp } from './webhook.js';

// Fails fast when WHATSAPP_CLOUD_ENABLED=true but a credential is missing; off registers no WhatsApp route.
const whatsappCloud = whatsappCloudSettings();
// Fails fast when a VOICE_* flag is on but Twilio or VOICE_WEBHOOK_BASE_URL is missing; every flag off registers no /voice route.
const voiceAgent = voiceAgentSettings();
// Fails fast when the brain map is on but BRAIN_WEBAPP_URL is not https://<host>/app/brain; off registers no /app/brain route.
const brainWebApp = brainWebAppSettings();
const pool = databasePool();
const key = inboxKey();
const inbox = new Inbox(pool, key);
const accountId = requireEnv('TELEGRAM_ACCOUNT_ID');
const onboarding = configuredNotionOnboarding(pool, key);
const google = configuredGoogleOnboarding(pool, key);
const secret = process.env.TELEGRAM_WEBHOOK_SECRET ? telegramWebhookSecret() : undefined;
const token = onboarding || google || secret || brainWebApp.enabled ? requireEnv('TELEGRAM_BOT_TOKEN') : undefined;
const telegram = token ? new TelegramBot(token) : undefined;
const active = telegramActiveUsers();
const subscriptions = new SubscriptionAccess(pool, key, (identity) => active.has(identity.senderId), demoWindowFromEnv());
const manuallyLinked = telegramWorkspaces();
const whatsappAccess = new SubscriptionAccess(pool, key, (identity) => {
  const waha = identity.accountId === `waha:${process.env.WAHA_SESSION?.trim() || 'default'}`
    && identity.senderId === process.env.WAHA_TEST_CHAT_ID?.trim();
  return process.env[waha ? 'WAHA_SUBSCRIPTION_ACTIVE' : 'WHATSAPP_SUBSCRIPTION_ACTIVE'] === 'true';
});
const googleAccess = async (identity: GoogleConnectionIdentity): Promise<boolean> => {
  if (identity.provider !== 'whatsapp') {
    // Demo Day guests may connect Google while the window is open; the digest, Stars and Notion paths stay members-only.
    return identity.accountId === accountId && subscriptions.hasAgentAccess({ ...identity, provider: 'telegram' });
  }
  const matchesPilot = (identity.accountId === `waha:${process.env.WAHA_SESSION?.trim() || 'default'}`
      && identity.senderId === process.env.WAHA_TEST_CHAT_ID?.trim())
    || (identity.accountId === process.env.WHATSAPP_AGENT_ID?.trim() && identity.senderId === process.env.WHATSAPP_CREATOR_ID?.trim());
  return matchesPilot && whatsappAccess.isActive({ ...identity, provider: 'whatsapp' });
};
const profiles = new TelegramProfiles(pool, key);
const voiceModelKey = process.env.GEMINI_API_KEY?.trim();
// Third-party calls: an isolated model that sees only the call's mandate and transcript. Without a key a fixed script runs.
const voiceBrain = voiceAgent.enabled && voiceAgent.flows.thirdParty && voiceModelKey
  ? new GeminiCallBrain(voiceModelKey, process.env.VOICE_CALL_MODEL?.trim() || process.env.GEMINI_MODEL?.trim() || defaultGeminiModel)
  : undefined;
const emergency = secret && token && emergencyHelpEnabled()
  ? new EmergencyUpdates(telegram!, new EmergencyState({ pool, key, accountId })) : undefined;
const groupDigest = secret && token && telegram
  ? configuredGroupDigest({ pool, key, token, accountId, bot: telegram, subscriptions, summarizer: configuredGroupSummarizer() })
  : undefined;
const app = makeHttp({
  accountId,
  secret,
  botId: secret && token ? telegramBotId(token) : undefined,
  promptKey: key,
  enqueue: (event) => inbox.enqueue(event),
  group: groupDigest ? (update) => groupDigest.service.handleUpdate(update) : undefined,
  emergency,
  payments: secret && token ? configuredStarsUpdates(pool, key, accountId, token) : undefined,
  notion: onboarding ? {
    complete: (state, code) => onboarding.complete({ state, code }, async (identity) =>
      identity.accountId === accountId && !manuallyLinked.has(identity.senderId)
      && await subscriptions.isActive({ ...identity, provider: 'telegram' })),
    notify: async ({ identity, confirmationCode }) => {
      // A WhatsApp-only account has no Telegram chat: it sends the fallback command from WhatsApp.
      if (isChannelAccountSender(identity.senderId)) return;
      const reply = notionConfirmationReply(confirmationCode);
      await telegram!.sendText(identity.senderId, reply.text, reply.buttons);
    },
    cancel: (state) => onboarding.cancel(state),
  } : undefined,
  google: google ? {
    complete: (state, code) => google.complete({ state, code }, googleAccess),
    cancel: (state) => google.cancel(state),
    notify: async ({ identity, confirmationCode }) => {
      if (isChannelAccountSender(identity.senderId)) return;
      const reply = googleConfirmationReply(confirmationCode);
      await telegram!.sendText(identity.senderId, reply.text, reply.buttons);
    },
  } : undefined,
  whatsappCloud: whatsappCloud.enabled ? {
    accountId: whatsappCloudAccountId(whatsappCloud.phoneNumberId), phoneNumberId: whatsappCloud.phoneNumberId,
    appSecret: whatsappCloud.appSecret, verifyToken: whatsappCloud.verifyToken,
  } : undefined,
  voice: voiceAgent.enabled ? {
    settings: voiceAgent, store: new VoiceSessionStore(pool, key), telegramAccount: accountId,
    enqueue: (event) => inbox.enqueue(event),
    subjectFor: (senderId) => privacySubject(key, 'telegram', accountId, senderId),
    ownerFor: async (senderId) => {
      const profile = await profiles.get({ accountId, senderId });
      return { accountId, senderId, language: profile.language ?? 'ru', timezone: profile.timezone ?? 'Asia/Almaty' };
    },
    ...(voiceBrain ? { brain: voiceBrain } : {}),
  } : undefined,
  // The brain map Mini App: the owner is the Telegram user whose initData verified, mapped to the same subject and the same
  // access check as in the worker (subscription, TELEGRAM_ACTIVE_USERS or the Demo Day window).
  brainWebApp: brainWebApp.enabled && token ? {
    botToken: token,
    subjectFor: (senderId) => privacySubject(key, 'telegram', accountId, senderId),
    hasAccess: (senderId) => subscriptions.hasAgentAccess({ provider: 'telegram', accountId, senderId }),
    store: new SecondBrain(pool, key),
  } : undefined,
});

let releasePrivacyRuntime: (() => Promise<void>) | undefined;
let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  try { await app.close(); await groupDigest?.service.idle(); }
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
