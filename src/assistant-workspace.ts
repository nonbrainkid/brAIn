import {
  type Entry, type EntryChanges, type EntryInput, type MemorySearch, type Query, type RecordKind, type Workspace,
  NotionWorkspaceError,
} from './agent-contracts.js';
import { GoogleApiError, type GoogleEvent, type GoogleTask, type GoogleWorkspace } from './google-api.js';
import { boundNoteText, noteBodyHash, SecondBrainConflictError, type SecondBrain, type SecondBrainNote } from './second-brain.js';
import { JobLeaseLostError } from './job-lease.js';
import { matchingTaskTitles } from './task-reference.js';

const day = 86_400_000;
const dateAt = (instant: number) => new Date(instant).toISOString();
const words = (text: string) => text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').match(/[\p{L}\p{M}\p{N}]+/gu)?.join(' ') ?? '';
const titleKey = (text: string) => text.normalize('NFKC').trim().toLowerCase().replaceAll('ё', 'е').replace(/\s+/gu, ' ');

export function mentionsExactTitle(title: string, source: string): boolean {
  const target = titleKey(title);
  if (!target) return false;
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`(?:^|[^\\p{L}\\p{M}\\p{N}])${escaped}(?=$|[^\\p{L}\\p{M}\\p{N}])`, 'u').test(titleKey(source));
}

export function localDate(value: string, timezone: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) return value;
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, calendar: 'iso8601',
    year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(value));
  return ['year', 'month', 'day'].map((name) => parts.find((part) => part.type === name)!.value).join('-');
}

export interface NoteVault {
  store: Pick<SecondBrain, 'create' | 'get' | 'findByOperation' | 'search' | 'update' | 'attachDocument'>;
  subject: string;
}

interface WorkspaceOptions {
  notion?: Workspace;
  google?: GoogleWorkspace;
  vault?: NoteVault;
  timezone: string;
  now: string;
  googleAiGrounding?: boolean;
}

function eventEntry(binding: string, event: GoogleEvent): Entry {
  return {
    kind: 'meeting', id: `gcal:${binding}:${event.id}`, title: event.title, scheduledAt: event.start,
    body: event.description || null, status: event.status === 'cancelled' ? 'cancelled' : 'open',
    storageLabel: 'Google Calendar', lastEditedAt: event.etag, url: event.url,
    ...(event.recurring ? { recurring: event.recurring } : {}),
    // Google can return a reduced tombstone after cancellation. Its restore path is the Calendar Trash.
    undoUnavailable: event.status === 'cancelled',
  };
}

function taskEntry(binding: string, task: GoogleTask): Entry {
  return {
    kind: 'task', id: `gtask:${binding}:${task.id}`, title: task.title, scheduledAt: task.due || null,
    body: task.notes || null, status: task.status === 'completed' ? 'done' : 'open',
    storageLabel: 'Google Tasks', lastEditedAt: task.etag, url: task.url,
  };
}

function noteEntry(note: SecondBrainNote, noteSyncPending = false): Entry {
  return { kind: 'note', id: `brain:${note.id}`, title: note.title, scheduledAt: null, body: note.body,
    status: note.status, lastEditedAt: note.lastEditedAt, url: note.url, storageLabel: 'brAIn', noteSyncPending };
}

async function googleCall<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    if (!(error instanceof GoogleApiError)) throw error;
    if (error.reason === 'stale' || [409, 412].includes(error.status)) throw new NotionWorkspaceError('conflict');
    if (error.reason === 'uncertain' || error.status === 0 || error.status >= 500) throw new NotionWorkspaceError('unknown');
    if (error.status === 429) throw new NotionWorkspaceError('unavailable');
    throw new NotionWorkspaceError('rejected');
  }
}

function viaGoogle(kind: RecordKind): boolean {
  return kind === 'meeting' || kind === 'task';
}

