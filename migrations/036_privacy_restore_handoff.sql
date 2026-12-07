ALTER TABLE privacy_restore_hold
  ADD COLUMN IF NOT EXISTS handoff_id uuid,
  ADD COLUMN IF NOT EXISTS handoff_source_system text,
  ADD COLUMN IF NOT EXISTS handoff_target_system text;
