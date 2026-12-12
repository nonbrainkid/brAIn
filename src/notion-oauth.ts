import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { notionId, NOTION_API_VERSION } from './notion-api.js';
import { provisionNotionWorkspace } from './provision-notion.js';

const authorizeUrl = 'https://api.notion.com/v1/oauth/authorize';
const tokenUrl = 'https://api.notion.com/v1/oauth/token';
const identitySchema = z.object({
  accountId: z.string().min(1).max(128),
  senderId: z.string().regex(/^[1-9]\d{0,19}$/),
});
const statePattern = /^[A-Za-z0-9_-]{43}$/;
export const notionConfirmationPattern = /^[A-Za-z0-9_-]{16}$/;

const canonicalId = notionId.transform((id) => id.toLowerCase().replaceAll('-', '')
  .replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5'));
const token = z.string().min(1).max(4096).regex(/^[A-Za-z0-9._~+/=-]+$/);
const tokenResponse = z.object({
  token_type: z.literal('bearer'),
  access_token: token,
  refresh_token: token.nullish(),
  workspace_id: canonicalId,
  bot_id: canonicalId,
  duplicated_template_id: canonicalId.nullish(),
});
const dataSources = z.object({ meeting: canonicalId, task: canonicalId, note: canonicalId, person: canonicalId });
const credentialsSchema = z.object({
  token,
  refreshToken: token.nullable(),
  workspaceId: canonicalId,
  botId: canonicalId,
  rootPageId: canonicalId,
  dataSourceIds: dataSources,
});

export type NotionConnectionIdentity = z.infer<typeof identitySchema>;
type Credentials = z.infer<typeof credentialsSchema>;
export type NotionLinkedWorkspace = Pick<Credentials, 'token' | 'rootPageId' | 'dataSourceIds'>;
export type NotionConnectionStart =
  | { kind: 'authorize'; url: string }
  | { kind: 'exchanging' }
  | { kind: 'awaiting_confirmation'; confirmationCode?: string }
  | { kind: 'connected' };
export interface NotionConnectionCompletion {
  kind: 'fresh' | 'resumed';
  identity: NotionConnectionIdentity;
  confirmationCode: string;
}

type OAuthErrorReason = 'invalid-state' | 'invalid-code' | 'inactive' | 'provider' | 'template' | 'overlap';
export class NotionOAuthError extends Error {
  constructor(readonly reason: OAuthErrorReason) {
    super(`Notion connection ${reason}`);
    this.name = 'NotionOAuthError';
  }
}

interface OAuthOptions {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

interface LinkRow {
  owner_key: string;
  state_hash: string;
  sealed_payload: Buffer;
}
interface PendingRow extends LinkRow {
  stage: 'awaiting_oauth' | 'exchanging' | 'awaiting_telegram';
  confirmation_hash: string | null;
  unexpired: boolean;
}

interface ConnectionRow { sealed_credentials: Buffer }

type AuthorizationFilter = (identity: NotionConnectionIdentity) => boolean | Promise<boolean>;

async function lockNotionOwner(client: Pick<PoolClient, 'query'>, ownerKey: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(('x' || substr($1::text, 1, 16))::bit(64)::bigint)", [ownerKey]);
}

export async function deleteNotionConnectionByOwnerKey(client: Pick<PoolClient, 'query'>, ownerKey: string): Promise<boolean> {
  await lockNotionOwner(client, ownerKey);
  const pending = await client.query('DELETE FROM notion_oauth_links WHERE owner_key = $1', [ownerKey]);
  const active = await client.query('DELETE FROM notion_connections WHERE owner_key = $1', [ownerKey]);
  return pending.rowCount === 1 || active.rowCount === 1;
}

export async function deleteNotionConnectionInTransaction(client: PoolClient, key: Buffer, identity: NotionConnectionIdentity): Promise<boolean> {
  return deleteNotionConnectionByOwnerKey(client, notionConnectionOwnerKey(key, identity));
}

export function notionConnectionOwnerKey(key: Buffer, identity: NotionConnectionIdentity): string {
  const indexKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn Notion OAuth indexing v1', 32));
  return owner(indexKey, identity);
}

function owner(indexKey: Buffer, identity: NotionConnectionIdentity): string {
  const { accountId, senderId } = identitySchema.parse(identity);
  return hash(indexKey, 'telegram', accountId, senderId);
}

function hash(indexKey: Buffer, ...parts: string[]): string {
  return createHmac('sha256', indexKey).update(JSON.stringify(parts)).digest('hex');
}

export function validateOAuthOptions(options: OAuthOptions): void {
  if (!/^[\x21-\x39\x3b-\x7e]{1,256}$/.test(options.clientId)
      || !/^[\x21-\x7e]{1,4096}$/.test(options.clientSecret)) {
    throw new Error('Invalid Notion OAuth configuration');
  }
  try {
    const url = new URL(options.redirectUri);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local))
        || url.username || url.password || url.hash || url.search) {
      throw new Error('Invalid redirect');
    }
  } catch {
    throw new Error('Invalid Notion OAuth redirect URI');
  }
}

