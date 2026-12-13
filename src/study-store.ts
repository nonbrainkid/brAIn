import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import type { ChannelEvent } from './channels.js';
import type { StudyPlanRequest } from './study-planner.js';
import { studyPreferencesSchema, studySettingsSchema, studyUnitKinds, studyUnitSchema, type StudySettings,
  type StudySettingsInput, type StudyUnitKind } from './study-scheduler.js';
import { almatyDay } from './usage-ledger.js';

/**
 * Storage of the smart study planner (migration 064, docs/SMART_PLANNER.md). Rows belong to one privacy subject (the
 * 64-hex subject_key every per-user store uses) and every statement filters by it, so an id from another person never
 * matches. Titles, topics, notes, summaries and plan requests are sealed with AES-GCM bound to owner and row; ids,
 * timestamps, states and scheduling numbers stay in clear. Erasure: deleteStudyData (called by purgeTelegramSubject).
 */

export const studySources = ['chat', 'file', 'canvas', 'calendar'] as const;
export type StudySource = typeof studySources[number];
export const studyItemKinds = ['exam', 'midterm', 'assignment', 'quiz', 'other'] as const;
export type StudyItemKind = typeof studyItemKinds[number];
export const studyPlanStates = ['previewed', 'active', 'replaced', 'undone', 'declined'] as const;
export type StudyPlanState = typeof studyPlanStates[number];
export const studyBlockStates = ['planned', 'written', 'failed', 'deleted'] as const;
export type StudyBlockState = typeof studyBlockStates[number];

/** Declined, undone and never-confirmed previews are erased this long after their last state change. */
export const studyPlanRetentionDays = 30;
export const maxStudyPlanBlocks = 500;

const subjectKey = z.string().regex(/^[0-9a-f]{64}$/u);
const recordId = z.uuid();
const externalId = z.string().regex(/^[!-~]{1,200}$/u);
const instant = z.iso.datetime({ offset: true });
const title = z.string().trim().min(1).max(200);
const topics = z.array(z.string().trim().min(1).max(200)).max(100);
const notes = z.string().trim().max(4000).nullable();
const googleEventId = z.string().regex(/^[A-Za-z0-9_-]{1,1024}$/u);

export const studyCourseInputSchema = z.strictObject({
  title,
  source: z.enum(studySources),
  /** Canvas course id or another source's id. Omitted keeps the stored one. */
  externalId: externalId.nullable().optional(),
  /** Omitted keeps the stored value; null clears it. */
  examAt: instant.nullable().optional(),
  priority: z.number().int().min(1).max(5).optional(),
  topics: topics.optional(),
  notes: notes.optional(),
});
export type StudyCourseInput = z.input<typeof studyCourseInputSchema>;

export const studyItemInputSchema = z.strictObject({
  courseId: recordId,
  kind: z.enum(studyItemKinds),
  title,
  dueAt: instant,
  source: z.enum(studySources),
  externalId: externalId.nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
});
export type StudyItemInput = z.input<typeof studyItemInputSchema>;

/** The request a plan was built from: the study units, the preferences used, the model summary and the user's words. */
export const studyPlanSnapshotSchema = z.strictObject({
  units: z.array(studyUnitSchema).max(300),
  prefs: studyPreferencesSchema,
  summary: z.string().max(300),
  request: z.string().max(2000).optional(),
});
export type StudyPlanSnapshot = z.output<typeof studyPlanSnapshotSchema>;

/** A scheduled block to store. Extra fields (such as the scheduler's `minutes`) are ignored. */
export const studyPlanBlockInputSchema = z.object({
  unitId: z.string().min(1).max(100),
  /** A study_courses id. */
  courseId: recordId,
  courseTitle: title,
  topic: title,
  kind: z.enum(studyUnitKinds),
  start: instant,
  end: instant,
}).refine((block) => Date.parse(block.end) > Date.parse(block.start), 'A block must end after it starts');
export type StudyPlanBlockInput = z.input<typeof studyPlanBlockInputSchema>;

const sealedCourse = z.strictObject({ title, topics, notes });
const sealedItem = z.strictObject({ title, notes: z.string().max(2000).nullable() });
const sealedBlock = z.strictObject({ unitId: z.string().min(1).max(100), courseTitle: title, topic: title, kind: z.enum(studyUnitKinds) });

