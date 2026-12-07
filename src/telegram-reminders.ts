import { createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AssistantWorkspace } from './assistant-workspace.js';
import { databasePool, inboxKey, requireEnv, telegramActiveUsers } from './config.js';
import { recoverBookingCalendarPreparations } from './event-booking-calendar.js';
import { matchesBookingCalendarEvent } from './event-booking-change-chat.js';
import { dispatchBookingExecutionReminders } from './event-booking-execution-reminders.js';
import { EventBookingIssueAlerts } from './event-booking-issue-alerts.js';
import { EventBookingReceipts } from './event-booking-receipt.js';
import { EventBookingStore } from './event-booking-store.js';
import { configuredGoogleOnboarding } from './google-oauth.js';
import { configuredNotionOnboarding } from './notion-oauth.js';
import { createNotionBudgetedFetch } from './notion-request-budget.js';
import { OneOffReminders } from './one-off-reminders.js';
import { PilotHeartbeat } from './pilot-health.js';
import { acquirePrivacyRuntime, PrivacyRestoreGateError } from './privacy-restore-gate.js';
import { purgeReminders, runReminders } from './reminders.js';
import { verifyTaskReminderSource } from './task-deadline-reminder.js';
import { TelegramNotion, workspaceKey } from './telegram-notion.js';
import { TelegramBot } from './telegram.js';
import { TelegramProfiles } from './telegram-profiles.js';
import { privacySubject, TelegramPrivacy } from './telegram-privacy.js';
import { assertTelegramWorkerSchema } from './telegram-schema.js';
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
const oneOffReminders = new OneOffReminders(pool, key);
const eventBookings = new EventBookingStore(pool, key);
const eventBookingReceipts = new EventBookingReceipts(pool, key, eventBookings);
const eventBookingIssueAlerts = new EventBookingIssueAlerts(pool, key, eventBookings);
const googleOnboarding = configuredGoogleOnboarding(pool, key);
const privacy = new TelegramPrivacy(pool, key);
const stopper = new AbortController();
const stop = () => stopper.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

