CREATE TABLE IF NOT EXISTS model_usage (
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  owner_key text NOT NULL,
  model text NOT NULL,
  input_tokens integer NOT NULL CHECK (input_tokens >= 0),
  output_tokens integer NOT NULL CHECK (output_tokens >= 0),
  thinking_tokens integer NOT NULL CHECK (thinking_tokens >= 0),
  total_tokens integer NOT NULL CHECK (total_tokens >= 0),
  voice_seconds integer CHECK (voice_seconds >= 0)
);

CREATE INDEX IF NOT EXISTS model_usage_recorded_at ON model_usage (recorded_at);
