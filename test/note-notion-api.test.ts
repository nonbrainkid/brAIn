import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JobLeaseLostError } from '../src/job-lease.js';
import { NotionNotePublisher, NotionPublicationError, notionPublicationLinkLabel,
  notionPublicationMarkerPrefix } from '../src/note-notion-api.js';
import { columns, compactId, NOTION_API_VERSION } from '../src/notion-api.js';
import { SubscriptionInactiveError } from '../src/subscriptions.js';

const sourceId = '7d9be743-36b8-49ce-aa37-716b44b41595';
const foreignSource = '4f9b34d6-60a6-440c-9aea-b142de34aa53';
const firstPage = '06357056-d3e7-44e6-8148-0bd46db51973';
const secondPage = '98f0f122-bafd-4661-afb6-944bff445c2d';
const linkId = '7a2dddc8-8142-470c-b69d-f6a1225a610c';
const config = { sourceId, token: 'fixture-notion-token' };
const marker = notionPublicationMarkerPrefix + '7'.repeat(64);
const plain = (value: string) => [{ plain_text: value }];
const code = (expected: NotionPublicationError['code']) => (error: unknown) =>
  error instanceof NotionPublicationError && error.code === expected;
const list = (results: unknown[], nextCursor: string | null = null) => Response.json({ results, has_more: !!nextCursor, next_cursor: nextCursor });

function page(overrides: object = {}) {
  return { object: 'page', id: firstPage, in_trash: false,
    parent: { type: 'data_source_id', data_source_id: sourceId }, url: 'https://unsafe.invalid/ignored',
    properties: { [columns.title]: { title: plain('Expo') }, [columns.body]: { rich_text: plain('Reviewed note') },
      [columns.action]: { rich_text: plain(marker) }, Tags: { multi_select: [{ name: 'Жоба' }] } }, ...overrides };
}

function source(tags?: string) {
  return { object: 'data_source', id: sourceId, in_trash: false, properties: {
    [columns.title]: { type: 'title' }, [columns.body]: { type: 'rich_text' }, [columns.action]: { type: 'rich_text' },
    ...(tags && { Tags: { type: tags } }),
  } };
}

function link({ to = secondPage, from = firstPage, label = notionPublicationLinkLabel, trashed = false } = {}) {
  return { object: 'block', id: linkId, in_trash: trashed, type: 'paragraph', parent: { type: 'page_id', page_id: from },
    paragraph: { rich_text: [{ type: 'text', text: { content: label, link: null }, plain_text: label },
      { type: 'mention', mention: { type: 'page', page: { id: to } } }] } };
}

test('setup adds only the missing Tags property and checks it independently', async () => {
  const requests: string[] = [];
  let tags: string | undefined;
  const publisher = new NotionNotePublisher(config, async (url, init) => {
    assert.equal(String(url), `https://api.notion.com/v1/data_sources/${sourceId}`);
    requests.push(init?.method ?? '');
    if (init?.method === 'PATCH') {
      assert.deepEqual(JSON.parse(String(init.body)), { properties: { Tags: { multi_select: {} } } });
      tags = 'multi_select';
    }
    return Response.json(source(tags));
  });
  await publisher.prepare();
  await publisher.prepare();
  assert.deepEqual(requests, ['GET', 'PATCH', 'GET', 'GET']);

  for (const data of [source('select'), { ...source(), id: foreignSource }, { ...source(), in_trash: true }]) {
    const guarded = new NotionNotePublisher(config, async (_url, init) => {
      assert.equal(init?.method, 'GET');
      return Response.json(data);
    });
    await assert.rejects(guarded.prepare(), code('conflict'));
  }
});

test('setup reconciles a lost schema write without another PATCH', async () => {
  const methods: string[] = [];
  let added = false;
  const publisher = new NotionNotePublisher(config, async (_url, init) => {
    methods.push(init?.method ?? '');
    if (init?.method === 'PATCH') {
      added = true;
      throw new TypeError('response lost');
    }
    return Response.json(source(added ? 'multi_select' : undefined));
  });
  await publisher.prepare();
  assert.deepEqual(methods, ['GET', 'PATCH', 'GET']);
});

