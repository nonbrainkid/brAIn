-- One brAIn account across Telegram and the official WhatsApp Business Cloud API (docs/WHATSAPP.md).
-- A Telegram account is its own canonical owner, so no existing row moves: every per-user store keeps the keys derived
-- from (TELEGRAM_ACCOUNT_ID, Telegram user id). A WhatsApp sender is resolved by the worker to one canonical sender id:
--   linked_*      the Telegram account it was linked to, after that account's owner confirmed the link in Telegram;
--   own_sender_id otherwise a synthetic id from 8e18 upwards for a WhatsApp-only account. Telegram user ids fit in
--                 52 bits, so the ranges never meet and Telegram API calls to a synthetic id are refused locally.
-- Senders are stored only as keyed hashes; the WhatsApp address and the linked Telegram id are sealed with AES-GCM.
CREATE TABLE IF NOT EXISTS channel_identities (
  identity_key text PRIMARY KEY CHECK (identity_key ~ '^[0-9a-f]{64}$'),
  provider text NOT NULL CHECK (provider = 'whatsapp'),
  sealed_address bytea NOT NULL CHECK (octet_length(sealed_address) BETWEEN 29 AND 1024),
  own_sender_id text NOT NULL UNIQUE CHECK (own_sender_id ~ '^[89][0-9]{18}$'),
  own_subject_key text NOT NULL UNIQUE CHECK (own_subject_key ~ '^[0-9a-f]{64}$'),
  linked_subject_key text CHECK (linked_subject_key IS NULL OR linked_subject_key ~ '^[0-9a-f]{64}$'),
  sealed_linked_sender bytea CHECK (sealed_linked_sender IS NULL OR octet_length(sealed_linked_sender) BETWEEN 29 AND 256),
  linked_at timestamptz,
  -- Reminders and briefs of the linked account go here instead of Telegram while the 24-hour window is open.
  notify_here boolean NOT NULL DEFAULT false,
  -- Inbox identity of this WhatsApp sender, so an erasure can drop its queued messages.
  queue_identity bytea NOT NULL CHECK (octet_length(queue_identity) = 32),
  -- Timestamp of the latest inbound message: the WhatsApp customer service window is 24 hours from it.
  last_inbound_at timestamptz,
  -- Options of the latest numbered-text menu (more than 10 buttons), answered with a number.
  sealed_menu bytea CHECK (sealed_menu IS NULL OR octet_length(sealed_menu) BETWEEN 29 AND 8192),
  menu_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CHECK ((linked_subject_key IS NULL) = (sealed_linked_sender IS NULL)),
  CHECK ((linked_subject_key IS NULL) = (linked_at IS NULL)),
  CHECK (linked_subject_key IS NOT NULL OR NOT notify_here),
  CHECK ((sealed_menu IS NULL) = (menu_expires_at IS NULL))
);

-- At most one WhatsApp number per account keeps routing and the confirmation text unambiguous.
CREATE UNIQUE INDEX IF NOT EXISTS channel_identities_one_per_account
  ON channel_identities (linked_subject_key) WHERE linked_subject_key IS NOT NULL;

-- One-time link codes issued in Telegram (/link-whatsapp). The code is never stored: a keyed hash of its 4-character
-- locator finds the row and a keyed hash of its 8-character secret proves it. A redeemed code waits for the owner's
-- Yes/No in Telegram; the button token is stored as a keyed hash too.
CREATE TABLE IF NOT EXISTS channel_link_codes (
  locator_hash text PRIMARY KEY CHECK (locator_hash ~ '^[0-9a-f]{64}$'),
  secret_hash text NOT NULL CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  owner_subject_key text NOT NULL UNIQUE CHECK (owner_subject_key ~ '^[0-9a-f]{64}$'),
  sealed_owner bytea NOT NULL CHECK (octet_length(sealed_owner) BETWEEN 29 AND 256),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  expires_at timestamptz NOT NULL,
  identity_key text CHECK (identity_key IS NULL OR identity_key ~ '^[0-9a-f]{64}$'),
  confirm_hash text CHECK (confirm_hash IS NULL OR confirm_hash ~ '^[0-9a-f]{64}$'),
  confirm_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CHECK ((identity_key IS NULL) = (confirm_hash IS NULL)),
  CHECK ((identity_key IS NULL) = (confirm_expires_at IS NULL))
);
CREATE INDEX IF NOT EXISTS channel_link_codes_expiry ON channel_link_codes (expires_at);

-- Failed code attempts per WhatsApp sender in a rolling one-hour window.
CREATE TABLE IF NOT EXISTS channel_link_attempts (
  sender_key text PRIMARY KEY CHECK (sender_key ~ '^[0-9a-f]{64}$'),
  window_started_at timestamptz NOT NULL,
  failures integer NOT NULL CHECK (failures >= 0)
);
