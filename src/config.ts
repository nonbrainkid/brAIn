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

export const defaultModelRequestsPerDay = 150;

/** The daily model-request cap per user. Unset, empty or 0 means the default, never "off". */
export function modelRequestsPerDay(): number {
  const raw = process.env.MODEL_REQUESTS_PER_DAY?.trim();
  if (!raw) return defaultModelRequestsPerDay;
  const result = z.coerce.number().int().min(0).max(100_000).safeParse(raw);
  if (!result.success) throw new Error('MODEL_REQUESTS_PER_DAY must be an integer from 1 to 100000');
  return result.data === 0 ? defaultModelRequestsPerDay : result.data;
}

export const defaultStudyPlanningModel = 'gemini-3.8-flash';

export type StudyPlannerSettings = { model: string; timeoutMs: number; plansPerDay: number; concurrency: number };

/** STUDY_PLANNER_ENABLED: only the exact value "true" turns the study planner on. Off, brAIn behaves as before it existed. */
export function studyPlannerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.STUDY_PLANNER_ENABLED?.trim() === 'true';
}

/**
 * BRAIN_VIEW_ENABLED: only the exact value "true" turns on the brain view (docs/BRAIN_VIEW.md): /brain, its buttons, moving
 * notes into folders and filing new notes into existing folders. Off, brAIn behaves as before it existed.
 */
export function brainViewEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BRAIN_VIEW_ENABLED?.trim() === 'true';
}

export type BrainWebAppSettings = { enabled: false } | { enabled: true; url: string };

/**
 * The brain map Mini App (docs/BRAIN_VIEW.md, stage B). On only when BRAIN_WEBAPP_ENABLED is exactly "true" AND the brain view
 * itself is on (BRAIN_VIEW_ENABLED). Off: no /app/brain route exists (404) and /brain shows no map button. On, BRAIN_WEBAPP_URL
 * must be the public HTTPS address of the page, https://<host>/app/brain, or startup fails. The error names the variable only.
 */
export function brainWebAppSettings(env: NodeJS.ProcessEnv = process.env): BrainWebAppSettings {
  if (!brainViewEnabled(env) || env.BRAIN_WEBAPP_ENABLED?.trim() !== 'true') return { enabled: false };
  const url = URL.parse(env.BRAIN_WEBAPP_URL?.trim() ?? '');
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/app/brain' || url.search || url.hash
    || env.BRAIN_WEBAPP_URL!.trim().length > 512) {
    throw new Error('BRAIN_WEBAPP_URL must be https://<host>/app/brain when BRAIN_WEBAPP_ENABLED=true');
  }
  return { enabled: true, url: `${url.origin}/app/brain` };
}

/**
 * The smart study planner (docs/SMART_PLANNER.md). GEMINI_PLANNING_MODEL (default gemini-3.8-flash) proposes study units
 * once per plan build, with STUDY_PLAN_TIMEOUT_MS (10000-300000, default 90000). STUDY_PLANS_PER_DAY (default 10) caps plan
 * builds per user and Almaty day, separately from MODEL_REQUESTS_PER_DAY; unset, empty or 0 means the default.
 * STUDY_PLAN_CONCURRENCY (1-8, default 2) is how many builds run at once in the background loop, so a slow build never holds
 * back other users' messages.
 */
