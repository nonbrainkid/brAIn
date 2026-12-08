-- Long-term memory that a brAIn user explicitly asked the assistant to keep.
-- Rows belong to one privacy subject (the same key every other per-user store uses),
-- so every query is scoped by subject_key. Content is sealed with AES-GCM; deletion is hard.
CREATE TABLE IF NOT EXISTS user_memories (
  subject_key text NOT NULL CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('preference', 'fact', 'routine')),
  source text NOT NULL CHECK (source IN ('explicit', 'confirmed-suggestion')),
  sealed_content bytea NOT NULL CHECK (octet_length(sealed_content) BETWEEN 29 AND 4096),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (subject_key, id)
);

CREATE INDEX IF NOT EXISTS user_memories_recent ON user_memories (subject_key, created_at DESC, id DESC);

-- Short-lived prompts: a suggested fact waiting for the owner's button, an edit waiting for the
-- replacement text, or a "forget everything" confirmation. Tokens are stored only as keyed hashes.
CREATE TABLE IF NOT EXISTS user_memory_prompts (
  subject_key text NOT NULL CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  token_hash text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL CHECK (kind IN ('suggestion', 'edit', 'forget-all')),
  memory_id uuid,
  sealed_payload bytea CHECK (sealed_payload IS NULL OR octet_length(sealed_payload) BETWEEN 29 AND 4096),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (subject_key, token_hash),
  FOREIGN KEY (subject_key, memory_id) REFERENCES user_memories (subject_key, id) ON DELETE CASCADE,
  CHECK ((kind = 'edit') = (memory_id IS NOT NULL)),
  CHECK ((kind = 'suggestion') = (sealed_payload IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS user_memory_prompts_one_edit ON user_memory_prompts (subject_key) WHERE kind = 'edit';
CREATE INDEX IF NOT EXISTS user_memory_prompts_expiry ON user_memory_prompts (expires_at);
