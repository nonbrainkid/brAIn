CREATE TABLE IF NOT EXISTS pilot_invitations (
  account_id text NOT NULL,
  target_subject_key text NOT NULL CHECK (target_subject_key ~ '^[0-9a-f]{64}$'),
  token_hash bytea NOT NULL CHECK (octet_length(token_hash) = 32),
  cohort text NOT NULL CHECK (cohort IN ('founder', 'professor', 'student', 'test')),
  issued_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  expires_at timestamptz NOT NULL CHECK (expires_at > issued_at),
  redeemed_at timestamptz CHECK (redeemed_at >= issued_at AND redeemed_at < expires_at),
  PRIMARY KEY (account_id, target_subject_key)
);

CREATE INDEX IF NOT EXISTS pilot_invitations_subject ON pilot_invitations (target_subject_key);

CREATE TABLE IF NOT EXISTS pilot_activity_days (
  account_id text NOT NULL,
  target_subject_key text NOT NULL,
  activity_day date NOT NULL,
  PRIMARY KEY (account_id, target_subject_key, activity_day),
  FOREIGN KEY (account_id, target_subject_key) REFERENCES pilot_invitations (account_id, target_subject_key) ON DELETE CASCADE
);
