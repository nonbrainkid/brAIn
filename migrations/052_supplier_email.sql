-- Email to suppliers through the owner's own Gmail (gmail.send). Every message is a draft until the owner taps
-- "Send" in Telegram. Recipient, subject and body live only inside sealed_payload (AES-GCM, bound to the owner and the
-- row). sent_at is set when a send is claimed, so the per-day limit counts attempts, not only confirmed deliveries.
CREATE TABLE IF NOT EXISTS supplier_email_requests (
  owner_subject_key text NOT NULL CHECK (owner_subject_key ~ '^[0-9a-f]{64}$'),
  id uuid NOT NULL,
  brief_id uuid NOT NULL,
  lead_id text NOT NULL CHECK (lead_id ~ '^[A-Za-z0-9_-]{1,80}$'),
  state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'sending', 'sent', 'failed', 'unknown', 'cancelled')),
  sealed_payload bytea NOT NULL CHECK (octet_length(sealed_payload) BETWEEN 29 AND 32768),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  sent_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (owner_subject_key, id)
);

CREATE INDEX IF NOT EXISTS supplier_email_requests_sent ON supplier_email_requests (owner_subject_key, sent_at) WHERE sent_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS supplier_email_requests_expiry ON supplier_email_requests (expires_at);

-- A supplier reply the owner forwarded or pasted, waiting for the owner to pick the request it belongs to or to confirm
-- the extracted terms. Text is untrusted data and is kept sealed for at most one hour.
CREATE TABLE IF NOT EXISTS supplier_email_inbound (
  owner_subject_key text NOT NULL CHECK (owner_subject_key ~ '^[0-9a-f]{64}$'),
  id uuid NOT NULL,
  request_id uuid,
  sealed_payload bytea NOT NULL CHECK (octet_length(sealed_payload) BETWEEN 29 AND 32768),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (owner_subject_key, id)
);

CREATE INDEX IF NOT EXISTS supplier_email_inbound_expiry ON supplier_email_inbound (expires_at);
