import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';

const calendar = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const tasks = 'https://tasks.googleapis.com/tasks/v1';
const drive = 'https://www.googleapis.com/drive/v3/files';
const driveUpload = 'https://www.googleapis.com/upload/drive/v3/files';
const docs = 'https://docs.googleapis.com/v1/documents';
const googleDocMimeType = 'application/vnd.google-apps.document';
const noteFields = 'id,name,mimeType,trashed,appProperties';
const date = z.iso.date();
const timestamp = z.iso.datetime({ offset: true });
const recordId = z.string().regex(/^[A-Za-z0-9_.@=+~-]{1,1024}$/u).refine((id) => id !== '.' && id !== '..');
const timezone = z.string().min(1).max(100).refine((value) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
});
const taskStatus = z.enum(['needsAction', 'completed']);
const taskTitle = z.string().trim().min(1).max(1024);
const noteTitle = z.string().trim().min(1).max(300);
const briefTitle = z.string().trim().min(1).max(1000);
const noteBody = z.string().max(60_000);
const eventEndpoint = z.object({ date: date.optional(), dateTime: timestamp.optional(), timeZone: z.string().optional() });
const rawEvent = z.object({
  id: z.string(),
  summary: z.string().optional(),
  description: z.string().optional(),
  start: eventEndpoint.optional(),
  end: eventEndpoint.optional(),
  htmlLink: z.string().optional(),
  etag: z.string().optional(),
  organizer: z.object({ self: z.boolean().optional() }).optional(),
  attendees: z.array(z.object({ self: z.boolean().optional() })).optional(),
  attendeesOmitted: z.boolean().optional(),
  locked: z.boolean().optional(),
  status: z.string().optional(),
  recurrence: z.array(z.string()).optional(),
  recurringEventId: z.string().optional(),
  originalStartTime: eventEndpoint.optional(),
  eventType: z.string().optional(),
  extendedProperties: z.object({ private: z.record(z.string(), z.string()).optional() }).optional(),
});
const rawTask = z.object({
  id: z.string(),
  title: z.string().optional(),
  notes: z.string().optional(),
  due: timestamp.optional(),
  status: taskStatus,
  webViewLink: z.string().optional(),
  etag: z.string().optional(),
  deleted: z.boolean().optional(),
  assignmentInfo: z.object({}).optional(),
});
const rawFile = z.object({
  id: z.string(), name: z.string(), mimeType: z.string().optional(), trashed: z.boolean().optional(),
  appProperties: z.record(z.string(), z.string()).optional(),
});
const rawTaskList = z.object({ id: z.string(), title: z.string() });
const docsElement = z.object({ endIndex: z.number().optional(), paragraph: z.object({
  elements: z.array(z.object({ textRun: z.object({ content: z.string() }).optional() })).optional(),
}).optional() });
const rawDocument = z.object({
  documentId: z.string(), revisionId: z.string().optional(),
  body: z.object({ content: z.array(docsElement) }),
});

type EventData = z.infer<typeof rawEvent>;
type TaskData = z.infer<typeof rawTask>;
type DocumentData = z.infer<typeof rawDocument>;

export interface GoogleEventOccurrence {
  seriesId: string;
  originalStart: string;
}

export interface GoogleEvent {
  id: string;
  title: string;
  start: string;
  end: string;
  timeZone?: string;
  description?: string;
  url?: string;
  etag?: string;
  status?: 'confirmed' | 'cancelled' | 'tentative';
  recurring?: GoogleEventOccurrence;
}
export interface GoogleTask {
  id: string;
  listId: string;
  title: string;
  status: 'needsAction' | 'completed';
  due?: string;
  notes?: string;
  url?: string;
  etag?: string;
}
export interface GoogleTaskList { id: string; title: string }
export interface GoogleNote { id: string; title: string; body?: string; url: string; revision?: string }

export interface GoogleEventInput { title: string; start: string; end: string; timeZone?: string; description?: string }
export type GoogleEventPatch = Partial<GoogleEventInput> & { status?: 'confirmed' | 'cancelled' };
export interface GoogleTaskInput { title: string; notes?: string | null; due?: string | null }
export interface GoogleNoteInput { title: string; body: string }

