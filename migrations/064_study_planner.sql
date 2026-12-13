-- Smart study planner (docs/SMART_PLANNER.md), stage 1: courses, dated items, preferences, plans and plan blocks.
-- Every row belongs to one privacy subject (subject_key, the same key every per-user store uses) and every query filters
-- by it. User content (titles, topics, notes, summaries and the plan request) is sealed with AES-GCM in sealed_* columns,
-- bound to its owner and row. Ids, timestamps, states and scheduling numbers stay in clear, so plans can be found,
-- rebuilt and cleaned up without decrypting anything. Canvas tokens are not stored here (stage 3).

-- One course per normalized title and owner. title_key is a keyed hash of that title, never the title itself.
CREATE TABLE IF NOT EXISTS study_courses (
  subject_key text NOT NULL CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  id uuid NOT NULL,
  title_key text NOT NULL CHECK (title_key ~ '^[0-9a-f]{64}$'),
  source text NOT NULL CHECK (source IN ('chat', 'file', 'canvas', 'calendar')),
  external_id text CHECK (external_id IS NULL OR external_id ~ '^[!-~]{1,200}$'),
  exam_at timestamptz,
  priority smallint NOT NULL CHECK (priority BETWEEN 1 AND 5),
  sealed_course bytea NOT NULL CHECK (octet_length(sealed_course) BETWEEN 29 AND 65536),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (subject_key, id),
  UNIQUE (subject_key, title_key)
);

CREATE UNIQUE INDEX IF NOT EXISTS study_courses_external ON study_courses (subject_key, source, external_id)
  WHERE external_id IS NOT NULL;

-- Dated items of a course: exams, midterms, assignments and quizzes. An item without an external id is identified by its
-- course, kind and due time, so the same exam told twice in chat is stored once.
CREATE TABLE IF NOT EXISTS study_items (
  subject_key text NOT NULL CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  id uuid NOT NULL,
  course_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('exam', 'midterm', 'assignment', 'quiz', 'other')),
  due_at timestamptz NOT NULL,
  source text NOT NULL CHECK (source IN ('chat', 'file', 'canvas', 'calendar')),
  external_id text CHECK (external_id IS NULL OR external_id ~ '^[!-~]{1,200}$'),
  sealed_item bytea NOT NULL CHECK (octet_length(sealed_item) BETWEEN 29 AND 16384),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (subject_key, id),
  FOREIGN KEY (subject_key, course_id) REFERENCES study_courses (subject_key, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS study_items_external ON study_items (subject_key, course_id, source, external_id)
  WHERE external_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS study_items_dated ON study_items (subject_key, course_id, kind, due_at)
  WHERE external_id IS NULL;
CREATE INDEX IF NOT EXISTS study_items_due ON study_items (subject_key, due_at);

-- Waking hours, daily maximum, days off and block length (src/study-scheduler.ts studySettingsSchema). Numbers only;
-- the timezone is not stored here but read from the user's profile at build time.
CREATE TABLE IF NOT EXISTS study_preferences (
  subject_key text PRIMARY KEY CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  settings jsonb NOT NULL CHECK (jsonb_typeof(settings) = 'object' AND octet_length(settings::text) <= 2048),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp()
);

-- A plan is previewed first, then confirmed (active) or declined. A rebuild replaces the active plan; undo ends it.
-- At most one plan per owner is active. sealed_snapshot holds the request: study units, preferences and summary.
CREATE TABLE IF NOT EXISTS study_plans (
  subject_key text NOT NULL CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('previewed', 'active', 'replaced', 'undone', 'declined')),
  horizon_start timestamptz NOT NULL,
  horizon_end timestamptz NOT NULL,
  replaces_plan_id uuid,
  sealed_snapshot bytea NOT NULL CHECK (octet_length(sealed_snapshot) BETWEEN 29 AND 262144),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  state_changed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (subject_key, id),
  CHECK (horizon_end > horizon_start)
);

CREATE UNIQUE INDEX IF NOT EXISTS study_plans_one_active ON study_plans (subject_key) WHERE state = 'active';
CREATE INDEX IF NOT EXISTS study_plans_expiring ON study_plans (state_changed_at)
  WHERE state IN ('previewed', 'declined', 'undone');

-- One study block of a plan and its Google Calendar event once written. sealed_block holds course title, topic and kind.
CREATE TABLE IF NOT EXISTS study_plan_blocks (
  subject_key text NOT NULL CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  plan_id uuid NOT NULL,
  block_index smallint NOT NULL CHECK (block_index BETWEEN 0 AND 499),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  course_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('planned', 'written', 'failed', 'deleted')),
  google_event_id text CHECK (google_event_id IS NULL OR (google_event_id ~ '^[A-Za-z0-9_-]+$' AND char_length(google_event_id) <= 1024)),
  sealed_block bytea NOT NULL CHECK (octet_length(sealed_block) BETWEEN 29 AND 4096),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (subject_key, plan_id, block_index),
  FOREIGN KEY (subject_key, plan_id) REFERENCES study_plans (subject_key, id) ON DELETE CASCADE,
  CHECK (ends_at > starts_at),
  CHECK (state <> 'written' OR google_event_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS study_plan_blocks_written ON study_plan_blocks (subject_key, starts_at) WHERE state = 'written';

-- Plan builds per owner and day: a cost cap (STUDY_PLANS_PER_DAY), separate from the model-request cap of migration 063.
-- One row per counted inbound event, so a retried job for the same event is never counted twice. event_key is a keyed
-- hash. The day is the calendar date in Asia/Almaty (UTC+5, no DST), like model_daily_requests.
CREATE TABLE IF NOT EXISTS study_plan_builds (
  subject_key text NOT NULL CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  day date NOT NULL,
  event_key text NOT NULL CHECK (event_key ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (subject_key, day, event_key)
);

CREATE INDEX IF NOT EXISTS study_plan_builds_expiring ON study_plan_builds (day);
