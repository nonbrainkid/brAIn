ALTER TABLE model_usage
  ADD COLUMN IF NOT EXISTS input_text_tokens integer CHECK (input_text_tokens BETWEEN 0 AND input_tokens),
  ADD COLUMN IF NOT EXISTS input_audio_tokens integer CHECK (input_audio_tokens BETWEEN 0 AND input_tokens);

CREATE INDEX IF NOT EXISTS model_usage_owner_recorded_at ON model_usage (owner_key, recorded_at);
