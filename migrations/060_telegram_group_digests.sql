-- Group chat digests. Group traffic is kept apart from the private-chat agent: nothing here is read by the planner.
-- Chat ids, owner ids, group titles, sender names and message text are sealed; lookups use keyed hashes.
CREATE TABLE IF NOT EXISTS telegram_group_digests (
  chat_key text PRIMARY KEY CHECK (chat_key ~ '^[0-9a-f]{64}$'),
  owner_subject_key text CHECK (owner_subject_key IS NULL OR owner_subject_key ~ '^[0-9a-f]{64}$'),
  sealed_chat_id bytea,
  sealed_owner_id bytea,
  sealed_title bytea,
  active boolean NOT NULL DEFAULT true,
  activated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  summary_last_at timestamptz,
  summary_day date,
  summary_day_count integer NOT NULL DEFAULT 0 CHECK (summary_day_count >= 0),
  limit_notice_at timestamptz,
  last_daily_digest_on date,
  daily_claimed_at timestamptz
);

CREATE INDEX IF NOT EXISTS telegram_group_digests_owner ON telegram_group_digests (owner_subject_key) WHERE owner_subject_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS telegram_group_digests_active ON telegram_group_digests (chat_key) WHERE active;

CREATE TABLE IF NOT EXISTS telegram_group_messages (
  chat_key text NOT NULL CHECK (chat_key ~ '^[0-9a-f]{64}$'),
  message_id bigint NOT NULL,
  sender_key text NOT NULL CHECK (sender_key ~ '^[0-9a-f]{64}$'),
  sealed_sender_name bytea NOT NULL,
  sealed_text bytea NOT NULL,
  sent_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (chat_key, message_id)
);

CREATE INDEX IF NOT EXISTS telegram_group_messages_window ON telegram_group_messages (chat_key, sent_at);
CREATE INDEX IF NOT EXISTS telegram_group_messages_created ON telegram_group_messages (chat_key, created_at);
CREATE INDEX IF NOT EXISTS telegram_group_messages_sender ON telegram_group_messages (chat_key, sender_key);
CREATE INDEX IF NOT EXISTS telegram_group_messages_expiry ON telegram_group_messages (expires_at);

CREATE TABLE IF NOT EXISTS telegram_group_optouts (
  chat_key text NOT NULL CHECK (chat_key ~ '^[0-9a-f]{64}$'),
  sender_key text NOT NULL CHECK (sender_key ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (chat_key, sender_key)
);
