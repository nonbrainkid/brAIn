import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import type { DataSourceIds, RecordKind } from './agent-contracts.js';
import { columns, compactId, dateColumn, labels, notionId, NOTION_API_VERSION, type NotionWorkspaceConfig } from './notion-api.js';

const titles = { meeting: 'brAIn Meetings', task: 'brAIn Tasks', note: 'brAIn Notes', person: 'brAIn People' } as const;
const legacyKinds = ['meeting', 'task', 'note'] as const;
const byTitle = new Map<string, RecordKind>(Object.entries(titles).map(([kind, title]) => [title, kind as RecordKind]));
const labelValues = Object.values(labels);
const rootPage = z.object({ object: z.literal('page'), id: notionId, in_trash: z.boolean(), is_archived: z.boolean().optional() });
const childBlock = z.object({
  type: z.string(), id: notionId,
  child_database: z.object({ title: z.string() }).optional(),
  in_trash: z.boolean().optional(), is_archived: z.boolean().optional(),
});
const childPage = z.object({ results: z.array(childBlock), has_more: z.boolean(), next_cursor: z.string().nullable() });
const database = z.object({
  object: z.literal('database'), id: notionId,
  title: z.array(z.object({ plain_text: z.string() })),
  parent: z.object({ type: z.literal('page_id'), page_id: notionId }),
  data_sources: z.tuple([z.object({ id: notionId })]),
  in_trash: z.boolean(), is_archived: z.boolean().optional(),
});
const databaseReceipt = z.object({ object: z.literal('database'), id: notionId });
const source = z.object({
  object: z.literal('data_source'), id: notionId,
  parent: z.object({ type: z.literal('database_id'), database_id: notionId }),
  in_trash: z.boolean().optional(), is_archived: z.boolean().optional(),
  properties: z.record(z.string(), z.object({
    type: z.string(), select: z.object({ options: z.array(z.object({ name: z.string() })) }).optional(),
    relation: z.object({ type: z.string(), data_source_id: notionId }).optional(),
  })),
});
const sourceIds = z.object({ meeting: notionId, task: notionId, note: notionId, person: notionId.optional() });
type Source = z.infer<typeof source>;

class ProvisionError extends Error {}

function sourceProperties(kind: RecordKind): Record<string, object> {
  const properties: Record<string, object> = {
    [columns.title]: { title: {} }, [columns.body]: { rich_text: {} }, [columns.action]: { rich_text: {} },
  };
  const date = dateColumn[kind];
  if (date) {
    properties[date] = { date: {} };
    properties[columns.status] = { select: { options: labelValues.map((name) => ({ name })) } };
  }
  if (kind === 'person') properties[columns.aliases] = { rich_text: {} };
  return properties;
}

function peopleRelation(personId: string): object {
  return { relation: { data_source_id: personId, type: 'single_property', single_property: {} } };
}

function validateSource(kind: RecordKind, input: unknown, expectedId: string, expectedDatabase?: string): Source {
  const schema = source.safeParse(input);
  if (!schema.success || schema.data.in_trash || schema.data.is_archived || compactId(schema.data.id) !== compactId(expectedId)
      || (expectedDatabase && compactId(schema.data.parent.database_id) !== compactId(expectedDatabase))) {
    throw new ProvisionError(`Unexpected data source for ${titles[kind]}`);
  }
  const { properties } = schema.data;
  for (const [name, property] of Object.entries(sourceProperties(kind))) {
    if (!Object.hasOwn(property, properties[name]?.type ?? '')) {
      throw new ProvisionError(`${titles[kind]} has an incompatible ${name} property`);
    }
  }
  if (dateColumn[kind]) {
    const options = properties[columns.status]?.select?.options.map(({ name }) => name);
    if (!options || options.length !== labelValues.length || !labelValues.every((name) => options.includes(name))) {
      throw new ProvisionError(`${titles[kind]} needs the Open, Done and Cancelled status choices`);
    }
  }
  return schema.data;
}

