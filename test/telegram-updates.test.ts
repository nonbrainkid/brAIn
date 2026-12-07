import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pollTelegramBatch, TelegramPollError, type TelegramPollFailure } from '../src/telegram-updates.js';

const update = (id: number) => ({ update_id: id, message: {
  chat: { id: 123, type: 'private' }, from: { id: 123 }, date: 1_800_000_000, text: 'Add a meeting Friday at 15:00',
} });
const fixture = { token: '123:fake', account: 'sandbox', enqueue: async () => assert.fail('Unexpected enqueue') };

function pollFailure(reason: TelegramPollFailure, status?: number, retryAfterSeconds?: number) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof TelegramPollError);
    assert.equal(error.reason, reason);
    assert.equal(error.status, status);
    assert.equal(error.retryAfterSeconds, retryAfterSeconds);
    assert.equal(error.message, `Telegram poll failed (${reason})`);
    assert.equal(error.cause, undefined);
    return true;
  };
}

test('polling enqueues updates in order and advances only past persisted or unsupported updates', async () => {
  const ids: string[] = [];
  const next = await pollTelegramBatch({ token: '123:fake', account: 'sandbox', offset: 17,
    enqueue: async (item) => { ids.push(item.eventId); },
    request: async (url, init) => {
      assert.equal(new URL(String(url)).pathname, '/bot123:fake/getUpdates');
      assert.equal(JSON.parse(String(init?.body)).offset, 17);
      assert.equal(JSON.parse(String(init?.body)).timeout, 25);
      return Response.json({ ok: true, result: [update(19), update(17), { update_id: 20, unsupported: true }] });
    },
  });
  assert.deepEqual(ids, ['123:17', '123:19']);
  assert.equal(next, 21);
});

test('the same provider update ID is distinct across bots with a shared logical account', async () => {
  const events: [string, string][] = [];
  for (const token of ['123:fake', '123:rotated', '456:fake']) {
    await pollTelegramBatch({ ...fixture, token,
      enqueue: async ({ accountId, eventId }) => { events.push([accountId, eventId]); },
      request: async () => Response.json({ ok: true, result: [update(42)] }),
    });
  }
  assert.deepEqual(events, [['sandbox', '123:42'], ['sandbox', '123:42'], ['sandbox', '456:42']]);
});

test('idle polls succeed without enqueueing or producing an offset', async () => {
  assert.equal(await pollTelegramBatch({ ...fixture,
    request: async () => Response.json({ ok: true, result: [] }),
  }), undefined);
});

test('poll transport failures discard the originating error and do not invent an HTTP status', async () => {
  await assert.rejects(pollTelegramBatch({ ...fixture, request: async () => {
    throw new Error('Private fixture 123:fake');
  } }), pollFailure('transport'));
});

test('the client deadline and caller shutdown have distinct reasons', async (t) => {
  const ownDeadline = new AbortController();
  const secondDeadline = new AbortController();
  const deadlines = [ownDeadline, secondDeadline];
  t.mock.method(AbortSignal, 'timeout', (milliseconds: number) => {
    assert.equal(milliseconds, 31_000);
    return deadlines.shift()!.signal;
  });
  await assert.rejects(pollTelegramBatch({ ...fixture, request: async () => {
    ownDeadline.abort();
    throw new Error('deadline fixture');
  } }), pollFailure('timeout'));

  const caller = new AbortController();
  await assert.rejects(pollTelegramBatch({ ...fixture, signal: caller.signal, request: async () => {
    caller.abort();
    throw new Error('caller shutdown fixture');
  } }), pollFailure('aborted'));
});

test('body stream failures and malformed replies retain the genuine HTTP status', async () => {
  const stream = new ReadableStream({ pull(controller) { controller.error(new Error('Private response fixture')); } });
  await assert.rejects(pollTelegramBatch({ ...fixture, request: async () => new Response(stream) }), pollFailure('body', 200));
  await assert.rejects(pollTelegramBatch({ ...fixture, request: async () => new Response('Private non-JSON fixture') }), pollFailure('response', 200));
  await assert.rejects(pollTelegramBatch({ ...fixture, request: async () => Response.json({ ok: true }) }), pollFailure('response', 200));
});

test('API failures preserve terminal status and retry-after without exposing provider fields', async () => {
  await assert.rejects(pollTelegramBatch({ ...fixture, request: async () => new Response('Private provider fixture', { status: 409 }) }),
    pollFailure('http', 409));
  await assert.rejects(pollTelegramBatch({ ...fixture, request: async () => Response.json({
    ok: false, error_code: 429, parameters: { retry_after: 37 }, description: 'Private provider fixture',
  }) }), pollFailure('http', 429, 37));
});

test('does not return an advanced offset when durable enqueue fails', async () => {
  await assert.rejects(pollTelegramBatch({ token: '123:fake', account: 'sandbox',
    enqueue: async () => { throw new Error('Inbox unavailable'); },
    request: async () => Response.json({ ok: true, result: [update(17)] }),
  }), /Inbox unavailable/);
});
