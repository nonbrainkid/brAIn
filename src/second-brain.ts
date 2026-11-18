import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import type { Entry, MemorySearch } from './agent-contracts.js';
import type { ChannelEvent } from './channels.js';

export const noteStyles = ['verbatim', 'clean', 'polished'] as const;
export type NoteStyle = typeof noteStyles[number];
export const defaultNoteStyle: NoteStyle = 'clean';
export const maxNoteLength = 6000;

const noteStyle = z.enum(noteStyles);
const noteId = z.uuid();
const noteTitle = z.string().trim().min(1).max(180);
const noteText = z.string().min(1).max(maxNoteLength).refine((value) => value.trim().length > 0);
export const noteDraftSchema = z.strictObject({
  title: noteTitle,
  source: noteText,
  body: noteText,
  transcript: noteText.optional(),
  originalRequest: noteText.optional(),
  mode: noteStyle,
  format: z.enum(['text', 'audio']),
  receivedAt: z.iso.datetime({ offset: true }).optional(),
});
export type NoteDraft = z.infer<typeof noteDraftSchema>;

const attachedDocument = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,180}$/u),
  url: z.string().url().max(600),
  binding: z.string().min(1).max(300).optional(),
  publishedBodyHash: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
}).refine(({ id, url }) => {
  const parsed = new URL(url);
  return parsed.origin === 'https://docs.google.com'
    && !parsed.username && !parsed.password
    && parsed.pathname.split('/').slice(1, 4).join('/') === 'document/d/' + id;
});
export type NoteDocument = z.infer<typeof attachedDocument>;
const payloadSchema = noteDraftSchema.extend({ document: attachedDocument.optional() });
type NotePayload = z.infer<typeof payloadSchema>;
type NoteStatus = 'open' | 'cancelled';
export type SecondBrainNote = NoteDraft & {
  id: string; status: NoteStatus; receivedAt: string; lastEditedAt: string;
  documentId?: string; documentBinding?: string; publishedBodyHash?: string; url?: string;
};
export type NoteChanges = Partial<Pick<SecondBrainNote, 'title' | 'body' | 'mode' | 'status'>>;
type NoteRewrite = Pick<NoteDraft, 'mode' | 'body'>;

export function noteBodyHash(text: string): string {
  return createHash('sha256').update(text.replaceAll('\r\n', '\n').trimEnd(), 'utf8').digest('hex');
}

function editPayload(before: NotePayload, changes: Omit<NoteChanges, 'status'>): NotePayload {
  const mode = changes.mode ?? before.mode;
  const body = changes.mode === 'verbatim' ? before.source : changes.body ?? before.body;
  const document = before.document && !before.document.publishedBodyHash && body !== before.body
    ? { ...before.document, publishedBodyHash: noteBodyHash(before.body) } : before.document;
  return { ...before, title: changes.title ?? before.title, body, mode, ...(document ? { document } : {}) };
}

export class SecondBrainConflictError extends Error {
  constructor() {
    super('Second brain note changed during the operation');
    this.name = 'SecondBrainConflictError';
  }
}

export type NoteCommand =
  | { kind: 'capture'; text: string; mode?: NoteStyle }
  | { kind: 'recall'; query: string }
  | { kind: 'style'; mode?: NoteStyle }
  | { kind: 'show'; id: string; original: boolean }
  | { kind: 'invalid'; usage: string };

export function parseNoteCommand(text: string): NoteCommand | null {
  const match = /^\/(note-style|note-show|note-original|notes|note)(?:@[\w_]+)?(?:\r\n|\s|$)/iu.exec(text.trimStart());
  if (!match) return null;
  const command = match[1]!.toLowerCase();
  const argument = text.trimStart().slice(match[0].length);
  if (command === 'note-style') {
    const value = argument.trim().toLowerCase();
    if (!value) return { kind: 'style' };
    const mode = noteStyle.safeParse(value);
    return mode.success ? { kind: 'style', mode: mode.data }
      : { kind: 'invalid', usage: '/note-style verbatim | clean | polished' };
  }
  if (command === 'notes') {
    const query = argument.trim();
    return query.length <= 180 ? { kind: 'recall', query } : { kind: 'invalid', usage: '/notes [keywords]' };
  }
  if (command === 'note-show' || command === 'note-original') {
    const id = noteId.safeParse(argument.trim());
    return id.success ? { kind: 'show', id: id.data, original: command === 'note-original' }
      : { kind: 'invalid', usage: '/' + command + ' <note ID>' };
  }
  const modeMatch = /^\s*(?:--)?(verbatim|clean|polished)(?:\r\n|\s|$)/iu.exec(argument);
  const body = modeMatch ? argument.slice(modeMatch[0].length) : argument.replace(/^--(?:\r\n|\s)/u, '');
  if (!noteText.safeParse(body).success) return { kind: 'invalid', usage: '/note [verbatim|clean|polished] <text>' };
  return { kind: 'capture', text: body, ...(modeMatch ? { mode: noteStyle.parse(modeMatch[1]!.toLowerCase()) } : {}) };
}

