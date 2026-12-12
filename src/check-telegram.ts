import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { z } from 'zod';
import { parseWorkspaceSettings, telegramWorkspaces } from './config.js';
import { defaultGeminiModel } from './gemini.js';
import { notionId } from './notion-api.js';
import { NotionOnboarding, validateOAuthOptions } from './notion-oauth.js';
import { provisionNotionWorkspace, validateNotionDataSources } from './provision-notion.js';
import { SubscriptionAccess } from './subscriptions.js';
import { missingTelegramWorkerColumns, TelegramWorkerSchemaError, type TelegramWorkerColumn } from './telegram-schema.js';

type Check = { name: string; status: 'pass' | 'fail' | 'skip'; detail: string };
type Options = { database?: boolean; live?: boolean; webhook?: boolean };
type WorkspaceSettings = ReturnType<typeof parseWorkspaceSettings>;
type OAuthSettings = Parameters<typeof validateOAuthOptions>[0];
type StoredWorkspaceReader = (input: {
  databaseUrl: string; encryptionKey: Buffer; settings: OAuthSettings; accountId: string; senderIds: string[];
}) => Promise<WorkspaceSettings[]>;
type ActiveSenderReader = (databaseUrl: string, encryptionKey: Buffer, accountId: string, bootstrapIds: string[]) => Promise<string[]>;
type DatabaseSchema = { missingTables: string[]; missingColumns: TelegramWorkerColumn[] };
type Dependencies = {
  env?: NodeJS.ProcessEnv;
  request?: typeof fetch;
  readSchema?: (connectionString: string, required: readonly string[]) => Promise<DatabaseSchema>;
  storedWorkspaces?: StoredWorkspaceReader;
  activeSenders?: ActiveSenderReader;
};

const baseTables = [
  'ingress_inbox', 'notion_actions', 'channel_poll_cursors', 'reminder_deliveries', 'model_usage',
  'telegram_profiles', 'pending_clarifications', 'model_request_limits', 'model_daily_requests', 'model_daily_notices', 'telegram_erasure_confirmations', 'telegram_erased_subjects',
  'subscription_access',
  'notion_request_budget',
  'conversation_memory', 'one_off_reminders', 'meeting_coordination', 'event_sourcing_briefs', 'event_supplier_contacts', 'event_bookings',
  'event_booking_owner_receipts', 'event_booking_issue_alert_preferences', 'event_booking_issue_alerts',
  'event_provider_listings', 'user_memories', 'user_memory_prompts', 'star_invoices', 'star_payments',
];
const oauthTables = ['notion_oauth_links', 'notion_connections', 'notion_connection_resources'];
const getMeResponse = z.object({ ok: z.literal(true), result: z.object({ is_bot: z.literal(true), id: z.number().int().positive() }) });
const getWebhookResponse = z.object({ ok: z.literal(true), result: z.object({ url: z.string() }) });
const modelResponse = z.object({ supportedGenerationMethods: z.array(z.string()) });

function configuredUrl(value: string, protocols: readonly string[]): URL | undefined {
  try {
    const url = new URL(value);
    return protocols.includes(url.protocol) && url.hostname ? url : undefined;
  } catch {
    return undefined;
  }
}

function httpsUrl(value: string): URL | undefined {
  const url = configuredUrl(value, ['https:']);
  if (!url || url.username || url.password || url.search || url.hash || url.hostname.endsWith('.example')) return undefined;
  return url;
}

async function readDatabaseSchema(connectionString: string, required: readonly string[]): Promise<DatabaseSchema> {
  const pool = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 5_000, statement_timeout: 5_000 });
  try {
    const { rows } = await pool.query<{ name: string }>(`
      SELECT required.name
      FROM unnest($1::text[]) AS required(name)
      WHERE to_regclass(required.name) IS NULL
    `, [required]);
    const missingTables = rows.map(({ name }) => name);
    const missingColumns = missingTables.length ? [] : await missingTelegramWorkerColumns(pool);
    return { missingTables, missingColumns };
  } finally {
    await pool.end();
  }
}

