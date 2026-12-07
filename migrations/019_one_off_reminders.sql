CREATE TABLE IF NOT EXISTS one_off_reminders (
  subject_key text NOT NULL,
  id uuid NOT NULL,
  event_key text NOT NULL,
  sealed_reminder bytea NOT NULL,
  scheduled_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'claimed', 'sent', 'cancelled', 'failed', 'unknown')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  next_attempt_at timestamptz NOT NULL,
  PRIMARY KEY (subject_key, id),
  UNIQUE (subject_key, event_key)
);

CREATE INDEX IF NOT EXISTS one_off_reminders_pending
  ON one_off_reminders (subject_key, scheduled_at) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS one_off_reminders_retention ON one_off_reminders (scheduled_at);