export interface EventListing { timeMin: string; timeMax: string; query?: string; limit?: number; requireComplete?: boolean }
export interface TaskListing { limit?: number; showCompleted?: boolean; requireComplete?: boolean }
export interface NoteListing { query?: string; limit?: number }

export interface GoogleWorkspace {
  readonly binding: string;
  listEvents(options: EventListing): Promise<GoogleEvent[]>;
  createEvent(input: GoogleEventInput, operationId?: string): Promise<GoogleEvent>;
  getEvent(id: string): Promise<GoogleEvent | null>;
  findEventByOperation(operationId: string): Promise<GoogleEvent | null>;
  updateEvent(id: string, patch: GoogleEventPatch, expectedEtag?: string, occurrence?: GoogleEventOccurrence): Promise<GoogleEvent>;
  deleteEvent(id: string, expectedEtag?: string): Promise<void>;
  listTaskLists(limit?: number): Promise<GoogleTaskList[]>;
  listTasks(listId?: string, options?: TaskListing): Promise<GoogleTask[]>;
  createTask(input: GoogleTaskInput, listId?: string, operationId?: string): Promise<GoogleTask>;
  getTask(id: string, listId?: string): Promise<GoogleTask | null>;
  findTaskByOperation(operationId: string, listId?: string): Promise<GoogleTask | null>;
  updateTask(id: string, patch: Partial<GoogleTaskInput> & { status?: GoogleTask['status'] }, listId?: string, expectedEtag?: string): Promise<GoogleTask>;
  deleteTask(id: string, listId?: string, expectedEtag?: string): Promise<void>;
  listNotes(options?: NoteListing): Promise<GoogleNote[]>;
  createNote(input: GoogleNoteInput, operationId?: string): Promise<GoogleNote>;
  getNote(id: string): Promise<GoogleNote | null>;
  findNoteByOperation(operationId: string): Promise<GoogleNote | null>;
  updateNote(id: string, patch: Partial<GoogleNoteInput>, expectedRevision?: string): Promise<GoogleNote>;
  deleteNote(id: string): Promise<void>;
}

export class GoogleApiError extends Error {
  constructor(readonly status: number,
    readonly reason: 'provider' | 'invalid' | 'unlinked' | 'stale' | 'read-only' | 'uncertain' = 'provider') {
    super(`Google workspace ${reason}`);
    this.name = 'GoogleApiError';
  }
}

interface GoogleApiOptions {
  accessToken(rejectedToken?: string): Promise<string | null>;
  binding?: string;
  journal?: GoogleWriteJournal;
  request?: typeof fetch;
  beforeDispatch?(): Promise<void>;
}

export interface GoogleWriteJournal {
  readResult(kind: 'task' | 'note', operationKey: string): Promise<string | null>;
  create<T extends { id: string }>(kind: 'task' | 'note', operationKey: string, write: () => Promise<T>,
    read: (id: string) => Promise<T | null>, recover?: () => Promise<T | null>): Promise<T>;
}

function invalid(): never { throw new GoogleApiError(400, 'invalid'); }
function validated<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) invalid();
  return result.data;
}
function limitFor(limit?: number): number {
  return limit === undefined ? 20 : validated(z.number().int().min(1).max(100), limit);
}
function encodedId(id: string): string { return encodeURIComponent(validated(recordId, id)); }
function withQuery(url: string, query: Record<string, string>): string { return `${url}?${new URLSearchParams(query)}`; }
function isMissing(error: unknown): boolean { return error instanceof GoogleApiError && [404, 410].includes(error.status); }

function safeGoogleLink(value: string | undefined, host: string): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === host && !url.username && !url.password && !url.port ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function eventEndpointWrite(value: string, timeZone?: string): object {
  if (date.safeParse(value).success) return { date: value };
  return { dateTime: validated(timestamp, value), ...(timeZone ? { timeZone: validated(timezone, timeZone) } : {}) };
}

function eventOccurrence(event: EventData): GoogleEventOccurrence | undefined {
  const originalStart = event.originalStartTime?.dateTime ?? event.originalStartTime?.date;
  return event.recurringEventId && originalStart ? { seriesId: event.recurringEventId, originalStart } : undefined;
}

