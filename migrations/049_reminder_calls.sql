-- Phone call when a one-off reminder is delivered but not acknowledged.
-- Everything is scoped by subject_key, the same privacy subject every per-user store uses.

-- The user asked, when creating this reminder, to be called if they do not tap "Read".
ALTER TABLE one_off_reminders
  ADD COLUMN IF NOT EXISTS call_requested boolean NOT NULL DEFAULT false;

-- The user's own phone number (E.164, sealed with AES-GCM) and call rules.
-- A number exists only after Telegram's request_contact flow proved it belongs to the sender.
CREATE TABLE IF NOT EXISTS reminder_call_settings (
  subject_key text PRIMARY KEY CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  sealed_phone bytea CHECK (sealed_phone IS NULL OR octet_length(sealed_phone) BETWEEN 29 AND 128),
  verified_at timestamptz,
  call_by_default boolean NOT NULL DEFAULT false,
  delay_minutes integer NOT NULL DEFAULT 15 CHECK (delay_minutes BETWEEN 5 AND 120),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CHECK ((sealed_phone IS NULL) = (verified_at IS NULL))
);

-- One row per reminder, written BEFORE the provider is contacted. The primary key is the
-- idempotency guarantee: a second scheduler pass cannot claim the same reminder again.
--   claimed     a call is about to be placed (stays here if the process dies mid-call: never retried)
--   called      the provider accepted the call
--   failed      the provider rejected it or was unreachable
--   nudged      no call was made (calls off, no number, quiet hours, daily cap): chat message only
CREATE TABLE IF NOT EXISTS reminder_call_attempts (
  subject_key text NOT NULL CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  reminder_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('claimed', 'called', 'failed', 'nudged')),
  reason text CHECK (reason IS NULL OR char_length(reason) <= 40),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  followup_sent_at timestamptz,
  PRIMARY KEY (subject_key, reminder_id)
);

CREATE INDEX IF NOT EXISTS reminder_call_attempts_recent ON reminder_call_attempts (subject_key, created_at DESC);
