CREATE TABLE IF NOT EXISTS reminder_deliveries (
  delivery_key text PRIMARY KEY CHECK (length(delivery_key) = 64),
  kind text NOT NULL CHECK (kind IN ('briefing', 'meeting')),
  state text NOT NULL CHECK (state IN ('claimed', 'sent', 'unknown', 'failed', 'rate_limited')),
  attempts integer NOT NULL CHECK (attempts > 0),
  updated_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  next_attempt_at timestamptz,
  CHECK ((state = 'rate_limited') = (next_attempt_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS reminder_deliveries_expires_at ON reminder_deliveries (expires_at);
