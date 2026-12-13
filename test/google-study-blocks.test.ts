import assert from 'node:assert/strict';
import test from 'node:test';
import { GoogleApi } from '../src/google-api.js';

// Fictitious data only: a fake primary calendar in memory.
const planId = '0b0f6c1e-1111-4a4a-8888-000000000001';
const otherPlan = '0b0f6c1e-1111-4a4a-8888-000000000002';

type StoredEvent = Record<string, unknown> & { id: string; etag: string };

function fakeCalendar() {
  const events = new Map<string, StoredEvent>();
  const deleted: string[] = [];
  let version = 0;
  const api = new GoogleApi({
    accessToken: async () => 'demo', binding: 'demo-binding',
    request: async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const match = /^\/calendar\/v3\/calendars\/primary\/events(?:\/([^/]+))?$/u.exec(url.pathname);
      assert.ok(match, url.pathname);
      const id = match[1] ? decodeURIComponent(match[1]) : undefined;
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body)) as StoredEvent;
        if (events.has(body.id)) return new Response(null, { status: 409 });
        const stored = { ...body, status: 'confirmed', organizer: { self: true }, etag: `"v${++version}"` };
        events.set(body.id, stored);
        return Response.json(stored);
      }
      if (method === 'DELETE') {
        const stored = id ? events.get(id) : undefined;
        if (!stored) return new Response(null, { status: 404 });
        if (new Headers(init?.headers).get('if-match') !== stored.etag) return new Response(null, { status: 412 });
        events.delete(stored.id);
        deleted.push(stored.id);
        return new Response(null, { status: 204 });
      }
      if (id) return events.has(id) ? Response.json(events.get(id)) : new Response(null, { status: 404 });
      const tag = url.searchParams.get('privateExtendedProperty');
      const items = [...events.values()].filter((event) => {
        if (!tag) return true;
        const [key, value] = tag.split('=');
        return (event.extendedProperties as { private?: Record<string, string> } | undefined)?.private?.[key!] === value;
      });
      return Response.json(tag ? { items } : { accessRole: 'owner', timeZone: 'Asia/Almaty', items });
    },
  });
  return { api, events, deleted };
}

const block = (index: number, plan = planId) => ({
  planId: plan, index, title: `📚 Algorithms: topic ${index}`, timeZone: 'Asia/Almaty',
  start: `2026-12-20T1${index}:00:00+05:00`, end: `2026-12-20T1${index}:45:00+05:00`,
});

test('study blocks are written with the plan tag, a block marker and a derived id, and a retry finds the same block', async () => {
  const { api, events } = fakeCalendar();
  const first = await api.studyBlocks.create(block(0));
  assert.equal(first.planId, planId);
  assert.equal(first.index, 0);
  const stored = events.get(first.id)!;
  assert.deepEqual((stored.extendedProperties as { private: Record<string, string> }).private.brAInPlan, planId);
  assert.equal((stored.extendedProperties as { private: Record<string, string> }).private.brAInPlanBlock, '0');
  const retried = await api.studyBlocks.create(block(0));
  assert.equal(retried.id, first.id);
  assert.equal(events.size, 1);
  await api.studyBlocks.create(block(1, otherPlan));
  const listed = await api.studyBlocks.list(planId, '2026-12-19T00:00:00Z', '2026-12-21T00:00:00Z');
  assert.deepEqual(listed.map((entry) => entry.id), [first.id]);
});

test('a forged plan tag on a foreign event is never listed or deleted', async () => {
  const { api, events, deleted } = fakeCalendar();
  events.set('foreign1', {
    id: 'foreign1', etag: '"x"', summary: 'Exam', status: 'confirmed', organizer: { self: true },
    start: { dateTime: '2026-12-20T10:00:00+05:00' }, end: { dateTime: '2026-12-20T11:00:00+05:00' },
    extendedProperties: { private: { brAInPlan: planId, brAInPlanBlock: '0' } },
  });
  assert.deepEqual(await api.studyBlocks.list(planId, '2026-12-19T00:00:00Z', '2026-12-21T00:00:00Z'), []);
  assert.equal(await api.studyBlocks.remove({ id: 'foreign1', planId, index: 0 }), 'kept');
  assert.deepEqual(deleted, []);
  assert.ok(events.has('foreign1'));
});

test('removing a block keeps an edited one and deletes an unchanged one', async () => {
  const { api, events, deleted } = fakeCalendar();
  const kept = await api.studyBlocks.create(block(2));
  const removed = await api.studyBlocks.create(block(3));
  events.set(kept.id, { ...events.get(kept.id)!, summary: 'Moved by the owner' });
  assert.equal(await api.studyBlocks.remove(kept, kept), 'kept');
  assert.equal(await api.studyBlocks.remove(removed, removed), 'deleted');
  assert.equal(await api.studyBlocks.remove(removed, removed), 'gone');
  assert.deepEqual(deleted, [removed.id]);
});

test('study busy time marks brAIn study blocks and skips free events', async () => {
  const { api, events } = fakeCalendar();
  const own = await api.studyBlocks.create(block(4));
  events.set('lecture', {
    id: 'lecture', etag: '"l"', status: 'confirmed', start: { dateTime: '2026-12-20T09:00:00+05:00' },
    end: { dateTime: '2026-12-20T10:00:00+05:00' },
  });
  events.set('free', {
    id: 'free', etag: '"f"', status: 'confirmed', transparency: 'transparent', start: { dateTime: '2026-12-20T18:00:00+05:00' },
    end: { dateTime: '2026-12-20T19:00:00+05:00' },
  });
  const busy = await api.studyBlocks.busy('2026-12-19T00:00:00Z', '2026-12-21T00:00:00Z');
  assert.equal(busy.length, 2);
  assert.equal(busy[0]!.block, undefined);
  assert.equal(busy[1]!.block?.id, own.id);
});