export async function mirrorNote(vault: NoteVault, google: GoogleWorkspace, note: SecondBrainNote): Promise<SecondBrainNote> {
  if (note.status !== 'open') throw new NotionWorkspaceError('conflict');
  const desiredHash = noteBodyHash(note.body);
  if (note.documentId && note.documentBinding !== google.binding) throw new NotionWorkspaceError('conflict');
  const document = note.documentId
    ? await syncLinkedDocument(google, note, desiredHash)
    : await googleCall(() => google.createNote({ title: note.title, body: note.body }, note.id));
  if (document.body === undefined || noteBodyHash(document.body) !== desiredHash) throw new NotionWorkspaceError('conflict');
  const attached = await vault.store.attachDocument(vault.subject, note.id, {
    id: document.id, url: document.url, binding: google.binding, publishedBodyHash: desiredHash,
  }, note.lastEditedAt).catch((error: unknown) => {
    if (error instanceof SecondBrainConflictError) throw new NotionWorkspaceError('conflict');
    throw error;
  });
  if (!attached) throw new NotionWorkspaceError('conflict');
  return attached;
}

async function syncLinkedDocument(google: GoogleWorkspace, note: SecondBrainNote, desiredHash: string) {
  const id = note.documentId!;
  const document = await googleCall(() => google.getNote(id));
  if (!document || document.body === undefined) throw new NotionWorkspaceError('conflict');
  const currentHash = noteBodyHash(document.body);
  if (currentHash === desiredHash) return document;
  if (!document.revision || currentHash !== note.publishedBodyHash) throw new NotionWorkspaceError('conflict');
  return googleCall(() => google.updateNote(id, { body: note.body }, document.revision));
}

export class AssistantWorkspace implements Workspace {
  readonly findExact?: NonNullable<Workspace['findExact']>;
  readonly findOccurrence?: NonNullable<Workspace['findOccurrence']>;
  readonly findTaskReference?: NonNullable<Workspace['findTaskReference']>;
  readonly findExactTasks?: NonNullable<Workspace['findExactTasks']>;
  readonly findUpcomingMeetingsByPerson?: NonNullable<Workspace['findUpcomingMeetingsByPerson']>;
  private readonly notion?: Workspace;
  private readonly google?: GoogleWorkspace;
  private readonly vault?: NoteVault;
  private readonly timezone: string;
  private readonly now: number;
  private readonly googleAiGrounding: boolean;

  constructor(options: WorkspaceOptions) {
    this.notion = options.notion;
    this.google = options.google;
    this.vault = options.vault;
    this.timezone = options.timezone;
    this.now = Date.parse(options.now);
    this.googleAiGrounding = options.googleAiGrounding === true;
    if (options.google) {
      const google = options.google;
      this.findExact = async (kind, title, source) => mentionsExactTitle(title, source)
        ? kind === 'task' ? this.findExactTasks!([title])
          : (await this.findByTitle(kind, title)).filter((entry) => entry.status === 'open')
        : [];
      this.findOccurrence = (title, localDay) => this.findDatedMeetings(google, title, localDay);
      const openTasks = async () => (await googleCall(() => google.listTasks(undefined, { limit: 100, requireComplete: true })))
        .filter((task) => task.status === 'needsAction');
      this.findTaskReference = async (reference) => matchingTaskTitles(reference, await openTasks()).map((task) => taskEntry(google.binding, task));
      this.findExactTasks = async (titles) => {
        const names = new Set(titles.map(titleKey));
        const [tasks, legacy] = await Promise.all([openTasks(), Promise.all(titles.map((title) => this.notion?.findByTitle('task', title) ?? []))]);
        return [...tasks.filter((task) => names.has(titleKey(task.title))).map((task) => taskEntry(google.binding, task)),
          ...legacy.flat().filter((entry) => entry.status === 'open' && names.has(titleKey(entry.title)))];
      };
    }
    if (this.notion?.findUpcomingMeetingsByPerson) {
      this.findUpcomingMeetingsByPerson = this.notion.findUpcomingMeetingsByPerson.bind(this.notion);
    }
  }

  get localTimezone(): string { return this.timezone; }

  destination(input: EntryInput): EntryInput {
    if (input.noteDraft && this.vault) return { ...input, destination: this.google ? `brain:${this.google.binding}` : 'brain' };
    if (!this.google || !viaGoogle(input.kind)) return input;
    const { peopleIds: _peopleIds, ...entry } = input;
    return { ...entry, destination: `google:${this.google.binding}`,
      scheduledAt: entry.kind === 'task' && entry.scheduledAt ? localDate(entry.scheduledAt, this.timezone) : entry.scheduledAt };
  }

  normalizeScheduledAt(entry: Entry, scheduledAt: string): string {
    return entry.storageLabel === 'Google Tasks' ? localDate(scheduledAt, this.timezone) : scheduledAt;
  }

