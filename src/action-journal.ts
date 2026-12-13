import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Entry, EntryChanges, EntryInput } from './agent-contracts.js';
import type { ChannelEvent } from './channels.js';
import type { GoogleSeriesSplitPlan } from './google-api.js';

export type Mutation = { kind: 'create'; input: EntryInput; peopleFrom?: number[]; peopleLabels?: string[] }
  | { kind: 'change'; before: Entry; changes: EntryChanges; split?: GoogleSeriesSplitPlan; occurrenceFingerprint?: string };

export type SeriesSplitProgress = { phase: 'trimming' }
  | { phase: 'trimmed' | 'creating' | 'creation-rejected' | 'complete' | 'removing' | 'restoring'; trimmedEtag: string };

export type MutationResult = {
  stage: 'prepared' | 'dispatched' | 'applied' | 'conflict' | 'rejected' | 'undoing' | 'undone';
  blockedBy?: 'busy' | 'availability-unavailable' | 'note-changed' | 'past-block' | 'provider-unavailable' | 'google-unlinked';
  after?: Entry;
  split?: SeriesSplitProgress;
};

export type NoteWorkSource = { noteId: string; lastEditedAt: string };

export interface ActionData {
  approval: 'pending' | 'accepted' | 'declined';
  confirmBy: number;
  requestReceivedAt?: string;
  replyLanguage?: 'en' | 'ru' | 'kk';
  /** Null records an erased source without discarding provider receipts. */
  noteWork?: (NoteWorkSource & { timezone: string }) | null;
  calendarSchedule?: { timezone: string; overlapAcknowledged: boolean; reschedulePending: boolean };
  /** The author pressed “Add anyway” for an explicit meeting time that is busy in the primary calendar. */
  overlapAllowed?: true;
  /** One-off Telegram reminders the author asked for, set only after each event is verified as created. */
  reminders?: { minutesBefore: number; timezone: string };
  /** Plain review notes shown with the approval preview, such as a weekday that disagrees with its date. */
  notices?: string[];
  /**
   * A completion request without an exact title: the similar open tasks shown one at a time (task-completion.ts).
   * Such an action has no mutations until the author presses “mark this one”.
   */
  taskCandidates?: { reference: string; position: number; secret: string; entries: Entry[] };
  mutations: Mutation[];
  results: MutationResult[];
}

export interface JournalAction extends ActionData {
  id: string;
  ownerKey: string;
  version: number;
}

export function workspaceEvent(event: ChannelEvent, workspaceKey?: string): ChannelEvent {
  return workspaceKey ? { ...event, accountId: JSON.stringify([event.accountId, workspaceKey]) } : event;
}

export interface Journal {
  find(event: ChannelEvent): Promise<JournalAction | null>;
  get(event: ChannelEvent, id: string): Promise<JournalAction | null>;
  recent?(event: ChannelEvent): Promise<JournalAction[]>;
  prepare(event: ChannelEvent, data: ActionData): Promise<JournalAction>;
  save(action: JournalAction, replacement: ActionData): Promise<JournalAction | null>;
}

interface Row {
  id: string;
  owner_key: string;
  version: number;
  encrypted_action: Buffer;
}

