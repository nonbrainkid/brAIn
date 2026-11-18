import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import type { ChannelEvent } from '../src/channels.js';
import { buildUsageReport, parseModelRates, parseUsageSelection } from '../src/report-usage.js';
import { UsageLedger, type UsageTotals } from '../src/usage-ledger.js';

const selectedArgs = ['--provider', 'telegram', '--account', 'pilot-account', '--sender', '123000446777',
  '--from', '2026-11-01', '--to', '2026-11-17T19:00:00+05:00'];
const selection = parseUsageSelection(selectedArgs) ?? assert.fail('Missing report selection');
const model = 'gemini-3.5-flash-lite';
const usage: UsageTotals = {
  model, requests: 3, inputTokens: 500, inputTextTokens: 200, inputAudioTokens: 100, outputTokens: 50,
  thinkingTokens: 20, totalTokens: 570, voiceRequests: 1, recordedVoiceSeconds: 6,
};

test('selects WAHA direct contacts and official WhatsApp users without changing their ledger identity', () => {
  const senders = ['123456789@lid', '123456789@c.us', `${'7'.repeat(128)}@lid`, 'user:opaque-creator', `user:${'a'.repeat(256)}`];
  for (const sender of senders) {
    const chosen = parseUsageSelection(['--provider', 'whatsapp', '--account', 'waha:default', '--sender', sender,
      '--from', '2026-11-01', '--to', '2026-11-18']);
    assert.equal(chosen?.provider, 'whatsapp');
    assert.equal(chosen?.accountId, 'waha:default');
    assert.equal(chosen?.senderId, sender);
  }
});

test('rejects group addresses, unsupported JID domains, malformed contacts, controls and oversized identities', () => {
  const rejected = [
    '123456789@g.us', '123456789@s.whatsapp.net', '123456789@broadcast', 'status@broadcast',
    '@lid', '123abc@lid', '+123456789@c.us', '123456789@LID', '123456789@c.us.evil',
    '123456789@lid ', ' 123456789@lid', '123456789@lid\n', '123456789@c.us\r', '123\u0000456@lid',
    'user:creator\n', 'user:creator\u007f', 'user:', `${'7'.repeat(129)}@lid`, `${'7'.repeat(129)}@c.us`,
    `user:${'a'.repeat(257)}`,
  ];
  for (const sender of rejected) {
    assert.throws(() => parseUsageSelection(['--provider', 'whatsapp', '--account', 'waha:default', '--sender', sender,
      '--from', '2026-11-01', '--to', '2026-11-18']), /Invalid channel account or sender/);
  }
  for (const sender of ['123456789@lid', '123456789@c.us', 'user:creator', '0', '1'.repeat(21), '123456789\n']) {
    assert.throws(() => parseUsageSelection(['--provider', 'telegram', '--account', 'test-bot', '--sender', sender,
      '--from', '2026-11-01', '--to', '2026-11-18']), /Invalid channel account or sender/);
  }
});

test('uses a half-open UTC range and never includes account or sender IDs in the report', () => {
  assert.equal(selection.from.toISOString(), '2026-11-01T00:00:00.000Z');
  assert.equal(selection.to.toISOString(), '2026-11-17T14:00:00.000Z');
  const report = buildUsageReport(selection, [usage], parseModelRates());
  assert.equal(report.estimatedUsd, null);
  assert.equal(report.pricedSubtotalUsd, null);
  assert.equal(report.models[0]?.unpricedTokens, 570);
  const output = JSON.stringify(report);
  assert.ok(!output.includes(selection.senderId) && !output.includes(selection.accountId));
  assert.throws(() => parseUsageSelection([...selectedArgs.slice(0, -1), '2026-10-01']));
  assert.throws(() => parseUsageSelection([...selectedArgs.slice(0, -1), '2026-11-17T19:00:00']));
  assert.throws(() => parseUsageSelection(selectedArgs.map((part) => part === selection.senderId ? '@displayName' : part)));
  const whatsapp = selectedArgs.map((part) => part === 'telegram' ? 'whatsapp' : part === selection.senderId ? `user:${'a'.repeat(256)}` : part);
  assert.equal(parseUsageSelection(whatsapp)?.provider, 'whatsapp');
  assert.equal(parseUsageSelection(['--help']), null);
});

