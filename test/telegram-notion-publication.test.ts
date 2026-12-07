import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NotionPublicationError, notionPublicationMarkerPrefix } from '../src/note-notion-api.js';
import { columns } from '../src/notion-api.js';
import type { NotionLinkedWorkspace, NotionOnboarding } from '../src/notion-oauth.js';
import { TelegramNotion, type NotionRequestWrapper } from '../src/telegram-notion.js';

const identity = { accountId: 'publication-fixture', senderId: '6317' };
const linked = {
  generation: 'fbfe453b-e1f6-4a80-acc0-8140e7bb02ea', token: 'old-fixture-token',
  rootPageId: '718d80f1-a881-44d7-a0fa-eec1ceae44f7',
  dataSourceIds: {
    meeting: '91c55001-d548-4763-ae71-b2c7c61d0029', task: '28c06f6a-4ffa-42bd-a3db-d7401debe63e',
    note: '42a8dc4e-99ad-44c7-930d-36f5e17e5cb1', person: 'cc8c71f6-867a-477b-83ba-e82caedfa70a',
  },
} satisfies NotionLinkedWorkspace & { generation: string };
const reconnected = { ...linked, generation: 'bfd76717-7769-4808-9e1a-33a2737556b7' };
const rotated = { ...linked, token: 'refreshed-fixture-token' };
const marker = notionPublicationMarkerPrefix + '4'.repeat(64);
const note = { title: 'Жоба', body: 'Исправленный текст заявки.', tags: ['Expo'] };

function successfulPage() {
  return Response.json({
    object: 'page', id: 'ef73ec0f-19ba-440e-9c3e-e7316263aed9', in_trash: false,
    parent: { type: 'data_source_id', data_source_id: linked.dataSourceIds.note },
    properties: {
      [columns.title]: { title: [{ plain_text: note.title }] },
      [columns.body]: { rich_text: [{ plain_text: note.body }] },
      [columns.action]: { rich_text: [{ plain_text: marker }] },
      Tags: { multi_select: [{ name: 'Expo' }] },
    },
  });
}

function fixture(respond: (attempt: number) => Response) {
  let current: typeof linked | null = linked;
  const requests: { authorization: string | null; body: string }[] = [];
  const refreshes: [string, string | undefined][] = [];
  let guardRuns = 0;
  const onboarding: Pick<NotionOnboarding, 'getForPublication' | 'refresh'> = {
    async getForPublication(owner) {
      assert.deepEqual(owner, identity);
      return current;
    },
    async refresh(owner, token, generation) {
      assert.deepEqual(owner, identity);
      refreshes.push([token, generation]);
      assert.equal(current?.generation, generation);
      current = rotated;
      return current;
    },
  };
  const wrap: NotionRequestWrapper = (_request, beforeDispatch) => async (input, init) => {
    assert.ok(beforeDispatch);
    await beforeDispatch();
    assert.equal(String(input), 'https://api.notion.com/v1/pages');
    assert.equal(init?.method, 'POST');
    requests.push({ authorization: new Headers(init.headers).get('authorization'), body: String(init.body) });
    return respond(requests.length);
  };
  const notion = new TelegramNotion(new Map(), onboarding as NotionOnboarding, wrap);
  return {
    notion, requests, refreshes, bind: (connection: typeof linked | null) => { current = connection; },
    before: async () => { guardRuns++; }, get guardRuns() { return guardRuns; },
  };
}

test('an existing publication session stops before HTTP when disconnected or reconnected to the same workspace', async () => {
  for (const nextConnection of [null, reconnected]) {
    const run = fixture(() => { throw new Error('Unexpected provider request'); });
    const session = await run.notion.notePublisher(identity, run.before);
    assert.ok(session);
    assert.equal(session.sourceId, linked.dataSourceIds.note);
    run.bind(nextConnection);
    await assert.rejects(session.publisher.create(marker, note), (error) =>
      error instanceof NotionPublicationError && error.code === 'definite');
    assert.deepEqual(run.requests, []);
    assert.deepEqual(run.refreshes, []);
    assert.equal(run.guardRuns, 1);
  }
});

test('a stable Notion connection generation retries a definitive 401 with the refreshed credential', async () => {
  const run = fixture((attempt) => attempt === 1 ? new Response(null, { status: 401 }) : successfulPage());
  const session = await run.notion.notePublisher(identity, run.before);
  assert.ok(session);
  await session.publisher.create(marker, note);
  assert.deepEqual(run.refreshes, [[linked.token, linked.generation]]);
  assert.deepEqual(run.requests.map(({ authorization }) => authorization), [`Bearer ${linked.token}`, `Bearer ${rotated.token}`]);
  assert.equal(run.requests[0]?.body, run.requests[1]?.body);
  assert.equal(JSON.parse(run.requests[1]!.body).parent.data_source_id, linked.dataSourceIds.note);
  assert.equal(run.guardRuns, 3);
});

test('reconnecting during the rejected first request prevents refresh and replay of a publication', async () => {
  const run = fixture(() => {
    run.bind(reconnected);
    return new Response(null, { status: 401 });
  });
  const session = await run.notion.notePublisher(identity, run.before);
  assert.ok(session);
  await assert.rejects(session.publisher.create(marker, note), (error) =>
    error instanceof NotionPublicationError && error.code === 'definite');
  assert.deepEqual(run.requests.map(({ authorization }) => authorization), [`Bearer ${linked.token}`]);
  assert.deepEqual(run.refreshes, []);
  assert.equal(run.guardRuns, 2);
});
