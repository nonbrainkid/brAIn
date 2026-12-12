import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { eventCityKey, eventProviderRoleSchema, type EventProviderRole } from './event-provider-directory.js';
import { eventQuoteInputSchema, eventQuoteSchema, quoteScopeKey, type EventQuote, type EventQuoteInput } from './event-quote-terms.js';
import { lockSupplierQuoteSource } from './event-supplier-store.js';
import { privacySubject } from './telegram-privacy.js';

const dayMs = 24 * 60 * 60_000;
const maxBriefs = 10;
const maxLeads = 8;
const maxQuotes = 24;
const maxQuoteReceipts = 96;
const quoteReplayMs = 7 * dayMs;
const timestamp = z.iso.datetime({ offset: true });
const versionSchema = z.int().positive();
const leadId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/u);
const sourceEvent = z.string().min(1).max(128);
const printable = (value: string) => !/[\p{Cc}\p{Cf}]/u.test(value);
const field = (limit: number) => z.string().trim().min(1).max(limit).refine(printable);
const city = field(60);
const timezone = field(100).refine((value) => {
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; }
  catch { return false; }
});
const identitySchema = z.object({ accountId: z.string().min(1).max(128), senderId: z.string().regex(/^[1-9]\d{0,19}$/u) });
const briefSchema = z.object({
  title: field(100), city, timezone, role: eventProviderRoleSchema,
  start: timestamp, end: timestamp, replyBy: timestamp,
  budgetKzt: z.int().min(1).max(100_000_000), deliverables: field(360),
}).refine(({ start, end, replyBy }) => {
  const starts = Date.parse(start);
  const duration = Date.parse(end) - starts;
  return Date.parse(replyBy) < starts && duration > 0 && duration <= dayMs / 2;
});
const leadUrl = z.url({ protocol: /^https$/u, normalize: true }).max(240).refine((value) => {
  const parsed = new URL(value);
  return !parsed.username && !parsed.password;
});
const leadSchema = z.object({
  id: leadId, name: field(75), sourceUrl: field(240).pipe(leadUrl), sourceKind: z.enum(['portfolio', 'owner']),
  observedOn: z.iso.date(), evidence: field(180).optional(), city: city.optional(), role: eventProviderRoleSchema.optional(),
});
const leadsSchema = z.array(leadSchema).max(maxLeads);
const quoteReceiptSchema = z.object({ id: z.uuid(), expiresAt: timestamp });
const payloadSchema = z.object({ brief: briefSchema, leads: leadsSchema,
  quotes: z.array(eventQuoteSchema).max(maxQuotes).optional(),
  removedQuotes: z.array(quoteReceiptSchema).max(maxQuoteReceipts).optional(),
});

export type EventSourcingIdentity = z.infer<typeof identitySchema>;
export type EventBriefInput = z.infer<typeof briefSchema>;
export type EventLead = z.infer<typeof leadSchema>;
export type EventSourcingBrief = EventBriefInput & { id: string; version: number; leads: EventLead[]; quotes?: EventQuote[] };
type Payload = z.infer<typeof payloadSchema>;
type Row = {
  id: string;
  owner_subject_key: string;
  sealed_payload: Buffer | null;
  version: number;
};
type Queryable = Pick<Pool, 'query'>;

export function canonicalEventLeadUrl(value: string): string | null {
  const result = leadSchema.shape.sourceUrl.safeParse(value);
  return result.success ? result.data : null;
}

export function eventLeadUrlKey(value: string): string {
  const parsed = new URL(value);
  parsed.hash = '';
  return parsed.href;
}

function leadMatches(lead: EventLead, eventCity: string, role: EventProviderRole): boolean {
  if (lead.sourceKind === 'owner') return lead.role === undefined || lead.role === role;
  return (lead.role ?? 'photographer') === role && lead.city !== undefined && eventCityKey(lead.city) === eventCity;
}

function retention(brief: EventBriefInput): Date {
  return new Date((Math.ceil(Date.parse(brief.end) / dayMs) + 30) * dayMs);
}

export async function deleteEventSourcing(db: Queryable, subjectKey: string): Promise<void> {
  await db.query('DELETE FROM event_sourcing_briefs WHERE owner_subject_key = $1', [subjectKey]);
}

