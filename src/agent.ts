import { workspaceEvent, type ActionData, type Journal, type JournalAction, type Mutation, type MutationResult } from './action-journal.js';
import type { ConversationTurn, Entry, EntryChanges, EntryInput, ModelUsage, NotificationPreference, Plan, Planner, PlannerInput, Workspace } from './agent-contracts.js';
import { agentMessages, type AgentMessages } from './agent-messages.js';
import type { ChannelEvent } from './channels.js';
import type { Clarifications, PendingQuestion } from './clarifications.js';
import type { Conversations } from './conversation-memory.js';
import { NotionWorkspaceError, notificationPreferenceSchema } from './agent-contracts.js';
import { isForwardedMeetingRequest, maxForwardedMeetingTextLength } from './forwarded-meeting.js';
import { explicitMutationRecordKind, explicitMutationTitle } from './explicit-mutation-target.js';
import { googleFollowupTarget, parseGoogleMeetingFollowup } from './google-meeting-followup.js';
import { JobLeaseLostError } from './job-lease.js';
import { hasSupportedMeetingTime } from './meeting-time-evidence.js';
import { decideWrite } from './write-policy.js';

export interface AgentReply {
  text: string;
  buttons?: { text: string; data: string }[];
}

export interface AgentAccount {
  workspace: Workspace;
  timezone: string;
  workspaceKey?: string;
  subjectKey?: string;
  supportsPeople?: boolean;
  language?: PlannerInput['replyLanguage'];
  allowModel?: () => Promise<boolean>;
  isActive?: () => Promise<boolean>;
  checkLease?: () => Promise<void>;
  reportUsage?: (usage: ModelUsage) => Promise<void>;
  requireApproval?: boolean;
  proposeNotification?: (preference: NotificationPreference) => Promise<AgentReply>;
  directPlan?: Plan;
  prepareCreate?: (entry: EntryInput, source: { content: PlannerInput['content']; transcript?: string; receivedAt: string; single: boolean }) =>
    Promise<EntryInput | { question: string }>;
  privateReplies?: boolean;
  linkPeople?: boolean;
}

type VoiceLoader = (fileId: string) => Promise<{ bytes: Uint8Array; mimeType: string }>;
type Question = { question: string };

const decisionPattern = /^([cdu]):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?::([0-4]))?$/;
const asReply = (text: string): AgentReply => ({ text });
const normalizeName = (name: string) => name.normalize('NFKC').trim().toLowerCase();
const messageLanguage = (text: string): NonNullable<PlannerInput['replyLanguage']> => /[әғқңөұүһі]/iu.test(text)
  ? 'kk' : /[а-яё]/iu.test(text) ? 'ru' : 'en';
const mutationKinds = ['update', 'edit', 'cancel', 'complete'] as const;

function sameSet(left: string[] | undefined, right: string[] | undefined): boolean {
  return JSON.stringify([...(left ?? [])].sort()) === JSON.stringify([...(right ?? [])].sort());
}

function equalTime(left: string | null, right: string | null): boolean {
  return left === right || (left !== null && right !== null && Date.parse(left) === Date.parse(right));
}

function sameEntry(left: Entry, right: Entry): boolean {
  return left.id === right.id && left.title === right.title && left.kind === right.kind && left.body === right.body
    && left.status === right.status && equalTime(left.scheduledAt, right.scheduledAt)
    && sameSet(left.peopleIds, right.peopleIds) && sameSet(left.aliases, right.aliases)
    && sameSet(left.protectedTextFields, right.protectedTextFields)
    && (!right.lastEditedAt || left.lastEditedAt === right.lastEditedAt);
}

function describe(entry: EntryInput, timezone: string, locale: string): string {
  if (!entry.scheduledAt) return entry.title;
  const dateOnly = !entry.scheduledAt.includes('T');
  const start = new Intl.DateTimeFormat(locale, {
    timeZone: dateOnly ? 'UTC' : timezone, weekday: 'short', day: 'numeric', month: 'short',
    ...(dateOnly ? {} : { hour: '2-digit', minute: '2-digit' }),
  }).format(new Date(entry.scheduledAt));
  return `${entry.title} · ${start}`;
}

function matchesCreation(actual: Entry, expected: EntryInput): boolean {
  return actual.kind === expected.kind && actual.title === expected.title && actual.status === 'open'
    && equalTime(actual.scheduledAt, expected.scheduledAt) && (actual.body ?? '') === (expected.body ?? '')
    && sameSet(actual.peopleIds, expected.peopleIds) && sameSet(actual.aliases, expected.aliases);
}

