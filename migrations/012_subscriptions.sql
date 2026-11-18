CREATE TABLE IF NOT EXISTS subscription_access (
  subject_key text PRIMARY KEY,
  provider text NOT NULL CHECK (provider IN ('telegram', 'whatsapp')),
  account_id text NOT NULL,
  active boolean NOT NULL,
  sealed_sender bytea,
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp()
);

CREATE INDEX IF NOT EXISTS subscription_access_account ON subscription_access (provider, account_id);
