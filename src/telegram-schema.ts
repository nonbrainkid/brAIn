import type { Pool } from 'pg';

const workerColumns = [
  'ingress_inbox.enqueued_at', 'ingress_inbox.reply_accepted_at', 'ingress_inbox.reply_kind', 'ingress_inbox.provider_message_age_ms',
  'telegram_profiles.pending_notification', 'telegram_profiles.pending_notification_hash', 'telegram_profiles.pending_notification_expires_at',
  'notion_request_budget.token_key', 'notion_request_budget.next_request_at', 'notion_request_budget.cooldown_until',
  'conversation_memory.owner_key', 'conversation_memory.event_key', 'conversation_memory.sealed_exchange',
  'second_brain_forget_confirmations.note_id', 'second_brain_forgotten_notes.capture_source_keys',
  'second_brain_note_links.subject_key', 'second_brain_note_links.from_note_id', 'second_brain_note_links.to_note_id',
  'pilot_invitations.token_hash', 'pilot_invitations.target_subject_key', 'pilot_invitations.redeemed_at', 'pilot_activity_days.activity_day',
  'notion_connections.generation', 'second_brain_notion_claims.marker_key',
  'second_brain_notion_claims.from_note_id', 'second_brain_notion_claims.to_note_id', 'second_brain_notion_claims.claim_id',
  'second_brain_github_grants.subject_key', 'second_brain_github_grants.binding_key', 'second_brain_github_grants.generation',
  'telegram_erased_subjects.restore_keys', 'privacy_restore_hold.id',
  'one_off_reminders.subject_key', 'one_off_reminders.sealed_reminder', 'one_off_reminders.next_attempt_at',
  'one_off_reminders.dispatch_deadline', 'one_off_reminders.task_source_changed', 'one_off_reminders.acknowledged_at',
  'meeting_coordination.sealed_payload', 'meeting_coordination.token_hash', 'meeting_coordination.sealed_booking',
  'meeting_coordination.participant_subject_key', 'meeting_coordination.sealed_invitation',
  'meeting_coordination.sealed_meeting_change', 'meeting_coordination.meeting_change_retain_until',
  'group_meetings.sealed_payload', 'group_meetings.sealed_booking', 'group_meeting_guests.token_hash',
  'group_meeting_guests.sealed_vote', 'group_meeting_guests.participant_subject_key',
  'group_meetings.sealed_invitation', 'group_meeting_guests.sealed_invite_consent',
  'group_meetings.sealed_calendar_change',
  'event_sourcing_briefs.sealed_payload', 'event_sourcing_briefs.source_key', 'event_sourcing_briefs.expires_at',
  'event_supplier_contacts.sealed_payload', 'event_supplier_contacts.brief_id', 'event_supplier_contacts.recipient_subject_key', 'event_supplier_contacts.token_key',
  'event_provider_listings.owner_subject_key', 'event_provider_listings.scope_key', 'event_provider_listings.authored_at',
  'event_provider_listings.update_id', 'event_provider_listings.expires_at', 'event_provider_listings.sealed_payload',
  'event_bookings.sealed_payload', 'event_bookings.calendar_state', 'event_bookings.recipient_subject_key', 'event_bookings.retained_until',
  'event_bookings.calendar_claim_token', 'event_bookings.calendar_claim_until', 'event_bookings.calendar_cancelled_at',
  'event_bookings.execution_next_at',
  'event_booking_owner_receipts.booking_id', 'event_booking_owner_receipts.state', 'event_booking_owner_receipts.attempts',
  'event_booking_owner_receipts.queued_at', 'event_booking_owner_receipts.next_attempt_at', 'event_booking_owner_receipts.updated_at',
  'event_booking_owner_receipts.message_id',
  'event_booking_issue_alert_preferences.booking_id', 'event_booking_issue_alert_preferences.consent_id',
  'event_booking_issue_alert_preferences.enabled',
  'event_booking_issue_alerts.booking_id', 'event_booking_issue_alerts.issue_id', 'event_booking_issue_alerts.consent_id',
  'event_booking_issue_alerts.state', 'event_booking_issue_alerts.attempts', 'event_booking_issue_alerts.queued_at',
  'event_booking_issue_alerts.updated_at', 'event_booking_issue_alerts.next_attempt_at', 'event_booking_issue_alerts.message_id',
] as const;
export type TelegramWorkerColumn = typeof workerColumns[number];

export async function missingTelegramWorkerColumns(db: Pick<Pool, 'query'>): Promise<TelegramWorkerColumn[]> {
  const { rows } = await db.query<{ name: TelegramWorkerColumn }>(`
    SELECT required.name
    FROM unnest($1::text[]) WITH ORDINALITY AS required(name, ordinal)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute AS attribute
      WHERE attribute.attrelid = pg_catalog.to_regclass(split_part(required.name, '.', 1))
        AND attribute.attnum > 0 AND NOT attribute.attisdropped
        AND attribute.attname::text = split_part(required.name, '.', 2)
    )
    ORDER BY required.ordinal
  `, [workerColumns]);
  return rows.map(({ name }) => name);
}

export class TelegramWorkerSchemaError extends Error {
  constructor(readonly missing: readonly TelegramWorkerColumn[]) {
    super(`PostgreSQL is missing required Telegram columns (${missing.join(', ')}). Run npm run migrate.`);
    this.name = 'TelegramWorkerSchemaError';
  }
}

export async function assertTelegramWorkerSchema(db: Pick<Pool, 'query'>): Promise<void> {
  const missing = await missingTelegramWorkerColumns(db);
  if (missing.length) throw new TelegramWorkerSchemaError(missing);
}
