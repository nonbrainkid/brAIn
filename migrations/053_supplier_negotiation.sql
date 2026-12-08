-- Bounded autonomous negotiation with event suppliers (NEGOTIATION_AUTOSEND_ENABLED, off by default).
-- A mandate is what the owner confirmed with a tap for one event brief: the suppliers (addresses the owner typed), the
-- price ceiling and total budget, an optional floor and counter step, the deadline and the must-have conditions.
-- Inside it brAIn may send the request, at most two follow-ups and at most two counter-offers per supplier, never above
-- the ceiling. It never accepts, books, pays or shares the owner's contacts: those stay owner taps. Suppliers, addresses
-- and amounts live only inside sealed_payload (AES-GCM, bound to the owner and the row).
CREATE TABLE IF NOT EXISTS negotiation_mandates (
  owner_subject_key text NOT NULL CHECK (owner_subject_key ~ '^[0-9a-f]{64}$'),
  id uuid NOT NULL,
  brief_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'proposed' CHECK (state IN ('proposed', 'active', 'paused', 'stopped', 'expired', 'completed')),
  sealed_payload bytea NOT NULL CHECK (octet_length(sealed_payload) BETWEEN 29 AND 65536),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  deadline timestamptz NOT NULL,
  confirmed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (owner_subject_key, id)
);

-- One open mandate per brief: a new proposal replaces an unconfirmed one, an active or paused one has to be stopped first.
CREATE UNIQUE INDEX IF NOT EXISTS negotiation_mandates_open ON negotiation_mandates (owner_subject_key, brief_id)
  WHERE state IN ('proposed', 'active', 'paused');
CREATE INDEX IF NOT EXISTS negotiation_mandates_deadline ON negotiation_mandates (deadline);

-- Audit trail of every autonomous step (and every owner decision) on a mandate, shown with /event-auto-log.
-- sent marks an email brAIn sent on its own; the hourly rate limit counts those rows.
CREATE TABLE IF NOT EXISTS negotiation_audit (
  owner_subject_key text NOT NULL CHECK (owner_subject_key ~ '^[0-9a-f]{64}$'),
  mandate_id uuid NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  kind text NOT NULL CHECK (kind ~ '^[a-z_]{1,40}$'),
  autonomous boolean NOT NULL,
  sent boolean NOT NULL DEFAULT false,
  sealed_detail bytea NOT NULL CHECK (octet_length(sealed_detail) BETWEEN 29 AND 8192),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (owner_subject_key, mandate_id, seq),
  FOREIGN KEY (owner_subject_key, mandate_id) REFERENCES negotiation_mandates (owner_subject_key, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS negotiation_audit_sent ON negotiation_audit (owner_subject_key, created_at) WHERE sent;
