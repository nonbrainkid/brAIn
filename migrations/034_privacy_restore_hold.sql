CREATE TABLE IF NOT EXISTS privacy_restore_hold (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  held_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