  async searchMemory(search: MemorySearch): Promise<Entry[]> {
    const local = this.vault?.store.search(this.vault.subject, search).then((entries) => entries
      .map(({ url, ...entry }) => ({ ...entry, id: `brain:${entry.id}`, ...(this.googleAiGrounding && url ? { url } : {}) }))) ?? [];
    const google = this.google && this.googleAiGrounding && !search.personId ? this.googleMemory(this.google, search) : [];
    const [notes, legacy, remote] = await Promise.all([local, this.notion?.searchMemory?.(search) ?? [], google]);
    // Local notes are source-of-truth for Docs mirrors.
    const boundedRemote = remote.filter((entry) => entry.id.length <= 100).slice(0, 16).map((entry) => ({
      ...entry, title: boundNoteText(entry.title, 180), body: entry.body ? boundNoteText(entry.body, 1500) : null,
    }));
    return [...notes.slice(0, 12), ...boundedRemote, ...legacy].slice(0, 40);
  }

  async findByTitle(kind: RecordKind, title: string): Promise<Entry[]> {
    const [legacy, remote] = await Promise.all([
      this.notion?.findByTitle(kind, title) ?? [],
      this.google && viaGoogle(kind) ? this.googleMemory(this.google, { query: title, kinds: [kind] }) : [],
    ]);
    return [...legacy, ...remote].filter((entry) => titleKey(entry.title) === titleKey(title));
  }

  private async findDatedMeetings(google: GoogleWorkspace, title: string, localDay: string): Promise<Entry[]> {
    const midnight = Date.parse(`${localDay}T00:00:00Z`);
    if (!Number.isFinite(midnight) || dateAt(midnight).slice(0, 10) !== localDay) return [];
    // A wider UTC window covers the entire local day even on offset changes.
    // Apply the same title and local-day comparisons to both providers.
    const [events, notion] = await Promise.all([
      googleCall(() => google.listEvents({
        timeMin: dateAt(midnight - day), timeMax: dateAt(midnight + 2 * day), limit: 100, requireComplete: true,
      })),
      this.notion?.findByTitle('meeting', title) ?? [],
    ]);
    const matches = [...events.map((event) => eventEntry(google.binding, event)), ...notion];
    return matches.filter((entry) => entry.kind === 'meeting' && entry.status === 'open' && entry.scheduledAt
      && titleKey(entry.title) === titleKey(title) && localDate(entry.scheduledAt, this.timezone) === localDay);
  }

  async findByAction(kind: RecordKind, actionId: string, input?: EntryInput): Promise<Entry | null> {
    if (input?.destination?.startsWith('brain')) {
      const vault = this.requireVault();
      const note = await vault.store.findByOperation(vault.subject, actionId);
      return note?.status === 'open' ? this.finishNote(note, input) : null;
    }
    if (input?.destination?.startsWith('google:')) {
      const google = this.requireGoogle(input.destination.slice(7));
      if (kind === 'meeting') {
        const event = await googleCall(() => google.findEventByOperation(actionId));
        return event ? eventEntry(google.binding, event) : null;
      }
      const task = await googleCall(() => google.findTaskByOperation(actionId));
      return task ? taskEntry(google.binding, task) : null;
    }
    return this.notion?.findByAction(kind, actionId) ?? null;
  }

  async create(input: EntryInput, actionId: string): Promise<Entry> {
    if (input.destination?.startsWith('brain') && input.noteDraft) {
      const vault = this.requireVault();
      return this.finishNote(await vault.store.create(vault.subject, actionId, input.noteDraft), input);
    }
    if (input.destination?.startsWith('google:')) {
      const google = this.requireGoogle(input.destination.slice(7));
      if (input.kind === 'meeting' && input.scheduledAt) {
        const start = input.scheduledAt;
        const end = dateAt(Date.parse(start) + (input.durationMinutes ?? 60) * 60_000);
        const event = await googleCall(() => google.createEvent({ title: input.title, start, end, timeZone: this.timezone,
          ...(input.body ? { description: input.body } : {}) }, actionId));
        return eventEntry(google.binding, event);
      }
      if (input.kind === 'task') {
        const task = await googleCall(() => google.createTask({ title: input.title, due: input.scheduledAt, notes: input.body }, undefined, actionId));
        return taskEntry(google.binding, task);
      }
    }
    if (!this.notion) throw new NotionWorkspaceError('rejected');
    return this.notion.create(input, actionId);
  }

