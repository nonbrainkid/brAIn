-- Hardening after the security review of migrations 047-058.
--
-- channel_identities.linked_user_hash: keyed hash of the WhatsApp business-scoped user id seen when the link was confirmed.
-- A later message with another user id on the same identity means the number changed hands: the link is dropped
-- (docs/WHATSAPP.md). Lookups by last_inbound_at serve the idle-link and guest-retention rules.
ALTER TABLE channel_identities ADD COLUMN IF NOT EXISTS linked_user_hash text
  CHECK (linked_user_hash IS NULL OR linked_user_hash ~ '^[0-9a-f]{64}$');
CREATE INDEX IF NOT EXISTS channel_identities_activity ON channel_identities (COALESCE(last_inbound_at, created_at));

-- voice_sessions: the one-time code of /call-me (docs/VOICE.md). Only a keyed hash is stored; the code is spoken or typed at
-- the start of the call and consumed by the first correct answer. Three wrong answers end the call.
ALTER TABLE voice_sessions ADD COLUMN IF NOT EXISTS pin_hash bytea CHECK (pin_hash IS NULL OR octet_length(pin_hash) = 32);
ALTER TABLE voice_sessions ADD COLUMN IF NOT EXISTS pin_attempts integer NOT NULL DEFAULT 0 CHECK (pin_attempts >= 0);
ALTER TABLE voice_sessions ADD COLUMN IF NOT EXISTS pin_expires_at timestamptz;
ALTER TABLE voice_sessions ADD COLUMN IF NOT EXISTS pin_accepted_at timestamptz;

-- Daily embedding counters are only a cost cap: rows older than ~35 days are deleted by the worker.
CREATE INDEX IF NOT EXISTS second_brain_embedding_budget_day ON second_brain_embedding_budget (day);
