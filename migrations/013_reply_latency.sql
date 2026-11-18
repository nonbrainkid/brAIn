ALTER TABLE ingress_inbox ADD COLUMN IF NOT EXISTS enqueued_at timestamptz;
UPDATE ingress_inbox SET enqueued_at = content_expires_at - interval '15 minutes' WHERE enqueued_at IS NULL;
ALTER TABLE ingress_inbox ALTER COLUMN enqueued_at SET DEFAULT statement_timestamp();
ALTER TABLE ingress_inbox ALTER COLUMN enqueued_at SET NOT NULL;
ALTER TABLE ingress_inbox ADD COLUMN IF NOT EXISTS reply_accepted_at timestamptz;
ALTER TABLE ingress_inbox ADD COLUMN IF NOT EXISTS reply_kind text;
ALTER TABLE ingress_inbox ADD COLUMN IF NOT EXISTS provider_message_age_ms integer;
CREATE INDEX IF NOT EXISTS ingress_inbox_reply_latency ON ingress_inbox (provider, account_id, reply_accepted_at)
  WHERE reply_accepted_at IS NOT NULL;
