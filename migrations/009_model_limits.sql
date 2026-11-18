CREATE TABLE IF NOT EXISTS model_request_limits (
  owner_key text NOT NULL,
  minute_bucket timestamptz NOT NULL,
  attempts integer NOT NULL CHECK (attempts > 0),
  PRIMARY KEY (owner_key, minute_bucket)
);

CREATE INDEX IF NOT EXISTS model_request_limits_expiring ON model_request_limits (minute_bucket);
