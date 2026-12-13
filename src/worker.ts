import { setTimeout as delay } from 'node:timers/promises';
import { ActionJournal, workspaceEvent } from './action-journal.js';
import { formatActionHistory, isActionHistoryCommand } from './action-history.js';
import { BrainAgent, type AgentReply } from './agent.js';
import { ownerAccessCommand } from './access-commands.js';
import { agentMessages, demoGuestReply, guestReply } from './agent-messages.js';
import { noteCommand, noteLinksCommand, notePlanning, NoteRateLimitError } from './assistant-notes.js';
import { brainViewCommand, deliverRichPage, type RichPageState } from './brain-pages.js';
import { brainFolderNames } from './brain-view.js';
import { isPhotoInput, notePhotoButtonData, notePhotoShowCommand, photoNoteCommand, type PhotoShowReply } from './note-photo.js';
import { AssistantWorkspace, type NoteVault } from './assistant-workspace.js';
import { calendarAvailabilityIntent } from './calendar-availability-intent.js';
import { ClarificationStore } from './clarifications.js';
import { emergencyHelpEnabled, EmergencyState, textEmergency } from './emergency.js';
import { emergencyReply, emergencyWeakLine } from './emergency-reply.js';
import { ConversationMemory } from './conversation-memory.js';
import { applyDailyLimit } from './daily-limit.js';
import { channelAccountSettings, databasePool, gmailSettings, googleTestingMode, inboxKey, modelRequestsPerDay, modelRequestsPerMinute, negotiationAutosendEnabled, requireEnv, semanticSearchSettings, brainViewEnabled, brainWebAppSettings, studyPlannerEnabled, studyPlannerSettings, telegramActiveUsers, telegramOwnerId, telegramStarsSettings, voiceAgentSettings, voiceCallSettings, whatsappCloudAccountId, whatsappCloudSettings } from './config.js';
import { countsAsGuestRequest, demoEndLabel, demoLimitsFromEnv, demoWindowFromEnv, DemoGuestUsage } from './demo-access.js';
import { ChannelAccounts } from './channel-accounts.js';
import { channelLinkCommand } from './channel-link-command.js';
import { WhatsAppButtonBinder, WhatsAppCloudClient, WhatsAppCloudError } from './whatsapp-cloud.js';
import { deliverWhatsAppReply, processWhatsAppCloudJob, type WhatsAppCloudJobOptions } from './whatsapp-cloud-job.js';
import { configuredStarPayments, publicTermsUrl } from './stars-config.js';
import { starsBuyData, starsCommand } from './stars-command.js';
import { starsCopy } from './stars-messages.js';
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
import { createTwoGisSearch, twoGisSettings } from './twogis.js';
import { EventSourcingStore } from './event-sourcing-store.js';
import { eventStatusCommand } from './event-status.js';
import { eventSupplierCommand } from './event-supplier.js';
import { supplierEmailCommand } from './supplier-email.js';
import { SupplierEmailStore } from './supplier-email-store.js';
import { geminiReplyExtractor } from './supplier-email-reply.js';
import { negotiationCommand, negotiationReplyHook, type NegotiationOptions } from './negotiation.js';
import { NegotiationStore } from './negotiation-store.js';
import { EventSupplierStore } from './event-supplier-store.js';
import { expoRehearsalCommand } from './expo-rehearsal.js';
import { defaultGeminiModel, GeminiPlanner, GeminiPlannerError } from './gemini.js';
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
import { finishTappedCommand } from './short-ids.js';
import { PilotHeartbeat } from './pilot-health.js';
import { acquirePrivacyRuntime, PrivacyRestoreGateError } from './privacy-restore-gate.js';
import { TelegramNotion, workspaceKey } from './telegram-notion.js';
import { linkedLine } from './reply-links.js';
import { telegramNotionCommand } from './telegram-notion-commands.js';
import { TelegramBot, TelegramBotApiError, type TelegramButton, type TelegramRichMessage } from './telegram.js';
import { parseSettingsCommand, profileLanguage, TelegramProfiles } from './telegram-profiles.js';
import { privacySubject, TelegramPrivacy } from './telegram-privacy.js';
import { assertTelegramWorkerSchema } from './telegram-schema.js';
import { UsageLedger } from './usage-ledger.js';
import { SubscriptionAccess, SubscriptionInactiveError } from './subscriptions.js';
import { SecondBrain } from './second-brain.js';
import { GeminiEmbedder } from './gemini-embeddings.js';
import { SemanticNoteIndex } from './note-semantic.js';
import { GeminiNoteWriter, NoteCaptureError } from './second-brain-gemini.js';
import { taskDeadlineReminderCommand } from './task-deadline-reminder.js';
import { TaskQueryUnavailableError } from './task-reference.js';
import { callCommand } from './call-command.js';
import { sendVoiceSummaries, voiceCallPlanning, voiceCommand, type VoiceCommandOptions } from './voice-command.js';
import { liveVoiceBusy, liveVoiceTurn, voiceCallUnlocked } from './voice-live.js';
import { VoiceSessionStore } from './voice-session-store.js';
import { TwilioCallStarter } from './voice-twilio.js';
import { settingsCommand as settingsScreen } from './settings-screen.js';
import { CallStore } from './call-store.js';
import { userMemoryCommand, userMemoryPlanning, UserMemoryStore } from './user-memory.js';
import { researchCommand, researchPlanning, researchSettings, ResearchStore } from './research.js';
import { GroundedResearcher } from './research-grounding.js';
import { schedulingPreferences } from './user-memory-rules.js';
import { rescheduleSuggestions, sharedFreeBusyLimiter } from './colleague-availability.js';
import { RsvpStore, rsvpRescheduleCommand } from './rsvp-tracking.js';
import { StudyBuildRunner, studyBuildHandlers } from './study-build-runner.js';
import { studyPlanButton, studyPlanning, type StudyPlannerOptions } from './study-planner.js';
import { StudyPlanningModel } from './study-planning-model.js';
import { StudyStore } from './study-store.js';

const pool = databasePool();
const key = inboxKey();
const inbox = new Inbox(pool, key);
const journal = new ActionJournal(pool, key);
const usageLedger = new UsageLedger(pool, key);
const modelLimit = modelRequestsPerMinute();
const dailyModelLimit = modelRequestsPerDay();
const clarifications = new ClarificationStore(pool, key);
const conversations = new ConversationMemory(pool, key);
const semanticSettings = semanticSearchSettings();
const semanticIndex = semanticSettings.enabled
  ? new SemanticNoteIndex(pool, key, new GeminiEmbedder(process.env.GEMINI_API_KEY!.trim(), semanticSettings.model,
    semanticSettings.dimensions), { dailyTexts: semanticSettings.dailyTexts, minScore: semanticSettings.minScore })
  : undefined;
