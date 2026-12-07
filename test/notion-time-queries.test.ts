import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import type { RecordKind } from '../src/agent-contracts.js';
import { NotionApi, NotionWorkspaceError } from '../src/notion-api.js';
import { runReminders } from '../src/reminders.js';

const sources = {
  meeting: '9ca38880-0c89-4648-848f-a938c4a74921', task: '5ad85962-b547-4d46-b152-5f8696128058',
  note: '24a62384-25b5-4eed-8008-4eb79e246563', person: 'f568bd69-69dc-438c-86f0-4a6229ad066d',
};
const personId = '976f3d21-15e7-473c-8f1b-83d113a14b60';
const config = { token: 'fixture-date-token', dataSourceIds: sources };
const richText = (value: string) => [{ plain_text: value }];

function fixture(kind: RecordKind, index: number, at: string, options: {
  name?: string; status?: 'Open' | 'Done' | 'Cancelled'; people?: string[]; id?: string; source?: string;
} = {}) {
  return {
    object: 'page', id: options.id ?? `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    parent: { type: 'data_source_id', data_source_id: options.source ?? sources[kind] },
    in_trash: false, last_edited_time: at,
    properties: {
      Name: { title: richText(options.name ?? 'Forecast with Asan') }, Details: { rich_text: [] },
      'brAIn Action ID': { rich_text: [] },
      ...(kind === 'person' ? { Aliases: { rich_text: richText('Asan') } } : {}),
      ...((kind === 'meeting' || kind === 'task') ? {
        [kind === 'meeting' ? 'When' : 'Due']: { date: { start: at } },
        Status: { select: { name: options.status ?? 'Open' } },
        People: { relation: (options.people ?? []).map((id) => ({ id })), has_more: false },
      } : {}),
    } as Record<string, any>,
  };
}
type Fixture = ReturnType<typeof fixture>;

// Match the observed provider defect: timestamp filter bounds are truncated to
// minutes. Returned dates retain their exact instant; the adapter must enforce it.
function minuteProvider(rows: Fixture[]) {
  const calls: Record<string, any>[] = [];
  const matches = (row: Fixture, filter?: Record<string, any>): boolean => {
    if (!filter) return true;
    if (filter.and) return filter.and.every((clause: Record<string, any>) => matches(row, clause));
    if (filter.or) return filter.or.some((clause: Record<string, any>) => matches(row, clause));
    const property = row.properties[filter.property];
    const date = filter.date ?? filter.last_edited_time;
    if (date) {
      const value = Date.parse(filter.timestamp ? row.last_edited_time : property?.date?.start ?? '');
      if (!Number.isFinite(value)) return false;
      return Object.entries(date).every(([operator, bound]) => {
        const minute = Math.floor(Date.parse(String(bound)) / 60_000) * 60_000;
        return operator === 'on_or_after' ? value >= minute : operator === 'before' && value < minute;
      });
    }
    if (filter.select) {
      const status = property?.select?.name;
      return filter.select.equals ? status === filter.select.equals
        : filter.select.does_not_equal ? status !== filter.select.does_not_equal : !status;
    }
    if (filter.relation) {
      const people: { id: string }[] = property?.relation ?? [];
      return filter.relation.contains ? people.some(({ id }) => id === filter.relation.contains) : people.length === 0;
    }
    const textFilter = filter.title ?? filter.rich_text;
    const value = (property?.title ?? property?.rich_text ?? []).map((part: { plain_text: string }) => part.plain_text).join('').toLowerCase();
    if (textFilter?.is_empty) return value.length === 0;
    if (textFilter?.does_not_contain !== undefined) return !value.includes(String(textFilter.does_not_contain).toLowerCase());
    return textFilter?.equals !== undefined ? value === String(textFilter.equals).toLowerCase()
      : textFilter?.contains !== undefined && value.includes(String(textFilter.contains).toLowerCase());
  };
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (init?.method === 'GET') {
      const row = rows.find((row) => url.pathname.endsWith(`/pages/${row.id}`));
      assert.ok(row);
      return Response.json(row);
    }
    assert.equal(init?.method, 'POST');
    const body = JSON.parse(String(init.body));
    calls.push(body);
    const source = /\/data_sources\/([^/]+)\/query$/.exec(url.pathname)?.[1];
    const found = rows.filter((row) => row.parent.data_source_id === source && matches(row, body.filter));
    found.sort((left, right) => {
      for (const sort of body.sorts ?? []) {
        const leftTime = Date.parse(sort.timestamp ? left.last_edited_time : left.properties[sort.property]?.date?.start ?? '');
        const rightTime = Date.parse(sort.timestamp ? right.last_edited_time : right.properties[sort.property]?.date?.start ?? '');
        const difference = (leftTime - rightTime) * (sort.direction === 'ascending' ? 1 : -1);
        if (difference) return difference;
      }
      return 0;
    });
    const start = Number(body.start_cursor ?? 0);
    const results = found.slice(start, start + body.page_size);
    const has_more = start + results.length < found.length;
    return Response.json({ results, has_more, next_cursor: has_more ? String(start + results.length) : null });
  };
  return { request, calls };
}

test('one-minute scheduler discovery finds the real-shaped meeting before its start', async () => {
  const row = fixture('meeting', 1, '2026-11-17T20:24:00+00:00');
  const provider = minuteProvider([row]);
  const messages: string[] = [];
  const statements: string[] = [];
  const pool = { query: async (sql: string) => { statements.push(sql); return { rowCount: 1 }; } } as unknown as Pool;
  await runReminders({ pool, workspace: new NotionApi(config, provider.request), timezone: 'Asia/Almaty', identity: 'fixture',
    reminderMinutes: 1, briefingTime: null, now: new Date('2026-11-17T20:23:30Z'),
    send: async (message) => { messages.push(message); } });
  assert.deepEqual(messages, ['Reminder: “Forecast with Asan” starts at 01:24.']);
  assert.equal(statements.length, 2);
  assert.deepEqual(provider.calls[0]?.filter.and.slice(0, 2), [
    { property: 'When', date: { on_or_after: '2026-11-17T20:23:00.000Z' } },
    { property: 'When', date: { before: '2026-11-17T20:25:00.000Z' } },
  ]);
});

test('agenda uses inclusive exact start and exclusive exact end after minute overfetch', async () => {
  const provider = minuteProvider([
    fixture('meeting', 1, '2026-11-17T20:23:29.999Z'), fixture('meeting', 2, '2026-11-17T20:23:30Z'),
    fixture('meeting', 3, '2026-11-18T01:24:29.999+05:00'), fixture('meeting', 4, '2026-11-17T20:24:30Z'),
    fixture('meeting', 5, '2026-11-17T20:24:00Z', { status: 'Cancelled' }),
  ]);
  const api = new NotionApi(config, provider.request);
  const found = await api.query({ query: 'agenda', start: '2026-11-17T20:23:30Z', end: '2026-11-17T20:24:30Z' });
  assert.deepEqual(found.map(({ id }) => id), [2, 3].map((index) => fixture('meeting', index, '').id));
  assert.equal((await api.query({ query: 'agenda', start: '2026-11-18T01:24:00+05:00', end: '2026-11-18T01:24:00.001+05:00' })).length, 0);
});

test('agenda continues past a full page of overfetched boundary rows without enlarging its output cap', async () => {
  const rows = Array.from({ length: 20 }, (_, index) => fixture('meeting', index, `2026-11-17T20:23:${String(index).padStart(2, '0')}Z`));
  rows.push(...Array.from({ length: 23 }, (_, index) => fixture('meeting', index + 20, `2026-11-17T20:24:${String(index).padStart(2, '0')}Z`)));
  const provider = minuteProvider(rows);
  const found = await new NotionApi(config, provider.request).query({ query: 'agenda', start: '2026-11-17T20:23:30Z', end: '2026-11-17T20:24:30Z' });
  assert.equal(found.length, 20);
  assert.equal(found[0]?.id, rows[20]?.id);
  assert.equal(provider.calls.length, 2);
  assert.equal(provider.calls[1]?.start_cursor, '20');
});

test('overdue tasks exclude the exact cutoff and completed tasks within a broadened minute', async () => {
  const provider = minuteProvider([
    fixture('task', 1, '2026-11-17T20:24:29.999Z'), fixture('task', 2, '2026-11-17T20:24:30Z'),
    fixture('task', 3, '2026-11-17T20:24:45Z'), fixture('task', 4, '2026-11-17T20:24:00Z', { status: 'Done' }),
  ]);
  const found = await new NotionApi(config, provider.request).query({ query: 'overdue', before: '2026-11-17T20:24:30Z' });
  assert.deepEqual(found.map(({ id }) => id), [fixture('task', 1, '').id]);
});

test('last-meeting pages past newer rows in the overfetched end minute and returns one exact result', async () => {
  const provider = minuteProvider([
    fixture('meeting', 1, '2026-11-17T20:24:59Z'), fixture('meeting', 2, '2026-11-17T20:24:30Z'),
    fixture('meeting', 3, '2026-11-17T20:24:29.999Z'), fixture('meeting', 4, '2026-11-17T20:23:00Z'),
  ]);
  const found = await new NotionApi(config, provider.request).query({ query: 'last-meeting', title: 'Asan', before: '2026-11-17T20:24:30Z' });
  assert.deepEqual(found.map(({ id }) => id), [fixture('meeting', 3, '').id]);
  assert.equal(provider.calls.length, 4); // One exact-contact lookup, then three meeting pages.
});

for (const kind of ['meeting', 'note'] as const) {
  test(`memory ${kind} date bounds page past boundary rows and enforce millisecond end`, async () => {
    const rows = Array.from({ length: 12 }, (_, index) => fixture(kind, index, '2026-11-17T20:24:00Z'));
    rows.push(fixture(kind, 12, '2026-11-17T20:24:30.001Z'), fixture(kind, 13, '2026-11-17T20:25:15.001Z'));
    const provider = minuteProvider(rows);
    const found = await new NotionApi(config, provider.request).searchMemory({ query: 'Forecast', kinds: [kind],
      start: '2026-11-17T20:24:30.001Z', end: '2026-11-17T20:25:15.001Z' });
    assert.deepEqual(found.map(({ id }) => id), [rows[12]!.id]);
    assert.ok(provider.calls.some((call) => call.start_cursor));
    const serialized = JSON.stringify(provider.calls[0]?.filter);
    assert.ok(serialized.includes('2026-11-17T20:24:00.000Z'));
    assert.ok(serialized.includes('2026-11-17T20:26:00.000Z'));
  });
}

test('upcoming contact lookup discards pre-request boundary rows and preserves exact alias and relation scope', async () => {
  const provider = minuteProvider([
    fixture('person', 1, '2026-11-17T00:00:00Z', { id: personId, name: 'Asan' }),
    fixture('meeting', 2, '2026-11-17T20:24:30.099Z', { people: [personId] }),
    fixture('meeting', 3, '2026-11-17T20:24:30.100Z', { people: [personId], name: 'Weekly sync' }),
  ]);
  const found = await new NotionApi(config, provider.request).findUpcomingMeetingsByPerson('Call with Asan', 'Asan', '2026-11-17T20:24:30.100Z');
  assert.deepEqual(found.map(({ id }) => id), [fixture('meeting', 3, '').id]);
});

test('filtered pagination rejects missing, repeated, and exhausted cursors instead of reporting no match', async () => {
  for (const mode of ['missing', 'repeated', 'budget'] as const) {
    let calls = 0;
    const api = new NotionApi(config, async () => {
      calls += 1;
      return Response.json({ results: [fixture('meeting', calls, '2026-11-17T20:23:00Z')], has_more: true,
        ...(mode === 'missing' ? {} : { next_cursor: mode === 'repeated' ? 'same' : String(calls) }) });
    });
    await assert.rejects(api.query({ query: 'agenda', start: '2026-11-17T20:23:30Z', end: '2026-11-17T20:24:30Z' }),
      (error) => error instanceof NotionWorkspaceError && error.code === 'conflict');
    assert.equal(calls, mode === 'missing' ? 1 : mode === 'repeated' ? 2 : 10);
  }
});

test('date overfetch still rejects a page outside the configured source', async () => {
  const api = new NotionApi(config, async () => Response.json({ results: [fixture('meeting', 1, '2026-11-17T20:24:00Z', { source: sources.task })], has_more: false }));
  await assert.rejects(api.query({ query: 'agenda', start: '2026-11-17T20:23:30Z', end: '2026-11-17T20:24:30Z' }),
    (error) => error instanceof NotionWorkspaceError && error.code === 'conflict');
});
