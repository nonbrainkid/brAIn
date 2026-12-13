import { createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AssistantWorkspace } from './assistant-workspace.js';
import { escalateUnacknowledged } from './call-escalation.js';
import { CallStore } from './call-store.js';
import { channelAccountSettings, databasePool, gmailSettings, inboxKey, negotiationAutosendEnabled, requireEnv, telegramActiveUsers, telegramStarsSettings, voiceCallSettings, whatsappCloudSettings } from './config.js';
import { ChannelAccounts, isChannelAccountSender } from './channel-accounts.js';
import { ChannelNotifier } from './channel-notify.js';
import { WhatsAppButtonBinder, WhatsAppCloudClient } from './whatsapp-cloud.js';
import { ReminderCheckLog, ReminderSkipError } from './reminder-errors.js';
import { recoverBookingCalendarPreparations } from './event-booking-calendar.js';
import { matchesBookingCalendarEvent } from './event-booking-change-chat.js';
import { dispatchBookingExecutionReminders } from './event-booking-execution-reminders.js';
import { EventBookingIssueAlerts } from './event-booking-issue-alerts.js';
import { EventBookingReceipts } from './event-booking-receipt.js';
import { EventBookingStore } from './event-booking-store.js';
import { EventSourcingStore } from './event-sourcing-store.js';
import { defaultGeminiModel } from './gemini.js';
import { configuredGoogleOnboarding } from './google-oauth.js';
import { dispatchDailyDigests } from './group-digest-daily.js';
import { configuredGroupDigest, configuredGroupSummarizer } from './group-digest-runtime.js';
import { configuredNotionOnboarding } from './notion-oauth.js';
import { createNotionBudgetedFetch } from './notion-request-budget.js';
import { geminiNegotiationDrafter, runNegotiations } from './negotiation.js';
import { NegotiationStore } from './negotiation-store.js';
import { OneOffReminders } from './one-off-reminders.js';
import { PilotHeartbeat } from './pilot-health.js';
import { acquirePrivacyRuntime, PrivacyRestoreGateError } from './privacy-restore-gate.js';
import { purgeReminders, runReminders } from './reminders.js';
import { pollRsvps, RsvpStore } from './rsvp-tracking.js';
import { verifyTaskReminderSource } from './task-deadline-reminder.js';
import { TelegramNotion, workspaceKey } from './telegram-notion.js';
import { TelegramBot } from './telegram.js';
import { researchSettings, ResearchStore, runAutoBriefs } from './research.js';
import { profileLanguage, TelegramProfiles } from './telegram-profiles.js';
import { privacySubject, TelegramPrivacy } from './telegram-privacy.js';
import { assertTelegramWorkerSchema } from './telegram-schema.js';
import { starsBuyData } from './stars-command.js';
import { SupplierEmailStore } from './supplier-email-store.js';
import { formatPassEnd, starsCopy } from './stars-messages.js';
import { SubscriptionAccess } from './subscriptions.js';
import { configuredVoiceCalls } from './voice-calls.js';

const botAccount = requireEnv('TELEGRAM_ACCOUNT_ID');
const bot = new TelegramBot(requireEnv('TELEGRAM_BOT_TOKEN'));
const key = inboxKey();
const pool = databasePool();
const active = telegramActiveUsers();
const checkLog = new ReminderCheckLog();
const subscriptions = new SubscriptionAccess(pool, key, (identity) => active.has(identity.senderId));
const stars = telegramStarsSettings();
const renewalWindowDays = 3;
const notion = new TelegramNotion(undefined, configuredNotionOnboarding(pool, key),
  (request, beforeDispatch) => createNotionBudgetedFetch(pool, key, request, { beforeDispatch }));
