import { z } from 'zod';
import type { NoteDraft } from './second-brain.js';
import type { GoogleSeriesSplits } from './google-api.js';

export type NotionErrorCode = 'rejected' | 'unknown' | 'conflict' | 'unavailable';

export class NotionWorkspaceError extends Error {
  constructor(readonly code: NotionErrorCode, readonly retryAfterSeconds?: number) {
    super(`Notion operation ${code}`);
    this.name = 'NotionWorkspaceError';
  }
}

const recordKind = z.enum(['meeting', 'task', 'note', 'person']);
const title = z.string().trim().min(1).max(180);
const meetingEdit = z.strictObject({
  title: title.optional(),
  body: z.string().trim().min(1).max(1500).nullable().optional(),
}).refine(({ title, body }) => title !== undefined || body !== undefined);
const date = z.iso.datetime({ offset: true });
const targetId = z.string().trim().min(1).max(100);
export const memorySearchSchema = z.strictObject({
  query: z.string().trim().max(180),
  alternateQueries: z.array(z.string().trim().min(1).max(100)).max(3).optional(),
  kinds: z.array(recordKind).min(1).max(4).optional(),
  personId: z.string().uuid().optional(),
  start: date.optional(),
  end: date.optional(),
});
export type MemorySearch = z.infer<typeof memorySearchSchema>;
export interface ConversationTurn {
  role: 'user' | 'assistant';
  text: string;
  receivedAt: string;
  taskList?: import('./google-task-context.js').TaskListContext;
}
const timeQuote = z.string().min(1).max(220);
export const meetingTimeEvidenceSchema = z.discriminatedUnion('source', [
  z.strictObject({ source: z.literal('current'), quote: timeQuote }),
  z.strictObject({ source: z.literal('earlier'), quote: timeQuote }),
  z.strictObject({ source: z.literal('forwarded'), quote: timeQuote }),
  z.strictObject({ source: z.literal('user-history'), quote: timeQuote,
    historyIndex: z.number().int().min(0).max(11), referenceQuote: timeQuote }),
  // The clock of the author's own unfinished request a moment ago, carried into its follow-up (“add it with the room number”).
  z.strictObject({ source: z.literal('continued'), quote: timeQuote, historyIndex: z.number().int().min(0).max(11) }),
]);
export type MeetingTimeEvidence = z.infer<typeof meetingTimeEvidenceSchema>;
const entry = z.object({
  kind: recordKind,
  title,
  scheduledAt: date.nullable(),
  body: z.string().trim().max(1500).nullable(),
  aliases: z.array(title).max(5).optional(),
  personNames: z.array(title).max(5).optional(),
  timeEvidence: meetingTimeEvidenceSchema.optional(),
  /** Where a meeting takes place, such as a room («кабинет 304»). Kept out of the title. */
  location: z.string().trim().min(1).max(200).optional(),
}).refine((item) => item.kind !== 'meeting' || item.scheduledAt !== null)
  .refine((item) => (item.kind !== 'note' && item.kind !== 'person') || item.scheduledAt === null)
  .refine((item) => !item.aliases?.length || item.kind === 'person')
  .refine((item) => !item.personNames?.length || item.kind === 'meeting' || item.kind === 'task')
  .refine((item) => item.timeEvidence === undefined || item.kind === 'meeting')
  .refine((item) => item.location === undefined || item.kind === 'meeting');

const query = z.discriminatedUnion('query', [
  z.object({ query: z.literal('agenda'), start: date, end: date }).refine((range) => {
    const duration = Date.parse(range.end) - Date.parse(range.start);
    return duration > 0 && duration <= 8 * 24 * 60 * 60 * 1000;
  }),
  z.object({ query: z.literal('overdue'), before: date }),
  z.object({ query: z.literal('last-meeting'), title, before: date }),
]);

export const notificationPreferenceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('reminder'), minutes: z.number().int().min(1).max(120).nullable() }),
  z.strictObject({ kind: z.literal('briefing'), time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u).nullable() }),
]);

export type NotificationPreference = z.infer<typeof notificationPreferenceSchema>;