export function studyPlannerSettings(env: NodeJS.ProcessEnv = process.env): StudyPlannerSettings {
  const model = z.string().regex(/^gemini-[a-z0-9.-]{1,60}$/u).safeParse(env.GEMINI_PLANNING_MODEL?.trim() || defaultStudyPlanningModel);
  if (!model.success) throw new Error('GEMINI_PLANNING_MODEL must be a Gemini model name');
  const timeoutMs = z.coerce.number().int().min(10_000).max(300_000).safeParse(env.STUDY_PLAN_TIMEOUT_MS?.trim() || 90_000);
  if (!timeoutMs.success) throw new Error('STUDY_PLAN_TIMEOUT_MS must be an integer from 10000 to 300000');
  const plansPerDay = z.coerce.number().int().min(0).max(1000).safeParse(env.STUDY_PLANS_PER_DAY?.trim() || 10);
  if (!plansPerDay.success) throw new Error('STUDY_PLANS_PER_DAY must be an integer from 1 to 1000');
  const concurrency = z.coerce.number().int().min(1).max(8).safeParse(env.STUDY_PLAN_CONCURRENCY?.trim() || 2);
  if (!concurrency.success) throw new Error('STUDY_PLAN_CONCURRENCY must be an integer from 1 to 8');
  return { model: model.data, timeoutMs: timeoutMs.data, plansPerDay: plansPerDay.data === 0 ? 10 : plansPerDay.data,
    concurrency: concurrency.data };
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

/** Length of one paid pass. Fixed, so the invoice text, the grant and the refund always agree. */
export const starsPeriodDays = 30;

export type StarsSettings = { enabled: false } | { enabled: true; price: number; periodDays: number };

/** Telegram Stars payments are off unless TELEGRAM_STARS_ENABLED is exactly "true". */
export function telegramStarsSettings(env: NodeJS.ProcessEnv = process.env): StarsSettings {
  if (env.TELEGRAM_STARS_ENABLED?.trim() !== 'true') return { enabled: false };
  const price = z.coerce.number().int().min(1).max(10_000).safeParse(env.TELEGRAM_STARS_PRICE?.trim() || undefined);
  if (!price.success) throw new Error('TELEGRAM_STARS_PRICE must be an integer from 1 to 10000 when Stars payments are enabled');
  return { enabled: true, price: price.data, periodDays: starsPeriodDays };
}

/** Update types the bot asks Telegram for. pre_checkout_query is requested only when Stars payments are on. */
export function telegramAllowedUpdates(env: NodeJS.ProcessEnv = process.env): string[] {
  // my_chat_member tells the group digest when the bot is removed from a group.
  return env.TELEGRAM_STARS_ENABLED?.trim() === 'true' ? ['message', 'callback_query', 'pre_checkout_query', 'my_chat_member']
    : ['message', 'callback_query', 'my_chat_member'];
}

/**
 * Google apps in Testing mode lose access 7 days after the person agreed. True unless GOOGLE_OAUTH_TESTING_MODE is
 * exactly "false", which is set once the app is published and verified.
 */
export function googleTestingMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.GOOGLE_OAUTH_TESTING_MODE?.trim() !== 'false';
}

export type VoiceCallSettings = { enabled: false }
  | { enabled: true; accountSid: string; authToken: string; fromNumber: string };

/**
 * Phone calls for unacknowledged reminders are off unless VOICE_CALLS_ENABLED is exactly "true".
 * When on, the Twilio credentials and the caller number are required. Values are never logged.
 */
export function voiceCallSettings(env: NodeJS.ProcessEnv = process.env): VoiceCallSettings {
  if (env.VOICE_CALLS_ENABLED?.trim() !== 'true') return { enabled: false };
  const sid = z.string().regex(/^AC[0-9a-fA-F]{32}$/u).safeParse(env.TWILIO_ACCOUNT_SID?.trim());
  const token = z.string().min(16).max(128).regex(/^[\x21-\x7e]+$/u).safeParse(env.TWILIO_AUTH_TOKEN?.trim());
  const from = z.string().regex(/^\+[1-9]\d{6,14}$/u).safeParse(env.TWILIO_FROM_NUMBER?.trim());
  if (!sid.success || !token.success || !from.success) {
    throw new Error('TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM_NUMBER (E.164) must be valid when VOICE_CALLS_ENABLED=true');
  }
  return { enabled: true, accountSid: sid.data, authToken: token.data, fromNumber: from.data };
}

export interface GmailSettings { sendEnabled: boolean; readRepliesEnabled: boolean; sendsPerDay: number }

