import { createHmac, hkdfSync, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { notificationPreferenceSchema, type NotificationPreference } from './agent-contracts.js';

export const languageSchema = z.enum(['en', 'ru', 'kk']);
export type BotLanguage = z.infer<typeof languageSchema>;
const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const notificationToken = /^[A-Za-z0-9_-]{22}$/u;
const settingsSchema = z.object({
  timezone: z.string().optional(),
  language: languageSchema.optional(),
  /** The language the user last clearly wrote in. Used only when no language was chosen with /language. */
  observedLanguage: languageSchema.optional(),
  reminderMinutes: z.number().int().min(1).max(120).nullable().optional(),
  briefingTime: z.string().regex(timePattern).nullable().optional(),
});

export type TelegramSettings = z.infer<typeof settingsSchema>;
/** The language to write to the user outside a chat reply (reminders, briefings): the chosen one, else the one they last wrote in. */
export const profileLanguage = (settings: TelegramSettings): BotLanguage | undefined => settings.language ?? settings.observedLanguage;
export interface TelegramIdentity { accountId: string; senderId: string }

export class TelegramProfiles {
  private readonly identityKey: Buffer;
  private readonly notificationKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer) {
    this.identityKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn profile owner v1', 32));
    this.notificationKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn profile notification confirmation v1', 32));
  }

  private owner(identity: TelegramIdentity): string {
    return createHmac('sha256', this.identityKey).update(JSON.stringify([identity.accountId, identity.senderId])).digest('hex');
  }

  private notificationHash(identity: TelegramIdentity, chatId: string, token: string, eventId?: string): string {
    const binding = [identity.accountId, identity.senderId, chatId, token];
    if (eventId !== undefined) binding.push('receipt', eventId);
    return createHmac('sha256', this.notificationKey).update(JSON.stringify(binding)).digest('hex');
  }

  async get(identity: TelegramIdentity): Promise<TelegramSettings> {
    const { rows } = await this.pool.query<{ settings: unknown }>('SELECT settings FROM telegram_profiles WHERE owner_key = $1', [this.owner(identity)]);
    return rows[0] ? settingsSchema.parse(rows[0].settings) : {};
  }

  async update(identity: TelegramIdentity, changes: TelegramSettings): Promise<void> {
    const settings = settingsSchema.parse(changes);
    await this.pool.query(`
      INSERT INTO telegram_profiles (owner_key, settings) VALUES ($1, $2)
      ON CONFLICT (owner_key) DO UPDATE SET settings = telegram_profiles.settings || EXCLUDED.settings,
        pending_notification = NULL, pending_notification_hash = NULL, pending_notification_expires_at = NULL
    `, [this.owner(identity), JSON.stringify(settings)]);
  }

  /** Remembers the language of a clear message. Unlike update(), it leaves a pending notification proposal alone. */
  async observeLanguage(identity: TelegramIdentity, language: BotLanguage): Promise<void> {
    await this.pool.query(`
      INSERT INTO telegram_profiles (owner_key, settings) VALUES ($1, $2)
      ON CONFLICT (owner_key) DO UPDATE SET settings = telegram_profiles.settings || EXCLUDED.settings
      WHERE telegram_profiles.settings->>'observedLanguage' IS DISTINCT FROM $3
    `, [this.owner(identity), JSON.stringify({ observedLanguage: languageSchema.parse(language) }), language]);
  }

  async proposeNotification(identity: TelegramIdentity, chatId: string, preference: NotificationPreference): Promise<string> {
    const proposal = notificationPreferenceSchema.parse(preference);
    const patch = proposal.kind === 'reminder' ? { reminderMinutes: proposal.minutes } : { briefingTime: proposal.time };
    const token = randomBytes(16).toString('base64url');
    await this.pool.query(`
      INSERT INTO telegram_profiles (owner_key, settings, pending_notification, pending_notification_hash, pending_notification_expires_at)
      VALUES ($1, '{}'::jsonb, $2::jsonb, $3, statement_timestamp() + interval '10 minutes')
      ON CONFLICT (owner_key) DO UPDATE SET pending_notification = EXCLUDED.pending_notification,
        pending_notification_hash = EXCLUDED.pending_notification_hash,
        pending_notification_expires_at = EXCLUDED.pending_notification_expires_at
    `, [this.owner(identity), JSON.stringify(patch), this.notificationHash(identity, chatId, token)]);
    return token;
  }

  async confirmNotification(identity: TelegramIdentity, chatId: string, token: string, eventId: string): Promise<boolean> {
    if (!notificationToken.test(token) || !eventId || eventId.length > 128) return false;
    const result = await this.pool.query(`
      UPDATE telegram_profiles SET settings = CASE WHEN pending_notification IS NULL
        THEN settings ELSE settings || pending_notification END,
        pending_notification_expires_at = CASE WHEN pending_notification IS NULL
          THEN pending_notification_expires_at ELSE statement_timestamp() + interval '15 minutes' END,
        pending_notification = NULL, pending_notification_hash = $3
      WHERE owner_key = $1
        AND pending_notification_expires_at > statement_timestamp()
        AND ((pending_notification IS NOT NULL AND pending_notification_hash = $2)
          OR (pending_notification IS NULL AND pending_notification_hash = $3))
    `, [this.owner(identity), this.notificationHash(identity, chatId, token),
      this.notificationHash(identity, chatId, token, eventId)]);
    return result.rowCount === 1;
  }

  async purgeNotificationProposals(): Promise<void> {
    await this.pool.query(`
      UPDATE telegram_profiles SET pending_notification = NULL, pending_notification_hash = NULL,
        pending_notification_expires_at = NULL
      WHERE pending_notification_expires_at <= statement_timestamp()
    `);
  }

  async clear(identity: TelegramIdentity): Promise<void> {
    await this.pool.query('DELETE FROM telegram_profiles WHERE owner_key = $1', [this.owner(identity)]);
  }
}