const secondBrain = new SecondBrain(pool, key, semanticIndex);
let semanticIndexAt = 0;
const githubNoteFiles = new GitHubNoteFiles(key);
const githubNoteGrants = new GitHubNoteGrants(pool, key);
let githubNotePublishing: GitHubNotePublishing | null = null;
try { githubNotePublishing = configuredGitHubNotePublishing(); }
catch { console.warn('GitHub note publishing is unavailable because its configuration is invalid.'); }
const notionPublications = new NotionPublicationStore(pool, key);
const oneOffReminders = new OneOffReminders(pool, key);
const meetingCoordination = new MeetingCoordinationStore(pool, key);
const groupMeetings = new GroupMeetingStore(pool, key);
const rsvpWatches = new RsvpStore(pool, key);
const eventSourcing = new EventSourcingStore(pool, key);
const eventSuppliers = new EventSupplierStore(pool, key);
const supplierEmails = new SupplierEmailStore(pool, key);
const gmail = gmailSettings();
const negotiations = new NegotiationStore(pool, key);
const negotiationEnabled = negotiationAutosendEnabled();
const eventBookings = new EventBookingStore(pool, key);
const eventBookingReceipts = new EventBookingReceipts(pool, key, eventBookings);
const userMemories = new UserMemoryStore(pool, key);
// Web research with sources and meeting briefs: off unless RESEARCH_ENABLED=true (and a Gemini key exists).
const researchConfig = researchSettings();
const researchStore = new ResearchStore(pool);
const callStore = new CallStore(pool, key);
const voiceCalls = voiceCallSettings();
// The voice agent (docs/VOICE.md). Every flag off: no command, no planner intent, no voice job and no summary loop.
const voiceAgent = voiceAgentSettings();
const voiceStore = voiceAgent.enabled ? new VoiceSessionStore(pool, key) : null;
const voiceStarter = voiceAgent.enabled ? new TwilioCallStarter(voiceAgent) : null;
let voiceSummaryAt = 0;
const plannerKey = process.env.GEMINI_API_KEY?.trim();
const model = process.env.GEMINI_MODEL?.trim() || undefined;
const fallbackModel = process.env.GEMINI_FALLBACK_MODEL?.trim() || undefined;
const planner = plannerKey ? new GeminiPlanner(plannerKey, model, fetch, fallbackModel) : null;
const researcher = researchConfig.enabled && plannerKey
  ? new GroundedResearcher(plannerKey, process.env.RESEARCH_MODEL?.trim() || model || defaultGeminiModel, fetch) : null;
const agent = planner ? new BrainAgent(planner, journal, Date.now, clarifications, conversations) : null;
const noteWorkAgent = new BrainAgent({ plan: async () => { throw new Error('Note work requires a structured request'); } }, journal);
const noteWriter = plannerKey ? new GeminiNoteWriter(plannerKey, model, fetch, fallbackModel) : null;
// The smart study planner (docs/SMART_PLANNER.md): off unless STUDY_PLANNER_ENABLED=true. Off: no command, no buttons, no intent.
const studySettings = studyPlannerEnabled() ? studyPlannerSettings() : null;
const studyStore = studySettings ? new StudyStore(pool, key) : null;
const studyModel = studySettings && plannerKey
  ? new StudyPlanningModel(plannerKey, { model: studySettings.model, timeoutMs: studySettings.timeoutMs }, fetch) : null;
// The brain view (docs/BRAIN_VIEW.md): off unless BRAIN_VIEW_ENABLED=true. Off: no /brain pages, no folder moves, no auto-folder.
const brainView = brainViewEnabled();
// The brain map Mini App (stage B): its button on the /brain overview only when the HTTP side serves /app/brain too.
const brainWebApp = brainWebAppSettings();
// Rich brain pages until Telegram refuses one; then plain pages for the rest of this process.
const richPages: RichPageState = { enabled: true };
const telegram = new TelegramBot(requireEnv('TELEGRAM_BOT_TOKEN'));
const telegramAccount = requireEnv('TELEGRAM_ACCOUNT_ID');
// Emergency help (EMERGENCY_HELP_ENABLED): the poller answers first; this is the fallback for what it missed, voice and the planner intent.
const emergencyOn = emergencyHelpEnabled();
const emergencyState = new EmergencyState({ pool, key, accountId: telegramAccount });
const pilotHeartbeat = new PilotHeartbeat(pool, telegramAccount, 'worker');
const activeUsers = telegramActiveUsers();
const eventProviderListings = new EventProviderListings(pool, key, activeUsers);
const twoGisSearch = createTwoGisSearch(twoGisSettings());
const demoWindow = demoWindowFromEnv();
const demoLimits = demoLimitsFromEnv();
const ownerId = telegramOwnerId();
const demoUsage = new DemoGuestUsage(pool, key);
const subscriptions = new SubscriptionAccess(pool, key, (identity) => activeUsers.has(identity.senderId), demoWindow);
const pilotEnrollment = new PilotEnrollmentStore(pool, key, subscriptions);
const stars = telegramStarsSettings();
const starPayments = configuredStarPayments(pool, key, telegramAccount, subscriptions);
const onboarding = configuredNotionOnboarding(pool, key);
const googleOnboarding = configuredGoogleOnboarding(pool, key);
const notion = new TelegramNotion(undefined, onboarding, (request, beforeDispatch) =>
  createNotionBudgetedFetch(pool, key, request, { beforeDispatch }));
const profiles = new TelegramProfiles(pool, key);
const privacy = new TelegramPrivacy(pool, key);
// Official WhatsApp Cloud API (WHATSAPP_CLOUD_ENABLED). Off: no WhatsApp job is claimed and Telegram behaves as before.
const whatsappCloud = whatsappCloudSettings();
const channelAccounts = new ChannelAccounts(pool, key, telegramAccount, undefined, channelAccountSettings());
const whatsappClient = whatsappCloud.enabled ? new WhatsAppCloudClient(whatsappCloud) : null;
const whatsappBinder = new WhatsAppButtonBinder(key);
const whatsappRoute = whatsappCloud.enabled
  ? { provider: 'whatsapp' as const, accountId: whatsappCloudAccountId(whatsappCloud.phoneNumberId) } : null;
let stopping = false;
let purgeAt = 0;
// Background plan builds (STUDY_PLANNER_ENABLED): a slow build runs here, never in the inbox loop. Created below.
let studyRunner: StudyBuildRunner | null = null;