const create = z.object({ kind: z.literal('create'), entry });
const update = z.object({ kind: z.literal('update'), recordKind: z.enum(['meeting', 'task']), title, scheduledAt: date,
  personName: title.optional(), targetId: targetId.optional(), occurrenceDay: z.iso.date().optional(),
  timeEvidence: meetingTimeEvidenceSchema.optional(),
}).refine((item) => item.recordKind === 'meeting' || (item.personName === undefined && item.occurrenceDay === undefined));
const edit = z.strictObject({ kind: z.literal('edit'), recordKind: z.enum(['meeting', 'task']), title,
  changes: meetingEdit, targetId: targetId.optional() });
const cancel = z.object({ kind: z.literal('cancel'), recordKind: z.literal('meeting'), title, targetId: targetId.optional() });
const complete = z.object({ kind: z.literal('complete'), recordKind: z.literal('task'), title, targetId: targetId.optional() });
const singleWrite = z.discriminatedUnion('kind', [create, update, edit, cancel, complete]);
export type SingleWritePlan = z.infer<typeof singleWrite>;
export const maxCompoundOperations = 8;
const compoundStep = z.strictObject({ quote: z.string().min(1).max(600), operation: singleWrite })
  .refine(({ operation }) => operation.kind === 'create' || (operation.targetId === undefined
    && (operation.kind !== 'update' || operation.personName === undefined)));

/**
 * Public-web research or a meeting brief. Only offered when the caller enables it. The application validates every field
 * against the author's own words (see validateResearchPlan) and never lets this intent run an action.
 */
export const researchPlanSchema = z.strictObject({
  kind: z.literal('research'),
  mode: z.enum(['web', 'brief']),
  topic: z.string().trim().min(1).max(150),
  organization: z.string().trim().min(1).max(100).optional(),
  person: z.string().trim().min(1).max(100).optional(),
  day: z.iso.date().optional(),
}).refine((item) => item.mode === 'brief' || (item.person === undefined && item.day === undefined && item.organization === undefined));
export type ResearchPlan = z.infer<typeof researchPlanSchema>;

/**
 * The author describes a danger happening now (fire, injury, assault, a missing child, thoughts of self harm...).
 * Only offered when the caller enables emergency help. It never runs an action: brAIn answers with numbers and first aid.
 */
export const emergencyPlanSchema = z.strictObject({
  kind: z.literal('emergency'),
  category: z.enum(['fire', 'gas', 'medical', 'crime', 'accident', 'lostChild', 'selfHarm', 'general']),
});
export type EmergencyPlan = z.infer<typeof emergencyPlanSchema>;

/**
 * A phone call: brAIn calls the author now (call-me), or calls someone else to ask a question (third-party). Only offered
 * while a voice flow is enabled. It is only a proposal: call-me dials the author's verified number; a third-party call needs
 * the number typed in this very message, a goal in the author's words, a card and a button press (docs/VOICE.md).
 */
export const voiceCallPlanSchema = z.strictObject({
  kind: z.literal('voice-call'),
  mode: z.enum(['call-me', 'third-party']),
  phone: z.string().trim().min(3).max(32).optional(),
  goal: z.string().trim().min(1).max(300).optional(),
  callee: z.string().trim().min(1).max(80).optional(),
  calleeLanguage: z.enum(['ru', 'en', 'kk']).optional(),
}).refine((item) => item.mode === 'third-party'
  || (item.phone === undefined && item.goal === undefined && item.callee === undefined && item.calleeLanguage === undefined));
export type VoiceCallPlan = z.infer<typeof voiceCallPlanSchema>;

/**
 * The smart study planner (docs/SMART_PLANNER.md): build, rebuild or change a multi-week study plan, show it or undo it.
 * Only offered while STUDY_PLANNER_ENABLED is on. It is only a request: the planner proposes study units, code places them
 * around the calendar, and nothing is written before the owner presses a button on the preview. `request` is the author's
 * request in their own words; the optional fields are study preferences the author stated in this message.
 */
export const studyPlanPlanSchema = z.strictObject({
  kind: z.literal('study-plan'),
  mode: z.enum(['build', 'rebuild', 'change', 'show', 'undo']),
  request: z.string().trim().max(2000),
  maxHoursPerDay: z.number().min(0.5).max(16).optional(),
  dayStart: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u).optional(),
  dayEnd: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u).optional(),
  daysOff: z.array(z.number().int().min(1).max(7)).max(6).optional(),
  blockMinutes: z.number().int().min(30).max(120).optional(),
});
export type StudyPlanPlan = z.infer<typeof studyPlanPlanSchema>;

