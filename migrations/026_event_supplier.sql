CREATE TABLE IF NOT EXISTS event_supplier_contacts (
  id uuid PRIMARY KEY,
  brief_id uuid NOT NULL REFERENCES event_sourcing_briefs(id) ON DELETE CASCADE,
  owner_subject_key text NOT NULL,
  recipient_subject_key text,
  source_key bytea NOT NULL CHECK (octet_length(source_key) = 32),
  token_key bytea NOT NULL UNIQUE CHECK (octet_length(token_key) = 32),
  state text NOT NULL DEFAULT 'invited' CHECK (state IN ('invited', 'joined', 'bound', 'revoked')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  expires_at timestamptz NOT NULL,
  sealed_payload bytea NOT NULL,
  UNIQUE (owner_subject_key, source_key),
  CHECK (recipient_subject_key IS NULL OR recipient_subject_key <> owner_subject_key),
  CHECK (state <> 'invited' OR recipient_subject_key IS NULL),
  CHECK (state NOT IN ('joined', 'bound') OR recipient_subject_key IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS event_supplier_brief ON event_supplier_contacts (brief_id);
CREATE INDEX IF NOT EXISTS event_supplier_recipient ON event_supplier_contacts (recipient_subject_key);
CREATE INDEX IF NOT EXISTS event_supplier_expiry ON event_supplier_contacts (expires_at);

CREATE OR REPLACE FUNCTION erase_event_supplier_contacts_on_brief_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('DELETE FROM %I.event_supplier_contacts WHERE brief_id = $1', TG_TABLE_SCHEMA) USING OLD.id;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS event_supplier_brief_erasure ON event_sourcing_briefs;
CREATE TRIGGER event_supplier_brief_erasure
AFTER UPDATE OF sealed_payload ON event_sourcing_briefs
FOR EACH ROW WHEN (OLD.sealed_payload IS NOT NULL AND NEW.sealed_payload IS NULL)
EXECUTE FUNCTION erase_event_supplier_contacts_on_brief_delete();
