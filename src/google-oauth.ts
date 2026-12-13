import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { GoogleApi, GoogleApiError, type GoogleWorkspace, type GoogleWriteJournal } from './google-api.js';
import { JobLeaseLostError } from './job-lease.js';

const authorizeUrl = 'https://accounts.google.com/o/oauth2/v2/auth';
const tokenUrl = 'https://oauth2.googleapis.com/token';
export const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/calendar.events.owned',
  'https://www.googleapis.com/auth/tasks',
  'https://www.googleapis.com/auth/drive.file',
] as const;
/**
 * Incremental authorization: optional scopes are requested together with the core ones, but a grant that lacks them is
 * still a working connection. Features that need one ask the person to reconnect with a clear reason.
 */
export const GOOGLE_FREEBUSY_SCOPE = 'https://www.googleapis.com/auth/calendar.freebusy';
export const GOOGLE_OPTIONAL_SCOPES = [GOOGLE_FREEBUSY_SCOPE] as const;
/**
 * Gmail scopes are never part of the default request. They are added by incremental authorization
 * (include_granted_scopes) only when the person first asks to send an email (/google_gmail).
 *  - gmail.send: Sensitive. Sends, cannot read anything. Enough for this feature.
 *  - userinfo.email: Non-sensitive. Only the person's own address, for the Reply-To header and the preview.
 *  - gmail.readonly: Restricted (needs a CASA assessment). Requested only when GMAIL_READ_REPLIES_ENABLED=true.
 */
export const GOOGLE_GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
export const GOOGLE_EMAIL_SCOPE = 'https://www.googleapis.com/auth/userinfo.email';
export const GOOGLE_GMAIL_READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
export const GOOGLE_GMAIL_SEND_SCOPES = [GOOGLE_GMAIL_SEND_SCOPE, GOOGLE_EMAIL_SCOPE] as const;
const requestableExtraScopes: ReadonlySet<string> = new Set([GOOGLE_GMAIL_SEND_SCOPE, GOOGLE_EMAIL_SCOPE, GOOGLE_GMAIL_READONLY_SCOPE]);
const statePattern = /^[A-Za-z0-9_-]{43}$/u;
export const googleConfirmationPattern = /^[A-Za-z0-9_-]{16}$/u;
const minutes = 60_000;
const bearerToken = z.string().min(1).max(8192).regex(/^[A-Za-z0-9._~+\/=-]+$/u);
const identitySchema = z.object({
  provider: z.enum(['telegram', 'whatsapp']).optional().default('telegram'),
  accountId: z.string().min(1).max(128),
  senderId: z.string().min(1).max(128),
}).refine((identity) => identity.provider === 'telegram' ? /^[1-9]\d{0,19}$/u.test(identity.senderId)
  : /^[A-Za-z0-9@+_.:-]{1,128}$/u.test(identity.senderId));
const tokenResponse = z.object({
  access_token: bearerToken,
  refresh_token: bearerToken.optional(),
  expires_in: z.number().int().positive().max(86_400),
  scope: z.string().optional(),
  token_type: z.string().regex(/^bearer$/iu),
});
const credentialsSchema = z.object({
  token: bearerToken,
  refreshToken: bearerToken,
  expiresAt: z.number().int().positive(),
  /** Scopes Google reported for this grant. Absent on connections made before optional scopes existed. */
  scope: z.string().max(2048).optional(),
  reconnectRequired: z.literal(true).optional(),
});
const replaceBindingSchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/u).optional();
const extraScopesSchema = z.array(z.string().refine((scope) => requestableExtraScopes.has(scope))).max(4).optional();
const handshakeSchema = z.object({ identity: identitySchema, state: z.string().regex(statePattern),
  verifier: z.string().regex(statePattern), replaceBinding: replaceBindingSchema, extraScopes: extraScopesSchema });
const completedSchema = z.object({
  identity: identitySchema,
  confirmationCode: z.string().regex(googleConfirmationPattern),
  codeHash: z.string(),
  credentials: credentialsSchema,
  replaceBinding: replaceBindingSchema,
});

