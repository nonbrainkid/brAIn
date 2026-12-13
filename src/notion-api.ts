import { z } from 'zod';
import type { DataSourceIds, Entry, EntryInput, MemorySearch, Query, RecordKind, Workspace } from './agent-contracts.js';
import { memorySearchSchema, NotionWorkspaceError } from './agent-contracts.js';

export { NotionWorkspaceError };

export interface NotionWorkspaceConfig {
  token: string;
  dataSourceIds: DataSourceIds;
}

export const notionId = z.string().regex(/^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
const timestamp = z.iso.datetime({ offset: true });
const notionDate = z.union([timestamp, z.iso.date()]);
const shortTitle = z.string().trim().min(1).max(180);
const bodyText = z.string().max(1500);
export const recordKind = z.enum(['meeting', 'task', 'note', 'person']);
export const actionKey = z.string().min(1).max(200).regex(/^[A-Za-z0-9:_-]+$/);
const status = z.enum(['open', 'done', 'cancelled']);
const alias = z.string().trim().min(1).max(180).regex(/^[^\r\n]+$/);
export const entryInputSchema = z.object({
  kind: recordKind,
  title: shortTitle,
  scheduledAt: timestamp.nullable(),
  body: bodyText.nullable(),
  aliases: z.array(alias).max(5).optional(),
  peopleIds: z.array(notionId).max(5).optional(),
}).refine((item) => item.kind !== 'meeting' || item.scheduledAt !== null)
  .refine((item) => (item.kind !== 'note' && item.kind !== 'person') || item.scheduledAt === null)
  .refine((item) => item.kind === 'person' || !item.aliases?.length)
  .refine((item) => item.kind === 'meeting' || item.kind === 'task' || !item.peopleIds?.length);
export const entrySchema = z.object({
  id: notionId,
  kind: recordKind,
  title: z.string(),
  scheduledAt: notionDate.nullable(),
  body: z.string().nullable(),
  aliases: z.array(z.string()).optional(),
  peopleIds: z.array(notionId).optional(),
  status,
  url: z.string().optional(),
  lastEditedAt: timestamp.optional(),
  protectedTextFields: z.array(z.enum(['title', 'body'])).max(2).optional(),
});
export const entryChanges = z.strictObject({
  scheduledAt: notionDate.nullable().optional(),
  status: status.optional(),
  title: z.string().min(1).max(180).refine((value) => value.trim().length > 0).optional(),
  body: bodyText.min(1).nullable().optional(),
});
export const querySchema = z.discriminatedUnion('query', [
  z.object({ query: z.literal('agenda'), start: timestamp, end: timestamp })
    .refine(({ start, end }) => Date.parse(end) > Date.parse(start)
      && Date.parse(end) - Date.parse(start) <= 8 * 86_400_000),
  z.object({ query: z.literal('overdue'), before: timestamp }),
  z.object({ query: z.literal('last-meeting'), title: shortTitle, before: timestamp }),
]);

export const NOTION_API_VERSION = '2026-03-11';
export const columns = { title: 'Name', body: 'Details', status: 'Status', action: 'brAIn Action ID', aliases: 'Aliases', people: 'People' } as const;
export const notionPublicationMarkerPrefix = 'brain-note-copy:';
const legacyNoteFilter = { or: [
  { property: columns.action, rich_text: { is_empty: true } },
  { property: columns.action, rich_text: { does_not_contain: notionPublicationMarkerPrefix } },
] };
export const dateColumn = { meeting: 'When', task: 'Due', note: null, person: null } as const;
export const labels: Readonly<Record<Entry['status'], string>> = { open: 'Open', done: 'Done', cancelled: 'Cancelled' };
const richTextSchema = z.array(z.looseObject({ plain_text: z.string() }));
const plainTextFragment = z.object({
  plain_text: z.string(),
  type: z.literal('text').optional(),
  href: z.null().optional(),
  text: z.object({ content: z.string(), link: z.null().optional() }).optional(),
  annotations: z.strictObject({ bold: z.literal(false).optional(), italic: z.literal(false).optional(),
    strikethrough: z.literal(false).optional(), underline: z.literal(false).optional(), code: z.literal(false).optional(),
    color: z.literal('default').optional() }).optional(),
}).refine((part) => !part.text || part.text.content === part.plain_text);
const pageResponse = z.object({
  object: z.literal('page'),
  id: notionId,
  url: z.string().optional(),
  last_edited_time: timestamp,
  parent: z.object({ type: z.literal('data_source_id'), data_source_id: notionId }),
  in_trash: z.boolean(),
  is_archived: z.boolean().optional(),
  properties: z.record(z.string(), z.unknown()),
});
const queryResponse = z.object({ results: z.array(z.unknown()), has_more: z.boolean(), next_cursor: z.string().min(1).max(2000).nullish() });
const statusesFromNotion = z.object({ select: z.object({ name: z.enum(['Open', 'Done', 'Cancelled']) }).nullable() });
const dateFromNotion = z.object({ date: z.object({ start: notionDate, end: notionDate.nullish() }).nullable() });
const titleFromNotion = z.object({ title: richTextSchema });
const textFromNotion = z.object({ rich_text: richTextSchema });
const relationFromNotion = z.object({ relation: z.array(z.object({ id: notionId })), has_more: z.boolean().optional() });

type EntrySnapshot = z.infer<typeof entrySchema>;
type Page = { entry: EntrySnapshot; archived: boolean; actionId: string | null; scheduledUntil: string | null };
const isPublishedNote = (page: Page) => page.entry.kind === 'note' && page.actionId?.startsWith(notionPublicationMarkerPrefix);
type Changes = Parameters<Workspace['update']>[1];
type RequestMethod = 'GET' | 'POST' | 'PATCH';
export const compactId = (id: string) => id.replaceAll('-', '').toLowerCase();
const joinText = (parts: z.infer<typeof richTextSchema>) => parts.map((part) => part.plain_text).join('');
const text = (content: string | null) => content ? [{ type: 'text', text: { content } }] : [];
const dateValue = (start: string | null) => start === null ? null : { start };
const normalizedName = (value: string) => value.trim().normalize().toLowerCase();

// The live API has truncated date-filter bounds to minutes despite documenting
// millisecond precision. Overfetch that boundary minute, then apply the original
// instants locally. Preserve already aligned values, including their time zone.
function providerDateBound(value: string, direction: 'start' | 'end'): string {
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) throw new NotionWorkspaceError('rejected');
  const rounded = (direction === 'start' ? Math.floor(instant / 60_000) : Math.ceil(instant / 60_000)) * 60_000;
  return rounded === instant ? value : new Date(rounded).toISOString();
}

