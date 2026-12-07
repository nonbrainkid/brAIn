CREATE TABLE IF NOT EXISTS second_brain_forget_confirmations (
  subject_key text NOT NULL,
  note_id uuid NOT NULL,
  confirmation_key text NOT NULL,
  version_key text NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (subject_key, note_id),
  UNIQUE (subject_key, confirmation_key),
  FOREIGN KEY (subject_key, note_id) REFERENCES second_brain_notes (subject_key, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS second_brain_forget_confirmations_expiring
  ON second_brain_forget_confirmations (expires_at);

CREATE TABLE IF NOT EXISTS second_brain_forgotten_notes (
  subject_key text NOT NULL,
  note_id uuid NOT NULL,
  operation_key text NOT NULL,
  captured_at timestamptz NOT NULL,
  capture_source_keys text[] NOT NULL,
  confirmation_key text NOT NULL,
  confirmation_expires_at timestamptz NOT NULL,
  PRIMARY KEY (subject_key, note_id),
  UNIQUE (subject_key, operation_key),
  UNIQUE (subject_key, confirmation_key)
);

CREATE INDEX IF NOT EXISTS second_brain_forgotten_source_keys
  ON second_brain_forgotten_notes USING gin (capture_source_keys);

CREATE INDEX IF NOT EXISTS second_brain_forgotten_legacy_capture
  ON second_brain_forgotten_notes (subject_key, captured_at) WHERE cardinality(capture_source_keys) = 0;