function validatePeopleRelation(kind: 'meeting' | 'task', schema: Source, personId: string | undefined): void {
  const people = schema.properties[columns.people];
  if (!people) throw new ProvisionError(`${titles[kind]} is missing its People relation`);
  if (people.type !== 'relation' || !people.relation || people.relation.type !== 'single_property'
      || !personId || compactId(people.relation.data_source_id) !== compactId(personId)) {
    throw new ProvisionError(`${titles[kind]} People relation must point to ${titles.person} in the same workspace binding`);
  }
}

function makeApi(token: string, request: typeof fetch) {
  if (!token || /\s/.test(token)) throw new ProvisionError('NOTION_TOKEN is required');
  return async (path: string, method: 'GET' | 'POST' | 'PATCH' = 'GET', body?: object): Promise<unknown> => {
    let response: Response;
    try {
      response = await request(`https://api.notion.com/v1${path}`, {
        method, body: body ? JSON.stringify(body) : undefined, redirect: 'error',
        headers: { authorization: `Bearer ${token}`, 'notion-version': NOTION_API_VERSION, 'content-type': 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new ProvisionError('Notion did not respond');
    }
    if (!response.ok) throw new ProvisionError(`Notion returned HTTP ${response.status}`);
    return response.json().catch(() => { throw new ProvisionError('Notion returned an unreadable response'); });
  };
}

export async function validateNotionDataSources(config: NotionWorkspaceConfig, request = globalThis.fetch): Promise<void> {
  const ids = sourceIds.safeParse(config.dataSourceIds);
  if (!ids.success) throw new ProvisionError('Invalid Notion data-source IDs');
  const bindings = Object.values(ids.data).filter((id): id is string => id !== undefined);
  if (new Set(bindings.map(compactId)).size !== bindings.length) throw new ProvisionError('Notion data-source IDs must be distinct');
  const api = makeApi(config.token, request);
  const kinds = ids.data.person ? [...legacyKinds, 'person'] as const : legacyKinds;
  for (const kind of kinds) {
    const id = ids.data[kind];
    if (!id) throw new ProvisionError(`Missing Notion data source for ${titles[kind]}`);
    const schema = validateSource(kind, await api(`/data_sources/${id}`), id);
    if (ids.data.person && (kind === 'meeting' || kind === 'task')) validatePeopleRelation(kind, schema, ids.data.person);
  }
}

export async function provisionNotionWorkspace(config: {
  token: string;
  rootPageId: string;
  checkOnly?: boolean;
  includePeople?: boolean;
}, request = globalThis.fetch): Promise<DataSourceIds> {
  const rootId = notionId.parse(config.rootPageId);
  const api = makeApi(config.token, request);
  const includePeople = config.includePeople ?? true;
  const kinds = includePeople ? [...legacyKinds, 'person'] as const : legacyKinds;

  async function existingDatabases(): Promise<Map<RecordKind, string>> {
    const existing = new Map<RecordKind, string>();
    let cursor: string | null = null;
    for (let pageCount = 0; pageCount < 10; pageCount += 1) {
      const search = new URLSearchParams({ page_size: '100' });
      if (cursor) search.set('start_cursor', cursor);
      const page = childPage.parse(await api(`/blocks/${rootId}/children?${search.toString()}`));
      for (const block of page.results) {
        if (block.type !== 'child_database' || !block.child_database || block.in_trash || block.is_archived) continue;
        const kind = byTitle.get(block.child_database.title);
        if (!kind || (!includePeople && kind === 'person')) continue;
        const other = existing.get(kind);
        if (other && compactId(other) !== compactId(block.id)) {
          throw new ProvisionError(`Multiple active databases named ${titles[kind]}`);
        }
        existing.set(kind, block.id);
      }
      if (!page.has_more) return existing;
      if (!page.next_cursor || page.next_cursor === cursor) break;
      cursor = page.next_cursor;
    }
    throw new ProvisionError('Could not scan all root-page children');
  }

  async function validateDatabase(kind: RecordKind, input: unknown, expectedId?: string): Promise<Source> {
    const candidate = database.safeParse(input);
    if (!candidate.success || candidate.data.in_trash || candidate.data.is_archived
        || compactId(candidate.data.parent.page_id) !== compactId(rootId)
        || candidate.data.title.map(({ plain_text }) => plain_text).join('') !== titles[kind]
        || (expectedId && compactId(candidate.data.id) !== compactId(expectedId))) {
      throw new ProvisionError(`Unexpected database for ${titles[kind]}`);
    }
    const sourceId = candidate.data.data_sources[0].id;
    return validateSource(kind, await api(`/data_sources/${sourceId}`), sourceId, candidate.data.id);
  }

  const root = rootPage.parse(await api(`/pages/${rootId}`));
  if (root.in_trash || root.is_archived || compactId(root.id) !== compactId(rootId)) {
    throw new ProvisionError('The requested Notion root page is unavailable');
  }
  const existing = await existingDatabases();
  const verified: Partial<Record<RecordKind, Source>> = {};
  for (const [kind, id] of existing) {
    verified[kind] = await validateDatabase(kind, await api(`/databases/${id}`), id);
  }
  if (includePeople) {
    for (const kind of ['meeting', 'task'] as const) {
      const schema = verified[kind];
      if (schema?.properties[columns.people]) validatePeopleRelation(kind, schema, verified.person?.id);
    }
  }
  if (config.checkOnly) {
    for (const kind of kinds) if (!verified[kind]) throw new ProvisionError(`${titles[kind]} is missing`);
  }

  const createOrder = includePeople ? ['person', ...legacyKinds] as const : legacyKinds;
  for (const kind of createOrder) {
    if (verified[kind]) continue;
    const properties = sourceProperties(kind);
    if (verified.person && (kind === 'meeting' || kind === 'task')) properties[columns.people] = peopleRelation(verified.person.id);
    let created: unknown;
    let createdId: string;
    try {
      created = await api('/databases', 'POST', {
        parent: { type: 'page_id', page_id: rootId },
        title: [{ type: 'text', text: { content: titles[kind] } }],
        is_inline: true,
        initial_data_source: { properties },
      });
      createdId = databaseReceipt.parse(created).id;
    } catch {
      const current = await existingDatabases().catch(() => null);
      const id = current?.get(kind);
      if (!id) throw new ProvisionError(`Could not verify creation of ${titles[kind]}. Check Notion before retrying.`);
      createdId = id;
    }
    if (!database.safeParse(created).success) created = await api(`/databases/${createdId}`);
    verified[kind] = await validateDatabase(kind, created, createdId);
  }
  if (includePeople && verified.person) {
    for (const kind of ['meeting', 'task'] as const) {
      let schema = verified[kind];
      if (!schema) throw new ProvisionError(`${titles[kind]} is missing`);
      if (!schema.properties[columns.people] && !config.checkOnly) {
        const path = `/data_sources/${schema.id}`;
        const parent = schema.parent.database_id;
        schema = validateSource(kind, await api(path), schema.id, parent);
        if (!schema.properties[columns.people]) {
          const patch = { properties: { [columns.people]: peopleRelation(verified.person.id) } };
          await api(path, 'PATCH', patch).catch(() => null);
          schema = validateSource(kind, await api(path), schema.id, parent);
        }
      }
      validatePeopleRelation(kind, schema, verified.person.id);
    }
  }
  return sourceIds.parse(Object.fromEntries(Object.entries(verified).map(([kind, schema]) => [kind, schema.id])));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const dataSourceIds = await provisionNotionWorkspace({
      token: process.env.NOTION_TOKEN?.trim() ?? '',
      rootPageId: process.env.NOTION_PARENT_PAGE_ID?.trim() ?? '',
      checkOnly: process.argv.slice(2).includes('--check'),
      includePeople: !process.argv.slice(2).includes('--legacy'),
    });
    console.log(JSON.stringify({ dataSourceIds }, null, 2));
  } catch (error) {
    console.error(error instanceof ProvisionError ? error.message : 'Could not validate Notion workspace configuration');
    process.exitCode = 1;
  }
}
