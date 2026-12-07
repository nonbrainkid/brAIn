CREATE TABLE IF NOT EXISTS event_bookings (
  id uuid PRIMARY KEY,
  brief_id uuid NOT NULL REFERENCES event_sourcing_briefs(id) ON DELETE CASCADE,
  owner_subject_key text NOT NULL,
  recipient_subject_key text NOT NULL CHECK (recipient_subject_key <> owner_subject_key),
  state text NOT NULL DEFAULT 'preview' CHECK (state IN ('preview', 'offered', 'confirmed', 'declined', 'withdrawn')),
  calendar_state text NOT NULL DEFAULT 'pending' CHECK (calendar_state IN ('pending', 'writing', 'verified')),
  expires_at timestamptz NOT NULL,
  retained_until timestamptz NOT NULL CHECK (retained_until > expires_at),
  sealed_payload bytea NOT NULL,
  CHECK (state = 'confirmed' OR calendar_state = 'pending')
);

CREATE INDEX IF NOT EXISTS event_booking_brief ON event_bookings (brief_id);
CREATE UNIQUE INDEX IF NOT EXISTS event_booking_one_active_brief ON event_bookings (brief_id)
  WHERE state IN ('preview', 'offered', 'confirmed');
CREATE INDEX IF NOT EXISTS event_booking_organizer ON event_bookings (owner_subject_key);
CREATE INDEX IF NOT EXISTS event_booking_recipient ON event_bookings (recipient_subject_key);
CREATE INDEX IF NOT EXISTS event_booking_retention ON event_bookings (retained_until);

CREATE OR REPLACE FUNCTION erase_event_bookings_on_brief_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('DELETE FROM %I.event_bookings WHERE brief_id = $1', TG_TABLE_SCHEMA) USING OLD.id;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS event_booking_brief_erasure ON event_sourcing_briefs;
CREATE TRIGGER event_booking_brief_erasure
AFTER UPDATE OF sealed_payload ON event_sourcing_briefs
FOR EACH ROW WHEN (OLD.sealed_payload IS NOT NULL AND NEW.sealed_payload IS NULL)
EXECUTE FUNCTION erase_event_bookings_on_brief_delete();
