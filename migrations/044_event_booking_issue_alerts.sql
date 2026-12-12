CREATE TABLE IF NOT EXISTS event_booking_issue_alert_preferences (
  booking_id uuid PRIMARY KEY REFERENCES event_bookings(id) ON DELETE CASCADE,
  consent_id uuid NOT NULL,
  enabled boolean NOT NULL
);

CREATE TABLE IF NOT EXISTS event_booking_issue_alerts (
  booking_id uuid NOT NULL REFERENCES event_bookings(id) ON DELETE CASCADE,
  issue_id uuid NOT NULL,
  consent_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'sending', 'retryable', 'sent', 'rejected', 'uncertain', 'suppressed')),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 2),
  queued_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  next_attempt_at timestamptz,
  message_id bigint CHECK (message_id > 0),
  PRIMARY KEY (booking_id, issue_id),
  CHECK ((state = 'retryable') = (next_attempt_at IS NOT NULL)),
  CHECK ((state = 'sent') = (message_id IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS event_booking_issue_alerts_delivery
  ON event_booking_issue_alerts (booking_id, queued_at, issue_id)
  WHERE state IN ('pending', 'retryable');
