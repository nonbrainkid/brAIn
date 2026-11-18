CREATE TABLE IF NOT EXISTS pending_clarifications (
  owner_key text PRIMARY KEY,
  request_key text NOT NULL,
  reply_key text,
  payload bytea NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS pending_clarifications_expiring ON pending_clarifications (expires_at);