test('publishes the complete Unicode body with native tags and without transcript fields', async () => {
  const note = { title: 'Expo · Жоба', body: 'x'.repeat(1999) + '🎯' + 'қ'.repeat(3999),
    tags: ['Жоба', 'Решение', 'Expo'], transcript: 'Private original for test' };
  let result: ReturnType<typeof page> | undefined;
  const publisher = new NotionNotePublisher(config, async (url, init) => {
    const path = new URL(String(url)).pathname;
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${config.token}`);
    assert.equal(new Headers(init?.headers).get('notion-version'), NOTION_API_VERSION);
    assert.equal(init?.redirect, 'error');
    const request = JSON.parse(String(init?.body));
    if (path === '/v1/pages') {
      assert.equal(init?.method, 'POST');
      assert.deepEqual(request.parent, { type: 'data_source_id', data_source_id: sourceId });
      assert.deepEqual(request.notifications, { mode: 'silent' });
      assert.equal(JSON.stringify(request).includes(note.transcript), false);
      const parts = request.properties[columns.body].rich_text as { text: { content: string } }[];
      assert.ok(parts.length > 1);
      assert.ok(parts.every(({ text }) => text.content.isWellFormed() && text.content.length <= 2000));
      assert.equal(parts.map(({ text }) => text.content).join(''), note.body);
      assert.deepEqual(request.properties.Tags, { multi_select: note.tags.map((name) => ({ name })) });
      result = page({ properties: { [columns.title]: { title: plain(note.title) },
        [columns.body]: { rich_text: parts.map(({ text }) => ({ plain_text: text.content })) },
        [columns.action]: { rich_text: plain(marker) }, Tags: request.properties.Tags } });
      return Response.json(result);
    }
    assert.equal(path, `/v1/data_sources/${sourceId}/query`);
    assert.deepEqual(request, { page_size: 2, result_type: 'page', filter: { property: columns.action, rich_text: { equals: marker } } });
    assert.ok(result);
    return list([result]);
  });
  await publisher.create(marker, note);
  assert.deepEqual(await publisher.find(marker), { id: firstPage, url: `https://app.notion.com/p/${compactId(firstPage)}`,
    marker, title: note.title, body: note.body, tags: note.tags });
});

test('exact reads reject conflicting markers, moved pages, archived pages, and incomplete results', async () => {
  const otherMarker = notionPublicationMarkerPrefix + '8'.repeat(64);
  const moved = page({ parent: { type: 'data_source_id', data_source_id: foreignSource } });
  const archived = page({ in_trash: true });
  const wrongMarker = page({ properties: { ...page().properties, [columns.action]: { rich_text: plain(otherMarker) } } });
  for (const response of [list([moved]), list([archived]), list([wrongMarker]), list([page(), page({ id: secondPage })]), list([page()], 'next')]) {
    const publisher = new NotionNotePublisher(config, async () => response);
    await assert.rejects(publisher.find(marker), code('conflict'));
  }
  const publisher = new NotionNotePublisher(config, async () => Response.json(page({ id: secondPage })));
  await assert.rejects(publisher.read(firstPage), code('conflict'));
  const absent = new NotionNotePublisher(config, async () => new Response(null, { status: 404 }));
  assert.equal(await absent.read(firstPage), null);
  await assert.rejects(absent.find(marker), code('unavailable'));
});

test('independent link reads ignore different parents, trashed blocks and other paragraphs', async () => {
  const cursors: (string | null)[] = [];
  const publisher = new NotionNotePublisher(config, async (url, init) => {
    const parsed = new URL(String(url));
    assert.equal(parsed.pathname, `/v1/blocks/${firstPage}/children`);
    if (init?.method === 'PATCH') {
      assert.deepEqual(JSON.parse(String(init.body)), { children: [{ object: 'block', type: 'paragraph', paragraph: { rich_text: [
        { type: 'text', text: { content: notionPublicationLinkLabel } }, { type: 'mention', mention: { type: 'page', page: { id: secondPage } } },
      ] } }], notifications: { mode: 'silent' } });
      return list([link()]);
    }
    assert.equal(init?.method, 'GET');
    const cursor = parsed.searchParams.get('start_cursor');
    cursors.push(cursor);
    return cursor ? list([link()]) : list([
      link({ from: secondPage }), link({ to: firstPage }), link({ label: 'Some other link' }), link({ trashed: true }),
    ], 'fixture cursor');
  });
  await publisher.appendLink(firstPage, secondPage);
  assert.equal(await publisher.hasLink(firstPage, secondPage), true);
  assert.deepEqual(cursors, [null, 'fixture cursor']);

  const endless = new NotionNotePublisher(config, async () => list([], 'repeated'));
  await assert.rejects(endless.hasLink(firstPage, secondPage), code('unavailable'));
});

test('a mutation gets one dispatch and preserves whether a retry is safe', async () => {
  const note = { title: 'Expo', body: 'Reviewed note', tags: ['Жоба'] };
  for (const status of [400, 401, 403, 404, 422, 429, 500, 503, 408, 409]) {
    let calls = 0;
    const publisher = new NotionNotePublisher(config, async () => {
      calls++;
      return new Response('private provider out-of-band data', { status, headers: { 'retry-after': '13' } });
    });
    const safe = [400, 401, 403, 404, 422, 429].includes(status);
    await assert.rejects(publisher.create(marker, note), (error: unknown) => error instanceof NotionPublicationError
      && error.code === (safe ? 'definite' : 'uncertain') && error.retryAfterSeconds === (status === 429 ? 13 : undefined)
      && !error.message.includes('private'));
    assert.equal(calls, 1);
  }
  const wrongResponse = new NotionNotePublisher(config, async () => Response.json({ object: 'wrong' }));
  await assert.rejects(wrongResponse.create(marker, note), code('uncertain'));
  const lost = new NotionNotePublisher(config, async () => { throw new TypeError('connection dropped'); });
  await assert.rejects(lost.appendLink(firstPage, secondPage), code('uncertain'));
  for (const error of [new NotionPublicationError('definite'), new JobLeaseLostError(), new SubscriptionInactiveError()]) {
    const guarded = new NotionNotePublisher(config, async () => { throw error; });
    await assert.rejects(guarded.create(marker, note), (caught: unknown) => caught === error);
  }
});