/**
 * Email to suppliers through the user's own Gmail. Both flags are off unless exactly "true".
 * GMAIL_READ_REPLIES_ENABLED needs the restricted gmail.readonly scope (Google verification plus a CASA assessment)
 * and is meaningless without GMAIL_SEND_ENABLED.
 */
export function gmailSettings(env: NodeJS.ProcessEnv = process.env): GmailSettings {
  const sendEnabled = env.GMAIL_SEND_ENABLED?.trim() === 'true';
  return { sendEnabled, readRepliesEnabled: sendEnabled && env.GMAIL_READ_REPLIES_ENABLED?.trim() === 'true', sendsPerDay: 20 };
}

/**
 * Kill switch of the bounded autonomous supplier negotiation (src/negotiation.ts). Off unless exactly "true"; it also
 * needs GMAIL_SEND_ENABLED. With it off every supplier email stays a manual tap, whatever mandates are stored.
 */
export function negotiationAutosendEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NEGOTIATION_AUTOSEND_ENABLED?.trim() === 'true';
}

export interface SemanticSearchSettings {
  enabled: boolean;
  model: string;
  dimensions: number;
  dailyTexts: number;
  minScore: number;
}

/**
 * Search of notes by meaning is off unless SEMANTIC_SEARCH_ENABLED is exactly "true". It also needs GEMINI_API_KEY.
 * Vectors of other sizes or models are re-embedded in the background, so changing GEMINI_EMBEDDING_MODEL is safe.
 */
export function semanticSearchSettings(env: NodeJS.ProcessEnv = process.env): SemanticSearchSettings {
  if (env.SEMANTIC_SEARCH_ENABLED?.trim() !== 'true' || !env.GEMINI_API_KEY?.trim()) {
    return { enabled: false, model: 'gemini-embedding-2', dimensions: 768, dailyTexts: 1000, minScore: 0.65 };
  }
  const model = z.string().regex(/^gemini-embedding-[a-z0-9.-]{1,60}$/u)
    .safeParse(env.GEMINI_EMBEDDING_MODEL?.trim() || 'gemini-embedding-2');
  const dimensions = z.coerce.number().int().min(128).max(3072).safeParse(env.GEMINI_EMBEDDING_DIMENSIONS?.trim() || 768);
  const dailyTexts = z.coerce.number().int().min(1).max(100_000).safeParse(env.SEMANTIC_DAILY_EMBEDDING_BUDGET?.trim() || 1000);
  const minScore = z.coerce.number().min(0).max(1).safeParse(env.SEMANTIC_MIN_SCORE?.trim() || 0.65);
  if (!model.success || !dimensions.success || !dailyTexts.success || !minScore.success) {
    throw new Error('GEMINI_EMBEDDING_MODEL, GEMINI_EMBEDDING_DIMENSIONS (128-3072), SEMANTIC_DAILY_EMBEDDING_BUDGET and SEMANTIC_MIN_SCORE must be valid');
  }
  return { enabled: true,
    model: model.data, dimensions: dimensions.data, dailyTexts: dailyTexts.data, minScore: minScore.data };
}

export type ChannelAccountSettings = { linkIdleDays: number; guestRetentionDays: number };

function days(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!/^\d{1,4}$/u.test(raw) || value < 1 || value > 3650) throw new Error(`${name} must be a whole number of days from 1 to 3650`);
  return value;
}

/**
 * Lifetime of WhatsApp identities (docs/WHATSAPP.md). A linked number that sent nothing for WHATSAPP_LINK_IDLE_DAYS (default
 * 90) is unlinked: WhatsApp numbers are recycled, and a new owner must not inherit the account. A guest identity (never
 * linked or given access) is erased after WHATSAPP_GUEST_RETENTION_DAYS (default 30) without a message.
 */
export function channelAccountSettings(env: NodeJS.ProcessEnv = process.env): ChannelAccountSettings {
  return { linkIdleDays: days(env, 'WHATSAPP_LINK_IDLE_DAYS', 90), guestRetentionDays: days(env, 'WHATSAPP_GUEST_RETENTION_DAYS', 30) };
}