export class EventSourcingStore {
  readonly #key: Buffer;
  readonly #sealKey: Buffer;
  readonly #indexKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer) {
    if (key.length !== 32) throw new Error('Event sourcing requires a 32-byte encryption key');
    this.#key = Buffer.from(key);
    this.#sealKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn event sourcing content v1', 32));
    this.#indexKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn event sourcing lookup v1', 32));
  }

  async create(identity: EventSourcingIdentity, sourceEventId: string, input: EventBriefInput, receivedAt: string): Promise<EventSourcingBrief | null> {
    const owner = this.#subject(identity);
    const event = sourceEvent.safeParse(sourceEventId);
    const authored = timestamp.safeParse(receivedAt);
    const parsed = briefSchema.safeParse(input);
    if (!event.success || !authored.success || !parsed.success) return null;
    const sourceKey = createHmac('sha256', this.#indexKey).update(JSON.stringify([owner, event.data])).digest();
    return this.#transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [owner]);
      const allowed = await client.query(`
        SELECT 1 WHERE $2::timestamptz > statement_timestamp() - interval '7 days'
          AND NOT EXISTS (SELECT 1 FROM telegram_erased_subjects WHERE subject_key = $1 AND erased_at >= $2)
      `, [owner, authored.data]);
      if (!allowed.rowCount) return null;
      const { rows: [prior] } = await client.query<Row & { active: boolean }>(`
        SELECT *, expires_at > statement_timestamp() AS active FROM event_sourcing_briefs
        WHERE owner_subject_key = $1 AND source_key = $2
      `, [owner, sourceKey]);
      if (prior) return prior.active ? this.#view(prior) : null;

      const id = randomUUID();
      const payload = this.#seal(id, owner, { brief: parsed.data, leads: [] });
      const { rows: [saved] } = await client.query<Row>(`
        INSERT INTO event_sourcing_briefs (id, owner_subject_key, source_key, sealed_payload, expires_at)
        SELECT $1, $2, $3, $4, $5::timestamptz WHERE $5::timestamptz > statement_timestamp()
          AND (SELECT count(*) FROM event_sourcing_briefs
            WHERE owner_subject_key = $2 AND sealed_payload IS NOT NULL AND expires_at > statement_timestamp()) < $6
        RETURNING *
      `, [id, owner, sourceKey, payload, retention(parsed.data), maxBriefs]);
      return saved ? this.#view(saved) : null;
    });
  }

  /** Ids that start with a short id from a tapped command, among this requester's own records only. At most `limit`. */
  async idsByPrefix(identity: EventSourcingIdentity, prefix: string, limit = 7): Promise<string[]> {
    if (!/^[0-9a-f]{8,12}$/u.test(prefix)) return [];
    const { rows } = await this.pool.query<{ id: string }>(`
      SELECT id FROM event_sourcing_briefs
      WHERE owner_subject_key = $1 AND sealed_payload IS NOT NULL AND expires_at > statement_timestamp()
        AND replace(id::text, '-', '') LIKE $2
      ORDER BY created_at DESC, id LIMIT $3
    `, [this.#subject(identity), `${prefix}%`, limit]);
    return rows.map((row) => row.id);
  }

  async get(identity: EventSourcingIdentity, id: string): Promise<EventSourcingBrief | null> {
    if (!z.uuid().safeParse(id).success) return null;
    const { rows: [row] } = await this.pool.query<Row>(`
      SELECT * FROM event_sourcing_briefs
      WHERE owner_subject_key = $1 AND id = $2 AND sealed_payload IS NOT NULL AND expires_at > statement_timestamp()
    `, [this.#subject(identity), id]);
    return row ? this.#view(row) : null;
  }

  async list(identity: EventSourcingIdentity): Promise<EventSourcingBrief[]> {
    const { rows } = await this.pool.query<Row>(`
      SELECT * FROM event_sourcing_briefs
      WHERE owner_subject_key = $1 AND sealed_payload IS NOT NULL AND expires_at > statement_timestamp()
      ORDER BY created_at DESC, id DESC LIMIT $2
    `, [this.#subject(identity), maxBriefs]);
    return rows.flatMap((row) => {
      const brief = this.#view(row);
      return brief ? [brief] : [];
    });
  }

  async update(identity: EventSourcingIdentity, id: string, expectedVersion: number, input: EventBriefInput): Promise<EventSourcingBrief | null> {
    const parsed = briefSchema.safeParse(input);
    if (!parsed.success) return null;
    return this.#mutate(identity, id, expectedVersion, (current) => {
      if (current.brief.role !== parsed.data.role) return null;
      if (JSON.stringify(current.brief) === JSON.stringify(parsed.data)) return current;
      const eventCity = eventCityKey(parsed.data.city);
      return { ...current, brief: parsed.data, leads: current.leads.filter((lead) => leadMatches(lead, eventCity, parsed.data.role)) };
    });
  }

  async addLeads(identity: EventSourcingIdentity, id: string, expectedVersion: number, leads: EventLead[]): Promise<EventSourcingBrief | null> {
    const parsed = leadsSchema.safeParse(leads);
    if (!parsed.success) return null;
    return this.#mutate(identity, id, expectedVersion, (current) => {
      const eventCity = eventCityKey(current.brief.city);
      const next = [...current.leads];
      const ids = new Set(next.map((lead) => lead.id));
      const urls = new Set(next.map((lead) => eventLeadUrlKey(lead.sourceUrl)));
      for (const lead of parsed.data) {
        if (next.length >= maxLeads) break;
        const url = eventLeadUrlKey(lead.sourceUrl);
        if (!leadMatches(lead, eventCity, current.brief.role) || ids.has(lead.id) || urls.has(url)) continue;
        next.push(lead);
        ids.add(lead.id);
        urls.add(url);
      }
      return next.length === current.leads.length ? current : { ...current, leads: next };
    });
  }

  async removeLead(identity: EventSourcingIdentity, id: string, expectedVersion: number, leadToRemove: string): Promise<EventSourcingBrief | null> {
    if (!leadId.safeParse(leadToRemove).success) return null;
    return this.#mutate(identity, id, expectedVersion, (current) => {
      const leads = current.leads.filter((lead) => lead.id !== leadToRemove);
      return leads.length === current.leads.length ? null : { ...current, leads };
    });
  }

  async recordQuote(identity: EventSourcingIdentity, id: string, expectedVersion: number, sourceEventId: string,
    input: EventQuoteInput, receivedAt: string): Promise<{ brief: EventSourcingBrief; quote: EventQuote } | null> {
    const authored = timestamp.safeParse(receivedAt);
    const event = sourceEvent.safeParse(sourceEventId);
    const parsed = eventQuoteInputSchema.safeParse(input);
    if (!authored.success || !event.success || !parsed.success || !z.uuid().safeParse(id).success
      || !versionSchema.safeParse(expectedVersion).success) return null;
    const observedTime = Date.parse(authored.data);
    if (!Number.isFinite(observedTime)) return null;
    const ownerSubjectKey = this.#subject(identity);
    const quoteId = this.#quoteId(ownerSubjectKey, id.toLowerCase(), event.data);
    const observedAt = new Date(observedTime).toISOString();
    const saved = await this.#mutate(identity, id, expectedVersion, async (current, now, client) => {
      const quotes = current.quotes ?? [];
      if (quotes.some((quote) => quote.id === quoteId)) return current;
      const removedQuotes = current.removedQuotes?.filter((receipt) => Date.parse(receipt.expiresAt) > now.getTime()) ?? [];
      if (observedTime <= now.getTime() - quoteReplayMs || quotes.length >= maxQuotes
        || quotes.length + removedQuotes.length >= maxQuoteReceipts || removedQuotes.some((receipt) => receipt.id === quoteId)
        || !current.leads.some((lead) => lead.id === parsed.data.leadId)) return null;
      const scopeKey = quoteScopeKey(current.brief);
      const source = parsed.data.supplierReply;
      if (source) {
        const locked = await lockSupplierQuoteSource(client, this.#key, {
          contactId: source.contactId, ownerSubjectKey, briefId: id,
        });
        if (!locked || locked.leadId !== parsed.data.leadId || locked.scopeKey !== scopeKey || locked.replyRevision !== source.revision) return null;
      }
      const quote: EventQuote = { ...parsed.data, id: quoteId, observedAt, scopeKey };
      return { ...current, quotes: [...quotes, quote].sort((left, right) => left.observedAt.localeCompare(right.observedAt)), removedQuotes };
    });
    // A concurrent delivery can commit the same source after the caller reads the version.
    const brief = saved ?? await this.get(identity, id);
    const quote = brief?.quotes?.find((entry) => entry.id === quoteId);
    return brief && quote ? { brief, quote } : null;
  }

  async removeQuote(identity: EventSourcingIdentity, id: string, expectedVersion: number, quoteId: string): Promise<EventSourcingBrief | null> {
    if (!z.uuid().safeParse(quoteId).success) return null;
    const normalized = quoteId.toLowerCase();
    return this.#mutate(identity, id, expectedVersion, (current, now) => {
      const quote = current.quotes?.find((entry) => entry.id === normalized);
      if (!quote) return null;
      const quotes = current.quotes?.filter((entry) => entry.id !== quote.id);
      const removedQuotes = current.removedQuotes?.filter((receipt) => Date.parse(receipt.expiresAt) > now.getTime()) ?? [];
      const expiresAt = Date.parse(quote.observedAt) + quoteReplayMs;
      if (expiresAt > now.getTime()) removedQuotes.push({ id: quote.id, expiresAt: new Date(expiresAt).toISOString() });
      return { ...current, quotes, removedQuotes };
    });
  }

  async delete(identity: EventSourcingIdentity, id: string, expectedVersion: number): Promise<boolean> {
    if (!z.uuid().safeParse(id).success || !versionSchema.safeParse(expectedVersion).success) return false;
    const result = await this.pool.query(`
      UPDATE event_sourcing_briefs SET sealed_payload = NULL, version = version + 1,
        expires_at = statement_timestamp() + interval '7 days'
      WHERE owner_subject_key = $1 AND id = $2 AND version = $3
        AND sealed_payload IS NOT NULL AND expires_at > statement_timestamp()
    `, [this.#subject(identity), id, expectedVersion]);
    return result.rowCount === 1;
  }

  async purge(): Promise<void> {
    await this.pool.query(`
      DELETE FROM event_sourcing_briefs brief WHERE brief.expires_at <= statement_timestamp()
        AND NOT EXISTS (SELECT 1 FROM event_bookings booking WHERE booking.brief_id = brief.id
          AND booking.state = 'confirmed' AND booking.retained_until > statement_timestamp())
    `);
  }

  async #mutate(identity: EventSourcingIdentity, id: string, expectedVersion: number,
    change: (payload: Payload, now: Date, client: PoolClient) => Payload | null | Promise<Payload | null>):
    Promise<EventSourcingBrief | null> {
    if (!z.uuid().safeParse(id).success || !versionSchema.safeParse(expectedVersion).success) return null;
    return this.#transaction(async (client) => {
      const { rows: [row] } = await client.query<Row & { mutation_time: Date }>(`
        SELECT *, statement_timestamp() AS mutation_time FROM event_sourcing_briefs WHERE owner_subject_key = $1 AND id = $2 AND version = $3
          AND sealed_payload IS NOT NULL AND expires_at > statement_timestamp()
        FOR UPDATE
      `, [this.#subject(identity), id, expectedVersion]);
      if (!row) return null;
      const current = this.#open(row);
      if (!current) return null;
      const next = await change(current, row.mutation_time, client);
      if (!next) return null;
      if (next === current) return this.#view(row, current);
      const payload = this.#seal(row.id, row.owner_subject_key, next);
      const { rows: [saved] } = await client.query<Row>(`
        UPDATE event_sourcing_briefs SET sealed_payload = $3, expires_at = $4, version = version + 1
        WHERE id = $1 AND version = $2 AND expires_at > statement_timestamp() AND $4::timestamptz > statement_timestamp()
        RETURNING *
      `, [row.id, expectedVersion, payload, retention(next.brief)]);
      return saved ? this.#view(saved, next) : null;
    });
  }

  #view(row: Row, payload = this.#open(row)): EventSourcingBrief | null {
    return payload ? { ...payload.brief, id: row.id, version: row.version, leads: payload.leads,
      ...(payload.quotes?.length ? { quotes: payload.quotes } : {}),
    } : null;
  }

  #quoteId(owner: string, id: string, eventId: string): string {
    const digest = createHmac('sha256', this.#indexKey).update(JSON.stringify(['quote', owner, id, eventId])).digest().subarray(0, 16);
    // Set the version and variant for an application-defined UUID.
    digest[6] = (digest[6]! & 0x0f) | 0x80;
    digest[8] = (digest[8]! & 0x3f) | 0x80;
    const hex = digest.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  #seal(id: string, owner: string, payload: Payload): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#sealKey, nonce).setAAD(Buffer.from(JSON.stringify([id, owner])));
    const value = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), value]);
  }

  #open(row: Row): Payload | null {
    const envelope = row.sealed_payload;
    if (!envelope) return null;
    const cipher = createDecipheriv('aes-256-gcm', this.#sealKey, envelope.subarray(0, 12))
      .setAAD(Buffer.from(JSON.stringify([row.id, row.owner_subject_key])));
    cipher.setAuthTag(envelope.subarray(12, 28));
    const value = Buffer.concat([cipher.update(envelope.subarray(28)), cipher.final()]);
    return payloadSchema.parse(JSON.parse(value.toString('utf8')));
  }

  #subject(identity: EventSourcingIdentity): string {
    const { accountId, senderId } = identitySchema.parse(identity);
    return privacySubject(this.#key, 'telegram', accountId, senderId);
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
