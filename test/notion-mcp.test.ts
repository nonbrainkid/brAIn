import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createNotionWorkspace, makeNotionServer, NotionWorkspaceError } from '../src/notion-mcp.js';

const sources = {
  meeting: '9ca38880-0c89-4648-848f-a938c4a74921',
  task: '5ad85962-b547-4d46-b152-5f8696128058',
  note: '24a62384-25b5-4eed-8008-4eb79e246563',
};
const config = { token: 'fixture-private-token', dataSourceIds: sources };
const personSource = 'f568bd69-69dc-438c-86f0-4a6229ad066d';
const personConfig = { ...config, dataSourceIds: { ...sources, person: personSource } };
const personId = '976f3d21-15e7-473c-8f1b-83d113a14b60';
const pageId = '39cb1942-6d78-4329-b263-32d4c51ab47e';
const actionId = 'telegram:123:456';
const actionStart = '2026-11-20T15:00:00+05:00';
const lastEditedAt = '2026-11-17T09:00:00Z';
const title = 'Call with Asan';

type TextFragment = { plain_text: string; type?: string; href?: string | null; annotations?: { bold?: boolean } };

function page(options: { start?: string; end?: string; scope?: string; editedAt?: string; archived?: boolean;
  actionId?: string; people?: string[]; name?: string; details?: TextFragment[];
  id?: string; status?: 'Open' | 'Done' | 'Cancelled' | null } = {}) {
  const id = options.id ?? pageId;
  return {
    object: 'page', id, url: `https://app.notion.com/p/${id}`,
    parent: { type: 'data_source_id', data_source_id: options.scope ?? sources.meeting },
    in_trash: options.archived ?? false,
    last_edited_time: options.editedAt ?? lastEditedAt,
    properties: {
      Name: { title: [{ plain_text: options.name ?? title }] },
      Details: { rich_text: options.details ?? [] },
      'brAIn Action ID': { rich_text: [{ plain_text: options.actionId ?? actionId }] },
      When: { date: { start: options.start ?? actionStart, end: options.end ?? null } },
      Status: { select: options.status === null ? null : { name: options.status ?? 'Open' } },
      ...(options.people && { People: { relation: options.people.map((id) => ({ id })), has_more: false } }),
    },
  };
}

function contact(options: { scope?: string; id?: string; name?: string; aliases?: string[] } = {}) {
  return {
    ...page({ scope: options.scope ?? personSource }), id: options.id ?? personId,
    properties: {
      Name: { title: [{ plain_text: options.name ?? 'Асан Қайрат' }] }, Details: { rich_text: [] },
      Aliases: { rich_text: [{ plain_text: (options.aliases ?? ['Асан', 'Asan']).join('\n') }] },
      'brAIn Action ID': { rich_text: [{ plain_text: actionId }] },
    },
  };
}

const queryResult = (...results: unknown[]) => Response.json({ results, has_more: false });

test('MCP publishes only fixed Notion tools', async (t) => {
  const server = makeNotionServer(config, async () => { throw new Error('Unexpected provider access'); });
  const client = new Client({ name: 'test', version: '1.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  t.after(async () => { await client.close(); await server.close(); });
  const result = await client.listTools();
  assert.deepEqual(result.tools.map((tool) => tool.name).sort(), [
    'archive_entry', 'create_entry', 'find_by_action', 'find_by_title', 'get_entry', 'query_entries', 'search_memory', 'update_entry',
  ]);
});

test('MCP create is scoped and writes a stable action key before returning verified Notion fields', async (t) => {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const workspace = await createNotionWorkspace(config, async (url, init) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), `Bearer ${config.token}`);
    assert.equal(headers.get('notion-version'), '2026-03-11');
    assert.equal(init?.redirect, 'error');
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return calls.length === 1 ? queryResult() : Response.json(page());
  });
  t.after(() => workspace.close());

  const created = await workspace.create({ kind: 'meeting', title, scheduledAt: actionStart, body: null }, actionId);
  assert.equal(created.id, pageId);
  assert.equal(created.lastEditedAt, lastEditedAt);
  assert.equal(created.scheduledAt, actionStart);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.url, `https://api.notion.com/v1/data_sources/${sources.meeting}/query`);
  assert.deepEqual(calls[0]?.body.filter, { property: 'brAIn Action ID', rich_text: { equals: actionId } });
  assert.deepEqual(calls[1]?.body.parent, { type: 'data_source_id', data_source_id: sources.meeting });
  assert.deepEqual(calls[1]?.body.properties, {
    Name: { title: [{ type: 'text', text: { content: title } }] },
    Details: { rich_text: [] },
    'brAIn Action ID': { rich_text: [{ type: 'text', text: { content: actionId } }] },
    When: { date: { start: actionStart } },
    Status: { select: { name: 'Open' } },
  });
});