export type WhatsAppCloudSettings = { enabled: false } | {
  enabled: true;
  phoneNumberId: string;
  accessToken: string;
  appSecret: string;
  verifyToken: string;
  apiVersion: string;
  /** Optional public business number (digits only) for a wa.me link next to the link code. */
  displayNumber?: string;
};

/** Graph API version documented in Meta's Cloud API examples on 2026-12-08. Override with WHATSAPP_CLOUD_API_VERSION. */
export const defaultWhatsAppCloudApiVersion = 'v27.0';

/**
 * The official WhatsApp Business Cloud API channel (docs/WHATSAPP.md). Off unless WHATSAPP_CLOUD_ENABLED is exactly "true";
 * off keeps every existing behavior and registers no route. When on, every credential must be valid or startup fails.
 * Errors name the variables, never their values.
 */
export function whatsappCloudSettings(env: NodeJS.ProcessEnv = process.env): WhatsAppCloudSettings {
  if (env.WHATSAPP_CLOUD_ENABLED?.trim() !== 'true') return { enabled: false };
  const checks = {
    WHATSAPP_CLOUD_PHONE_NUMBER_ID: z.string().regex(/^[1-9]\d{4,24}$/u),
    WHATSAPP_CLOUD_ACCESS_TOKEN: z.string().min(20).max(2048).regex(/^[\x21-\x7e]+$/u),
    WHATSAPP_CLOUD_APP_SECRET: z.string().min(16).max(256).regex(/^[A-Za-z0-9]+$/u),
    WHATSAPP_CLOUD_VERIFY_TOKEN: z.string().min(16).max(256).regex(/^[A-Za-z0-9._~-]+$/u),
    WHATSAPP_CLOUD_API_VERSION: z.string().regex(/^v\d{1,3}\.\d{1,2}$/u),
  } as const;
  const values: Record<keyof typeof checks, string | undefined> = {
    WHATSAPP_CLOUD_PHONE_NUMBER_ID: env.WHATSAPP_CLOUD_PHONE_NUMBER_ID?.trim(),
    WHATSAPP_CLOUD_ACCESS_TOKEN: env.WHATSAPP_CLOUD_ACCESS_TOKEN?.trim(),
    WHATSAPP_CLOUD_APP_SECRET: env.WHATSAPP_CLOUD_APP_SECRET?.trim(),
    WHATSAPP_CLOUD_VERIFY_TOKEN: env.WHATSAPP_CLOUD_VERIFY_TOKEN?.trim(),
    WHATSAPP_CLOUD_API_VERSION: env.WHATSAPP_CLOUD_API_VERSION?.trim() || defaultWhatsAppCloudApiVersion,
  };
  const invalid = (Object.keys(checks) as (keyof typeof checks)[]).filter((name) => !checks[name].safeParse(values[name]).success);
  const display = env.WHATSAPP_CLOUD_DISPLAY_NUMBER?.trim();
  if (display && !/^[1-9]\d{6,14}$/u.test(display)) invalid.push('WHATSAPP_CLOUD_DISPLAY_NUMBER' as keyof typeof checks);
  if (invalid.length) throw new Error(`WhatsApp Cloud API is enabled but these settings are missing or invalid: ${invalid.join(', ')}`);
  return {
    enabled: true,
    phoneNumberId: values.WHATSAPP_CLOUD_PHONE_NUMBER_ID!,
    accessToken: values.WHATSAPP_CLOUD_ACCESS_TOKEN!,
    appSecret: values.WHATSAPP_CLOUD_APP_SECRET!,
    verifyToken: values.WHATSAPP_CLOUD_VERIFY_TOKEN!,
    apiVersion: values.WHATSAPP_CLOUD_API_VERSION!,
    ...(display ? { displayNumber: display } : {}),
  };
}

/** Inbox account of the Cloud API channel. Distinct from the WAHA (waha:...) and WhatsApp Agent prototypes. */
export function whatsappCloudAccountId(phoneNumberId: string): string {
  return `wacloud:${phoneNumberId}`;
}

