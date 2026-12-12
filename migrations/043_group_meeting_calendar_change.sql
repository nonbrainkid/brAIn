ALTER TABLE group_meetings ADD COLUMN IF NOT EXISTS sealed_calendar_change bytea
  CHECK (sealed_calendar_change IS NULL OR (state = 'booked' AND sealed_invitation IS NOT NULL));
