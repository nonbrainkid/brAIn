CREATE TABLE IF NOT EXISTS second_brain_preferences (
  subject_key text PRIMARY KEY,
  note_style text NOT NULL CHECK (note_style IN ('verbatim', 'clean', 'polished'))
);

CREATE TABLE IF NOT EXISTS second_brain_notes (
  subject_key text NOT NULL,
  id uuid NOT NULL,
  operation_key text NOT NULL,
  sealed_note bytea NOT NULL,
  search_keys text[] NOT NULL,
  status text NOT NULL CHECK (status IN ('open', 'cancelled')),
  received_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (subject_key, id),
  UNIQUE (subject_key, operation_key)
);

CREATE INDEX IF NOT EXISTS second_brain_notes_recent
  ON second_brain_notes (subject_key, received_at DESC, id DESC) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS second_brain_notes_search
  ON second_brain_notes USING gin (search_keys) WHERE status = 'open';