let releasePrivacyRuntime: (() => Promise<void>) | undefined;
try {
  releasePrivacyRuntime = await acquirePrivacyRuntime(pool);
  await assertTelegramWorkerSchema(pool);
  {
    const lockClient = await pool.connect();
    lockClient.on('error', stop);
    try {
      const lock = await lockClient.query<{ held: boolean }>(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS held', [`brain:telegram-reminders:${botAccount}`]);
      if (!lock.rows[0]?.held) throw new Error('Another scheduler is running');
      const heartbeat = new PilotHeartbeat(lockClient, botAccount, 'reminders');
      console.log('Telegram reminder scheduler started');
      let purgeAt = 0;
      while (!stopper.signal.aborted) {
        let loopErrors = 0;
        if (Date.now() >= purgeAt) {
          await purgeReminders(pool).catch(() => {
            loopErrors += 1;
            console.error('Reminder retention cleanup failed');
          });
          await oneOffReminders.purge().catch(() => {
            loopErrors += 1;
            console.error('One-off reminder retention cleanup failed');
          });
          purgeAt = Date.now() + 60 * 60_000;
        }
        const senders = await subscriptions.activeSenders('telegram', botAccount, active);
        for (const senderId of senders) {
          if (stopper.signal.aborted) break;
          try {
            const user = { accountId: botAccount, senderId };
            const entitlement = { provider: 'telegram' as const, ...user };
            if (!await subscriptions.isActive(entitlement)) continue;
            const subjectKey = privacySubject(key, 'telegram', botAccount, senderId);
            const destinationActive = () => subscriptions.isActive(entitlement);
            const checkTaskAccess = async () => {
              if (!await destinationActive()) throw new Error('Reminder destination is inactive');
            };
            await oneOffReminders.dispatch(subjectKey, destinationActive, async (message, buttons) => {
              await bot.sendText(senderId, message, buttons);
            }, undefined, async (source) => {
              const google = await googleOnboarding?.get(user, checkTaskAccess);
              const verified = await verifyTaskReminderSource(source, google ?? undefined);
              if (verified.status !== 'ready') return verified;
              const current = await googleOnboarding?.get(user);
              return current?.binding === source.binding ? verified : { status: 'stale' };
            }).catch(() => {
              loopErrors += 1;
              console.error('One-off reminders could not be checked for a user');
            });
            const profile = await profiles.get(user);
            const bookingAccess = async () => !stopper.signal.aborted && await subscriptions.isActive(entitlement);
            const checkBookingAccess = async () => {
              if (!await bookingAccess()) throw new Error('Organizer access expired');
            };
            if (googleOnboarding) await recoverBookingCalendarPreparations(user, {
              store: eventBookings, checkAccess: checkBookingAccess,
              google: async () => await googleOnboarding.get(user, checkBookingAccess) ?? undefined,
            }).catch(() => {
              loopErrors += 1;
              console.error('Booking Calendar preparations could not be checked for a user');
            });
            await eventBookingReceipts.dispatch(user, {
              canSend: bookingAccess,
              send: (chatId, message) => bot.sendTextWithReceipt(chatId, message), language: profile.language,
            }).catch(() => {
              loopErrors += 1;
              console.error('Booking updates could not be checked for a user');
            });
            await eventBookingIssueAlerts.dispatch(user, {
              canSend: bookingAccess,
              send: (chatId, message) => bot.sendTextWithReceipt(chatId, message), language: profile.language,
            }).catch(() => {
              loopErrors += 1;
              console.error('Booking issue alerts could not be checked for a user');
            });
            await dispatchBookingExecutionReminders(user, {
              store: eventBookings, canSend: bookingAccess,
              language: async (recipient) => (await profiles.get(recipient)).language,
              verifyCalendar: async (booking) => {
                const google = await googleOnboarding?.get(user, checkBookingAccess);
                if (!booking.calendar || !google?.bookingCancellations || google.binding !== booking.calendarBinding) return false;
                const event = await google.bookingCancellations.read(`event-booking:${booking.id}`, booking.calendar.id);
                if (event.state !== 'active' || !matchesBookingCalendarEvent(booking, event.event)) return false;
                const current = await googleOnboarding?.get(user);
                return current?.binding === google.binding;
              },
              send: (chatId, text) => bot.sendTextWithReceipt(chatId, text),
            }).catch(() => {
              loopErrors += 1;
              console.error('Booking deadlines could not be checked for a user');
            });
            const manualErased = notion.manual.has(senderId) && await privacy.hasErased(user);
            const settings = manualErased ? null : await notion.settings(user);
            const reminderMinutes = profile.reminderMinutes === undefined ? settings?.reminderMinutes ?? null : profile.reminderMinutes;
            const briefingTime = profile.briefingTime === undefined ? settings?.briefingTime ?? null : profile.briefingTime;
            if (reminderMinutes === null && briefingTime === null) continue;
            const google = await googleOnboarding?.get(user, async () => {
              if (!await subscriptions.isActive(entitlement)) throw new Error('Subscription access expired');
            }) ?? undefined;
            if (!settings && !google) continue;
            const timezone = profile.timezone ?? settings?.timezone ?? 'Asia/Almaty';
            const workspace = new AssistantWorkspace({ notion: settings ? await notion.workspace(user, settings) : undefined, google,
              timezone, now: new Date().toISOString() });
            const identity = createHmac('sha256', key).update(JSON.stringify(['telegram-reminders', botAccount, senderId])).digest('hex');
            await runReminders({ pool, workspace, timezone, identity,
              subjectKey,
              reminderMinutes, briefingTime, language: profile.language,
              send: async (message) => {
                if (!await subscriptions.isActive(entitlement)) throw new Error('Subscription access expired');
                const nowErased = notion.manual.has(senderId) && await privacy.hasErased(user);
                if (manualErased !== nowErased) throw new Error('Workspace access was removed');
                const currentWorkspace = nowErased ? null : await notion.settings(user);
                const currentGoogle = await googleOnboarding?.get(user);
                const current = await profiles.get(user);
                if ((currentWorkspace ? workspaceKey(currentWorkspace.dataSourceIds) : undefined) !== (settings ? workspaceKey(settings.dataSourceIds) : undefined)
                  || currentGoogle?.binding !== google?.binding
                  || JSON.stringify(current) !== JSON.stringify(profile)) throw new Error('Reminder preferences changed');
                await bot.sendText(senderId, message);
              },
            });
          } catch {
            loopErrors += 1;
            console.error('Telegram reminders could not be checked for a user');
          }
        }
        if (!stopper.signal.aborted) await heartbeat.record(loopErrors);
        await delay(30_000, undefined, { signal: stopper.signal }).catch(() => undefined);
      }
    } finally {
      lockClient.release(true);
    }
  }
} catch (error) {
  console.error(error instanceof PrivacyRestoreGateError ? error.message
    : 'Telegram scheduler could not start. Check Postgres and existing scheduler processes.');
  process.exitCode = 1;
} finally {
  try { await notion.close(); }
  finally {
    await releasePrivacyRuntime?.();
    await pool.end();
  }
}
