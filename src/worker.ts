import { setTimeout as delay } from 'node:timers/promises';
import { ActionJournal, workspaceEvent } from './action-journal.js';
import { formatActionHistory, isActionHistoryCommand } from './action-history.js';
import { BrainAgent, type AgentReply } from './agent.js';
import { agentMessages, guestReply } from './agent-messages.js';
import { noteCommand, noteLinksCommand, notePlanning, NoteRateLimitError } from './assistant-notes.js';
import { AssistantWorkspace, type NoteVault } from './assistant-workspace.js';
import { calendarAvailabilityIntent } from './calendar-availability-intent.js';
import { ClarificationStore } from './clarifications.js';
import { ConversationMemory } from './conversation-memory.js';
import { databasePool, inboxKey, modelRequestsPerMinute, requireEnv, telegramActiveUsers } from './config.js';
import { eventBookingCommand } from './event-booking.js';
import { eventBookingCancellationCommand } from './event-booking-cancellation.js';
import { eventBookingExecutionCommand } from './event-booking-execution.js';
import { EventBookingReceipts } from './event-booking-receipt.js';
import { eventBookingRescheduleCommand } from './event-booking-reschedule.js';
import { EventBookingStore } from './event-booking-store.js';
import { eventProviderListingCommand } from './event-provider-listing-command.js';
import { EventProviderListings } from './event-provider-listings.js';
import { eventQuoteCommand } from './event-quote.js';
import { eventSourcingCommand } from './event-sourcing.js';
import { EventSourcingStore } from './event-sourcing-store.js';
import { eventStatusCommand } from './event-status.js';
import { eventSupplierCommand } from './event-supplier.js';
import { EventSupplierStore } from './event-supplier-store.js';
import { expoRehearsalCommand } from './expo-rehearsal.js';
import { GeminiPlanner, GeminiPlannerError } from './gemini.js';
import { googleConnectionCommand, googleTaskListCommand, recordGoogleTaskListRead } from './google-commands.js';
import { configuredGoogleOnboarding } from './google-oauth.js';
import { justChangedGoogleTask, recentTaskList } from './google-task-context.js';
import { Inbox, type AcceptedReplyKind, type InboxJob } from './inbox.js';
import { JobLease, JobLeaseLostError } from './job-lease.js';
import { reserveGroupMeeting } from './group-meeting-calendar.js';
import { groupMeetingChangeCommand } from './group-meeting-changes.js';
import { groupMeetingCommand } from './group-meeting-command.js';
import { groupMeetingInvitationCommand } from './group-meeting-invitations.js';
import { GroupMeetingStore } from './group-meeting-store.js';
import { meetingCoordinationCommand } from './meeting-coordination.js';
import { MeetingCoordinationStore } from './meeting-coordination-store.js';
import { noteExportCommand } from './note-export-command.js';
import { noteForgetCommand } from './note-forget.js';
import { GitHubNotesClient, GitHubNotesError } from './note-github-api.js';
import { noteGitHubCommand } from './note-github-command.js';
import { configuredGitHubNotePublishing, type GitHubNotePublishing } from './note-github-config.js';
import { GitHubNoteFiles } from './note-github-files.js';
import { GitHubNoteGrants } from './note-github-grants.js';
import { NotionPublicationError } from './note-notion-api.js';
import { noteNotionCommand } from './note-notion-command.js';
import { NotionPublicationStore } from './note-notion-store.js';
import { noteRecallFallback } from './note-recall-fallback.js';
import { completeNoteWorkPlan, noteWorkEntries, noteWorkFieldNames, noteWorkPromptText, noteWorkUsage, parseNoteWork,
  type NoteWorkFields, type NoteWorkPrompt } from './note-work-command.js';
import { noteWorkReminderCommand, noteWorkScope } from './note-work-reminder.js';
import { PilotEnrollmentStore } from './pilot-enrollment.js';
import { pilotOnboardingCommand } from './pilot-onboarding.js';
import { NotionWorkspaceError } from './notion-mcp.js';
import { configuredNotionOnboarding } from './notion-oauth.js';
import { createNotionBudgetedFetch } from './notion-request-budget.js';
import { formatReminderSchedule, OneOffReminders, oneOffReminderCommand } from './one-off-reminders.js';
import { PilotHeartbeat } from './pilot-health.js';
import { acquirePrivacyRuntime, PrivacyRestoreGateError } from './privacy-restore-gate.js';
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
import { taskDeadlineReminderCommand } from './task-deadline-reminder.js';
import { TaskQueryUnavailableError } from './task-reference.js';