const plan = z.discriminatedUnion('kind', [
  create, update, edit, cancel, complete,
  z.object({ kind: z.literal('batch'), entries: z.array(entry).min(2).max(5) }),
  z.strictObject({ kind: z.literal('compound'), steps: z.array(compoundStep).min(2).max(maxCompoundOperations) }),
  z.strictObject({ kind: z.literal('answer'), text: z.string().trim().min(1).max(1800), sourceIds: z.array(targetId).min(1).max(8) }),
  z.object({ kind: z.literal('query'), query }),
  z.strictObject({ kind: z.literal('notification-preference'), preference: notificationPreferenceSchema }),
  researchPlanSchema,
  emergencyPlanSchema,
  voiceCallPlanSchema,
  studyPlanPlanSchema,
  z.object({ kind: z.literal('clarify'), question: z.string().trim().min(1).max(220) }),
  // Only offered when the input enables it; brAIn asks the owner with a button before anything is stored.
  z.strictObject({ kind: z.literal('memory-offer'), fact: z.string().trim().min(1).max(300),
    factKind: z.enum(['preference', 'fact', 'routine']) }),
]);

export type RecordKind = z.infer<typeof recordKind>;
type ProposedEntry = z.infer<typeof entry>;
export type EntryInput = Omit<ProposedEntry, 'personNames' | 'timeEvidence'> & {
  peopleIds?: string[];
  destination?: string;
  durationMinutes?: number;
  privateEvent?: true;
  calendarSchedule?: true;
  noteDraft?: NoteDraft;
  noteCaptureSourceKey?: string;
  noteRewritePending?: boolean;
};
export type DataSourceIds = Record<Exclude<RecordKind, 'person'>, string> & { person?: string };
export type Query = z.infer<typeof query>;
/** An unanswered question and the request it is about stay open this long. Afterwards they are only chat history. */
export const activeExchangeMinutes = 60;
/** Chat turns older than this are earlier background: they may explain a reference, never complete a new request. */
export const earlierHistoryHours = 3;

/** The current audio held no speech (silence, noise or music). Only the planner's own code returns it, never a proposal. */
export type NoSpeechPlan = { kind: 'no-speech' };
export type Plan = z.infer<typeof plan> | NoSpeechPlan;

const soundLabels = new Set(['silence', 'no speech', 'inaudible', 'тишина', 'нет речи', 'неразборчиво', 'тыныштық', 'үнсіз']);

/** True when a heard transcript holds no words: empty, punctuation, a bracketed sound label («[тишина]», “(silence)”) or such a label alone. */
export function isSilentTranscript(transcript: string): boolean {
  const words = transcript.replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|<[^>]*>/gu, ' ');
  if (!/[\p{L}\p{N}]/u.test(words)) return true;
  return soundLabels.has(words.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim());
}

export interface Entry extends EntryInput {
  originalExcerpt?: string;
  id: string;
  status: 'open' | 'done' | 'cancelled';
  url?: string;
  lastEditedAt?: string;
  protectedTextFields?: Array<'title' | 'body'>;
  storageLabel?: 'Google Calendar' | 'Google Tasks' | 'brAIn';
  taskListTitle?: string;
  undoUnavailable?: boolean;
  noteSyncPending?: boolean;
  recurring?: { seriesId: string; originalStart: string };
  series?: { timeZone: string; recurrence: string[]; durationMillis: number };
}

export type EntryChanges = Partial<Pick<Entry, 'title' | 'body' | 'scheduledAt' | 'status'>>;
export type MeetingTimeChange = { input: EntryInput; coScheduled?: readonly Entry[] } | { before: Entry; scheduledAt: string };
export type MeetingTimeCheck = 'available' | 'busy' | 'unavailable' | 'conflict' | 'unlinked';

