import { setTimeout as delay } from 'node:timers/promises';
import { ActionJournal, workspaceEvent } from './action-journal.js';
import { formatActionHistory, isActionHistoryCommand } from './action-history.js';
import { BrainAgent, type AgentReply } from './agent.js';
import { agentMessages } from './agent-messages.js';
import { noteCommand, notePlanning, NoteRateLimitError } from './assistant-notes.js';
import { AssistantWorkspace, type NoteVault } from './assistant-workspace.js';
import { ClarificationStore } from './clarifications.js';
import { ConversationMemory } from './conversation-memory.js';
import { databasePool, inboxKey, modelRequestsPerMinute, requireEnv, telegramActiveUsers } from './config.js';
import { GeminiPlanner, GeminiPlannerError } from './gemini.js';
import { googleConnectionCommand, googleTaskListCommand, recordGoogleTaskListRead } from './google-commands.js';
import { configuredGoogleOnboarding } from './google-oauth.js';
import { Inbox, type AcceptedReplyKind, type InboxJob } from './inbox.js';
import { JobLease, JobLeaseLostError } from './job-lease.js';
import { NotionWorkspaceError } from './notion-mcp.js';
import { configuredNotionOnboarding } from './notion-oauth.js';
import { createNotionBudgetedFetch } from './notion-request-budget.js';
import { TelegramNotion, workspaceKey } from './telegram-notion.js';
import { telegramNotionCommand } from './telegram-notion-commands.js';
import { TelegramBot, TelegramBotApiError } from './telegram.js';
import { parseSettingsCommand, TelegramProfiles } from './telegram-profiles.js';
import { privacySubject, TelegramPrivacy } from './telegram-privacy.js';
import { assertTelegramWorkerSchema } from './telegram-schema.js';
import { UsageLedger } from './usage-ledger.js';
import { SubscriptionAccess, SubscriptionInactiveError } from './subscriptions.js';
import { SecondBrain } from './second-brain.js';
import { GeminiNoteWriter, NoteCaptureError } from './second-brain-gemini.js';

const pool = databasePool();
const key = inboxKey();
const inbox = new Inbox(pool, key);
const journal = new ActionJournal(pool, key);
const usageLedger = new UsageLedger(pool, key);
const modelLimit = modelRequestsPerMinute();
const clarifications = new ClarificationStore(pool, key);
const conversations = new ConversationMemory(pool, key);
const secondBrain = new SecondBrain(pool, key);
const plannerKey = process.env.GEMINI_API_KEY?.trim();
const model = process.env.GEMINI_MODEL?.trim() || undefined;
const fallbackModel = process.env.GEMINI_FALLBACK_MODEL?.trim() || undefined;
const agent = plannerKey ? new BrainAgent(new GeminiPlanner(plannerKey, model, fetch, fallbackModel),
  journal, Date.now, clarifications, conversations) : null;
const noteWriter = plannerKey ? new GeminiNoteWriter(plannerKey, model, fetch, fallbackModel) : null;
const telegram = new TelegramBot(requireEnv('TELEGRAM_BOT_TOKEN'));
const telegramAccount = requireEnv('TELEGRAM_ACCOUNT_ID');
const activeUsers = telegramActiveUsers();
const subscriptions = new SubscriptionAccess(pool, key, (identity) => activeUsers.has(identity.senderId));
const onboarding = configuredNotionOnboarding(pool, key);
const googleOnboarding = configuredGoogleOnboarding(pool, key);
const notion = new TelegramNotion(undefined, onboarding, (request, beforeDispatch) =>
  createNotionBudgetedFetch(pool, key, request, { beforeDispatch }));
const profiles = new TelegramProfiles(pool, key);
const privacy = new TelegramPrivacy(pool, key);
let stopping = false;
let purgeAt = 0;

const stop = () => { stopping = true; };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

type TelegramReply = AgentReply & { measuredAs?: AcceptedReplyKind };
const retryScheduled = Symbol('retry scheduled');

