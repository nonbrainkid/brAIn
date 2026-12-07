ALTER TABLE group_meetings ADD COLUMN IF NOT EXISTS sealed_invitation bytea
  CHECK (sealed_invitation IS NULL OR state = 'booked');

ALTER TABLE group_meeting_guests ADD COLUMN IF NOT EXISTS sealed_invite_consent bytea
  CHECK (sealed_invite_consent IS NULL OR participant_subject_key IS NOT NULL);