function sameOccurrence(left: GoogleEventOccurrence | undefined, right: GoogleEventOccurrence): boolean {
  if (!left || left.seriesId !== right.seriesId) return false;
  if (left.originalStart === right.originalStart) return true;
  return timestamp.safeParse(left.originalStart).success && timestamp.safeParse(right.originalStart).success
    && Date.parse(left.originalStart) === Date.parse(right.originalStart);
}

function asEvent(event: EventData): GoogleEvent {
  const start = event.start?.dateTime ?? event.start?.date;
  const end = event.end?.dateTime ?? event.end?.date;
  if (!start || !end) throw new GoogleApiError(502);
  const recurring = eventOccurrence(event);
  return {
    id: event.id, title: event.summary ?? '', start, end, timeZone: event.start?.timeZone,
    status: z.enum(['confirmed', 'cancelled', 'tentative']).safeParse(event.status).data,
    description: event.description, etag: event.etag, url: safeGoogleLink(event.htmlLink, 'calendar.google.com')
      ?? safeGoogleLink(event.htmlLink, 'www.google.com'),
    ...(recurring ? { recurring } : {}),
  };
}

function asTask(task: TaskData, listId: string): GoogleTask {
  return {
    id: task.id, listId, title: task.title ?? '', status: task.status, due: task.due?.slice(0, 10),
    notes: task.notes, etag: task.etag, url: safeGoogleLink(task.webViewLink, 'tasks.google.com'),
  };
}

function asNote(file: z.infer<typeof rawFile>, document?: DocumentData): GoogleNote {
  const body = document?.body.content.flatMap((el) => el.paragraph?.elements?.map((entry) => entry.textRun?.content ?? '') ?? [])
    .join('').replace(/\n$/u, '');
  return {
    id: file.id, title: file.name, url: `https://docs.google.com/document/d/${encodedId(file.id)}/edit`,
    ...(body !== undefined ? { body } : {}), ...(document?.revisionId ? { revision: document.revisionId } : {}),
  };
}

function driveQuote(value: string): string { return value.replaceAll('\\', '\\\\').replaceAll("'", "\\'"); }
function taskUrl(listId: string, id?: string): string {
  return `${tasks}/lists/${encodedId(listId)}/tasks${id === undefined ? '' : `/${encodedId(id)}`}`;
}

function taskBody(input: Partial<GoogleTaskInput> & { status?: GoogleTask['status'] }) {
  return {
    ...(input.title === undefined ? {} : { title: validated(taskTitle, input.title) }),
    ...(input.notes === undefined ? {} : { notes: input.notes === null ? '' : validated(z.string().max(8192), input.notes) }),
    ...(input.due === undefined ? {} : { due: input.due === null ? null : `${validated(date, input.due)}T00:00:00.000Z` }),
    ...(input.status === undefined ? {} : { status: validated(taskStatus, input.status) }),
  };
}

function checkVersion(expected: string | undefined, received: string | undefined): void {
  if (expected !== undefined && expected !== received) throw new GoogleApiError(412, 'stale');
}

export class GoogleApi implements GoogleWorkspace {
  readonly binding: string;
  readonly #fetch: typeof fetch;
  constructor(private readonly options: GoogleApiOptions) {
    this.binding = options.binding ?? randomBytes(16).toString('base64url');
    this.#fetch = options.request ?? fetch;
  }

