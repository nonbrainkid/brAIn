import pg from 'pg';
import { z } from 'zod';

export function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export function databasePool(): pg.Pool {
  const pool = new pg.Pool({
    connectionString: requireEnv('DATABASE_URL'),
    max: 5,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
  });
  pool.on('error', () => console.error('Postgres idle connection closed'));
  return pool;
}

export function inboxKey(): Buffer {
  const encoded = requireEnv('INBOX_ENCRYPTION_KEY');
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) {
    throw new Error('INBOX_ENCRYPTION_KEY must be a base64-encoded 32-byte key');
  }
  return key;
}

export function telegramWebhookSecret(): string {
  const secret = requireEnv('TELEGRAM_WEBHOOK_SECRET');
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(secret)) throw new Error('Invalid Telegram webhook secret format');
  return secret;
}

export function telegramActiveUsers(): ReadonlySet<string> {
  const ids = (process.env.TELEGRAM_ACTIVE_USER_IDS ?? '').split(',').map((id) => id.trim()).filter(Boolean);
  if (ids.some((id) => !/^[1-9]\d*$/.test(id))) throw new Error('Invalid Telegram active user list');
  return new Set(ids);
}

export function modelRequestsPerMinute(): number {
  const result = z.coerce.number().int().min(1).max(120).safeParse(process.env.MODEL_REQUESTS_PER_MINUTE ?? 12);
  if (!result.success) throw new Error('MODEL_REQUESTS_PER_MINUTE must be an integer from 1 to 120');
  return result.data;
}

const dataSourceId = z.string().transform((value) => value.trim().toLowerCase().replaceAll('-', ''))
  .pipe(z.string().regex(/^[a-f0-9]{32}$/))
  .transform((value) => value.replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5'));
const workspaceSettingsSchema = z.object({
  token: z.string().trim().min(1),
  timezone: z.string().trim().min(1),
  dataSourceIds: z.object({ meeting: dataSourceId, task: dataSourceId, note: dataSourceId, person: dataSourceId.optional() }),
  reminderMinutes: z.number().int().min(1).max(120).nullable().optional(),
  briefingTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).nullable().optional(),
});

export function parseWorkspaceSettings(input: unknown) {
  try {
    const settings = workspaceSettingsSchema.parse(input);
    new Intl.DateTimeFormat('en', { timeZone: settings.timezone });
    const ids = Object.values(settings.dataSourceIds).filter((id): id is string => id !== undefined);
    if (new Set(ids).size !== ids.length) throw new Error('Repeated data source');
    return settings;
  } catch {
    throw new Error('Invalid workspace settings');
  }
}

export function telegramWorkspaces(value = process.env.TELEGRAM_WORKSPACES_JSON ?? '{}') {
  try {
    const map = z.record(z.string().regex(/^[1-9]\d*$/), z.unknown()).parse(JSON.parse(value));
    const workspaces = Object.entries(map).map(([sender, settings]) => [sender, parseWorkspaceSettings(settings)] as const);
    const seen = new Set<string>();
    for (const [, workspace] of workspaces) {
      for (const id of Object.values(workspace.dataSourceIds)) {
        if (id === undefined) continue;
        if (seen.has(id)) throw new Error('Repeated data source');
        seen.add(id);
      }
    }
    return new Map(workspaces);
  } catch {
    throw new Error('TELEGRAM_WORKSPACES_JSON needs valid per-user tokens, timezones and distinct data sources');
  }
}
