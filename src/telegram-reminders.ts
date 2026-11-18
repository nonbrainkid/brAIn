import { createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { databasePool, inboxKey, requireEnv, telegramActiveUsers } from './config.js';
import { configuredNotionOnboarding } from './notion-oauth.js';
import { createNotionBudgetedFetch } from './notion-request-budget.js';
import { purgeReminders, runReminders } from './reminders.js';
import { TelegramNotion, workspaceKey } from './telegram-notion.js';
import { TelegramBot } from './telegram.js';
import { TelegramProfiles } from './telegram-profiles.js';
import { privacySubject, TelegramPrivacy } from './telegram-privacy.js';
import { SubscriptionAccess } from './subscriptions.js';

const botAccount = requireEnv('TELEGRAM_ACCOUNT_ID');
const bot = new TelegramBot(requireEnv('TELEGRAM_BOT_TOKEN'));
const key = inboxKey();
const pool = databasePool();
const active = telegramActiveUsers();
const subscriptions = new SubscriptionAccess(pool, key, (identity) => active.has(identity.senderId));
const notion = new TelegramNotion(undefined, configuredNotionOnboarding(pool, key),
  (request, beforeDispatch) => createNotionBudgetedFetch(pool, key, request, { beforeDispatch }));
const profiles = new TelegramProfiles(pool, key);
const privacy = new TelegramPrivacy(pool, key);
const stopper = new AbortController();
const stop = () => stopper.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

try {
  {
    const lockClient = await pool.connect();
    lockClient.on('error', stop);
    try {
      const lock = await lockClient.query<{ held: boolean }>(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS held', [`brain:telegram-reminders:${botAccount}`]);
      if (!lock.rows[0]?.held) throw new Error('Another scheduler is running');
      console.log('Telegram reminder scheduler started');
      let purgeAt = 0;
      while (!stopper.signal.aborted) {
        if (Date.now() >= purgeAt) {
          await purgeReminders(pool).catch(() => console.error('Reminder retention cleanup failed'));
          purgeAt = Date.now() + 60 * 60_000;
        }
        const senders = await subscriptions.activeSenders('telegram', botAccount, active);
        for (const senderId of senders) {
          if (stopper.signal.aborted) break;
          try {
            const user = { accountId: botAccount, senderId };
            const entitlement = { provider: 'telegram' as const, ...user };
            if (!await subscriptions.isActive(entitlement)) continue;
            if (notion.manual.has(senderId) && await privacy.hasErased(user)) continue;
            const settings = await notion.settings(user);
            if (!settings) continue;
            const profile = await profiles.get(user);
            const reminderMinutes = profile.reminderMinutes === undefined ? settings.reminderMinutes ?? null : profile.reminderMinutes;
            const briefingTime = profile.briefingTime === undefined ? settings.briefingTime ?? null : profile.briefingTime;
            if (reminderMinutes === null && briefingTime === null) continue;
            const workspace = await notion.workspace(user, settings);
            const identity = createHmac('sha256', key).update(JSON.stringify(['telegram-reminders', botAccount, senderId])).digest('hex');
            await runReminders({ pool, workspace, timezone: profile.timezone ?? settings.timezone, identity,
              subjectKey: privacySubject(key, 'telegram', botAccount, senderId),
              reminderMinutes, briefingTime, language: profile.language,
              send: async (message) => {
                if (!await subscriptions.isActive(entitlement)) throw new Error('Subscription access expired');
                if (notion.manual.has(senderId) && await privacy.hasErased(user)) throw new Error('Workspace access was removed');
                const currentWorkspace = await notion.settings(user);
                const current = await profiles.get(user);
                if (!currentWorkspace || workspaceKey(currentWorkspace.dataSourceIds) !== workspaceKey(settings.dataSourceIds)
                  || JSON.stringify(current) !== JSON.stringify(profile)) throw new Error('Reminder preferences changed');
                await bot.sendText(senderId, message);
              },
            });
          } catch {
            console.error('Telegram reminders could not be checked for a user');
          }
        }
        await delay(30_000, undefined, { signal: stopper.signal }).catch(() => undefined);
      }
    } finally {
      lockClient.release(true);
    }
  }
} catch {
  console.error('Telegram scheduler could not start. Check Postgres and existing scheduler processes.');
  process.exitCode = 1;
} finally {
  await notion.close();
  await pool.end();
}
