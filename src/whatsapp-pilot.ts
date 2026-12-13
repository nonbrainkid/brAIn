import { createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { formatActionHistory, isActionHistoryCommand } from './action-history.js';
import { ActionJournal } from './action-journal.js';
import { BrainAgent, type AgentReply } from './agent.js';
import { agentMessages } from './agent-messages.js';
import { noteCommand, notePlanning, NoteRateLimitError } from './assistant-notes.js';
import { AssistantWorkspace, type NoteVault } from './assistant-workspace.js';
import { ClarificationStore } from './clarifications.js';
import { inlineReplyLinks } from './reply-links.js';
import { ConversationMemory } from './conversation-memory.js';
import type { ChannelEvent, ChannelSender } from './channels.js';
import { applyDailyLimit } from './daily-limit.js';
import { databasePool, inboxKey, modelRequestsPerDay, modelRequestsPerMinute, parseWorkspaceSettings, requireEnv } from './config.js';
import { GeminiPlanner, GeminiPlannerError } from './gemini.js';
import { normalizeCommandText } from './commands.js';
import { finishTappedCommand } from './short-ids.js';
import { googleConnectionCommand, googleTaskListCommand, recordGoogleTaskListRead } from './google-commands.js';
import { configuredGoogleOnboarding } from './google-oauth.js';
import { Inbox, type InboxJob } from './inbox.js';
import { JobLease, JobLeaseLostError } from './job-lease.js';
import { createNotionWorkspace, NotionWorkspaceError } from './notion-mcp.js';
import { createNotionBudgetedFetch } from './notion-request-budget.js';
import { acquirePrivacyRuntime, PrivacyRestoreGateError } from './privacy-restore-gate.js';
import { UsageLedger } from './usage-ledger.js';
import { memoryButtonCommand, userMemoryCommand, userMemoryPlanning, UserMemoryStore } from './user-memory.js';
import { privacySubject } from './telegram-privacy.js';
import { SubscriptionAccess, SubscriptionInactiveError } from './subscriptions.js';
import { SecondBrain } from './second-brain.js';
import { GeminiNoteWriter, NoteCaptureError } from './second-brain-gemini.js';
import { WahaMediaError, WahaSender } from './waha.js';
import { makeWahaWebhook } from './waha-webhook.js';
import { WhatsAppAgent, WhatsAppAgentError } from './whatsapp-agent.js';

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const outgoingDecision = new RegExp('^([cd]):(' + uuid + ')$|^(u):(' + uuid + '):([0-7])$', 'u');
const incomingDecision = new RegExp('^/(confirm|decline) (' + uuid + ')$|^/(undo) (' + uuid + '):([0-7])$', 'u');
const commands = { c: 'confirm', d: 'decline', u: 'undo' } as const;
// WhatsApp has no inline buttons. A saved note's Telegram buttons become the matching note commands.
const noteButton = new RegExp('^n:([so]):(' + uuid + ')$', 'u');

class WhatsAppPilotError extends Error {}

export function decodeWhatsAppDecision(event: ChannelEvent): ChannelEvent {
  if (event.provider !== 'whatsapp' || event.provenance !== 'direct' || event.input.kind !== 'text') return event;
  const match = incomingDecision.exec(event.input.text.trim());
  if (!match) return event;
  const data = match[3] === 'undo' ? `u:${match[4]}:${match[5]}` : `${match[1] === 'confirm' ? 'c' : 'd'}:${match[2]}`;
  return { ...event, input: { kind: 'decision', callbackId: event.eventId, data } };
}

export async function resolveWhatsAppShortUndo(event: ChannelEvent, journal: Pick<ActionJournal, 'recent'>):
  Promise<{ event: ChannelEvent } | { reply: AgentReply } | null> {
  if (event.provider !== 'whatsapp' || event.provenance !== 'direct' || event.input.kind !== 'text'
    || event.chatId !== event.senderId || !/^(?:\d{1,128}@(c\.us|lid)|user:[^\s\x00-\x1f\x7f]{1,256})$/u.test(event.chatId)) return null;
  const command = event.input.text.trim().toLowerCase();
  if (!/^(?:\/undo|undo|undo last action|отмени последнее(?: действие)?|соңғы әрекетті қайтар)$/u.test(command)) return null;
  const language = /[әғқңөұүһі]/iu.test(command) ? 'kk' : /[а-яё]/iu.test(command) ? 'ru' : 'en';
  const messages = agentMessages(language);
  const latest = (await journal.recent(event)).find((action) => action.approval === 'accepted');
  if (!latest) return { reply: { text: messages.undoUnavailable } };
  // Keep repeated delivery on the same latest action, including after its undo completes.
  if (latest.results.length && latest.results.every((result) => result.stage === 'undone')) {
    return { reply: { text: messages.alreadyUndone } };
  }
  if (latest.mutations.length !== 1 || latest.results.length !== 1) {
    const text = language === 'ru' ? 'Выберите команду отмены нужного пункта из ответа с действием.'
      : language === 'kk' ? 'Әрекет жауабынан қажетті тармақты қайтару пәрменін таңдаңыз.'
        : 'Choose the exact per-item Undo command from the action reply.';
    return { reply: { text } };
  }
  const result = latest.results[0]!;
  if (result.stage === 'undoing') return { reply: { text: messages.undoInProgress } };
  if (result.stage !== 'applied' || !result.after) return { reply: { text: messages.unverifiedUndo } };
  return { event: { ...event, input: { kind: 'decision', callbackId: event.eventId, data: `u:${latest.id}:0` } } };
}

export function renderWhatsAppReply(reply: AgentReply): string {
  const lines = (reply.buttons ?? []).flatMap((button) => {
    const note = noteButton.exec(button.data);
    if (note) return [`${button.text}: /note_${note[1] === 'o' ? 'original' : 'show'} ${note[2]}`];
    const memory = memoryButtonCommand(button.data);
    if (memory) return [`${button.text}: ${memory}`];
    const match = outgoingDecision.exec(button.data);
    if (!match) return [];
    const code = (match[1] ?? match[3]) as keyof typeof commands;
    const reference = code === 'u' ? `${match[4]}:${match[5]}` : match[2];
    return [`${button.text}: /${commands[code]} ${reference}`];
  });
  const text = inlineReplyLinks(reply.text, reply.links);
  return lines.length ? `${text}\n\nSend one of these commands:\n${lines.join('\n')}` : text;
}

export async function pollWhatsAppOnce(options: {
  api: Pick<WhatsAppAgent, 'poll'>;
  cursor: string;
  signal: AbortSignal;
  enqueue: (event: ChannelEvent) => Promise<void>;
  save: (cursor: string) => Promise<void>;
}): Promise<string> {
  const batch = await options.api.poll(options.cursor, options.signal);
  for (const event of batch.events) await options.enqueue(event);
  if (batch.nextCursor !== undefined && batch.nextCursor !== options.cursor) {
    await options.save(batch.nextCursor);
    return batch.nextCursor;
  }
  return options.cursor;
}

async function pollLoop(api: WhatsAppAgent, accountId: string, inbox: Inbox, connection: PoolClient, signal: AbortSignal): Promise<void> {
  const { rows } = await connection.query<{ cursor: string }>(`
    SELECT cursor FROM channel_poll_cursors WHERE provider = 'whatsapp' AND account_id = $1
  `, [accountId]);
  let cursor = rows[0]?.cursor ?? '0';
  while (!signal.aborted) {
    try {
      const next = await pollWhatsAppOnce({
        api, cursor, signal,
        enqueue: (event) => inbox.enqueue(event),
        save: async (value) => {
          await connection.query(`
            INSERT INTO channel_poll_cursors (provider, account_id, cursor)
            VALUES ('whatsapp', $1, $2)
            ON CONFLICT (provider, account_id) DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = statement_timestamp()
          `, [accountId, value]);
        },
      });
      if (next === cursor) await delay(250, undefined, { signal });
      cursor = next;
    } catch (error) {
      if (signal.aborted) break;
      if (error instanceof WhatsAppAgentError && [400, 401, 403, 404, 409].includes(error.status ?? 0)) {
        throw new WhatsAppPilotError('WhatsApp polling rejected the agent, creator, or cursor configuration.');
      }
      const retryAfter = error instanceof WhatsAppAgentError ? error.retryAfterSeconds : undefined;
      console.error('WhatsApp poll failed. Retrying without advancing the cursor.');
      await delay(Math.min(900, Math.max(2, retryAfter ?? 0)) * 1000, undefined, { signal }).catch(() => undefined);
    }
  }
}

async function reserveReply(pool: Pick<Pool, 'query'>, job: InboxJob): Promise<boolean> {
  // Once a send might have happened, only explicit non-acceptance may reschedule it.
  const result = await pool.query(`
    UPDATE ingress_inbox SET available_at = content_expires_at
    WHERE id = $1 AND lease_id = $2 AND lease_until > statement_timestamp()
      AND available_at < content_expires_at
  `, [job.id, job.leaseId]);
  return result.rowCount === 1;
}

function retryableInputFailure(event: ChannelEvent, error: unknown): error is GeminiPlannerError | WhatsAppAgentError | WahaMediaError {
  if (error instanceof GeminiPlannerError) return error.status === 429 || (error.status ?? 0) >= 500;
  return event.input.kind === 'voice' && (error instanceof WhatsAppAgentError || error instanceof WahaMediaError)
    && (error.status === undefined || error.status === 429 || error.status >= 500);
}

export async function processWhatsAppJob(options: {
  job: InboxJob;
  inbox: Pick<Inbox, 'renew' | 'retry' | 'complete'>;
  pool: Pick<Pool, 'query'>;
  api: ChannelSender;
  replyFor: (event: ChannelEvent, checkLease: () => Promise<void>) => Promise<AgentReply | null>;
  isActive: () => Promise<boolean>;
}): Promise<void> {
  const { job, inbox, pool, api, replyFor, isActive } = options;
  const { id, leaseId, event } = job;
  const lease = new JobLease(() => inbox.renew(id, leaseId));
  const heartbeat = setInterval(() => { void lease.check().catch(() => undefined); }, 20_000);
  heartbeat.unref();
  try {
    let text: string;
    let terminalInputFailure = false;
    try {
      await lease.check();
      try {
        const reply = await replyFor(event, () => lease.check());
        if (!reply) {
          // A silent drop, such as a repeat of the daily-limit notice inside its 10-minute window.
          await lease.check();
          await inbox.complete(id, leaseId);
          return;
        }
        text = renderWhatsAppReply(reply);
      } catch (error) {
        if (!retryableInputFailure(event, error)) throw error;
        // Planning and voice fetch failures precede mutations. Keep the lease if a retry
        // cannot finish within this input's lifetime, so the user still gets one reply.
        await lease.check();
        if (await inbox.retry(id, leaseId, error.retryAfterSeconds, { keepLeaseIfExhausted: true })) return;
        await lease.check();
        const messages = agentMessages();
        text = await isActive() ? messages.inputUnavailable : messages.inactive;
        terminalInputFailure = true;
      }
      await lease.check();
      if (!await reserveReply(pool, job)) return;
      await lease.check();
    } catch (error) {
      if (error instanceof JobLeaseLostError) return;
      try { lease.assertOwned(); } catch { return; }
      const retryAfter = error instanceof WhatsAppAgentError || error instanceof WahaMediaError || error instanceof GeminiPlannerError || error instanceof NotionWorkspaceError
        ? error.retryAfterSeconds : undefined;
      await inbox.retry(id, leaseId, retryAfter);
      return;
    }

    try {
      await api.sendText(event.chatId, text);
    } catch (error) {
      if (error instanceof JobLeaseLostError) return;
      try { lease.assertOwned(); } catch { return; }
      if (!terminalInputFailure && error instanceof WhatsAppAgentError && error.status === 429 && !error.outcomeUnknown) {
        await inbox.retry(id, leaseId, error.retryAfterSeconds);
        return;
      }
      console.error('WhatsApp reply could not be delivered or verified. The send will not be replayed.');
    }
    try { await lease.check(); } catch { return; }
    await inbox.complete(id, leaseId);
  } finally {
    clearInterval(heartbeat);
  }
}

async function workerLoop(options: {
  api: ChannelSender;
  pool: Pool;
  inbox: Inbox;
  journal: ActionJournal;
  usage: UsageLedger;
  clarifications: ClarificationStore;
  conversations: ConversationMemory;
  accountId: string;
  creatorId: string;
  acceptedAt: number;
  signal: AbortSignal;
  replyFor: (event: ChannelEvent, checkLease: () => Promise<void>) => Promise<AgentReply | null>;
  isActive: () => Promise<boolean>;
}): Promise<void> {
  const { api, pool, inbox, journal, usage, clarifications, conversations, accountId, creatorId, acceptedAt, signal, replyFor, isActive } = options;
  let purgeAt = 0;
  while (!signal.aborted) {
    try {
      if (Date.now() >= purgeAt) {
        await inbox.purge();
        await journal.purge();
        await usage.purge();
        await clarifications.purge();
        await conversations.purge();
        purgeAt = Date.now() + 60_000;
      }
      const job = await inbox.claim({ provider: 'whatsapp', accountId });
      if (!job) {
        await delay(500, undefined, { signal });
        continue;
      }
      const { event } = job;
      if (event.accountId !== accountId || event.senderId !== creatorId || event.chatId !== creatorId
        || !(Date.parse(event.receivedAt) >= acceptedAt)) {
        await inbox.complete(job.id, job.leaseId);
        continue;
      }
      await processWhatsAppJob({ job, inbox, pool, api, replyFor, isActive });
    } catch {
      if (signal.aborted) break;
      console.error('WhatsApp worker iteration failed.');
      await delay(1_000, undefined, { signal }).catch(() => undefined);
    }
  }
}

function readWorkspace(variable: string) {
  try {
    return parseWorkspaceSettings(JSON.parse(requireEnv(variable)));
  } catch {
    throw new WhatsAppPilotError(`${variable} needs valid Notion settings.`);
  }
}

function wahaConfig() {
  const session = process.env.WAHA_SESSION?.trim() || 'default';
  const engine = z.enum(['WEBJS', 'GOWS']).safeParse(process.env.WAHA_ENGINE?.trim() || 'WEBJS');
  const senderId = process.env.WAHA_TEST_CHAT_ID?.trim() ?? '';
  const secret = process.env.WAHA_WEBHOOK_SECRET?.trim() ?? '';
  const port = Number(process.env.WAHA_WEBHOOK_PORT ?? '3101');
  if (!/^[\w-]{1,64}$/u.test(session)) throw new WhatsAppPilotError('WAHA_SESSION must be a valid WAHA session name.');
  if (!engine.success) throw new WhatsAppPilotError('WAHA_ENGINE must be WEBJS or GOWS.');
  if (!/^\d{1,128}@(c\.us|lid)$/u.test(senderId)) throw new WhatsAppPilotError('Set WAHA_TEST_CHAT_ID to the dedicated direct test chat ID.');
  if (secret.length < 32) throw new WhatsAppPilotError('Set WAHA_WEBHOOK_SECRET to a random secret of at least 32 characters.');
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw new WhatsAppPilotError('WAHA_WEBHOOK_PORT must be a valid TCP port.');
  const host = process.env.WAHA_WEBHOOK_HOST?.trim() || '127.0.0.1';
  return { session, engine: engine.data, senderId, secret, port, host };
}

async function main(useWaha: boolean): Promise<void> {
  const waha = useWaha ? wahaConfig() : undefined;
  const prefix = waha ? 'WAHA' : 'WHATSAPP';
  const accountId = waha ? `waha:${waha.session}` : requireEnv('WHATSAPP_AGENT_ID');
  const creatorId = waha?.senderId ?? requireEnv('WHATSAPP_CREATOR_ID');
  const acceptFrom = requireEnv(`${prefix}_ACCEPT_FROM`);
  const acceptedAt = Date.parse(acceptFrom);
  if (!z.iso.datetime({ offset: true }).safeParse(acceptFrom).success || !Number.isFinite(acceptedAt) || acceptedAt > Date.now()) {
    throw new WhatsAppPilotError(`${prefix}_ACCEPT_FROM must be a valid ISO onboarding time at or before now.`);
  }
  const api = waha ? new WahaSender(requireEnv('WAHA_BASE_URL'), requireEnv('WAHA_API_KEY'), waha.session)
    : new WhatsAppAgent({ accountId, creatorId, token: requireEnv('WHATSAPP_AGENT_TOKEN'), acceptFrom });
  const active = process.env[`${prefix}_SUBSCRIPTION_ACTIVE`] === 'true';
  const settings = readWorkspace(`${prefix}_WORKSPACE_JSON`);
  const key = inboxKey();
  const plannerKey = requireEnv('GEMINI_API_KEY');
  const model = process.env.GEMINI_MODEL?.trim() || undefined;
  const fallbackModel = process.env.GEMINI_FALLBACK_MODEL?.trim() || undefined;
  const planner = new GeminiPlanner(plannerKey, model, fetch, fallbackModel);
  const noteWriter = new GeminiNoteWriter(plannerKey, model, fetch, fallbackModel);
  const pool = databasePool();
  const secondBrain = new SecondBrain(pool, key);
  const userMemories = new UserMemoryStore(pool, key);
  const googleOnboarding = configuredGoogleOnboarding(pool, key);
  const subscriptions = new SubscriptionAccess(pool, key, () => active);
  const isActive = () => subscriptions.isActive({ provider: 'whatsapp', accountId, senderId: creatorId });
  const inbox = new Inbox(pool, key);
  const journal = new ActionJournal(pool, key);
  const usage = new UsageLedger(pool, key);
  const modelLimit = modelRequestsPerMinute();
  const dailyModelLimit = modelRequestsPerDay();
  const clarifications = new ClarificationStore(pool, key);
  const conversations = new ConversationMemory(pool, key);
  const brain = new BrainAgent(planner, journal, Date.now, clarifications, conversations);
  const route = waha ? 'whatsapp-waha-pilot' : 'whatsapp-agent-pilot';
  const binding = createHmac('sha256', key)
    .update(JSON.stringify([route, accountId, creatorId, acceptedAt, settings.timezone, settings.dataSourceIds])).digest('hex');
  const stopper = new AbortController();
  const stop = () => stopper.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  let releasePrivacyRuntime: (() => Promise<void>) | undefined;
  try {
    releasePrivacyRuntime = await acquirePrivacyRuntime(pool);
    const connection = await pool.connect();
    connection.on('error', () => {
      console.error('WhatsApp worker lost its PostgreSQL session.');
      process.exitCode = 1;
      stop();
    });
    try {
      const lock = await connection.query<{ held: boolean }>(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS held', [`brain:${route}:${accountId}`],
      );
      if (!lock.rows[0]?.held) throw new WhatsAppPilotError('Another process already owns this WhatsApp account.');
      let webhook: ReturnType<typeof makeWahaWebhook> | undefined;
      try {
        if (waha) webhook = makeWahaWebhook({ ...waha, accountId, acceptedAt, enqueue: (event) => inbox.enqueue(event) });
        const replyForEvent = async (received: ChannelEvent, checkLease: () => Promise<void>, daily: { refused: boolean }): Promise<AgentReply> => {
          await checkLease();
          if (!await isActive()) return { text: 'Your brAIn access is inactive.' };
          // The same single normalisation as Telegram: any accepted spelling of a command, and a tapped short id of the sender's own note.
          const typed = received.input.kind === 'text' ? { ...received, input: { kind: 'text' as const, text: normalizeCommandText(received.input.text) } } : received;
          const tapped = await finishTappedCommand(typed, { language: async () => received.languageHint ?? 'en', active: isActive, prompts: false,
            resolvers: { note: (prefix, limit) => secondBrain.idsByPrefix(privacySubject(key, 'whatsapp', accountId, received.senderId), prefix, limit) } });
          if ('reply' in tapped) return tapped.reply;
          const event = tapped.event;
          const checkAccess = async () => {
            await checkLease();
            if (!await isActive()) throw new SubscriptionInactiveError();
          };
          const googleReply = await googleConnectionCommand(event, { onboarding: googleOnboarding, isActive, checkLease: checkAccess });
          if (googleReply) return googleReply;
          const google = await googleOnboarding?.get({ provider: 'whatsapp', accountId, senderId: event.senderId }, checkAccess) ?? undefined;
          const subject = privacySubject(key, 'whatsapp', accountId, event.senderId);
          const memoryOptions = { subject, store: userMemories, checkAccess };
          const memoryReply = await userMemoryCommand(event, memoryOptions);
          if (memoryReply) return memoryReply;
          const taskReply = await googleTaskListCommand(event, google);
          if (taskReply) {
            await checkAccess();
            await recordGoogleTaskListRead(conversations, { ...event, accountId: binding }, subject);
            return taskReply;
          }
          const allowModel = async () => {
            await checkAccess();
            const outcome = await usage.allowModelRequest(event, modelLimit, dailyModelLimit);
            if (outcome === 'daily-limit') daily.refused = true;
            return outcome === 'allowed';
          };
          const reportUsage = (metrics: Parameters<UsageLedger['record']>[1]) =>
            usage.record(event, metrics).catch(() => console.error('Model usage recording failed'));
          const vault: NoteVault = { store: secondBrain, subject };
          const noteReply = await noteCommand(event, { store: secondBrain, vault, google, checkLease: checkAccess,
            writer: noteWriter, allowModel, reportUsage });
          if (noteReply) return noteReply;
          let scoped = decodeWhatsAppDecision({ ...event, accountId: binding });
          if (isActionHistoryCommand(scoped)) return { text: formatActionHistory(await journal.recent(scoped)) };
          const shortUndo = await resolveWhatsAppShortUndo(scoped, journal);
          if (shortUndo && 'reply' in shortUndo) return shortUndo.reply;
          if (shortUndo && 'event' in shortUndo) scoped = shortUndo.event;
          if (scoped.input.kind === 'text' && /^\/(confirm|decline|undo)\b/u.test(scoped.input.text.trim())) {
            return { text: 'Send the full approval or undo command exactly as shown.' };
          }
          const legacy = await createNotionWorkspace(settings, createNotionBudgetedFetch(pool, key, fetch, { beforeDispatch: checkAccess }));
          const workspace = new AssistantWorkspace({ notion: legacy, google, vault, timezone: settings.timezone, now: event.receivedAt,
            googleAiGrounding: process.env.GOOGLE_WORKSPACE_AI_GROUNDING === 'true' });
          try {
            return await brain.respond(scoped, {
              workspace, timezone: settings.timezone, requireApproval: !waha, supportsPeople: Boolean(settings.dataSourceIds.person),
              isActive,
              checkLease,
              subjectKey: subject,
              linkPeople: !google,
              privateReplies: Boolean(google),
              allowModel,
              reportUsage,
              userMemory: userMemoryPlanning(memoryOptions),
              ...notePlanning(event, { store: secondBrain, subject, writer: noteWriter, workspace, allowModel, reportUsage }),
            }, async (id) => {
              await checkLease();
              if (!await isActive()) throw new SubscriptionInactiveError();
              return api.downloadVoice(id);
            });
          } catch (error) {
            if (error instanceof NoteRateLimitError) return { text: agentMessages().rateLimited };
            if (error instanceof NoteCaptureError) return { text: 'Не удалось разобрать заметку. Попробуй короче или отправь /note и её текст.' };
            if (error instanceof SubscriptionInactiveError) return { text: 'Your brAIn access is inactive.' };
            if (event.input.kind === 'voice' && (error instanceof WhatsAppAgentError || error instanceof WahaMediaError)
              && [400, 404, 413, 415, 422].includes(error.status ?? 0)) {
              return { text: 'I couldn’t read that voice note. Send a shorter voice note or type the request.' };
            }
            if (error instanceof GeminiPlannerError && (!error.status || error.status < 500) && error.status !== 429) {
              return { text: 'I couldn’t interpret that request. Try a shorter message with the exact date and time.' };
            }
            if (error instanceof NotionWorkspaceError && error.code === 'rejected') {
              return { text: 'I couldn’t read the Notion data. Check the connected data sources or ask the workspace owner.' };
            }
            throw error;
          } finally {
            await legacy.close();
          }
        };
        // A model call refused by the daily cap ends in the generic "too many requests" reply. That reply becomes the daily-limit
        // notice, sent at most once per 10 minutes and otherwise dropped. Any other reply, such as a note saved as typed, stays.
        const replyFor = async (received: ChannelEvent, checkLease: () => Promise<void>): Promise<AgentReply | null> => {
          const daily = { refused: false };
          const reply = await replyForEvent(received, checkLease, daily);
          if (!daily.refused) return reply;
          return applyDailyLimit(reply, {
            ledger: usage, event: received, limit: dailyModelLimit, beforeNotice: () => checkLease(),
            language: async () => received.languageHint ?? 'en',
          });
        };
        if (webhook && waha) await webhook.listen({ host: waha.host, port: waha.port });
        console.log(waha ? 'WAHA sandbox listening' : 'WhatsApp Agent pilot started');
        const signal = stopper.signal;
        const tasks = [workerLoop({
          api, pool, inbox, journal, usage, clarifications, conversations, signal, accountId, creatorId, acceptedAt, replyFor, isActive,
        })];
        if (api instanceof WhatsAppAgent) tasks.push(pollLoop(api, accountId, inbox, connection, signal));
        try {
          await Promise.race(tasks);
        } finally {
          stop();
          await Promise.allSettled(tasks);
        }
      } finally {
        await webhook?.close();
      }
    } finally {
      connection.release(true);
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await releasePrivacyRuntime?.();
    await pool.end();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 1 || args[0] !== '--waha')) throw new WhatsAppPilotError('Use the official command or start:waha-pilot.');
    await main(args[0] === '--waha');
  } catch (error) {
    console.error(error instanceof WhatsAppPilotError || error instanceof PrivacyRestoreGateError
      ? error.message : 'WhatsApp pilot could not start or continue. Check configuration and PostgreSQL.');
    process.exitCode = 1;
  }
}