function validTimezone(value: string): string | undefined {
  if (!/^[A-Za-z][A-Za-z0-9_+/-]{0,80}$/.test(value)) return undefined;
  try {
    return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

type SettingsCommand = { kind: 'show' } | { kind: 'set'; changes: TelegramSettings; acknowledgement: string }
  | { kind: 'invalid'; usage: string };

export function parseSettingsCommand(text: string): SettingsCommand | null {
  const match = /^\/(settings|timezone|language|reminder|briefing)(?:@[\w_]+)?(?:\s+(.+))?$/u.exec(text.trim());
  if (!match) return null;
  const argument = match[2]?.trim();
  switch (match[1]) {
    case 'settings': return { kind: 'show' };
    case 'timezone': {
      const timezone = argument ? validTimezone(argument) : undefined;
      return timezone ? { kind: 'set', changes: { timezone }, acknowledgement: `Time zone set to ${timezone}.` }
        : { kind: 'invalid', usage: 'Send /timezone Asia/Almaty or another IANA time zone.' };
    }
    case 'language': {
      const parsed = languageSchema.safeParse(argument);
      if (!parsed.success) return { kind: 'invalid', usage: 'Choose /language kk, /language ru, or /language en.' };
      return { kind: 'set', changes: { language: parsed.data },
        acknowledgement: { en: 'Language set to English.', ru: 'Язык ответов: русский.', kk: 'Жауап тілі: қазақша.' }[parsed.data] };
    }
    case 'reminder': {
      if (argument === 'off') return { kind: 'set', changes: { reminderMinutes: null }, acknowledgement: 'Meeting reminders are off.' };
      const minutes = argument && /^\d{1,3}$/.test(argument) ? Number(argument) : NaN;
      if (minutes >= 1 && minutes <= 120) return { kind: 'set', changes: { reminderMinutes: minutes }, acknowledgement: `Meeting reminders set for ${minutes} min before the start.` };
      return { kind: 'invalid', usage: 'Send /reminder 15 for a 15 min reminder, or /reminder off.' };
    }
    case 'briefing': {
      if (argument === 'off') return { kind: 'set', changes: { briefingTime: null }, acknowledgement: 'Morning briefings are off.' };
      if (argument && timePattern.test(argument)) return { kind: 'set', changes: { briefingTime: argument }, acknowledgement: `Morning briefing set for ${argument} local time.` };
      return { kind: 'invalid', usage: 'Send /briefing 08:30 for a local briefing, or /briefing off.' };
    }
    default: return null;
  }
}