async function replyFor({ event, id, leaseId }: InboxJob, lease: JobLease): Promise<TelegramReply | typeof retryScheduled | null> {
  const text = event.input.kind === 'text' && event.provenance === 'direct' ? event.input.text.trim() : '';
  const isStart = /^\/start(?:@[\w_]+)?(?:\s|$)/u.test(text);
  const identity = { accountId: telegramAccount, senderId: event.senderId };
  const entitlement = { provider: 'telegram' as const, ...identity };
  const isActive = () => subscriptions.isActive(entitlement);
  if (/^\/whoami(?:@[\w_]+)?$/u.test(text)) {
    return { text: `Your Telegram sender ID is ${event.senderId}.` };
  }
  if (/^\/export(?:@[\w_]+)?$/u.test(text)) {
    return { text: 'Open your brAIn page in Notion. Choose ••• → Export → Markdown & CSV and include subpages.\nhttps://www.notion.com/help/export-your-content' };
  }
  const erasedAt = await privacy.erasedAt(identity);
  if (erasedAt && Date.parse(event.receivedAt) <= erasedAt.getTime()) return null;
  if (/^\/delete-my-data(?:@[\w_]+)?$/u.test(text)) {
    await lease.check();
    const pending = await privacy.begin(event);
    return { text: pending.text, buttons: [{ text: 'Delete brAIn data', data: pending.data }] };
  }
  if (event.input.kind === 'decision' && event.input.data.startsWith('erase:')) {
    await lease.check();
    const erased = await privacy.erase(event, event.input.data, id);
    if (erased) {
      await notion.drop(identity);
      return { text: 'Your brAIn data was removed. Your Notion pages and Google records stay in those services. You can revoke the brAIn grants in each account’s settings.' };
    }
    return { text: 'That confirmation is no longer available. Send /delete-my-data to start again.' };
  }
  if (/^\/disconnect(?:@[\w_]+)?$/u.test(text)) {
    if (notion.manual.has(event.senderId)) return { text: 'Ask the owner to remove your manually configured Notion connection.' };
    await lease.check();
    const disconnected = await onboarding?.disconnect(identity);
    await notion.drop(identity);
    return { text: disconnected ? 'Notion disconnected. Your pages stay in Notion.' : 'There is no active Notion connection.' };
  }
  if (!await isActive()) {
    const notice = agentMessages().inactive;
    return { text: isStart ? `${notice}\nTo request access, send /whoami and share the returned sender ID with the pilot owner.` : notice };
  }
  const manualNotionErased = Boolean(notion.manual.has(event.senderId) && erasedAt);
  if (manualNotionErased && /^\/connect(?:@[\w_]+)?(?:\s|$)/u.test(text)) {
    return { text: 'Your brAIn data was removed. Ask the owner to remove the previous manual connection before reconnecting Notion.' };
  }
  if (event.input.kind === 'decision' && event.input.data.startsWith('np:')) {
    const messages = agentMessages((await profiles.get(identity)).language);
    if (event.provenance !== 'direct') return { text: messages.buttonExpired };
    if (!await isActive()) return { text: messages.inactive };
    await lease.check();
    const confirmed = await profiles.confirmNotification(identity, event.chatId, event.input.data.slice(3), event.eventId);
    return { text: confirmed ? messages.notificationSaved : messages.buttonExpired };
  }
  const googleReply = await googleConnectionCommand(event, {
    onboarding: googleOnboarding,
    isActive,
    checkLease: () => lease.check(),
  });
  if (googleReply) return googleReply;
  const notionReply = await telegramNotionCommand(event, {
    accountId: telegramAccount, onboarding,
    manuallyLinked: (senderId) => notion.manual.has(senderId), manualSources: () => notion.manualSources(),
    isActive: (owner) => subscriptions.isActive({ provider: 'telegram', ...owner }),
    checkLease: () => lease.check(),
    connected: async (owner) => {
      await subscriptions.restoreDestination({ provider: 'telegram', ...owner });
      await notion.drop(owner);
      return (await profiles.get(owner)).timezone;
    },
  });
  if (notionReply) return notionReply;
  const settingsCommand = parseSettingsCommand(text);
  if (settingsCommand?.kind === 'invalid') return { text: settingsCommand.usage };
  if (settingsCommand?.kind === 'set') {
    await lease.check();
    await profiles.update(identity, settingsCommand.changes);
    return { text: settingsCommand.acknowledgement };
  }
  const checkAccess = async () => {
    await lease.check();
    if (!await isActive()) throw new SubscriptionInactiveError();
  };
  const google = await googleOnboarding?.get(identity, checkAccess) ?? undefined;
  const subject = privacySubject(key, 'telegram', telegramAccount, event.senderId);
  const notionSettings = () => manualNotionErased ? null : notion.settings(identity);
  const taskReply = await googleTaskListCommand(event, google);
  if (taskReply) {
    const settings = await notionSettings();
    await checkAccess();
    await recordGoogleTaskListRead(conversations, event, subject, settings ? workspaceKey(settings.dataSourceIds) : 'personal');
    return taskReply;
  }
  const allowModel = async () => {
    await checkAccess();
    return usageLedger.allowAttempt(event, modelLimit);
  };
  const reportUsage = (usage: Parameters<UsageLedger['record']>[1]) =>
    usageLedger.record(event, usage).catch(() => console.error('Model usage recording failed'));
  const vault: NoteVault = { store: secondBrain, subject };
  const noteReply = await noteCommand(event, { store: secondBrain, vault, google, checkLease: checkAccess,
    writer: noteWriter, allowModel, reportUsage });
  if (noteReply) return noteReply;
  const settings = await notionSettings();
  const profile = await profiles.get(identity);
  if (settingsCommand?.kind === 'show') {
    const reminder = profile.reminderMinutes === undefined ? settings?.reminderMinutes : profile.reminderMinutes;
    const briefing = profile.briefingTime === undefined ? settings?.briefingTime : profile.briefingTime;
    return { text: [`Google: ${google ? 'connected' : 'unconnected'}`, `Notion: ${settings ? 'connected' : 'unconnected'}`,
      `Note style: ${await secondBrain.style(subject)}`, `Time zone: ${profile.timezone ?? settings?.timezone ?? 'Asia/Almaty'}`,
      `Language: ${profile.language ?? 'en'}`, `Reminder: ${reminder == null ? 'off' : `${reminder} min`}`, `Briefing: ${briefing ?? 'off'}`,
      '/google · /connect · /note-style · /timezone Asia/Almaty · /language en · /reminder 15 · /briefing 08:30'].join('\n') };
  }
  const binding = settings ? workspaceKey(settings.dataSourceIds) : 'personal';
  if (isActionHistoryCommand(event)) return { text: formatActionHistory(await journal.recent(workspaceEvent(event, binding))) };
  if (isStart || /^\/help(?:@[\w_]+)?$/u.test(text)) {
    return { text: [
      'Напиши или надиктуй встречу, задачу или заметку. Для встречи укажи дату и время.',
      'Заметки: /note <текст> · /notes · /note-style · /note-rewrite',
      google ? 'Google подключён. Встречи идут в Calendar, задачи в Tasks (/tasks), копии заметок в Docs.'
        : 'Подключить Google: /google. Подключить Notion: /connect.',
    ].join('\n') };
  }
  if (!agent) return { text: 'Gemini setup is pending. Ask the owner to configure the model for this bot.' };
  const timezone = profile.timezone ?? settings?.timezone ?? 'Asia/Almaty';
  const messages = agentMessages(profile.language);
  const notionWorkspace = settings ? await notion.workspace(identity, settings, checkAccess) : undefined;
  const workspace = new AssistantWorkspace({ notion: notionWorkspace, google, vault, timezone, now: event.receivedAt,
    googleAiGrounding: process.env.GOOGLE_WORKSPACE_AI_GROUNDING === 'true' });
  try {
    const reply = await agent.respond(event, {
      workspace, timezone, workspaceKey: binding,
      isActive,
      checkLease: () => lease.check(),
      subjectKey: subject,
      supportsPeople: Boolean(settings?.dataSourceIds.person),
      linkPeople: !google,
      privateReplies: Boolean(google),
      language: profile.language,
      allowModel,
      reportUsage,
      ...notePlanning(event, { store: secondBrain, subject, writer: noteWriter, workspace, allowModel, reportUsage }),
      proposeNotification: async (preference) => {
        await lease.check();
        const token = await profiles.proposeNotification(identity, event.chatId, preference);
        return { text: messages.notificationPreview(preference, timezone), buttons: [{ text: messages.confirmButton, data: `np:${token}` }] };
      },
    }, async (id) => {
      if (!await isActive()) throw new SubscriptionInactiveError();
      await lease.check();
      return telegram.downloadVoice(id);
    });
    const measuredAs = event.input.kind === 'decision' ? 'confirmation' : event.input.kind === 'voice' ? 'agent-voice' : 'agent-text';
    return { ...reply, measuredAs };
  } catch (error) {
    lease.assertOwned();
    if (error instanceof NoteRateLimitError) return { text: messages.rateLimited };
    if (error instanceof NoteCaptureError) return { text: 'Не удалось разобрать заметку. Попробуй короче или отправь /note и её текст.' };
    if (error instanceof SubscriptionInactiveError) return { text: 'Your brAIn access is inactive.' };
    if (event.input.kind === 'voice' && error instanceof TelegramBotApiError && [400, 413, 415, 422].includes(error.status ?? 0)) {
      return { text: 'I couldn’t read that voice note. Send a shorter voice note or type the request.' };
    }
    if (error instanceof GeminiPlannerError && (!error.status || error.status < 500) && error.status !== 429) {
      console.warn('Gemini request could not be interpreted:', error.message);
      return event.input.kind === 'voice' ? { text: 'Не удалось разобрать голосовое. Попробуй чуть короче или напиши текстом.' }
        : { text: 'I couldn’t interpret that request. Try a shorter message.' };
    }
    if (error instanceof GeminiPlannerError || (error instanceof TelegramBotApiError
      && (error.status === undefined || error.status === 429 || error.status >= 500))) {
      // These errors can only come from planning or fetching voice inside agent.respond.
      await lease.check();
      if (await inbox.retry(id, leaseId, error.retryAfterSeconds, { keepLeaseIfExhausted: true })) return retryScheduled;
      return { text: await isActive() ? messages.inputUnavailable : messages.inactive, measuredAs: 'input-provider-error' };
    }
    if (error instanceof NotionWorkspaceError && error.code === 'rejected') {
      return { text: google ? 'Не удалось прочитать записи. Проверь подключение через /settings.'
        : 'I couldn’t read the Notion data. Check the connected data sources or ask the workspace owner.' };
    }
    throw error;
  } finally {
    await notionWorkspace?.close();
  }
}