test('prices text, audio, and legacy input with equal rates, plus output and thinking', () => {
  const rates = parseModelRates('{"gemini-3.5-flash-lite":{"inputTextPerMillion":0.3,"inputAudioPerMillion":0.3,"outputPerMillion":2.5}}');
  const report = buildUsageReport(selection, [usage], rates);
  assert.equal(report.requests, 3);
  assert.equal(report.estimatedUsd, 0.000325);
  assert.equal(report.models[0]?.inputUnclassifiedTokens, 200);
  assert.equal(report.models[0]?.outputIncludingThinkingTokens, 70);
  assert.equal(report.models[0]?.recordedVoiceSeconds, 6);
  assert.equal(report.models[0]?.unpricedTokens, 0);
});

test('keeps legacy input and unknown models unpriced when rates cannot price them', () => {
  const rates = parseModelRates('{"gemini-3.5-flash-lite":{"inputTextPerMillion":1,"inputAudioPerMillion":2,"outputPerMillion":3}}');
  const other = { ...usage, model: 'otherwise-unconfigured' };
  const report = buildUsageReport(selection, [usage, other], rates);
  assert.equal(report.models[0]?.unpricedTokens, 200);
  assert.equal(report.models[0]?.estimatedUsd, null);
  assert.equal(report.models[1]?.pricedSubtotalUsd, null);
  assert.equal(report.estimatedUsd, null);
  assert.equal(report.pricedSubtotalUsd, 0.00061);
});

test('honors explicitly free rates and an explicit unclassified rate while marking empty history', () => {
  const rates = parseModelRates('{"gemini-3.5-flash-lite":{"inputTextPerMillion":0,"inputAudioPerMillion":0,"outputPerMillion":0}}');
  assert.equal(buildUsageReport(selection, [usage], rates).estimatedUsd, 0);
  assert.equal(buildUsageReport(selection, [], rates).estimatedUsd, null);
  const override = parseModelRates('{"gemini-3.5-flash-lite":{"inputTextPerMillion":1,"inputAudioPerMillion":2,"inputUnclassifiedPerMillion":0,"outputPerMillion":3}}');
  assert.equal(buildUsageReport(selection, [usage], override).estimatedUsd, 0.00061);
  assert.throws(() => parseModelRates('{"gemini-3.5-flash-lite":{"outputPerMillion":-1}}'));
  assert.throws(() => parseModelRates('{"gemini-3.5-flash-lite":{"outputPerMillion":"0"}}'));
});

test('records optional modality counters and reports only rows for the pseudonymous owner', async () => {
  const calls: { sql: string; args: unknown[] }[] = [];
  const pool = { query: async (sql: string, args: unknown[]) => {
    calls.push({ sql, args });
    return { rows: sql.includes('GROUP BY') ? [Object.fromEntries(Object.entries(usage).map(([key, value]) => [key, String(value)]))] : [] };
  } } as unknown as Pool;
  const ledger = new UsageLedger(pool, Buffer.alloc(32, 1));
  const event: ChannelEvent = {
    provider: selection.provider, accountId: selection.accountId, senderId: selection.senderId, chatId: selection.senderId,
    eventId: 'usage-test', receivedAt: selection.from.toISOString(), provenance: 'direct',
    input: { kind: 'voice', fileId: 'audio-reference', durationSeconds: 6 },
  };
  const record = { model, inputTokens: 500, inputTextTokens: 200, inputAudioTokens: 100, outputTokens: 50,
    thinkingTokens: 20, totalTokens: 570 };
  await ledger.record(event, record);
  await ledger.record(event, { ...record, inputTextTokens: 450 });
  const rows = await ledger.totals(selection, selection.from, selection.to);
  assert.deepEqual(rows, [usage]);
  const [valid, invalid, aggregate] = calls;
  assert.match(String(valid?.args[0]), /^[a-f0-9]{64}$/);
  assert.deepEqual(valid?.args.slice(-2), [200, 100]);
  assert.deepEqual(invalid?.args.slice(-2), [null, null]);
  assert.match(aggregate?.sql ?? '', /WHERE owner_key = \$1 AND recorded_at >= \$2 AND recorded_at < \$3/);
  assert.deepEqual(aggregate?.args, [valid?.args[0], selection.from, selection.to]);
});
