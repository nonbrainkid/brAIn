import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import type { ChannelEvent } from './channels.js';
import { eventCityKey, eventProviderRoleSchema, type EventProviderRole } from './event-provider-directory.js';
import { privacySubject } from './telegram-privacy.js';

const field = (limit: number) => z.string().trim().min(1).max(limit).refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value));
const city = field(60);
const account = z.string().min(1).max(128);
const identity = z.object({ accountId: account, senderId: z.string().regex(/^[1-9]\d{0,19}$/u) });
const timestamp = z.iso.datetime({ offset: true }).refine((value) => Number.isFinite(Date.parse(value)));
const telegramUpdateId = /^(?:[1-9]\d{0,19}:)?(0|[1-9]\d{0,15})$/u;
const domainName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/u;
const reservedSuffix = /\.(?:arpa|example|home|internal|invalid|lan|local|localhost|onion|test)$/u;

function publicPortfolio(value: string): string | null {
  const authority = /^https:\/\/([^/?#]+)(?:\/[^?#]*)?$/iu.exec(value)?.[1];
  if (!authority || /[@:\s\\]/u.test(authority) || /[\s\\]/u.test(value)) return null;
  const url = URL.parse(value);
  if (!url || url.hostname.length > 253 || isIP(url.hostname) || !domainName.test(url.hostname)
    || reservedSuffix.test(url.hostname) || url.href.length > 240) return null;
  return url.href;
}

export const providerListingInputSchema = z.strictObject({
  role: eventProviderRoleSchema,
  city,
  name: field(75),
  sourceUrl: field(240).transform((value, context) => {
    const url = publicPortfolio(value);
    if (url !== null) return url;
    context.addIssue({ code: 'custom', message: 'Expected a public HTTPS portfolio link without credentials, port, query, or fragment.' });
    return z.NEVER;
  }),
});
export type ProviderListingInput = z.infer<typeof providerListingInputSchema>;
export type ProviderListing = ProviderListingInput & { expiresAt: string };

type ProviderIdentity = z.infer<typeof identity>;
type ListingEvent = Pick<ChannelEvent, 'accountId' | 'senderId' | 'eventId' | 'receivedAt'>;
type Queryable = Pick<PoolClient, 'query'>;
type ListingRow = { owner_subject_key: string; scope_key: Buffer; sealed_payload: Buffer; expires_at: Date };

export async function deleteEventProviderListings(db: Queryable, subjectKey: string): Promise<void> {
  await db.query('DELETE FROM event_provider_listings WHERE owner_subject_key = $1', [subjectKey]);
}

export class EventProviderListings {
  readonly #key: Buffer;
  readonly #scopeKey: Buffer;
  readonly #contentKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer, private readonly bootstrapSenders: ReadonlySet<string> = new Set()) {
    if (key.length !== 32) throw new Error('Provider listings require a 32-byte encryption key');
    this.#key = Buffer.from(key);
    this.#scopeKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn provider listings lookup v1', 32));
    this.#contentKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn provider listings content v1', 32));
  }

  async write(event: ListingEvent, input: ProviderListingInput | null, verifyJob: (db: Queryable) => Promise<void>):
    Promise<'published' | 'unpublished' | 'stale'> {
    const owner = identity.safeParse(event);
    const authored = timestamp.safeParse(event.receivedAt);
    const update = Number(telegramUpdateId.exec(event.eventId)?.[1]);
    const listing = providerListingInputSchema.nullable().safeParse(input);
    if (!owner.success || !authored.success || !Number.isSafeInteger(update) || !listing.success) return 'stale';

    const { accountId, senderId } = owner.data;
    const subject = privacySubject(this.#key, 'telegram', accountId, senderId);
    const payload = listing.data;
    const scope = payload ? this.#searchKey(accountId, payload.city, payload.role) : null;
    const sealed = scope && payload ? this.#seal(subject, scope, payload) : null;
    return this.#transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [subject]);
      await verifyJob(client);
      const saved = await client.query(`
        INSERT INTO event_provider_listings (owner_subject_key, scope_key, authored_at, update_id, expires_at, sealed_payload)
        SELECT $1, $2::bytea, $3::timestamptz, $4::bigint,
          statement_timestamp() + CASE WHEN $5::bytea IS NULL THEN interval '2 days' ELSE interval '30 days' END, $5
        WHERE $3::timestamptz > statement_timestamp() - interval '1 day'
          AND $3::timestamptz <= statement_timestamp() + interval '5 minutes'
          AND NOT EXISTS (SELECT 1 FROM telegram_erased_subjects WHERE subject_key = $1 AND erased_at >= $3)
          AND ($5::bytea IS NULL OR NOT EXISTS (
            SELECT 1 FROM subscription_access
            WHERE subject_key = $1 AND provider = 'telegram' AND account_id = $6
              AND (NOT active OR expires_at <= statement_timestamp())))
        ON CONFLICT (owner_subject_key) DO UPDATE SET
          scope_key = EXCLUDED.scope_key, authored_at = EXCLUDED.authored_at, update_id = EXCLUDED.update_id,
          expires_at = EXCLUDED.expires_at, sealed_payload = EXCLUDED.sealed_payload
        WHERE (event_provider_listings.authored_at, event_provider_listings.update_id) < (EXCLUDED.authored_at, EXCLUDED.update_id)
      `, [subject, scope, authored.data, update, sealed, accountId]);
      return saved.rowCount === 1 ? (payload ? 'published' : 'unpublished') : 'stale';
    });
  }

  async get(owner: ProviderIdentity): Promise<ProviderListing | null> {
    const { accountId, senderId } = identity.parse(owner);
    const subject = privacySubject(this.#key, 'telegram', accountId, senderId);
    const { rows: [row] } = await this.pool.query<ListingRow>(`
      SELECT owner_subject_key, scope_key, expires_at, sealed_payload FROM event_provider_listings
      WHERE owner_subject_key = $1 AND sealed_payload IS NOT NULL AND expires_at > statement_timestamp()
    `, [subject]);
    return row ? this.#open(row) : null;
  }

  async search(accountId: string, input: { city: string; role: EventProviderRole }): Promise<ProviderListing[]> {
    const place = city.safeParse(input.city);
    const role = eventProviderRoleSchema.safeParse(input.role);
    if (!account.safeParse(accountId).success || !place.success || !role.success) return [];
    const lookup = this.#searchKey(accountId, place.data, role.data);
    const bootstrap = [...this.bootstrapSenders].map((sender) => privacySubject(this.#key, 'telegram', accountId, sender));
    const { rows } = await this.pool.query<ListingRow>(`
      SELECT listing.owner_subject_key, listing.scope_key, listing.expires_at, listing.sealed_payload
      FROM event_provider_listings listing
      LEFT JOIN subscription_access entitlement ON entitlement.subject_key = listing.owner_subject_key
        AND entitlement.provider = 'telegram' AND entitlement.account_id = $2
      WHERE listing.scope_key = $1 AND listing.sealed_payload IS NOT NULL AND listing.expires_at > statement_timestamp()
        AND coalesce(entitlement.active AND (entitlement.expires_at IS NULL OR entitlement.expires_at > statement_timestamp()),
          listing.owner_subject_key = ANY($3::text[]))
      ORDER BY listing.authored_at DESC, listing.update_id DESC, listing.owner_subject_key
      LIMIT 3
    `, [lookup, accountId, bootstrap]);
    return rows.map((row) => this.#open(row));
  }

  async purge(): Promise<void> {
    await this.pool.query('DELETE FROM event_provider_listings WHERE expires_at <= statement_timestamp()');
  }

  #searchKey(accountId: string, place: string, role: EventProviderRole): Buffer {
    return createHmac('sha256', this.#scopeKey).update(JSON.stringify([accountId, eventCityKey(place), role])).digest();
  }

  #aad(subject: string, scope: Buffer): Buffer {
    return Buffer.from(JSON.stringify([subject, scope.toString('hex')]));
  }

  #seal(subject: string, scope: Buffer, payload: ProviderListingInput): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#contentKey, nonce).setAAD(this.#aad(subject, scope));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
  }

  #open(row: ListingRow): ProviderListing {
    const envelope = row.sealed_payload;
    const cipher = createDecipheriv('aes-256-gcm', this.#contentKey, envelope.subarray(0, 12))
      .setAAD(this.#aad(row.owner_subject_key, row.scope_key));
    cipher.setAuthTag(envelope.subarray(12, 28));
    const decoded = Buffer.concat([cipher.update(envelope.subarray(28)), cipher.final()]).toString('utf8');
    return { ...providerListingInputSchema.parse(JSON.parse(decoded)), expiresAt: row.expires_at.toISOString() };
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
      try { await client.query('ROLLBACK'); }
      catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  }
}