  async get(kind: RecordKind, id: string): Promise<Entry | null> {
    if (id.startsWith('brain:')) {
      if (kind !== 'note' || !this.vault) return null;
      const note = await this.vault.store.get(this.vault.subject, id.slice(6));
      return note?.status === 'open' ? noteEntry(note) : null;
    }
    const route = this.googleRoute(kind, id);
    if (!route) return this.notion?.get(kind, id) ?? null;
    if (!route.google) return null;
    if (kind === 'meeting') {
      const event = await googleCall(() => route.google!.getEvent(route.id));
      return event?.status !== 'cancelled' && event ? eventEntry(route.google.binding, event) : null;
    }
    const task = await googleCall(() => route.google!.getTask(route.id));
    return task ? taskEntry(route.google.binding, task) : null;
  }

  async update(entry: Entry, changes: EntryChanges): Promise<Entry> {
    const route = this.googleRoute(entry.kind, entry.id);
    if (!route) {
      if (!this.notion || entry.id.startsWith('brain:')) throw new NotionWorkspaceError('rejected');
      return this.notion.update(entry, changes);
    }
    if (!route.google) throw new NotionWorkspaceError('conflict');
    const { google, id } = route;
    if (entry.kind === 'task') {
      const task = await googleCall(() => google.updateTask(id, {
        ...(changes.title !== undefined ? { title: changes.title } : {}),
        ...(changes.body !== undefined ? { notes: changes.body } : {}),
        ...(changes.scheduledAt !== undefined ? { due: changes.scheduledAt ? localDate(changes.scheduledAt, this.timezone) : null } : {}),
        ...(changes.status !== undefined ? { status: changes.status === 'done' ? 'completed' : 'needsAction' } : {}),
      }, undefined, entry.lastEditedAt));
      return taskEntry(google.binding, task);
    }
    const time = changes.scheduledAt;
    let dates: { start: string; end: string } | undefined;
    if (time !== undefined) {
      const current = await googleCall(() => google.getEvent(id));
      if (!time || !current || !current.start.includes('T')) throw new NotionWorkspaceError('rejected');
      if (current.etag !== entry.lastEditedAt) throw new NotionWorkspaceError('conflict');
      const duration = Date.parse(current.end) - Date.parse(current.start);
      dates = { start: time, end: dateAt(Date.parse(time) + duration) };
    }
    const event = await googleCall(() => google.updateEvent(id, {
      ...dates,
      ...(changes.title !== undefined ? { title: changes.title } : {}),
      ...(changes.body !== undefined ? { description: changes.body ?? '' } : {}),
      ...(changes.status !== undefined ? { status: changes.status === 'cancelled' ? 'cancelled' : 'confirmed' } : {}),
    }, entry.lastEditedAt, entry.recurring));
    return eventEntry(google.binding, event);
  }

  async archive(entry: Entry): Promise<void> {
    if (entry.id.startsWith('brain:')) {
      const vault = this.requireVault();
      const note = await vault.store.get(vault.subject, entry.id.slice(6));
      if (!note || note.lastEditedAt !== entry.lastEditedAt) throw new NotionWorkspaceError('conflict');
      if (note.documentId) {
        if (!note.documentBinding) throw new NotionWorkspaceError('conflict');
        const google = this.requireGoogle(note.documentBinding);
        const document = await googleCall(() => google.getNote(note.documentId!));
        if (document && (document.title !== note.title || document.body === undefined
          || noteBodyHash(document.body) !== noteBodyHash(note.body))) {
          throw new NotionWorkspaceError('conflict');
        }
        if (document) await googleCall(() => google.deleteNote(document.id));
      }
      const updated = await vault.store.update(vault.subject, note.id, { status: 'cancelled' }, entry.lastEditedAt).catch((error: unknown) => {
        if (error instanceof SecondBrainConflictError) throw new NotionWorkspaceError('conflict');
        throw error;
      });
      if (!updated) throw new NotionWorkspaceError('conflict');
      return;
    }
    const route = this.googleRoute(entry.kind, entry.id);
    if (!route) {
      if (!this.notion) throw new NotionWorkspaceError('rejected');
      await this.notion.archive(entry);
      return;
    }
    if (!route.google) throw new NotionWorkspaceError('conflict');
    const { google, id } = route;
    await googleCall(() => entry.kind === 'meeting' ? google.deleteEvent(id, entry.lastEditedAt)
      : google.deleteTask(id, undefined, entry.lastEditedAt));
  }