/** One flow of the voice agent (docs/VOICE.md). Each has its own flag; all are off unless exactly "true". */
export type VoiceAgentFlows = { live: boolean; thirdParty: boolean; screening: boolean };

export type VoiceAgentSettings = { enabled: false; flows: VoiceAgentFlows } | {
  enabled: true;
  flows: VoiceAgentFlows;
  accountSid: string;
  authToken: string;
  fromNumber: string;
  /** Public HTTPS origin that Twilio calls (no port, no path): the signature covers this exact URL. */
  baseUrl: string;
  allowedPrefixes: string[];
  live: { maxSeconds: number; maxTurns: number; dailyCalls: number };
  thirdParty: { maxSeconds: number; maxTurns: number; dailyCalls: number };
  screening: { maxSeconds: number; dailyCalls: number; lines: ReadonlyMap<string, string> };
  /** Cost guard across every voice-agent call of this deployment, in billed (rounded-up) minutes. */
  minutes: { daily: number; monthly: number };
};

const integerSetting = (value: string | undefined, fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).safeParse(value?.trim() || fallback);

/**
 * The voice agent: VOICE_LIVE_ENABLED (a phone conversation with the owner), VOICE_THIRD_PARTY_CALLS_ENABLED (calls to
 * suppliers and other businesses) and VOICE_SCREENING_ENABLED (answering unknown callers). With every flag off nothing is
 * validated, no route exists and behaviour is unchanged. With any flag on, the Twilio credentials and VOICE_WEBHOOK_BASE_URL
 * are required. Errors name the variables, never their values.
 */