function inTimeRange(value: string | null | undefined, start?: string, end?: string): boolean {
  if (!start && !end) return true;
  const instant = Date.parse(value ?? '');
  return Number.isFinite(instant) && (!start || instant >= Date.parse(start)) && (!end || instant < Date.parse(end));
}

function protectedTextFields(title: z.infer<typeof richTextSchema>, body: z.infer<typeof richTextSchema>): Array<'title' | 'body'> {
  const plain = (parts: z.infer<typeof richTextSchema>) => parts.every((part) => plainTextFragment.safeParse(part).success);
  const fields: Array<'title' | 'body'> = [];
  const existingTitle = joinText(title);
  if (!plain(title) || !existingTitle.trim() || existingTitle.length > 180) fields.push('title');
  if (!plain(body) || joinText(body).length > 1500) fields.push('body');
  return fields;
}

function equalValues(left: string[] | undefined, right: string[] | undefined, normalize: (value: string) => string): boolean {
  const signature = (values: string[] | undefined) => [...new Set((values ?? []).map(normalize))].sort().join('\n');
  return signature(left) === signature(right);
}

function equivalentDate(left: string | null, right: string | null): boolean {
  if (left === right) return true;
  return left !== null && right !== null && left.includes('T') && right.includes('T')
    && Date.parse(left) === Date.parse(right);
}

