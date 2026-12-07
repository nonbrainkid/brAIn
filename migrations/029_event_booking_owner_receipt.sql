CREATE TABLE IF NOT EXISTS event_booking_owner_receipts (
  booking_id uuid PRIMARY KEY REFERENCES event_bookings(id) ON DELETE CASCADE,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sending', 'retryable', 'sent', 'rejected', 'uncertain')),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 2),
  queued_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  next_attempt_at timestamptz,
  message_id text,
  CHECK ((state = 'retryable') = (next_attempt_at IS NOT NULL)),
  CHECK ((state = 'sent') = (message_id IS NOT NULL))
);

CREATE OR REPLACE FUNCTION queue_event_booking_owner_receipt() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('INSERT INTO %I.event_booking_owner_receipts (booking_id) VALUES ($1) ON CONFLICT DO NOTHING', TG_TABLE_SCHEMA)
  USING NEW.id;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS event_booking_owner_receipt_queue ON event_bookings;
CREATE TRIGGER event_booking_owner_receipt_queue
AFTER UPDATE OF state ON event_bookings
FOR EACH ROW WHEN (OLD.state = 'offered' AND NEW.state = 'confirmed')
EXECUTE FUNCTION queue_event_booking_owner_receipt();