test('after an uncertain Notion create the MCP workspace reconciles without a repeated write', async (t) => {
  let writes = 0;
  const workspace = await createNotionWorkspace(config, async (url) => {
    if (String(url).endsWith('/query')) return writes === 0 ? queryResult() : queryResult(page());
    writes += 1;
    throw new Error(`dropped reply with private request detail: ${config.token}`);
  });
  t.after(() => workspace.close());
  const input = { kind: 'meeting' as const, title, scheduledAt: actionStart, body: null };
  assert.equal((await workspace.create(input, actionId)).id, pageId);
  assert.equal((await workspace.create(input, actionId)).id, pageId);
  assert.equal(writes, 1);
});

test('reports an unknown create when verification has no record and redacts provider errors', async (t) => {
  let writes = 0;
  const workspace = await createNotionWorkspace(config, async (url) => {
    if (String(url).endsWith('/query')) return queryResult();
    writes += 1;
    return Response.json({ error: config.token }, { status: 503 });
  });
  t.after(() => workspace.close());
  await assert.rejects(
    workspace.create({ kind: 'meeting', title, scheduledAt: actionStart, body: null }, actionId),
    (error) => error instanceof NotionWorkspaceError && error.code === 'unknown' && !error.message.includes(config.token),
  );
  assert.equal(writes, 1);
});

test('rejects out-of-scope pages and stale snapshots before updating or archiving', async (t) => {
  let reads = 0;
  const workspace = await createNotionWorkspace(config, async (_url, init) => {
    assert.equal(init?.method, 'GET');
    reads += 1;
    if (reads === 2) return Response.json(page({ scope: sources.task }));
    return Response.json(page(reads === 3 ? { editedAt: '2026-11-17T09:15:00Z' } : {}));
  });
  t.after(() => workspace.close());
  const original = await workspace.get('meeting', pageId);
  assert.ok(original);
  const conflict = (error: unknown) => error instanceof NotionWorkspaceError && error.code === 'conflict';
  await assert.rejects(workspace.update(original, { status: 'cancelled' }), conflict);
  await assert.rejects(workspace.archive(original), conflict);
  assert.equal(reads, 3);
});

test('reschedule preserves a date range and archive uses Notion trash', async (t) => {
  const begin = '2026-11-20T16:00:00+05:00';
  const originalEnd = '2026-11-20T15:30:00+05:00';
  const movedEnd = '2026-11-20T11:30:00.000Z';
  let state = page({ end: originalEnd });
  const workspace = await createNotionWorkspace(config, async (_url, init) => {
    if (init?.method === 'GET') return Response.json(state);
    assert.equal(init?.method, 'PATCH');
    const body = JSON.parse(String(init?.body));
    if (body.in_trash) {
      assert.deepEqual(body, { in_trash: true });
      state = page({ start: begin, end: movedEnd, archived: true });
    } else {
      assert.deepEqual(body, { properties: { When: { date: { start: begin, end: movedEnd } } } });
      state = page({ start: begin, end: movedEnd });
    }
    return Response.json(state);
  });
  t.after(() => workspace.close());
  const original = await workspace.get('meeting', pageId);
  assert.ok(original);
  const moved = await workspace.update(original, { scheduledAt: begin });
  assert.equal(moved.scheduledAt, begin);
  await workspace.archive(moved);
  assert.equal(await workspace.get('meeting', pageId), null);
});

