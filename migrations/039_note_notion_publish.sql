ALTER TABLE notion_connections
  ADD COLUMN IF NOT EXISTS generation uuid NOT NULL DEFAULT gen_random_uuid();

CREATE TABLE IF NOT EXISTS second_brain_notion_claims (
  subject_key text NOT NULL,
  marker_key text NOT NULL CHECK (marker_key ~ '^[a-f0-9]{64}$'),
  claim_id uuid NOT NULL,
  from_note_id uuid NOT NULL,
  to_note_id uuid,
  PRIMARY KEY (subject_key, marker_key),
  CHECK (from_note_id <> to_note_id),
  FOREIGN KEY (subject_key, from_note_id) REFERENCES second_brain_notes (subject_key, id) ON DELETE CASCADE,
  FOREIGN KEY (subject_key, to_note_id) REFERENCES second_brain_notes (subject_key, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS second_brain_notion_claims_from_note
  ON second_brain_notion_claims (subject_key, from_note_id);
CREATE INDEX IF NOT EXISTS second_brain_notion_claims_to_note
  ON second_brain_notion_claims (subject_key, to_note_id) WHERE to_note_id IS NOT NULL;
