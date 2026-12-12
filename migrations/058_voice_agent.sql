-- Voice agent (docs/VOICE.md): a turn-based phone conversation with the owner (VOICE_LIVE_ENABLED), calls to third
-- parties such as suppliers (VOICE_THIRD_PARTY_CALLS_ENABLED) and screening of inbound calls (VOICE_SCREENING_ENABLED).
-- Every row is scoped by subject_key, the same privacy subject every per-user store uses, and is removed by
-- /delete-my-data. Phone numbers, goals, transcripts, facts and spoken replies are sealed with AES-GCM; lookups use HMAC.

CREATE TABLE IF NOT EXISTS voice_sessions (
  id uuid PRIMARY KEY,
  subject_key text NOT NULL CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL CHECK (kind IN ('live', 'third-party', 'screening')),
  --   draft      a third-party call waiting for the owner's button (lives at most 1 hour, see expires_at)
  --   placing    the provider is being asked to place the call (counted against the caps from here on)
  --   active     the provider called the answer webhook (the call is connected)
  --   ended      the provider reported the end, or brAIn hung up
  --   failed     the provider rejected the call or was unreachable
  --   cancelled  the owner cancelled the draft
  state text NOT NULL CHECK (state IN ('draft', 'placing', 'active', 'ended', 'failed', 'cancelled')),
  call_sid text UNIQUE CHECK (call_sid IS NULL OR call_sid ~ '^CA[0-9a-fA-F]{32}$'),
  -- {accountId, senderId, language, timezone}: whom to notify and which voice to use.
  sealed_owner bytea NOT NULL CHECK (octet_length(sealed_owner) BETWEEN 29 AND 2048),
  -- Live: the verified number. Third party: number, goal, question, spoken name, callee language. Screening: the caller.
  sealed_brief bytea CHECK (sealed_brief IS NULL OR octet_length(sealed_brief) BETWEEN 29 AND 16384),
  -- Spoken turns. Kept after the summary only when the owner opted in to the transcript (transcript_opt_in).
  sealed_transcript bytea CHECK (sealed_transcript IS NULL OR octet_length(sealed_transcript) BETWEEN 29 AND 131072),
  -- Facts said by the other party (price, date, availability), merged turn by turn.
  sealed_facts bytea CHECK (sealed_facts IS NULL OR octet_length(sealed_facts) BETWEEN 29 AND 8192),
  -- Live: the confirm/decline button data of the agent's pending confirmation, answered by voice.
  sealed_pending bytea CHECK (sealed_pending IS NULL OR octet_length(sealed_pending) BETWEEN 29 AND 2048),
  -- Live: the worker's spoken answer to utterance answered_seq.
  sealed_reply bytea CHECK (sealed_reply IS NULL OR octet_length(sealed_reply) BETWEEN 29 AND 16384),
  transcript_opt_in boolean NOT NULL DEFAULT false,
  max_seconds integer NOT NULL CHECK (max_seconds BETWEEN 30 AND 3600),
  turns integer NOT NULL DEFAULT 0 CHECK (turns >= 0),
  empty_turns integer NOT NULL DEFAULT 0 CHECK (empty_turns >= 0),
  answered_seq integer NOT NULL DEFAULT 0 CHECK (answered_seq >= 0),
  abandoned_seq integer NOT NULL DEFAULT 0 CHECK (abandoned_seq >= 0),
  confirmed_actions integer NOT NULL DEFAULT 0 CHECK (confirmed_actions >= 0),
  outcome text CHECK (outcome IS NULL OR outcome ~ '^[a-z-]{1,40}$'),
  duration_seconds integer CHECK (duration_seconds IS NULL OR duration_seconds >= 0),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  expires_at timestamptz NOT NULL,
  answered_at timestamptz,
  ended_at timestamptz,
  summary_sent_at timestamptz
);

CREATE INDEX IF NOT EXISTS voice_sessions_subject ON voice_sessions (subject_key, kind, created_at DESC);
CREATE INDEX IF NOT EXISTS voice_sessions_created ON voice_sessions (created_at);
CREATE INDEX IF NOT EXISTS voice_sessions_unsummarized ON voice_sessions (ended_at)
  WHERE summary_sent_at IS NULL AND state IN ('ended', 'failed');

-- Numbers the owner blocked from the screening summary. The hash is an HMAC, so a lookup never needs the number;
-- the sealed copy only lets the owner see a masked number and unblock it.
CREATE TABLE IF NOT EXISTS voice_blocked_numbers (
  subject_key text NOT NULL CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  number_hash bytea NOT NULL CHECK (octet_length(number_hash) = 32),
  sealed_number bytea NOT NULL CHECK (octet_length(sealed_number) BETWEEN 29 AND 256),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (subject_key, number_hash)
);

-- The first name brAIn says when it calls someone on the owner's behalf («по поручению клиента по имени …»).
CREATE TABLE IF NOT EXISTS voice_settings (
  subject_key text PRIMARY KEY CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  sealed_name bytea CHECK (sealed_name IS NULL OR octet_length(sealed_name) BETWEEN 29 AND 512),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