const profiles = new TelegramProfiles(pool, key);
const oneOffReminders = new OneOffReminders(pool, key);
const callStore = new CallStore(pool, key);
const rsvpWatches = new RsvpStore(pool, key);
const voiceProvider = configuredVoiceCalls(voiceCallSettings());
const eventBookings = new EventBookingStore(pool, key);
const eventBookingReceipts = new EventBookingReceipts(pool, key, eventBookings);
const eventBookingIssueAlerts = new EventBookingIssueAlerts(pool, key, eventBookings);
const googleOnboarding = configuredGoogleOnboarding(pool, key);
const privacy = new TelegramPrivacy(pool, key);
// Bounded automatic supplier negotiation: nothing runs unless NEGOTIATION_AUTOSEND_ENABLED=true and Gmail sending is on.
const negotiationEnabled = negotiationAutosendEnabled();
const gmail = gmailSettings();
const negotiations = new NegotiationStore(pool, key);
const supplierEmails = new SupplierEmailStore(pool, key);
const eventBriefs = new EventSourcingStore(pool, key);
const negotiationModelKey = process.env.GEMINI_API_KEY?.trim();
const negotiationDrafter = negotiationEnabled && negotiationModelKey
  ? geminiNegotiationDrafter(negotiationModelKey, process.env.GEMINI_MODEL?.trim() || defaultGeminiModel, fetch) : undefined;
