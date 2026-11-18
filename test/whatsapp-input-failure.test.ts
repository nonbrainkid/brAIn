import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { agentMessages } from '../src/agent-messages.js';
import { GeminiPlannerError } from '../src/gemini.js';
import type { Inbox, InboxJob } from '../src/inbox.js';
import { NotionWorkspaceError } from '../src/notion-mcp.js';
import { WahaMediaError } from '../src/waha.js';
import { WhatsAppAgentError } from '../src/whatsapp-agent.js';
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

function scenario(options: {
  error?: Error; canRetry?: boolean; active?: boolean; renewals?: boolean[];
  voice?: boolean; sendError?: Error;
} = {}) {
  const calls = { plan: 0, reserve: 0, send: [] as string[], complete: 0, active: 0,
    retry: [] as Array<Parameters<Inbox['retry']>> };
  let reserved = false;
  const renewals = [...(options.renewals ?? [])];
  const failure = options.error ?? new GeminiPlannerError('Private provider diagnostic', 429, 35485);
  const run = () => processWhatsAppJob({
    job: options.voice ? { ...job, event: { ...job.event, input: { kind: 'voice', fileId: 'synthetic-voice', durationSeconds: 5 } } } : job,
    inbox: {
      renew: async () => renewals.shift() ?? true,
      complete: async () => { calls.complete += 1; },
      retry: async (...args) => { calls.retry.push(args); return options.canRetry ?? false; },
    },
    pool: { query: async () => {
      calls.reserve += 1;
      const rowCount = reserved ? 0 : 1;
      reserved = true;
      return { rowCount, rows: [] };
    } } as unknown as Pick<Pool, 'query'>,
    api: { sendText: async (chatId, text) => {
      assert.equal(chatId, job.event.chatId);
      calls.send.push(text);
      if (options.sendError) throw options.sendError;
    } },
    replyFor: async () => { calls.plan += 1; throw failure; },
    isActive: async () => { calls.active += 1; return options.active ?? true; },
  });
  return { calls, run };
}

test('WhatsApp acknowledges a daily planning quota when the input cannot be retried in time', async () => {
  const { calls, run } = scenario();
  await run();
  assert.deepEqual(calls.retry, [[job.id, job.leaseId, 35485, { keepLeaseIfExhausted: true }]]);
  assert.deepEqual(calls.send, [agentMessages().inputUnavailable]);
  assert.equal(calls.plan, 1);
  assert.equal(calls.reserve, 1);
  assert.equal(calls.complete, 1);
  assert.equal(calls.active, 1);
  assert.ok(!calls.send[0]!.includes('Private provider diagnostic'));
});

test('WhatsApp schedules an available planning retry without reserving or sending a failure reply', async () => {
  const { calls, run } = scenario({ error: new GeminiPlannerError('Transient provider failure', 503, 7), canRetry: true });
  await run();
  assert.deepEqual(calls.retry, [[job.id, job.leaseId, 7, { keepLeaseIfExhausted: true }]]);
  assert.equal(calls.reserve, 0);
  assert.deepEqual(calls.send, []);
  assert.equal(calls.complete, 0);
  assert.equal(calls.active, 0);
});

test('WhatsApp rechecks inactive access before the terminal input-failure reply', async () => {
  const { calls, run } = scenario({ active: false });
  await run();
  assert.deepEqual(calls.send, [agentMessages().inactive]);
  assert.equal(calls.complete, 1);
});

test('WhatsApp sends no terminal input-failure reply after losing its lease', async () => {
  const { calls, run } = scenario({ renewals: [true, true, false] });
  await run();
  assert.equal(calls.retry.length, 1);
  assert.equal(calls.reserve, 0);
  assert.deepEqual(calls.send, []);
  assert.equal(calls.complete, 0);
});

test('WhatsApp does not replay an uncertain send of the terminal input-failure reply', async (context) => {
  const errors: string[] = [];
  context.mock.method(console, 'error', (message: unknown) => errors.push(String(message)));
  const { calls, run } = scenario({ sendError: new WhatsAppAgentError('Uncertain send diagnostic', undefined, undefined, true) });
  await run();
  await run(); // A durable reply reservation rejects even an erroneously replayed job.
  assert.deepEqual(calls.send, [agentMessages().inputUnavailable]);
  assert.equal(calls.complete, 1);
  assert.equal(calls.retry.length, 2);
  assert.ok(calls.retry.every((args) => args[3]?.keepLeaseIfExhausted));
  assert.equal(errors.length, 1);
  assert.ok(!errors[0]!.includes('Uncertain send diagnostic'));
});

test('WhatsApp does not replan after the terminal failure acknowledgement is explicitly throttled', async (context) => {
  context.mock.method(console, 'error', () => undefined);
  const { calls, run } = scenario({ sendError: new WhatsAppAgentError('Send rejected', 429, 2) });
  await run();
  assert.equal(calls.retry.length, 1); // Only the pre-send input retry was attempted.
  assert.equal(calls.complete, 1);
  assert.deepEqual(calls.send, [agentMessages().inputUnavailable]);
});

test('WhatsApp bounds voice-download retries without treating other-route failures as input failures', async () => {
  const voice = scenario({ error: new WahaMediaError('Voice download failed', 503, 4), voice: true });
  await voice.run();
  assert.deepEqual(voice.calls.retry, [[job.id, job.leaseId, 4, { keepLeaseIfExhausted: true }]]);
  assert.deepEqual(voice.calls.send, [agentMessages().inputUnavailable]);
  const other = scenario({ error: new WahaMediaError('Unrelated operation failed', 503, 4) });
  await other.run();
  assert.deepEqual(other.calls.retry, [[job.id, job.leaseId, 4]]);
  assert.deepEqual(other.calls.send, []);
});

test('WhatsApp preserves the existing recovery path for an ambiguous Notion mutation outcome', async () => {
  const { calls, run } = scenario({ error: new NotionWorkspaceError('unknown') });
  await run();
  assert.deepEqual(calls.retry, [[job.id, job.leaseId, undefined]]);
  assert.equal(calls.reserve, 0);
  assert.deepEqual(calls.send, []);
  assert.equal(calls.complete, 0);
});
