-- Self-serve pilot access paid with Telegram Stars (currency XTR).
--
-- subscription_access.expires_at: NULL means access does not lapse (invite, owner grant or the env
-- bootstrap list). A paid pass sets it, and every access check treats a passed value as inactive.
ALTER TABLE subscription_access ADD COLUMN IF NOT EXISTS expires_at timestamptz;
-- The expires_at value a renewal offer was already sent for, so each pass gets one offer.
ALTER TABLE subscription_access ADD COLUMN IF NOT EXISTS renewal_offered_for timestamptz;

-- One row per invoice the bot sent. payload is the opaque random id placed in the invoice; the amount,
-- currency and owner are stored here and never read back from the client or from Telegram.
CREATE TABLE IF NOT EXISTS star_invoices (
  payload text PRIMARY KEY CHECK (payload ~ '^[A-Za-z0-9_-]{32}$'),
  subject_key text NOT NULL CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  account_id text NOT NULL,
  currency text NOT NULL CHECK (currency = 'XTR'),
  amount integer NOT NULL CHECK (amount BETWEEN 1 AND 10000),
  period_days integer NOT NULL CHECK (period_days BETWEEN 1 AND 366),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  expires_at timestamptz NOT NULL,
  paid_at timestamptz,
  CHECK (expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS star_invoices_subject ON star_invoices (subject_key, created_at DESC);

-- Financial record, kept after /delete-my-data. telegram_payment_charge_id is the idempotency key:
-- Telegram may redeliver successful_payment. 'unmatched' means money arrived for an invoice we cannot
-- bind to the payer; no access is granted and the owner can refund it.
CREATE TABLE IF NOT EXISTS star_payments (
  charge_id text PRIMARY KEY CHECK (length(charge_id) BETWEEN 1 AND 256),
  payload text REFERENCES star_invoices (payload),
  subject_key text NOT NULL CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  account_id text NOT NULL,
  sealed_user_id bytea NOT NULL CHECK (octet_length(sealed_user_id) BETWEEN 29 AND 128),
  currency text NOT NULL CHECK (currency = 'XTR'),
  amount integer NOT NULL CHECK (amount > 0),
  status text NOT NULL CHECK (status IN ('paid', 'unmatched', 'refunded')),
  granted_days integer NOT NULL DEFAULT 0 CHECK (granted_days BETWEEN 0 AND 366),
  period_start timestamptz,
  period_end timestamptz,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  notified_at timestamptz,
  refunded_at timestamptz,
  CHECK ((status = 'refunded') = (refunded_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS star_payments_subject ON star_payments (subject_key, created_at DESC);
