ALTER TABLE event_bookings ADD COLUMN IF NOT EXISTS execution_next_at timestamptz;

CREATE INDEX IF NOT EXISTS event_bookings_execution_due
ON event_bookings (owner_subject_key, execution_next_at, id)
WHERE execution_next_at IS NOT NULL;
