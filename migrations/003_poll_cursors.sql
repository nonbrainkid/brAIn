CREATE TABLE IF NOT EXISTS channel_poll_cursors (
  provider text NOT NULL,
  account_id text NOT NULL,
  cursor text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (provider, account_id)
);
