CREATE TABLE IF NOT EXISTS event_sourcing_briefs (
  id uuid PRIMARY KEY,
  owner_subject_key text NOT NULL,
  source_key bytea NOT NULL CHECK (octet_length(source_key) = 32),
  sealed_payload bytea,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  expires_at timestamptz NOT NULL,
  UNIQUE (owner_subject_key, source_key)
);

CREATE INDEX IF NOT EXISTS event_sourcing_active_owner
  ON event_sourcing_briefs (owner_subject_key, created_at DESC, id DESC) WHERE sealed_payload IS NOT NULL;
CREATE INDEX IF NOT EXISTS event_sourcing_expiry ON event_sourcing_briefs (expires_at);