test('the MCP edit writes only requested fields and restores the original meeting snapshot', async (t) => {
  const end = '2026-11-20T15:45:00+05:00';
  const common = { end, people: [personId] };
  const details = [{ plain_text: 'Draft budget' }];
  const name = 'Forecast review';
  let state = page({ ...common, details });
  const updates = [
    { expected: { Name: { title: [{ type: 'text', text: { content: name } }] } }, next: page({ ...common, name, details }) },
    { expected: { Details: { rich_text: [] } }, next: page({ ...common, name }) },
    { expected: { Name: { title: [{ type: 'text', text: { content: title } }] }, Details: { rich_text: [{ type: 'text', text: { content: 'Draft budget' } }] } },
      next: page({ ...common, details }) },
  ];
  const workspace = await createNotionWorkspace(personConfig, async (url, init) => {
    assert.equal(String(url), `https://api.notion.com/v1/pages/${pageId}`);
    if (init?.method === 'PATCH') {
      const step = updates.shift();
      assert.ok(step);
      assert.deepEqual(JSON.parse(String(init.body)), { properties: step.expected });
      state = step.next;
    } else {
      assert.equal(init?.method, 'GET');
    }
    return Response.json(state);
  });
  t.after(() => workspace.close());
  const original = await workspace.get('meeting', pageId);
  assert.ok(original);
  const renamed = await workspace.update(original, { title: name });
  assert.deepEqual(renamed, { ...original, title: name });
  const cleared = await workspace.update(renamed, { body: null });
  assert.deepEqual(cleared, { ...original, title: name, body: null });
  assert.deepEqual(await workspace.update(cleared, { title: original.title, body: original.body }), original);
  assert.equal(updates.length, 0);
});

test('the MCP adapter rejects replacing formatted details while preserving them during a rename', async (t) => {
  const details: TextFragment[] = [{ plain_text: 'Existing link', type: 'text', href: 'https://example.com', annotations: { bold: true } }];
  let patches = 0;
  const workspace = await createNotionWorkspace(config, async (_url, init) => {
    if (init?.method === 'GET') return Response.json(page({ details }));
    assert.equal(init?.method, 'PATCH');
    patches += 1;
    assert.deepEqual(JSON.parse(String(init.body)), { properties: { Name: { title: [{ type: 'text', text: { content: 'Renamed' } }] } } });
    return Response.json(page({ name: 'Renamed', details }));
  });
  t.after(() => workspace.close());
  const original = await workspace.get('meeting', pageId);
  assert.ok(original);
  assert.deepEqual(original.protectedTextFields, ['body']);
  await assert.rejects(workspace.update(original, { body: null }), (error: unknown) => error instanceof NotionWorkspaceError && error.code === 'rejected');
  assert.equal(patches, 0);
  assert.deepEqual(await workspace.update(original, { title: 'Renamed' }), { ...original, title: 'Renamed' });
  assert.equal(patches, 1);
});

test('agenda is bounded to meetings and the requested time range', async (t) => {
  const range = { start: '2026-11-20T00:00:00+05:00', end: '2026-11-21T00:00:00+05:00' };
  const workspace = await createNotionWorkspace(config, async (url, init) => {
    assert.equal(String(url), `https://api.notion.com/v1/data_sources/${sources.meeting}/query`);
    const input = JSON.parse(String(init?.body));
    assert.equal(input.page_size, 20);
    assert.deepEqual(input.filter.and.slice(0, 2), [
      { property: 'When', date: { on_or_after: range.start } },
      { property: 'When', date: { before: range.end } },
    ]);
    return queryResult(page());
  });
  t.after(() => workspace.close());
  assert.equal((await workspace.query({ query: 'agenda', ...range }))[0]?.title, title);
});

test('creates a scoped Person with aliases and resolves exact alias matches over MCP', async (t) => {
  const workspace = await createNotionWorkspace(personConfig, async (url, init) => {
    const body = JSON.parse(String(init?.body));
    if (String(url).endsWith('/query')) {
      assert.equal(String(url), `https://api.notion.com/v1/data_sources/${personSource}/query`);
      if (body.filter.property === 'brAIn Action ID') return queryResult();
      assert.deepEqual(body.filter.or, [
        { property: 'Name', title: { equals: 'Asan' } },
        { property: 'Aliases', rich_text: { contains: 'Asan' } },
      ]);
      return queryResult(contact(), contact({ id: pageId, name: 'Asanbek', aliases: ['Asanbek'] }));
    }
    assert.equal(String(url), 'https://api.notion.com/v1/pages');
    assert.deepEqual(body.parent, { type: 'data_source_id', data_source_id: personSource });
    assert.deepEqual(body.properties.Aliases, { rich_text: [{ type: 'text', text: { content: 'Асан\nAsan' } }] });
    assert.equal(body.properties.Status, undefined);
    assert.equal(body.properties.When, undefined);
    return Response.json(contact());
  });
  t.after(() => workspace.close());
  const created = await workspace.create({ kind: 'person', title: 'Асан Қайрат', scheduledAt: null, body: null, aliases: ['Асан', 'Asan'] }, actionId);
  assert.equal(created.id, personId);
  assert.deepEqual(created.aliases, ['Асан', 'Asan']);
  assert.deepEqual((await workspace.findByTitle('person', 'Asan')).map(({ id }) => id), [personId]);
});

