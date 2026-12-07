ALTER TABLE meeting_coordination ADD COLUMN IF NOT EXISTS sealed_meeting_change bytea;

DO $migration$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'meeting_coordination'::regclass
      AND attname = 'meeting_change_retain_until' AND NOT attisdropped
  ) THEN
    ALTER TABLE meeting_coordination ADD COLUMN meeting_change_retain_until timestamptz;
    -- Prior sealed invitations have no readable event interval. Bound legacy retention from their existing deadline.
    UPDATE meeting_coordination SET meeting_change_retain_until = expires_at + interval '22 days'
    WHERE state = 'booked' AND sealed_invitation IS NOT NULL;
  END IF;
END
$migration$;
