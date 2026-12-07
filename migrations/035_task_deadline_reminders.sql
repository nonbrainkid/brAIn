ALTER TABLE one_off_reminders
  ADD COLUMN IF NOT EXISTS task_source_changed boolean NOT NULL DEFAULT false;
