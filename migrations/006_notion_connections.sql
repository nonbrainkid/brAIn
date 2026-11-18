CREATE TABLE IF NOT EXISTS notion_oauth_links (
  owner_key text PRIMARY KEY,
  state_hash text NOT NULL UNIQUE,
  stage text NOT NULL CHECK (stage IN ('awaiting_oauth', 'exchanging', 'awaiting_telegram')),
  confirmation_hash text,
  sealed_payload bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  CHECK ((stage = 'awaiting_telegram') = (confirmation_hash IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS notion_oauth_links_expiry ON notion_oauth_links (expires_at);

CREATE TABLE IF NOT EXISTS notion_connections (
  owner_key text PRIMARY KEY,
  sealed_credentials bytea NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp()
);

CREATE TABLE IF NOT EXISTS notion_connection_resources (
  resource_key text PRIMARY KEY,
  owner_key text NOT NULL REFERENCES notion_connections (owner_key) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS notion_connection_resources_owner ON notion_connection_resources (owner_key);