function linkedWorkspace(credentials: Credentials): NotionLinkedWorkspace {
  return { token: credentials.token, rootPageId: credentials.rootPageId, dataSourceIds: credentials.dataSourceIds };
}

export class NotionOnboarding {
  readonly #sealingKey: Buffer;
  readonly #indexKey: Buffer;
  readonly #basicAuthorization: string;
  readonly #clientId: string;
  readonly #redirectUri: string;

  constructor(private readonly pool: Pool, key: Buffer, options: OAuthOptions, private readonly request = globalThis.fetch) {
    validateOAuthOptions(options);
    if (key.length !== 32) throw new Error('Invalid Notion OAuth encryption key');
    this.#sealingKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn Notion OAuth sealing v1', 32));
    this.#indexKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn Notion OAuth indexing v1', 32));
    this.#clientId = options.clientId;
    this.#redirectUri = options.redirectUri;
    this.#basicAuthorization = `Basic ${Buffer.from(`${options.clientId}:${options.clientSecret}`).toString('base64')}`;
  }

  async begin(identity: NotionConnectionIdentity): Promise<NotionConnectionStart> {
    const verified = identitySchema.parse(identity);
    const ownerKey = this.#ownerKey(verified);
    return this.#transaction(async (client) => {
      await lockNotionOwner(client, ownerKey);
      const { rows: [connection] } = await client.query<ConnectionRow>(
        'SELECT sealed_credentials FROM notion_connections WHERE owner_key = $1', [ownerKey],
      );
      if (connection) {
        this.#credentials(ownerKey, connection);
        return { kind: 'connected' };
      }
      const { rows: [pending] } = await client.query<PendingRow>(`
        SELECT owner_key, state_hash, stage, confirmation_hash, sealed_payload,
          expires_at > statement_timestamp() AS unexpired
        FROM notion_oauth_links WHERE owner_key = $1 FOR UPDATE
      `, [ownerKey]);
      if (pending?.unexpired && pending.stage === 'exchanging') return { kind: 'exchanging' };
      if (pending?.unexpired && pending.stage === 'awaiting_telegram') {
        const payload = this.#open(['link', ownerKey, pending.state_hash], pending.sealed_payload);
        // Older pending payloads contain credentials only. Keep their manual command valid.
        credentialsSchema.parse(payload);
        const { confirmationCode } = z.object({ confirmationCode: z.string().regex(notionConfirmationPattern).optional() }).parse(payload);
        if (confirmationCode && pending.confirmation_hash !== this.#hash('confirm', ownerKey, confirmationCode)) {
          throw new NotionOAuthError('invalid-state');
        }
        return { kind: 'awaiting_confirmation', ...(confirmationCode ? { confirmationCode } : {}) };
      }
      const state = randomBytes(32).toString('base64url');
      const stateHash = this.#hash('state', state);
      await client.query(`
        INSERT INTO notion_oauth_links (owner_key, state_hash, stage, sealed_payload, expires_at)
        VALUES ($1, $2, 'awaiting_oauth', $3, statement_timestamp() + interval '10 minutes')
        ON CONFLICT (owner_key) DO UPDATE SET
          state_hash = EXCLUDED.state_hash, stage = EXCLUDED.stage, sealed_payload = EXCLUDED.sealed_payload,
          confirmation_hash = NULL, expires_at = EXCLUDED.expires_at
      `, [ownerKey, stateHash, this.#seal(['link', ownerKey, stateHash], verified)]);
      const url = new URL(authorizeUrl);
      url.search = new URLSearchParams({
        client_id: this.#clientId, owner: 'user', response_type: 'code', redirect_uri: this.#redirectUri, state,
      }).toString();
      return { kind: 'authorize', url: url.toString() };
    });
  }

