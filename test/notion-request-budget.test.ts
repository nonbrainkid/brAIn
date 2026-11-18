import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { createNotionBudgetedFetch, notionRequestSpacingMs } from '../src/notion-request-budget.js';

const key = Buffer.alloc(32, 9);
const url = 'https://api.notion.com/v1/pages';
const options = { method: 'POST', headers: { authorization: 'Bearer fixture-notion-secret' }, body: '{}' };

function fixture() {
  const clock = { now: 0 };
  const states = new Map<string, { next: number; cooldown: number }>();
  const parameters: unknown[][] = [];
  const db = { query: async (sql: string, values: unknown[]) => {
    parameters.push(values);
    const tokenKey = String(values[0]);
    const state = states.get(tokenKey);
    if (sql.includes('INSERT INTO notion_request_budget')) {
      assert.equal(values[1], notionRequestSpacingMs);
      if (state && Math.max(state.next, state.cooldown) > clock.now) return { rows: [], rowCount: 0 };
      states.set(tokenKey, { next: clock.now + Number(values[1]), cooldown: state?.cooldown ?? 0 });
      return { rows: [{ token_key: tokenKey }], rowCount: 1 };
    }
    if (sql.includes('AS wait_ms')) {
      return { rows: state ? [{ wait_ms: String(Math.max(0, state.next, state.cooldown) - clock.now) }] : [], rowCount: 1 };
    }
    assert.match(sql, /UPDATE notion_request_budget/);
    assert.ok(state);
    state.cooldown = Math.max(state.cooldown, values[2] ? Infinity : clock.now + Number(values[1]) * 1000);
    return { rows: [], rowCount: 1 };
  } } as unknown as Pick<Pool, 'query'>;
  const waits: number[] = [];
  const timing = {
    now: () => clock.now,
    sleep: async (milliseconds: number, signal?: AbortSignal) => {
      signal?.throwIfAborted();
      waits.push(milliseconds);
      clock.now += milliseconds;
      signal?.throwIfAborted();
    },
  };
  return { db, clock, states, parameters, waits, timing };
}

test('separate wrappers share token admission spacing and persist only keyed identity', async () => {
  const state = fixture();
  const requests: number[] = [];
  const request: typeof fetch = async (_input, init) => {
    assert.equal(new Headers(init?.headers).get('authorization'), options.headers.authorization);
    requests.push(state.clock.now);
    return Response.json({ ok: true });
  };
  const first = createNotionBudgetedFetch(state.db, key, request, state.timing);
  const second = createNotionBudgetedFetch(state.db, key, request, state.timing);
  await first(url, options);
  await second(url, options);
  await first(url, options);
  assert.deepEqual(requests, [0, 350, 700]);
  assert.deepEqual(state.waits, [350, 350]);
  assert.equal(state.states.size, 1);
  assert.equal(JSON.stringify(state.parameters).includes('fixture-notion-secret'), false);
  assert.match([...state.states.keys()][0]!, /^[0-9a-f]{64}$/u);
});

test('rate limits propagate across wrappers and reject excess queue waits without reserving future slots or replaying writes', async () => {
  const state = fixture();
  let calls = 0;
  const limited = new Response('provider details', { status: 429, headers: { 'retry-after': '120' } });
  const request: typeof fetch = async () => { calls += 1; return calls === 1 ? limited : Response.json({ ok: true }); };
  const first = createNotionBudgetedFetch(state.db, key, request, state.timing);
  const second = createNotionBudgetedFetch(state.db, key, request, state.timing);
  assert.equal(await first(url, options), limited);
  assert.equal(calls, 1);
  const stored = structuredClone([...state.states.values()][0]);
  const queued = await second(url, options);
  assert.equal(queued.status, 429);
  assert.equal(queued.headers.get('retry-after'), '120');
  assert.deepEqual([...state.states.values()][0], stored);
  assert.equal(calls, 1);
  assert.deepEqual(state.waits, []);
  state.clock.now = 120_000;
  assert.equal((await second(url, options)).status, 200);
  assert.equal(calls, 2);
});

