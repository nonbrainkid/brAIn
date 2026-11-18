import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { memorySearchSchema, type Workspace } from './agent-contracts.js';
import {
  NotionApi, NotionWorkspaceError, actionKey, entryChanges, entryInputSchema, entrySchema, notionId, querySchema, recordKind,
  type NotionWorkspaceConfig,
} from './notion-api.js';

export { NotionWorkspaceError, type NotionWorkspaceConfig } from './notion-api.js';

const serverInfo = { name: 'brain-notion', version: '0.1.0' };
const errorResponse = z.object({
  error: z.enum(['rejected', 'unknown', 'conflict', 'unavailable']),
  retryAfterSeconds: z.number().int().positive().optional(),
});

async function toolResult(operation: () => Promise<unknown>) {
  try {
    return { content: [], structuredContent: { value: await operation() } };
  } catch (error) {
    const known = error instanceof NotionWorkspaceError ? error : new NotionWorkspaceError('unavailable');
    return { content: [], isError: true, structuredContent: { error: known.code, retryAfterSeconds: known.retryAfterSeconds } };
  }
}

export function makeNotionServer(config: NotionWorkspaceConfig, request = globalThis.fetch): McpServer {
  const api = new NotionApi(config, request);
  const server = new McpServer(serverInfo);

  server.registerTool('search_memory', {
    inputSchema: memorySearchSchema,
    outputSchema: z.object({ value: z.array(entrySchema).max(40) }),
    annotations: { readOnlyHint: true, destructiveHint: false },
  }, (search) => toolResult(() => api.searchMemory(search)));

  server.registerTool('find_by_title', {
    inputSchema: z.object({ kind: recordKind, title: z.string().trim().min(1).max(180) }).strict(),
    annotations: { readOnlyHint: true },
  }, ({ kind, title }) => toolResult(() => api.findByTitle(kind, title)));

  if (config.dataSourceIds.person) {
    server.registerTool('find_upcoming_meetings_by_person', {
      inputSchema: z.object({
        title: z.string().trim().min(1).max(180), personName: z.string().trim().min(1).max(180),
        after: z.iso.datetime({ offset: true }),
      }).strict(),
      annotations: { readOnlyHint: true },
    }, ({ title, personName, after }) => toolResult(() => api.findUpcomingMeetingsByPerson(title, personName, after)));
  }

  server.registerTool('find_by_action', {
    inputSchema: z.object({ kind: recordKind, actionId: actionKey }).strict(),
    annotations: { readOnlyHint: true },
  }, ({ kind, actionId }) => toolResult(() => api.findByAction(kind, actionId)));

  server.registerTool('create_entry', {
    inputSchema: z.object({ entry: entryInputSchema, actionId: actionKey }).strict(),
  }, ({ entry, actionId }) => toolResult(() => api.create(entry, actionId)));

  server.registerTool('get_entry', {
    inputSchema: z.object({ kind: recordKind, id: notionId }).strict(),
    annotations: { readOnlyHint: true },
  }, ({ kind, id }) => toolResult(() => api.get(kind, id)));

  server.registerTool('update_entry', {
    inputSchema: z.object({ entry: entrySchema, changes: entryChanges }).strict(),
  }, ({ entry, changes }) => toolResult(() => api.update(entry, changes)));

  server.registerTool('archive_entry', {
    inputSchema: z.object({ entry: entrySchema }).strict(),
  }, ({ entry }) => toolResult(async () => {
    await api.archive(entry);
    return null;
  }));

  server.registerTool('query_entries', {
    inputSchema: z.object({ query: querySchema }).strict(),
    annotations: { readOnlyHint: true },
  }, ({ query }) => toolResult(() => api.query(query)));

  return server;
}

export async function createNotionWorkspace(config: NotionWorkspaceConfig, request = globalThis.fetch): Promise<Workspace & { close(): Promise<void> }> {
  const server = makeNotionServer(config, request);
  const client = new Client({ name: 'brain-worker', version: '0.1.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  try {
    await client.connect(clientTransport);
  } catch {
    await server.close();
    throw new NotionWorkspaceError('unavailable');
  }

  async function call<T>(name: string, args: Record<string, unknown>, schema: z.ZodType<T>, writes = false): Promise<T> {
    const fallback = writes ? 'unknown' : 'unavailable';
    let result: Awaited<ReturnType<Client['callTool']>>;
    try {
      result = await client.callTool({ name, arguments: args }, undefined, { timeout: 25_000 });
    } catch {
      throw new NotionWorkspaceError(fallback);
    }
    if (result.isError) {
      const parsed = errorResponse.safeParse(result.structuredContent);
      if (!parsed.success) throw new NotionWorkspaceError(fallback);
      throw new NotionWorkspaceError(parsed.data.error, parsed.data.retryAfterSeconds);
    }
    const parsed = z.object({ value: schema }).safeParse(result.structuredContent);
    if (!parsed.success) throw new NotionWorkspaceError(fallback);
    return parsed.data.value;
  }

  return {
    searchMemory: (search) => call('search_memory', search, z.array(entrySchema).max(40)),
    findByTitle: (kind, title) => call('find_by_title', { kind, title }, z.array(entrySchema)),
    ...(config.dataSourceIds.person && {
      findUpcomingMeetingsByPerson: (title: string, personName: string, after: string) =>
        call('find_upcoming_meetings_by_person', { title, personName, after }, z.array(entrySchema)),
    }),
    findByAction: (kind, actionId) => call('find_by_action', { kind, actionId }, entrySchema.nullable()),
    create: (entry, actionId) => call('create_entry', { entry, actionId }, entrySchema, true),
    get: (kind, id) => call('get_entry', { kind, id }, entrySchema.nullable()),
    update: (entry, changes) => call('update_entry', { entry, changes }, entrySchema, true),
    archive: async (entry) => { await call('archive_entry', { entry }, z.null(), true); },
    query: (query) => call('query_entries', { query }, z.array(entrySchema)),
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}