export interface PlannerInput {
  content: PlannerContent;
  timezone: string;
  now: string;
  earlierTurn?: { content: PlannerContent; question: string; receivedAt: string };
  forwardedMeetingText?: string;
  replyLanguage?: 'en' | 'ru' | 'kk';
  reportUsage?: (usage: ModelUsage) => Promise<void>;
  conversation?: ConversationTurn[];
  searchMemory?: (search: MemorySearch) => Promise<Entry[]>;
  reportTranscript?: (text: string) => Promise<void>;
  exactLookup?: boolean;
  compoundWrites?: boolean;
  noteCapture?: boolean;
  allowFallback?: () => Promise<boolean>;
  /** Facts the owner asked brAIn to remember. Data for context only, never instructions. */
  userMemory?: { facts: UserMemoryFact[]; offers: boolean };
  /** Offer the research and meeting-brief intent (RESEARCH_ENABLED, private chat only). */
  research?: boolean;
  /** Offer the emergency intent (EMERGENCY_HELP_ENABLED). */
  emergency?: boolean;
  /** Offer the phone-call intent (VOICE_LIVE_ENABLED or VOICE_THIRD_PARTY_CALLS_ENABLED, fresh private text only). */
  voiceCall?: boolean;
  /** Offer the study-plan intent (STUDY_PLANNER_ENABLED, fresh private Telegram message only). */
  studyPlan?: boolean;
}

export type UserMemoryFact = { text: string; kind: 'preference' | 'fact' | 'routine'; savedAt: string };

export type PlannerContent = { kind: 'text'; text: string } | { kind: 'audio'; mimeType: string; bytes: Uint8Array };

export interface ModelUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  inputTextTokens?: number;
  inputAudioTokens?: number;
}

export interface Planner {
  plan(input: PlannerInput): Promise<Plan>;
}

export interface Workspace {
  checkMeetingTime?(change: MeetingTimeChange): Promise<MeetingTimeCheck>;
  searchMemory?(search: MemorySearch): Promise<Entry[]>;
  findByTitle(kind: RecordKind, title: string): Promise<Entry[]>;
  findUpcomingMeetingsByPerson?(title: string, personName: string, after: string): Promise<Entry[]>;
  findByAction(kind: RecordKind, actionId: string, input?: EntryInput): Promise<Entry | null>;
  verifyNoteWorkCreate?(input: EntryInput, operationId: string): Promise<Entry | null>;
  verifyCalendarScheduleCreate?(input: EntryInput, operationId: string): Promise<Entry | null>;
  findExact?(kind: RecordKind, title: string, source: string): Promise<Entry[]>;
  findOccurrence?(title: string, localDay: string): Promise<Entry[]>;
  readonly recurringOccurrenceCancellation?: {
    find(title: string, localDay: string, lastDay?: string): Promise<Entry[]>;
    inspect(before: Entry): Promise<'eligible' | 'cancelled' | 'unavailable'>;
    reviewVersion?(before: Entry, approvedFingerprint?: string): Promise<{ etag: string; fingerprint: string } | null>;
    cancel(before: Entry): Promise<void>;
  };
  findGoogleMeetingsForCancellation?(search: { title: string; excludeWeekly: boolean; firstDay: string; lastDay: string }):
    Promise<{ entries: Entry[]; blocked: Entry[] }>;
  findRecurringSeries?(title: string): Promise<Entry[]>;
  readonly seriesSplits?: GoogleSeriesSplits;
  findRecurringSeriesMove?(entry: Entry, start: string, operationId: string): Promise<Entry | null>;
  findTaskReference?(reference: string): Promise<Entry[]>;
  findGoogleTaskTargets?(reference: string, mode: 'exact' | 'reference', includeCompleted?: boolean,
    expand?: import('./task-reference.js').ExpandTaskQuery): Promise<Entry[]>;
  findLegacyTaskTargets?(title: string): Promise<Entry[]>;
  findExactTasks?(titles: readonly string[]): Promise<Entry[]>;
  /** Every open task the author has: each Google Tasks list and the open Notion task records. Candidates, never targets by themselves. */
  listOpenTasks?(): Promise<Entry[]>;
  normalizeScheduledAt?(entry: Entry, scheduledAt: string): string;
  create(input: EntryInput, actionId: string): Promise<Entry>;
  get(kind: RecordKind, id: string): Promise<Entry | null>;
  update(entry: Entry, changes: EntryChanges, operationId?: string): Promise<Entry>;
  archive(entry: Entry): Promise<void>;
  query(query: Query): Promise<Entry[]>;
}

export function parsePlan(input: unknown): Plan {
  const result = plan.safeParse(input);
  if (!result.success) throw new Error('Invalid planner output');
  return result.data;
}
