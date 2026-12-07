CREATE TABLE IF NOT EXISTS second_brain_github_grants (
  subject_key text PRIMARY KEY CHECK (subject_key ~ '^[a-f0-9]{64}$'),
  binding_key text NOT NULL CHECK (binding_key ~ '^[a-f0-9]{64}$'),
  generation uuid NOT NULL
);