export class ActionJournal implements Journal {
  readonly #sealingKey: Buffer;
  readonly #identityKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer) {
    this.#sealingKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn actions v1', 32));
    this.#identityKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn action owner v1', 32));
  }

  async find(event: ChannelEvent): Promise<JournalAction | null> {
    return this.#read('source_key = $2', this.#owner(event), this.#source(event));
  }

  captureSourceKey(event: ChannelEvent): string {
    return this.#source(event);
  }

  async get(event: ChannelEvent, id: string): Promise<JournalAction | null> {
    return this.#read('id = $2', this.#owner(event), id);
  }

  async recent(event: ChannelEvent): Promise<JournalAction[]> {
    const { rows } = await this.pool.query<Row>(`
      SELECT id, owner_key, version, encrypted_action FROM notion_actions
      WHERE owner_key = $1 AND expires_at > statement_timestamp()
      ORDER BY expires_at DESC LIMIT 8
    `, [this.#owner(event)]);
    return rows.map((row) => this.#unseal(row));
  }

  async prepare(event: ChannelEvent, data: ActionData): Promise<JournalAction> {
    const id = randomUUID();
    const owner = this.#owner(event);
    const encoded = this.#seal(id, owner, data);
    const { rows } = await this.pool.query<Row>(`
      INSERT INTO notion_actions (id, owner_key, source_key, encrypted_action, subject_key)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (owner_key, source_key) DO NOTHING
      RETURNING id, owner_key, version, encrypted_action
    `, [id, owner, this.#source(event), encoded, event.subjectKey ?? null]);
    const result = rows[0] ? this.#unseal(rows[0]) : await this.find(event);
    if (!result) throw new Error('Action unavailable');
    return result;
  }

  async save(action: JournalAction, replacement: ActionData): Promise<JournalAction | null> {
    const encoded = this.#seal(action.id, action.ownerKey, replacement);
    const { rows } = await this.pool.query<Row>(`
      UPDATE notion_actions SET encrypted_action = $4, version = version + 1
      WHERE id = $1 AND owner_key = $2 AND version = $3 AND expires_at > statement_timestamp()
      RETURNING id, owner_key, version, encrypted_action
    `, [action.id, action.ownerKey, action.version, encoded]);
    return rows[0] ? this.#unseal(rows[0]) : null;
  }

  async purge(): Promise<void> {
    await this.pool.query('DELETE FROM notion_actions WHERE expires_at <= statement_timestamp()');
  }

  async scrubSavedNote(client: Pick<PoolClient, 'query'>, subject: string, noteId: string,
    matchesOperation: (operationId: string) => boolean): Promise<string[]> {
    const { rows } = await client.query<Row & { source_key: string }>(`
      SELECT id, owner_key, version, encrypted_action, source_key FROM notion_actions
      WHERE subject_key = $1 ORDER BY id FOR UPDATE
    `, [subject]);
    const entryId = `brain:${noteId}`;
    const captureSources = new Set<string>();
    for (const row of rows) {
      const action = this.#unseal(row);
      let changed = action.noteWork?.noteId === noteId;
      if (changed) action.noteWork = null;
      for (const [index, mutation] of action.mutations.entries()) {
        const result = action.results[index];
        const captured = mutation.kind === 'create' && mutation.input.kind === 'note' && matchesOperation(`${action.id}:${index}`);
        if (!captured && result?.after?.id !== entryId && (mutation.kind !== 'change' || mutation.before.id !== entryId)) continue;
        if (captured) captureSources.add(row.source_key);
        // Retain the source receipt and original indexes for retries and other items in a batch.
        action.mutations[index] = { kind: 'create', input: { kind: 'note', title: 'Note removed', body: null, scheduledAt: null } };
        action.results[index] = { stage: 'undone' };
        changed = true;
      }
      if (!changed) continue;
      const updated = await client.query(`
        UPDATE notion_actions SET encrypted_action = $5, version = version + 1
        WHERE subject_key = $1 AND id = $2 AND owner_key = $3 AND version = $4
      `, [subject, row.id, row.owner_key, row.version, this.#seal(row.id, row.owner_key, action)]);
      if (updated.rowCount !== 1) throw new Error('Saved-note action could not be removed');
    }
    return [...captureSources];
  }

  #owner(event: ChannelEvent): string {
    return createHmac('sha256', this.#identityKey)
      .update(JSON.stringify([event.provider, event.accountId, event.chatId, event.senderId])).digest('hex');
  }

  #source(event: ChannelEvent): string {
    return createHmac('sha256', this.#identityKey).update(event.eventId).digest('hex');
  }

  async #read(filter: 'source_key = $2' | 'id = $2', owner: string, value: string): Promise<JournalAction | null> {
    const { rows } = await this.pool.query<Row>(`
      SELECT id, owner_key, version, encrypted_action FROM notion_actions
      WHERE owner_key = $1 AND ${filter} AND expires_at > statement_timestamp()
    `, [owner, value]);
    return rows[0] ? this.#unseal(rows[0]) : null;
  }

  #seal(id: string, owner: string, data: ActionData): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#sealingKey, nonce);
    cipher.setAAD(Buffer.from(`${id}:${owner}`));
    const { approval, confirmBy, requestReceivedAt, replyLanguage, noteWork, calendarSchedule, overlapAllowed, reminders, notices, taskCandidates,
      mutations, results } = data;
    const content = JSON.stringify({ approval, confirmBy, requestReceivedAt, replyLanguage, noteWork, calendarSchedule, overlapAllowed, reminders, notices,
      taskCandidates, mutations, results });
    const encrypted = Buffer.concat([cipher.update(content), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
  }

  #unseal(row: Row): JournalAction {
    const data = row.encrypted_action;
    const decipher = createDecipheriv('aes-256-gcm', this.#sealingKey, data.subarray(0, 12));
    decipher.setAAD(Buffer.from(`${row.id}:${row.owner_key}`));
    decipher.setAuthTag(data.subarray(12, 28));
    const json = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
    return { ...(JSON.parse(json) as ActionData), id: row.id, ownerKey: row.owner_key, version: row.version };
  }
}
