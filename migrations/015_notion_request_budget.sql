CREATE TABLE IF NOT EXISTS notion_request_budget (
  token_key text PRIMARY KEY CHECK (token_key ~ '^[0-9a-f]{64}$'),
  next_request_at timestamptz NOT NULL,
  cooldown_until timestamptz NOT NULL DEFAULT '-infinity',
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