function rescheduleDate(start: string | null, previous: Page): { start: string; end?: string } | null {
  const finish = previous.scheduledUntil;
  if (!finish) return dateValue(start);

  const priorStart = previous.entry.scheduledAt;
  if (!priorStart || !start || [priorStart, finish, start].some((date) => date.includes('T') !== start.includes('T'))) {
    throw new NotionWorkspaceError('conflict');
  }
  const movedEnd = new Date(Date.parse(start) + Date.parse(finish) - Date.parse(priorStart)).toISOString();
  return { start, end: start.includes('T') ? movedEnd : movedEnd.slice(0, 10) };
}

function checkSnapshot(previous: EntrySnapshot, current: EntrySnapshot): void {
  if (previous.title !== current.title || previous.body !== current.body || previous.status !== current.status
      || !equivalentDate(previous.scheduledAt, current.scheduledAt)
      || !equalValues(previous.peopleIds, current.peopleIds, compactId)
      || !equalValues(previous.aliases, current.aliases, (value) => value)
      || !equalValues(previous.protectedTextFields, current.protectedTextFields, (value) => value)
      || (previous.lastEditedAt && previous.lastEditedAt !== current.lastEditedAt)) {
    throw new NotionWorkspaceError('conflict');
  }
}

function notionPageUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && ['app.notion.com', 'www.notion.so', 'notion.so'].includes(url.hostname)
        && !url.username && !url.password) return url.href;
  } catch {
    return undefined;
  }
}

export class NotionApi implements Workspace {
  readonly ids: Readonly<DataSourceIds>;
  readonly #token: string;
  readonly #request: typeof fetch;

  constructor(config: NotionWorkspaceConfig, request = globalThis.fetch) {
    this.#token = config.token;
    this.#request = request;
    this.ids = Object.freeze(z.object({ meeting: notionId, task: notionId, note: notionId, person: notionId.optional() }).parse(config.dataSourceIds));
    const sourceIds = Object.values(this.ids).filter((id): id is string => id !== undefined);
    if (!this.#token || /\s/.test(this.#token) || new Set(sourceIds.map(compactId)).size !== sourceIds.length) {
      throw new Error('Invalid Notion connection configuration');
    }
  }

