-- Emergency help (EMERGENCY_HELP_ENABLED, off by default): a short-lived marker that the sender just received emergency help,
-- so that a location they share with the one-time button is answered by whichever process (poller or worker) receives it.
-- Rows hold a keyed hash of the sender and a language, never coordinates or message text, and expire within minutes.
CREATE TABLE IF NOT EXISTS emergency_sessions (
  subject_key text PRIMARY KEY CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  language text NOT NULL CHECK (language IN ('ru', 'kk', 'en')),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS emergency_sessions_expires_idx ON emergency_sessions (expires_at);
