CREATE TABLE IF NOT EXISTS event_provider_listings (
  owner_subject_key text PRIMARY KEY,
  scope_key bytea CHECK (octet_length(scope_key) = 32),
  authored_at timestamptz NOT NULL,
  update_id bigint NOT NULL CHECK (update_id BETWEEN 0 AND 9007199254740991),
  expires_at timestamptz NOT NULL,
  sealed_payload bytea,
  CHECK ((scope_key IS NULL) = (sealed_payload IS NULL))
);

CREATE INDEX IF NOT EXISTS event_provider_listings_scope
  ON event_provider_listings (scope_key, authored_at DESC, update_id DESC, owner_subject_key)
  WHERE sealed_payload IS NOT NULL;
CREATE INDEX IF NOT EXISTS event_provider_listings_expiry ON event_provider_listings (expires_at);