export function secondBrainEventOperation(event: ChannelEvent): string {
  return 'event:' + JSON.stringify([event.provider, event.accountId, event.chatId, event.senderId, event.eventId]);
}

type NoteRow = {
  id: string; operation_key: string; sealed_note: Buffer; status: NoteStatus; received_at: Date; updated_at: Date;
};

const words = (value: string) => value.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

function terms(value: string): string[] {
  return [...new Set(words(value))];
}

function variants(term: string): string[] {
  const characters = Array.from(term);
  return characters.length >= 5 ? [term, 'prefix:' + characters.slice(0, 5).join('')] : [term];
}

export function boundNoteText(value: string, length: number): string {
  return value.slice(0, length).replace(/[\uD800-\uDBFF]$/u, '');
}

function asMemoryEntry(note: SecondBrainNote, query: string): Entry {
  let body = note.body;
  if (body.length > 1500) {
    const normalized = body.toLowerCase().replaceAll('ё', 'е');
    const indices = terms(query).map((term) => normalized.indexOf(term))
      .filter((index) => index >= 0);
    const start = Math.max(0, (indices.length ? Math.min(...indices) : 0) - 320);
    body = (start ? '…' : '') + boundNoteText(body.slice(start).replace(/^[\uDC00-\uDFFF]/u, ''), 1498) + '…';
  }
  return { id: note.id, kind: 'note', title: note.title, scheduledAt: null, body, status: note.status,
    lastEditedAt: note.lastEditedAt, ...(note.url ? { url: note.url } : {}) };
}

