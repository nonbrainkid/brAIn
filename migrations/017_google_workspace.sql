CREATE TABLE IF NOT EXISTS google_oauth_links (
  owner_key text PRIMARY KEY,
  state_hash text NOT NULL UNIQUE,
  stage text NOT NULL CHECK (stage IN ('awaiting_oauth', 'exchanging', 'awaiting_chat')),
  confirmation_hash text,
  sealed_payload bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  CHECK ((stage = 'awaiting_chat') = (confirmation_hash IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS google_oauth_links_expiry ON google_oauth_links (expires_at);

CREATE TABLE IF NOT EXISTS google_connections (
  owner_key text PRIMARY KEY,
  binding text NOT NULL UNIQUE,
  sealed_credentials bytea NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp()
);

CREATE TABLE IF NOT EXISTS google_creates (
  binding text NOT NULL REFERENCES google_connections (binding) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('task', 'note')),
  operation_key text NOT NULL,
  sealed_result bytea,
  expires_at timestamptz NOT NULL DEFAULT (statement_timestamp() + interval '1 day'),
  PRIMARY KEY (binding, kind, operation_key)
);

CREATE INDEX IF NOT EXISTS google_creates_expiry ON google_creates (expires_at);
