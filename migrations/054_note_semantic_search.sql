-- Semantic note search (SEMANTIC_SEARCH_ENABLED, off by default). An embedding can leak the note it was made from, so
-- a vector is stored exactly like note text: sealed with AES-256-GCM, bound to the owner, note, model, size and the note
-- version it describes. There is no pgvector; similarity is computed in the application over one owner's vectors.
-- Deleting a note (forget, /delete-my-data, restore of an erasure receipt) cascades to its vector.
CREATE TABLE IF NOT EXISTS second_brain_note_vectors (
  subject_key text NOT NULL,
  note_id uuid NOT NULL,
  model text NOT NULL CHECK (model ~ '^gemini-embedding-[a-z0-9.-]{1,60}$'),
  dimensions integer NOT NULL CHECK (dimensions BETWEEN 8 AND 3072),
  content_version timestamptz NOT NULL,
  sealed_vector bytea NOT NULL CHECK (octet_length(sealed_vector) BETWEEN 29 AND 16 * 1024),
  embedded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (subject_key, note_id),
  FOREIGN KEY (subject_key, note_id) REFERENCES second_brain_notes (subject_key, id) ON DELETE CASCADE
);

-- Texts sent to the embedding API per owner and UTC day (a cost cap, not a log of content).
CREATE TABLE IF NOT EXISTS second_brain_embedding_budget (
  subject_key text NOT NULL,
  day date NOT NULL,
  texts integer NOT NULL CHECK (texts >= 0),
  PRIMARY KEY (subject_key, day)
);