test('relates a meeting only to active contacts in the bound People data source', async (t) => {
  let foreign = false;
  let writes = 0;
  const workspace = await createNotionWorkspace(personConfig, async (url, init) => {
    if (String(url).endsWith('/query')) return queryResult();
    if (init?.method === 'GET') {
      assert.equal(String(url), `https://api.notion.com/v1/pages/${personId}`);
      return Response.json(contact(foreign ? { scope: sources.meeting } : {}));
    }
    writes += 1;
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.properties.People, { relation: [{ id: personId }] });
    return Response.json(page({ people: [personId] }));
  });
  t.after(() => workspace.close());
  const input = { kind: 'meeting' as const, title, scheduledAt: actionStart, body: null, peopleIds: [personId] };
  assert.deepEqual((await workspace.create(input, actionId)).peopleIds, [personId]);
  foreign = true;
  await assert.rejects(workspace.create(input, actionId), (error) => error instanceof NotionWorkspaceError && error.code === 'conflict');
  assert.equal(writes, 1);
});

test('meeting history uses the resolved contact and allows title matching for unlinked history', async (t) => {
  const before = '2026-11-21T00:00:00+05:00';
  const workspace = await createNotionWorkspace(personConfig, async (url, init) => {
    if (String(url).endsWith(`${personSource}/query`)) return queryResult(contact());
    assert.equal(String(url), `https://api.notion.com/v1/data_sources/${sources.meeting}/query`);
    const body = JSON.parse(String(init?.body));
    const history = [
      { property: 'When', date: { before } },
      { property: 'Status', select: { does_not_equal: 'Cancelled' } },
    ];
    assert.deepEqual(body, { filter: { or: [
      { and: [...history, { property: 'People', relation: { contains: personId } }] },
      { and: [...history, { property: 'People', relation: { is_empty: true } }, { property: 'Name', title: { contains: 'Asan' } }] },
    ] }, page_size: 1, sorts: [{ property: 'When', direction: 'descending' }] });
    return queryResult(page({ people: [personId] }));
  });
  t.after(() => workspace.close());
  assert.equal((await workspace.query({ query: 'last-meeting', before, title: 'Asan' }))[0]?.id, pageId);
});

test('reschedule lookup follows an exact alias to upcoming linked meetings with a different title', async (t) => {
  const after = '2026-11-20T10:00:00.000Z';
  const legacyId = '99592af0-ef10-466d-9a71-9e6dac08ab50';
  const linked = page({ people: [personId], name: 'Weekly product sync' });
  const legacy = page({ people: [], id: legacyId, name: title.toUpperCase(), status: null });
  let multiple = false;
  let calls = 0;
  const workspace = await createNotionWorkspace(personConfig, async (url, init) => {
    calls += 1;
    const path = new URL(String(url)).pathname;
    assert.equal(init?.method, 'POST');
    if (path === `/v1/data_sources/${personSource}/query`) {
      return queryResult(contact(), contact({ id: legacyId, name: 'Asana', aliases: [] }));
    }
    assert.equal(path, `/v1/data_sources/${sources.meeting}/query`);
    const body = JSON.parse(String(init?.body));
    const upcoming = { property: 'When', date: { on_or_after: after } };
    const open = { property: 'Status', select: { equals: 'Open' } };
    const noStatus = { property: 'Status', select: { is_empty: true } };
    const relation = { property: 'People', relation: { contains: personId } };
    const exactUnlinked = [{ property: 'Name', title: { equals: title } }, { property: 'People', relation: { is_empty: true } }];
    assert.deepEqual(body, { filter: { or: [
      { and: [upcoming, open, relation] }, { and: [upcoming, noStatus, relation] },
      { and: [upcoming, open, ...exactUnlinked] }, { and: [upcoming, noStatus, ...exactUnlinked] },
    ] }, page_size: 2, sorts: [] });
    return multiple ? queryResult(linked, legacy) : queryResult(linked);
  });
  t.after(() => workspace.close());
  const find = workspace.findUpcomingMeetingsByPerson;
  assert.ok(find);
  assert.deepEqual((await find(title, 'Asan', after)).map(({ title: found }) => found), ['Weekly product sync']);
  multiple = true;
  assert.deepEqual((await find(title, 'Asan', after)).map(({ id }) => id), [pageId, legacyId]);
  assert.equal(calls, 4);
});

