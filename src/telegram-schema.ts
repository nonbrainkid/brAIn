import type { Pool } from 'pg';

const workerColumns = [
  'ingress_inbox.enqueued_at', 'ingress_inbox.reply_accepted_at', 'ingress_inbox.reply_kind', 'ingress_inbox.provider_message_age_ms',
  'telegram_profiles.pending_notification', 'telegram_profiles.pending_notification_hash', 'telegram_profiles.pending_notification_expires_at',
  'notion_request_budget.token_key', 'notion_request_budget.next_request_at', 'notion_request_budget.cooldown_until',
  'conversation_memory.owner_key', 'conversation_memory.event_key', 'conversation_memory.sealed_exchange',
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
