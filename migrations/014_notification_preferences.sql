ALTER TABLE telegram_profiles
  ADD COLUMN IF NOT EXISTS pending_notification jsonb,
  ADD COLUMN IF NOT EXISTS pending_notification_hash text,
  ADD COLUMN IF NOT EXISTS pending_notification_expires_at timestamptz;

CREATE INDEX IF NOT EXISTS telegram_profiles_pending_notification_expiry
  ON telegram_profiles (pending_notification_expires_at)
  WHERE pending_notification_expires_at IS NOT NULL;