test('reschedule lookup uses only an unlinked exact title when no contact is resolved', async (t) => {
  const workspace = await createNotionWorkspace(personConfig, async (url, init) => {
    if (String(url).endsWith(`${personSource}/query`)) return queryResult();
    assert.equal(String(url), `https://api.notion.com/v1/data_sources/${sources.meeting}/query`);
    const body = JSON.parse(String(init?.body));
    assert.equal(body.filter.or.length, 2);
    assert.ok(body.filter.or.every(({ and }: { and: object[] }) => and.some((clause) =>
      JSON.stringify(clause) === JSON.stringify({ property: 'People', relation: { is_empty: true } }))));
    return queryResult(page({ people: [] }));
  });
  t.after(() => workspace.close());
  const find = workspace.findUpcomingMeetingsByPerson;
  assert.ok(find);
  assert.deepEqual((await find(title, 'Asan', lastEditedAt)).map(({ id }) => id), [pageId]);
});

test('ambiguous exact contact aliases stop reschedule lookup before querying meetings', async (t) => {
  const workspace = await createNotionWorkspace(personConfig, async (url) => {
    assert.ok(String(url).endsWith(`${personSource}/query`));
    return queryResult(contact(), contact({ id: pageId, name: 'Asan Omar' }));
  });
  t.after(() => workspace.close());
  const find = workspace.findUpcomingMeetingsByPerson;
  assert.ok(find);
  await assert.rejects(find(title, 'Asan', lastEditedAt), (error) => error instanceof NotionWorkspaceError && error.code === 'conflict');
});

test('reschedule lookup rejects incomplete or mismatched meeting candidates', async (t) => {
  const after = '2026-11-20T10:00:00.100Z';
  const invalid = [
    { results: [page({ people: [personId], start: after })], has_more: true },
    { results: [page({ people: [personId], start: after, scope: sources.task })], has_more: false },
    { results: [page({ people: [pageId], start: after })], has_more: false },
    { results: [page({ people: [], start: after, name: 'Some other meeting' })], has_more: false },
    { results: [page({ people: [personId], start: after, status: 'Cancelled' })], has_more: false },
    { results: [page({ people: [personId], start: after, status: 'Done' })], has_more: false },
  ];
  const workspace = await createNotionWorkspace(personConfig, async (url) => {
    if (String(url).endsWith(`${personSource}/query`)) return queryResult(contact());
    const next = invalid.shift();
    assert.ok(next);
    return Response.json(next);
  });
  t.after(() => workspace.close());
  const find = workspace.findUpcomingMeetingsByPerson;
  assert.ok(find);
  for (let remaining = invalid.length; remaining > 0; remaining--) {
    await assert.rejects(find(title, 'Asan', after), (error) => error instanceof NotionWorkspaceError && error.code === 'conflict');
  }
});

test('undo refuses to archive a contact that another record links to', async (t) => {
  const workspace = await createNotionWorkspace(personConfig, async (url, init) => {
    if (init?.method === 'GET') return Response.json(contact());
    assert.equal(init?.method, 'POST');
    assert.equal(String(url), `https://api.notion.com/v1/data_sources/${sources.meeting}/query`);
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.filter, { property: 'People', relation: { contains: personId } });
    return queryResult(page({ people: [personId] }));
  });
  t.after(() => workspace.close());
  const entry = await workspace.get('person', personId);
  assert.ok(entry);
  await assert.rejects(workspace.archive(entry), (error) => error instanceof NotionWorkspaceError && error.code === 'conflict');
});

test('legacy three-source bindings reject an explicit contact operation without calling Notion', async (t) => {
  let providerCalls = 0;
  const workspace = await createNotionWorkspace(config, async () => {
    providerCalls += 1;
    throw new Error('Unexpected provider access');
  });
  t.after(() => workspace.close());
  assert.equal(workspace.findUpcomingMeetingsByPerson, undefined);
  await assert.rejects(workspace.create({ kind: 'person', title: 'Asan', body: null, scheduledAt: null }, actionId),
    (error) => error instanceof NotionWorkspaceError && error.code === 'rejected');
  assert.equal(providerCalls, 0);
});
