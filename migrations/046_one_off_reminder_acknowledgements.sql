ALTER TABLE one_off_reminders
  ADD COLUMN IF NOT EXISTS acknowledged_at timestamptz;
