import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readGeminiProviderError } from '../src/gemini-provider-error.js';

const now = Date.parse('2026-11-18T00:00:00.250Z');
const retry = (retryDelay: unknown) => ({ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay });
const quota = (violations: unknown[]) => ({ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations });
const response = (details: unknown[], headers?: HeadersInit) => Response.json({ error: { code: 429,
  message: 'private project-id or API key must stay inside the discarded body', details } }, { status: 429, headers });

test('prefers valid numeric and HTTP-date Retry-After over RetryInfo and keeps zero', async () => {
  assert.deepEqual(await readGeminiProviderError(response([retry('25s')], { 'retry-after': '4' }), now), { retryAfterSeconds: 4 });
  assert.deepEqual(await readGeminiProviderError(response([retry('25s')], { 'retry-after': 'Wed, 18 Nov 2026 00:00:10 GMT' }), now), { retryAfterSeconds: 10 });
  assert.deepEqual(await readGeminiProviderError(response([retry('25s')], { 'retry-after': '0' }), now), { retryAfterSeconds: 0 });
  assert.deepEqual(await readGeminiProviderError(response([retry('25s')], { 'retry-after': 'Tue, 17 Nov 2026 23:59:59 GMT' }), now), { retryAfterSeconds: 0 });
});

test('rounds protobuf fractional seconds upward and ignores invalid retry timing', async () => {
  assert.deepEqual(await readGeminiProviderError(response([retry('0.000000001s')]), now), { retryAfterSeconds: 1 });
  assert.deepEqual(await readGeminiProviderError(response([retry('45.216510794s')], { 'retry-after': '-2' }), now), { retryAfterSeconds: 46 });
  assert.deepEqual(await readGeminiProviderError(response([retry('7s')], { 'retry-after': '2026-11-18' }), now), { retryAfterSeconds: 7 });
  assert.deepEqual(await readGeminiProviderError(response([retry('6s')], { 'retry-after': 'Wed, 31 Feb 2026 00:00:00 GMT' }), now), { retryAfterSeconds: 6 });
  for (const invalid of [-5, '1e3s', '-1s', 'NaNs', '2ms', '2.1234567890s', '2s secret']) {
    assert.deepEqual(await readGeminiProviderError(response([retry(invalid)]), now), {});
  }
});

test('caps supplied retry durations without inventing a quota reset time', async () => {
  assert.deepEqual(await readGeminiProviderError(response([retry('315576000000s')]), now), { retryAfterSeconds: 86400 });
  assert.deepEqual(await readGeminiProviderError(response([], { 'retry-after': '99999999999999999999' }), now), { retryAfterSeconds: 86400 });
  assert.deepEqual(await readGeminiProviderError(response([quota([{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }])]), now), {
    quota: { violations: [{ window: 'day', unit: 'requests', quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] },
  });
});

test('returns only allowlisted day/minute request/token fields from QuotaFailure', async () => {
  const result = await readGeminiProviderError(response([quota([
    { quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests',
      quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '500',
      subject: 'projects/private-project', description: 'private-key', quotaDimensions: { project: 'private-project', model: 'gemini-test', location: 'global' } },
    { quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_input_token_count',
      quotaId: 'GenerateContentInputTokensPerModelPerMinute-FreeTier', quotaValue: 0 },
  ])]), now);
  assert.deepEqual(result, { quota: { violations: [
    { window: 'day', unit: 'requests', quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests', quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', limit: 500 },
    { window: 'minute', unit: 'tokens', quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_input_token_count', quotaId: 'GenerateContentInputTokensPerModelPerMinute-FreeTier', limit: 0 },
  ] } });
  assert.doesNotMatch(JSON.stringify(result), /private|project\/|gemini-test|global/);
});

test('unrecognized metadata stays unknown, conflicting known categories stay unknown, and numeric limits are bounded', async () => {
  const result = await readGeminiProviderError(response([
    { '@type': 'https://evil.example/google.rpc.RetryInfo', retryDelay: '300s' },
    quota([
      { quotaMetric: 'projects/private-id/requests', quotaId: 'private-id-per-day', quotaValue: '9007199254740992' },
      { quotaMetric: 'generate_content_free_tier_input_token_count', quotaId: 'GenerateRequestsPerDayPerMinutePerModel-FreeTier', quotaValue: -1 },
      { quotaValue: '2.5', description: 'secret' },
      { quotaMetric: 'generate_content_free_tier_requests\n', quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier\n' },
    ]),
  ]), now);
  assert.deepEqual(result, { quota: { violations: [
    { window: 'unknown', unit: 'unknown' },
    { window: 'unknown', unit: 'unknown', quotaMetric: 'generate_content_free_tier_input_token_count', quotaId: 'GenerateRequestsPerDayPerMinutePerModel-FreeTier' },
    { window: 'unknown', unit: 'unknown' },
    { window: 'unknown', unit: 'unknown' },
  ] } });
});

test('ignores malformed, HTML, and unknown details while preserving a valid retry header', async () => {
  assert.deepEqual(await readGeminiProviderError(new Response('<html>secret</html>', { status: 429, headers: { 'retry-after': '3' } }), now), { retryAfterSeconds: 3 });
  assert.deepEqual(await readGeminiProviderError(new Response('{truncated', { status: 429 }), now), {});
  assert.deepEqual(await readGeminiProviderError(response([null, 5, { '@type': 'unrecognized', retryDelay: '8s' }]), now), {});
  assert.deepEqual(await readGeminiProviderError(new Response(null, { status: 429 }), now), {});
});

test('cancels oversized streams even with misleading content length and skips oversized declared bodies', async () => {
  for (const declared of ['1', '9000']) {
    let cancelled = false;
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { pulls++; controller.enqueue(new Uint8Array(8193)); },
      cancel() { cancelled = true; },
    });
    const result = await readGeminiProviderError(new Response(stream, { status: 429, headers: { 'content-length': declared, 'retry-after': '8' } }), now);
    assert.deepEqual(result, { retryAfterSeconds: 8 });
    assert.equal(cancelled, true);
    assert.ok(pulls <= 2);
  }
});

test('finishes on a stalled body and safely discards stream errors', async () => {
  let cancelled = false;
  const stalled = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  assert.deepEqual(await readGeminiProviderError(new Response(stalled, { status: 429, headers: { 'retry-after': '2' } }), now), { retryAfterSeconds: 2 });
  assert.equal(cancelled, true);
  const broken = new ReadableStream<Uint8Array>({ pull() { throw new Error('private key or project'); } });
  assert.deepEqual(await readGeminiProviderError(new Response(broken, { status: 429 }), now), {});
});
