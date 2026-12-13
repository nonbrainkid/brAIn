import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import type { Entry, MemorySearch } from './agent-contracts.js';
import type { ChannelEvent } from './channels.js';
import type { RestoredNoteReceipt } from './privacy-restore.js';

export const noteStyles = ['verbatim', 'clean', 'polished'] as const;
export type NoteStyle = typeof noteStyles[number];
export const defaultNoteStyle: NoteStyle = 'clean';
export const maxNoteLength = 6000;
export const maxNoteTags = 4;
export const maxNoteTagLength = 40;
export const maxNoteFolderLength = 60;
export const maxExportNotes = 10;

const noteStyle = z.enum(noteStyles);
const noteId = z.uuid();
const noteTitle = z.string().trim().min(1).max(180);
const noteText = z.string().min(1).max(maxNoteLength).refine((value) => value.trim().length > 0);
// Letters and digits, single spaces or hyphens between them. Tags and folders share the rule.
const noteLabel = /^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}]|[ -](?=[\p{L}\p{N}]))*$/u;
const noteTag = z.string().trim().min(1).max(maxNoteTagLength).regex(noteLabel);
export const noteTagsSchema = z.array(noteTag).max(maxNoteTags);
/**
 * One folder per note. Like the tags it lives only inside the sealed payload: the database never holds a folder name, and a
 * folder exists while at least one note is in it (docs/BRAIN_VIEW.md).
 */
