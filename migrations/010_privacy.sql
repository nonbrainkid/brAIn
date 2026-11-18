CREATE TABLE IF NOT EXISTS telegram_erasure_confirmations (
  subject_key text PRIMARY KEY,
  confirmation_hash text NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS telegram_erasure_confirmations_expiry ON telegram_erasure_confirmations (expires_at);

CREATE TABLE IF NOT EXISTS telegram_erased_subjects (
  subject_key text PRIMARY KEY,
  erased_at timestamptz NOT NULL DEFAULT statement_timestamp()
);

ALTER TABLE telegram_erased_subjects ADD COLUMN IF NOT EXISTS erased_at timestamptz NOT NULL DEFAULT statement_timestamp();

ALTER TABLE notion_actions ADD COLUMN IF NOT EXISTS subject_key text;
ALTER TABLE pending_clarifications ADD COLUMN IF NOT EXISTS subject_key text;
ALTER TABLE reminder_deliveries ADD COLUMN IF NOT EXISTS subject_key text;

CREATE INDEX IF NOT EXISTS notion_actions_subject ON notion_actions (subject_key) WHERE subject_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS pending_clarifications_subject ON pending_clarifications (subject_key) WHERE subject_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS reminder_deliveries_subject ON reminder_deliveries (subject_key) WHERE subject_key IS NOT NULL;
