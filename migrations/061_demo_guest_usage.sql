-- Demo Day guest usage. Guests are people without a membership who use the bot during a short open-access window.
-- Rows are keyed by the window start and a keyed hash of the guest; no Telegram ID is stored here.
CREATE TABLE IF NOT EXISTS demo_window_usage (
  window_start timestamptz PRIMARY KEY,
  requests integer NOT NULL DEFAULT 0 CHECK (requests >= 0),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp()
);

CREATE TABLE IF NOT EXISTS demo_guest_usage (
  window_start timestamptz NOT NULL,
  subject_key text NOT NULL CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  requests integer NOT NULL DEFAULT 0 CHECK (requests >= 0),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (window_start, subject_key)
);

-- One row per counted event, so a retried job is not counted twice.
CREATE TABLE IF NOT EXISTS demo_guest_events (
  window_start timestamptz NOT NULL,
  event_key text NOT NULL CHECK (event_key ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (window_start, event_key)
);