const pool = databasePool();
const key = inboxKey();
const inbox = new Inbox(pool, key);
const journal = new ActionJournal(pool, key);
const usageLedger = new UsageLedger(pool, key);
const modelLimit = modelRequestsPerMinute();
const clarifications = new ClarificationStore(pool, key);
const conversations = new ConversationMemory(pool, key);
const secondBrain = new SecondBrain(pool, key);
const githubNoteFiles = new GitHubNoteFiles(key);
const githubNoteGrants = new GitHubNoteGrants(pool, key);
let githubNotePublishing: GitHubNotePublishing | null = null;
try { githubNotePublishing = configuredGitHubNotePublishing(); }
catch { console.warn('GitHub note publishing is unavailable because its configuration is invalid.'); }
const notionPublications = new NotionPublicationStore(pool, key);
const oneOffReminders = new OneOffReminders(pool, key);
const meetingCoordination = new MeetingCoordinationStore(pool, key);
const groupMeetings = new GroupMeetingStore(pool, key);
const eventSourcing = new EventSourcingStore(pool, key);
const eventSuppliers = new EventSupplierStore(pool, key);
const eventBookings = new EventBookingStore(pool, key);
const eventBookingReceipts = new EventBookingReceipts(pool, key, eventBookings);
const plannerKey = process.env.GEMINI_API_KEY?.trim();
const model = process.env.GEMINI_MODEL?.trim() || undefined;
const fallbackModel = process.env.GEMINI_FALLBACK_MODEL?.trim() || undefined;
const planner = plannerKey ? new GeminiPlanner(plannerKey, model, fetch, fallbackModel) : null;
const agent = planner ? new BrainAgent(planner, journal, Date.now, clarifications, conversations) : null;
const noteWorkAgent = new BrainAgent({ plan: async () => { throw new Error('Note work requires a structured request'); } }, journal);
const noteWriter = plannerKey ? new GeminiNoteWriter(plannerKey, model, fetch, fallbackModel) : null;
const telegram = new TelegramBot(requireEnv('TELEGRAM_BOT_TOKEN'));
const telegramAccount = requireEnv('TELEGRAM_ACCOUNT_ID');
const pilotHeartbeat = new PilotHeartbeat(pool, telegramAccount, 'worker');
const activeUsers = telegramActiveUsers();
const eventProviderListings = new EventProviderListings(pool, key, activeUsers);
const subscriptions = new SubscriptionAccess(pool, key, (identity) => activeUsers.has(identity.senderId));
const pilotEnrollment = new PilotEnrollmentStore(pool, key, subscriptions);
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

type NoteExportReply = NonNullable<Awaited<ReturnType<typeof noteExportCommand>>>;
type TelegramReply = AgentReply & Pick<NoteExportReply, 'document' | 'beforeDocumentSend'>
  & { measuredAs?: AcceptedReplyKind; afterAccepted?: () => Promise<void> };
const retryScheduled = Symbol('retry scheduled');