export interface GoogleConnectionIdentity {
  provider?: 'telegram' | 'whatsapp';
  accountId: string;
  senderId: string;
}
export type GoogleConnectionStart =
  | { kind: 'authorize'; url: string; replacing?: true }
  | { kind: 'exchanging' }
  | { kind: 'awaiting_confirmation'; confirmationCode: string }
  | { kind: 'connected' }
  | { kind: 'unavailable' };
export interface GoogleConnectionCompletion {
  kind: 'fresh' | 'resumed';
  identity: GoogleConnectionIdentity;
  confirmationCode: string;
}

export interface GoogleConnectionStatus { reconnectRequired: boolean; connectedAt?: Date }

export class GoogleOAuthError extends Error {
  constructor(readonly reason: 'invalid-state' | 'invalid-code' | 'inactive' | 'provider' | 'scope' | 'revoked') {
    super(`Google connection ${reason}`);
    this.name = 'GoogleOAuthError';
  }
}

interface OAuthOptions { clientId: string; clientSecret: string; redirectUri: string }
interface LinkRow {
  owner_key: string;
  state_hash: string;
  stage: 'awaiting_oauth' | 'exchanging' | 'awaiting_chat';
  sealed_payload: Buffer;
  confirmation_hash: string | null;
  unexpired: boolean;
}
interface ConnectionRow { binding: string; sealed_credentials: Buffer }
type Credentials = z.infer<typeof credentialsSchema>;
type IsActive = (identity: GoogleConnectionIdentity) => boolean | Promise<boolean>;
type ConnectionCheck = { binding: string; status: 'usable' | 'revoked' | 'unavailable' };

function derive(master: Buffer, purpose: 'indexing' | 'sealing'): Buffer {
  return Buffer.from(hkdfSync('sha256', master, '', `brAIn Google OAuth ${purpose} v1`, 32));
}

function hash(key: Buffer, ...parts: string[]): string {
  return createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex');
}

function owner(indexKey: Buffer, identity: GoogleConnectionIdentity): string {
  const principal = identitySchema.parse(identity);
  return hash(indexKey, principal.provider, principal.accountId, principal.senderId);
}

async function lockOwner(client: Pick<PoolClient, 'query'>, ownerKey: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(('x' || substr($1::text, 1, 16))::bit(64)::bigint)", [ownerKey]);
}

export async function deleteGoogleConnectionByOwnerKey(client: Pick<PoolClient, 'query'>, ownerKey: string): Promise<boolean> {
  await lockOwner(client, ownerKey);
  const pending = await client.query('DELETE FROM google_oauth_links WHERE owner_key = $1', [ownerKey]);
  const active = await client.query('DELETE FROM google_connections WHERE owner_key = $1', [ownerKey]);
  return pending.rowCount === 1 || active.rowCount === 1;
}

export function deleteGoogleConnectionInTransaction(client: PoolClient, key: Buffer, identity: GoogleConnectionIdentity): Promise<boolean> {
  return deleteGoogleConnectionByOwnerKey(client, googleConnectionOwnerKey(key, identity));
}

export function googleConnectionOwnerKey(key: Buffer, identity: GoogleConnectionIdentity): string {
  return owner(derive(key, 'indexing'), identity);
}

export function validateGoogleOAuthOptions(options: OAuthOptions): void {
  if (!/^[A-Za-z0-9._-]{1,512}$/u.test(options.clientId)
    || !/^[\x21-\x7e]{1,4096}$/u.test(options.clientSecret)) throw new Error('Invalid Google OAuth client configuration');
  try {
    const url = new URL(options.redirectUri);
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local))
      || url.pathname !== '/oauth/google/callback' || url.search || url.hash || url.username || url.password) throw new Error();
  } catch {
    throw new Error('Invalid Google OAuth redirect URI. Use /oauth/google/callback over HTTPS or on local loopback.');
  }
}

