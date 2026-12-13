import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import type { ChannelEvent } from '../src/channels.js';
import { ClarificationStore } from '../src/clarifications.js';

test('forwarded invite facts round-trip inside encrypted clarification data and are optional', async () => {
  type Stored = { request_key: string; payload: Buffer };
  const saved = new Map<string, Stored>();
  const pool = { query: async (sql: string, [owner, request, payload]: [string, string, Buffer?]) => {
    if (sql.includes('INSERT INTO pending_clarifications')) {
      assert.ok(payload);
      saved.set(owner, { request_key: request, payload });
      return { rows: [] };
    }
    assert.match(sql, /RETURNING request_key, payload/);
    const row = saved.get(owner);
    return { rows: row ? [row] : [] };
  } } as unknown as Pool;
  const store = new ClarificationStore(pool, Buffer.alloc(32, 7));
  const original: ChannelEvent = {
    provider: 'telegram', accountId: 'test-account', chatId: '1', senderId: '1', eventId: '2',
    provenance: 'direct', receivedAt: '2026-11-17T09:00:00Z', input: { kind: 'text', text: 'Add this meeting.' },
  };
  const forwardedMeetingText = 'Private team meeting tomorrow at 15:00.';
  const question = 'What date?';
  await store.save({ ...original, forwardedMeetingText }, question);
  const [stored] = saved.values();
  assert.ok(stored?.payload);
  assert.equal(stored.payload.includes(forwardedMeetingText), false);

  const followUp = { ...original, eventId: '3', input: { kind: 'text', text: 'Friday.' } } as const;
  assert.deepEqual(await store.claim(followUp), {
    input: original.input, receivedAt: original.receivedAt, question, sameRequest: false, forwardedMeetingText,
  });
  assert.equal(await store.claim({ ...followUp, senderId: '2' }), null);

  await store.save({ ...original, eventId: '4' }, question);
  assert.deepEqual(await store.claim({ ...followUp, eventId: '5' }), {
    input: original.input, receivedAt: original.receivedAt, question, sameRequest: false,
  });
});

test('a pending question stays answerable for the active exchange (one hour), not longer', async () => {
  const expiries: unknown[] = [];
  const pool = { query: async (sql: string, values: unknown[]) => {
    assert.match(sql, /statement_timestamp\(\) \+ make_interval\(mins => \$5\)/u);
    expiries.push(values[4]);
    return { rows: [] };
  } } as unknown as Pool;
  await new ClarificationStore(pool, Buffer.alloc(32, 7)).save({
    provider: 'telegram', accountId: 'test-account', chatId: '1', senderId: '1', eventId: '2',
    provenance: 'direct', receivedAt: '2026-11-17T09:00:00Z', input: { kind: 'text', text: 'Add a lab review.' },
  }, 'What time?');
  assert.deepEqual(expiries, [60]);
});