async function replyFor({ event, id, leaseId }: InboxJob, lease: JobLease): Promise<TelegramReply | typeof retryScheduled | null> {
  const text = event.input.kind === 'text' && event.provenance === 'direct' ? event.input.text.trim() : '';
  const naturalNoteWork = event.noteWorkPromptMessageId !== undefined && !text.startsWith('/');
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
  const subject = privacySubject(key, 'telegram', telegramAccount, event.senderId);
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
      return { text: 'Your brAIn data was removed. Published Notion, Google and GitHub copies remain in those services. You can revoke the brAIn grants in each account’s settings.' };
    }
    return { text: 'That confirmation is no longer available. Send /delete-my-data to start again.' };
  }
  const verifyJob = async (client: Pick<typeof pool, 'query'>) => {
    const result = await client.query(`
      SELECT id FROM ingress_inbox WHERE id = $1 AND lease_id = $2
        AND sealed_event IS NOT NULL AND lease_until > statement_timestamp() FOR UPDATE
    `, [id, leaseId]);
    if (result.rowCount !== 1) throw new JobLeaseLostError();
  };
  const forgetNote = await noteForgetCommand(event, {
    subject, store: secondBrain, checkLease: () => lease.check(), verifyJob,
    scrub: async (client, note, matchesOperation) => {
      const sources = await journal.scrubSavedNote(client, subject, note.id, matchesOperation);
      await conversations.scrubSavedNote(client, subject, note);
      await clarifications.scrubNoteWorkPrompts(client, subject, note.id);
      return sources;
    },
  });
  if (forgetNote) return forgetNote;
  const pilotReply = await pilotOnboardingCommand(event, { store: pilotEnrollment, checkLease: () => lease.check(), verifyJob });
  if (pilotReply) return pilotReply;
  const captureSourceKey = journal.captureSourceKey(event);
  if (event.provenance === 'direct' && event.input.kind !== 'decision'
    && await secondBrain.forgottenCapture(subject, captureSourceKey, event.receivedAt)) return null;
  const checkAccess = async () => {
    await lease.check();
    if (!await isActive()) throw new SubscriptionInactiveError();
  };
  const verifyActiveJob = async (client: Pick<typeof pool, 'query'>) => {
    const { rows: [access] } = await client.query<{ active: boolean }>(`
      SELECT active FROM subscription_access WHERE subject_key = $1 AND provider = 'telegram' AND account_id = $2 FOR SHARE
    `, [subject, telegramAccount]);
    if (!(access?.active ?? activeUsers.has(event.senderId))) throw new SubscriptionInactiveError();
    await verifyJob(client);
  };
  const providerListingReply = await eventProviderListingCommand(event, {
    store: eventProviderListings, checkLease: () => lease.check(), isActive,
    language: async () => (await profiles.get(identity)).language,
    verifyJob, verifyActiveJob,
  }).catch((error: unknown) => {
    if (error instanceof SubscriptionInactiveError) return { text: agentMessages(event.languageHint).inactive };
    throw error;
  });
  if (providerListingReply) return providerListingReply;
  const githubSettings = githubNotePublishing;
  const githubDestination = githubSettings?.destination(identity.accountId, identity.senderId) ?? null;
  const githubReply = await noteGitHubCommand(event, {
    subject, destination: githubDestination, store: secondBrain, renderer: githubNoteFiles, checkAccess,
    grants: githubNoteGrants.forOwner(subject, githubSettings?.appId, githubDestination, event.receivedAt, verifyActiveJob, verifyJob),
    createClient: (beforeDispatch) => {
      if (!githubSettings || !githubDestination) throw new GitHubNotesError('denied');
      return new GitHubNotesClient({ appId: githubSettings.appId, privateKey: githubSettings.privateKey,
        destination: githubDestination, beforeDispatch });
    },
  }).catch((error: unknown) => {
    if (error instanceof SubscriptionInactiveError) return { text: agentMessages().inactive };
    throw error;
  });
  if (githubReply) return githubReply;
  if (event.provenance === 'forwarded' && event.input.kind === 'text' && /^\/slot-email(?:@\w+)?(?=\s|$)/iu.test(event.input.text.trim())) {
    return { text: 'The participant can share their own address from the private chat where they chose a time.' };
  }
  const coordinationOptions = {
    checkLease: () => lease.check(), isActive,
    botUsername: process.env.TELEGRAM_BOT_USERNAME?.trim(),
    guestLanguage: async () => (await profiles.get(identity)).language,
    settings: async () => {
      const profile = await profiles.get(identity);
      const legacy = profile.timezone || (notion.manual.has(event.senderId) && erasedAt) ? null : await notion.settings(identity);
      return { language: profile.language, timezone: profile.timezone ?? legacy?.timezone ?? 'Asia/Almaty' };
    },
    google: async (beforeWrite?: () => Promise<void>) => await googleOnboarding?.get(identity, async () => {
      await checkAccess();
      await beforeWrite?.();
    }) ?? undefined,
  };
  const coordinate = (input: InboxJob['event']) => meetingCoordinationCommand(input, {
    ...coordinationOptions, store: meetingCoordination,
  }).catch((error: unknown) => {
    if (error instanceof SubscriptionInactiveError) return { text: agentMessages().inactive };
    throw error;
  });
  const coordinateGroup = (input: InboxJob['event'], voiceTranscript?: string) => groupMeetingCommand({ ...input, subjectKey: subject }, {
    ...coordinationOptions, store: groupMeetings, voiceTranscript,
    guestCountPrompts: clarifications, checkPromptAccess: checkAccess,
    reserve: (organizer, proposal, approval, receivedAt) => reserveGroupMeeting(organizer, proposal, approval, receivedAt,
      { ...coordinationOptions, store: groupMeetings }),
  }).catch((error: unknown) => {
    if (error instanceof SubscriptionInactiveError) return { text: agentMessages(event.languageHint).inactive };
    throw error;
  });
  const groupReply = naturalNoteWork ? null : await coordinateGroup(event);
  if (groupReply) return groupReply;
  const coordinationReply = naturalNoteWork ? null : await coordinate(event);
  if (coordinationReply) return coordinationReply;
  const groupInvitation = naturalNoteWork ? null : await groupMeetingInvitationCommand(event, {
    ...coordinationOptions, store: groupMeetings,
  }).catch((error: unknown) => {
    if (error instanceof SubscriptionInactiveError) return { text: agentMessages(event.languageHint).inactive };
    throw error;
  });
  if (groupInvitation) return groupInvitation;
  const groupChange = naturalNoteWork ? null : await groupMeetingChangeCommand(event, {
    ...coordinationOptions, store: groupMeetings,
  }).catch((error: unknown) => {
    if (error instanceof SubscriptionInactiveError) return { text: agentMessages(event.languageHint).inactive };
    throw error;
  });
  if (groupChange) return groupChange;
  if (event.provenance === 'forwarded' && event.input.kind === 'text'
    && /^\/(?:event-bind|supplier-view|supplier-reply|supplier-stop)(?:@\w+)?(?=\s|$)/iu.test(event.input.text.trim())) {
    return { text: 'Use the supplier command in your own private chat with the bot.' };
  }
  if (event.provenance === 'forwarded' && event.input.kind === 'text'
    && /^\/(?:event-issue-alerts|event-resolve|(?:event|supplier)-issue(?:s|-view)?)(?:@\w+)?(?=\s|$)/iu.test(event.input.text.trim())) {
    return { text: 'Send the booking issue command from your own private chat with the bot.' };
  }
  const sourcingSettings = async () => {
    const profile = await profiles.get(identity);
    return { language: profile.language, timezone: profile.timezone ?? 'Asia/Almaty' };
  };
  const activeBookingOwner = (owner: { accountId: string; senderId: string }) =>
    subscriptions.isActive({ provider: 'telegram', ...owner });
  const bookingGoogle = async (owner: { accountId: string; senderId: string }) => await googleOnboarding?.get(owner, async () => {
    await lease.check();
    if (!await activeBookingOwner(owner)) throw new SubscriptionInactiveError();
  }) ?? undefined;
  const cancellationReply = await eventBookingCancellationCommand(event, {
    store: eventBookings, checkLease: () => lease.check(), isActive: activeBookingOwner, google: bookingGoogle,
  });
  if (cancellationReply) return cancellationReply;
  const rescheduleReply = await eventBookingRescheduleCommand(event, {
    store: eventBookings, checkLease: () => lease.check(), isActive: activeBookingOwner, google: bookingGoogle,
  });
  if (rescheduleReply) return rescheduleReply;
  const executionReply = await eventBookingExecutionCommand(event, {
    store: eventBookings, checkLease: () => lease.check(), isActive: activeBookingOwner,
  });
  if (executionReply) return executionReply;
  const bookingReply = await eventBookingCommand(event, {
    store: eventBookings, suppliers: eventSuppliers, briefs: eventSourcing, checkLease: () => lease.check(),
    approvalKey: key,
    isActive: activeBookingOwner, settings: sourcingSettings,
    google: bookingGoogle,
    send: (chatId, message, buttons) => telegram.sendTextWithReceipt(chatId, message, buttons),
    ownerReceiptStatus: (owner, bookingId) => eventBookingReceipts.status(owner, bookingId),
    notifyOwner: async (owner, bookingId) => {
      const profile = await profiles.get(owner);
      await eventBookingReceipts.dispatch(owner, {
        canSend: async () => {
          await lease.check();
          return activeBookingOwner(owner);
        },
        send: (chatId, message) => telegram.sendTextWithReceipt(chatId, message), language: profile.language,
      }, bookingId);
    },
  });
  if (bookingReply) return bookingReply;
  const supplierReply = await eventSupplierCommand(event, {
    store: eventSuppliers, briefs: eventSourcing, isActive, checkLease: () => lease.check(), settings: sourcingSettings,
    botUsername: process.env.TELEGRAM_BOT_USERNAME?.trim(), send: (chatId, message) => telegram.sendTextWithReceipt(chatId, message),
  });
  if (supplierReply) return supplierReply;
  if (/^\/disconnect(?:@[\w_]+)?$/u.test(text)) {
    if (notion.manual.has(event.senderId)) return { text: 'Ask the owner to remove your manually configured Notion connection.' };
    await lease.check();
    const disconnected = await onboarding?.disconnect(identity);
    await notion.drop(identity);
    return { text: disconnected ? 'Notion disconnected. Your pages stay in Notion.' : 'There is no active Notion connection.' };
  }
  if (!await isActive()) {
    // Telegram events reach this point only from private chats, so the code is shown only to its owner.
    return { text: guestReply(event.languageHint, event.senderId, isStart) };
  }
  const exportReply = await noteExportCommand(event, { subject, store: secondBrain, checkAccess }).catch((error: unknown) => {
    if (error instanceof SubscriptionInactiveError) return { text: agentMessages().inactive };
    throw error;
  });
  if (exportReply) return exportReply;
  const manualNotionErased = Boolean(notion.manual.has(event.senderId) && erasedAt);
  const publishReply = await noteNotionCommand(event, {
    subject, store: secondBrain, publication: notionPublications, checkAccess, verifyJob: verifyActiveJob,
    connect: async (beforeDispatch) => manualNotionErased ? null : notion.notePublisher(identity, async () => {
      await beforeDispatch();
      if (notion.manual.has(event.senderId) && await privacy.erasedAt(identity)) throw new NotionPublicationError('definite');
    }),
  }).catch((error: unknown) => {
    if (error instanceof SubscriptionInactiveError) return { text: agentMessages().inactive };
    throw error;
  });
  if (publishReply) return publishReply;
  const noteLinksReply = await noteLinksCommand(event, {
    subject, store: secondBrain, checkAccess, verifyJob: verifyActiveJob,
  }).catch((error: unknown) => {
    if (error instanceof SubscriptionInactiveError) return { text: agentMessages().inactive };
    throw error;
  });
  if (noteLinksReply) return noteLinksReply;
  if (event.provenance === 'forwarded' && event.input.kind === 'text' && /^\/event-(?:brief|edit|link|quote(?:-reply)?)(?:@\w+)?(?=\s|$)/iu.test(event.input.text.trim())) {
    return { text: 'Send the event command directly in this private chat. To attach a forwarded quote, reply to that message with /event-quote and its terms.' };
  }
  const sourcingOptions = {
    store: eventSourcing, suppliers: eventSuppliers, isActive, checkLease: () => lease.check(), settings: sourcingSettings,
  };
  const sourcingReply = await eventStatusCommand(event, { ...sourcingOptions, bookings: eventBookings, approvalKey: key })
    ?? await eventSourcingCommand(event, { ...sourcingOptions, listings: (input) => eventProviderListings.search(telegramAccount, input) })
    ?? await eventQuoteCommand(event, { ...sourcingOptions, approvalKey: key });
  if (sourcingReply) return sourcingReply;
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
  const notionSettings = () => manualNotionErased ? null : notion.settings(identity);
  const noteWork = parseNoteWork(event);
  if (noteWork?.kind === 'invalid') return { text: noteWorkUsage() };
  const reminderOptions = {
    subject, store: oneOffReminders, checkAccess,
    verifyAcknowledgement: verifyActiveJob,
    settings: async () => {
      const profile = await profiles.get(identity);
      return { language: profile.language, timezone: profile.timezone ?? (await notionSettings())?.timezone ?? 'Asia/Almaty' };
    },
    restoreDestination: (db: Pick<typeof pool, 'query'>) => subscriptions.restoreDestination(entitlement, db),
  };
  const expoReply = await expoRehearsalCommand(event, {
    checkAccess,
    settings: reminderOptions.settings,
    google: async () => {
      const redirect = process.env.GOOGLE_OAUTH_REDIRECT_URI?.trim();
      if (!googleOnboarding || !redirect) return 'unconfigured';
      if (await googleOnboarding.get(identity)) return 'bound';
      const { hostname } = new URL(redirect);
      return ['localhost', '127.0.0.1', '[::1]'].includes(hostname) ? 'loopback' : 'public-https';
    },
    note: (noteId) => secondBrain.get(subject, noteId),
  }).catch((error: unknown) => {
    if (error instanceof SubscriptionInactiveError) return { text: agentMessages(event.languageHint).inactive };
    throw error;
  });
  if (expoReply) return expoReply;
  const allowModel = async () => {
    await checkAccess();
    return usageLedger.allowAttempt(event, modelLimit);
  };
  const reportUsage = (usage: Parameters<UsageLedger['record']>[1]) =>
    usageLedger.record(event, usage).catch(() => console.error('Model usage recording failed'));
  const ownerEvent = { ...event, subjectKey: subject };
  const currentNoteWorkSource = async (prompt: Pick<NoteWorkPrompt, 'noteId' | 'lastEditedAt'>) => {
    await checkAccess();
    const source = await secondBrain.get(subject, prompt.noteId);
    await checkAccess();
    return source?.status === 'open' && source.lastEditedAt === prompt.lastEditedAt;
  };
  const noteWorkPromptReply = (prompt: NoteWorkPrompt, missing?: readonly (keyof NoteWorkFields)[]): TelegramReply => ({
    text: noteWorkPromptText(missing),
    bindReplyPrompt: async (messageId) => {
      if (await currentNoteWorkSource(prompt)) await clarifications.saveNoteWorkPrompt(ownerEvent, messageId, prompt);
    },
  });
  const missingSource = 'Заметка изменилась или стала недоступна. Открой её актуальную карточку через /notes.';
  if (noteWork?.kind === 'help') {
    await checkAccess();
    const source = await secondBrain.get(subject, noteWork.noteId);
    await checkAccess();
    if (source?.status !== 'open') return { text: missingSource };
    if (!planner) return { text: noteWorkUsage(source.id) };
    const { timezone } = await reminderOptions.settings();
    return noteWorkPromptReply({ noteId: source.id, lastEditedAt: source.lastEditedAt, timezone });
  }
  const reminderReply = naturalNoteWork ? null : await oneOffReminderCommand(event, reminderOptions).catch((error: unknown) => {
    if (event.input.kind === 'decision' && error instanceof SubscriptionInactiveError) {
      return { text: agentMessages(event.languageHint).inactive };
    }
    throw error;
  });
  if (reminderReply) return reminderReply;
  if (!naturalNoteWork && event.input.kind === 'voice' && event.provenance === 'direct' && event.chatId === event.senderId) {
    await checkAccess();
    const replay = await oneOffReminders.findForEvent(subject, event);
    if (replay) {
      await checkAccess();
      return formatReminderSchedule(replay, replay.language);
    }
  }
  const google = await googleOnboarding?.get(identity, checkAccess) ?? undefined;
  const noteWorkEvent = workspaceEvent(ownerEvent, noteWorkScope);
  const noteWorkReminder = await noteWorkReminderCommand(event, {
    ...reminderOptions, google, getAction: (actionId) => journal.get(noteWorkEvent, actionId),
    settings: async () => {
      const current = await reminderOptions.settings();
      return { ...current, language: current.language ?? event.languageHint };
    },
  });
  if (noteWorkReminder) return noteWorkReminder;
  const noteWorkReply = event.input.kind === 'decision' && event.provenance === 'direct' && event.chatId === event.senderId
    ? /^[cdu]:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?::[0-7])?$/u.exec(event.input.data) : null;
  const noteWorkAction = noteWorkReply ? await journal.get(noteWorkEvent, noteWorkReply[1]!) : null;
  if (naturalNoteWork || noteWork?.kind === 'plan' || noteWorkAction?.noteWork !== undefined) {
    await checkAccess();
    const unverifiedApproval = noteWorkReply?.[0].startsWith('c:')
      && noteWorkAction?.results.some(({ stage }) => stage === 'prepared' || stage === 'dispatched');
    if (!google && (naturalNoteWork || noteWork?.kind === 'plan' || unverifiedApproval)) {
      return { text: 'Подключи Google через /google. План использует Google Tasks и Calendar.' };
    }
    const { timezone, language } = await reminderOptions.settings();
    const workspace = new AssistantWorkspace({ google, vault: { store: secondBrain, subject }, timezone, now: event.receivedAt });
    let workflowAt: string | undefined;
    const account = { workspace, timezone, language: language ?? event.languageHint, workspaceKey: noteWorkScope, subjectKey: subject, isActive,
      checkLease: checkAccess, onWorkflowApplied: (receivedAt: string) => { workflowAt = receivedAt; } };
    if (naturalNoteWork) {
      const prompt = await clarifications.claimNoteWorkPrompt(ownerEvent);
      if (!prompt) return { text: 'Этот запрос уже использован или истёк. Открой карточку через /notes и начни новый план.' };
      if (prompt.timezone !== timezone || !await currentNoteWorkSource(prompt)) return { text: missingSource };
      const draftEvent: InboxJob['event'] = { ...event, input: { kind: 'text', text: '/note-work' } };
      const previous = await journal.find(noteWorkEvent);
      if (previous?.noteWork !== undefined) return noteWorkAgent.proposeNoteWork(draftEvent, account, prompt, []);
      const typedFallback = { text: `Сейчас не могу разобрать этот ответ. Можно собрать план командой.\n\n${noteWorkUsage(prompt.noteId)}` };
      if (!planner || event.input.kind === 'decision') return typedFallback;

      const missing = prompt.partial && noteWorkFieldNames.filter((field) => !prompt.partial?.[field]);
      let fields: NoteWorkFields;
      let modelLimited = false;
      const allowNoteWorkModel = async () => {
        const allowed = await allowModel();
        if (!allowed) modelLimited = true;
        return allowed;
      };
      try {
        const content = event.input.kind === 'text' ? event.input : { kind: 'audio' as const, ...await telegram.downloadVoice(event.input.fileId) };
        fields = await planner.extractNoteWork({ content, timezone, receivedAt: event.receivedAt, missing, allowModel: allowNoteWorkModel, reportUsage });
      } catch (error) {
        if (!(error instanceof GeminiPlannerError || error instanceof TelegramBotApiError)) throw error;
        await checkAccess();
        return typedFallback;
      }
      if (!await currentNoteWorkSource(prompt)) return { text: missingSource };
      if (modelLimited) return typedFallback;

      const draft = { ...fields, ...prompt.partial };
      const plan = completeNoteWorkPlan(prompt.noteId, draft);
      if (!plan) {
        if (prompt.partial) return { text: `Для плана нужны название, дедлайн и полный интервал. Открой карточку ещё раз или заполни шаблон.\n\n${noteWorkUsage(prompt.noteId)}` };
        return noteWorkPromptReply({ ...prompt, partial: draft }, noteWorkFieldNames.filter((field) => !draft[field]));
      }
      const entries = noteWorkEntries(plan, timezone, new Date());
      if (!entries) return { text: `Проверь дедлайн и будущий интервал по времени ${timezone}.\n\n${noteWorkUsage(prompt.noteId)}` };
      const reply = await noteWorkAgent.proposeNoteWork(draftEvent, account, prompt, entries.map((entry) => workspace.destination(entry)));
      return { ...reply, measuredAs: event.input.kind === 'voice' ? 'agent-voice' : 'agent-text' };
    }
    if (noteWork?.kind === 'plan') {
      const source = await secondBrain.get(subject, noteWork.noteId);
      await checkAccess();
      if (source?.status !== 'open') return { text: 'Заметка сейчас недоступна. Открой /notes.' };
      const entries = noteWorkEntries(noteWork, timezone, new Date());
      if (!entries) return { text: `Проверь срок задачи и будущий интервал по времени ${timezone}.\n${noteWorkUsage(source.id)}` };
      return await noteWorkAgent.proposeNoteWork(event, account, { noteId: source.id, lastEditedAt: source.lastEditedAt },
        entries.map((entry) => workspace.destination(entry)));
    }
    const reply = await noteWorkAgent.respond(event, account, async () => { throw new Error('Note work confirmation does not listen to voice'); });
    return { ...reply, measuredAs: 'confirmation', ...(workflowAt ? { afterAccepted: () => pilotEnrollment.recordActivity(identity, workflowAt!, verifyJob) } : {}) };
  }
  const expandTaskQuery = planner && google && event.chatId === event.senderId ? async (reference: string) => {
    if (!await allowModel()) throw new TaskQueryUnavailableError();
    try {
      return await planner.expandTaskQuery(reference, (usage) => usageLedger
        .record({ ...event, input: { kind: 'text', text: reference } }, usage)
        .catch(() => console.error('Model usage recording failed')), allowModel);
    } catch (error) {
      if (!(error instanceof GeminiPlannerError)) throw error;
      console.warn('Task query expansion unavailable', error.status ?? 'invalid-response');
      throw new TaskQueryUnavailableError();
    }
  } : undefined;
  const taskBinding = async () => {
    const settings = await notionSettings();
    return settings ? workspaceKey(settings.dataSourceIds) : 'personal';
  };
  const taskScope = async () => workspaceEvent({ ...event, subjectKey: subject }, await taskBinding());
  const readTaskList = (request: InboxJob['event']) => googleTaskListCommand(request, google, expandTaskQuery,
    async () => (await reminderOptions.settings()).timezone,
    async () => recentTaskList(await conversations.recent(await taskScope()), request.receivedAt));
  const taskDeadline = (request: InboxJob['event']) => taskDeadlineReminderCommand(request, {
    ...reminderOptions, google, expand: expandTaskQuery,
    visibleTasks: async () => {
      const scope = await taskScope();
      const history = await conversations.recent(scope);
      const delivered = recentTaskList(history, event.receivedAt);
      if (delivered || history.at(-1)?.text === '[Task list reply]') return delivered;
      const [latest] = await journal.recent(scope);
      const task = justChangedGoogleTask(history.at(-1), latest, event.receivedAt)?.task;
      return task ? [task] : undefined;
    },
  });
  const deadlineReply = await taskDeadline(event);
  const taskReply = deadlineReply ?? await readTaskList(event);
  if (taskReply) {
    await checkAccess();
    if (deadlineReply && !deadlineReply.taskList) return { text: deadlineReply.text };
    const taskWorkspace = await taskBinding();
    return { text: taskReply.text, afterAccepted: async () => {
      await checkAccess();
      await recordGoogleTaskListRead(conversations, event, subject, taskWorkspace, taskReply.taskList);
    } };
  }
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
      '/google · /connect · /note-style · /timezone Asia/Almaty · /language en · /reminder 15 · /briefing 08:30 · /reminders · /meet'].join('\n') };
  }
  const binding = settings ? workspaceKey(settings.dataSourceIds) : 'personal';
  if (isActionHistoryCommand(event)) {
    const [ordinary, noteWorkHistory] = await Promise.all([journal.recent(workspaceEvent(event, binding)), journal.recent(noteWorkEvent)]);
    const recent = [...ordinary, ...noteWorkHistory].sort((left, right) => (right.requestReceivedAt ?? '').localeCompare(left.requestReceivedAt ?? ''));
    return { text: formatActionHistory(recent) };
  }
  if (isStart || /^\/help(?:@[\w_]+)?$/u.test(text)) {
    return { text: [
      'Напиши или надиктуй встречу, задачу или заметку. Для встречи укажи дату и время.',
      'Заметки · /note <текст> · /notes · /note-correct · /note-forget · /note-style · /note-rewrite · /note-tags',
      'Из заметки в Google · открой /notes и нажми «Задача и рабочий блок».',
      'Связанные заметки · /note-links <ID> · /note-link <ID> <ID> · /note-unlink <ID> <ID>',
      'Скачать заметки · /note-export <ID> [ещё ID] [--original]',
      'Копии в Notion · /note-notion-setup · /note-notion <ID> [ещё ID]',
      'Приватный GitHub · /note-github',
      'Разовое напоминание · /remind YYYY-MM-DD HH:MM <текст> · /reminders',
      ...(google ? ['Дедлайн задачи · «Напомни о ней за день до дедлайна в 19:00» после /tasks · /remind-task 1 19:00 #1'] : []),
      'Свободные окна · «Когда я свободен завтра?» · /free YYYY-MM-DD HH:MM-HH:MM минуты',
      'Предложить время встречи · /meet YYYY-MM-DD HH:MM-HH:MM минуты название',
      'Подрядчики · «найди фотографа в Алматы» или «найди видеографа в Алматы» · Брифы /events',
      google ? 'Встречи идут в Google Calendar, задачи в Tasks (/tasks), копии заметок в Docs. Проверить доступ можно через /google.'
        : 'Подключить Google: /google. Подключить Notion: /connect.',
    ].join('\n') };
  }
  const localNotes = (request: InboxJob['event']) =>
    noteRecallFallback(request, { store: secondBrain, subject, checkAccess });
  if (!agent) {
    const fallback = await localNotes(event);
    return fallback ? { ...fallback, measuredAs: 'note-lookup' }
      : { text: 'Gemini setup is pending. Ask the owner to configure the model for this bot.' };
  }
  const timezone = profile.timezone ?? settings?.timezone ?? 'Asia/Almaty';
  const messages = agentMessages(profile.language);
  const notionWorkspace = settings ? await notion.workspace(identity, settings, checkAccess) : undefined;
  const workspace = new AssistantWorkspace({ notion: notionWorkspace, google, vault, timezone, now: event.receivedAt,
    googleAiGrounding: process.env.GOOGLE_WORKSPACE_AI_GROUNDING === 'true' });
  let usedLocalNotes = false;
  let pilotActionAt: string | undefined;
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
      onWorkflowApplied: (requestReceivedAt) => {
        if (event.provenance === 'direct' && event.chatId === event.senderId) pilotActionAt = requestReceivedAt;
      },
      expandTaskQuery,
      remindOnce: (voiceTranscript) => oneOffReminderCommand(event, { ...reminderOptions, voiceTranscript }),
      remindAboutTask: (transcript) => taskDeadline({ ...event, input: { kind: 'text', text: transcript } }),
      readGoogleTaskList: google ? (transcript) => readTaskList({ ...event, input: { kind: 'text', text: transcript } }) : undefined,
      readCalendarOptions: async (transcript) => await coordinateGroup(event, transcript)
        ?? (calendarAvailabilityIntent(transcript) ? coordinate({ ...event, input: { kind: 'text', text: transcript } }) : null),
      readNotesWithoutModel: async (authored, cause) => {
        if (cause !== 'model-limit' && (!(cause.error instanceof GeminiPlannerError)
          || (cause.error.status !== 429 && (cause.error.status ?? 0) < 500))) return null;
        const fallback = await localNotes({ ...event, input: { kind: 'text', text: authored } });
        usedLocalNotes = fallback !== null;
        return fallback;
      },
      ...notePlanning(event, { store: secondBrain, subject, captureSourceKey, writer: noteWriter, workspace, allowModel, reportUsage }),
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
    const measuredAs = usedLocalNotes ? 'note-lookup'
      : event.input.kind === 'decision' ? 'confirmation' : event.input.kind === 'voice' ? 'agent-voice' : 'agent-text';
    return { ...reply, measuredAs, ...(reply.taskList || pilotActionAt ? { afterAccepted: async () => {
      if (reply.taskList) {
        await checkAccess();
        await recordGoogleTaskListRead(conversations, event, subject, binding, reply.taskList);
      }
      if (pilotActionAt) await pilotEnrollment.recordActivity(identity, pilotActionAt, verifyJob);
    } } : {}) };
  } catch (error) {
    lease.assertOwned();
    if (error instanceof NoteRateLimitError) return { text: messages.rateLimited };
    if (error instanceof NoteCaptureError) return { text: 'Не удалось разобрать заметку. Попробуй короче или отправь /note и её текст.' };
    if (error instanceof SubscriptionInactiveError) return { text: messages.inactive };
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

async function sendNoteDocument(job: InboxJob, lease: JobLease, reply: TelegramReply): Promise<void> {
  const { id, leaseId, event } = job;
  // This route is available only to the requesting owner in a private chat.
  if (event.provider !== 'telegram' || event.provenance !== 'direct' || event.chatId !== event.senderId
    || !reply.document || !reply.beforeDocumentSend) throw new Error('The note export reply is invalid.');
  let fallback: string | undefined;
  try {
    if (!await reply.beforeDocumentSend()) fallback = 'Заметки изменились. Открой актуальный список /notes и повтори экспорт.';
  } catch (error) {
    if (!(error instanceof SubscriptionInactiveError)) throw error;
    fallback = agentMessages().inactive;
  }
  await lease.check();
  if (fallback) {
    await telegram.sendText(event.chatId, fallback);
    await inbox.completeWithReply(id, leaseId, 'setup');
    return;
  }
  if (!await inbox.reserveReplyDispatch(id, leaseId)) return;
  // Keep the reservation on errors after the upload may have reached Telegram.
  // Only its explicit rate-limit rejection authorizes another upload attempt.
  try {
    try {
      await telegram.sendDocument(event.chatId, reply.document, reply.text);
    } catch (error) {
      if (error instanceof TelegramBotApiError && error.status === 429) {
        await inbox.retry(id, leaseId, error.retryAfterSeconds);
        return;
      }
      console.warn('Telegram note export delivery could not be confirmed. The file will not be resent automatically.');
      await lease.check();
      await telegram.sendText(event.chatId, 'Telegram не подтвердил доставку файла. Повтори экспорт, если файла нет.').catch(() => undefined);
      await inbox.complete(id, leaseId);
      return;
    }
    await inbox.completeWithReply(id, leaseId, 'setup');
  } catch (error) {
    if (!(error instanceof JobLeaseLostError)) console.warn('Telegram note export completion could not be recorded.');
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
    if (reply.document) {
      await sendNoteDocument(job, lease, reply);
      return;
    }
    if (reply.bindReplyPrompt) {
      await lease.check();
      if (!await inbox.reserveReplyDispatch(id, leaseId)) return;
      let messageId: number;
      try {
        ({ messageId } = await telegram.sendReplyPrompt(event.chatId, reply.text));
      } catch (error) {
        if (error instanceof TelegramBotApiError && error.status === 429) await inbox.retry(id, leaseId, error.retryAfterSeconds);
        else await inbox.complete(id, leaseId);
        return;
      }
      try {
        await reply.bindReplyPrompt(messageId);
        await inbox.completeWithReply(id, leaseId, 'setup');
      } catch (error) {
        if (!(error instanceof JobLeaseLostError)) console.warn('Accepted Telegram prompt context could not be recorded');
        await inbox.complete(id, leaseId);
      }
      return;
    }
    terminalInputFailure = reply.measuredAs === 'input-provider-error';
    await lease.check();
    await telegram.sendText(event.chatId, reply.text, reply.buttons);
    await reply.afterAccepted?.().catch(() => console.warn('Accepted Telegram reply context could not be recorded'));
    if (event.input.kind === 'text' && event.provenance === 'direct' && /^\/whoami(?:@[\w_]+)?$/u.test(event.input.text.trim())) {
      console.log('Telegram accepted a sender-ID reply');
    }
    await lease.check();
    const kind = reply.measuredAs ?? 'setup';
    await inbox.completeWithReply(id, leaseId, kind, kind === 'agent-text' || kind === 'agent-voice' || kind === 'note-lookup'
      ? event.receivedAt : undefined);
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

let releasePrivacyRuntime: (() => Promise<void>) | undefined;
try {
  releasePrivacyRuntime = await acquirePrivacyRuntime(pool);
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
        await secondBrain.purgeForgetConfirmations();
        await privacy.purge();
        await pilotEnrollment.purge();
        await profiles.purgeNotificationProposals();
        await meetingCoordination.purge();
        await groupMeetings.purge();
        await eventSourcing.purge();
        await eventProviderListings.purge();
        await eventSuppliers.purge();
        await eventBookings.purge();
        purgeAt = Date.now() + 60_000;
      }
      const job = await inbox.claim({ provider: 'telegram', accountId: telegramAccount });
      if (job) await processJob(job);
      await pilotHeartbeat.record();
      if (!job) await delay(500);
    } catch {
      console.error('Inbox worker iteration failed');
      await delay(1_000);
    }
  }
} catch (error) {
  if (!(error instanceof PrivacyRestoreGateError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
} finally {
  try { await notion.close(); }
  finally {
    await releasePrivacyRuntime?.();
    await pool.end();
  }
}