const readStoredWorkspaces: StoredWorkspaceReader = async ({ databaseUrl, encryptionKey, settings, accountId, senderIds }) => {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 5_000, statement_timeout: 5_000 });
  try {
    const onboarding = new NotionOnboarding(pool, encryptionKey, settings);
    const linked: WorkspaceSettings[] = [];
    for (const senderId of senderIds) {
      const workspace = await onboarding.get({ accountId, senderId });
      if (workspace) linked.push(parseWorkspaceSettings({ ...workspace, timezone: 'UTC' }));
    }
    return linked;
  } finally {
    await pool.end();
  }
};

const readActiveSenders: ActiveSenderReader = async (connectionString, encryptionKey, accountId, bootstrapIds) => {
  const pool = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 5_000, statement_timeout: 5_000 });
  try {
    return await new SubscriptionAccess(pool, encryptionKey).activeSenders('telegram', accountId, bootstrapIds);
  } finally {
    await pool.end();
  }
};

class ProviderStatus extends Error {
  constructor(readonly status: number) { super('Provider returned an HTTP error'); }
}

async function getJson(request: typeof fetch, url: string, headers?: HeadersInit): Promise<unknown> {
  const response = await request(url, { method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new ProviderStatus(response.status);
  return response.json();
}

function providerFailure(error: unknown): string {
  return error instanceof ProviderStatus ? `Provider returned HTTP ${error.status}.` : 'Could not verify the provider response.';
}

export async function checkTelegram(options: Options = {}, deps: Dependencies = {}): Promise<Check[]> {
  const env = deps.env ?? process.env;
  const request = deps.request ?? globalThis.fetch;
  const results: Check[] = [];
  const value = (name: string) => env[name]?.trim() ?? '';
  const add = (name: string, status: Check['status'], detail: string) => results.push({ name, status, detail });
  const check = (name: string, ready: boolean, good: string, bad: string) => add(name, ready ? 'pass' : 'fail', ready ? good : bad);

  const databaseUrl = value('DATABASE_URL');
  const parsedDb = configuredUrl(databaseUrl, ['postgres:', 'postgresql:']);
  const databaseConfigured = Boolean(parsedDb && parsedDb.password !== 'replace-me');
  check('PostgreSQL configuration', databaseConfigured, 'DATABASE_URL is configured.', 'Set DATABASE_URL to a PostgreSQL connection.');

  const encryptionKey = value('INBOX_ENCRYPTION_KEY');
  const bytes = Buffer.from(encryptionKey, 'base64');
  const keyConfigured = bytes.length === 32 && bytes.toString('base64') === encryptionKey;
  check('Inbox encryption', keyConfigured,
    'INBOX_ENCRYPTION_KEY has the expected format.', 'Set INBOX_ENCRYPTION_KEY to a base64-encoded 32-byte key.');

  const telegramToken = value('TELEGRAM_BOT_TOKEN');
  const accountId = value('TELEGRAM_ACCOUNT_ID');
  const telegramConfigured = /^[1-9][0-9]*:[A-Za-z0-9_-]+$/.test(telegramToken);
  check('Telegram bot configuration', telegramConfigured && Boolean(accountId),
    'Telegram bot token and account ID are configured.', 'Set TELEGRAM_BOT_TOKEN from BotFather and TELEGRAM_ACCOUNT_ID.');

  let activeIds = value('TELEGRAM_ACTIVE_USER_IDS').split(',').map((id) => id.trim()).filter(Boolean);
  const activeValid = activeIds.every((id) => /^[1-9]\d*$/.test(id));

  const origin = httpsUrl(value('PUBLIC_ORIGIN'));
  const expectedWebhook = origin && new URL('/webhooks/telegram', origin).href;
  const webhookSecret = /^[A-Za-z0-9_-]{1,256}$/.test(value('TELEGRAM_WEBHOOK_SECRET'));
  if (options.webhook) {
    check('Telegram webhook configuration', Boolean(expectedWebhook) && webhookSecret,
      'Webhook origin and secret are configured.', 'Set an HTTPS PUBLIC_ORIGIN and a valid TELEGRAM_WEBHOOK_SECRET.');
  } else {
    add('Telegram delivery', 'pass', 'Long polling selected. Use --webhook to check webhook setup.');
  }

  const geminiKey = value('GEMINI_API_KEY');
  const model = value('GEMINI_MODEL') || defaultGeminiModel;
  const geminiConfigured = Boolean(geminiKey) && /^gemini-[a-z0-9.-]+$/.test(model);
  check('Gemini configuration', geminiConfigured, 'GEMINI_API_KEY and a Gemini model are configured.',
    'Set GEMINI_API_KEY and use a valid GEMINI_MODEL name.');

  const oauthSettings = {
    clientId: value('NOTION_OAUTH_CLIENT_ID'), clientSecret: value('NOTION_OAUTH_CLIENT_SECRET'),
    redirectUri: value('NOTION_OAUTH_REDIRECT_URI'),
  };
  const oauthRequested = Object.values(oauthSettings).some(Boolean);
  let oauthConfigured = false;
  if (oauthRequested) {
    try {
      validateOAuthOptions(oauthSettings);
      const redirect = new URL(oauthSettings.redirectUri);
      oauthConfigured = redirect.pathname === '/oauth/notion/callback' && !redirect.hostname.endsWith('.example');
    } catch { /* Report only a configuration hint. */ }
    check('Notion OAuth configuration', oauthConfigured, 'OAuth app credentials and callback are configured.',
      'Set NOTION_OAUTH_CLIENT_ID, NOTION_OAUTH_CLIENT_SECRET and NOTION_OAUTH_REDIRECT_URI together. Use /oauth/notion/callback on HTTPS or HTTP loopback.');
  }

  let schemaReady = false;
  let entitlementsReadable = true;
  if (options.database && databaseConfigured) {
    try {
      const required = oauthConfigured ? [...baseTables, ...oauthTables] : baseTables;
      const { missingTables, missingColumns } = await (deps.readSchema ?? readDatabaseSchema)(databaseUrl, required);
      const count = new Set(missingTables.filter((name) => required.includes(name))).size;
      schemaReady = count === 0 && missingColumns.length === 0;
      if (count > 0) add('PostgreSQL schema', 'fail', `${count} required table(s) missing. Run npm run migrate.`);
      else if (missingColumns.length) add('PostgreSQL schema', 'fail', new TelegramWorkerSchemaError(missingColumns).message);
      else add('PostgreSQL schema', 'pass', 'Required tables and Telegram worker columns are available.');
    } catch {
      add('PostgreSQL schema', 'fail', 'Could not read the configured database schema. Check PostgreSQL and DATABASE_URL.');
    }
    if (schemaReady && keyConfigured && accountId && activeValid) {
      try {
        activeIds = await (deps.activeSenders ?? readActiveSenders)(databaseUrl, bytes, accountId, activeIds);
      } catch {
        entitlementsReadable = false;
        add('Subscription access', 'fail', 'Could not read subscription destinations. Check the database and encryption key.');
      }
    }
  }
  check('Active testers', activeValid && entitlementsReadable && activeIds.length > 0, `${new Set(activeIds).size} active Telegram sender(s).`,
    activeValid ? 'Send /whoami to the bot and grant that sender with access:manage. Use --database to verify saved grants.'
      : 'TELEGRAM_ACTIVE_USER_IDS must contain numeric Telegram sender IDs.');

  let workspaces: WorkspaceSettings[] = [];
  const manualRoot = value('NOTION_PARENT_PAGE_ID');
  const manualToken = value('NOTION_TOKEN');
  const rootConfigured = Boolean(manualToken && !/\s/.test(manualToken) && notionId.safeParse(manualRoot).success);
  let unmappedSenders: string[] = [];
  try {
    const mappings = telegramWorkspaces(value('TELEGRAM_WORKSPACES_JSON') || '{}');
    const uniqueIds = new Set(activeIds);
    unmappedSenders = [...uniqueIds].filter((id) => !mappings.has(id));
    workspaces = [...uniqueIds].flatMap((id) => {
      const workspace = mappings.get(id);
      return workspace ? [workspace] : [];
    });
    check('Notion workspace settings', oauthConfigured || (activeIds.length > 0 && workspaces.length === new Set(activeIds).size),
      `${workspaces.length} active sender(s) with manual workspace settings${oauthConfigured ? ', and OAuth onboarding configured.' : '.'}`,
      rootConfigured
        ? 'Provision the sandbox and add the workspace mapping for each active sender.'
        : 'Set TELEGRAM_WORKSPACES_JSON for each active sender or configure Notion OAuth.');
  } catch {
    add('Notion workspace settings', 'fail', 'TELEGRAM_WORKSPACES_JSON is invalid. Check its per-sender settings and distinct data sources.');
  }

  if (!options.live) return results;
  if (telegramConfigured) {
    const prefix = `https://api.telegram.org/bot${telegramToken}`;
    try {
      getMeResponse.parse(await getJson(request, prefix + '/getMe'));
      add('Telegram Bot API', 'pass', 'Bot token authenticated.');
      const { result } = getWebhookResponse.parse(await getJson(request, prefix + '/getWebhookInfo'));
      if (options.webhook) {
        check('Telegram webhook status', Boolean(expectedWebhook) && result.url === expectedWebhook,
          'Registered webhook matches the configured endpoint.', 'The registered webhook does not match the configured endpoint.');
      } else {
        check('Telegram polling status', result.url === '', 'No webhook is registered for this bot.',
          'A webhook is registered. Select --webhook or use a bot configured for polling.');
      }
    } catch (error) {
      add('Telegram connectivity', 'fail', providerFailure(error));
    }
  }

  if (geminiConfigured) {
    try {
      const metadata = modelResponse.parse(await getJson(request,
        `https://generativelanguage.googleapis.com/v1beta/models/${model}`, { 'x-goog-api-key': geminiKey }));
      check('Gemini model metadata', metadata.supportedGenerationMethods.includes('generateContent'),
        'The configured model supports generateContent.', 'The configured model does not advertise generateContent.');
    } catch (error) {
      add('Gemini model metadata', 'fail', providerFailure(error));
    }
  }

  let pendingConnections = unmappedSenders.length;
  if (oauthConfigured && schemaReady && keyConfigured && accountId && activeValid && unmappedSenders.length) {
    try {
      const linked = await (deps.storedWorkspaces ?? readStoredWorkspaces)({
        databaseUrl, encryptionKey: bytes, settings: oauthSettings, accountId, senderIds: unmappedSenders,
      });
      workspaces.push(...linked);
      pendingConnections -= linked.length;
    } catch {
      add('Notion stored connection', 'fail', 'Could not read the stored OAuth connections. Check the database and encryption key.');
    }
  }
  if (workspaces.length || rootConfigured) {
    try {
      if (workspaces.length) {
        for (const workspace of workspaces) await validateNotionDataSources(workspace, request);
      } else {
        await provisionNotionWorkspace({ token: manualToken, rootPageId: manualRoot, checkOnly: true }, request);
      }
      add('Notion read access', 'pass', 'Configured data-source schemas verified.');
    } catch (error) {
      add('Notion read access', 'fail', providerFailure(error));
    }
  }
  if (oauthConfigured && (pendingConnections > 0 || !workspaces.length)) {
    add('Notion OAuth data-source access', 'skip', schemaReady
      ? 'Connect pending workspaces through the bot before checking their access.'
      : 'Add --database to check stored OAuth connections. Connect a workspace through the bot first.');
  }
  return results;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const { values } = parseArgs({ args: process.argv.slice(2), options: {
      database: { type: 'boolean' }, live: { type: 'boolean' }, webhook: { type: 'boolean' },
    } });
    const checks = await checkTelegram(values);
    for (const { name, status, detail } of checks) console.log(`${status.toUpperCase()} ${name} — ${detail}`);
    if (checks.some(({ status }) => status === 'fail')) process.exitCode = 1;
    if (!values.live) console.log('Provider calls skipped. Use --live for read-only connectivity checks.');
    if (!values.database) console.log('Database connection skipped. Use --database to check the existing schema.');
  } catch {
    console.error('Use check:telegram [--database] [--live] [--webhook].');
    process.exitCode = 1;
  }
}
