import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import type { InboxJob } from '../src/inbox.js';
import { processWhatsAppJob } from '../src/whatsapp-pilot.js';

const job: InboxJob = {
  id: '100', leaseId: 'isolated-lease',
  event: {
    provider: 'whatsapp', accountId: 'test-account', eventId: 'test-event',
    senderId: '15550000000@c.us', chatId: '15550000000@c.us',
    receivedAt: '2026-11-17T17:00:00Z', provenance: 'direct',
    input: { kind: 'text', text: 'Synthetic meeting request' },
  },
};

async function exercise(renewals: boolean[]) {
  const calls = { plan: 0, reserve: 0, send: 0, complete: 0, retry: 0 };
  await processWhatsAppJob({
    job,
    inbox: {
      renew: async () => renewals.shift() ?? true,
      complete: async () => { calls.complete += 1; },
      retry: async () => { calls.retry += 1; return true; },
    },
    pool: { query: async () => { calls.reserve += 1; return { rowCount: 1, rows: [] }; } } as unknown as Pick<Pool, 'query'>,
    api: { sendText: async () => { calls.send += 1; } },
    replyFor: async () => { calls.plan += 1; return { text: 'Synthetic result' }; },
    isActive: async () => true,
  });
  return calls;
}

test('WhatsApp stops before processing when it no longer owns the job', async () => {
  assert.deepEqual(await exercise([false]), { plan: 0, reserve: 0, send: 0, complete: 0, retry: 0 });
});

test('WhatsApp discards a result if ownership was lost during processing', async () => {
  assert.deepEqual(await exercise([true, false]), { plan: 1, reserve: 0, send: 0, complete: 0, retry: 0 });
});

test('WhatsApp does not send after losing its lease during reply reservation', async () => {
  assert.deepEqual(await exercise([true, true, false]), { plan: 1, reserve: 1, send: 0, complete: 0, retry: 0 });
});

test('WhatsApp sends and completes a result while the lease remains owned', async () => {
  assert.deepEqual(await exercise([true, true, true, true]), { plan: 1, reserve: 1, send: 1, complete: 1, retry: 0 });
});