function withChange(mutation: Extract<Mutation, { kind: 'change' }>): Entry {
  return { ...mutation.before, ...mutation.changes };
}

function withResult(action: JournalAction, index: number, result: MutationResult): ActionData {
  const results = [...action.results];
  results[index] = result;
  return { approval: action.approval, confirmBy: action.confirmBy, mutations: action.mutations, results,
    ...(action.requestReceivedAt ? { requestReceivedAt: action.requestReceivedAt } : {}) };
}

export class BrainAgent {
  constructor(private readonly planner: Planner, private readonly journal: Journal, private readonly clock = Date.now,
    private readonly clarifications?: Clarifications, private readonly conversations?: Conversations) {}

  async respond(event: ChannelEvent, account: AgentAccount, loadVoice: VoiceLoader): Promise<AgentReply> {
    const direct = event.provenance === 'direct' && event.input.kind !== 'decision';
    if (!direct || !this.conversations || (account.isActive && !await account.isActive())) {
      return this.#respond(event, account, loadVoice);
    }
    await account.checkLease?.();
    const scope = workspaceEvent(account.subjectKey ? { ...event, subjectKey: account.subjectKey } : event, account.workspaceKey);
    const conversation = await this.conversations.recent(scope);
    let userText = event.input.kind === 'text' ? event.input.text : undefined;
    const reply = await this.#respond(event, account, loadVoice, {
      conversation,
      reportTranscript: async (text) => { userText = text; },
    });
    await account.checkLease?.();
    if (userText?.trim()) await this.conversations.save(scope, userText,
      account.privateReplies ? '[Reply delivered]' : reply.text);
    return reply;
  }

  async #respond(event: ChannelEvent, account: AgentAccount, loadVoice: VoiceLoader,
    context?: { conversation: ConversationTurn[]; reportTranscript: (text: string) => Promise<void> }): Promise<AgentReply> {
    const configuredLanguage = account.language;
    account = { ...account, language: configuredLanguage ?? (event.input.kind === 'text' ? messageLanguage(event.input.text) : undefined) };
    let messages = agentMessages(account.language);
    if (account.isActive && !await account.isActive()) return asReply(messages.inactive);
    const { forwardedMeetingText: attachment, ...message } = event;
    const importCommand = event.provider === 'telegram' && event.provenance === 'direct' && event.input.kind === 'text'
      && isForwardedMeetingRequest(event.input.text);
    const invite = importCommand && attachment?.length && attachment.length <= maxForwardedMeetingTextLength ? attachment : undefined;
    const request = invite ? { ...message, forwardedMeetingText: invite } : message;
    const actionEvent = workspaceEvent(account.subjectKey ? { ...request, subjectKey: account.subjectKey } : request, account.workspaceKey);
    if (event.input.kind === 'decision') return this.#decision(actionEvent, account);
    if (event.provenance !== 'direct') return asReply(event.provider === 'telegram' && event.input.kind === 'text'
      ? messages.forwardedMeetingHelp : messages.forwarded);
    if (importCommand && !invite) return asReply(messages.forwardedMeetingHelp);
    if (event.input.kind === 'text' && /^\/(start|help)(?:@[\w_]+)?(?:\s|$)/u.test(event.input.text.trim())) {
      return asReply(messages.welcome(account.timezone));
    }

    const existing = await this.journal.find(actionEvent);
    if (existing) return this.#run(existing, account);

    const moveTime = event.input.kind === 'text' && !invite && !account.directPlan && account.workspace.findExact
      ? parseGoogleMeetingFollowup(event.input.text) : null;
    const latestAction = moveTime && context ? (await this.journal.recent?.(actionEvent))?.[0] : undefined;
    const followup = moveTime && latestAction ? googleFollowupTarget(moveTime, latestAction,
      context?.conversation.findLast((turn) => turn.role === 'user'), event.receivedAt, account.timezone) : null;
    const directPlan: Plan | undefined = account.directPlan ?? (followup ? {
      kind: 'update', recordKind: 'meeting', title: followup.before.title, targetId: followup.before.id, scheduledAt: followup.scheduledAt,
    } : undefined);
    const claimed = await this.clarifications?.claim(actionEvent);
    if (claimed?.sameRequest) return asReply(claimed.question);
    const pending = invite ? undefined : claimed;
    if (moveTime && !followup) return this.#clarify(actionEvent, messages.meetingReferenceNeeded, messages, pending);
    if (!directPlan && account.allowModel && !await account.allowModel()) {
      if (claimed) await this.clarifications?.release?.(actionEvent);
      return asReply(messages.rateLimited);
    }
    const content = await this.#content(event.input, loadVoice);
    const now = event.receivedAt;
    const input: PlannerInput = { content, timezone: account.timezone, now };
    const explicitAction = content.kind === 'text'
      ? mutationKinds.find((kind) => explicitMutationTitle(content.text, kind) !== null) : undefined;
    if (account.allowModel) input.allowFallback = account.allowModel;
    if (account.workspace.findExact) input.exactLookup = true;
    if (account.prepareCreate) input.noteCapture = true;
    let heardText: string | undefined;
    if (context) {
      input.conversation = context.conversation;
    }
    input.reportTranscript = async (text) => {
      if (heardText !== undefined) return;
      heardText = text;
      await context?.reportTranscript(text);
      if (!configuredLanguage) {
        account.language = messageLanguage(text);
        messages = agentMessages(account.language);
        input.replyLanguage = account.language;
      }
    };
    const memory = new Map<string, Entry>();
    if (followup) memory.set(followup.before.id, followup.before);
    if (account.workspace.searchMemory && !(explicitAction && account.workspace.findExact)) {
      input.searchMemory = async (search) => {
        await account.checkLease?.();
        if (account.isActive && !await account.isActive()) return [];
        const results = await account.workspace.searchMemory!(search);
        const bounded = results.slice(0, 40);
        for (const entry of bounded) if (memory.has(entry.id) || memory.size < 40) memory.set(entry.id, entry);
        return bounded.filter((entry) => memory.has(entry.id));
      };
    }
    if (account.reportUsage) input.reportUsage = account.reportUsage;
    if (account.language) input.replyLanguage = account.language;
    const forwardedMeetingText = invite ?? (event.provider === 'telegram' ? pending?.forwardedMeetingText : undefined);
    if (forwardedMeetingText) input.forwardedMeetingText = forwardedMeetingText;
    if (pending) input.earlierTurn = { content: await this.#content(pending.input, loadVoice),
      question: pending.question, receivedAt: pending.receivedAt };
    let plan = directPlan ?? await this.planner.plan(input);
    if (explicitAction && plan.kind !== explicitAction && plan.kind !== 'clarify') {
      return this.#clarify(actionEvent, messages.instructionNeeded, messages, pending);
    }
    if (forwardedMeetingText) {
      if (plan.kind !== 'create' || plan.entry.kind !== 'meeting') {
        return this.#clarify(actionEvent, messages.forwardedMeetingClarify, messages, pending);
      }
      const { title, scheduledAt, timeEvidence } = plan.entry;
      plan = { kind: 'create', entry: { kind: 'meeting', title, scheduledAt, body: null,
        ...(timeEvidence ? { timeEvidence } : {}) } };
    }
    if (plan.kind === 'clarify') return this.#clarify(actionEvent, plan.question, messages, pending);
    if (plan.kind === 'answer') {
      const sources = plan.sourceIds.map((id) => memory.get(id));
      if (sources.some((entry) => !entry)) return this.#clarify(actionEvent, messages.noRecords, messages, pending);
      const links = sources.filter((entry): entry is Entry => Boolean(entry?.url)).slice(0, 3)
        .map((entry) => entry.url).join('\n');
      return asReply(links ? `${plan.text}\n${links}` : plan.text);
    }
    if (plan.kind === 'notification-preference') {
      if (!account.proposeNotification) return asReply(messages.notificationUnsupported);
      const preference = notificationPreferenceSchema.safeParse(plan.preference);
      if (!preference.success) return asReply(messages.instructionNeeded);
      if (!account.isActive || !await account.isActive()) return asReply(messages.inactive);
      return account.proposeNotification(preference.data);
    }
    if (plan.kind === 'query') {
      let entries: Entry[];
      try {
        entries = await account.workspace.query(plan.query);
      } catch (error) {
        if (error instanceof NotionWorkspaceError && error.code === 'conflict' && plan.query.query === 'last-meeting') {
          return this.#clarify(actionEvent, messages.ambiguousContactQuery, messages, pending);
        }
        throw error;
      }
      if (!entries.length) return asReply(messages.noRecords);
      return asReply(entries.slice(0, 10).map((entry) => `• ${describe(entry, account.timezone, messages.locale)}`).join('\n'));
    }

    if (input.searchMemory && !account.workspace.findExact && (plan.kind === 'update' || plan.kind === 'edit' || plan.kind === 'cancel' || plan.kind === 'complete')
      && !plan.targetId) return this.#clarify(actionEvent, messages.recordMissing(plan.title), messages, pending);
    if (plan.kind === 'create' || plan.kind === 'batch') {
      const entries = plan.kind === 'create' ? [plan.entry] : plan.entries;
      const earlierText = input.earlierTurn?.content.kind === 'text' ? input.earlierTurn.content.text
        : input.earlierTurn ? input.conversation?.find((turn) => turn.role === 'user'
          && Date.parse(turn.receivedAt) === Date.parse(input.earlierTurn!.receivedAt))?.text : undefined;
      const unsupported = entries.find((entry) => entry.kind === 'meeting' && !hasSupportedMeetingTime({
        scheduledAt: entry.scheduledAt, evidence: entry.timeEvidence, timezone: account.timezone, now,
        currentText: content.kind === 'text' ? content.text : heardText,
        earlierText, earlierReceivedAt: input.earlierTurn?.receivedAt,
        conversation: input.conversation?.slice(-12), forwardedText: forwardedMeetingText,
      }));
      if (unsupported) return this.#clarify(actionEvent, messages.meetingTimeNeeded(unsupported.title), messages, pending);
    }
    const mutations = await this.#mutations(plan, account, now, memory, content.kind === 'text' ? content.text : heardText,
      followup?.before);
    if (typeof mutations === 'string') return asReply(mutations);
    if (!Array.isArray(mutations)) return this.#clarify(actionEvent, mutations.question, messages, pending);
    const decision = decideWrite({
      subscriptionActive: true, senderAuthorized: true, origin: event.provenance, intent: 'clear-user-command',
      validatedFieldsAndTarget: true, recordCount: mutations.length,
      operation: plan.kind === 'batch' ? 'create' : plan.kind === 'edit' ? 'update' : plan.kind,
    });
    if (decision !== 'execute' && decision !== 'confirm') return asReply(messages.instructionNeeded);
    if (account.prepareCreate) {
      for (const mutation of mutations) {
        if (mutation.kind === 'create') {
          const prepared = await account.prepareCreate(mutation.input, { content, transcript: heardText, receivedAt: now,
            single: plan.kind === 'create' });
          if ('question' in prepared) return this.#clarify(actionEvent, prepared.question, messages, pending);
          mutation.input = prepared;
        }
      }
    }
    const action = await this.journal.prepare(actionEvent, {
      approval: decision === 'confirm' || plan.kind === 'batch' || account.requireApproval ? 'pending' : 'accepted',
      confirmBy: this.clock() + 10 * 60_000,
      ...(account.workspace.findExact ? { requestReceivedAt: event.receivedAt } : {}),
      mutations,
      results: mutations.map(() => ({ stage: 'prepared' })),
    });
    return this.#run(action, account);
  }

  async #clarify(event: ChannelEvent, question: string, messages: AgentMessages, pending?: PendingQuestion | null): Promise<AgentReply> {
    if (pending && !this.conversations) return asReply(messages.fullRequestNeeded);
    await this.clarifications?.save(event, question);
    return asReply(question);
  }

  async #content(input: Exclude<ChannelEvent['input'], { kind: 'decision' }>, load: VoiceLoader): Promise<PlannerInput['content']> {
    if (input.kind === 'text') return input;
    const audio = await load(input.fileId);
    return { kind: 'audio', ...audio };
  }

  async #mutations(plan: Exclude<Plan, { kind: 'query' | 'clarify' | 'notification-preference' | 'answer' }>, account: AgentAccount,
    now: string, memory: Map<string, Entry>, directText?: string, recentMeeting?: Entry): Promise<Mutation[] | string | Question> {
    const { workspace } = account;
    const messages = agentMessages(account.language);
    if (plan.kind === 'create' || plan.kind === 'batch') {
      const entries = plan.kind === 'create' ? [plan.entry] : plan.entries;
      if (entries.some((entry) => entry.kind === 'meeting' && entry.scheduledAt && Date.parse(entry.scheduledAt) < Date.parse(now))) {
        return { question: messages.pastMeeting };
      }
      if (!account.supportsPeople) {
        if (entries.some((entry) => entry.kind === 'person')) {
          return messages.noPeople;
        }
        return entries.map(({ personNames, timeEvidence, ...input }) => ({ kind: 'create', input }));
      }
      const mutations: Mutation[] = [];
      const newPeople = new Map<string, number>();
      const existingPeople = new Map<string, Entry>();
      const lookup = (name: string) => workspace.findByTitle('person', name).catch((error: unknown) => {
        if (error instanceof NotionWorkspaceError && error.code === 'conflict') return 'ambiguous' as const;
        throw error;
      });
      for (const entry of entries.filter((item) => item.kind === 'person')) {
        const { personNames, timeEvidence, ...input } = entry;
        const names = [entry.title, ...(entry.aliases ?? [])].map(normalizeName);
        if (names.some((name) => newPeople.has(name) || existingPeople.has(name))) {
          return { question: messages.sharedAlias(entry.title) };
        }
        const matches = await lookup(entry.title);
        if (matches === 'ambiguous' || matches.length > 1) return { question: messages.ambiguousContact(entry.title) };
        if (matches[0]) {
          for (const name of [matches[0].title, ...(matches[0].aliases ?? [])]) existingPeople.set(normalizeName(name), matches[0]);
        } else {
          for (const alias of entry.aliases ?? []) {
            if (normalizeName(alias) === normalizeName(entry.title)) continue;
            const aliasMatches = await lookup(alias);
            if (aliasMatches === 'ambiguous' || aliasMatches.length) return { question: messages.sharedAlias(alias) };
          }
          for (const name of names) newPeople.set(name, mutations.length);
          mutations.push({ kind: 'create', input });
        }
      }
      for (const entry of entries.filter((item) => item.kind !== 'person')) {
        const { personNames, timeEvidence, ...input } = entry;
        const peopleIds = new Set<string>();
        const peopleFrom = new Set<number>();
        const peopleLabels = new Set<string>();
        for (const name of account.linkPeople === false ? [] : personNames ?? []) {
          const normalized = normalizeName(name);
          const position = newPeople.get(normalized);
          if (position !== undefined) {
            peopleFrom.add(position);
            const record = mutations[position];
            if (record?.kind === 'create') peopleLabels.add(record.input.title);
            continue;
          }
          const cached = existingPeople.get(normalized);
          if (cached) {
            peopleIds.add(cached.id);
            peopleLabels.add(cached.title);
            continue;
          }
          const matches = await lookup(name);
          if (matches === 'ambiguous' || matches.length > 1) return { question: messages.ambiguousLink(name) };
          if (matches[0]) {
            existingPeople.set(normalized, matches[0]);
            peopleIds.add(matches[0].id);
            peopleLabels.add(matches[0].title);
          }
        }
        mutations.push({ kind: 'create', input: peopleIds.size ? { ...input, peopleIds: [...peopleIds] } : input,
          ...(peopleFrom.size ? { peopleFrom: [...peopleFrom] } : {}), ...(peopleLabels.size ? { peopleLabels: [...peopleLabels] } : {}) });
      }
      return mutations.length ? mutations : messages.contactsExist;
    }

    const personName = account.supportsPeople && plan.kind === 'update' && plan.recordKind === 'meeting'
      ? plan.personName : undefined;
    let matches: Entry[];
    try {
      let candidates: Entry[] | undefined;
      const authoredTitle = directText && explicitMutationTitle(directText, plan.kind);
      if (authoredTitle) {
        const authoredKind = explicitMutationRecordKind(directText, plan.kind);
        if ((authoredKind && plan.recordKind !== authoredKind) || normalizeName(plan.title) !== normalizeName(authoredTitle)) {
          return { question: messages.recordMissing(authoredTitle) };
        }
        const exact = workspace.findExact
          ? await workspace.findExact(plan.recordKind, authoredTitle, directText)
          : await workspace.findByTitle(plan.recordKind, authoredTitle);
        candidates = exact.filter((entry) => entry.kind === plan.recordKind && normalizeName(entry.title) === normalizeName(authoredTitle));
      } else if (plan.targetId) {
        const retrieved = memory.get(plan.targetId);
        if (!retrieved || retrieved.kind !== plan.recordKind) return { question: messages.recordMissing(plan.title) };
        const current = await workspace.get(plan.recordKind, plan.targetId);
        if (recentMeeting && (!current || !sameEntry(current, recentMeeting))) {
          return { question: messages.meetingReferenceNeeded };
        }
        candidates = current ? [current] : [];
      } else if (workspace.findExact) {
        candidates = directText ? await workspace.findExact(plan.recordKind, plan.title, directText) : [];
      } else {
        candidates = personName
          ? await workspace.findUpcomingMeetingsByPerson?.(plan.title, personName, now)
          : await workspace.findByTitle(plan.recordKind, plan.title);
      }
      if (!candidates) return { question: messages.recordMissing(plan.title) };
      matches = candidates.filter((entry) => entry.status !== 'cancelled');
    } catch (error) {
      if (error instanceof NotionWorkspaceError && error.code === 'conflict') return { question: messages.ambiguousRecord(plan.title) };
      throw error;
    }
    const [before] = matches;
    if (!before) return { question: messages.recordMissing(plan.title) };
    if (matches.length > 1) {
      return { question: messages.ambiguousRecord(plan.title) };
    }
    if (plan.kind === 'update') {
      if (plan.recordKind === 'meeting' && Date.parse(plan.scheduledAt) < Date.parse(now)) {
        return { question: messages.pastMeeting };
      }
      const scheduledAt = workspace.normalizeScheduledAt?.(before, plan.scheduledAt) ?? plan.scheduledAt;
      if (equalTime(before.scheduledAt, scheduledAt)) return messages.timeUnchanged;
      return [{ kind: 'change', before, changes: { scheduledAt } }];
    }
    if (plan.kind === 'edit') {
      const { title, body } = plan.changes;
      const changes: EntryChanges = {};
      if (title !== undefined && title !== before.title) changes.title = title;
      if (body !== undefined && body !== before.body) changes.body = body;
      if (changes.title === undefined && changes.body === undefined) return messages.editUnchanged;
      if (before.protectedTextFields?.some((field) => changes[field] !== undefined)) return messages.editNotionDirectly;
      return [{ kind: 'change', before, changes }];
    }
    if (plan.kind === 'complete' && before.status === 'done') return messages.taskComplete;
    return [{ kind: 'change', before, changes: { status: plan.kind === 'cancel' ? 'cancelled' : 'done' } }];
  }

  async #decision(event: ChannelEvent, account: AgentAccount): Promise<AgentReply> {
    const messages = agentMessages(account.language);
    const match = event.input.kind === 'decision' ? decisionPattern.exec(event.input.data) : null;
    const token = match?.[2];
    if (!match || !token || event.provenance !== 'direct') return asReply(messages.buttonExpired);
    const action = await this.journal.get(event, token);
    if (!action) return asReply(messages.buttonExpired);
    const intent = match[1];
    if (intent === 'u' && match[3] !== undefined) return this.#undo(action, Number(match[3]), account);
    if (intent === 'u' || match[3] !== undefined) return asReply(messages.buttonExpired);
    if (action.approval === 'declined') return asReply(messages.declined);
    if (action.approval === 'accepted') return intent === 'c' ? this.#run(action, account) : asReply(messages.alreadyApproved);
    if (this.clock() > action.confirmBy) return asReply(messages.approvalExpired);
    const saved = await this.journal.save(action, { ...action, approval: intent === 'c' ? 'accepted' : 'declined' });
    if (!saved) return asReply(messages.requestInProgress);
    return this.#run(saved, account);
  }

  async #run(initial: JournalAction, account: AgentAccount): Promise<AgentReply> {
    const messages = agentMessages(account.language);
    let action = initial;
    if (action.approval === 'declined') return asReply(messages.declined);
    if (action.approval === 'pending') {
      if (this.clock() > action.confirmBy) return asReply(messages.approvalExpired);
      const summary = action.mutations.map((item) => {
        if (item.kind === 'create') return [`${messages.add} ${describe(item.input, account.timezone, messages.locale)}`,
          ...(item.input.body ? [`${messages.details}: ${item.input.body}`] : []),
          ...(item.input.aliases?.length ? [`${messages.aliases}: ${item.input.aliases.join(', ')}`] : []),
          ...(item.peopleLabels?.length ? [`${messages.contacts}: ${item.peopleLabels.join(', ')}`] : []),
        ].join('\n  ');
        const verb = item.changes.status === 'cancelled' ? messages.cancel : item.changes.status === 'done' ? messages.complete : messages.update;
        if (item.changes.title !== undefined || item.changes.body !== undefined) {
          const from = item.before;
          return [`${verb} ${describe(from, account.timezone, messages.locale)}`,
            ...(item.changes.title === undefined ? [] : [`${messages.titleLabel}: ${from.title} → ${item.changes.title}`]),
            ...(item.changes.body === undefined ? [] : [`${messages.detailsBefore}: ${from.body ?? messages.emptyDetails}`,
              `${messages.detailsAfter}: ${item.changes.body ?? messages.emptyDetails}`]),
          ].join('\n  ');
        }
        return `${verb} ${describe(withChange(item), account.timezone, messages.locale)}`;
      });
      const includesOtherStorage = action.mutations.some((item) => item.kind === 'create' ? item.input.destination : item.before.storageLabel);
      const prompt = includesOtherStorage
        ? ({ ru: 'Подтвердить изменения?', kk: 'Өзгерістерді растайсыз ба?', en: 'Confirm these changes?' }[account.language ?? 'en'])
        : messages.approvalPrompt;
      const text = `${prompt}\n${summary.map((line) => `• ${line}`).join('\n')}`;
      if (text.length > 3500) return asReply(messages.approvalTooLong);
      return {
        text,
        buttons: [{ text: messages.confirmButton, data: `c:${action.id}` }, { text: messages.declineButton, data: `d:${action.id}` }],
      };
    }

    for (const [index, mutation] of action.mutations.entries()) {
      const result = action.results[index];
      if (result?.stage !== 'prepared' && result?.stage !== 'dispatched') continue;
      const saved = await this.#apply(action, index, mutation, account);
      if (saved === 'inactive') return asReply(messages.inactive);
      if (!saved) return asReply(messages.requestInProgress);
      action = saved;
    }

    const buttons: NonNullable<AgentReply['buttons']> = [];
    const lines = action.results.map((result, index) => {
      const mutation = action.mutations[index];
      const title = mutation?.kind === 'create' ? mutation.input.title : mutation?.before.title ?? '';
      if (result.stage === 'undone') return messages.undone(title);
      if (result.stage === 'conflict') return messages.recordChanged(title);
      if (result.stage === 'rejected') return messages.rejected(title);
      if (result.stage !== 'applied' || !result.after) return messages.unverified(title);
      if (!result.after.undoUnavailable) {
        buttons.push({ text: action.results.length === 1 ? messages.undoButton : messages.undoItemButton(index + 1), data: `u:${action.id}:${index}` });
      }
      const verb = mutation?.kind === 'create' ? messages.added : result.after.status === 'cancelled'
        ? messages.cancelled : result.after.status === 'done' ? messages.completed : messages.updated;
      const { storageLabel, url, noteSyncPending } = result.after;
      return [`${verb} · ${describe(result.after, account.timezone, messages.locale)}${storageLabel ? ` · ${storageLabel}` : ''}`,
        ...(storageLabel && url ? [url] : []),
        ...(mutation?.kind === 'create' && mutation.input.noteRewritePending ? [account.language === 'ru'
          ? 'Сохранён исходный текст. Сейчас редактор недоступен.'
          : account.language === 'kk' ? 'Бастапқы мәтін сақталды. Өңдеу қазір қолжетімсіз.'
            : 'Original text saved. The editor is currently unavailable.'] : []),
        ...(noteSyncPending ? [account.language === 'ru' ? 'Заметка сохранена. Копия в Google Docs пока не подтверждена.'
          : account.language === 'kk' ? 'Жазба сақталды. Google Docs көшірмесі әлі расталмады.'
            : 'Note saved. Its Google Docs copy has not been verified yet.'] : []),
      ].join('\n');
    });
    return { text: lines.join('\n'), buttons };
  }

  async #startWrite(action: JournalAction, index: number, previous: MutationResult, next: MutationResult, account: AgentAccount): Promise<JournalAction | 'inactive' | null> {
    const checkAccess = account.isActive;
    if (checkAccess && !await checkAccess()) return 'inactive';
    const started = await this.journal.save(action, withResult(action, index, next));
    if (!started || !checkAccess) return started;
    let active: boolean;
    try {
      active = await checkAccess();
    } catch (error) {
      await this.journal.save(started, withResult(started, index, previous));
      throw error;
    }
    if (active) return started;
    await this.journal.save(started, withResult(started, index, previous));
    return 'inactive';
  }

  async #apply(action: JournalAction, index: number, mutation: Mutation, account: AgentAccount): Promise<JournalAction | 'inactive' | null> {
    const { workspace } = account;
    if (account.isActive && !await account.isActive()) return 'inactive';
    const actionKey = `${action.id}:${index}`;
    const currentStage = action.results[index]?.stage;
    let input = mutation.kind === 'create' ? mutation.input : undefined;
    if (mutation.kind === 'create' && mutation.peopleFrom?.length) {
      const people = mutation.peopleFrom.map((position) => action.results[position]);
      if (people.some((person) => person?.stage !== 'applied' || person.after?.kind !== 'person')) return action;
      input = { ...mutation.input, peopleIds: [...new Set([...(mutation.input.peopleIds ?? []),
        ...people.flatMap((person) => person?.after?.id ? [person.after.id] : [])])] };
    }
    if (currentStage === 'dispatched') {
      const existing = input ? await workspace.findByAction(input.kind, actionKey, input) : null;
      if (!existing || !input || !matchesCreation(existing, input)) return action;
      return this.journal.save(action, withResult(action, index, { stage: 'applied', after: existing }));
    }

    if (mutation.kind === 'change') {
      const current = await workspace.get(mutation.before.kind, mutation.before.id);
      if (!current || !sameEntry(current, mutation.before)) {
        return this.journal.save(action, withResult(action, index, { stage: 'conflict' }));
      }
    }
    const dispatched = await this.#startWrite(action, index, { stage: 'prepared' }, { stage: 'dispatched' }, account);
    if (!dispatched || dispatched === 'inactive') return dispatched;
    await account.checkLease?.();
    let after: Entry;
    try {
      after = mutation.kind === 'create'
        ? await workspace.create(input ?? mutation.input, actionKey)
        : await workspace.update(mutation.before, mutation.changes);
    } catch (error) {
      if (error instanceof JobLeaseLostError) throw error;
      await account.checkLease?.();
      if (error instanceof NotionWorkspaceError) {
        if (error.code === 'unavailable') {
          await this.journal.save(dispatched, withResult(dispatched, index, { stage: 'prepared' }));
          throw error;
        }
        if (error.code === 'rejected' || error.code === 'conflict') {
          return this.journal.save(dispatched, withResult(dispatched, index, { stage: error.code }));
        }
      }
      const existing = input ? await workspace.findByAction(input.kind, actionKey, input).catch(() => null) : null;
      if (!existing || !input || !matchesCreation(existing, input)) return dispatched;
      after = existing;
    }
    return this.journal.save(dispatched, withResult(dispatched, index, { stage: 'applied', after }));
  }

  async #undo(action: JournalAction, index: number, account: AgentAccount): Promise<AgentReply> {
    const messages = agentMessages(account.language);
    const result = action.results[index];
    const mutation = action.mutations[index];
    if (result?.stage === 'undone') return asReply(messages.alreadyUndone);
    if (!mutation || !result?.after || result.after.undoUnavailable || (result.stage !== 'applied' && result.stage !== 'undoing')) return asReply(messages.undoUnavailable);
    const hasDependents = action.mutations.some((item, position) => item.kind === 'create' && item.peopleFrom?.includes(index)
      && ['applied', 'undoing', 'dispatched'].includes(action.results[position]?.stage ?? ''));
    if (hasDependents) return asReply(messages.undoDependentsFirst);
    if (account.isActive && !await account.isActive()) return asReply(messages.inactive);
    const { after } = result;
    const current = await account.workspace.get(after.kind, after.id);
    if (result.stage === 'undoing') {
      const undone = mutation.kind === 'create' ? !current : current && sameEntry(current, { ...mutation.before, lastEditedAt: undefined });
      if (!undone) return asReply(messages.unverifiedUndo);
      await this.journal.save(action, withResult(action, index, { stage: 'undone' }));
      return asReply(messages.undone(after.title));
    }
    if (!current || !sameEntry(current, after)) return asReply(messages.staleUndo);
    const undoing = await this.#startWrite(action, index, result, { ...result, stage: 'undoing' }, account);
    if (undoing === 'inactive') return asReply(messages.inactive);
    if (!undoing) return asReply(messages.undoInProgress);
    await account.checkLease?.();
    try {
      if (mutation.kind === 'create') {
        await account.workspace.archive(current);
      } else {
        const { before, changes } = mutation;
        await account.workspace.update(current, {
          ...(changes.title !== undefined ? { title: before.title } : {}),
          ...(changes.body !== undefined ? { body: before.body } : {}),
          ...(changes.scheduledAt !== undefined ? { scheduledAt: before.scheduledAt } : {}),
          ...(changes.status !== undefined ? { status: before.status } : {}),
        });
      }
    } catch (error) {
      if (error instanceof JobLeaseLostError) throw error;
      await account.checkLease?.();
      if (error instanceof NotionWorkspaceError
        && (error.code === 'conflict' || error.code === 'rejected' || error.code === 'unavailable')) {
        if (!await this.journal.save(undoing, withResult(undoing, index, result))) return asReply(messages.undoInProgress);
        if (error.code === 'unavailable') throw error;
        return asReply(error.code === 'conflict' ? messages.undoConflict : messages.undoRejected);
      }
      return asReply(messages.unverifiedUndo);
    }
    await this.journal.save(undoing, withResult(undoing, index, { stage: 'undone' }));
    return asReply(messages.undone(after.title));
  }
}
