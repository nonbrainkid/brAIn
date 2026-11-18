import assert from 'node:assert/strict';
import { test } from 'node:test';
import { provisionNotionWorkspace, validateNotionDataSources } from '../src/provision-notion.js';

const rootPageId = '180cb6d5-8453-49f8-b381-ec8f652ea03e';
const config = { token: 'test-only-token', rootPageId };
const databaseIds = ['3531fbd8-7098-4242-a7ea-13e20127890c', '0c950c05-8909-421a-92d8-fbe2ff386c2b', '9a3e173b-b1d2-48b4-98a5-bb66cc239fd4', '2f7428d1-dffd-4370-9b66-573fa8146928'] as const;
const sourceIds = ['4c04b334-46ef-478d-a3ed-ec5f4cd157aa', 'ea83d094-c438-4f2c-b735-b8a5406deb27', 'cbbb0930-8a3f-4884-8304-cfbb0e684220', '23456c58-939b-4e5b-885e-cf70fc70d63e'] as const;
const legacy = { meeting: sourceIds[0], task: sourceIds[1], note: sourceIds[2] };
const expected = { ...legacy, person: sourceIds[3] };
const titles = ['brAIn Meetings', 'brAIn Tasks', 'brAIn Notes', 'brAIn People'] as const;
type DatabaseTitle = typeof titles[number];
type FixtureDatabase = { title: DatabaseTitle; id: string; sourceId: string; properties: Record<string, unknown> };
const relation = { relation: { data_source_id: expected.person, type: 'single_property', single_property: {} } };

function toProperties(definitions: Record<string, object>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(definitions).map(([name, value]) => [name, { type: Object.keys(value)[0], ...value }]));
}

function fixture(options: { committedThenLost?: boolean; existingWrongShape?: boolean; duplicate?: boolean; patchedThenLost?: boolean; partialReceipts?: boolean } = {}) {
  const records = new Map<string, FixtureDatabase>();
  let count = 0;
  let scans = 0;
  let patches = 0;
  if (options.existingWrongShape) {
    records.set(databaseIds[1], { title: titles[1], id: databaseIds[1], sourceId: sourceIds[1], properties: { Name: { type: 'title' } } });
  }
  const mockFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.notion.com');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${config.token}`);
    assert.equal(new Headers(init?.headers).get('notion-version'), '2026-03-11');
    const dbResponse = (record: FixtureDatabase) => Response.json({
      object: 'database', id: record.id, in_trash: false,
      title: [{ plain_text: record.title }], parent: { type: 'page_id', page_id: rootPageId },
      data_sources: [{ name: record.title, id: record.sourceId }],
    });

    if (url.pathname === `/v1/pages/${rootPageId}`) {
      return Response.json({ object: 'page', id: rootPageId, in_trash: false });
    }
    if (url.pathname === `/v1/blocks/${rootPageId}/children`) {
      scans += 1;
      const matches = [...records.values()].map(({ id, title }) => ({ id, type: 'child_database', child_database: { title } }));
      if (options.duplicate) {
        matches.push({ id: databaseIds[0], type: 'child_database', child_database: { title: titles[0] } });
        matches.push({ id: databaseIds[1], type: 'child_database', child_database: { title: titles[0] } });
      }
      return Response.json({ results: matches, has_more: false, next_cursor: null });
    }
    if (url.pathname === '/v1/databases' && init?.method === 'POST') {
      count += 1;
      const request = JSON.parse(String(init.body));
      const title = titles.find((candidate) => candidate === request.title[0].text.content);
      assert.ok(title);
      assert.deepEqual(request.parent, { type: 'page_id', page_id: rootPageId });
      assert.deepEqual(request.initial_data_source.properties['brAIn Action ID'], { rich_text: {} });
      if (title === titles[0]) assert.deepEqual(request.initial_data_source.properties.When, { date: {} });
      if (title === titles[1]) assert.deepEqual(request.initial_data_source.properties.Due, { date: {} });
      if (title === titles[2]) assert.equal(request.initial_data_source.properties.Status, undefined);
      if (title === titles[3]) assert.deepEqual(request.initial_data_source.properties.Aliases, { rich_text: {} });
      if ((title === titles[0] || title === titles[1]) && records.has(databaseIds[3])) {
        assert.deepEqual(request.initial_data_source.properties.People, relation);
      }
      const index = titles.indexOf(title);
      const id = databaseIds[index];
      const sourceId = sourceIds[index];
      assert.ok(id && sourceId);
      assert.ok(!records.has(id));
      const properties = toProperties(request.initial_data_source.properties);
      const record = { title, id, sourceId, properties };
      records.set(id, record);
      if (options.committedThenLost && count === 1) throw new Error('Dropped reply');
      return options.partialReceipts ? Response.json({ object: 'database', id }) : dbResponse(record);
    }
    const id = url.pathname.split('/').at(-1);
    const record = [...records.values()].find((item) => id === item.id || id === item.sourceId);
    assert.ok(record);
    if (url.pathname.startsWith('/v1/databases/')) return dbResponse(record);
    assert.equal(url.pathname, `/v1/data_sources/${record.sourceId}`);
    if (init?.method === 'PATCH') {
      patches += 1;
      const request = JSON.parse(String(init.body));
      assert.deepEqual(request, { properties: { People: relation } });
      assert.equal(record.properties.People, undefined);
      Object.assign(record.properties, toProperties(request.properties));
      if (options.patchedThenLost && patches === 1) throw new Error('Dropped schema reply');
      if (options.partialReceipts) return Response.json({ object: 'data_source', id: record.sourceId, properties: record.properties });
    } else {
      assert.equal(init?.method, 'GET');
    }
    return Response.json({ object: 'data_source', id: record.sourceId,
      parent: { type: 'database_id', database_id: record.id }, properties: record.properties });
  };
  const setProperty = (databaseId: string, key: string, property: object) => {
    const record = records.get(databaseId);
    assert.ok(record);
    record.properties[key] = property;
  };
  return { mockFetch, creates: () => count, scans: () => scans, patches: () => patches, setProperty };
}