  async listEvents(options: EventListing): Promise<GoogleEvent[]> {
    const { timeMin, timeMax } = options;
    validated(timestamp, timeMin);
    validated(timestamp, timeMax);
    if (Date.parse(timeMin) >= Date.parse(timeMax)) invalid();
    const records = await this.#list(calendar, 'items', rawEvent, limitFor(options.limit), 'maxResults', {
      timeMin, timeMax, orderBy: 'startTime', singleEvents: 'true', showDeleted: 'false',
      ...(options.query ? { q: validated(z.string().max(300), options.query) } : {}),
    }, options.requireComplete);
    return records.filter((event) => event.status !== 'cancelled').map(asEvent);
  }

  async createEvent(input: GoogleEventInput, operationId?: string): Promise<GoogleEvent> {
    const start = eventEndpointWrite(input.start, input.timeZone);
    const end = eventEndpointWrite(input.end, input.timeZone);
    this.#validateInterval(input.start, input.end);
    const id = operationId ? this.#operation('event', operationId) : undefined;
    const body = {
      summary: validated(briefTitle, input.title), start, end,
      ...(input.description === undefined ? {} : { description: validated(noteBody, input.description) }),
      ...(id ? { id, extendedProperties: { private: { brAInOperation: id } } } : {}),
    };
    try {
      return asEvent(await this.#json(withQuery(calendar, { sendUpdates: 'none' }), rawEvent, this.#write('POST', body)));
    } catch (error) {
      if (!id || !(error instanceof GoogleApiError) || !([0, 409].includes(error.status) || error.status >= 500)) throw error;
      const existing = await this.#readEvent(id).catch((readError: unknown) => {
        if (readError instanceof GoogleApiError) return null;
        throw readError;
      });
      if (existing?.status !== 'cancelled' && existing?.extendedProperties?.private?.brAInOperation === id) return asEvent(existing);
      throw error;
    }
  }

  async getEvent(id: string): Promise<GoogleEvent | null> {
    const event = await this.#readEvent(id);
    return event && (event.status !== 'cancelled' || (event.start && event.end)) ? asEvent(event) : null;
  }

  async findEventByOperation(operationId: string): Promise<GoogleEvent | null> {
    const id = this.#operation('event', operationId);
    const event = await this.#readEvent(id);
    return event && event.status !== 'cancelled' && event.extendedProperties?.private?.brAInOperation === id ? asEvent(event) : null;
  }

  async updateEvent(id: string, patch: GoogleEventPatch, expectedEtag?: string, occurrence?: GoogleEventOccurrence): Promise<GoogleEvent> {
    const previous = await this.#readEvent(id);
    if (!previous || (previous.status === 'cancelled' && (!previous.start || !previous.end))) throw new GoogleApiError(404);
    if (previous.id !== id) throw new GoogleApiError(412, 'stale');
    this.#eventWritable(previous, occurrence);
    checkVersion(expectedEtag, previous.etag);
    const current = asEvent(previous);
    const start = patch.start ?? current.start;
    const end = patch.end ?? current.end;
    if (occurrence && (!expectedEtag || patch.status !== undefined || patch.timeZone !== undefined
      || !timestamp.safeParse(start).success || !timestamp.safeParse(end).success)) throw new GoogleApiError(403, 'read-only');
    this.#validateInterval(start, end);
    const body = {
      ...(patch.title === undefined ? {} : { summary: validated(briefTitle, patch.title) }),
      ...(patch.description === undefined ? {} : { description: validated(noteBody, patch.description) }),
      ...(patch.status === undefined ? {} : { status: validated(z.enum(['confirmed', 'cancelled']), patch.status) }),
      ...(patch.start === undefined && patch.timeZone === undefined ? {} : { start: eventEndpointWrite(start, patch.timeZone ?? current.timeZone) }),
      ...(patch.end === undefined && patch.timeZone === undefined ? {} : { end: eventEndpointWrite(end, patch.timeZone ?? current.timeZone) }),
    };
    if (!Object.keys(body).length) return current;
    const updated = await this.#json(withQuery(`${calendar}/${encodedId(id)}`, { sendUpdates: 'none' }), rawEvent,
      this.#write('PATCH', body, previous.etag));
    if (occurrence && (updated.id !== id || !updated.etag || updated.status === 'cancelled'
      || !sameOccurrence(eventOccurrence(updated), occurrence))) {
      throw new GoogleApiError(502, 'uncertain');
    }
    if (updated.status === 'cancelled' && (!updated.start || !updated.end)) return { ...current, status: 'cancelled', etag: updated.etag };
    return asEvent(updated);
  }

  async deleteEvent(id: string, expectedEtag?: string): Promise<void> {
    const previous = await this.#readEvent(id);
    if (!previous || previous.status === 'cancelled') return;
    this.#eventWritable(previous);
    checkVersion(expectedEtag, previous.etag);
    await this.#send(withQuery(`${calendar}/${encodedId(id)}`, { sendUpdates: 'none' }), this.#write('DELETE', undefined, previous.etag));
  }

  async listTaskLists(limit?: number): Promise<GoogleTaskList[]> {
    return this.#list(`${tasks}/users/@me/lists`, 'items', rawTaskList, limitFor(limit), 'maxResults');
  }

  async listTasks(listId = '@default', options: TaskListing = {}): Promise<GoogleTask[]> {
    const records = await this.#list(taskUrl(listId), 'items', rawTask, limitFor(options.limit), 'maxResults', {
      showCompleted: options.showCompleted ? 'true' : 'false', showHidden: options.showCompleted ? 'true' : 'false', showDeleted: 'false',
    }, options.requireComplete);
    return records.filter((task) => !task.deleted).map((task) => asTask(task, listId));
  }

  async createTask(input: GoogleTaskInput, listId = '@default', operationId?: string): Promise<GoogleTask> {
    const url = taskUrl(listId);
    const body = taskBody({ ...input, title: validated(taskTitle, input.title) });
    const create = async () => asTask(await this.#json(url, rawTask, this.#write('POST', body)), listId);
    if (!operationId || !this.options.journal) return create();
    return this.options.journal.create('task', this.#operation('task', operationId), create, (id) => this.getTask(id, listId));
  }

  async getTask(id: string, listId = '@default'): Promise<GoogleTask | null> {
    const task = await this.#readTask(listId, id);
    return task ? asTask(task, listId) : null;
  }

  async findTaskByOperation(operationId: string, listId = '@default'): Promise<GoogleTask | null> {
    const id = await this.options.journal?.readResult('task', this.#operation('task', operationId));
    return id ? this.getTask(id, listId) : null;
  }

  async updateTask(id: string, patch: Partial<GoogleTaskInput> & { status?: GoogleTask['status'] }, listId = '@default',
    expectedEtag?: string): Promise<GoogleTask> {
    const previous = await this.#readTask(listId, id);
    if (!previous) throw new GoogleApiError(404);
    if (previous.assignmentInfo) throw new GoogleApiError(403, 'read-only');
    checkVersion(expectedEtag, previous.etag);
    const body = taskBody(patch);
    if (!Object.keys(body).length) return asTask(previous, listId);
    return asTask(await this.#json(taskUrl(listId, id), rawTask, this.#write('PATCH', body, previous.etag)), listId);
  }

  async deleteTask(id: string, listId = '@default', expectedEtag?: string): Promise<void> {
    const previous = await this.#readTask(listId, id);
    if (!previous) return;
    if (previous.assignmentInfo) throw new GoogleApiError(403, 'read-only');
    checkVersion(expectedEtag, previous.etag);
    await this.#send(taskUrl(listId, id), this.#write('DELETE', undefined, previous.etag));
  }

  async listNotes(options: NoteListing = {}): Promise<GoogleNote[]> {
    const filter = [
      'trashed = false',
      `mimeType = '${googleDocMimeType}'`,
      "appProperties has { key='brAInNote' and value='1' }",
    ];
    if (options.query) {
      const value = driveQuote(validated(z.string().max(300), options.query));
      filter.push(`(name contains '${value}' or fullText contains '${value}')`);
    }
    const files = await this.#list(drive, 'files', rawFile, limitFor(options.limit), 'pageSize', {
      q: filter.join(' and '), fields: `nextPageToken,files(${noteFields})`, orderBy: 'modifiedTime desc',
    });
    return files.filter((file) => this.#isNote(file)).map((file) => asNote(file));
  }

  async createNote(input: GoogleNoteInput, operationId?: string): Promise<GoogleNote> {
    const title = validated(noteTitle, input.title);
    const body = validated(noteBody, input.body);
    const operationKey = operationId ? this.#operation('note', operationId) : undefined;
    if (operationKey) {
      const previous = await this.#findNoteByOperation(operationKey);
      if (previous) return previous;
    }
    const create = async () => {
      const boundary = randomBytes(18).toString('hex');
      const metadata = {
        name: title,
        mimeType: googleDocMimeType,
        appProperties: { brAInNote: '1', ...(operationKey ? { brAInOperation: operationKey } : {}) },
      };
      // Drive imports plain text and metadata together. No second content write or orphan blank doc is needed.
      const multipart = [
        `--${boundary}`, 'Content-Type: application/json; charset=UTF-8', '', JSON.stringify(metadata),
        `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', '', body, `--${boundary}--`, '',
      ].join('\r\n');
      const result = await this.#json(withQuery(driveUpload, { fields: noteFields, uploadType: 'multipart' }), rawFile, {
        method: 'POST', headers: { 'content-type': `multipart/related; boundary=${boundary}` }, body: multipart,
      });
      if (!this.#isNote(result)) throw new GoogleApiError(502);
      return { ...asNote(result), body };
    };
    if (!operationKey || !this.options.journal) return create();
    return this.options.journal.create('note', operationKey, create, (id) => this.getNote(id), () => this.#findNoteByOperation(operationKey));
  }

  async getNote(id: string): Promise<GoogleNote | null> {
    const file = await this.#readFile(id);
    if (!file) return null;
    return asNote(file, await this.#json(`${docs}/${encodedId(id)}`, rawDocument));
  }

  findNoteByOperation(operationId: string): Promise<GoogleNote | null> {
    return this.#findNoteByOperation(this.#operation('note', operationId));
  }

  async updateNote(id: string, patch: Partial<GoogleNoteInput>, expectedRevision?: string): Promise<GoogleNote> {
    const file = await this.#readFile(id);
    if (!file) throw new GoogleApiError(404);
    const document = await this.#json(`${docs}/${encodedId(id)}`, rawDocument);
    checkVersion(expectedRevision, document.revisionId);
    const title = patch.title === undefined ? undefined : validated(noteTitle, patch.title);
    const body = patch.body === undefined ? undefined : validated(noteBody, patch.body);
    if (title !== undefined && body !== undefined) invalid();
    if (body !== undefined && body !== asNote(file, document).body) {
      if (!document.revisionId || document.body.content.some((element, index) =>
        (index > 0 && !element.paragraph) || element.paragraph?.elements?.some((part) => !part.textRun))) {
        throw new GoogleApiError(403, 'read-only');
      }
      const endIndex = (document.body.content.at(-1)?.endIndex ?? 2) - 1;
      const requests = [
        ...(endIndex > 1 ? [{ deleteContentRange: { range: { startIndex: 1, endIndex } } }] : []),
        ...(body ? [{ insertText: { location: { index: 1 }, text: body } }] : []),
      ];
      if (requests.length) {
        await this.#send(`${docs}/${encodedId(id)}:batchUpdate`, this.#write('POST', {
          writeControl: { requiredRevisionId: document.revisionId }, requests,
        }));
      }
    }
    if (title !== undefined && title !== file.name) {
      await this.#send(`${drive}/${encodedId(id)}`, this.#write('PATCH', { name: title }));
    }
    const updated = await this.getNote(id);
    if (!updated) throw new GoogleApiError(404);
    return updated;
  }

  async deleteNote(id: string): Promise<void> {
    if (!await this.#readFile(id)) return;
    await this.#send(`${drive}/${encodedId(id)}`, this.#write('PATCH', { trashed: true }));
  }

  #operation(kind: string, operationId: string): string {
    const value = validated(z.string().min(1).max(512), operationId);
    return createHash('sha256').update(JSON.stringify([this.binding, kind, value])).digest('hex');
  }

  #validateInterval(start: string, end: string): void {
    const allDay = date.safeParse(start).success;
    if (allDay !== date.safeParse(end).success || Date.parse(start) >= Date.parse(end)) invalid();
  }

  #eventWritable(event: EventData, occurrence?: GoogleEventOccurrence): void {
    if (event.locked || (event.organizer && !event.organizer.self) || event.attendeesOmitted
      || event.attendees?.some((person) => !person.self) || event.recurrence?.length
      || (event.eventType !== undefined && event.eventType !== 'default')) {
      throw new GoogleApiError(403, 'read-only');
    }
    if (event.recurringEventId !== undefined || event.originalStartTime !== undefined) {
      if (!occurrence || !event.organizer?.self || !event.start?.dateTime || !event.end?.dateTime
        || !event.originalStartTime?.dateTime || event.status === 'cancelled') throw new GoogleApiError(403, 'read-only');
    }
    if (occurrence && !sameOccurrence(eventOccurrence(event), occurrence)) throw new GoogleApiError(412, 'stale');
  }

  #isNote(file: z.infer<typeof rawFile>): boolean {
    return !file.trashed && file.mimeType === googleDocMimeType && file.appProperties?.brAInNote === '1';
  }

  async #findNoteByOperation(operationKey: string): Promise<GoogleNote | null> {
    const files = await this.#list(drive, 'files', rawFile, 2, 'pageSize', {
      q: `trashed = false and mimeType = '${googleDocMimeType}' and appProperties has { key='brAInOperation' and value='${operationKey}' }`,
      fields: `nextPageToken,files(${noteFields})`,
    });
    const matching = files.filter((file) => this.#isNote(file) && file.appProperties?.brAInOperation === operationKey);
    if (matching.length > 1) throw new GoogleApiError(409, 'uncertain');
    return matching[0] ? this.getNote(matching[0].id) : null;
  }

  async #readFile(id: string) {
    try {
      const file = await this.#json(withQuery(`${drive}/${encodedId(id)}`, { fields: noteFields }), rawFile);
      return this.#isNote(file) ? file : null;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async #readEvent(id: string) {
    try {
      return await this.#json(`${calendar}/${encodedId(id)}`, rawEvent);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async #readTask(listId: string, id: string) {
    try {
      const task = await this.#json(taskUrl(listId, id), rawTask);
      return task.deleted ? null : task;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async #list<T>(url: string, itemsKey: 'items' | 'files', schema: z.ZodType<T>, limit: number, sizeKey: string,
    query: Record<string, string> = {}, requireComplete = false): Promise<T[]> {
    const items: T[] = [];
    let pageToken: string | undefined;
    const recordList = z.array(schema).optional();
    const responseSchema = z.object({ nextPageToken: z.string().optional(), items: recordList, files: recordList });
    for (let page = 0; page < 5 && items.length < limit; page += 1) {
      const result = await this.#json(withQuery(url, {
        ...query, [sizeKey]: String(limit - items.length), ...(pageToken ? { pageToken } : {}),
      }), responseSchema);
      items.push(...(result[itemsKey] ?? []));
      const repeatsPage = result.nextPageToken === pageToken;
      pageToken = result.nextPageToken;
      if (!pageToken || repeatsPage) break;
    }
    if (requireComplete && (pageToken || items.length > limit)) throw new GoogleApiError(409, 'uncertain');
    return items.slice(0, limit);
  }

  #write(method: 'POST' | 'PATCH' | 'DELETE', data?: object, etag?: string): RequestInit {
    return {
      method,
      headers: { ...(data ? { 'content-type': 'application/json' } : {}), ...(etag ? { 'if-match': etag } : {}) },
      ...(data ? { body: JSON.stringify(data) } : {}),
    };
  }

  async #json<T>(url: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
    const response = await this.#send(url, init);
    try {
      return schema.parse(await response.json());
    } catch {
      throw new GoogleApiError(502);
    }
  }

  async #send(url: string, init: RequestInit = {}): Promise<Response> {
    let token = await this.options.accessToken();
    if (!token) throw new GoogleApiError(401, 'unlinked');
    const run = async (accessToken: string): Promise<Response> => {
      await this.options.beforeDispatch?.();
      try {
        const headers = new Headers(init.headers);
        headers.set('authorization', `Bearer ${accessToken}`);
        return await this.#fetch(url, { ...init, headers, redirect: 'error', signal: AbortSignal.timeout(9_000) });
      } catch {
        throw new GoogleApiError(0);
      }
    };
    let response = await run(token);
    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
      token = await this.options.accessToken(token);
      if (!token) throw new GoogleApiError(401, 'unlinked');
      response = await run(token);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new GoogleApiError(response.status, response.status === 412 ? 'stale' : response.status === 401 ? 'unlinked' : 'provider');
    }
    return response;
  }
}
