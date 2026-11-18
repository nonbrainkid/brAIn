CREATE TABLE IF NOT EXISTS notion_actions (
  id uuid PRIMARY KEY,
  owner_key text NOT NULL,
  source_key text NOT NULL,
  version integer NOT NULL DEFAULT 0,
  encrypted_action bytea NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT statement_timestamp() + interval '24 hours',
  UNIQUE (owner_key, source_key)
);

CREATE INDEX IF NOT EXISTS notion_actions_expiring ON notion_actions (expires_at);