test('provisions fixed sources once under the selected page and validates reuse on rerun', async () => {
  const handler = fixture();
  assert.deepEqual(await provisionNotionWorkspace(config, handler.mockFetch), expected);
  assert.equal(handler.creates(), 4);
  assert.deepEqual(await provisionNotionWorkspace(config, handler.mockFetch), expected);
  assert.deepEqual(await provisionNotionWorkspace({ ...config, checkOnly: true }, handler.mockFetch), expected);
  assert.equal(handler.creates(), 4);
  assert.equal(handler.patches(), 0);
});

test('checks existing source shape before creating other databases', async () => {
  const handler = fixture({ existingWrongShape: true });
  await assert.rejects(provisionNotionWorkspace(config, handler.mockFetch), /brAIn Tasks has an incompatible Details property/);
  assert.equal(handler.creates(), 0);
});

test('rejects duplicate database names and missing databases in read-only mode', async () => {
  const duplicate = fixture({ duplicate: true });
  await assert.rejects(provisionNotionWorkspace(config, duplicate.mockFetch), /Multiple active databases named brAIn Meetings/);
  assert.equal(duplicate.creates(), 0);
  const empty = fixture();
  await assert.rejects(provisionNotionWorkspace({ ...config, checkOnly: true }, empty.mockFetch), /brAIn Meetings is missing/);
  assert.equal(empty.creates(), 0);
});

test('recovers by re-listing the exact database name when Notion drops the create response', async () => {
  const handler = fixture({ committedThenLost: true });
  assert.deepEqual(await provisionNotionWorkspace(config, handler.mockFetch), expected);
  assert.equal(handler.scans(), 2);
  assert.equal(handler.creates(), 4);
});

test('upgrades a legacy template in place and reconciles a dropped relation reply', async () => {
  const handler = fixture({ patchedThenLost: true });
  assert.deepEqual(await provisionNotionWorkspace({ ...config, includePeople: false }, handler.mockFetch), legacy);
  await assert.rejects(provisionNotionWorkspace({ ...config, checkOnly: true }, handler.mockFetch), /brAIn People is missing/);
  assert.equal(handler.creates(), 3);
  assert.equal(handler.patches(), 0);

  assert.deepEqual(await provisionNotionWorkspace(config, handler.mockFetch), expected);
  assert.deepEqual(await provisionNotionWorkspace({ ...config, checkOnly: true }, handler.mockFetch), expected);
  await validateNotionDataSources({ token: config.token, dataSourceIds: expected }, handler.mockFetch);
  await validateNotionDataSources({ token: config.token, dataSourceIds: legacy }, handler.mockFetch);
  assert.equal(handler.creates(), 4);
  assert.equal(handler.patches(), 2);
});

test('rejects an existing People relation to a different source without replacing it', async () => {
  const handler = fixture();
  await provisionNotionWorkspace(config, handler.mockFetch);
  handler.setProperty(databaseIds[0], 'People', { type: 'relation', relation: { ...relation.relation, data_source_id: sourceIds[2] } });
  await assert.rejects(provisionNotionWorkspace(config, handler.mockFetch), /People relation must point to brAIn People/);
  await assert.rejects(validateNotionDataSources({ token: config.token, dataSourceIds: expected }, handler.mockFetch), /People relation must point to brAIn People/);
  assert.equal(handler.patches(), 0);
});

test('verifies database and relation writes by reading full state when Notion returns partial objects', async () => {
  const handler = fixture({ partialReceipts: true });
  assert.deepEqual(await provisionNotionWorkspace({ ...config, includePeople: false }, handler.mockFetch), legacy);
  assert.deepEqual(await provisionNotionWorkspace(config, handler.mockFetch), expected);
  assert.equal(handler.creates(), 4);
  assert.equal(handler.patches(), 2);
});