  async query(query: Query): Promise<Entry[]> {
    const [legacy, remote] = await Promise.all([this.notion?.query(query) ?? [], this.google ? this.googleQuery(this.google, query) : []]);
    const result = [...remote, ...legacy].filter((entry) => entry.status === 'open')
      .sort((left, right) => Date.parse(left.scheduledAt ?? '') - Date.parse(right.scheduledAt ?? ''));
    return query.query === 'last-meeting' ? result.slice(-1) : result;
  }

  private async googleQuery(google: GoogleWorkspace, query: Query): Promise<Entry[]> {
    if (query.query === 'agenda') {
      const events = await googleCall(() => google.listEvents({ timeMin: query.start, timeMax: query.end, limit: 40 }));
      return events.map((event) => eventEntry(google.binding, event));
    }
    if (query.query === 'overdue') {
      const tasks = await googleCall(() => google.listTasks(undefined, { limit: 100 }));
      const cutoff = localDate(query.before, this.timezone);
      return tasks.filter((task) => task.status === 'needsAction' && task.due && task.due < cutoff).map((task) => taskEntry(google.binding, task));
    }
    const events = await googleCall(() => google.listEvents({ timeMin: dateAt(Date.parse(query.before) - 365 * day),
      timeMax: query.before, query: query.title, limit: 100 }));
    return events.filter((event) => Date.parse(event.start) < Date.parse(query.before) && titleKey(event.title) === titleKey(query.title))
      .map((event) => eventEntry(google.binding, event));
  }

  private async googleMemory(google: GoogleWorkspace, search: MemorySearch): Promise<Entry[]> {
    const include = (kind: RecordKind) => !search.kinds || search.kinds.includes(kind);
    const needle = words(search.query);
    const matches = (title: string, body?: string) => !needle || words(title + ' ' + (body ?? '')).includes(needle);
    const [events, tasks] = await Promise.all([
      include('meeting') ? googleCall(() => google.listEvents({
        timeMin: search.start ?? dateAt(this.now - 90 * day), timeMax: search.end ?? dateAt(this.now + 365 * day),
        ...(search.query ? { query: search.query } : {}), limit: 50,
      })) : [],
      include('task') ? googleCall(() => google.listTasks(undefined, { limit: 100 })) : [],
    ]);
    return [...events.filter((event) => matches(event.title, event.description)).map((event) => eventEntry(google.binding, event)),
      ...tasks.filter((task) => matches(task.title, task.notes) && (!search.start || Boolean(task.due
        && task.due >= localDate(search.start, this.timezone))) && (!search.end || Boolean(task.due
        && task.due < localDate(search.end, this.timezone)))).map((task) => taskEntry(google.binding, task))];
  }

  private googleRoute(kind: RecordKind, scopedId: string): { google?: GoogleWorkspace; id: string } | null {
    const match = /^(gcal|gtask):([^:]+):(.+)$/u.exec(scopedId);
    if (!match) return null;
    const validKind = kind === (match[1] === 'gcal' ? 'meeting' : 'task');
    return { google: validKind && this.google?.binding === match[2] ? this.google : undefined, id: match[3]! };
  }

  private requireGoogle(binding: string): GoogleWorkspace {
    if (!this.google || this.google.binding !== binding) throw new NotionWorkspaceError('conflict');
    return this.google;
  }

  private requireVault(): NoteVault {
    if (!this.vault) throw new NotionWorkspaceError('rejected');
    return this.vault;
  }

  private async finishNote(note: SecondBrainNote, input: EntryInput): Promise<Entry> {
    const expectedBinding = input.destination?.split(':')[1];
    if (!expectedBinding || note.documentId) return noteEntry(note);
    if (this.google?.binding !== expectedBinding) return noteEntry(note, true);
    try { return noteEntry(await mirrorNote(this.requireVault(), this.google!, note)); }
    catch (error) {
      if (error instanceof JobLeaseLostError) throw error;
      return noteEntry(note, true);
    }
  }
}
