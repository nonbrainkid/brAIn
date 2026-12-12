-- The "daily limit reached" notice is posted once per day, separately from the short-lived cooldown notice.
ALTER TABLE telegram_group_digests ADD COLUMN IF NOT EXISTS daily_notice_on date;