export function configuredGoogleOnboarding(pool: Pool, key: Buffer, env: NodeJS.ProcessEnv = process.env): GoogleOnboarding | undefined {
  const clientId = env.GOOGLE_OAUTH_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_OAUTH_CLIENT_SECRET?.trim();
  const redirectUri = env.GOOGLE_OAUTH_REDIRECT_URI?.trim();
  if (!clientId && !clientSecret && !redirectUri) return undefined;
  if (!clientId || !clientSecret || !redirectUri) throw new Error('Set all three GOOGLE_OAUTH configuration variables.');
  return new GoogleOnboarding(pool, key, { clientId, clientSecret, redirectUri });
}

export class GoogleOnboarding {
  readonly #indexKey: Buffer;
  readonly #sealingKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer, private readonly options: OAuthOptions,
    private readonly request = globalThis.fetch, private readonly now = Date.now) {
    if (key.length !== 32) throw new Error('Invalid Google OAuth encryption key');
    validateGoogleOAuthOptions(options);
    this.#indexKey = derive(key, 'indexing');
    this.#sealingKey = derive(key, 'sealing');
  }

  async begin(identity: GoogleConnectionIdentity, forceReconnect = false, extraScopes: readonly string[] = []): Promise<GoogleConnectionStart> {
    const verified = identitySchema.parse(identity);
    const extras = extraScopesSchema.parse([...new Set(extraScopes)].sort()) ?? [];
    const sameExtras = (candidate?: readonly string[]) => [...(candidate ?? [])].sort().join(' ') === extras.join(' ');
    const ownerKey = owner(this.#indexKey, verified);
    const start = (checked?: ConnectionCheck) => this.#transaction<GoogleConnectionStart | { kind: 'check'; binding: string }>(async (client) => {
      await lockOwner(client, ownerKey);
      const current = await this.#binding(client, ownerKey);
      const { rows: [pending] } = await client.query<LinkRow>(`
        SELECT *, expires_at > statement_timestamp() AS unexpired
        FROM google_oauth_links WHERE owner_key = $1 FOR UPDATE
      `, [ownerKey]);
      if (pending?.unexpired) {
        const payload = this.#open(['link', ownerKey, pending.state_hash], pending.sealed_payload);
        if (pending.stage === 'awaiting_chat') {
          const { confirmationCode, replaceBinding } = completedSchema.parse(payload);
          if (replaceBinding === current) return { kind: 'awaiting_confirmation', confirmationCode };
        } else {
          const handshake = handshakeSchema.parse(payload);
          if (handshake.replaceBinding === current && sameExtras(handshake.extraScopes)) {
            return pending.stage === 'exchanging' ? { kind: 'exchanging' } : this.#authorize(handshake);
          }
        }
      }
      if (current && !forceReconnect) {
        if (!checked) return { kind: 'check', binding: current };
        if (checked.binding !== current || checked.status === 'unavailable') return { kind: 'unavailable' };
        if (checked.status === 'usable') return { kind: 'connected' };
      }
      const state = randomBytes(32).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      const stateHash = this.#hash('state', state);
      const payload = { identity: verified, state, verifier, replaceBinding: current, ...(extras.length ? { extraScopes: extras } : {}) };
      await client.query(`
        INSERT INTO google_oauth_links (owner_key, state_hash, stage, sealed_payload, expires_at)
        VALUES ($1, $2, 'awaiting_oauth', $3, statement_timestamp() + interval '10 minutes')
        ON CONFLICT (owner_key) DO UPDATE SET state_hash = EXCLUDED.state_hash, stage = EXCLUDED.stage,
          sealed_payload = EXCLUDED.sealed_payload, confirmation_hash = NULL, expires_at = EXCLUDED.expires_at
      `, [ownerKey, stateHash, this.#seal(['link', ownerKey, stateHash], payload)]);
      return this.#authorize(payload);
    });
    const initial = await start();
    if (initial.kind !== 'check') return initial;
    let status: ConnectionCheck['status'];
    try {
      status = await this.#accessToken(ownerKey, initial.binding) ? 'usable' : 'revoked';
    } catch (error) {
      if (!(error instanceof GoogleApiError) || error.status !== 503) throw error;
      status = 'unavailable';
    }
    // Refresh runs outside the owner lock. Only start a replacement for the binding we checked.
    const result = await start({ binding: initial.binding, status });
    return result.kind === 'check' ? { kind: 'unavailable' } : result;
  }

  async complete(input: { state: string; code: string }, isActive: IsActive): Promise<GoogleConnectionCompletion> {
    if (!statePattern.test(input.state)) throw new GoogleOAuthError('invalid-state');
    if (!/^[\x21-\x7e]{1,4096}$/u.test(input.code)) throw new GoogleOAuthError('invalid-code');
    const stateHash = this.#hash('state', input.state);
    const codeHash = this.#hash('code', input.code);
    const { rows: [link] } = await this.pool.query<LinkRow>(`
      UPDATE google_oauth_links SET stage = 'exchanging'
      WHERE state_hash = $1 AND stage = 'awaiting_oauth' AND expires_at > statement_timestamp()
      RETURNING owner_key, state_hash, sealed_payload
    `, [stateHash]);
    if (!link) {
      const { rows: [pending] } = await this.pool.query<LinkRow>(`
        SELECT owner_key, sealed_payload, confirmation_hash FROM google_oauth_links
        WHERE state_hash = $1 AND stage = 'awaiting_chat' AND expires_at > statement_timestamp()
      `, [stateHash]);
      if (!pending) throw new GoogleOAuthError('invalid-state');
      const result = completedSchema.parse(this.#open(['link', pending.owner_key, stateHash], pending.sealed_payload));
      if (result.codeHash !== codeHash || owner(this.#indexKey, result.identity) !== pending.owner_key
        || pending.confirmation_hash !== this.#hash('confirm', pending.owner_key, result.confirmationCode)) {
        throw new GoogleOAuthError('invalid-state');
      }
      if (!await isActive(result.identity)) throw new GoogleOAuthError('inactive');
      return { kind: 'resumed', identity: result.identity, confirmationCode: result.confirmationCode };
    }
    const ownerKey = link.owner_key;
    const binding = ['link', ownerKey, stateHash];
    try {
      const { identity, verifier, replaceBinding } = handshakeSchema.parse(this.#open(binding, link.sealed_payload));
      if (owner(this.#indexKey, identity) !== ownerKey || !await isActive(identity)) throw new GoogleOAuthError('inactive');
      const token = await this.#exchange({ grant_type: 'authorization_code', code: input.code,
        redirect_uri: this.options.redirectUri, code_verifier: verifier });
      this.#verifyScopes(token.scope);
      if (!token.refresh_token) throw new GoogleOAuthError('provider');
      const credentials = this.#credentials(token, token.refresh_token);
      const confirmationCode = randomBytes(12).toString('base64url');
      const saved = await this.pool.query(`
        UPDATE google_oauth_links SET stage = 'awaiting_chat', confirmation_hash = $3, sealed_payload = $4,
          expires_at = statement_timestamp() + interval '10 minutes'
        WHERE owner_key = $1 AND state_hash = $2 AND stage = 'exchanging' AND expires_at > statement_timestamp()
      `, [ownerKey, stateHash, this.#hash('confirm', ownerKey, confirmationCode),
        this.#seal(binding, { identity, codeHash, confirmationCode, credentials, replaceBinding })]);
      if (saved.rowCount !== 1) throw new GoogleOAuthError('invalid-state');
      return { kind: 'fresh', identity, confirmationCode };
    } catch (error) {
      await this.pool.query("DELETE FROM google_oauth_links WHERE state_hash = $1 AND stage = 'exchanging'", [stateHash])
        .catch(() => undefined);
      throw error;
    }
  }

  async cancel(state: string): Promise<void> {
    if (!statePattern.test(state)) return;
    await this.pool.query("DELETE FROM google_oauth_links WHERE state_hash = $1 AND stage = 'awaiting_oauth'", [this.#hash('state', state)]);
  }

  async confirm(identity: GoogleConnectionIdentity, code: string): Promise<void> {
    if (!googleConfirmationPattern.test(code)) throw new GoogleOAuthError('invalid-code');
    const ownerKey = owner(this.#indexKey, identity);
    await this.#transaction(async (client) => {
      await lockOwner(client, ownerKey);
      const { rows: [link] } = await client.query<LinkRow>(`
        SELECT state_hash, sealed_payload FROM google_oauth_links
        WHERE owner_key = $1 AND confirmation_hash = $2 AND stage = 'awaiting_chat'
          AND expires_at > statement_timestamp() FOR UPDATE
      `, [ownerKey, this.#hash('confirm', ownerKey, code)]);
      if (!link) throw new GoogleOAuthError('invalid-code');
      const { credentials, replaceBinding } = completedSchema.parse(this.#open(['link', ownerKey, link.state_hash], link.sealed_payload));
      if (await this.#binding(client, ownerKey) !== replaceBinding) throw new GoogleOAuthError('invalid-code');
      if (replaceBinding) {
        const removed = await client.query('DELETE FROM google_connections WHERE owner_key = $1 AND binding = $2', [ownerKey, replaceBinding]);
        if (removed.rowCount !== 1) throw new GoogleOAuthError('invalid-code');
      }
      const binding = randomBytes(16).toString('base64url');
      await client.query(`
        INSERT INTO google_connections (owner_key, binding, sealed_credentials) VALUES ($1, $2, $3)
      `, [ownerKey, binding, this.#seal(['connection', ownerKey, binding], credentials)]);
      await client.query('DELETE FROM google_oauth_links WHERE owner_key = $1 AND state_hash = $2', [ownerKey, link.state_hash]);
    });
  }

  /**
   * What the settings screen and the scheduler need to know without calling Google: whether a connection exists,
   * whether its refresh token was already rejected, and when the person agreed (null for rows created before 050).
   */
  async status(identity: GoogleConnectionIdentity): Promise<GoogleConnectionStatus | null> {
    const ownerKey = owner(this.#indexKey, identity);
    const { rows: [row] } = await this.pool.query<ConnectionRow & { connected_at: Date | null }>(
      'SELECT binding, sealed_credentials, connected_at FROM google_connections WHERE owner_key = $1', [ownerKey]);
    if (!row) return null;
    let reconnectRequired = false;
    try {
      reconnectRequired = credentialsSchema.parse(this.#open(['connection', ownerKey, row.binding], row.sealed_credentials)).reconnectRequired === true;
    } catch {
      // Unreadable credentials are reported as a normal connection. The scheduler's own error log names the cause.
    }
    return { reconnectRequired, ...(row.connected_at ? { connectedAt: row.connected_at } : {}) };
  }

  async get(identity: GoogleConnectionIdentity, beforeDispatch?: () => Promise<void>): Promise<GoogleWorkspace | null> {
    const ownerKey = owner(this.#indexKey, identity);
    const binding = await this.#binding(this.pool, ownerKey);
    if (!binding) return null;
    return new GoogleApi({
      accessToken: (rejected) => this.#accessToken(ownerKey, binding, rejected), binding,
      request: this.request, journal: this.#journal(binding), beforeDispatch,
      scopes: () => this.#grantedScopes(ownerKey, binding),
    });
  }

  disconnect(identity: GoogleConnectionIdentity): Promise<boolean> {
    return this.#transaction((client) => deleteGoogleConnectionByOwnerKey(client, owner(this.#indexKey, identity)));
  }

  async purge(): Promise<void> {
    await this.pool.query('DELETE FROM google_oauth_links WHERE expires_at <= statement_timestamp()');
    await this.pool.query('DELETE FROM google_creates WHERE expires_at <= statement_timestamp()');
  }

  #authorize({ state, verifier, replaceBinding, extraScopes }: Pick<z.infer<typeof handshakeSchema>, 'state' | 'verifier' | 'replaceBinding' | 'extraScopes'>):
    Extract<GoogleConnectionStart, { kind: 'authorize' }> {
    const url = new URL(authorizeUrl);
    url.search = new URLSearchParams({
      client_id: this.options.clientId, redirect_uri: this.options.redirectUri, response_type: 'code',
      scope: [...GOOGLE_SCOPES, ...GOOGLE_OPTIONAL_SCOPES, ...(extraScopes ?? [])].join(' '), include_granted_scopes: 'true', state, access_type: 'offline',
      prompt: 'consent select_account',
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    }).toString();
    return { kind: 'authorize', url: url.toString(), ...(replaceBinding ? { replacing: true } : {}) };
  }

  async #binding(db: Pick<PoolClient, 'query'>, ownerKey: string): Promise<string | undefined> {
    const { rows: [row] } = await db.query<Pick<ConnectionRow, 'binding'>>(
      'SELECT binding FROM google_connections WHERE owner_key = $1', [ownerKey],
    );
    return row?.binding;
  }

  #hash(...parts: string[]): string { return hash(this.#indexKey, ...parts); }

  #seal(binding: readonly string[], plaintext: object): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#sealingKey, nonce);
    cipher.setAAD(Buffer.from(JSON.stringify(binding)));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(plaintext), 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
  }

  #open(binding: readonly string[], message: Buffer): unknown {
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.#sealingKey, message.subarray(0, 12));
      decipher.setAAD(Buffer.from(JSON.stringify(binding)));
      decipher.setAuthTag(message.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(message.subarray(28)), decipher.final()]).toString('utf8')) as unknown;
    } catch {
      throw new GoogleOAuthError('provider');
    }
  }

  async #grantedScopes(ownerKey: string, binding: string): Promise<string[]> {
    const { rows: [row] } = await this.pool.query<ConnectionRow>(
      'SELECT sealed_credentials FROM google_connections WHERE owner_key = $1 AND binding = $2', [ownerKey, binding]);
    if (!row) return [];
    try {
      const credentials = credentialsSchema.parse(this.#open(['connection', ownerKey, binding], row.sealed_credentials));
      return credentials.reconnectRequired ? [] : credentials.scope?.split(/\s+/u).filter(Boolean) ?? [...GOOGLE_SCOPES];
    } catch { return []; }
  }

  #verifyScopes(scope?: string): void {
    const granted = new Set(scope?.split(/\s+/u) ?? []);
    if (!GOOGLE_SCOPES.every((requested) => granted.has(requested))) throw new GoogleOAuthError('scope');
  }

  #credentials(response: z.infer<typeof tokenResponse>, refreshToken: string): Credentials {
    return { token: response.access_token, refreshToken, expiresAt: this.now() + response.expires_in * 1000,
      ...(response.scope ? { scope: response.scope } : {}) };
  }

  async #accessToken(ownerKey: string, binding: string, rejected?: string): Promise<string | null> {
    const query = 'SELECT sealed_credentials FROM google_connections WHERE owner_key = $1 AND binding = $2';
    const { rows: [initial] } = await this.pool.query<ConnectionRow>(query, [ownerKey, binding]);
    if (!initial) return null;
    const tag = ['connection', ownerKey, binding];
    const read = (row: ConnectionRow) => credentialsSchema.parse(this.#open(tag, row.sealed_credentials));
    const valid = (credentials: Credentials) => credentials.expiresAt > this.now() + minutes && credentials.token !== rejected;
    const old = read(initial);
    if (old.reconnectRequired) return null;
    if (valid(old)) return old.token;
    return this.#transaction(async (client) => {
      const { rows: [locked] } = await client.query<ConnectionRow>(`${query} FOR UPDATE`, [ownerKey, binding]);
      if (!locked) return null;
      const current = read(locked);
      if (current.reconnectRequired) return null;
      if (valid(current)) return current.token;
      try {
        const token = await this.#exchange({ grant_type: 'refresh_token', refresh_token: current.refreshToken });
        if (token.scope !== undefined) this.#verifyScopes(token.scope);
        const replacement = this.#credentials(token, token.refresh_token ?? current.refreshToken);
        if (!replacement.scope && current.scope) replacement.scope = current.scope;
        await client.query(`
          UPDATE google_connections SET sealed_credentials = $3, updated_at = statement_timestamp()
          WHERE owner_key = $1 AND binding = $2
        `, [ownerKey, binding, this.#seal(tag, replacement)]);
        return replacement.token;
      } catch (error) {
        if (error instanceof GoogleOAuthError && (error.reason === 'revoked' || error.reason === 'scope')) {
          await client.query(`
            UPDATE google_connections SET sealed_credentials = $3, updated_at = statement_timestamp()
            WHERE owner_key = $1 AND binding = $2
          `, [ownerKey, binding, this.#seal(tag, { ...current, reconnectRequired: true })]);
          return null;
        }
        throw new GoogleApiError(503);
      }
    });
  }

  async #exchange(input: Record<string, string>): Promise<z.infer<typeof tokenResponse>> {
    try {
      const response = await this.request(tokenUrl, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8_000),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...input, client_id: this.options.clientId, client_secret: this.options.clientSecret }),
      });
      const value: unknown = await response.json();
      if (!response.ok) {
        const result = z.object({ error: z.string() }).safeParse(value);
        if (input.grant_type === 'refresh_token' && (response.status === 400 || response.status === 401)
          && result.success && result.data.error === 'invalid_grant') {
          throw new GoogleOAuthError('revoked');
        }
        throw new GoogleOAuthError('provider');
      }
      return tokenResponse.parse(value);
    } catch (error) {
      if (error instanceof GoogleOAuthError) throw error;
      throw new GoogleOAuthError('provider');
    }
  }

  #journal(binding: string): GoogleWriteJournal {
    const database = this.pool;
    const readResult = async (kind: 'task' | 'note', operationKey: string): Promise<string | null> => {
      const { rows: [row] } = await database.query<{ sealed_result: Buffer | null }>(`
        SELECT sealed_result FROM google_creates WHERE binding = $1 AND kind = $2 AND operation_key = $3
      `, [binding, kind, operationKey]);
      if (!row?.sealed_result) return null;
      return z.object({ id: z.string().min(1) }).parse(this.#open(['create', binding, kind, operationKey], row.sealed_result)).id;
    };
    return {
      readResult,
      create: async (kind, operationKey, write, read, recover) => {
        const args = [binding, kind, operationKey];
        const update = async (id: string) => {
          await database.query(`
            UPDATE google_creates SET sealed_result = $4 WHERE binding = $1 AND kind = $2 AND operation_key = $3
          `, [...args, this.#seal(['create', ...args], { id })]);
        };
        const reserved = await database.query(`
          INSERT INTO google_creates (binding, kind, operation_key)
          SELECT $1, $2, $3 FROM google_connections WHERE binding = $1
          ON CONFLICT DO NOTHING
        `, args);
        if (!reserved.rowCount) {
          const saved = await readResult(kind, operationKey);
          const existing = saved ? await read(saved) : await recover?.();
          if (!existing) throw new GoogleApiError(0, 'uncertain');
          if (!saved) await update(existing.id);
          return existing;
        }
        let created;
        try {
          created = await write();
        } catch (error) {
          if (error instanceof JobLeaseLostError
            || (error instanceof GoogleApiError && error.status >= 400 && error.status < 500 && error.status !== 408)) {
            await database.query('DELETE FROM google_creates WHERE binding = $1 AND kind = $2 AND operation_key = $3', args);
            throw error;
          }
          const existing = await recover?.().catch((readError: unknown) => {
            if (readError instanceof GoogleApiError) return null;
            throw readError;
          });
          if (!existing) throw new GoogleApiError(0, 'uncertain');
          created = existing;
        }
        await update(created.id);
        return created;
      },
    };
  }

  async #transaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        discard = true;
      }
      throw error;
    } finally {
      client.release(discard);
    }
  }
}
