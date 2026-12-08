-- When the person agreed to the Google connection. Google apps in Testing mode lose refresh tokens 7 days after
-- consent, so the settings screen shows when access ends and warns before it does.
-- Rows that exist now stay NULL: their consent time is unknown and nothing is guessed.
ALTER TABLE google_connections ADD COLUMN IF NOT EXISTS connected_at timestamptz;
ALTER TABLE google_connections ALTER COLUMN connected_at SET DEFAULT statement_timestamp();
