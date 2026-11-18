CREATE TABLE IF NOT EXISTS telegram_profiles (
  owner_key text PRIMARY KEY,
  settings jsonb NOT NULL
);
