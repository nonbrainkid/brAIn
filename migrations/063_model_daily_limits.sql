-- Daily model-request cap per owner. One row per counted inbound event, so a retried job for the same event is never counted twice.
-- owner_key and event_key are keyed hashes. The day is the calendar date in Asia/Almaty (UTC+5, no DST).
CREATE TABLE IF NOT EXISTS model_daily_requests (
  owner_key text NOT NULL,
  day date NOT NULL,
  event_key text NOT NULL,
  PRIMARY KEY (owner_key, day, event_key)
);

CREATE INDEX IF NOT EXISTS model_daily_requests_expiring ON model_daily_requests (day);

-- When the "daily limit reached" reply was last sent to an owner, so it is sent at most once per 10 minutes.
CREATE TABLE IF NOT EXISTS model_daily_notices (
  owner_key text PRIMARY KEY,
  notified_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS model_daily_notices_expiring ON model_daily_notices (notified_at);