const stop = () => {
  stopping = true;
  studyRunner?.pause();
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

type NoteExportReply = NonNullable<Awaited<ReturnType<typeof noteExportCommand>>>;
type TelegramReply = AgentReply & Pick<NoteExportReply, 'document' | 'beforeDocumentSend'> & Pick<PhotoShowReply, 'photo'>
  & { emergencyHelp?: true; measuredAs?: AcceptedReplyKind; afterAccepted?: () => Promise<void>; edit?: true; followUp?: AgentReply;
    rich?: TelegramRichMessage };
const retryScheduled = Symbol('retry scheduled');

async function replyFor({ event: received, id, leaseId }: InboxJob, lease: JobLease, daily: { refused: boolean }): Promise<TelegramReply | typeof retryScheduled | null> {
  let event = received;
  let text = event.input.kind === 'text' && event.provenance === 'direct' ? event.input.text.trim() : '';
  // A photo is never an answer to a note-work prompt: it is only captured as a note.
  const naturalNoteWork = event.noteWorkPromptMessageId !== undefined && !text.startsWith('/') && !isPhotoInput(event);
  const isStart = /^\/start(?:@[\w_]+)?(?:\s|$)/u.test(text);
  const identity = { accountId: telegramAccount, senderId: event.senderId };
  const entitlement = { provider: 'telegram' as const, ...identity };
  // isMember is for paid and sensitive features (Stars, supplier outreach, bookings). isActive also lets Demo Day guests use the private agent.
  const isMember = () => subscriptions.isActive(entitlement);
  const isActive = () => subscriptions.hasAgentAccess(entitlement);
  if (/^\/whoami(?:@[\w_]+)?$/u.test(text)) {
    return { text: `Your Telegram sender ID is ${event.senderId}.` };
  }
  if (/^\/export(?:@[\w_]+)?$/u.test(text)) {
    return linkedLine('Open your brAIn page in Notion. Choose ••• → Export → Markdown & CSV and include subpages.\n', 'Notion export guide', '',
      'https://www.notion.com/help/export-your-content', 'notion-help');
  }
  // A message that describes a danger happening now is answered before anything else: no access check, no planner.
  if (emergencyOn && text) {
    const emergency = textEmergency(text, event.languageHint);
    if (emergency?.level === 'strong') {
      await emergencyState.mark(event.senderId, emergency.language);
      const help = emergencyReply(emergency.category, emergency.language, { privateChat: event.chatId === event.senderId });
      return { text: help.text, emergencyHelp: true, ...(help.locationButton ? { locationRequest: { button: help.locationButton } } : {}) };
    }
  }
  const erasedAt = await privacy.erasedAt(identity);
  if (erasedAt && Date.parse(event.receivedAt) <= erasedAt.getTime()) return null;
  const subject = privacySubject(key, 'telegram', telegramAccount, event.senderId);
  // A tapped command carries a short id and a command that needs text only gets a prompt. Both run only for someone with access,
  // and every lookup is limited to this requester's own records.
  const tapped = await finishTappedCommand(event, {
    language: async () => (await profiles.get(identity)).language ?? event.languageHint ?? 'ru',
    active: isActive,
    promptKey: key,
    resolvers: {
      note: (prefix, limit) => secondBrain.idsByPrefix(subject, prefix, limit),
      reminder: (prefix, limit) => oneOffReminders.idsByPrefix(subject, prefix, limit),
      brief: (prefix, limit) => eventSourcing.idsByPrefix(identity, prefix, limit),
      contact: (prefix, limit) => eventSuppliers.idsByPrefix(identity, prefix, limit),
      booking: (prefix, limit) => eventBookings.idsByPrefix(identity, prefix, limit),
      meeting: (prefix, limit) => meetingCoordination.idsByPrefix(identity, prefix, limit),
      group: (prefix, limit) => groupMeetings.idsByPrefix(identity, prefix, limit),
    },
  });
  if ('reply' in tapped) return tapped.reply;
  event = tapped.event;
  text = event.input.kind === 'text' && event.provenance === 'direct' ? event.input.text.trim() : '';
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
    return { text: 'That confirmation is no longer available. Send /delete_my_data to start again.' };
  }
  // One account across Telegram and WhatsApp: /link_whatsapp, the Yes/No confirmation, /unlink_whatsapp, /notify_via.
  const linkReply = await channelLinkCommand(event, {
    accounts: channelAccounts, enabled: whatsappCloud.enabled, checkLease: () => lease.check(),
    ...(whatsappCloud.enabled && whatsappCloud.displayNumber ? { displayNumber: whatsappCloud.displayNumber } : {}),
    language: async () => (await profiles.get(identity)).language,
    ...(whatsappClient ? { notifyWhatsApp: async (identityKey: string, address: Parameters<typeof deliverWhatsAppReply>[1]['address'], notice: string) => {
      const language = (await profiles.get(identity)).language ?? 'ru';
      await deliverWhatsAppReply({ accounts: channelAccounts, sender: whatsappClient, binder: whatsappBinder },
        { identityKey, address }, [{ text: notice }], language);
    } } : {}),
  });
  if (linkReply) return linkReply;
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
  // What someone without access sees. With Stars payments on it also carries the pay button.
  const guest = (start: boolean): AgentReply => stars.enabled
    ? { text: guestReply(event.languageHint, event.senderId, start, stars.price),
      buttons: [{ text: starsCopy(event.languageHint).payButton(stars.price), data: starsBuyData }] }
    : { text: guestReply(event.languageHint, event.senderId, start) };
  // Payment commands work before the access check: a guest has to be able to pay.
  const starsOptions = stars.enabled && starPayments ? {
    price: stars.price, periodDays: stars.periodDays, termsUrl: publicTermsUrl(), payments: starPayments,
    access: { isActive: isMember, paidUntil: () => subscriptions.paidUntil(entitlement) },
    language: async () => (await profiles.get(identity)).language,
    timezone: async () => (await profiles.get(identity)).timezone,
    checkLease: () => lease.check(),
    send: { text: (chatId: string, text: string) => telegram.sendText(chatId, text), invoice: (chatId: string, invoice: Parameters<typeof telegram.sendInvoice>[1]) => telegram.sendInvoice(chatId, invoice) },
  } : null;
  if (starsOptions) {
    const paid = await starsCommand(event, starsOptions);
    if (paid === 'invoice-sent') return null;
    if (paid) return paid;
  }
  const captureSourceKey = journal.captureSourceKey(event);
  if (event.provenance === 'direct' && event.input.kind !== 'decision'
    && await secondBrain.forgottenCapture(subject, captureSourceKey, event.receivedAt)) return null;
  const checkAccess = async () => {
    await lease.check();
    if (!await isActive()) throw new SubscriptionInactiveError();
  };
  // One model gate for every call site of this event. The daily cap counts the event once, however many model calls it makes.
  const allowModel = async () => {
    await checkAccess();
    const outcome = await usageLedger.allowModelRequest(event, modelLimit, dailyModelLimit);
    if (outcome === 'daily-limit') daily.refused = true;
    return outcome === 'allowed';
  };
  const verifyActiveJob = async (client: Pick<typeof pool, 'query'>) => {
    const { rows: [access] } = await client.query<{ active: boolean }>(`
      SELECT active AND (expires_at IS NULL OR expires_at > statement_timestamp()) AS active
      FROM subscription_access WHERE subject_key = $1 AND provider = 'telegram' AND account_id = $2 FOR SHARE
    `, [subject, telegramAccount]);
    if (!(access?.active ?? activeUsers.has(event.senderId)) && !subscriptions.guestWindowOpen('telegram')) throw new SubscriptionInactiveError();
    await verifyJob(client);
  };
  // Phone-call settings, the shared contact and number removal. Runs before memory so «удали мой номер» is not read as a memory request.
  const callOptions = {
    subject, store: callStore, available: voiceCalls.enabled, checkAccess,
    acceptContact: voiceAgent.enabled && voiceAgent.flows.live,
    language: async () => (await profiles.get(identity)).language,
  };
  const callReply = await callCommand(event, callOptions).catch((error: unknown) => {
    if (error instanceof SubscriptionInactiveError) return guest(false);
    throw error;
  });
  if (callReply) return callReply;
  // The voice agent: /call_me, /call_to and their phrases, the call card buttons and the screened-call buttons.
  const voiceOptions: VoiceCommandOptions | null = voiceAgent.enabled && voiceStore ? {
    key, subject, identity, settings: voiceAgent, store: voiceStore, starter: voiceStarter, checkAccess,
    verifiedNumber: async () => (await callStore.get(subject)).phone,
    profile: async () => {
      const profile = await profiles.get(identity);
      return { ...(profile.language ? { language: profile.language } : {}), timezone: profile.timezone ?? 'Asia/Almaty' };
    },
  } : null;
  const voiceReply = voiceOptions ? await voiceCommand(event, voiceOptions).catch((error: unknown) => {
    if (error instanceof SubscriptionInactiveError) return guest(false);
    throw error;
  }) : null;
  if (voiceReply) return voiceReply;
  const voicePlanning = voiceOptions ? voiceCallPlanning(event, voiceOptions) : undefined;
  // Long-term memory runs early so the text that replaces a memory being edited is not routed elsewhere.
  const memoryOptions = {
    subject, store: userMemories, checkAccess,
    language: async () => (await profiles.get(identity)).language,
  };
  const memoryReply = naturalNoteWork ? null : await userMemoryCommand(event, memoryOptions).catch((error: unknown) => {
    if (error instanceof SubscriptionInactiveError) return guest(false);
    throw error;
  });
  if (memoryReply) return memoryReply;
  const reportResearchUsage = (usage: Parameters<UsageLedger['record']>[1]) =>
    usageLedger.record(event, usage).catch(() => console.error('Model usage recording failed'));
  const researchButtons = researcher ? {
    subject, store: researchStore, researcher, dailyLimit: researchConfig.dailyLimit, checkAccess, allowModel,
    language: async () => (await profiles.get(identity)).language, reportUsage: reportResearchUsage,
  } : null;
  const researchButtonReply = researchButtons ? await researchCommand(event, researchButtons).catch((error: unknown) => {
    if (error instanceof SubscriptionInactiveError) return guest(false);
    throw error;
  }) : null;
  if (researchButtonReply) return researchButtonReply;
  // Study plans: the confirm, cancel and undo buttons here; requests reach the planner through the agent's studyPlan hook.
  const studyOptions: StudyPlannerOptions | null = studyStore && studySettings ? {
    key, subject, store: studyStore, model: studyModel, plansPerDay: studySettings.plansPerDay, checkAccess, allowModel,
    // The slow build runs in the background loop; this request only accepts it and answers with the progress line.
    queue: studyStore,
    calendar: async () => (await googleOnboarding?.get(identity, checkAccess))?.studyBlocks ?? null,
    timezone: async () => (await profiles.get(identity)).timezone ?? 'Asia/Almaty',
    language: async () => (await profiles.get(identity)).language,
    reportUsage: reportResearchUsage,
    // The progress line before the long planning call.
    notify: async (text) => {
      await lease.check();
      await telegram.sendText(event.chatId, text);
    },
  } : null;
  const studyButtonReply = studyOptions ? await studyPlanButton(event, studyOptions).catch((error: unknown) => {
    if (error instanceof SubscriptionInactiveError) return guest(false);
    throw error;
  }) : null;
  if (studyButtonReply) return studyButtonReply;
  // One screen for connections and rules. Every button reuses the handler that owns that action.
  const googleCommandOptions = {
    onboarding: googleOnboarding,
    isActive,
    checkLease: () => lease.check(),
    gmail,
  };
  const notionCommandOptions = {
    accountId: telegramAccount, onboarding,
    manuallyLinked: (senderId: string) => notion.manual.has(senderId), manualSources: () => notion.manualSources(),
    isActive: (owner: { accountId: string; senderId: string }) => subscriptions.isActive({ provider: 'telegram', ...owner }),
    checkLease: () => lease.check(),
    connected: async (owner: { accountId: string; senderId: string }) => {
      await subscriptions.restoreDestination({ provider: 'telegram', ...owner });
      await notion.drop(owner);
      return (await profiles.get(owner)).timezone;
    },
  };
  const notionConnection = async () => {
    const erased = notion.manual.has(event.senderId) && await privacy.hasErased(identity);
    return erased ? null : notion.settings(identity);
  };
  const settingsReply = naturalNoteWork ? null : await settingsScreen(event, {
    key, subject, checkAccess, googleTestingMode: googleTestingMode(),
    profile: async () => {
      const profile = await profiles.get(identity);
      const legacy = await notionConnection();
      return { language: profile.language, timezone: profile.timezone ?? legacy?.timezone ?? 'Asia/Almaty',
        reminderMinutes: profile.reminderMinutes === undefined ? legacy?.reminderMinutes ?? null : profile.reminderMinutes,
        briefingTime: profile.briefingTime === undefined ? legacy?.briefingTime ?? null : profile.briefingTime };
    },
    saveProfile: async (changes) => {
      await lease.check();
      await profiles.update(identity, changes);
    },
    google: {
      configured: Boolean(googleOnboarding),
      status: async () => await googleOnboarding?.status(identity) ?? null,
      run: (input) => googleConnectionCommand(input, googleCommandOptions),
    },
    notion: {
      configured: Boolean(onboarding), managed: notion.manual.has(event.senderId),
      connected: async () => Boolean(await notionConnection()),
      disconnect: async () => {
        if (notion.manual.has(event.senderId)) return false;
        await lease.check();
        const disconnected = await onboarding?.disconnect(identity);
        await notion.drop(identity);
        return Boolean(disconnected);
      },
      run: (input) => telegramNotionCommand(input, notionCommandOptions),
    },
    calls: { available: voiceCalls.enabled, get: () => callStore.get(subject), run: (input) => callCommand(input, callOptions) },
    notes: {
      style: () => secondBrain.style(subject),
      run: (input) => noteCommand(input, { store: secondBrain, vault: { store: secondBrain, subject }, checkLease: checkAccess }),
    },
    memory: { count: () => userMemories.count(subject), run: (input) => userMemoryCommand(input, memoryOptions) },
    ...(researcher ? { research: {
      briefMinutes: () => researchStore.briefMinutes(subject),
      setBriefMinutes: async (minutes: number | null) => { await lease.check(); await researchStore.setBriefMinutes(subject, minutes); },
    } } : {}),
    access: {
      paidUntil: () => subscriptions.paidUntil(entitlement), stars: stars.enabled ? { price: stars.price, periodDays: stars.periodDays } : null,
      buy: async (input) => starsOptions ? starsCommand(input, starsOptions) : null,
    },
  }).catch((error: unknown) => {
    if (error instanceof SubscriptionInactiveError) return guest(false);
    throw error;
  });
  if (settingsReply === 'invoice-sent') return null;
  if (settingsReply) return settingsReply;
  const providerListingReply = await eventProviderListingCommand(event, {
    store: eventProviderListings, checkLease: () => lease.check(), isActive: isMember,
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
    ...coordinationOptions, store: meetingCoordination, rsvp: rsvpWatches,
    schedulingPreferences: async () => schedulingPreferences((await userMemories.list(subject)).map(({ content }) => content)),
  }).catch((error: unknown) => {
    if (error instanceof SubscriptionInactiveError) return { text: agentMessages().inactive };
    throw error;
  });
  const coordinateGroup = (input: InboxJob['event'], voiceTranscript?: string) => groupMeetingCommand({ ...input, subjectKey: subject }, {
    ...coordinationOptions, store: groupMeetings, voiceTranscript,
    schedulingPreferences: async () => schedulingPreferences((await userMemories.list(subject)).map(({ content }) => content)),
    guestCountPrompts: clarifications, checkPromptAccess: checkAccess,
    reserve: (organizer, proposal, approval, receivedAt) => reserveGroupMeeting(organizer, proposal, approval, receivedAt,
      { ...coordinationOptions, store: groupMeetings }),
  }).catch((error: unknown) => {
    if (error instanceof SubscriptionInactiveError) return { text: agentMessages(event.languageHint).inactive };
    throw error;
  });
  const rsvpRescheduleReply = naturalNoteWork ? null : await rsvpRescheduleCommand(event, {
    store: rsvpWatches, checkLease: () => lease.check(), isActive: isMember,
    language: async () => (await profiles.get(identity)).language ?? 'en',
    suggest: async (watch) => {
      const { timezone } = await coordinationOptions.settings();
      const google = await coordinationOptions.google();
      const preferences = schedulingPreferences((await userMemories.list(subject)).map(({ content }) => content));
      const others = watch.attendees.filter(({ status }) => status !== 'declined').map(({ email }) => email);
      return rescheduleSuggestions({ google, emails: others, timezone, now: new Date(), preferences,
        durationMinutes: Math.max(15, Math.round((Date.parse(watch.end) - Date.parse(watch.start)) / 60_000)),
        limiter: { allow: () => sharedFreeBusyLimiter.allow(`${identity.accountId}:${identity.senderId}`) } });
    },
  }).catch((error: unknown) => {
    if (error instanceof SubscriptionInactiveError) return { text: agentMessages(event.languageHint).inactive };
    throw error;
  });
  if (rsvpRescheduleReply) return rsvpRescheduleReply;
  const groupReply = naturalNoteWork ? null : await coordinateGroup(event);
  if (groupReply) return groupReply;
  const coordinationReply = naturalNoteWork ? null : await coordinate(event);
  if (coordinationReply) return coordinationReply;
  const groupInvitation = naturalNoteWork ? null : await groupMeetingInvitationCommand(event, {
    ...coordinationOptions, store: groupMeetings, rsvp: rsvpWatches,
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
    store: eventSuppliers, briefs: eventSourcing, isActive: isMember, checkLease: () => lease.check(), settings: sourcingSettings,
    botUsername: process.env.TELEGRAM_BOT_USERNAME?.trim(), send: (chatId, message) => telegram.sendTextWithReceipt(chatId, message),
  });
  if (supplierReply) return supplierReply;
  // Bounded automatic negotiation (/event_auto, «стоп переговоры»); off unless NEGOTIATION_AUTOSEND_ENABLED=true.
  const negotiationOptions: NegotiationOptions = { enabled: negotiationEnabled, gmail, store: negotiations, emails: supplierEmails,
    briefs: eventSourcing, approvalKey: key, google: () => bookingGoogle(identity), isActive: isMember, checkLease: () => lease.check(),
    settings: sourcingSettings };
  const supplierEmailReply = await supplierEmailCommand(event, {
    negotiation: (review) => negotiationReplyHook(identity, review, negotiationOptions),
    gmail, store: supplierEmails, briefs: eventSourcing, approvalKey: key, google: () => bookingGoogle(identity),
    ...(plannerKey ? { extract: geminiReplyExtractor(plannerKey, model ?? defaultGeminiModel, fetch) } : {}),
    isActive: isMember, checkLease: () => lease.check(), settings: async () => {
      const profile = await profiles.get(identity);
      return { language: profile.language, timezone: profile.timezone ?? 'Asia/Almaty' };
    },
  });
  if (supplierEmailReply) return supplierEmailReply;
  const negotiationReply = await negotiationCommand(event, negotiationOptions);
  if (negotiationReply) return negotiationReply;
  if (/^\/disconnect(?:@[\w_]+)?$/u.test(text)) {
    if (notion.manual.has(event.senderId)) return { text: 'Ask the owner to remove your manually configured Notion connection.' };
    await lease.check();
    const disconnected = await onboarding?.disconnect(identity);
    await notion.drop(identity);
    return { text: disconnected ? 'Notion disconnected. Your pages stay in Notion.' : 'There is no active Notion connection.' };
  }
  const ownerReply = await ownerAccessCommand(event, {
    ownerId, accountId: telegramAccount, subscriptions, bootstrap: activeUsers, usage: demoUsage, limits: demoLimits,
    checkLease: () => lease.check(),
  });
  if (ownerReply) return ownerReply;
  const tier = await subscriptions.tier(entitlement);
  if (tier === 'none') {
    // Telegram events reach this point only from private chats, so the code is shown only to its owner.
    return guest(isStart);
  }
  if (tier === 'guest' && demoWindow) {
    await lease.check();
    // A sealed destination lets the reminders process deliver this guest's reminders, also after the window ends.
    await subscriptions.rememberGuest(entitlement, demoWindow);
    const language = event.languageHint ?? 'ru';
    if (isStart) return { text: demoGuestReply(language, { kind: 'welcome', until: demoEndLabel(demoWindow, language) }) };
    if (countsAsGuestRequest(event)) {
      await lease.check();
      const outcome = await demoUsage.consume(demoWindow, subject, demoUsage.eventKey(telegramAccount, event.eventId), demoLimits);
      if (outcome === 'guest-limit') {
        // A guest who ran out can still pay with Stars, which makes them a member rather than a guest.
        return { text: demoGuestReply(language, { kind: 'limit', code: event.senderId }),
          ...(stars.enabled ? { buttons: [{ text: starsCopy(event.languageHint).payButton(stars.price), data: starsBuyData }] } : {}) };
      }
      if (outcome === 'total-limit') return { text: demoGuestReply(language, { kind: 'busy' }) };
    }
  }
  // Photos are captured as notes and nothing else. These two handlers answer every photo and every "show photo" button,
  // and nothing below this point (the planner, tasks, reminders, calendar, tools) ever sees a photo.
  const photoLanguage = async () => (await profiles.get(identity)).language ?? event.languageHint ?? 'ru';
  const photoShowReply = await notePhotoShowCommand(event, {
    key, accountId: telegramAccount, subject, store: secondBrain, language: photoLanguage, checkAccess,
  }).catch((error: unknown) => {
    if (error instanceof SubscriptionInactiveError) return { text: agentMessages(event.languageHint).inactive };
    throw error;
  });
  if (photoShowReply) return photoShowReply;
  const photoReply = await photoNoteCommand(event, {
    subject, captureSourceKey, store: secondBrain, language: photoLanguage, checkAccess,
    allowModel,
    download: async (fileId) => {
      await checkAccess();
      return telegram.downloadPhoto(fileId);
    },
    describe: planner ? (instructions, bytes, mimeType, report) => planner.describeImage(instructions, bytes, mimeType, report) : undefined,
    reportUsage: (usage) => usageLedger.record(event, usage).catch(() => console.error('Model usage recording failed')),
  }).catch((error: unknown) => {
    if (error instanceof SubscriptionInactiveError) return { text: agentMessages(event.languageHint).inactive };
    throw error;
  });
  if (photoReply) return photoReply;
  if (isPhotoInput(event)) return null;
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
  // The brain view: /brain, its owner-bound bw: buttons and the answer to its «Новая папка» prompt.
  const brainReply = await brainViewCommand(event, {
    enabled: brainView, key, subject, store: secondBrain, checkAccess,
    ...(brainWebApp.enabled ? { webAppUrl: brainWebApp.url } : {}),
    language: async () => profileLanguage(await profiles.get(identity)),
    timezone: async () => (await profiles.get(identity)).timezone,
  }).catch((error: unknown) => {
    if (error instanceof SubscriptionInactiveError) return { text: agentMessages(event.languageHint).inactive };
    throw error;
  });
  if (brainReply) return brainReply;
  if (event.provenance === 'forwarded' && event.input.kind === 'text' && /^\/event-(?:brief|edit|link|email(?:-edit|-reply|-check)?|quote(?:-reply)?)(?:@\w+)?(?=\s|$)/iu.test(event.input.text.trim())) {
    return { text: 'Send the event command directly in this private chat. To attach a forwarded quote, reply to that message with /event_quote and its terms.' };
  }
  const sourcingOptions = {
    store: eventSourcing, suppliers: eventSuppliers, isActive: isMember, checkLease: () => lease.check(), settings: sourcingSettings,
  };
  const sourcingReply = await eventStatusCommand(event, { ...sourcingOptions, bookings: eventBookings, approvalKey: key })
    ?? await eventSourcingCommand(event, { ...sourcingOptions, listings: (input) => eventProviderListings.search(telegramAccount, input), twoGis: twoGisSearch })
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
  const googleReply = await googleConnectionCommand(event, googleCommandOptions);
  if (googleReply) return googleReply;
  const notionReply = await telegramNotionCommand(event, notionCommandOptions);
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
      return { language: profileLanguage(profile), timezone: profile.timezone ?? (await notionSettings())?.timezone ?? 'Asia/Almaty' };
    },
    restoreDestination: (db: Pick<typeof pool, 'query'>) => subscriptions.restoreDestination(entitlement, db),
    callStatus: async () => {
      const calls = await callStore.get(subject);
      return { status: !voiceCalls.enabled ? 'unavailable' as const : calls.phone ? 'ready' as const : 'no-number' as const,
        delayMinutes: calls.delayMinutes };
    },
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
      const draftEvent: InboxJob['event'] = { ...event, input: { kind: 'text', text: '/note-work' } }; // internal-command: never printed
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
        if (event.input.kind !== 'text' && event.input.kind !== 'voice') return typedFallback;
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
  const rankTaskCandidates = planner && google && event.chatId === event.senderId
    ? async (reference: string, titles: readonly string[]) => {
      if (!await allowModel()) throw new TaskQueryUnavailableError();
      try {
        return await planner.rankTaskCandidates(reference, titles, (usage) => usageLedger
          .record({ ...event, input: { kind: 'text', text: reference } }, usage)
          .catch(() => console.error('Model usage recording failed')), allowModel);
      } catch (error) {
        if (!(error instanceof GeminiPlannerError)) throw error;
        console.warn('Task ranking unavailable', error.status ?? 'invalid-response');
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
    const buttons = 'buttons' in taskReply && Array.isArray(taskReply.buttons) ? taskReply.buttons as TelegramButton[] : undefined;
    return { text: taskReply.text, ...(buttons?.length ? { buttons } : {}), afterAccepted: async () => {
      await checkAccess();
      await recordGoogleTaskListRead(conversations, event, subject, taskWorkspace, taskReply.taskList);
    } };
  }
  const vault: NoteVault = { store: secondBrain, subject };
  const photoMessages = agentMessages(await photoLanguage());
  const noteReply = await noteCommand(event, { store: secondBrain, vault, google, checkLease: checkAccess,
    writer: noteWriter, allowModel, reportUsage,
    photoButton: (noteId) => notePhotoButtonData(key, identity, noteId),
    photoLabels: { prefix: photoMessages.photoListPrefix, button: photoMessages.photoShowButton } });
  if (noteReply) return noteReply;
  const settings = await notionSettings();
  const profile = await profiles.get(identity);
  const binding = settings ? workspaceKey(settings.dataSourceIds) : 'personal';
  if (isActionHistoryCommand(event)) {
    const [ordinary, noteWorkHistory] = await Promise.all([journal.recent(workspaceEvent(event, binding)), journal.recent(noteWorkEvent)]);
    const recent = [...ordinary, ...noteWorkHistory].sort((left, right) => (right.requestReceivedAt ?? '').localeCompare(left.requestReceivedAt ?? ''));
    return { text: formatActionHistory(recent) };
  }
  if (isStart || /^\/help(?:@[\w_]+)?$/u.test(text)) {
    return { text: [
      'Напиши или надиктуй встречу, задачу или заметку. Для встречи укажи дату и время.',
      'Заметки · /note <текст> · /notes · /note_correct · /note_forget · /note_style · /note_rewrite · /note_tags',
      'Из заметки в Google · открой /notes и нажми «Задача и рабочий блок».',
      'Связанные заметки · /note_links <ID> · /note_link <ID> <ID> · /note_unlink <ID> <ID>',
      'Скачать заметки · /note_export <ID> [ещё ID] [--original]',
      'Копии в Notion · /note_notion_setup · /note_notion <ID> [ещё ID]',
      'Приватный GitHub · /note_github',
      'Мои подключения и правила · /settings',
      'Разовое напоминание · /remind YYYY-MM-DD HH:MM <текст> · /reminders',
      ...(google ? ['Дедлайн задачи · «Напомни о ней за день до дедлайна в 19:00» после /tasks · /remind_task 1 19:00 #1'] : []),
      ...(studyOptions ? ['Учебный план · «составь план подготовки к финалам» · /study_plan · /study_plan_undo'] : []),
      ...(brainView ? ['Второй мозг · папки, теги и связи заметок · /brain'] : []),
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
      observeLanguage: async (language) => {
        if (profile.observedLanguage !== language) await profiles.observeLanguage(identity, language);
      },
      connections: { google: Boolean(google), notion: Boolean(notionWorkspace) },
      scheduleReminder: async ({ key, at, message, language, timezone: zone }) => {
        // A separate event key per created event, so a retried confirmation returns the reminder it already set.
        const result = await oneOffReminders.schedule(subject, { ...event, eventId: `schedule-reminder:${key}` }, at,
          { message, timezone: zone, language }, new Date(), reminderOptions.restoreDestination);
        return typeof result === 'object';
      },
      allowModel,
      reportUsage,
      onWorkflowApplied: (requestReceivedAt) => {
        if (event.provenance === 'direct' && event.chatId === event.senderId) pilotActionAt = requestReceivedAt;
      },
      expandTaskQuery,
      rankTaskCandidates,
      remindOnce: (voiceTranscript) => oneOffReminderCommand(event, { ...reminderOptions, voiceTranscript }),
      remindAboutTask: (transcript) => taskDeadline({ ...event, input: { kind: 'text', text: transcript } }),
      readGoogleTaskList: google ? (transcript) => readTaskList({ ...event, input: { kind: 'text', text: transcript } }) : undefined,
      readCalendarOptions: async (transcript) => await coordinateGroup(event, transcript)
        ?? (calendarAvailabilityIntent(transcript) ? coordinate({ ...event, input: { kind: 'text', text: transcript } }) : null),
      ...(emergencyOn ? { emergency: async (category: Parameters<typeof emergencyReply>[0], language: Parameters<typeof emergencyReply>[1]) => {
        await emergencyState.mark(event.senderId, language);
        const help = emergencyReply(category, language, { privateChat: event.chatId === event.senderId });
        return { text: help.text, ...(help.locationButton ? { locationRequest: { button: help.locationButton } } : {}) };
      } } : {}),
      readNotesWithoutModel: async (authored, cause) => {
        if (cause !== 'model-limit' && (!(cause.error instanceof GeminiPlannerError)
          || (cause.error.status !== 429 && (cause.error.status ?? 0) < 500))) return null;
        const fallback = await localNotes({ ...event, input: { kind: 'text', text: authored } });
        usedLocalNotes = fallback !== null;
        return fallback;
      },
      ...notePlanning(event, { store: secondBrain, subject, captureSourceKey, writer: noteWriter, workspace, allowModel, reportUsage,
        // With the brain view on, the note editor may file a new note into one of the owner's existing folders.
        ...(brainView ? { folders: () => brainFolderNames(secondBrain, subject).catch(() => {
          console.warn('Brain folders could not be read for a note capture');
          return [];
        }) } : {}) }),
      userMemory: userMemoryPlanning(memoryOptions),
      ...(researchButtons ? { research: researchPlanning({ ...researchButtons, workspace, facts: () => userMemories.promptFacts(subject) }) } : {}),
      ...(voicePlanning ? { voiceCall: voicePlanning } : {}),
      ...(studyOptions ? { studyPlan: studyPlanning(event, studyOptions) } : {}),
      proposeNotification: async (preference) => {
        await lease.check();
        const token = await profiles.proposeNotification(identity, event.chatId, preference);
        return { text: messages.notificationPreview(preference, timezone), buttons: [{ text: messages.confirmButton, data: `np:${token}` }] };
      },
    }, async (id) => {
      if (!await isActive()) throw new SubscriptionInactiveError();
      await lease.check();
      return event.channel === 'whatsapp' && whatsappClient ? whatsappClient.downloadVoice(id) : telegram.downloadVoice(id);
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
    if (event.input.kind === 'voice' && (error instanceof TelegramBotApiError || error instanceof WhatsAppCloudError)
      && [400, 413, 415, 422].includes(error.status ?? 0)) {
      return { text: 'I couldn’t read that voice note. Send a shorter voice note or type the request.' };
    }
    if (error instanceof GeminiPlannerError && (!error.status || error.status < 500) && error.status !== 429) {
      console.warn('Gemini request could not be interpreted:', error.message);
      return event.input.kind === 'voice' ? { text: 'Не удалось разобрать голосовое. Попробуй чуть короче или напиши текстом.' }
        : { text: 'I couldn’t interpret that request. Try a shorter message.' };
    }
    if (error instanceof GeminiPlannerError || ((error instanceof TelegramBotApiError || error instanceof WhatsAppCloudError)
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

async function sendNotePhoto(job: InboxJob, lease: JobLease, reply: TelegramReply): Promise<void> {
  const { id, leaseId, event } = job;
  // The file_id only ever goes back to the private chat of the note's owner who pressed the signed button.
  if (event.provider !== 'telegram' || event.provenance !== 'direct' || event.chatId !== event.senderId || !reply.photo) {
    throw new Error('The photo reply is invalid.');
  }
  await lease.check();
  if (!await inbox.reserveReplyDispatch(id, leaseId)) return;
  try {
    try {
      await telegram.sendPhoto(event.chatId, reply.photo.fileId);
    } catch (error) {
      if (error instanceof TelegramBotApiError && error.status === 429) {
        await inbox.retry(id, leaseId, error.retryAfterSeconds);
        return;
      }
      await lease.check();
      // Telegram refused the file_id (expired or invalid): say so. Anything else is uncertain and is not resent.
      const refused = error instanceof TelegramBotApiError && [400, 403, 404].includes(error.status ?? 0);
      if (!refused) console.warn('Telegram photo delivery could not be confirmed. The photo will not be resent automatically.');
      await telegram.sendText(event.chatId, refused ? reply.text : agentMessages(event.languageHint).inputUnavailable).catch(() => undefined);
      await inbox.complete(id, leaseId);
      return;
    }
    await inbox.completeWithReply(id, leaseId, 'setup');
  } catch (error) {
    if (!(error instanceof JobLeaseLostError)) console.warn('Telegram photo completion could not be recorded.');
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
    // An utterance of a live call carries no Telegram callback to answer.
    if (event.input.kind === 'decision' && event.channel !== 'voice') {
      await lease.check();
      await telegram.answerCallback(event.input.callbackId).catch(() => undefined);
    }
    // A spoken request counts only inside a call that was unlocked with the code from Telegram (voice-webhooks.ts).
    if (event.channel === 'voice' && !(voiceStore && await voiceCallUnlocked(event, { store: voiceStore }))) {
      await lease.check();
      await inbox.complete(id, leaseId);
      return;
    }
    const daily = { refused: false };
    const produced = await lease.run(() => replyFor(job, lease, daily));
    if (produced === retryScheduled) {
      if (event.channel === 'voice' && voiceStore) await liveVoiceBusy(event, { store: voiceStore }).catch(() => undefined);
      return;
    }
    let reply = produced;
    if (daily.refused && reply) {
      reply = await applyDailyLimit(reply, {
        ledger: usageLedger, event, limit: dailyModelLimit, beforeNotice: () => lease.check(),
        language: async () => (await profiles.get({ accountId: telegramAccount, senderId: event.senderId })).language ?? event.languageHint ?? 'ru',
      });
    }
    if (reply && emergencyOn && !reply.emergencyHelp && !reply.locationRequest && !reply.document && !reply.bindReplyPrompt
      && event.provenance === 'direct' && event.input.kind === 'text') {
      // Unclear context: the normal reply stays and one short emergency line is appended.
      const unclear = textEmergency(event.input.text, event.languageHint);
      if (unclear?.level === 'weak') {
        const line = emergencyWeakLine(unclear.category, unclear.language);
        if (reply.text.length + line.length + 2 <= 4000) reply.text = `${reply.text}

${line}`;
      }
    }
    // A live call speaks the answer; Telegram gets only what cannot be spoken or was not heard (voice-live.ts).
    if (event.channel === 'voice') reply = voiceStore ? await liveVoiceTurn(event, reply, { store: voiceStore }) : null;
    if (!reply) {
      await lease.check();
      await inbox.complete(id, leaseId);
      return;
    }
    if (reply.document) {
      await sendNoteDocument(job, lease, reply);
      return;
    }
    if (reply.photo) {
      await sendNotePhoto(job, lease, reply);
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
    // A brain page goes out rich while Telegram accepts rich messages; otherwise its plain text takes the usual path below.
    const sentRich = reply.rich !== undefined && await deliverRichPage(telegram, event.chatId,
      reply.edit ? event.callbackMessageId : undefined, reply.rich, reply.buttons ?? [], richPages);
    if (sentRich) {
      // Delivered.
    } else if (reply.edit && event.callbackMessageId !== undefined) {
      // The settings screen updates where it is. If Telegram refuses the edit, the new state goes out as a fresh message;
      // an edit that changes nothing (a double tap) is already on screen.
      await telegram.editText(event.chatId, event.callbackMessageId, reply.text, reply.buttons, reply.links)
        .catch((error: unknown) => error instanceof TelegramBotApiError && error.notModified ? undefined
          : telegram.sendText(event.chatId, reply.text, reply.buttons, reply.links));
    } else if (reply.locationRequest) await telegram.sendLocationRequest(event.chatId, reply.text, reply.locationRequest.button);
    else if (reply.contactRequest) await telegram.sendContactRequest(event.chatId, reply.text, reply.contactRequest.button);
    else await telegram.sendText(event.chatId, reply.text, reply.buttons, reply.links);
    if (reply.followUp?.contactRequest) await telegram.sendContactRequest(event.chatId, reply.followUp.text, reply.followUp.contactRequest.button);
    else if (reply.followUp) await telegram.sendText(event.chatId, reply.followUp.text, reply.followUp.buttons, reply.followUp.links);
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

// The background loop of the study planner: runs accepted plan builds and sends each preview as its own message.
if (studyStore && studySettings) {
  const store = studyStore;
  const permanent = (error: unknown) => error instanceof TelegramBotApiError && (error.status === 400 || error.status === 403);
  studyRunner = new StudyBuildRunner({
    queue: store,
    concurrency: studySettings.concurrency,
    handlers: studyBuildHandlers({
      optionsFor: (event, check) => {
        const identity = { accountId: telegramAccount, senderId: event.senderId };
        const entitlement = { provider: 'telegram' as const, ...identity };
        const report = (usage: Parameters<UsageLedger['record']>[1]) =>
          usageLedger.record(event, usage).catch(() => console.error('Model usage recording failed'));
        return {
          key, subject: privacySubject(key, 'telegram', telegramAccount, event.senderId), store, model: studyModel,
          plansPerDay: studySettings.plansPerDay,
          // The model gate and the daily count were used when the build was accepted.
          checkAccess: async () => {
            await check();
            if (!await subscriptions.hasAgentAccess(entitlement)) throw new SubscriptionInactiveError();
          },
          calendar: async () => (await googleOnboarding?.get(identity, check))?.studyBlocks ?? null,
          timezone: async () => (await profiles.get(identity)).timezone ?? 'Asia/Almaty',
          language: async () => (await profiles.get(identity)).language,
          reportUsage: report,
        };
      },
      send: (chatId, text, buttons) => telegram.sendText(chatId, text, buttons),
      askQuestions: (event, request, question) =>
        clarifications.save({ ...event, input: { kind: 'text', text: request } }, question, { asked: question, repeats: 0 }),
      refund: (event) => store.refundPlanBuild(privacySubject(key, 'telegram', telegramAccount, event.senderId), event),
      permanent,
    }),
  });
}

const whatsappJobs: WhatsAppCloudJobOptions | null = whatsappClient && whatsappRoute ? {
  accountId: whatsappRoute.accountId, telegramAccount, key, inbox, accounts: channelAccounts, privacy,
  sender: whatsappClient, binder: whatsappBinder, telegram,
  ...(emergencyOn ? { emergency: { active: (senderId: string) => emergencyState.active(senderId) } } : {}),
  language: async (senderId) => (await profiles.get({ accountId: telegramAccount, senderId })).language,
  replyFor: async (job, lease) => {
    const daily = { refused: false };
    let reply = await replyFor(job, lease, daily);
    if (reply === retryScheduled) return 'retry';
    const { event } = job;
    if (daily.refused && reply) {
      reply = await applyDailyLimit(reply, {
        ledger: usageLedger, event, limit: dailyModelLimit, beforeNotice: () => lease.check(),
        language: async () => (await profiles.get({ accountId: telegramAccount, senderId: event.senderId })).language ?? event.languageHint ?? 'ru',
      });
    }
    if (reply && emergencyOn && !reply.emergencyHelp && !reply.locationRequest && !reply.document && !reply.bindReplyPrompt
      && event.provenance === 'direct' && event.input.kind === 'text') {
      const unclear = textEmergency(event.input.text, event.languageHint);
      if (unclear?.level === 'weak') reply.text = `${reply.text}\n\n${emergencyWeakLine(unclear.category, unclear.language)}`;
    }
    return reply;
  },
} : null;
let preferWhatsApp = false;

async function claimNext(): Promise<InboxJob | null> {
  const telegramRoute = { provider: 'telegram' as const, accountId: telegramAccount };
  if (!whatsappRoute) return inbox.claim(telegramRoute);
  // Alternate the first route so neither channel can starve the other.
  preferWhatsApp = !preferWhatsApp;
  const routes = preferWhatsApp ? [whatsappRoute, telegramRoute] : [telegramRoute, whatsappRoute];
  for (const route of routes) {
    const job = await inbox.claim(route);
    if (job) return job;
  }
  return null;
}

let releasePrivacyRuntime: (() => Promise<void>) | undefined;
try {
  releasePrivacyRuntime = await acquirePrivacyRuntime(pool);
  await assertTelegramWorkerSchema(pool);
  console.log('Telegram worker listening for jobs');
  studyRunner?.start();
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
        await secondBrain.purgeEmbeddingBudget();
        await privacy.purge();
        await pilotEnrollment.purge();
        await profiles.purgeNotificationProposals();
        await meetingCoordination.purge();
        await groupMeetings.purge();
        await eventSourcing.purge();
        await eventProviderListings.purge();
        await eventSuppliers.purge();
        await eventBookings.purge();
        await demoUsage.purge(new Date(Date.now() - 30 * 24 * 60 * 60_000));
        await userMemories.purge();
        if (emergencyOn) await emergencyState.purge();
        await starPayments?.purge();
        await channelAccounts.purge();
        await voiceStore?.purge();
        await studyStore?.purge();
        purgeAt = Date.now() + 60_000;
      }
      if (voiceStore && Date.now() >= voiceSummaryAt) {
        // The Telegram message after each call: facts as the other person said them, never acted upon.
        await sendVoiceSummaries({
          store: voiceStore,
          send: (chatId, text, buttons) => telegram.sendText(chatId, text, buttons),
          permanent: (error) => error instanceof TelegramBotApiError && (error.status === 400 || error.status === 403),
        }).catch(() => console.error('Voice call summaries failed'));
        voiceSummaryAt = Date.now() + 5_000;
      }
      if (semanticIndex && Date.now() >= semanticIndexAt) {
        // Create, edit, rewrite and backfill share one resumable queue: notes without a current vector. Never on the request path.
        const indexed = await semanticIndex.indexPending(secondBrain).catch(() => 0);
        semanticIndexAt = Date.now() + (indexed > 0 ? 1_500 : 10_000);
      }
      const job = await claimNext();
      if (job && job.event.provider === 'whatsapp' && whatsappJobs) await processWhatsAppCloudJob(job, whatsappJobs);
      else if (job) await processJob(job);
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
  // Builds still running get a short grace period; the rest go back to the queue and resume at the next start.
  try { await studyRunner?.stop(20_000); }
  catch { console.error('Study plan builds could not be stopped cleanly'); }
  try { await notion.close(); }
  finally {
    await releasePrivacyRuntime?.();
    await pool.end();
  }
}
