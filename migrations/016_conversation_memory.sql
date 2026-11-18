CREATE TABLE IF NOT EXISTS conversation_memory (
  owner_key text NOT NULL,
  event_key text NOT NULL,
  sealed_exchange bytea NOT NULL,
  received_at timestamptz NOT NULL,
  stored_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT statement_timestamp() + interval '24 hours',
  subject_key text,
  PRIMARY KEY (owner_key, event_key)
);

CREATE INDEX IF NOT EXISTS conversation_memory_recent
  ON conversation_memory (owner_key, received_at DESC, stored_at DESC, event_key DESC);
CREATE INDEX IF NOT EXISTS conversation_memory_expiry ON conversation_memory (expires_at);
CREATE INDEX IF NOT EXISTS conversation_memory_subject ON conversation_memory (subject_key) WHERE subject_key IS NOT NULL;