async function processJob(job: InboxJob): Promise<void> {
  const { id, leaseId, event } = job;
  const lease = new JobLease(() => inbox.renew(id, leaseId));
  let terminalInputFailure = false;
  const heartbeat = setInterval(() => {
    void lease.check().catch(() => clearInterval(heartbeat));
  }, 20_000);
  heartbeat.unref();
  try {
    if (event.input.kind === 'decision') {
      await lease.check();
      await telegram.answerCallback(event.input.callbackId).catch(() => undefined);
    }
    const reply = await lease.run(() => replyFor(job, lease));
    if (reply === retryScheduled) return;
    if (!reply) {
      await lease.check();
      await inbox.complete(id, leaseId);
      return;
    }
    terminalInputFailure = reply.measuredAs === 'input-provider-error';
    await lease.check();
    await telegram.sendText(event.chatId, reply.text, reply.buttons);
    if (event.input.kind === 'text' && event.provenance === 'direct' && /^\/whoami(?:@[\w_]+)?$/u.test(event.input.text.trim())) {
      console.log('Telegram accepted a sender-ID reply');
    }
    await lease.check();
    const kind = reply.measuredAs ?? 'setup';
    await inbox.completeWithReply(id, leaseId, kind, kind === 'agent-text' || kind === 'agent-voice' ? event.receivedAt : undefined);
  } catch (error) {
    if (error instanceof JobLeaseLostError) return;
    try {
      await lease.check();
    } catch (leaseError) {
      if (leaseError instanceof JobLeaseLostError) return;
      throw leaseError;
    }
    if (terminalInputFailure || (error instanceof TelegramBotApiError && (error.status === 400 || error.status === 403))) {
      await inbox.complete(id, leaseId);
    } else {
      const retryAfter = error instanceof TelegramBotApiError || error instanceof GeminiPlannerError || error instanceof NotionWorkspaceError
        ? error.retryAfterSeconds : undefined;
      await inbox.retry(id, leaseId, retryAfter);
    }
  } finally {
    clearInterval(heartbeat);
  }
}

try {
  await assertTelegramWorkerSchema(pool);
  console.log('Telegram worker listening for jobs');
  while (!stopping) {
    try {
      if (Date.now() >= purgeAt) {
        await inbox.purge();
        await journal.purge();
        await usageLedger.purge();
        await onboarding?.purge();
        await googleOnboarding?.purge();
        await clarifications.purge();
        await conversations.purge();
        await privacy.purge();
        await profiles.purgeNotificationProposals();
        purgeAt = Date.now() + 60_000;
      }
      const job = await inbox.claim({ provider: 'telegram', accountId: telegramAccount });
      if (!job) {
        await delay(500);
        continue;
      }

      await processJob(job);
    } catch {
      console.error('Inbox worker iteration failed');
      await delay(1_000);
    }
  }
} finally {
  await notion.close();
  await pool.end();
}
