CREATE TABLE IF NOT EXISTS ingress_inbox (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider text NOT NULL,
  account_id text NOT NULL,
  event_id text NOT NULL,
  identity_key bytea NOT NULL,
  sealed_event bytea,
  available_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  content_expires_at timestamptz NOT NULL DEFAULT statement_timestamp() + interval '15 minutes',
  dedupe_until timestamptz NOT NULL DEFAULT statement_timestamp() + interval '7 days',
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_id uuid,
  lease_until timestamptz,
  UNIQUE (provider, account_id, event_id),
  CHECK ((lease_id IS NULL) = (lease_until IS NULL)),
  CHECK (sealed_event IS NOT NULL OR lease_id IS NULL)
);

CREATE INDEX IF NOT EXISTS ingress_inbox_ready
  ON ingress_inbox (available_at, id) WHERE sealed_event IS NOT NULL;
CREATE INDEX IF NOT EXISTS ingress_inbox_route_ready
  ON ingress_inbox (provider, account_id, available_at, id) WHERE sealed_event IS NOT NULL;
CREATE INDEX IF NOT EXISTS ingress_inbox_identity
  ON ingress_inbox (identity_key, id) WHERE sealed_event IS NOT NULL;
CREATE INDEX IF NOT EXISTS ingress_inbox_content_expiry
  ON ingress_inbox (content_expires_at) WHERE sealed_event IS NOT NULL;
CREATE INDEX IF NOT EXISTS ingress_inbox_dedupe_expiry ON ingress_inbox (dedupe_until);