// Opt-in automatic meeting briefs (RESEARCH_ENABLED). Only notes and memory are read here; a web search is only offered, never run.
const researchEnabled = researchSettings().enabled;
const researchStore = new ResearchStore(pool);
// Reminders and briefs follow the account's channel: Telegram, or WhatsApp when WHATSAPP_CLOUD_ENABLED and chosen.
const whatsappCloud = whatsappCloudSettings();
const notifier = new ChannelNotifier(bot, whatsappCloud.enabled ? {
  accounts: new ChannelAccounts(pool, key, botAccount, undefined, channelAccountSettings()),
  sender: new WhatsAppCloudClient(whatsappCloud),
  binder: new WhatsAppButtonBinder(key),
  language: async (senderId) => profileLanguage(await profiles.get({ accountId: botAccount, senderId })),
} : undefined);
const groupSummarizer = configuredGroupSummarizer();
const groupDigest = configuredGroupDigest({ pool, key, token: requireEnv('TELEGRAM_BOT_TOKEN'), accountId: botAccount, bot,
  subscriptions, summarizer: groupSummarizer });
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
          await rsvpWatches.purge().catch(() => {
            loopErrors += 1;
            console.error('Invitation answer tracking cleanup failed');
          });
          await callStore.purge().catch(() => {
            loopErrors += 1;
            console.error('Reminder call retention cleanup failed');
          });
          if (researchEnabled) await researchStore.purge(new Date()).catch(() => {
            loopErrors += 1;
            console.error('Research prompt cleanup failed');
          });
          await negotiations.purge().catch(() => {
            loopErrors += 1;
            console.error('Supplier negotiation retention cleanup failed');
          });
          await subscriptions.purgeGuestDestinations().catch(() => {
            loopErrors += 1;
            console.error('Demo guest destination cleanup failed');
          });
          await groupDigest.store.purgeExpired(new Date()).catch(() => {
            loopErrors += 1;
            console.error('Group digest retention cleanup failed');
          });
          purgeAt = Date.now() + 60 * 60_000;
        }
        if (stars.enabled) {
          // One offer per paid period: the claim is stored against the period's end date.
          const due = await subscriptions.renewalCandidates('telegram', botAccount, new Date(), renewalWindowDays).catch(() => {
            loopErrors += 1;
            console.error('Renewal offers could not be checked');
            return [];
          });
          for (const { senderId, expiresAt } of due) {
            const user = { provider: 'telegram' as const, accountId: botAccount, senderId };
            // Stars live in Telegram; a WhatsApp-only account has no Telegram chat for the offer.
            if (isChannelAccountSender(senderId)) continue;
            try {
              if (!await subscriptions.claimRenewalOffer(user, expiresAt)) continue;
              try {
                const profile = await profiles.get(user);
                const copy = starsCopy(profile.language);
                await bot.sendText(senderId, copy.renewalOffer(formatPassEnd(expiresAt, profile.language, profile.timezone), stars.price),
                  [{ text: copy.renewButton(stars.price), data: starsBuyData }]);
              } catch (error) {
                await subscriptions.releaseRenewalOffer(user);
                throw error;
              }
            } catch {
              loopErrors += 1;
              console.error('A renewal offer could not be sent');
            }
          }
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
            await oneOffReminders.dispatch(subjectKey, destinationActive, async (message, buttons, links) => {
              await notifier.sendText(senderId, message, buttons, links);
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
            // Delivered reminders the user has not acknowledged: one phone call, or a chat message when no call is possible.
            await escalateUnacknowledged({
              subject: subjectKey, now: new Date(), canAct: destinationActive,
              timezone: profile.timezone ?? (await notion.settings(user).catch(() => null))?.timezone ?? 'Asia/Almaty',
              candidates: await oneOffReminders.escalationCandidates(subjectKey, new Date()),
              store: callStore, provider: voiceProvider,
              acknowledgementData: (id) => oneOffReminders.acknowledgementData(subjectKey, id),
              send: async (message, buttons) => { await notifier.sendText(senderId, message, buttons); },
            }).catch(() => {
              loopErrors += 1;
              console.error('Unacknowledged reminders could not be escalated for a user');
            });
            // Answers to Google invitations brAIn sent for this organizer: polled with backoff, one message per change.
            if (googleOnboarding) await pollRsvps({
              store: rsvpWatches, identity: user, language: profile.language ?? 'en', canSend: destinationActive,
              google: async () => await googleOnboarding.get(user, checkTaskAccess) ?? undefined,
              send: async (reply) => { await notifier.sendText(senderId, reply.text, reply.buttons); },
            }).catch(() => {
              loopErrors += 1;
              console.error('Invitation answers could not be checked for a user');
            });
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
            if (negotiationEnabled && gmail.sendEnabled && googleOnboarding) await runNegotiations({
              identity: user, enabled: negotiationEnabled, gmail, store: negotiations, emails: supplierEmails, briefs: eventBriefs,
              google: async () => await googleOnboarding.get(user, checkBookingAccess) ?? undefined, canAct: bookingAccess,
              language: profile.language, drafter: negotiationDrafter,
              notify: async (reply) => { await notifier.sendText(senderId, reply.text, reply.buttons); },
            }).catch(() => {
              loopErrors += 1;
              console.error('Supplier negotiations could not be checked for a user');
            });
            const manualErased = notion.manual.has(senderId) && await privacy.hasErased(user);
            const settings = manualErased ? null : await notion.settings(user);
            const reminderMinutes = profile.reminderMinutes === undefined ? settings?.reminderMinutes ?? null : profile.reminderMinutes;
            const briefingTime = profile.briefingTime === undefined ? settings?.briefingTime ?? null : profile.briefingTime;
            const briefMinutes = researchEnabled ? await researchStore.briefMinutes(subjectKey) : null;
            if (reminderMinutes === null && briefingTime === null && briefMinutes === null) continue;
            // A connection whose refresh token Google already rejected (Testing mode ends access after 7 days) is not asked again every pass.
            const googleExpired = (await googleOnboarding?.status(user))?.reconnectRequired === true;
            const google = googleExpired ? undefined : await googleOnboarding?.get(user, async () => {
              if (!await subscriptions.isActive(entitlement)) throw new ReminderSkipError('subscription-expired');
            }) ?? undefined;
            if (!settings && !google) {
              if (googleExpired) throw new ReminderSkipError('google-reconnect');
              continue;
            }
            const timezone = profile.timezone ?? settings?.timezone ?? 'Asia/Almaty';
            const workspace = new AssistantWorkspace({ notion: settings ? await notion.workspace(user, settings) : undefined, google,
              timezone, now: new Date().toISOString() });
            const identity = createHmac('sha256', key).update(JSON.stringify(['telegram-reminders', botAccount, senderId])).digest('hex');
            if (briefMinutes !== null) {
              await runAutoBriefs({
                store: researchStore, subject: subjectKey, workspace, minutes: briefMinutes, timezone, language: profileLanguage(profile) ?? 'en', now: new Date(),
                send: async (reply) => {
                  if (!await subscriptions.isActive(entitlement)) throw new ReminderSkipError('subscription-expired');
                  await notifier.sendText(senderId, reply.text, reply.buttons);
                },
              }).catch((error: unknown) => {
                if (error instanceof ReminderSkipError) return;
                loopErrors += 1;
                console.error('Meeting briefs could not be sent for a user');
              });
            }
            await runReminders({ pool, workspace, timezone, identity,
              subjectKey,
              reminderMinutes, briefingTime, language: profileLanguage(profile),
              send: async (message) => {
                if (!await subscriptions.isActive(entitlement)) throw new ReminderSkipError('subscription-expired');
                const nowErased = notion.manual.has(senderId) && await privacy.hasErased(user);
                if (manualErased !== nowErased) throw new ReminderSkipError('workspace-removed');
                const currentWorkspace = nowErased ? null : await notion.settings(user);
                const currentGoogle = await googleOnboarding?.get(user);
                const current = await profiles.get(user);
                if ((currentWorkspace ? workspaceKey(currentWorkspace.dataSourceIds) : undefined) !== (settings ? workspaceKey(settings.dataSourceIds) : undefined)
                  || currentGoogle?.binding !== google?.binding
                  || JSON.stringify(current) !== JSON.stringify(profile)) throw new ReminderSkipError('preferences-changed');
                await notifier.sendText(senderId, message);
              },
            });
          } catch (error) {
            const outcome = checkLog.report(senderId, error);
            if (outcome.counted) loopErrors += 1;
            if (outcome.line) (outcome.counted ? console.error : console.warn)(outcome.line);
          }
        }
        // Demo Day guests: only their one-off reminders, also after the window ended. No briefings, offers or anything else.
        const guestSenders = await subscriptions.guestSenders(botAccount).catch(() => {
          loopErrors += 1;
          console.error('Demo guest reminders could not be listed');
          return [] as string[];
        });
        for (const senderId of guestSenders) {
          if (stopper.signal.aborted) break;
          try {
            const user = { accountId: botAccount, senderId };
            const entitlement = { provider: 'telegram' as const, ...user };
            if (await subscriptions.isActive(entitlement)) continue; // a member's destination wins
            const subjectKey = privacySubject(key, 'telegram', botAccount, senderId);
            const destinationActive = () => subscriptions.guestDestinationActive(entitlement);
            const checkTaskAccess = async () => {
              if (!await destinationActive()) throw new Error('Reminder destination is inactive');
            };
            await oneOffReminders.dispatch(subjectKey, destinationActive, async (message, buttons, links) => {
              await notifier.sendText(senderId, message, buttons, links);
            }, undefined, async (source) => {
              const google = await googleOnboarding?.get(user, checkTaskAccess);
              const verified = await verifyTaskReminderSource(source, google ?? undefined);
              if (verified.status !== 'ready') return verified;
              const current = await googleOnboarding?.get(user);
              return current?.binding === source.binding ? verified : { status: 'stale' };
            }).catch(() => {
              loopErrors += 1;
              console.error('Demo guest reminders could not be checked for a user');
            });
          } catch {
            loopErrors += 1;
            console.error('Demo guest reminders could not be checked for a user');
          }
        }
        if (!stopper.signal.aborted) {
          const daily = await dispatchDailyDigests({
            store: groupDigest.store, ...(groupSummarizer ? { summarizer: groupSummarizer } : {}), now: new Date(),
            ownerAllowed: (ownerId) => subscriptions.isActive({ provider: 'telegram', accountId: botAccount, senderId: ownerId }),
            timezoneOf: async (ownerId) => (await profiles.get({ accountId: botAccount, senderId: ownerId })).timezone,
            sendPrivate: (ownerId, text) => bot.sendText(ownerId, text),
          }).catch(() => {
            console.error('Group digests could not be checked');
            return { sent: 0, failed: 1 };
          });
          loopErrors += daily.failed;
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