  async searchMemory(input: MemorySearch): Promise<Entry[]> {
    const parsed = memorySearchSchema.safeParse(input);
    if (!parsed.success || (parsed.data.start && parsed.data.end && Date.parse(parsed.data.end) <= Date.parse(parsed.data.start))) {
      throw new NotionWorkspaceError('rejected');
    }
    const search = parsed.data;
    const person = search.personId ? await this.get('person', search.personId) : undefined;
    if (search.personId && !person) throw new NotionWorkspaceError('rejected');
    const kinds = [...new Set(search.kinds ?? recordKind.options)].filter((kind) => this.ids[kind] !== undefined
      && (!person || kind !== 'note'));
    const perKind = Math.min(12, Math.floor(40 / Math.max(1, kinds.length)));
    const term = normalizedName(search.query);
    const results: Entry[] = [];

    for (const kind of kinds) {
      const property = dateColumn[kind];
      const constraints: object[] = kind === 'note' ? [legacyNoteFilter] : [];
      for (const [operator, value] of [['on_or_after', search.start], ['before', search.end]] as const) {
        const bound = value && providerDateBound(value, operator === 'on_or_after' ? 'start' : 'end');
        if (bound) constraints.push(property ? { property, date: { [operator]: bound } }
          : { timestamp: 'last_edited_time', last_edited_time: { [operator]: bound } });
      }
      if (person && property) constraints.push({ property: columns.people, relation: { contains: person.id } });
      const filters: object[] = search.query ? [{ or: [
        { property: columns.title, title: { contains: search.query } },
        { property: columns.body, rich_text: { contains: search.query } },
        ...(kind === 'person' ? [{ property: columns.aliases, rich_text: { contains: search.query } }] : []),
      ] }, ...constraints] : constraints;
      const filter = filters.length > 1 ? { and: filters } : filters[0];
      const sorts: object[] = property && (search.start || search.end)
        ? [{ property, direction: search.start ? 'ascending' : 'descending' }, { timestamp: 'last_edited_time', direction: 'descending' }]
        : [{ timestamp: 'last_edited_time', direction: 'descending' }];
      const matchesConstraints = (entry: Entry) => {
        const inRange = inTimeRange(property ? entry.scheduledAt : entry.lastEditedAt, search.start, search.end);
        const related = !person || kind === 'person' || Boolean(entry.peopleIds?.some((id) => compactId(id) === compactId(person.id)));
        return inRange && related;
      };
      const matchesLiteral = (entry: Entry) => {
        const includesTerm = !term || [entry.title, entry.body ?? '', ...(entry.aliases ?? [])]
          .some((value) => normalizedName(value).includes(term));
        return includesTerm && matchesConstraints(entry);
      };
      const candidates = person && kind === 'person' ? [person]
        : (await this.#query(kind, filter, perKind, sorts, 'bounded', search.start || search.end ? matchesLiteral : undefined))
          .filter((page) => !isPublishedNote(page)).map(({ entry }) => entry);
      let matched = candidates.filter(matchesLiteral);
      if (term && !matched.length) {
        // Give the model bounded candidates to interpret when literal wording has no matches.
        const fallbackFilter = constraints.length > 1 ? { and: constraints } : constraints[0];
        const nearby = person && kind === 'person' ? [person]
          : (await this.#query(kind, fallbackFilter, perKind, sorts, 'bounded', search.start || search.end ? matchesConstraints : undefined))
            .filter((page) => !isPublishedNote(page)).map(({ entry }) => entry);
        matched = nearby.filter(matchesConstraints);
      }
      matched.sort((left, right) => {
        const byDate = property && (search.start || search.end)
          ? (Date.parse(left.scheduledAt ?? '') - Date.parse(right.scheduledAt ?? '')) * (search.start ? 1 : -1) : 0;
        const byEdited = Date.parse(right.lastEditedAt ?? '') - Date.parse(left.lastEditedAt ?? '');
        return byDate || byEdited || compactId(left.id).localeCompare(compactId(right.id));
      });
      results.push(...matched.slice(0, perKind));
    }
    return results.slice(0, 40);
  }

  /** The most recently edited open task records, bounded: completion candidates the author chooses from. */
  async listOpenTasks(): Promise<Entry[]> {
    return (await this.#query('task', { or: [
      { property: columns.status, select: { equals: labels.open } },
      { property: columns.status, select: { is_empty: true } },
    ] }, 40, [{ timestamp: 'last_edited_time', direction: 'descending' }], 'bounded',
    (entry) => entry.status === 'open')).map(({ entry }) => entry);
  }

  async findByTitle(kind: RecordKind, title: string): Promise<Entry[]> {
    const byName = { property: columns.title, title: { equals: title } };
    const target = normalizedName(title);
    if (kind === 'person') {
      const pages = await this.#query(kind, { or: [byName, { property: columns.aliases, rich_text: { contains: title } }] }, 20, [], 'complete');
      return pages.map(({ entry }) => entry).filter((entry) => [entry.title, ...(entry.aliases ?? [])].some((name) => normalizedName(name) === target));
    }
    const pages = (await this.#query(kind, kind === 'note' ? { and: [byName, legacyNoteFilter] } : byName, 2, [], 'unique'))
      .filter((page) => !isPublishedNote(page));
    if (pages.some((page) => normalizedName(page.entry.title) !== target)) {
      throw new NotionWorkspaceError('conflict');
    }
    return pages.map((page) => page.entry);
  }

  async findUpcomingMeetingsByPerson(title: string, personName: string, after: string): Promise<Entry[]> {
    if (!this.ids.person || !timestamp.safeParse(after).success) throw new NotionWorkspaceError('rejected');
    const contacts = await this.findByTitle('person', personName);
    if (contacts.length > 1) throw new NotionWorkspaceError('conflict');
    const contact = contacts[0];

    const upcoming = { property: dateColumn.meeting, date: { on_or_after: providerDateBound(after, 'start') } };
    const activeStatuses = [
      { property: columns.status, select: { equals: labels.open } },
      { property: columns.status, select: { is_empty: true } },
    ];
    const unlinkedTitle = [
      { property: columns.title, title: { equals: title } },
      { property: columns.people, relation: { is_empty: true } },
    ];
    const matchAlternatives = contact
      ? [[{ property: columns.people, relation: { contains: contact.id } }], unlinkedTitle]
      : [unlinkedTitle];
    // Distribute the status and identity alternatives to stay within Notion's two compound levels.
    const filter = { or: matchAlternatives.flatMap((target) => activeStatuses.map((status) => ({
      and: [upcoming, status, ...target],
    }))) };
    const pages = await this.#query('meeting', filter, 2, [], 'complete', (entry) => inTimeRange(entry.scheduledAt, after));

    const afterTime = Date.parse(after);
    const targetTitle = normalizedName(title);
    const contactId = contact && compactId(contact.id);
    return pages.map(({ entry }) => {
      const people = entry.peopleIds ?? [];
      const related = contactId !== undefined && people.some((id) => compactId(id) === contactId);
      const exactUnlinked = !people.length && normalizedName(entry.title) === targetTitle;
      const startsAtOrAfter = entry.scheduledAt !== null && Date.parse(entry.scheduledAt) >= afterTime;
      if (entry.status !== 'open' || !startsAtOrAfter
          || (!related && !exactUnlinked)) throw new NotionWorkspaceError('conflict');
      return entry;
    });
  }

  async findByAction(kind: RecordKind, actionId: string): Promise<Entry | null> {
    if (kind === 'note' && actionId.startsWith(notionPublicationMarkerPrefix)) return null;
    const pages = await this.#query(kind, { property: columns.action, rich_text: { equals: actionId } }, 2, [], 'unique');
    if (pages.length > 1 || pages.some((page) => page.actionId !== actionId)) {
      throw new NotionWorkspaceError('conflict');
    }
    return pages[0]?.entry ?? null;
  }

  async create(input: EntryInput, actionId: string): Promise<Entry> {
    if (input.kind === 'note' && actionId.startsWith(notionPublicationMarkerPrefix)) throw new NotionWorkspaceError('rejected');
    const sourceId = this.#sourceId(input.kind);
    if (input.peopleIds?.length && (!this.ids.person || !dateColumn[input.kind])) throw new NotionWorkspaceError('rejected');
    const existing = await this.findByAction(input.kind, actionId);
    if (existing) return this.#checkCreated(existing, input);

    const property = dateColumn[input.kind];
    const properties: Record<string, unknown> = {
      [columns.title]: { title: text(input.title) },
      [columns.body]: { rich_text: text(input.body) },
      [columns.action]: { rich_text: text(actionId) },
    };
    if (property) {
      properties[property] = { date: dateValue(input.scheduledAt) };
      properties[columns.status] = { select: { name: labels.open } };
    }
    if (input.kind === 'person') properties[columns.aliases] = { rich_text: text(input.aliases?.join('\n') ?? null) };
    if (input.peopleIds?.length) {
      const personIds = new Map(input.peopleIds.map((id) => [compactId(id), id]));
      const relation = await Promise.all([...personIds.values()].map(async (id) => {
        const contact = await this.get('person', id);
        if (!contact) throw new NotionWorkspaceError('conflict');
        return { id: contact.id };
      }));
      properties[columns.people] = { relation };
    }

    try {
      const response = await this.#api('/pages', 'POST', {
        parent: { type: 'data_source_id', data_source_id: sourceId }, properties,
      }, true);
      const page = this.#decodePage(input.kind, response);
      if (page.archived || page.actionId !== actionId) throw new NotionWorkspaceError('unknown');
      return this.#checkCreated(page.entry, input);
    } catch (error) {
      if (error instanceof NotionWorkspaceError && error.code !== 'unknown') throw error;
      const verified = await this.findByAction(input.kind, actionId).catch(() => null);
      if (verified) return this.#checkCreated(verified, input);
      throw new NotionWorkspaceError('unknown');
    }
  }

  async get(kind: RecordKind, id: string): Promise<Entry | null> {
    const page = await this.#getPage(kind, id);
    return page && !page.archived ? page.entry : null;
  }

  async update(entry: EntrySnapshot, changes: Changes): Promise<Entry> {
    const property = dateColumn[entry.kind];
    const changesText = changes.title !== undefined || changes.body !== undefined;
    if (!property || (entry.kind !== 'meeting' && changesText) || (entry.kind === 'meeting' && changes.scheduledAt === null)) {
      throw new NotionWorkspaceError('rejected');
    }

    const current = await this.#getPage(entry.kind, entry.id);
    if (!current || current.archived) throw new NotionWorkspaceError('conflict');
    checkSnapshot(entry, current.entry);
    if (current.entry.protectedTextFields?.some((field) => changes[field] !== undefined)) {
      throw new NotionWorkspaceError('rejected');
    }

    const properties: Record<string, unknown> = {};
    const date = changes.scheduledAt === undefined ? undefined : rescheduleDate(changes.scheduledAt, current);
    if (date !== undefined) properties[property] = { date };
    if (changes.status !== undefined) properties[columns.status] = { select: { name: labels[changes.status] } };
    if (changes.title !== undefined) properties[columns.title] = { title: text(changes.title) };
    if (changes.body !== undefined) properties[columns.body] = { rich_text: text(changes.body) };
    if (Object.keys(properties).length === 0) return current.entry;

    try {
      const updated = this.#decodePage(entry.kind, await this.#api(`/pages/${entry.id}`, 'PATCH', { properties }, true));
      if (compactId(updated.entry.id) !== compactId(entry.id) || updated.archived || updated.actionId !== current.actionId
          || updated.entry.title !== (changes.title ?? entry.title)
          || updated.entry.body !== (changes.body === undefined ? entry.body : changes.body)
          || updated.entry.protectedTextFields?.some((field) => changes[field] !== undefined)
          || !equivalentDate(updated.entry.scheduledAt, changes.scheduledAt === undefined ? entry.scheduledAt : changes.scheduledAt)
          || !equivalentDate(updated.scheduledUntil, date === undefined ? current.scheduledUntil : date?.end ?? null)
          || !equalValues(updated.entry.peopleIds, current.entry.peopleIds, compactId)
          || updated.entry.status !== (changes.status ?? entry.status)) {
        throw new NotionWorkspaceError('unknown');
      }
      return updated.entry;
    } catch (error) {
      if (error instanceof NotionWorkspaceError) throw error;
      throw new NotionWorkspaceError('unknown');
    }
  }

  async archive(entry: EntrySnapshot): Promise<void> {
    const page = await this.#getPage(entry.kind, entry.id);
    if (!page || !page.actionId) throw new NotionWorkspaceError('conflict');
    if (page.archived) return;
    checkSnapshot(entry, page.entry);
    if (entry.kind === 'person') {
      const filter = { property: columns.people, relation: { contains: entry.id } };
      for (const kind of ['meeting', 'task'] as const) {
        if ((await this.#query(kind, filter, 1, [], 'complete')).length) throw new NotionWorkspaceError('conflict');
      }
    }
    try {
      const archived = this.#decodePage(entry.kind, await this.#api(`/pages/${entry.id}`, 'PATCH', { in_trash: true }, true));
      if (compactId(archived.entry.id) !== compactId(entry.id) || !archived.archived) {
        throw new NotionWorkspaceError('unknown');
      }
    } catch (error) {
      if (error instanceof NotionWorkspaceError) throw error;
      throw new NotionWorkspaceError('unknown');
    }
  }

  async query(query: Query): Promise<Entry[]> {
    if (query.query === 'agenda') {
      return (await this.#query('meeting', { and: [
        { property: dateColumn.meeting, date: { on_or_after: providerDateBound(query.start, 'start') } },
        { property: dateColumn.meeting, date: { before: providerDateBound(query.end, 'end') } },
        { property: columns.status, select: { does_not_equal: labels.cancelled } },
      ] }, 20, [{ property: dateColumn.meeting, direction: 'ascending' }], 'bounded',
      (entry) => entry.status !== 'cancelled' && inTimeRange(entry.scheduledAt, query.start, query.end))).map(({ entry }) => entry);
    }
    if (query.query === 'overdue') {
      return (await this.#query('task', { and: [
        { property: dateColumn.task, date: { before: providerDateBound(query.before, 'end') } },
        { or: [
          { property: columns.status, select: { equals: labels.open } },
          { property: columns.status, select: { is_empty: true } },
        ] },
      ] }, 20, [{ property: dateColumn.task, direction: 'ascending' }], 'bounded',
      (entry) => entry.status === 'open' && inTimeRange(entry.scheduledAt, undefined, query.before))).map(({ entry }) => entry);
    }
    const history = [
      { property: dateColumn.meeting, date: { before: providerDateBound(query.before, 'end') } },
      { property: columns.status, select: { does_not_equal: labels.cancelled } },
    ];
    const byTitle = { property: columns.title, title: { contains: query.title } };
    let filter: object = { and: [...history, byTitle] };
    let contactId: string | undefined;
    if (this.ids.person) {
      const contacts = await this.findByTitle('person', query.title);
      if (contacts.length > 1) throw new NotionWorkspaceError('conflict');
      const contact = contacts[0];
      if (contact) {
        contactId = compactId(contact.id);
        filter = { or: [
          { and: [...history, { property: columns.people, relation: { contains: contact.id } }] },
          { and: [...history, { property: columns.people, relation: { is_empty: true } }, byTitle] },
        ] };
      }
    }
    return (await this.#query('meeting', filter, 1, [{ property: dateColumn.meeting, direction: 'descending' }], 'bounded', (entry) => {
      const people = entry.peopleIds ?? [];
      const byName = normalizedName(entry.title).includes(normalizedName(query.title));
      const matchesPerson = !contactId ? byName : people.some((id) => compactId(id) === contactId) || (!people.length && byName);
      return matchesPerson && entry.status !== 'cancelled' && inTimeRange(entry.scheduledAt, undefined, query.before);
    })).map(({ entry }) => entry);
  }

  async #getPage(kind: RecordKind, id: string): Promise<Page | null> {
    this.#sourceId(kind);
    const response = await this.#api(`/pages/${id}`, 'GET');
    if (response === null) return null;
    const page = this.#decodePage(kind, response);
    if (compactId(page.entry.id) !== compactId(id)) throw new NotionWorkspaceError('conflict');
    return isPublishedNote(page) ? null : page;
  }

  async #query(kind: RecordKind, filter: object | undefined, pageSize: number, sorts: object[] = [], mode: 'bounded' | 'unique' | 'complete' = 'bounded',
    accept?: (entry: Entry) => boolean): Promise<Page[]> {
    const pages: Page[] = [];
    const cursors = new Set<string>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    let scanned = 0;
    // Filtered reads retain their output cap, but boundary overfetch must not
    // consume that cap and silently conceal the next valid row. A bounded scan
    // that cannot establish a result fails closed rather than claiming absence.
    for (let index = 0; index < 10; index += 1) {
      const data = queryResponse.parse(await this.#api(`/data_sources/${this.#sourceId(kind)}/query`, 'POST', {
        filter, page_size: pageSize, sorts, ...(cursor && { start_cursor: cursor }),
      }));
      const decoded = data.results.map((result) => this.#decodePage(kind, result)).filter((page) => !page.archived);
      if (!accept) {
        if (data.has_more && (mode === 'complete' || (mode === 'unique' && decoded.length < 2))) throw new NotionWorkspaceError('conflict');
        return decoded;
      }
      scanned += data.results.length;
      if (scanned > 200) throw new NotionWorkspaceError('conflict');
      for (const page of decoded) {
        const id = compactId(page.entry.id);
        if (seen.has(id)) throw new NotionWorkspaceError('conflict');
        seen.add(id);
        if (accept(page.entry)) pages.push(page);
      }
      if (!data.has_more) return pages.slice(0, pageSize);
      if (pages.length >= pageSize) {
        if (mode === 'complete') throw new NotionWorkspaceError('conflict');
        return pages.slice(0, pageSize);
      }
      if (!data.next_cursor || cursors.has(data.next_cursor)) throw new NotionWorkspaceError('conflict');
      cursors.add(data.next_cursor);
      cursor = data.next_cursor;
    }
    throw new NotionWorkspaceError('conflict');
  }

  #checkCreated(entry: Entry, input: EntryInput): Entry {
    if (entry.title !== input.title || (entry.body ?? '') !== (input.body ?? '') || entry.status !== 'open'
        || !equalValues(entry.peopleIds, input.peopleIds, compactId)
        || !equalValues(entry.aliases, input.aliases, (value) => value)
        || !equivalentDate(entry.scheduledAt, input.scheduledAt)) throw new NotionWorkspaceError('conflict');
    return entry;
  }

  #decodePage(kind: RecordKind, response: unknown): Page {
    const page = pageResponse.parse(response);
    if (compactId(page.parent.data_source_id) !== compactId(this.#sourceId(kind))) {
      throw new NotionWorkspaceError('conflict');
    }
    const property = dateColumn[kind];
    const state = property ? statusesFromNotion.parse(page.properties[columns.status]).select?.name : undefined;
    const date = property ? dateFromNotion.parse(page.properties[property]).date : null;
    const aliases = kind === 'person'
      ? joinText(textFromNotion.parse(page.properties[columns.aliases]).rich_text).split(/\r?\n/).map((name) => name.trim()).filter(Boolean)
      : undefined;
    const people = this.ids.person && property ? relationFromNotion.parse(page.properties[columns.people]) : null;
    if (people?.has_more) throw new NotionWorkspaceError('conflict');
    const title = titleFromNotion.parse(page.properties[columns.title]).title;
    const body = textFromNotion.parse(page.properties[columns.body]).rich_text;
    const protectedFields = kind === 'meeting' ? protectedTextFields(title, body) : [];
    return {
      entry: {
        id: page.id,
        kind,
        title: joinText(title),
        body: joinText(body) || null,
        scheduledAt: date?.start ?? null,
        status: state === 'Done' ? 'done' : state === 'Cancelled' ? 'cancelled' : 'open',
        url: notionPageUrl(page.url),
        lastEditedAt: page.last_edited_time,
        ...(aliases && { aliases }),
        ...(people && { peopleIds: people.relation.map(({ id }) => id) }),
        ...(protectedFields.length && { protectedTextFields: protectedFields }),
      },
      archived: page.is_archived === true || page.in_trash,
      actionId: joinText(textFromNotion.parse(page.properties[columns.action]).rich_text) || null,
      scheduledUntil: date?.end ?? null,
    };
  }

  #sourceId(kind: RecordKind): string {
    const id = this.ids[kind];
    if (!id) throw new NotionWorkspaceError('rejected');
    return id;
  }

  async #api(path: string, method: RequestMethod, body?: object, mutates = false): Promise<unknown> {
    let response: Response;
    try {
      response = await this.#request(`https://api.notion.com/v1${path}`, {
        method, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error',
        headers: { authorization: `Bearer ${this.#token}`, 'notion-version': NOTION_API_VERSION, 'content-type': 'application/json' },
        signal: AbortSignal.timeout(7_000),
      });
    } catch {
      throw new NotionWorkspaceError(mutates ? 'unknown' : 'unavailable');
    }

    if (!response.ok) {
      if (method === 'GET' && response.status === 404) return null;
      if (response.status === 429) {
        const retry = Number(response.headers.get('retry-after'));
        throw new NotionWorkspaceError('unavailable', Number.isSafeInteger(retry) && retry > 0 ? retry : undefined);
      }
      if (response.status === 409) throw new NotionWorkspaceError('conflict');
      throw new NotionWorkspaceError(response.status >= 500 ? (mutates ? 'unknown' : 'unavailable') : 'rejected');
    }

    try {
      return await response.json();
    } catch {
      throw new NotionWorkspaceError(mutates ? 'unknown' : 'unavailable');
    }
  }
}
