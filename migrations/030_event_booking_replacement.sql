ALTER TABLE event_bookings
  ADD COLUMN IF NOT EXISTS calendar_cancelled_at timestamptz;

ALTER TABLE event_bookings DROP CONSTRAINT IF EXISTS event_booking_release_check;
ALTER TABLE event_bookings ADD CONSTRAINT event_booking_release_check CHECK (
  calendar_cancelled_at IS NULL OR (state = 'confirmed' AND calendar_state = 'verified')
);

DROP INDEX IF EXISTS event_booking_one_active_brief;
CREATE UNIQUE INDEX event_booking_one_active_brief ON event_bookings (brief_id)
  WHERE state IN ('preview', 'offered', 'confirmed') AND calendar_cancelled_at IS NULL;
