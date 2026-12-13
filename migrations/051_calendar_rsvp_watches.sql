-- Answers to Google Calendar invitations that brAIn itself created with attendees.
-- One row watches one event for one organizer (subject_key). The scheduler polls events.get (no push channels:
-- no public HTTPS yet), compares attendees' responseStatus with the last status the organizer was told about, and
-- stops when the event ends or is cancelled. Attendee addresses live only inside sealed_payload (AES-GCM, bound to
-- the owner and the row). Busy intervals from FreeBusy are never stored here or anywhere else.
CREATE TABLE IF NOT EXISTS calendar_rsvp_watches (
  subject_key text NOT NULL CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  id uuid NOT NULL,
  meeting_key text NOT NULL CHECK (meeting_key ~ '^[0-9a-f]{64}$'),
  sealed_payload bytea NOT NULL CHECK (octet_length(sealed_payload) BETWEEN 29 AND 16384),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'done')),
  next_poll_at timestamptz NOT NULL,
  poll_step smallint NOT NULL DEFAULT 0 CHECK (poll_step BETWEEN 0 AND 20),
  failures smallint NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND 100),
  expires_at timestamptz NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (subject_key, id),
  UNIQUE (subject_key, meeting_key)
);

CREATE INDEX IF NOT EXISTS calendar_rsvp_watches_due ON calendar_rsvp_watches (subject_key, next_poll_at) WHERE state = 'active';
CREATE INDEX IF NOT EXISTS calendar_rsvp_watches_expiry ON calendar_rsvp_watches (expires_at);