export function voiceAgentSettings(env: NodeJS.ProcessEnv = process.env): VoiceAgentSettings {
  const flows = {
    live: env.VOICE_LIVE_ENABLED?.trim() === 'true',
    thirdParty: env.VOICE_THIRD_PARTY_CALLS_ENABLED?.trim() === 'true',
    screening: env.VOICE_SCREENING_ENABLED?.trim() === 'true',
  };
  if (!flows.live && !flows.thirdParty && !flows.screening) return { enabled: false, flows };
  const invalid: string[] = [];
  const sid = z.string().regex(/^AC[0-9a-fA-F]{32}$/u).safeParse(env.TWILIO_ACCOUNT_SID?.trim());
  const token = z.string().min(16).max(128).regex(/^[\x21-\x7e]+$/u).safeParse(env.TWILIO_AUTH_TOKEN?.trim());
  const from = z.string().regex(/^\+[1-9]\d{6,14}$/u).safeParse(env.TWILIO_FROM_NUMBER?.trim());
  if (!sid.success) invalid.push('TWILIO_ACCOUNT_SID');
  if (!token.success) invalid.push('TWILIO_AUTH_TOKEN');
  if (!from.success) invalid.push('TWILIO_FROM_NUMBER');
  // Twilio drops the port from HTTPS voice webhook URLs before signing, so the origin must not carry one.
  const base = env.VOICE_WEBHOOK_BASE_URL?.trim().replace(/\/+$/u, '') ?? '';
  const parsedBase = URL.parse(base);
  if (!parsedBase || parsedBase.protocol !== 'https:' || parsedBase.port || parsedBase.username || parsedBase.password
    || parsedBase.pathname !== '/' || parsedBase.search || parsedBase.hash || `${parsedBase.origin}` !== base) {
    invalid.push('VOICE_WEBHOOK_BASE_URL');
  }
  const prefixes = (env.VOICE_ALLOWED_COUNTRY_PREFIXES?.trim() || '+7').split(',').map((value) => value.trim()).filter(Boolean);
  if (!prefixes.length || prefixes.some((prefix) => !/^\+[1-9]\d{0,5}$/u.test(prefix))) invalid.push('VOICE_ALLOWED_COUNTRY_PREFIXES');
  const numbers = {
    VOICE_LIVE_MAX_SECONDS: integerSetting(env.VOICE_LIVE_MAX_SECONDS, 600, 60, 1800),
    VOICE_LIVE_MAX_TURNS: integerSetting(env.VOICE_LIVE_MAX_TURNS, 20, 2, 60),
    VOICE_LIVE_DAILY_CAP: integerSetting(env.VOICE_LIVE_DAILY_CAP, 5, 1, 50),
    VOICE_THIRD_PARTY_MAX_SECONDS: integerSetting(env.VOICE_THIRD_PARTY_MAX_SECONDS, 180, 30, 900),
    VOICE_THIRD_PARTY_MAX_TURNS: integerSetting(env.VOICE_THIRD_PARTY_MAX_TURNS, 8, 2, 30),
    VOICE_THIRD_PARTY_DAILY_CAP: integerSetting(env.VOICE_THIRD_PARTY_DAILY_CAP, 5, 1, 50),
    VOICE_SCREENING_MAX_SECONDS: integerSetting(env.VOICE_SCREENING_MAX_SECONDS, 90, 30, 300),
    VOICE_SCREENING_DAILY_CAP: integerSetting(env.VOICE_SCREENING_DAILY_CAP, 20, 1, 500),
    VOICE_DAILY_MINUTES_CAP: integerSetting(env.VOICE_DAILY_MINUTES_CAP, 60, 1, 10_000),
    VOICE_MONTHLY_MINUTES_CAP: integerSetting(env.VOICE_MONTHLY_MINUTES_CAP, 600, 1, 100_000),
  };
  for (const [name, result] of Object.entries(numbers)) if (!result.success) invalid.push(name);
  // {"+15551234567": "<owner's Telegram sender ID>"}: which owner a call to each brAIn number is screened for.
  const lines = new Map<string, string>();
  if (flows.screening) {
    try {
      const map = z.record(z.string().regex(/^\+[1-9]\d{6,14}$/u), z.string().regex(/^[1-9]\d{0,19}$/u))
        .parse(JSON.parse(env.VOICE_SCREENING_LINES_JSON?.trim() || '{}'));
      for (const [line, sender] of Object.entries(map)) lines.set(line, sender);
      if (!lines.size) invalid.push('VOICE_SCREENING_LINES_JSON');
    } catch {
      invalid.push('VOICE_SCREENING_LINES_JSON');
    }
  }
  if (invalid.length) throw new Error(`The voice agent is enabled but these settings are missing or invalid: ${invalid.join(', ')}`);
  const value = (name: keyof typeof numbers) => (numbers[name] as { data: number }).data;
  return {
    enabled: true, flows,
    accountSid: sid.data!, authToken: token.data!, fromNumber: from.data!, baseUrl: base,
    allowedPrefixes: prefixes,
    live: { maxSeconds: value('VOICE_LIVE_MAX_SECONDS'), maxTurns: value('VOICE_LIVE_MAX_TURNS'), dailyCalls: value('VOICE_LIVE_DAILY_CAP') },
    thirdParty: { maxSeconds: value('VOICE_THIRD_PARTY_MAX_SECONDS'), maxTurns: value('VOICE_THIRD_PARTY_MAX_TURNS'),
      dailyCalls: value('VOICE_THIRD_PARTY_DAILY_CAP') },
    screening: { maxSeconds: value('VOICE_SCREENING_MAX_SECONDS'), dailyCalls: value('VOICE_SCREENING_DAILY_CAP'), lines },
    minutes: { daily: value('VOICE_DAILY_MINUTES_CAP'), monthly: value('VOICE_MONTHLY_MINUTES_CAP') },
  };
}

/** Numeric Telegram ID of the bot owner. Unset means the owner commands in Telegram are disabled. */
export function telegramOwnerId(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env.TELEGRAM_OWNER_ID?.trim();
  if (!value) return null;
  if (!/^[1-9]\d{0,19}$/.test(value)) throw new Error('TELEGRAM_OWNER_ID must be a numeric Telegram ID');
  return value;
}