export class SecondBrain {
  readonly #contentKey: Buffer;
  readonly #lookupKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer) {
    if (key.length !== 32) throw new Error('Invalid second brain encryption key');
    this.#contentKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn second brain note storage v1', 32));
    this.#lookupKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn second brain note lookup v1', 32));
  }

  async style(subjectKey: string): Promise<NoteStyle> {
    const { rows: [row] } = await this.pool.query<{ note_style: NoteStyle }>(
      'SELECT note_style FROM second_brain_preferences WHERE subject_key = $1', [subjectKey]);
    return row?.note_style ?? defaultNoteStyle;
  }

  async setStyle(subjectKey: string, mode: NoteStyle, receivedAt?: string): Promise<void> {
    const selected = noteStyle.parse(mode);
    await this.#write(subjectKey, receivedAt, async (client) => {
      await client.query(`
        INSERT INTO second_brain_preferences (subject_key, note_style) VALUES ($1, $2)
        ON CONFLICT (subject_key) DO UPDATE SET note_style = EXCLUDED.note_style
      `, [subjectKey, selected]);
    });
  }

  async findByEvent(subjectKey: string, event: ChannelEvent): Promise<SecondBrainNote | null> {
    return this.findByOperation(subjectKey, secondBrainEventOperation(event));
  }

  async findByOperation(subjectKey: string, operationId: string): Promise<SecondBrainNote | null> {
    const { rows: [row] } = await this.pool.query<NoteRow>(`
      SELECT * FROM second_brain_notes WHERE subject_key = $1 AND operation_key = $2
    `, [subjectKey, this.#digest([subjectKey, 'operation', operationId])]);
    return row ? this.#note(subjectKey, row) : null;
  }

  async save(subjectKey: string, event: ChannelEvent, draft: NoteDraft): Promise<SecondBrainNote> {
    if (event.provenance !== 'direct') throw new Error('A note requires a direct request');
    return this.create(subjectKey, secondBrainEventOperation(event), draft, event.receivedAt);
  }

  async create(subjectKey: string, operationId: string, draft: NoteDraft, receivedAt?: string): Promise<SecondBrainNote> {
    const payload = noteDraftSchema.parse(draft);
    if (payload.mode === 'verbatim' && payload.body !== payload.source) throw new Error('Invalid verbatim note');
    const timestamp = z.iso.datetime({ offset: true }).parse(receivedAt ?? payload.receivedAt ?? new Date().toISOString());
    const operation = this.#digest([subjectKey, 'operation', operationId]);
    return this.#write(subjectKey, timestamp, async (client) => {
      const id = randomUUID();
      const { rows: [created] } = await client.query<NoteRow>(`
        INSERT INTO second_brain_notes (subject_key, id, operation_key, sealed_note, search_keys, status, received_at)
        VALUES ($1, $2, $3, $4, $5, 'open', $6)
        ON CONFLICT (subject_key, operation_key) DO NOTHING
        RETURNING *
      `, [subjectKey, id, operation, this.#seal(subjectKey, id, operation, payload), this.#index(subjectKey, payload), timestamp]);
      if (created) return this.#note(subjectKey, created);
      const { rows: [existing] } = await client.query<NoteRow>(`
        SELECT * FROM second_brain_notes WHERE subject_key = $1 AND operation_key = $2
      `, [subjectKey, operation]);
      if (!existing) throw new Error('Existing note could not be resolved');
      return this.#note(subjectKey, existing);
    });
  }

  async get(subjectKey: string, id: string): Promise<SecondBrainNote | null> {
    if (!noteId.safeParse(id).success) return null;
    const { rows: [row] } = await this.pool.query<NoteRow>(`
      SELECT * FROM second_brain_notes WHERE subject_key = $1 AND id = $2
    `, [subjectKey, id]);
    return row ? this.#note(subjectKey, row) : null;
  }

  async update(subjectKey: string, id: string, changes: NoteChanges, expectedEditedAt?: string): Promise<SecondBrainNote | null> {
    const { status, ...checked } = z.strictObject({
      title: noteTitle.optional(), body: noteText.optional(), mode: noteStyle.optional(), status: z.enum(['open', 'cancelled']).optional(),
    }).parse(changes);
    return this.#update(subjectKey, id, (before) => ({ payload: editPayload(before, checked), status }),
      expectedEditedAt, checked.mode !== undefined || checked.body !== undefined);
  }

  async rewrite(subjectKey: string, id: string, changes: NoteRewrite, expectedEditedAt: string): Promise<SecondBrainNote | null> {
    const checked = z.strictObject({ mode: noteStyle, body: noteText }).parse(changes);
    const expected = z.iso.datetime().parse(expectedEditedAt);
    return this.#update(subjectKey, id, (before) => ({ payload: editPayload(before, checked) }), expected, true);
  }

  async attachDocument(subjectKey: string, id: string, document: NoteDocument, expectedEditedAt?: string): Promise<SecondBrainNote | null> {
    const value = attachedDocument.parse(document);
    return this.#update(subjectKey, id, (before) => {
      if (before.document && before.document.id !== value.id) throw new Error('Note is already linked to another document');
      if (before.document?.binding && before.document.binding !== value.binding) throw new SecondBrainConflictError();
      const publishedBodyHash = value.publishedBodyHash ?? before.document?.publishedBodyHash;
      return { payload: { ...before, document: { ...value, ...(publishedBodyHash ? { publishedBodyHash } : {}) } },
        contentChanged: false };
    }, expectedEditedAt, true);
  }

  async recall(subjectKey: string, query = '', limit = 10): Promise<SecondBrainNote[]> {
    return this.#search(subjectKey, { query }, limit);
  }

  async search(subjectKey: string, search: MemorySearch): Promise<Entry[]> {
    if (search.personId || (search.kinds && !search.kinds.includes('note'))) return [];
    return (await this.#search(subjectKey, search, 15)).map((item) => asMemoryEntry(item, search.query));
  }

  async #search(subjectKey: string, { query, start, end }: MemorySearch, limit: number): Promise<SecondBrainNote[]> {
    const requested = z.string().max(180).parse(query).trim();
    z.number().int().min(1).max(40).parse(limit);
    const exact = terms(requested);
    if (requested && !exact.length) return [];
    const keys = this.#searchDigests(subjectKey, exact.flatMap(variants));
    const exactKeys = this.#searchDigests(subjectKey, exact);
    const { rows } = await this.pool.query<NoteRow>(`
      SELECT * FROM second_brain_notes
      WHERE subject_key = $1 AND status = 'open'
        AND ($2::timestamptz IS NULL OR received_at >= $2)
        AND ($3::timestamptz IS NULL OR received_at < $3)
        AND (cardinality($4::text[]) = 0 OR search_keys && $4)
      ORDER BY (SELECT count(*) FROM unnest($5::text[]) AS key WHERE key = ANY(search_keys)) DESC,
        (SELECT count(*) FROM unnest($4::text[]) AS key WHERE key = ANY(search_keys)) DESC,
        received_at DESC, id DESC LIMIT $6
    `, [subjectKey, start ?? null, end ?? null, keys, exactKeys, limit]);
    return rows.map((row) => this.#note(subjectKey, row));
  }

  #digest(parts: string[]): string {
    return createHmac('sha256', this.#lookupKey).update(JSON.stringify(parts)).digest('base64url');
  }

  #searchDigests(subjectKey: string, words: string[]): string[] {
    return [...new Set(words)].map((word) => this.#digest([subjectKey, 'search', word]));
  }

  #index(subjectKey: string, payload: NotePayload): string[] {
    return this.#searchDigests(subjectKey, terms([payload.title, payload.body, payload.source].join('\n')).flatMap(variants));
  }

  #seal(subjectKey: string, id: string, operation: string, payload: NotePayload): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#contentKey, nonce);
    cipher.setAAD(Buffer.from(JSON.stringify([subjectKey, id, operation])));
    const sealed = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), sealed]);
  }

  #decode(subjectKey: string, row: NoteRow): NotePayload {
    try {
      const sealed = row.sealed_note;
      const decipher = createDecipheriv('aes-256-gcm', this.#contentKey, sealed.subarray(0, 12));
      decipher.setAAD(Buffer.from(JSON.stringify([subjectKey, row.id, row.operation_key])));
      decipher.setAuthTag(sealed.subarray(12, 28));
      return payloadSchema.parse(JSON.parse(Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString('utf8')));
    } catch {
      throw new Error('Second brain note could not be decrypted');
    }
  }

  #note(subjectKey: string, row: NoteRow): SecondBrainNote {
    const { document, ...payload } = this.#decode(subjectKey, row);
    return { ...payload, id: row.id, status: row.status, receivedAt: row.received_at.toISOString(),
      lastEditedAt: row.updated_at.toISOString(), ...(document ? { documentId: document.id, url: document.url,
        ...(document.binding ? { documentBinding: document.binding } : {}),
        ...(document.publishedBodyHash ? { publishedBodyHash: document.publishedBodyHash } : {}) } : {}) };
  }

  async #update(subjectKey: string, id: string,
    change: (before: NotePayload) => { payload: NotePayload; status?: NoteStatus; contentChanged?: boolean },
    expectedEditedAt?: string, openOnly = false): Promise<SecondBrainNote | null> {
    if (!noteId.safeParse(id).success) return null;
    return this.#write(subjectKey, undefined, async (client) => {
      const { rows: [row] } = await client.query<NoteRow>(`
        SELECT * FROM second_brain_notes WHERE subject_key = $1 AND id = $2 FOR UPDATE
      `, [subjectKey, id]);
      if (!row || (openOnly && row.status !== 'open')) return null;
      if (expectedEditedAt !== undefined && row.updated_at.toISOString() !== expectedEditedAt) throw new SecondBrainConflictError();
      const before = this.#decode(subjectKey, row);
      const { payload, status = row.status, contentChanged = true } = change(before);
      if (status === row.status && JSON.stringify(payload) === JSON.stringify(before)) return this.#note(subjectKey, row);
      const { rows: [updated] } = await client.query<NoteRow>(`
        UPDATE second_brain_notes SET sealed_note = $3, search_keys = $4, status = $5,
          updated_at = CASE WHEN $6::boolean THEN greatest(date_trunc('milliseconds', statement_timestamp()),
            date_trunc('milliseconds', updated_at) + interval '1 millisecond') ELSE updated_at END
        WHERE subject_key = $1 AND id = $2 RETURNING *
      `, [subjectKey, id, this.#seal(subjectKey, id, row.operation_key, payload), this.#index(subjectKey, payload), status, contentChanged]);
      if (!updated) throw new Error('Second brain note update could not be resolved');
      return this.#note(subjectKey, updated);
    });
  }

  async #write<T>(subjectKey: string, receivedAt: string | undefined, action: (client: PoolClient) => Promise<T>): Promise<T> {
    if (!subjectKey) throw new Error('A second brain note requires an authenticated owner');
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      // Share the same owner lock as /delete-my-data so queued historical notes cannot reappear.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [subjectKey]);
      if (receivedAt) {
        const erased = await client.query(`
          SELECT 1 FROM telegram_erased_subjects WHERE subject_key = $1 AND erased_at >= $2
        `, [subjectKey, receivedAt]);
        if (erased.rowCount) throw new Error('The second brain request predates account data erasure');
      }
      const result = await action(client);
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

export async function deleteSecondBrainData(transaction: Pick<PoolClient, 'query'>, subjectKey: string): Promise<void> {
  await transaction.query('DELETE FROM second_brain_notes WHERE subject_key = $1', [subjectKey]);
  await transaction.query('DELETE FROM second_brain_preferences WHERE subject_key = $1', [subjectKey]);
}