  async complete(input: { state: string; code: string }, isActive: AuthorizationFilter): Promise<NotionConnectionCompletion> {
    if (!statePattern.test(input.state)) throw new NotionOAuthError('invalid-state');
    if (!/^[\x21-\x7e]{1,4096}$/.test(input.code)) throw new NotionOAuthError('invalid-code');
    const stateHash = this.#hash('state', input.state);
    const { rows: [link] } = await this.pool.query<LinkRow>(`
      UPDATE notion_oauth_links SET stage = 'exchanging'
      WHERE state_hash = $1 AND stage = 'awaiting_oauth' AND expires_at > statement_timestamp()
      RETURNING owner_key, state_hash, sealed_payload
    `, [stateHash]);
    if (!link) {
      const { rows: [pending] } = await this.pool.query<PendingRow>(`
        SELECT owner_key, state_hash, sealed_payload, confirmation_hash FROM notion_oauth_links
        WHERE state_hash = $1 AND stage = 'awaiting_telegram' AND expires_at > statement_timestamp()
      `, [stateHash]);
      if (!pending) throw new NotionOAuthError('invalid-state');
      const payload = this.#open(['link', pending.owner_key, stateHash], pending.sealed_payload);
      credentialsSchema.parse(payload);
      const result = z.object({ identity: identitySchema, confirmationCode: z.string().regex(notionConfirmationPattern) }).safeParse(payload);
      if (!result.success || this.#ownerKey(result.data.identity) !== pending.owner_key
        || pending.confirmation_hash !== this.#hash('confirm', pending.owner_key, result.data.confirmationCode)) {
        throw new NotionOAuthError('invalid-state');
      }
      if (!await isActive(result.data.identity)) throw new NotionOAuthError('inactive');
      return { kind: 'resumed', ...result.data };
    }

    try {
      const binding = ['link', link.owner_key, stateHash];
      const identity = identitySchema.parse(this.#open(binding, link.sealed_payload));
      if (!await isActive(identity)) throw new NotionOAuthError('inactive');
      const result = await this.#exchange({ grant_type: 'authorization_code', code: input.code, redirect_uri: this.#redirectUri });
      if (!result.duplicated_template_id) throw new NotionOAuthError('template');
      const credentials = await this.#provision(result, result.duplicated_template_id);

      const confirmationCode = randomBytes(12).toString('base64url');
      const saved = await this.pool.query(`
        UPDATE notion_oauth_links SET stage = 'awaiting_telegram', confirmation_hash = $3, sealed_payload = $4,
          expires_at = statement_timestamp() + interval '10 minutes'
        WHERE owner_key = $1 AND state_hash = $2 AND stage = 'exchanging' AND expires_at > statement_timestamp()
      `, [link.owner_key, stateHash, this.#hash('confirm', link.owner_key, confirmationCode), this.#seal(binding, { ...credentials, identity, confirmationCode })]);
      if (saved.rowCount !== 1) throw new NotionOAuthError('invalid-state');
      return { kind: 'fresh', identity, confirmationCode };
    } catch (error) {
      await this.pool.query("DELETE FROM notion_oauth_links WHERE state_hash = $1 AND stage = 'exchanging'", [stateHash])
        .catch(() => undefined);
      throw error;
    }
  }

  async cancel(state: string): Promise<void> {
    if (!statePattern.test(state)) return;
    await this.pool.query("DELETE FROM notion_oauth_links WHERE state_hash = $1 AND stage = 'awaiting_oauth'", [this.#hash('state', state)]);
  }

  async confirm(identity: NotionConnectionIdentity, code: string, reservedSources: readonly string[] = []): Promise<void> {
    if (!notionConfirmationPattern.test(code)) throw new NotionOAuthError('invalid-code');
    const ownerKey = this.#ownerKey(identity);
    try {
      await this.#transaction(async (client) => {
        await lockNotionOwner(client, ownerKey);
        const { rows: [connected] } = await client.query<ConnectionRow>(
          'SELECT sealed_credentials FROM notion_connections WHERE owner_key = $1', [ownerKey],
        );
        if (connected) throw new NotionOAuthError('invalid-code');
        const { rows: [link] } = await client.query<LinkRow>(`
          SELECT owner_key, state_hash, sealed_payload FROM notion_oauth_links
          WHERE owner_key = $1 AND confirmation_hash = $2 AND stage = 'awaiting_telegram'
            AND expires_at > statement_timestamp() FOR UPDATE
        `, [ownerKey, this.#hash('confirm', ownerKey, code)]);
        if (!link) throw new NotionOAuthError('invalid-code');
        const credentials = credentialsSchema.parse(this.#open(['link', ownerKey, link.state_hash], link.sealed_payload));
        const sources = Object.values(credentials.dataSourceIds);
        const reserved = new Set(reservedSources.map((id) => canonicalId.parse(id)));
        if (sources.some((id) => reserved.has(id))) throw new NotionOAuthError('overlap');

        const resourceKeys = [
          this.#hash('bot', credentials.botId),
          ...[credentials.rootPageId, ...sources].map((id) => this.#hash('data', id)),
        ].sort();
        await client.query(`
          INSERT INTO notion_connections (owner_key, sealed_credentials) VALUES ($1, $2)
          ON CONFLICT (owner_key) DO UPDATE SET sealed_credentials = EXCLUDED.sealed_credentials, updated_at = statement_timestamp()
        `, [ownerKey, this.#seal(['connection', ownerKey], credentials)]);
        await client.query('DELETE FROM notion_connection_resources WHERE owner_key = $1', [ownerKey]);
        await client.query(`
          INSERT INTO notion_connection_resources (resource_key, owner_key) SELECT unnest($1::text[]), $2
        `, [resourceKeys, ownerKey]);
        await client.query('DELETE FROM notion_oauth_links WHERE owner_key = $1 AND state_hash = $2', [ownerKey, link.state_hash]);
      });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === '23505') {
        throw new NotionOAuthError('overlap');
      }
      throw error;
    }
  }

  async get(identity: NotionConnectionIdentity): Promise<NotionLinkedWorkspace | null> {
    const ownerKey = this.#ownerKey(identity);
    const { rows: [row] } = await this.pool.query<ConnectionRow>(
      'SELECT sealed_credentials FROM notion_connections WHERE owner_key = $1', [ownerKey],
    );
    return row ? linkedWorkspace(this.#credentials(ownerKey, row)) : null;
  }

  async getForPublication(identity: NotionConnectionIdentity): Promise<(NotionLinkedWorkspace & { generation: string }) | null> {
    const ownerKey = this.#ownerKey(identity);
    const { rows: [row] } = await this.pool.query<ConnectionRow & { generation: string }>(
      'SELECT sealed_credentials, generation FROM notion_connections WHERE owner_key = $1', [ownerKey],
    );
    return row ? { ...linkedWorkspace(this.#credentials(ownerKey, row)), generation: row.generation } : null;
  }

  async refresh(identity: NotionConnectionIdentity, rejectedToken: string, generation?: string): Promise<NotionLinkedWorkspace | null> {
    const ownerKey = this.#ownerKey(identity);
    return this.#transaction(async (client) => {
      const { rows: [row] } = await client.query<ConnectionRow>(`
        SELECT sealed_credentials FROM notion_connections WHERE owner_key = $1${generation === undefined ? '' : ' AND generation = $2'} FOR UPDATE
      `, generation === undefined ? [ownerKey] : [ownerKey, generation]);
      if (!row) return null;
      const credentials = this.#credentials(ownerKey, row);
      if (credentials.token !== rejectedToken) return linkedWorkspace(credentials);
      if (!credentials.refreshToken) return null;

      const result = await this.#exchange({ grant_type: 'refresh_token', refresh_token: credentials.refreshToken });
      if (result.workspace_id !== credentials.workspaceId || result.bot_id !== credentials.botId
        || (result.duplicated_template_id && result.duplicated_template_id !== credentials.rootPageId)) {
        throw new NotionOAuthError('provider');
      }
      const replacement = { ...credentials, token: result.access_token, refreshToken: result.refresh_token ?? null };
      await client.query(`
        UPDATE notion_connections SET sealed_credentials = $2, updated_at = statement_timestamp() WHERE owner_key = $1
      `, [ownerKey, this.#seal(['connection', ownerKey], replacement)]);
      return linkedWorkspace(replacement);
    });
  }

  async disconnect(identity: NotionConnectionIdentity): Promise<boolean> {
    const ownerKey = this.#ownerKey(identity);
    return this.#transaction((client) => deleteNotionConnectionByOwnerKey(client, ownerKey));
  }

  async purge(): Promise<void> {
    await this.pool.query('DELETE FROM notion_oauth_links WHERE expires_at <= statement_timestamp()');
  }

  async #exchange(body: object): Promise<z.infer<typeof tokenResponse>> {
    try {
      const response = await this.request(tokenUrl, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12_000),
        headers: { authorization: this.#basicAuthorization, 'content-type': 'application/json', 'notion-version': NOTION_API_VERSION },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new NotionOAuthError('provider');
      return tokenResponse.parse(await response.json());
    } catch {
      throw new NotionOAuthError('provider');
    }
  }

  async #provision(result: z.infer<typeof tokenResponse>, rootPageId: string): Promise<Credentials> {
    try {
      const dataSourceIds = await provisionNotionWorkspace({ token: result.access_token, rootPageId, includePeople: true }, this.request);
      const credentials = credentialsSchema.parse({ token: result.access_token, refreshToken: result.refresh_token ?? null,
        rootPageId, workspaceId: result.workspace_id, botId: result.bot_id, dataSourceIds });
      const ids = [credentials.rootPageId, ...Object.values(credentials.dataSourceIds)];
      if (new Set(ids).size !== ids.length) throw new NotionOAuthError('template');
      return credentials;
    } catch {
      throw new NotionOAuthError('template');
    }
  }

  async #transaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let discarded = false;
    try {
      await client.query('BEGIN');
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        discarded = true;
      }
      throw error;
    } finally {
      client.release(discarded);
    }
  }

  #ownerKey(identity: NotionConnectionIdentity): string {
    return owner(this.#indexKey, identity);
  }

  #hash(...parts: string[]): string {
    return hash(this.#indexKey, ...parts);
  }

  #credentials(ownerKey: string, row: ConnectionRow): Credentials {
    return credentialsSchema.parse(this.#open(['connection', ownerKey], row.sealed_credentials));
  }

  #seal(binding: string[], payload: unknown): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#sealingKey, iv);
    cipher.setAAD(Buffer.from(JSON.stringify(binding)));
    const data = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]);
  }

  #open(binding: string[], payload: Buffer): unknown {
    const decipher = createDecipheriv('aes-256-gcm', this.#sealingKey, payload.subarray(0, 12));
    decipher.setAAD(Buffer.from(JSON.stringify(binding)));
    decipher.setAuthTag(payload.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(payload.subarray(28)), decipher.final()]).toString('utf8'));
  }
}

export function configuredNotionOnboarding(pool: Pool, key: Buffer): NotionOnboarding | undefined {
  const clientId = process.env.NOTION_OAUTH_CLIENT_ID?.trim() ?? '';
  const clientSecret = process.env.NOTION_OAUTH_CLIENT_SECRET?.trim() ?? '';
  const redirectUri = process.env.NOTION_OAUTH_REDIRECT_URI?.trim() ?? '';
  if (!clientId && !clientSecret && !redirectUri) return undefined;
  if (!clientId || !clientSecret || !redirectUri) throw new Error('Notion OAuth requires the client ID, client secret and redirect URI');
  return new NotionOnboarding(pool, key, { clientId, clientSecret, redirectUri });
}
