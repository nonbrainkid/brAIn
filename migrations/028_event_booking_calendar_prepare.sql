ALTER TABLE event_bookings
  ADD COLUMN IF NOT EXISTS calendar_claim_token uuid,
  ADD COLUMN IF NOT EXISTS calendar_claim_until timestamptz;

ALTER TABLE event_bookings
  DROP CONSTRAINT IF EXISTS event_bookings_calendar_state_check,
  DROP CONSTRAINT IF EXISTS event_bookings_calendar_claim_check;

ALTER TABLE event_bookings
  ADD CONSTRAINT event_bookings_calendar_state_check
    CHECK (calendar_state IN ('pending', 'preparing', 'writing', 'verified')),
  ADD CONSTRAINT event_bookings_calendar_claim_check CHECK (
    (calendar_state = 'preparing' AND calendar_claim_token IS NOT NULL AND calendar_claim_until IS NOT NULL)
    OR (calendar_state = 'writing' AND calendar_claim_until IS NULL)
    OR (calendar_state IN ('pending', 'verified') AND calendar_claim_token IS NULL AND calendar_claim_until IS NULL)
  );