export const noteFolderSchema = z.string().trim().min(1).max(maxNoteFolderLength).regex(noteLabel);
export const noteDraftSchema = z.strictObject({
  title: noteTitle,
  source: noteText,
  body: noteText,
  tags: noteTagsSchema.optional(),
  folder: noteFolderSchema.optional(),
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
const captureKey = z.string().regex(/^[a-f0-9]{64}$/u);
// The Telegram file_id of a photo note lives only inside the sealed payload. Image bytes are never stored.
const photoFileId = z.string().min(1).max(256);
const payloadSchema = noteDraftSchema.extend({
  document: attachedDocument.optional(), correctedSource: noteText.optional(), captureSourceKey: captureKey.optional(),
  photoFileId: photoFileId.optional(),
});
type NotePayload = z.infer<typeof payloadSchema>;
type NoteStatus = 'open' | 'cancelled';
export type SecondBrainNote = NoteDraft & {
  id: string; status: NoteStatus; receivedAt: string; lastEditedAt: string;
  documentId?: string; documentBinding?: string; publishedBodyHash?: string; url?: string;
  correctedSource?: string;
  /** True for a note captured from a photo. The file_id itself is never part of the note object. */
  photo?: true;
};
export type NoteExportSnapshot = {
  notes: SecondBrainNote[];
  links: { from: string; to: string }[];
};

export function noteExportVersion(snapshot: NoteExportSnapshot): string {
  const notes = snapshot.notes.map(({ id, lastEditedAt }) => `${id}:${lastEditedAt}`).sort();
  const links = snapshot.links.map(({ from, to }) => `${from}:${to}`).sort();
  return JSON.stringify([notes, links]);
}

type LinkedNote = Pick<SecondBrainNote, 'id' | 'title'>;
export type SecondBrainNoteLinks = {
  related: { note: LinkedNote; tags: string[] }[];
  outgoing: LinkedNote[];
  incoming: LinkedNote[];
  truncated: boolean;
};
export type NoteChanges = Partial<Pick<SecondBrainNote, 'title' | 'body' | 'mode' | 'status'>>;
type NoteRewrite = Pick<NoteDraft, 'mode' | 'body'>;

export function noteBodyHash(text: string): string {
  return createHash('sha256').update(text.replaceAll('\r\n', '\n').trimEnd(), 'utf8').digest('hex');
}

export function currentNoteDocumentUrl(note: SecondBrainNote): string | undefined {
  if (note.url && (note.correctedSource === undefined || note.publishedBodyHash === noteBodyHash(note.body))) return note.url;
}

function editPayload(before: NotePayload, changes: Omit<NoteChanges, 'status'>): NotePayload {
  const mode = changes.mode ?? before.mode;
  const body = changes.mode === 'verbatim' ? before.correctedSource ?? before.source : changes.body ?? before.body;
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

export class SecondBrainForgottenError extends Error {
  constructor() {
    super('Second brain note was forgotten');
    this.name = 'SecondBrainForgottenError';
  }
}

export type NoteCommand =
  | { kind: 'capture'; text: string; mode?: NoteStyle }
  | { kind: 'correct'; id: string; text: string }
  | { kind: 'recall'; query: string }
  | { kind: 'style'; mode?: NoteStyle }
  | { kind: 'show'; id: string; original: boolean }
  | { kind: 'invalid'; usage: string };

export function parseNoteCommand(text: string): NoteCommand | null {
  const match = /^\/(note-style|note-show|note-original|note-correct|notes|note)(?:@[\w_]+)?(?:\r\n|\s|$)/iu.exec(text.trimStart());
  if (!match) return null;
  const command = match[1]!.toLowerCase();
  const argument = text.trimStart().slice(match[0].length);
  if (command === 'note-style') {
    const value = argument.trim().toLowerCase();
    if (!value) return { kind: 'style' };
    const mode = noteStyle.safeParse(value);
    return mode.success ? { kind: 'style', mode: mode.data }
      : { kind: 'invalid', usage: '/note_style verbatim | clean | polished' };
  }
  if (command === 'notes') {
    const query = argument.trim();
    return query.length <= 180 ? { kind: 'recall', query } : { kind: 'invalid', usage: '/notes [keywords]' };
  }
  if (command === 'note-show' || command === 'note-original') {
    const id = noteId.safeParse(argument.trim());
    return id.success ? { kind: 'show', id: id.data, original: command === 'note-original' }
      : { kind: 'invalid', usage: '/' + command.replaceAll('-', '_') + ' <note ID>' };
  }
  if (command === 'note-correct') {
    const correction = /^\s*(\S+)(?:\r\n|\s)([\s\S]+)$/u.exec(argument);
    const id = noteId.safeParse(correction?.[1]);
    const body = noteText.safeParse(correction?.[2]);
    return id.success && body.success ? { kind: 'correct', id: id.data, text: body.data }
      : { kind: 'invalid', usage: '/note_correct <ID заметки> <обновлённый текст>' };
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
  id: string; subject_key: string; operation_key: string; sealed_note: Buffer; status: NoteStatus; received_at: Date; updated_at: Date;
};

type ForgetConfirmationRow = { note_id: string; version_key: string; expires_at: Date };
type NoteTransaction = Pick<PoolClient, 'query'>;
type ForgetOptions = {
  verifyJob(client: NoteTransaction): Promise<void>;
  scrub(client: NoteTransaction, note: SecondBrainNote, matchesOperation: (operationId: string) => boolean): Promise<string[]>;
};

function versionKey(row: NoteRow): string {
  // Document attachments re-seal the row without changing its text revision.
  return createHash('sha256').update(row.status).update(row.updated_at.toISOString()).update(row.sealed_note).digest('hex');
}

const noteWords = /[\p{L}\p{M}\p{N}]+/gu;
const normalizeNoteText = (value: string) => value.normalize('NFKC').toLowerCase().replaceAll('ё', 'е');
const words = (value: string) => normalizeNoteText(value).match(noteWords) ?? [];
const linkedNoteLimit = 5;
const relatedCandidateLimit = 200;

export function groundedNoteTags(value: unknown, source: string): string[] {
  if (!Array.isArray(value)) return [];
  const authored = ` ${words(source).join(' ')} `;
  const grounded = new Map<string, string>();
  for (const item of value.slice(0, maxNoteTags)) {
    const tag = noteTag.safeParse(item);
    if (!tag.success) continue;
    const phrase = words(tag.data).join(' ');
    if (authored.includes(` ${phrase} `) && !grounded.has(phrase)) grounded.set(phrase, tag.data);
  }
  return [...grounded.values()];
}

/** The comparison key of a tag or folder name: «Учёба», «учеба» and «УЧЁБА» are one label. */
export function noteLabelKey(value: string): string {
  return normalizeNoteText(value).trim();
}

/** A typed folder name with its spaces collapsed, or null when it breaks the folder rules. */
export function parseNoteFolder(value: string): string | null {
  const folder = noteFolderSchema.safeParse(value.replace(/\s+/gu, ' '));
  return folder.success ? folder.data : null;
}

/**
 * The folder a model picked for a new note, only when it is one of the owner's existing folders (in the owner's spelling).
 * Anything else, including a folder the model made up, is dropped: users create folders themselves.
 */
export function groundedNoteFolder(value: unknown, folders: readonly string[]): string | undefined {
  if (typeof value !== 'string' || value.length > maxNoteFolderLength * 2) return undefined;
  const key = noteLabelKey(value);
  if (!key) return undefined;
  return folders.find((folder) => noteLabelKey(folder) === key && noteFolderSchema.safeParse(folder).success);
}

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

const questionWords = new Set([
  'about', 'could', 'find', 'from', 'have', 'know', 'many', 'much', 'note', 'notes', 'please', 'show', 'tell', 'that',
  'their', 'these', 'this', 'those', 'want', 'were', 'what', 'when', 'where', 'which', 'with', 'would', 'your',
  'было', 'вроде', 'где', 'зачем', 'когда', 'какая', 'какие', 'какой', 'который', 'можно', 'найди', 'найти', 'покажи',
  'помнишь', 'почему', 'про', 'расскажи', 'скажи', 'сколько', 'только', 'сейчас', 'чтобы', 'запись', 'заметка', 'заметки',
  'маған', 'жазба', 'қандай', 'қанша', 'қалай', 'қайда', 'қайсы', 'қашан', 'неге', 'үшін', 'туралы', 'айтшы', 'көрсет',
]);

function* originalAnchors(value: string): Generator<{ key: string; index: number; code: boolean }> {
  for (const span of value.matchAll(/[\p{L}\p{M}\p{N}]+(?:[\p{Pd}/][\p{L}\p{M}\p{N}]+)*/gu)) {
    const key = normalizeNoteText(span[0]).replace(/\p{Pd}/gu, '-');
    if (/\p{L}/u.test(key) && /\p{N}/u.test(key)) {
      // A code is one anchor. Searching for PCM-42 should not expose a capture for PCM-43.
      yield { key, index: span.index, code: true };
      continue;
    }
    for (const word of span[0].matchAll(noteWords)) {
      const normalized = normalizeNoteText(word[0]);
      if (normalized.length >= 4 && /\p{L}/u.test(normalized) && !questionWords.has(normalized)) {
        yield { key: normalized, index: span.index + word.index, code: false };
      }
    }
  }
}

function originalEvidence(note: SecondBrainNote, query: string): string | undefined {
  if (note.correctedSource !== undefined || !query) return;
  const requested = Array.from(originalAnchors(query), ({ key }) => key);
  if (!requested.length) return;
  const visible = new Set(Array.from(originalAnchors([note.title, note.body, ...(note.tags ?? [])].join('\n')), ({ key }) => key));
  const wanted = new Set(requested.filter((key) => !visible.has(key)));
  if (!wanted.size) return;
  let anchor: number | undefined;
  for (const { key, index, code } of originalAnchors(note.source)) {
    if (!wanted.has(key)) continue;
    anchor ??= index;
    if (code) {
      anchor = index;
      break;
    }
  }
  if (anchor === undefined) return;
  const start = Math.max(0, anchor - 180);
  const excerpt = boundNoteText(note.source.slice(start).replace(/^[\uDC00-\uDFFF]/u, ''), 498);
  return (start ? '…' : '') + excerpt + (start + excerpt.length < note.source.length ? '…' : '');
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
  const url = currentNoteDocumentUrl(note);
  const originalExcerpt = originalEvidence(note, query);
  return { id: note.id, kind: 'note', title: note.title, scheduledAt: null, body, status: note.status,
    lastEditedAt: note.lastEditedAt, ...(originalExcerpt ? { originalExcerpt } : {}), ...(url ? { url } : {}) };
}

/** Ranks one owner's open notes by meaning. Returns note IDs, best first. May throw when the provider is unavailable. */
export interface SemanticRanker {
  rank(subjectKey: string, query: string, scope: { start?: string; end?: string }): Promise<string[]>;
}

export type EmbeddingBacklogItem = { subjectKey: string; id: string; version: string; title: string; text: string };

const reciprocalRankConstant = 60;
const maxEmbeddedText = 5000;

export class SecondBrain {
  readonly #contentKey: Buffer;
  readonly #lookupKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer, private readonly semantic?: SemanticRanker) {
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
    `, [subjectKey, this.#operationKey(subjectKey, operationId)]);
    return row ? this.#note(subjectKey, row) : null;
  }

  async save(subjectKey: string, event: ChannelEvent, draft: NoteDraft): Promise<SecondBrainNote> {
    if (event.provenance !== 'direct') throw new Error('A note requires a direct request');
    return this.create(subjectKey, secondBrainEventOperation(event), draft, event.receivedAt);
  }

  async create(subjectKey: string, operationId: string, draft: NoteDraft, receivedAt?: string,
    captureSourceKey?: string, photo?: string): Promise<SecondBrainNote> {
    const authored = noteDraftSchema.parse(draft);
    const sourceKey = captureKey.optional().parse(captureSourceKey);
    const fileId = photoFileId.optional().parse(photo);
    const payload: NotePayload = { ...authored, ...(sourceKey ? { captureSourceKey: sourceKey } : {}),
      ...(fileId ? { photoFileId: fileId } : {}) };
    if (payload.mode === 'verbatim' && payload.body !== payload.source) throw new Error('Invalid verbatim note');
    const timestamp = z.iso.datetime({ offset: true }).parse(receivedAt ?? payload.receivedAt ?? new Date().toISOString());
    const operation = this.#operationKey(subjectKey, operationId);
    return this.#write(subjectKey, timestamp, async (client) => {
      if (await this.#isForgotten(client, subjectKey, operation, sourceKey, timestamp)) throw new SecondBrainForgottenError();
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

  /** Ids that start with a short id from a tapped command, among this requester's own records only. At most `limit`. */
  async idsByPrefix(subjectKey: string, prefix: string, limit = 7): Promise<string[]> {
    if (!/^[0-9a-f]{8,12}$/u.test(prefix)) return [];
    const { rows } = await this.pool.query<{ id: string }>(`
      SELECT id FROM second_brain_notes
      WHERE subject_key = $1 AND status = 'open' AND replace(id::text, '-', '') LIKE $2
      ORDER BY received_at DESC, id LIMIT $3
    `, [subjectKey, `${prefix}%`, limit]);
    return rows.map((row) => row.id);
  }

  async get(subjectKey: string, id: string): Promise<SecondBrainNote | null> {
    if (!noteId.safeParse(id).success) return null;
    const { rows: [row] } = await this.pool.query<NoteRow>(`
      SELECT * FROM second_brain_notes WHERE subject_key = $1 AND id = $2
    `, [subjectKey, id]);
    return row ? this.#note(subjectKey, row) : null;
  }

  /** The Telegram file_id kept with an open photo note, for re-sending it to its owner. Null for any other note. */
  async photoFileId(subjectKey: string, id: string): Promise<string | null> {
    if (!noteId.safeParse(id).success) return null;
    const { rows: [row] } = await this.pool.query<NoteRow>(`
      SELECT * FROM second_brain_notes WHERE subject_key = $1 AND id = $2 AND status = 'open'
    `, [subjectKey, id]);
    return row ? this.#decode(subjectKey, row).photoFileId ?? null : null;
  }

  async exportNotes(subjectKey: string, ids: readonly string[]): Promise<NoteExportSnapshot | null> {
    if (!subjectKey || ids.length < 1 || ids.length > maxExportNotes || ids.some((id) => !noteId.safeParse(id).success)) return null;
    const selected = ids.map((id) => id.toLowerCase());
    if (new Set(selected).size !== selected.length) return null;

    return this.#write(subjectKey, undefined, async (client) => {
      const { rows: notes } = await client.query<NoteRow>(`
        SELECT * FROM second_brain_notes
        WHERE subject_key = $1 AND id = ANY($2::uuid[]) AND status = 'open'
        ORDER BY id
      `, [subjectKey, selected]);
      if (notes.length !== selected.length) return null;

      const { rows: links } = await client.query<NoteExportSnapshot['links'][number]>(`
        SELECT from_note_id AS "from", to_note_id AS "to"
        FROM second_brain_note_links
        WHERE subject_key = $1 AND from_note_id = ANY($2::uuid[]) AND to_note_id = ANY($2::uuid[])
        ORDER BY from_note_id, to_note_id
      `, [subjectKey, selected]);
      return { notes: notes.map((row) => this.#note(subjectKey, row)), links };
    });
  }

  /**
   * One owner's newest open notes (at most `limit`, 1–1000) and the explicit links between them, read in one owner
   * transaction. `truncated` says the owner has more open notes than were returned. The brain view builds on this.
   */
  async brainNotes(subjectKey: string, limit: number): Promise<NoteExportSnapshot & { truncated: boolean }> {
    const size = z.number().int().min(1).max(1000).parse(limit);
    return this.#write(subjectKey, undefined, async (client) => {
      const { rows } = await client.query<NoteRow>(`
        SELECT * FROM second_brain_notes WHERE subject_key = $1 AND status = 'open'
        ORDER BY received_at DESC, id DESC LIMIT $2
      `, [subjectKey, size + 1]);
      const selected = rows.slice(0, size);
      const ids = selected.map((row) => row.id);
      const { rows: links } = ids.length ? await client.query<NoteExportSnapshot['links'][number]>(`
        SELECT from_note_id AS "from", to_note_id AS "to"
        FROM second_brain_note_links
        WHERE subject_key = $1 AND from_note_id = ANY($2::uuid[]) AND to_note_id = ANY($2::uuid[])
        ORDER BY from_note_id, to_note_id
      `, [subjectKey, ids]) : { rows: [] };
      return { notes: selected.map((row) => this.#note(subjectKey, row)), links, truncated: rows.length > size };
    });
  }

  async linkedNotes(subjectKey: string, id: string): Promise<SecondBrainNoteLinks | null> {
    if (!noteId.safeParse(id).success) return null;
    return this.#write(subjectKey, undefined, async (client) => {
      const { rows: [anchor] } = await client.query<NoteRow>(`
        SELECT * FROM second_brain_notes WHERE subject_key = $1 AND id = $2 AND status = 'open'
      `, [subjectKey, id]);
      if (!anchor) return null;

      const { rows: outgoing } = await client.query<NoteRow>(`
        SELECT note.* FROM second_brain_note_links AS link
        JOIN second_brain_notes AS note ON note.subject_key = link.subject_key AND note.id = link.to_note_id
        WHERE link.subject_key = $1 AND link.from_note_id = $2 AND note.status = 'open'
        ORDER BY note.received_at DESC, note.id DESC LIMIT $3
      `, [subjectKey, id, linkedNoteLimit + 1]);
      const { rows: incoming } = await client.query<NoteRow>(`
        SELECT note.* FROM second_brain_note_links AS link
        JOIN second_brain_notes AS note ON note.subject_key = link.subject_key AND note.id = link.from_note_id
        WHERE link.subject_key = $1 AND link.to_note_id = $2 AND note.status = 'open'
        ORDER BY note.received_at DESC, note.id DESC LIMIT $3
      `, [subjectKey, id, linkedNoteLimit + 1]);

      const { tags = [] } = this.#decode(subjectKey, anchor);
      const tagsByKey = new Map(tags.map((tag) => [normalizeNoteText(tag), tag]));
      const keys = this.#searchDigests(subjectKey, tags.flatMap(terms));
      const { rows: candidates } = keys.length ? await client.query<NoteRow>(`
        SELECT note.* FROM second_brain_notes AS note
        WHERE note.subject_key = $1 AND note.id <> $2 AND note.status = 'open' AND note.search_keys && $3::text[]
          AND NOT EXISTS (SELECT 1 FROM second_brain_note_links AS link WHERE link.subject_key = $1
            AND link.from_note_id = $2 AND link.to_note_id = note.id)
          AND NOT EXISTS (SELECT 1 FROM second_brain_note_links AS link WHERE link.subject_key = $1
            AND link.to_note_id = $2 AND link.from_note_id = note.id)
        ORDER BY note.received_at DESC, note.id DESC LIMIT $4
      `, [subjectKey, id, keys, relatedCandidateLimit + 1]) : { rows: [] };
      const related = candidates.slice(0, relatedCandidateLimit).flatMap((row) => {
        const decoded = this.#decode(subjectKey, row);
        const available = new Set((decoded.tags ?? []).map(normalizeNoteText));
        const shared = [...tagsByKey].flatMap(([key, tag]) => available.has(key) ? [tag] : []);
        return shared.length ? [{ note: { id: row.id, title: decoded.title }, tags: shared }] : [];
      });
      related.sort((first, second) => second.tags.length - first.tags.length);

      const summaries = (rows: NoteRow[]): LinkedNote[] => rows.slice(0, linkedNoteLimit)
        .map((row) => ({ id: row.id, title: this.#decode(subjectKey, row).title }));
      return { related: related.slice(0, linkedNoteLimit), outgoing: summaries(outgoing), incoming: summaries(incoming),
        truncated: candidates.length > relatedCandidateLimit
          || [related, outgoing, incoming].some((items) => items.length > linkedNoteLimit) };
    });
  }

  async setNoteLink(subjectKey: string, fromId: string, toId: string, link: boolean, receivedAt: string,
    verifyJob: (client: NoteTransaction) => Promise<void>): Promise<'linked' | 'unlinked' | 'unavailable'> {
    if (!noteId.safeParse(fromId).success || !noteId.safeParse(toId).success || fromId.toLowerCase() === toId.toLowerCase()) {
      return 'unavailable';
    }
    const timestamp = z.iso.datetime({ offset: true }).parse(receivedAt);
    return this.#write(subjectKey, timestamp, async (client) => {
      const activeNotes = await client.query(`
        SELECT id FROM second_brain_notes WHERE subject_key = $1 AND id IN ($2, $3) AND status = 'open'
      `, [subjectKey, fromId, toId]);
      if (activeNotes.rowCount !== 2) return 'unavailable';

      await verifyJob(client);
      if (link) {
        await client.query(`
          INSERT INTO second_brain_note_links (subject_key, from_note_id, to_note_id)
          VALUES ($1, $2, $3) ON CONFLICT DO NOTHING
        `, [subjectKey, fromId, toId]);
        return 'linked';
      }
      await client.query(`
        DELETE FROM second_brain_note_links WHERE subject_key = $1 AND from_note_id = $2 AND to_note_id = $3
      `, [subjectKey, fromId, toId]);
      return 'unlinked';
    });
  }

  async beginForget(subjectKey: string, id: string): Promise<{ token: string; title: string } | null> {
    if (!noteId.safeParse(id).success) return null;
    return this.#write(subjectKey, undefined, async (client) => {
      const { rows: [row] } = await client.query<NoteRow>(`
        SELECT * FROM second_brain_notes WHERE subject_key = $1 AND id = $2 FOR UPDATE
      `, [subjectKey, id]);
      if (!row) return null;
      const token = randomUUID();
      const { title } = this.#decode(subjectKey, row);
      await client.query(`
        INSERT INTO second_brain_forget_confirmations (subject_key, note_id, confirmation_key, version_key, expires_at)
        VALUES ($1, $2, $3, $4, statement_timestamp() + interval '10 minutes')
        ON CONFLICT (subject_key, note_id) DO UPDATE SET confirmation_key = EXCLUDED.confirmation_key,
          version_key = EXCLUDED.version_key, expires_at = EXCLUDED.expires_at
      `, [subjectKey, id, this.#confirmationKey(subjectKey, token), versionKey(row)]);
      return { token, title };
    });
  }

  async confirmForget(subjectKey: string, token: string, { verifyJob, scrub }: ForgetOptions):
    Promise<'forgotten' | 'changed' | 'unavailable'> {
    if (!noteId.safeParse(token).success) return 'unavailable';
    const confirmationKey = this.#confirmationKey(subjectKey, token);
    return this.#write(subjectKey, undefined, async (client) => {
      await verifyJob(client);
      const receipt = await client.query(`
        SELECT 1 FROM second_brain_forgotten_notes
        WHERE subject_key = $1 AND confirmation_key = $2 AND confirmation_expires_at > statement_timestamp()
      `, [subjectKey, confirmationKey]);
      if (receipt.rowCount) return 'forgotten';

      const { rows: [confirmation] } = await client.query<ForgetConfirmationRow>(`
        DELETE FROM second_brain_forget_confirmations
        WHERE subject_key = $1 AND confirmation_key = $2 AND expires_at > statement_timestamp()
        RETURNING note_id, version_key, expires_at
      `, [subjectKey, confirmationKey]);
      if (!confirmation) return 'unavailable';
      const { rows: [row] } = await client.query<NoteRow>(`
        SELECT * FROM second_brain_notes WHERE subject_key = $1 AND id = $2 FOR UPDATE
      `, [subjectKey, confirmation.note_id]);
      if (!row) return 'unavailable';
      if (versionKey(row) !== confirmation.version_key) return 'changed';

      const payload = this.#decode(subjectKey, row);
      const captureSources = await scrub(client, this.#note(subjectKey, row, payload),
        (operationId) => this.#operationKey(subjectKey, operationId) === row.operation_key);
      const knownSources = new Set(captureSources.map((source) => captureKey.parse(source)));
      if (payload.captureSourceKey) knownSources.add(payload.captureSourceKey);
      await client.query(`
        INSERT INTO second_brain_forgotten_notes (subject_key, note_id, operation_key, captured_at, capture_source_keys,
          confirmation_key, confirmation_expires_at)
        SELECT subject_key, id, operation_key, received_at, $3, $4, $5 FROM second_brain_notes
        WHERE subject_key = $1 AND id = $2
      `, [subjectKey, row.id, [...knownSources], confirmationKey, confirmation.expires_at]);
      await client.query('DELETE FROM second_brain_notes WHERE subject_key = $1 AND id = $2', [subjectKey, row.id]);
      return 'forgotten';
    });
  }

  async forgottenCapture(subjectKey: string, sourceKey: string, receivedAt: string): Promise<boolean> {
    return this.#isForgotten(this.pool, subjectKey, undefined, captureKey.parse(sourceKey),
      z.iso.datetime({ offset: true }).parse(receivedAt));
  }

  /** Reapply an authenticated receipt inside the offline restore transaction. */
  async restoreForgottenNote(client: Pick<PoolClient, 'query'>, receipt: RestoredNoteReceipt,
    scrub: (note: SecondBrainNote | null, matchesOperation: (operationId: string) => boolean) => Promise<string[]>): Promise<boolean> {
    const { subjectKey, noteId: id, operationKey, capturedAt, sourceKeys, confirmationKey, confirmationExpiresAt } = receipt;
    const { rows: [row] } = await client.query<NoteRow & { same_capture: boolean }>(`
      SELECT *, received_at = $3::timestamptz AS same_capture FROM second_brain_notes
      WHERE subject_key = $1 AND id = $2 FOR UPDATE
    `, [subjectKey, id, capturedAt]);
    if (row && (row.operation_key !== operationKey || !row.same_capture)) throw new SecondBrainConflictError();
    const additionalSources = await scrub(row ? this.#note(subjectKey, row) : null,
      (operationId) => this.#operationKey(subjectKey, operationId) === operationKey);
    const keys = [...new Set([...sourceKeys, ...additionalSources.map((source) => captureKey.parse(source))])];
    const stored = await client.query(`
      INSERT INTO second_brain_forgotten_notes (subject_key, note_id, operation_key, captured_at, capture_source_keys,
        confirmation_key, confirmation_expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (subject_key, note_id) DO UPDATE SET capture_source_keys = ARRAY(
        SELECT DISTINCT unnest(second_brain_forgotten_notes.capture_source_keys || EXCLUDED.capture_source_keys)
      ) WHERE second_brain_forgotten_notes.operation_key = EXCLUDED.operation_key
        AND second_brain_forgotten_notes.captured_at = EXCLUDED.captured_at
        AND second_brain_forgotten_notes.confirmation_key = EXCLUDED.confirmation_key
        AND second_brain_forgotten_notes.confirmation_expires_at = EXCLUDED.confirmation_expires_at
    `, [subjectKey, id, operationKey, capturedAt, keys, confirmationKey, confirmationExpiresAt]);
    if (stored.rowCount !== 1) throw new SecondBrainConflictError();
    if (!row) return false;
    await client.query('DELETE FROM second_brain_notes WHERE subject_key = $1 AND id = $2', [subjectKey, id]);
    return true;
  }

  async purgeForgetConfirmations(): Promise<void> {
    await this.pool.query('DELETE FROM second_brain_forget_confirmations WHERE expires_at <= statement_timestamp()');
  }

  /** Daily embedding counters are only a cost cap and only today's row matters: older rows are dropped after ~35 days. */
  async purgeEmbeddingBudget(): Promise<void> {
    await this.pool.query("DELETE FROM second_brain_embedding_budget WHERE day < (statement_timestamp() AT TIME ZONE 'UTC')::date - 35");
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

  async correct(subjectKey: string, id: string, text: string, expectedEditedAt: string): Promise<SecondBrainNote | null> {
    const correctedSource = noteText.parse(text);
    const expected = z.iso.datetime().parse(expectedEditedAt);
    return this.#update(subjectKey, id, (before) => ({
      payload: editPayload({ ...before, correctedSource }, { mode: 'verbatim' }),
    }), expected, true);
  }

  async setTags(subjectKey: string, id: string, tags: string[], expectedEditedAt: string): Promise<SecondBrainNote | null> {
    const checked = noteTagsSchema.parse(tags);
    const expected = z.iso.datetime().parse(expectedEditedAt);
    return this.#update(subjectKey, id, (before) => ({ payload: { ...before, tags: checked } }), expected, true);
  }

  /**
   * Puts an open note into a folder, or takes it out of any folder (null). Owner-scoped like every edit, and with
   * `expectedEditedAt` it refuses a note edited since (SecondBrainConflictError). A folder is filing, not content: the text
   * revision (lastEditedAt), the search index, the semantic vector and the Docs, Notion and export copies stay as they are.
   */
  async setFolder(subjectKey: string, id: string, folder: string | null, expectedEditedAt?: string): Promise<SecondBrainNote | null> {
    const checked = folder === null ? undefined : noteFolderSchema.parse(folder);
    const expected = expectedEditedAt === undefined ? undefined : z.iso.datetime().parse(expectedEditedAt);
    return this.#update(subjectKey, id, (before) => {
      if (before.folder === checked) return { payload: before, contentChanged: false };
      const { folder: _previous, ...rest } = before;
      return { payload: checked === undefined ? rest : { ...rest, folder: checked }, contentChanged: false };
    }, expected, true);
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
    const keyword = rows.map((row) => this.#note(subjectKey, row));
    if (!this.semantic || !requested) return keyword;
    return this.#fuse(subjectKey, requested, { start, end }, keyword, limit);
  }

  /** Reciprocal rank fusion of the keyword order with the semantic order. Any semantic failure keeps keyword results. */
  async #fuse(subjectKey: string, query: string, scope: { start?: string | undefined; end?: string | undefined },
    keyword: SecondBrainNote[], limit: number): Promise<SecondBrainNote[]> {
    let ids: string[];
    try {
      ids = await this.semantic!.rank(subjectKey, query, { ...(scope.start ? { start: scope.start } : {}),
        ...(scope.end ? { end: scope.end } : {}) });
    } catch {
      return keyword;
    }
    ids = ids.filter((id) => noteId.safeParse(id).success);
    if (!ids.length) return keyword;
    const known = new Map(keyword.map((note) => [note.id, note]));
    const missing = ids.filter((id) => !known.has(id));
    if (missing.length) {
      const { rows } = await this.pool.query<NoteRow>(`
        SELECT * FROM second_brain_notes
        WHERE subject_key = $1 AND status = 'open' AND id = ANY($2::uuid[])
          AND ($3::timestamptz IS NULL OR received_at >= $3) AND ($4::timestamptz IS NULL OR received_at < $4)
      `, [subjectKey, missing, scope.start ?? null, scope.end ?? null]);
      for (const row of rows) known.set(row.id, this.#note(subjectKey, row));
    }
    const score = new Map<string, number>();
    const add = (list: string[]) => list.forEach((id, index) => {
      if (known.has(id)) score.set(id, (score.get(id) ?? 0) + 1 / (reciprocalRankConstant + index + 1));
    });
    add(keyword.map(({ id }) => id));
    add(ids);
    const keywordIds = new Set(keyword.map(({ id }) => id));
    return [...score].sort(([a, first], [b, second]) => second - first || Number(keywordIds.has(b)) - Number(keywordIds.has(a))
      || known.get(b)!.receivedAt.localeCompare(known.get(a)!.receivedAt))
      .slice(0, limit).map(([id]) => known.get(id)!);
  }

  /**
   * Open notes whose stored vector is missing, made by another model or size, or describes an older version of the note.
   * Newest first, so a backfill reaches recent notes before old ones. Skips owners over their daily budget.
   */
  async embeddingBacklog(model: string, dimensions: number, limit: number, dayBudget: number,
    skip: (subjectKey: string, id: string, version: string) => boolean = () => false): Promise<EmbeddingBacklogItem[]> {
    const { rows } = await this.pool.query<NoteRow & { version: string }>(`
      SELECT note.*, note.updated_at::text AS version FROM second_brain_notes AS note
      LEFT JOIN second_brain_note_vectors AS vector ON vector.subject_key = note.subject_key AND vector.note_id = note.id
      WHERE note.status = 'open'
        AND (vector.note_id IS NULL OR vector.model <> $1 OR vector.dimensions <> $2 OR vector.content_version <> note.updated_at)
        AND NOT EXISTS (SELECT 1 FROM second_brain_embedding_budget AS budget WHERE budget.subject_key = note.subject_key
          AND budget.day = (statement_timestamp() AT TIME ZONE 'UTC')::date AND budget.texts >= $4)
      ORDER BY note.updated_at DESC, note.id LIMIT $3
    `, [model, dimensions, limit * 3, dayBudget]);
    const items: EmbeddingBacklogItem[] = [];
    for (const row of rows) {
      if (items.length >= limit) break;
      if (skip(row.subject_key, row.id, row.version)) continue;
      const payload = this.#decode(row.subject_key, row);
      const parts = [payload.title, ...(payload.tags ?? []), payload.body];
      if (payload.correctedSource === undefined && payload.source !== payload.body) parts.push(payload.source);
      items.push({ subjectKey: row.subject_key, id: row.id, version: row.version, title: payload.title,
        text: boundNoteText(parts.join('\n'), maxEmbeddedText) });
    }
    return items;
  }

  #digest(parts: string[]): string {
    return createHmac('sha256', this.#lookupKey).update(JSON.stringify(parts)).digest('base64url');
  }

  #operationKey(subjectKey: string, operationId: string): string {
    return this.#digest([subjectKey, 'operation', operationId]);
  }

  #confirmationKey(subjectKey: string, token: string): string {
    return this.#digest([subjectKey, 'forget-confirmation', token]);
  }

  async #isForgotten(client: NoteTransaction, subjectKey: string, operation: string | undefined,
    sourceKey: string | undefined, receivedAt: string): Promise<boolean> {
    const result = await client.query(`
      SELECT 1 FROM second_brain_forgotten_notes WHERE subject_key = $1 AND (
        operation_key = $2 OR ($3::text IS NOT NULL AND (
          capture_source_keys @> ARRAY[$3::text] OR (cardinality(capture_source_keys) = 0 AND captured_at = $4)
        ))
      ) LIMIT 1
    `, [subjectKey, operation ?? null, sourceKey ?? null, receivedAt]);
    return result.rowCount === 1;
  }

  #searchDigests(subjectKey: string, words: string[]): string[] {
    return [...new Set(words)].map((word) => this.#digest([subjectKey, 'search', word]));
  }

  #index(subjectKey: string, payload: NotePayload): string[] {
    const content = [payload.title, payload.body, ...(payload.tags ?? [])];
    if (payload.correctedSource === undefined) content.push(payload.source);
    return this.#searchDigests(subjectKey, terms(content.join('\n')).flatMap(variants));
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

  #note(subjectKey: string, row: NoteRow, decoded = this.#decode(subjectKey, row)): SecondBrainNote {
    const { document, captureSourceKey: _captureSourceKey, photoFileId: fileId, ...payload } = decoded;
    return { ...payload, ...(fileId ? { photo: true as const } : {}), id: row.id, status: row.status, receivedAt: row.received_at.toISOString(),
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
      // Share the same owner lock as /delete_my_data so queued historical notes cannot reappear.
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
  await transaction.query('DELETE FROM second_brain_forgotten_notes WHERE subject_key = $1', [subjectKey]);
  // Deleting each note also removes its pending confirmation and links in both directions.
  await transaction.query('DELETE FROM second_brain_notes WHERE subject_key = $1', [subjectKey]);
  await transaction.query('DELETE FROM second_brain_preferences WHERE subject_key = $1', [subjectKey]);
}
