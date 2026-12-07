ALTER TABLE one_off_reminders
  ADD COLUMN IF NOT EXISTS dispatch_deadline timestamptz,
  DROP CONSTRAINT IF EXISTS one_off_reminders_state_check,
  ADD CONSTRAINT one_off_reminders_state_check
    CHECK (state IN ('pending', 'claimed', 'sending', 'sent', 'cancelled', 'failed', 'unknown', 'missed'));