export interface StudyCourse {
  id: string;
  title: string;
  source: StudySource;
  externalId: string | null;
  examAt: string | null;
  priority: number;
  topics: string[];
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StudyItem {
  id: string;
  courseId: string;
  kind: StudyItemKind;
  title: string;
  dueAt: string;
  source: StudySource;
  externalId: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StudyPlanBlock {
  planId: string;
  index: number;
  unitId: string;
  courseId: string;
  courseTitle: string;
  topic: string;
  kind: StudyUnitKind;
  start: string;
  end: string;
  state: StudyBlockState;
  googleEventId: string | null;
  updatedAt: string;
}

export interface StudyPlan {
  id: string;
  state: StudyPlanState;
  horizonStart: string;
  horizonEnd: string;
  replacesPlanId: string | null;
  snapshot: StudyPlanSnapshot;
  createdAt: string;
  stateChangedAt: string;
  /** Ordered by index. */
  blocks: StudyPlanBlock[];
}

export type StudyBlockUpdate = { state: 'written'; googleEventId: string } | { state: 'failed' } | { state: 'deleted' };

/** The event that asked for a plan build; retries of the same event are counted once. */
export type StudyBuildEvent = Pick<ChannelEvent, 'provider' | 'accountId' | 'eventId'>;

type Queryable = Pick<PoolClient, 'query'>;
type CourseRow = { id: string; source: StudySource; external_id: string | null; exam_at: Date | null; priority: number;
  sealed_course: Buffer; created_at: Date; updated_at: Date };
type ItemRow = { id: string; course_id: string; kind: StudyItemKind; due_at: Date; source: StudySource; external_id: string | null;
  sealed_item: Buffer; created_at: Date; updated_at: Date };
type PlanRow = { id: string; state: StudyPlanState; horizon_start: Date; horizon_end: Date; replaces_plan_id: string | null;
  sealed_snapshot: Buffer; created_at: Date; state_changed_at: Date };
type BlockRow = { plan_id: string; block_index: number; starts_at: Date; ends_at: Date; course_id: string; state: StudyBlockState;
  google_event_id: string | null; sealed_block: Buffer; updated_at: Date };

const courseColumns = 'id, source, external_id, exam_at, priority, sealed_course, created_at, updated_at';
const itemColumns = 'id, course_id, kind, due_at, source, external_id, sealed_item, created_at, updated_at';
const planColumns = 'id, state, horizon_start, horizon_end, replaces_plan_id, sealed_snapshot, created_at, state_changed_at';
const blockColumns = 'plan_id, block_index, starts_at, ends_at, course_id, state, google_event_id, sealed_block, updated_at';

/** Block states each update may start from. */
const blockTransitions: Record<StudyBlockUpdate['state'], StudyBlockState[]> = {
  written: ['planned', 'failed'],
  failed: ['planned', 'failed'],
  deleted: ['planned', 'written', 'failed'],
};

function derive(key: Buffer, purpose: string): Buffer {
  return Buffer.from(hkdfSync('sha256', key, '', purpose, 32));
}

function owner(subject: string): string {
  return subjectKey.parse(subject);
}

function normalizedTitle(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

const iso = (value: Date) => value.toISOString();

// ---------- background plan builds ----------

export type StudyBuildLanguage = 'en' | 'ru' | 'kk';

/** What the background loop needs to run one accepted build: the inbound event, the request (preferences already saved) and the language. */
export interface StudyBuildJob {
  event: ChannelEvent;
  request: StudyPlanRequest;
  language: StudyBuildLanguage;
}

/** The finished outcome, kept until the owner has been sent it: a reply with its buttons, or the planning model's questions. */
export type StudyBuildResult =
  | { reply: { text: string; buttons?: Array<{ text: string; data: string }> } }
  | { questions: string[]; request: string };

export interface ClaimedStudyBuild {
  /** The keyed owner hash of the row (not the privacy subject). */
  subjectKey: string;
  leaseId: string;
  /** Claims so far, this one included. */
  attempts: number;
  expiresAt: string;
  /** Null when the row could not be read: the loop drops it. */
  job: StudyBuildJob | null;
  result: StudyBuildResult | null;
}

/** 'queued' is a new build, 'duplicate' the same event again (a redelivered message), 'busy' another build of this owner is in flight. */
export type StudyEnqueueOutcome = 'queued' | 'duplicate' | 'busy';

const buildJobSchema = z.object({
  event: z.custom<ChannelEvent>((value) => typeof value === 'object' && value !== null),
  request: z.custom<StudyPlanRequest>((value) => typeof value === 'object' && value !== null),
  language: z.enum(['en', 'ru', 'kk']),
});
const buildResultSchema = z.union([
  z.strictObject({ reply: z.strictObject({ text: z.string().max(8192),
    buttons: z.array(z.strictObject({ text: z.string().max(200), data: z.string().max(200) })).max(10).optional() }) }),
  z.strictObject({ questions: z.array(z.string().max(1000)).max(10), request: z.string().max(2000) }),
]);


function validated<T>(schema: z.ZodType<T, unknown>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`Invalid study ${what}.`);
  return parsed.data;
}

/** Erases every study planner row of one privacy subject. Run inside the erasure transaction (src/telegram-privacy.ts). */
export async function deleteStudyData(client: Queryable, subject: string): Promise<void> {
  const key = owner(subject);
  for (const table of ['study_plan_blocks', 'study_plans', 'study_items', 'study_courses', 'study_preferences', 'study_plan_builds', 'study_plan_jobs']) {
    await client.query(`DELETE FROM ${table} WHERE subject_key = $1`, [key]);
  }
}

export class StudyStore {
  readonly #contentKey: Buffer;
  readonly #identityKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer, private readonly clock: () => Date = () => new Date()) {
    if (key.length !== 32) throw new Error('Invalid study planner key.');
    this.#contentKey = derive(key, 'brAIn study planner storage v1');
    this.#identityKey = derive(key, 'brAIn study planner identity v1');
  }

  // ---------- courses ----------

  /**
   * Creates or updates a course. A course with the same external id (per source), else the same title (ignoring case and
   * spacing), is updated; fields left undefined keep their stored values, null clears them.
   */
  async upsertCourse(subject: string, input: StudyCourseInput): Promise<StudyCourse> {
    const key = owner(subject);
    const course = validated(studyCourseInputSchema, input, 'course');
    const titleKey = this.#digest([key, 'course-title', normalizedTitle(course.title)]);
    return this.#transaction(key, async (client) => {
      let row: CourseRow | undefined;
      if (course.externalId) {
        ({ rows: [row] } = await client.query<CourseRow>(`SELECT ${courseColumns} FROM study_courses
          WHERE subject_key = $1 AND source = $2 AND external_id = $3 FOR UPDATE`, [key, course.source, course.externalId]));
      }
      row ??= (await client.query<CourseRow>(`SELECT ${courseColumns} FROM study_courses WHERE subject_key = $1 AND title_key = $2
        FOR UPDATE`, [key, titleKey])).rows[0];
      const before = row ? this.#course(key, row) : undefined;
      const id = before?.id ?? randomUUID();
      const sealed = this.#seal([key, 'course', id], {
        title: course.title, topics: course.topics ?? before?.topics ?? [], notes: course.notes === undefined ? before?.notes ?? null : course.notes,
      });
      const values = [key, id, titleKey, course.source, course.externalId === undefined ? before?.externalId ?? null : course.externalId,
        course.examAt === undefined ? before?.examAt ?? null : course.examAt, course.priority ?? before?.priority ?? 3, sealed];
      const { rows: [saved] } = before
        ? await client.query<CourseRow>(`UPDATE study_courses SET title_key = $3, source = $4, external_id = $5, exam_at = $6,
            priority = $7, sealed_course = $8, updated_at = statement_timestamp()
          WHERE subject_key = $1 AND id = $2 RETURNING ${courseColumns}`, values)
        : await client.query<CourseRow>(`INSERT INTO study_courses (subject_key, id, title_key, source, external_id, exam_at, priority,
            sealed_course) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${courseColumns}`, values);
      return this.#course(key, saved!);
    });
  }

  /** Courses with an exam first (soonest first), then the rest by creation. */
  async listCourses(subject: string, db: Queryable = this.pool): Promise<StudyCourse[]> {
    const key = owner(subject);
    const { rows } = await db.query<CourseRow>(`SELECT ${courseColumns} FROM study_courses WHERE subject_key = $1
      ORDER BY exam_at ASC NULLS LAST, created_at, id LIMIT 200`, [key]);
    return rows.map((row) => this.#course(key, row));
  }

  async getCourse(subject: string, id: string): Promise<StudyCourse | null> {
    const key = owner(subject);
    if (!recordId.safeParse(id).success) return null;
    const { rows: [row] } = await this.pool.query<CourseRow>(`SELECT ${courseColumns} FROM study_courses
      WHERE subject_key = $1 AND id = $2`, [key, id.toLowerCase()]);
    return row ? this.#course(key, row) : null;
  }

  /** Deletes a course and its dated items. */
  async deleteCourse(subject: string, id: string): Promise<boolean> {
    const key = owner(subject);
    if (!recordId.safeParse(id).success) return false;
    return ((await this.pool.query('DELETE FROM study_courses WHERE subject_key = $1 AND id = $2', [key, id.toLowerCase()])).rowCount ?? 0) > 0;
  }

  // ---------- dated items ----------

  /**
   * Creates or updates a dated item of one of the owner's courses. The same external id (per course and source), else the
   * same course, kind and due time, updates. Throws for a course id the owner does not have.
   */
  async upsertItem(subject: string, input: StudyItemInput): Promise<StudyItem> {
    const key = owner(subject);
    const item = validated(studyItemInputSchema, input, 'item');
    const courseId = item.courseId.toLowerCase();
    return this.#transaction(key, async (client) => {
      const course = await client.query('SELECT 1 FROM study_courses WHERE subject_key = $1 AND id = $2', [key, courseId]);
      if (course.rowCount !== 1) throw new Error('Unknown study course.');
      const { rows: [row] } = item.externalId
        ? await client.query<ItemRow>(`SELECT ${itemColumns} FROM study_items WHERE subject_key = $1 AND course_id = $2 AND source = $3
            AND external_id = $4 FOR UPDATE`, [key, courseId, item.source, item.externalId])
        : await client.query<ItemRow>(`SELECT ${itemColumns} FROM study_items WHERE subject_key = $1 AND course_id = $2 AND kind = $3
            AND due_at = $4::timestamptz AND external_id IS NULL FOR UPDATE`, [key, courseId, item.kind, item.dueAt]);
      const before = row ? this.#item(key, row) : undefined;
      const id = before?.id ?? randomUUID();
      const sealed = this.#seal([key, 'item', id], { title: item.title,
        notes: item.notes === undefined ? before?.notes ?? null : item.notes });
      const values = [key, id, courseId, item.kind, item.dueAt, item.source, item.externalId ?? null, sealed];
      const { rows: [saved] } = before
        ? await client.query<ItemRow>(`UPDATE study_items SET kind = $4, due_at = $5::timestamptz, source = $6, external_id = $7,
            sealed_item = $8, updated_at = statement_timestamp() WHERE subject_key = $1 AND id = $2 AND course_id = $3
          RETURNING ${itemColumns}`, values)
        : await client.query<ItemRow>(`INSERT INTO study_items (subject_key, id, course_id, kind, due_at, source, external_id, sealed_item)
            VALUES ($1, $2, $3, $4, $5::timestamptz, $6, $7, $8) RETURNING ${itemColumns}`, values);
      return this.#item(key, saved!);
    });
  }

  /** Items by due time, optionally of one course and within [from, to). */
  async listItems(subject: string, options: { courseId?: string; from?: Date; to?: Date } = {}): Promise<StudyItem[]> {
    const key = owner(subject);
    if (options.courseId !== undefined && !recordId.safeParse(options.courseId).success) return [];
    const { rows } = await this.pool.query<ItemRow>(`SELECT ${itemColumns} FROM study_items WHERE subject_key = $1
      AND ($2::uuid IS NULL OR course_id = $2) AND ($3::timestamptz IS NULL OR due_at >= $3) AND ($4::timestamptz IS NULL OR due_at < $4)
      ORDER BY due_at, id LIMIT 500`, [key, options.courseId?.toLowerCase() ?? null, options.from ?? null, options.to ?? null]);
    return rows.map((row) => this.#item(key, row));
  }

  async deleteItem(subject: string, id: string): Promise<boolean> {
    const key = owner(subject);
    if (!recordId.safeParse(id).success) return false;
    return ((await this.pool.query('DELETE FROM study_items WHERE subject_key = $1 AND id = $2', [key, id.toLowerCase()])).rowCount ?? 0) > 0;
  }

  // ---------- preferences ----------

  /** Stored settings, or null when the owner has none (or they no longer validate): use the defaults then. */
  async getPreferences(subject: string): Promise<StudySettings | null> {
    const { rows: [row] } = await this.pool.query<{ settings: unknown }>(
      'SELECT settings FROM study_preferences WHERE subject_key = $1', [owner(subject)]);
    const parsed = studySettingsSchema.safeParse(row?.settings);
    return parsed.success ? parsed.data : null;
  }

  /** Validates (filling defaults), stores and returns the canonical settings. */
  async savePreferences(subject: string, settings: StudySettingsInput): Promise<StudySettings> {
    const value = validated(studySettingsSchema, settings, 'preferences');
    await this.pool.query(`INSERT INTO study_preferences (subject_key, settings) VALUES ($1, $2::jsonb)
      ON CONFLICT (subject_key) DO UPDATE SET settings = EXCLUDED.settings, updated_at = statement_timestamp()`,
    [owner(subject), JSON.stringify(value)]);
    return value;
  }

  // ---------- plans ----------

  /**
   * Stores a previewed plan with its blocks (state planned). Any earlier preview of the owner that was neither confirmed
   * nor declined becomes declined, so only the newest preview can be confirmed.
   */
  async createPreview(subject: string, input: { horizonStart: string; horizonEnd: string; snapshot: StudyPlanSnapshot;
    blocks: StudyPlanBlockInput[]; replacesPlanId?: string | null }): Promise<StudyPlan> {
    const key = owner(subject);
    const horizonStart = validated(instant, input.horizonStart, 'plan horizon');
    const horizonEnd = validated(instant, input.horizonEnd, 'plan horizon');
    if (Date.parse(horizonEnd) <= Date.parse(horizonStart)) throw new Error('Invalid study plan horizon.');
    const snapshot = validated(studyPlanSnapshotSchema, input.snapshot, 'plan snapshot');
    const blocks = validated(z.array(studyPlanBlockInputSchema).max(maxStudyPlanBlocks), input.blocks, 'plan blocks');
    const replaces = input.replacesPlanId == null ? null : validated(recordId, input.replacesPlanId, 'plan id').toLowerCase();
    const id = randomUUID();
    return this.#transaction(key, async (client) => {
      await client.query(`UPDATE study_plans SET state = 'declined', state_changed_at = statement_timestamp()
        WHERE subject_key = $1 AND state = 'previewed'`, [key]);
      await client.query(`INSERT INTO study_plans (subject_key, id, state, horizon_start, horizon_end, replaces_plan_id, sealed_snapshot)
        VALUES ($1, $2, 'previewed', $3::timestamptz, $4::timestamptz, $5, $6)`,
      [key, id, horizonStart, horizonEnd, replaces, this.#seal([key, 'plan', id], snapshot)]);
      for (const [index, block] of blocks.entries()) {
        await client.query(`INSERT INTO study_plan_blocks (subject_key, plan_id, block_index, starts_at, ends_at, course_id, state, sealed_block)
          VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz, $6, 'planned', $7)`,
        [key, id, index, block.start, block.end, block.courseId.toLowerCase(), this.#seal([key, 'block', id, String(index)],
          { unitId: block.unitId, courseTitle: block.courseTitle, topic: block.topic, kind: block.kind })]);
      }
      return (await this.#plan(client, key, id))!;
    });
  }

  async getPlan(subject: string, id: string): Promise<StudyPlan | null> {
    const key = owner(subject);
    if (!recordId.safeParse(id).success) return null;
    return this.#plan(this.pool, key, id.toLowerCase());
  }

  async activePlan(subject: string): Promise<StudyPlan | null> {
    return this.#planIn(owner(subject), 'active');
  }

  /** The newest preview waiting for Confirm, Change or Decline. */
  async pendingPreview(subject: string): Promise<StudyPlan | null> {
    return this.#planIn(owner(subject), 'previewed');
  }

  /**
   * Confirms a preview: it becomes the active plan and the plan active before (if any) becomes replaced, in one step.
   * Null when the plan is not a preview of this owner (already confirmed, declined, superseded or unknown).
   */
  async confirmPlan(subject: string, id: string): Promise<{ plan: StudyPlan; replaced: StudyPlan | null } | null> {
    const key = owner(subject);
    if (!recordId.safeParse(id).success) return null;
    const planId = id.toLowerCase();
    return this.#transaction(key, async (client) => {
      const { rowCount } = await client.query(`SELECT 1 FROM study_plans WHERE subject_key = $1 AND id = $2 AND state = 'previewed'
        FOR UPDATE`, [key, planId]);
      if (rowCount !== 1) return null;
      const { rows: [old] } = await client.query<{ id: string }>(`UPDATE study_plans SET state = 'replaced',
        state_changed_at = statement_timestamp() WHERE subject_key = $1 AND state = 'active' RETURNING id`, [key]);
      await client.query(`UPDATE study_plans SET state = 'active', state_changed_at = statement_timestamp()
        WHERE subject_key = $1 AND id = $2`, [key, planId]);
      return { plan: (await this.#plan(client, key, planId))!, replaced: old ? await this.#plan(client, key, old.id) : null };
    });
  }

  /** previewed → declined. False when the plan is not a pending preview of this owner. */
  async declinePlan(subject: string, id: string): Promise<boolean> {
    return this.#transition(subject, id, 'previewed', 'declined');
  }

  /** active → undone, after its future blocks were deleted from the calendar. */
  async undoPlan(subject: string, id: string): Promise<boolean> {
    return this.#transition(subject, id, 'active', 'undone');
  }

  /**
   * Records the calendar outcome of one block: written (with its Google event id), failed (retry possible) or deleted.
   * False when the block does not exist for this owner or the change is not allowed from its current state.
   */
  async updateBlock(subject: string, planId: string, index: number, update: StudyBlockUpdate): Promise<boolean> {
    const key = owner(subject);
    if (!recordId.safeParse(planId).success || !Number.isInteger(index) || index < 0 || index >= maxStudyPlanBlocks) return false;
    const eventId = update.state === 'written' ? validated(googleEventId, update.googleEventId, 'calendar event id') : null;
    // A deleted or failed block keeps the event id it had, so the event can still be found.
    const { rowCount } = await this.pool.query(`UPDATE study_plan_blocks SET state = $4, google_event_id = coalesce($5, google_event_id),
        updated_at = statement_timestamp()
      WHERE subject_key = $1 AND plan_id = $2 AND block_index = $3 AND state = ANY($6::text[])`,
    [key, planId.toLowerCase(), index, update.state, eventId, blockTransitions[update.state]]);
    return rowCount === 1;
  }

  // ---------- daily plan-build cap ----------

  /**
   * Counts one plan build against the owner's daily cap (STUDY_PLANS_PER_DAY), separately from the model-request cap.
   * A retried event is counted once. An advisory lock per owner and day makes the count and the insert one step.
   */
  async allowPlanBuild(subject: string, event: StudyBuildEvent, limit: number): Promise<boolean> {
    const key = owner(subject);
    const day = almatyDay(this.clock());
    const eventKey = this.#buildKey(event);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`study-builds:${key}:${day}`]);
      const known = await client.query('SELECT 1 FROM study_plan_builds WHERE subject_key = $1 AND day = $2::date AND event_key = $3',
        [key, day, eventKey]);
      let allowed = known.rowCount === 1;
      if (!allowed) {
        const { rows: [used] } = await client.query<{ used: string }>(
          'SELECT count(*)::text AS used FROM study_plan_builds WHERE subject_key = $1 AND day = $2::date', [key, day]);
        if (Number(used?.used) < limit) {
          await client.query('INSERT INTO study_plan_builds (subject_key, day, event_key) VALUES ($1, $2::date, $3) ON CONFLICT DO NOTHING',
            [key, day, eventKey]);
          allowed = true;
        }
      }
      await client.query('COMMIT');
      return allowed;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Gives a counted build back, for example when the planning model failed, so an outage does not use the allowance. */
  async refundPlanBuild(subject: string, event: StudyBuildEvent): Promise<void> {
    await this.pool.query('DELETE FROM study_plan_builds WHERE subject_key = $1 AND day = $2::date AND event_key = $3',
      [owner(subject), almatyDay(this.clock()), this.#buildKey(event)]);
  }

  async planBuildsToday(subject: string): Promise<number> {
    const { rows: [row] } = await this.pool.query<{ used: string }>(
      'SELECT count(*)::text AS used FROM study_plan_builds WHERE subject_key = $1 AND day = $2::date', [owner(subject), almatyDay(this.clock())]);
    return Number(row?.used ?? 0);
  }

  /** Erases declined, undone and stale previewed plans (with their blocks) after 30 days, and old build counters. */
  async purge(): Promise<void> {
    const now = this.clock();
    await this.pool.query(`DELETE FROM study_plans WHERE state IN ('previewed', 'declined', 'undone')
      AND state_changed_at < $1::timestamptz - make_interval(days => $2::int)`, [now, studyPlanRetentionDays]);
    await this.pool.query('DELETE FROM study_plan_builds WHERE day < $1::date', [almatyDay(new Date(now.getTime() - 2 * 86_400_000))]);
  }

  // ---------- background plan builds (migration 065) ----------

  /** Whether this owner has a build queued or running, and whether it is the build of this very event. */
  async buildState(subject: string, event: StudyBuildEvent): Promise<'none' | 'same' | 'other'> {
    const { rows: [row] } = await this.pool.query<{ event_key: string }>('SELECT event_key FROM study_plan_jobs WHERE subject_key = $1', [owner(subject)]);
    return !row ? 'none' : row.event_key === this.#buildKey(event) ? 'same' : 'other';
  }

  /** Whether this event's build was already counted today: after its job has finished, a redelivered message must not build again. */
  async buildCounted(subject: string, event: StudyBuildEvent): Promise<boolean> {
    const { rowCount } = await this.pool.query('SELECT 1 FROM study_plan_builds WHERE subject_key = $1 AND day = $2::date AND event_key = $3',
      [owner(subject), almatyDay(this.clock()), this.#buildKey(event)]);
    return rowCount === 1;
  }

  /** Queues an accepted build. The primary key makes it one build per owner; a second event of the same owner is 'busy'. */
  async enqueueBuild(subject: string, job: StudyBuildJob, ttlSeconds = 1800): Promise<StudyEnqueueOutcome> {
    const key = owner(subject);
    const eventKey = this.#buildKey(job.event);
    const sealed = this.#seal([key, 'job', eventKey], validated(buildJobSchema, job, 'build job'));
    const { rowCount } = await this.pool.query(`INSERT INTO study_plan_jobs (subject_key, event_key, sealed_job, expires_at)
      VALUES ($1, $2, $3, statement_timestamp() + make_interval(secs => $4::int)) ON CONFLICT (subject_key) DO NOTHING`,
    [key, eventKey, sealed, ttlSeconds]);
    if (rowCount === 1) return 'queued';
    return await this.buildState(subject, job.event) === 'same' ? 'duplicate' : 'busy';
  }

  /** Takes the next build whose lease is free (never started, released, or its worker died) for leaseSeconds. */
  async claimBuild(leaseSeconds = 60): Promise<ClaimedStudyBuild | null> {
    const leaseId = randomUUID();
    const { rows: [row] } = await this.pool.query<{ subject_key: string; event_key: string; sealed_job: Buffer; sealed_result: Buffer | null;
      attempts: number; expires_at: Date }>(`
      WITH candidate AS (
        SELECT subject_key FROM study_plan_jobs
        WHERE available_at <= statement_timestamp() AND (lease_until IS NULL OR lease_until <= statement_timestamp())
        ORDER BY available_at LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE study_plan_jobs AS job
      SET lease_id = $1, lease_until = statement_timestamp() + make_interval(secs => $2::int), attempts = job.attempts + 1
      FROM candidate WHERE job.subject_key = candidate.subject_key
      RETURNING job.subject_key, job.event_key, job.sealed_job, job.sealed_result, job.attempts, job.expires_at`, [leaseId, leaseSeconds]);
    if (!row) return null;
    let job: StudyBuildJob | null = null;
    let result: StudyBuildResult | null = null;
    try {
      job = this.#open(buildJobSchema, row.sealed_job, [row.subject_key, 'job', row.event_key]);
      result = row.sealed_result ? this.#open(buildResultSchema, row.sealed_result, [row.subject_key, 'result', row.event_key]) : null;
    } catch {
      job = null;
    }
    return { subjectKey: row.subject_key, leaseId, attempts: row.attempts, expiresAt: iso(row.expires_at), job, result };
  }

  /** Extends the lease. False when this worker no longer owns the build. */
  async renewBuild(subjectKey: string, leaseId: string, leaseSeconds = 60): Promise<boolean> {
    const { rowCount } = await this.pool.query(`UPDATE study_plan_jobs SET lease_until = statement_timestamp() + make_interval(secs => $3::int)
      WHERE subject_key = $1 AND lease_id = $2 AND lease_until > statement_timestamp()`, [subjectKey, leaseId, leaseSeconds]);
    return rowCount === 1;
  }

  /** Keeps the finished outcome, so a retried delivery sends it again instead of calling the planning model again. */
  async saveBuildResult(subjectKey: string, leaseId: string, result: StudyBuildResult): Promise<boolean> {
    const { rows: [row] } = await this.pool.query<{ event_key: string }>(
      'SELECT event_key FROM study_plan_jobs WHERE subject_key = $1 AND lease_id = $2', [subjectKey, leaseId]);
    if (!row) return false;
    const sealed = this.#seal([subjectKey, 'result', row.event_key], validated(buildResultSchema, result, 'build result'));
    const { rowCount } = await this.pool.query(`UPDATE study_plan_jobs SET sealed_result = $3
      WHERE subject_key = $1 AND lease_id = $2 AND lease_until > statement_timestamp()`, [subjectKey, leaseId, sealed]);
    return rowCount === 1;
  }

  /** The owner has been told the outcome (or it is moot): the row goes, which also lets the owner start another build. */
  async finishBuild(subjectKey: string, leaseId: string): Promise<void> {
    await this.pool.query('DELETE FROM study_plan_jobs WHERE subject_key = $1 AND lease_id = $2', [subjectKey, leaseId]);
  }

  /** Gives the build back to the queue after delaySeconds (a failed attempt, or a worker shutting down). */
  async releaseBuild(subjectKey: string, leaseId: string, delaySeconds = 0): Promise<void> {
    await this.pool.query(`UPDATE study_plan_jobs SET lease_id = NULL, lease_until = NULL,
      available_at = statement_timestamp() + make_interval(secs => $3::int) WHERE subject_key = $1 AND lease_id = $2`,
    [subjectKey, leaseId, delaySeconds]);
  }

  // ---------- internals ----------

  async #transaction<T>(key: string, run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // One writer per owner at a time: upserts by title and plan state changes stay consistent.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`study:${key}`]);
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async #transition(subject: string, id: string, from: StudyPlanState, to: StudyPlanState): Promise<boolean> {
    const key = owner(subject);
    if (!recordId.safeParse(id).success) return false;
    const { rowCount } = await this.pool.query(`UPDATE study_plans SET state = $4, state_changed_at = statement_timestamp()
      WHERE subject_key = $1 AND id = $2 AND state = $3`, [key, id.toLowerCase(), from, to]);
    return rowCount === 1;
  }

  async #planIn(key: string, state: 'active' | 'previewed'): Promise<StudyPlan | null> {
    const { rows: [row] } = await this.pool.query<{ id: string }>(`SELECT id FROM study_plans WHERE subject_key = $1 AND state = $2
      ORDER BY created_at DESC, id DESC LIMIT 1`, [key, state]);
    return row ? this.#plan(this.pool, key, row.id) : null;
  }

  async #plan(db: Queryable, key: string, id: string): Promise<StudyPlan | null> {
    const { rows: [row] } = await db.query<PlanRow>(`SELECT ${planColumns} FROM study_plans WHERE subject_key = $1 AND id = $2`, [key, id]);
    if (!row) return null;
    const { rows: blocks } = await db.query<BlockRow>(`SELECT ${blockColumns} FROM study_plan_blocks WHERE subject_key = $1 AND plan_id = $2
      ORDER BY block_index`, [key, id]);
    return {
      id: row.id, state: row.state, horizonStart: iso(row.horizon_start), horizonEnd: iso(row.horizon_end),
      replacesPlanId: row.replaces_plan_id, snapshot: this.#open(studyPlanSnapshotSchema, row.sealed_snapshot, [key, 'plan', row.id]),
      createdAt: iso(row.created_at), stateChangedAt: iso(row.state_changed_at),
      blocks: blocks.map((block) => {
        const content = this.#open(sealedBlock, block.sealed_block, [key, 'block', block.plan_id, String(block.block_index)]);
        return { planId: block.plan_id, index: block.block_index, ...content, courseId: block.course_id, start: iso(block.starts_at),
          end: iso(block.ends_at), state: block.state, googleEventId: block.google_event_id, updatedAt: iso(block.updated_at) };
      }),
    };
  }

  #course(key: string, row: CourseRow): StudyCourse {
    const content = this.#open(sealedCourse, row.sealed_course, [key, 'course', row.id]);
    return { id: row.id, ...content, source: row.source, externalId: row.external_id, examAt: row.exam_at ? iso(row.exam_at) : null,
      priority: row.priority, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) };
  }

  #item(key: string, row: ItemRow): StudyItem {
    const content = this.#open(sealedItem, row.sealed_item, [key, 'item', row.id]);
    return { id: row.id, courseId: row.course_id, kind: row.kind, ...content, dueAt: iso(row.due_at), source: row.source,
      externalId: row.external_id, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) };
  }

  #digest(parts: readonly string[]): string {
    return createHmac('sha256', this.#identityKey).update(JSON.stringify(parts)).digest('hex');
  }

  #buildKey(event: StudyBuildEvent): string {
    return this.#digest(['plan-build', event.provider, event.accountId, event.eventId]);
  }

  #seal(binding: readonly string[], value: unknown): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#contentKey, nonce);
    cipher.setAAD(Buffer.from(JSON.stringify(binding)));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
  }

  #open<T>(schema: z.ZodType<T, unknown>, sealed: Buffer, binding: readonly string[]): T {
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.#contentKey, sealed.subarray(0, 12));
      decipher.setAAD(Buffer.from(JSON.stringify(binding)));
      decipher.setAuthTag(sealed.subarray(12, 28));
      const json = Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString('utf8');
      return schema.parse(JSON.parse(json));
    } catch {
      throw new Error('Study planner data could not be read.');
    }
  }
}