test('refreshed bearer tokens have independent budgets', async () => {
  const state = fixture();
  let calls = 0;
  const request: typeof fetch = async () => {
    calls += 1;
    return new Response(null, { status: 429, headers: { 'retry-after': calls === 1 ? '60' : '2' } });
  };
  const budget = createNotionBudgetedFetch(state.db, key, request, state.timing);
  await budget(url, options);
  await budget(url, { ...options, headers: { authorization: 'Bearer refreshed-notion-secret' } });
  assert.equal(calls, 2);
  assert.equal(state.states.size, 2);
  assert.deepEqual([...state.states.values()].map((item) => item.cooldown), [60_000, 2000]);
});

test('overlapping throttled requests never lower an existing shared cooldown', async () => {
  const state = fixture();
  let firstResponse!: (value: Response) => void;
  const firstStarted = Promise.withResolvers<void>();
  const first = createNotionBudgetedFetch(state.db, key, async () => {
    firstStarted.resolve();
    return new Promise((resolve) => { firstResponse = resolve; });
  }, state.timing);
  const pending = first(url, options);
  await firstStarted.promise;
  const second = createNotionBudgetedFetch(state.db, key,
    async () => new Response(null, { status: 429, headers: { 'retry-after': '60' } }), state.timing);
  await second(url, options);
  firstResponse(new Response(null, { status: 429, headers: { 'retry-after': '2' } }));
  await pending;
  assert.equal([...state.states.values()][0]?.cooldown, 60_350);
});

test('an extreme Retry-After value blocks admission without overflowing or reducing the cooldown', async () => {
  const state = fixture();
  let requests = 0;
  const original = new Response(null, { status: 429, headers: { 'retry-after': '999999999999999999999999' } });
  const budget = createNotionBudgetedFetch(state.db, key, async () => { requests += 1; return original; }, state.timing);
  assert.equal(await budget(url, options), original);
  assert.equal([...state.states.values()][0]?.cooldown, Infinity);
  assert.equal((await budget(url, options)).status, 429);
  assert.equal(requests, 1);
});

test('aborted waits and lease guards stop dispatch, including after budget admission', async () => {
  const state = fixture();
  let requests = 0;
  const request: typeof fetch = async () => { requests += 1; return Response.json({ ok: true }); };
  const first = createNotionBudgetedFetch(state.db, key, request, state.timing);
  await first(url, options);
  const controller = new AbortController();
  const aborted = new Error('Cancelled');
  const waiting = createNotionBudgetedFetch(state.db, key, request, { ...state.timing,
    sleep: async (_milliseconds, signal) => { controller.abort(aborted); signal?.throwIfAborted(); },
  });
  await assert.rejects(waiting(url, { ...options, signal: controller.signal }), (error) => error === aborted);
  assert.equal(requests, 1);
  const count = state.parameters.length;
  await assert.rejects(first(url, { ...options, signal: controller.signal }), (error) => error === aborted);
  assert.equal(state.parameters.length, count);

  const leaseLost = new Error('Lease expired');
  const guarded = createNotionBudgetedFetch(state.db, key, request, { ...state.timing,
    beforeDispatch: async () => { assert.equal(state.clock.now, 350); throw leaseLost; },
  });
  await assert.rejects(guarded(url, options), (error) => error === leaseLost);
  assert.equal(requests, 1);
});

test('a request signal can cancel waiting on the database without dispatching an HTTP request', async () => {
  const controller = new AbortController();
  const cancelled = new Error('Deadline exceeded');
  let finish!: () => void;
  const db = { query: () => new Promise<void>((resolve) => { finish = resolve; }) } as unknown as Pick<Pool, 'query'>;
  const budget = createNotionBudgetedFetch(db, key, async () => assert.fail('Aborted request was dispatched'));
  const result = budget(url, { ...options, signal: controller.signal });
  controller.abort(cancelled);
  await assert.rejects(result, (error) => error === cancelled);
  finish();
});

test('fetch exceptions preserve their identity and overload responses are returned without an automatic retry', async () => {
  const state = fixture();
  const failure = new TypeError('Network failed');
  const request = createNotionBudgetedFetch(state.db, key, async () => { throw failure; }, state.timing);
  await assert.rejects(request(url, options), (error) => error === failure);

  const overload = new Response(null, { status: 529, headers: { 'retry-after': '4' } });
  const next = createNotionBudgetedFetch(state.db, key, async () => overload, state.timing);
  assert.equal(await next(url, options), overload);
  assert.equal([...state.states.values()][0]?.cooldown, 4350);
});
