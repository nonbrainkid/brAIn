-- Research with sources and meeting briefs (RESEARCH_ENABLED, off by default).
-- Everything is scoped by subject_key, the same privacy subject every per-user store uses.
-- Grounded answers are NOT stored here: Google's terms for Grounding with Google Search forbid caching them.

-- Opt-in automatic brief before a calendar meeting. NULL (or no row) means off.
CREATE TABLE IF NOT EXISTS research_settings (
  subject_key text PRIMARY KEY CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  brief_minutes smallint CHECK (brief_minutes IS NULL OR brief_minutes BETWEEN 5 AND 240),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp()
);

-- Grounded model calls per owner and UTC day: a cost cap (RESEARCH_DAILY_LIMIT), not a log of content.
CREATE TABLE IF NOT EXISTS research_usage (
  subject_key text NOT NULL CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  day date NOT NULL,
  calls integer NOT NULL CHECK (calls >= 0),
  PRIMARY KEY (subject_key, day)
);

-- Short-lived rows:
--   web   a search query shown to the owner and waiting for their button (query is an organization or topic only)
--   sent  an automatic brief already delivered for one meeting occurrence (key is a keyed hash; query stays NULL)
-- Tokens and keys are stored only as hashes; a pressed button deletes its row.
CREATE TABLE IF NOT EXISTS research_prompts (
  subject_key text NOT NULL CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  token_hash text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL CHECK (kind IN ('web', 'sent')),
  query text CHECK (query IS NULL OR char_length(query) BETWEEN 1 AND 160),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (subject_key, token_hash),
  CHECK ((kind = 'web') = (query IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS research_prompts_expiry ON research_prompts (expires_at);
