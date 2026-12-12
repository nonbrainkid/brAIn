CREATE TABLE IF NOT EXISTS group_meetings (
  id uuid PRIMARY KEY,
  owner_subject_key text NOT NULL CHECK (owner_subject_key ~ '^[a-f0-9]{64}$'),
  source_key bytea NOT NULL CHECK (octet_length(source_key) = 32),
  sealed_payload bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  retain_until timestamptz NOT NULL CHECK (retain_until >= expires_at),
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'cancelled', 'booking', 'booked')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  selected_slot smallint CHECK (selected_slot BETWEEN 0 AND 2),
  sealed_booking bytea,
  UNIQUE (owner_subject_key, source_key),
  CHECK ((state IN ('booking', 'booked')) = (selected_slot IS NOT NULL)),
  CHECK ((state = 'booked') = (sealed_booking IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS group_meetings_retention ON group_meetings (retain_until);

CREATE TABLE IF NOT EXISTS group_meeting_guests (
  meeting_id uuid NOT NULL REFERENCES group_meetings (id) ON DELETE CASCADE,
  seat smallint NOT NULL CHECK (seat BETWEEN 0 AND 4),
  token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  participant_subject_key text CHECK (participant_subject_key ~ '^[a-f0-9]{64}$'),
  voted_at timestamptz,
  sealed_vote bytea,
  PRIMARY KEY (meeting_id, seat),
  UNIQUE (meeting_id, participant_subject_key),
  CHECK ((participant_subject_key IS NULL) = (voted_at IS NULL)),
  CHECK ((participant_subject_key IS NULL) = (sealed_vote IS NULL))
);

CREATE INDEX IF NOT EXISTS group_meeting_guests_participant ON group_meeting_guests (participant_subject_key)
  WHERE participant_subject_key IS NOT NULL;
