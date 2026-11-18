import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelUsage, PlannerInput } from '../src/agent-contracts.js';
import { BenchmarkProviderError, createBenchmarkPlanner, defaultBenchmarkModels } from '../src/benchmark-providers.js';

const input: PlannerInput = {
  content: { kind: 'text', text: 'Звонок с Асией завтра' },
  now: '2026-11-17T09:00:00.000Z',
  timezone: 'Asia/Almaty',
};
const apiKey = 'fixture-benchmark-key';
const responseSchema = { type: 'object', properties: { kind: { type: 'string' } } };
const buildPrompt = (value: PlannerInput) => `${value.now} ${value.timezone} Use the shared planner instructions.`;
const plan = { kind: 'clarify', question: 'На какое время?' };

function completion(value = JSON.stringify(plan), finish_reason = 'stop') {
  return { choices: [{ finish_reason, message: { role: 'assistant', content: value } }] };
}

test('DeepSeek uses the shared prompt and returns a validated plan and normalized usage', async () => {
  const usages: ModelUsage[] = [];
  const planner = createBenchmarkPlanner({
    provider: 'deepseek', apiKey, responseSchema, buildPrompt,
    request: async (url, init) => {
      assert.equal(String(url), 'https://api.deepseek.com/chat/completions');
      assert.equal(init?.redirect, 'error');
      assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${apiKey}`);
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, defaultBenchmarkModels.deepseek);
      assert.deepEqual(body.thinking, { type: 'disabled' });
      assert.deepEqual(body.response_format, { type: 'json_object' });
      assert.equal(body.stream, false);
      assert.ok(body.messages[0].content.startsWith(buildPrompt(input)));
      assert.ok(body.messages[0].content.includes(JSON.stringify(responseSchema)));
      assert.deepEqual(body.messages[1], { role: 'user', content: 'Звонок с Асией завтра' });
      return Response.json({ ...completion(), usage: {
        prompt_tokens: 20, completion_tokens: 12, total_tokens: 32,
        completion_tokens_details: { reasoning_tokens: 3 },
      } });
    },
  });

  assert.deepEqual(await planner.plan({ ...input, reportUsage: async (metrics) => { usages.push(metrics); } }), plan);
  assert.deepEqual(usages, [{
    model: defaultBenchmarkModels.deepseek, inputTokens: 20, inputTextTokens: 20, inputAudioTokens: 0,
    outputTokens: 9, thinkingTokens: 3, totalTokens: 32,
  }]);
});

test('Qwen uses a documented workspace endpoint and preserves earlier text and question roles', async () => {
  const planner = createBenchmarkPlanner({
    provider: 'qwen', apiKey, responseSchema, buildPrompt, qwenWorkspaceId: 'llm-example', qwenRegion: 'eu-central-1',
    model: 'qwen3.7-flash',
    request: async (url, init) => {
      assert.equal(String(url), 'https://llm-example.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions');
      assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${apiKey}`);
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, 'qwen3.7-flash');
      assert.equal(body.enable_thinking, false);
      assert.deepEqual(body.messages.slice(1), [
        { role: 'user', content: 'Звонок с Асией завтра' },
        { role: 'assistant', content: 'На какое время?' },
        { role: 'user', content: 'К 17:30' },
      ]);
      return Response.json(completion());
    },
  });

  assert.deepEqual(await planner.plan({ ...input, content: { kind: 'text', text: 'К 17:30' },
    earlierTurn: { content: input.content, question: 'На какое время?', receivedAt: input.now } }), plan);
});

test('Qwen defaults to the documented Singapore legacy host and pinned Flash model', async () => {
  const planner = createBenchmarkPlanner({
    provider: 'qwen', apiKey, responseSchema, buildPrompt,
    request: async (url, init) => {
      assert.equal(String(url), 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions');
      assert.equal(JSON.parse(String(init?.body)).model, 'qwen3.7-flash-2026-07-15');
      return Response.json(completion());
    },
  });
  assert.deepEqual(await planner.plan(input), plan);
});

test('Qwen rejects workspace IDs that cannot be a single DNS label and requires workspace IDs for newer regions', () => {
  const options = { provider: 'qwen', apiKey, responseSchema, buildPrompt } as const;
  assert.throws(() => createBenchmarkPlanner({ ...options, qwenWorkspaceId: 'test.evil.com/path' }), /Invalid Qwen workspace ID/);
  assert.throws(() => createBenchmarkPlanner({ ...options, qwenRegion: 'us-east-1' }), /requires a Model Studio workspace ID/);
});

test('both adapters reject current and earlier audio before any request is made', async () => {
  const audio = { kind: 'audio', mimeType: 'audio/ogg', bytes: new Uint8Array([1, 2, 3]) } as const;
  for (const provider of ['deepseek', 'qwen'] as const) {
    const planner = createBenchmarkPlanner({ provider, apiKey, responseSchema, buildPrompt,
      request: async () => assert.fail('Unsupported audio must not make a request') });
    await assert.rejects(planner.plan({ ...input, content: audio }), /supports text only/);
    await assert.rejects(planner.plan({ ...input,
      earlierTurn: { content: audio, question: 'What time?', receivedAt: input.now } }), /supports text only/);
  }
});

test('both adapters fail closed on blank, truncated, refused, tool-calling and semantically invalid plans', async () => {
  const invalid = [
    completion('   '),
    completion(JSON.stringify(plan), 'length'),
    { choices: [{ ...completion().choices[0], message: { role: 'assistant', content: JSON.stringify(plan), tool_calls: [{}] } }] },
    { choices: [{ ...completion().choices[0], message: { role: 'assistant', content: JSON.stringify(plan), refusal: 'Declined' } }] },
    completion('{"kind":"edit","recordKind":"meeting","title":"Existing","changes":{}}'),
  ];
  for (const provider of ['deepseek', 'qwen'] as const) {
    for (const payload of invalid) {
      const planner = createBenchmarkPlanner({ provider, apiKey, responseSchema, buildPrompt,
        request: async () => Response.json(payload) });
      await assert.rejects(planner.plan(input), /invalid proposal/);
    }
  }
});

test('rate limit metadata survives while provider bodies and transport errors stay redacted', async () => {
  const options = { provider: 'deepseek', apiKey, responseSchema, buildPrompt } as const;
  const limited = createBenchmarkPlanner({ ...options, request: async () => new Response(apiKey, {
    status: 429, headers: { 'retry-after': '12' },
  }) });
  await assert.rejects(limited.plan(input), (error: unknown) => error instanceof BenchmarkProviderError
    && error.status === 429 && error.retryAfterSeconds === 12 && !error.message.includes(apiKey) && error.cause === undefined);

  const unavailable = createBenchmarkPlanner({ ...options, request: async () => { throw new Error(apiKey); } });
  await assert.rejects(unavailable.plan(input), (error: unknown) => error instanceof BenchmarkProviderError
    && error.status === 503 && !error.message.includes(apiKey) && error.cause === undefined);
});
