CREATE TABLE IF NOT EXISTS second_brain_note_links (
  subject_key text NOT NULL,
  from_note_id uuid NOT NULL,
  to_note_id uuid NOT NULL,
  PRIMARY KEY (subject_key, from_note_id, to_note_id),
  CHECK (from_note_id <> to_note_id),
  FOREIGN KEY (subject_key, from_note_id) REFERENCES second_brain_notes (subject_key, id) ON DELETE CASCADE,
  FOREIGN KEY (subject_key, to_note_id) REFERENCES second_brain_notes (subject_key, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS second_brain_note_links_incoming
  ON second_brain_note_links (subject_key, to_note_id, from_note_id);
