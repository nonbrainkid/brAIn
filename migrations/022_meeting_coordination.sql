CREATE TABLE IF NOT EXISTS meeting_coordination (
  id uuid PRIMARY KEY,
  owner_subject_key text NOT NULL,
  source_key bytea NOT NULL CHECK (octet_length(source_key) = 32),
  token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  sealed_payload bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'answered', 'cancelled', 'booking', 'booked')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  participant_subject_key text CHECK (participant_subject_key <> owner_subject_key),
  selected_slot smallint CHECK (selected_slot BETWEEN 0 AND 2),
  sealed_booking bytea,
  UNIQUE (owner_subject_key, source_key),
  CHECK (state = 'cancelled' OR (state = 'open') = (participant_subject_key IS NULL)),
  CHECK (participant_subject_key IS NOT NULL OR selected_slot IS NULL),
  CHECK (state NOT IN ('booking', 'booked') OR selected_slot IS NOT NULL),
  CHECK ((state = 'booked') = (sealed_booking IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS meeting_coordination_participant ON meeting_coordination (participant_subject_key);
CREATE INDEX IF NOT EXISTS meeting_coordination_retention ON meeting_coordination (expires_at);
