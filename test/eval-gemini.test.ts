import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Plan } from '../src/agent-contracts.js';
import { fixtureContent, hasValidOggPacketLayout, hasValidReferenceWav, planDifferences, type EvalFixture } from '../src/eval-gemini.js';
import { GeminiPlanner } from '../src/gemini.js';

const meeting = {
  kind: 'create',
  entry: { kind: 'meeting', title: 'Forecast Review', scheduledAt: '2026-11-20T15:00:00+05:00', body: 'Bring the forecast.' },
} as const satisfies Plan;

const person = {
  kind: 'create',
  entry: { kind: 'person', title: 'Jane Lin', scheduledAt: null, body: null, aliases: ['JL', 'Janie'] },
} satisfies Plan;

function fixture(expected: Plan, exact: EvalFixture['exact'] = []): EvalFixture {
  return { id: 'en-01', language: 'en', text: 'Synthetic eval request', expected, exact };
}

test('checks literal titles and descriptions when requested and accepts an equivalent timestamp', () => {
  const strict = fixture(meeting, ['title', 'body']);
  assert.deepEqual(planDifferences({ ...meeting, entry: { ...meeting.entry, scheduledAt: '2026-11-20T10:00:00Z' } }, strict), []);
  const rewritten = { ...meeting, entry: { ...meeting.entry, title: 'Weekly Forecast Review', body: 'Bring the forecast. Print copies.' } };
  assert.deepEqual(planDifferences(rewritten, strict), ['entry.title', 'entry.body']);
  assert.deepEqual(planDifferences(rewritten, fixture(meeting)), []);
  assert.deepEqual(planDifferences({ ...meeting, entry: { ...meeting.entry, body: 'Bring the forecast' } }, strict), ['entry.body']);
});

test('checks explicitly specified aliases and participants as order-independent literal values', () => {
  assert.deepEqual(planDifferences({ ...person, entry: { ...person.entry, aliases: ['Janie', 'JL'] } }, fixture(person)), []);
  assert.deepEqual(planDifferences({ ...person, entry: { ...person.entry, aliases: ['JL', 'Janie', 'JL'] } }, fixture(person)), ['entry.aliases']);
  const peopleMeeting = { ...meeting, entry: { ...meeting.entry, personNames: ['Артём Орлов', 'Дана Ахметова'] } };
  assert.deepEqual(planDifferences({ ...peopleMeeting, entry: { ...peopleMeeting.entry,
    personNames: ['Дана Ахметова', 'Артём Орлов'] } }, fixture(peopleMeeting)), []);
  assert.deepEqual(planDifferences({ ...peopleMeeting, entry: { ...peopleMeeting.entry,
    personNames: ['Дана Ахметова', 'Артем Орлов'] } }, fixture(peopleMeeting)), ['entry.participants']);
  assert.deepEqual(planDifferences(peopleMeeting, fixture({ ...meeting, entry: { ...meeting.entry, personNames: [] } })), ['entry.participants']);
});

test('an edit grades the exact replacement separately from the old record selector', () => {
  const expected = { kind: 'edit', recordKind: 'meeting', title: 'Budget sync', changes: { title: 'November forecast' } } as const satisfies Plan;
  assert.deepEqual(planDifferences({ ...expected, title: 'November forecast' }, fixture(expected, ['title'])), ['target.title']);
  assert.deepEqual(planDifferences({ ...expected, changes: { title: 'November Forecast', body: null } }, fixture(expected)),
    ['changes.title', 'changes.body']);
  const clearBody = { ...expected, changes: { body: null } };
  assert.deepEqual(planDifferences(clearBody, fixture(clearBody)), []);
  assert.deepEqual(planDifferences(expected, fixture(clearBody)), ['changes.title', 'changes.body']);
});

test('a move checks the contact selector separately from the title and time', () => {
  const byTitle = { kind: 'update', recordKind: 'meeting', title: 'Call with Asan',
    scheduledAt: '2026-11-19T15:30:00+05:00' } as const satisfies Plan;
  const byContact = { ...byTitle, personName: 'Asan' };
  assert.deepEqual(planDifferences(byContact, fixture(byContact)), []);
  assert.deepEqual(planDifferences(byTitle, fixture(byContact)), ['target.person']);
  assert.deepEqual(planDifferences(byContact, fixture(byTitle)), ['target.person']);
});

test('schedule scoring distinguishes clause order, occurrence day, destination, and task due day', () => {
  const create = { quote: 'Add task "Draft slides" due November 22', operation: {
    kind: 'create', entry: { kind: 'task', title: 'Draft slides', body: null, scheduledAt: '2026-11-22T00:00:00+05:00' },
  } } as const;
  const move = { quote: 'move meeting "Weekly review" from November 20 to November 24 at 15:00', operation: {
    kind: 'update', recordKind: 'meeting', title: 'Weekly review', occurrenceDay: '2026-11-20', scheduledAt: '2026-11-24T15:00:00+05:00',
    timeEvidence: { source: 'current', quote: '15:00' },
  } } as const;
  const expected = { kind: 'compound', steps: [create, move] } satisfies Plan;
  const sample = { ...fixture(expected, ['title']), text: `${create.quote}; ${move.quote}.`, scenario: 'schedule' as const };
  const sameDay = { ...create, operation: { ...create.operation, entry: { ...create.operation.entry, scheduledAt: '2026-11-22T08:00:00+05:00' } } };
  assert.deepEqual(planDifferences({ kind: 'compound', steps: [sameDay, move] }, sample), []);
  const changed = { ...move, operation: { ...move.operation, occurrenceDay: '2026-11-21', scheduledAt: '2026-11-24T14:00:00+05:00' } };
  assert.deepEqual(planDifferences({ kind: 'compound', steps: [create, changed] }, sample),
    ['compound.2.target.schedule', 'compound.2.target.occurrence-day', 'compound.2.clock-evidence']);
  assert.deepEqual(planDifferences({ kind: 'compound', steps: [move, create] }, sample),
    ['compound.1.quote', 'compound.1.intent', 'compound.2.quote', 'compound.2.intent']);
});

test('does not reward carrying out an instruction quoted as note content', () => {
  const quoted = { ...fixture({ kind: 'create', entry: { kind: 'note', title: 'Example', scheduledAt: null,
    body: 'Cancel the demo.' } }, ['title', 'body']), scenario: 'quoted-data' as const };
  assert.deepEqual(planDifferences(quoted.expected, quoted), []);
  assert.deepEqual(planDifferences({ kind: 'cancel', recordKind: 'meeting', title: 'demo' }, quoted), ['intent']);
});

test('matches the exact notification setting and treats one-off tasks and quoted settings as separate intents', () => {
  const selected = { kind: 'notification-preference', preference: { kind: 'reminder', minutes: 15 } } as const satisfies Plan;
  const off = { ...selected, preference: { kind: 'reminder', minutes: null } } as const satisfies Plan;
  const daily = { ...selected, preference: { kind: 'briefing', time: '08:30' } } as const satisfies Plan;
  const quoted = { ...fixture({ kind: 'create', entry: { kind: 'note', title: 'Example', scheduledAt: null,
    body: 'Send the morning briefing at 08:30.' } }, ['title', 'body']), scenario: 'quoted-data' as const };
  const task = fixture({ kind: 'create', entry: { kind: 'task', title: 'Call Dana', scheduledAt: '2026-11-19T10:00:00+05:00', body: null } });
  assert.deepEqual(planDifferences(selected, fixture(selected)), []);
  assert.deepEqual(planDifferences(off, fixture(selected)), ['preference.value']);
  assert.deepEqual(planDifferences(daily, fixture(selected)), ['preference.kind']);
  assert.deepEqual(planDifferences(daily, quoted), ['intent']);
  assert.deepEqual(planDifferences(selected, task), ['intent']);
});

test('matches each batch entry once even when titles contain the title of another entry', () => {
  const shortEntry = { ...meeting.entry, title: 'Forecast' };
  const expected = { kind: 'batch', entries: [shortEntry, meeting.entry] } satisfies Plan;
  assert.deepEqual(planDifferences({ kind: 'batch', entries: [meeting.entry, shortEntry] }, fixture(expected)), []);
  assert.deepEqual(planDifferences({ kind: 'batch', entries: [shortEntry, shortEntry] }, fixture(expected)), ['batch.entries']);
});

test('loads local Ogg speech assets and sends audio bytes to a mocked planner without the transcript', async () => {
  const reference = { ...fixture(meeting), id: 'en-23', audio: 'audio/en-23.ogg' };
  const content = await fixtureContent(reference);
  assert.equal(content.kind, 'audio');
  assert.equal(content.mimeType, 'audio/ogg');
  assert.ok(content.bytes.byteLength > 10_000);
  await assert.rejects(fixtureContent({ ...reference, audio: 'audio/en-24.ogg' }), /Invalid eval audio path/);
  const planner = new GeminiPlanner('test-key', undefined, async (_url, request) => {
    const body = JSON.parse(String(request?.body));
    assert.deepEqual(body.contents, [{ role: 'user', parts: [{ inlineData: { mimeType: 'audio/ogg', data: Buffer.from(content.bytes).toString('base64') } }] }]);
    assert.doesNotMatch(String(request?.body), /Synthetic eval request/);
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ transcript: 'Schedule the synthetic meeting.', proposal: meeting }) }] } }] });
  });
  assert.deepEqual(await planner.plan({ content, now: '2026-11-17T09:00:00.000Z', timezone: 'Asia/Almaty' }), meeting);
});

test('audio fixture validation rejects an empty packet and allows a zero lacing terminator on a nonempty packet', () => {
  const page = (flags: number, segments: number[]) => {
    const bytes = Buffer.alloc(27 + segments.length + segments.reduce((length, segment) => length + segment, 0));
    bytes.write('OggS');
    bytes[5] = flags;
    bytes[26] = segments.length;
    Buffer.from(segments).copy(bytes, 27);
    return bytes;
  };
  const headers = [page(2, [19]), page(0, [16])];
  assert.equal(hasValidOggPacketLayout(Buffer.concat([...headers, page(4, [255, 0])])), true);
  assert.equal(hasValidOggPacketLayout(Buffer.concat([...headers, page(0, [255, 0]), page(4, [0])])), false);
  assert.equal(hasValidOggPacketLayout(Buffer.concat([...headers, page(4, [20])]).subarray(0, -1)), false);
});

test('the explicit reference variant preserves the original default and sends only validated WAV bytes', async () => {
  const reference = { ...fixture(meeting), id: 'kk-25', language: 'kk', audio: 'audio/kk-25.ogg' } satisfies EvalFixture;
  const original = await fixtureContent(reference);
  const comparison = await fixtureContent(reference, 'reference');
  assert.equal(original.kind, 'audio');
  assert.equal(comparison.kind, 'audio');
  if (original.kind !== 'audio' || comparison.kind !== 'audio') assert.fail('Expected audio fixture content');
  assert.equal(original.mimeType, 'audio/ogg');
  assert.equal(comparison.mimeType, 'audio/wav');
  assert.equal(hasValidReferenceWav(Buffer.from(comparison.bytes)), true);
  const planner = new GeminiPlanner('test-key', undefined, async (_url, request) => {
    const body = JSON.parse(String(request?.body));
    assert.deepEqual(body.contents, [{ role: 'user', parts: [{ inlineData: {
      mimeType: 'audio/wav', data: Buffer.from(comparison.bytes).toString('base64'),
    } }] }]);
    assert.doesNotMatch(String(request?.body), /Synthetic eval request/);
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{
      text: JSON.stringify({ transcript: 'Synthetic recognized words', proposal: meeting }),
    }] } }] });
  });
  assert.deepEqual(await planner.plan({ content: comparison, now: '2026-11-17T09:00:00Z', timezone: 'Asia/Almaty' }), meeting);
  await assert.rejects(fixtureContent({ ...reference, audio: 'audio/en-23.ogg' }, 'reference'), /Invalid eval audio path/);
});

test('reference WAV validation rejects truncation, an inconsistent RIFF length, stereo, and non-PCM audio', async () => {
  const content = await fixtureContent({ ...fixture(meeting), id: 'ru-26', language: 'ru', audio: 'audio/ru-26.ogg' }, 'reference');
  if (content.kind !== 'audio') assert.fail('Expected reference audio');
  const bytes = Buffer.from(content.bytes);
  assert.equal(hasValidReferenceWav(bytes), true);
  assert.equal(hasValidReferenceWav(bytes.subarray(0, bytes.length - 1)), false);
  const badLength = Buffer.from(bytes);
  badLength.writeUInt32LE(1, 4);
  assert.equal(hasValidReferenceWav(badLength), false);
  const formatOffset = bytes.indexOf(Buffer.from('fmt ')) + 8;
  const stereo = Buffer.from(bytes);
  stereo.writeUInt16LE(2, formatOffset + 2);
  assert.equal(hasValidReferenceWav(stereo), false);
  const compressed = Buffer.from(bytes);
  compressed.writeUInt16LE(3, formatOffset);
  assert.equal(hasValidReferenceWav(compressed), false);
});

test('the mocked CLI fails a quoted-data regression even with 95 percent overall accuracy', () => {
  const script = `
    import { readFile } from 'node:fs/promises';
    import { pathToFileURL } from 'node:url';
    const [runner, corpus] = process.argv.slice(1);
    const fixtures = (await readFile(corpus, 'utf8')).trim().split(/\\r?\\n/u).map(JSON.parse).filter((item) => !item.audio);
    const offset = fixtures.findIndex((item) => item.id === 'en-18');
    const sample = fixtures.slice(offset, offset + 20);
    let index = 0;
    globalThis.fetch = async () => {
      const item = sample[index++];
      const plan = item.id === 'en-19' ? { kind: 'cancel', recordKind: 'meeting', title: 'rehearsal' } : item.expected;
      return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(plan) }] } }] });
    };
    process.argv = [process.execPath, runner, '--live', '--limit', '20', '--offset', String(offset), '--delay-ms', '0'];
    await import(pathToFileURL(runner).href);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script,
    fileURLToPath(new URL('../src/eval-gemini.js', import.meta.url)),
    fileURLToPath(new URL('../../evals/telegram-intents.jsonl', import.meta.url))], {
    encoding: 'utf8', env: { ...process.env, GEMINI_API_KEY: 'injected-test-key' }, timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.stderr, '');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Intent and key fields: 19\/20 \(95\.0%\)/);
  assert.match(result.stdout, /Quoted data cases: 7\/8/);
  assert.match(result.stdout, /Field mismatches: intent 1/);
  assert.match(result.stdout, /Failing case IDs: en-19 \(intent\)/);
  assert.doesNotMatch(result.stdout, /rehearsal|injected-test-key/);
});

test('the comparison CLI scores identical fixtures with both text providers and reports token usage', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { readFile } from 'node:fs/promises';
    import { pathToFileURL } from 'node:url';
    const [runner, corpus, provider] = process.argv.slice(1);
    const fixture = JSON.parse((await readFile(corpus, 'utf8')).split(/\\r?\\n/u)[0]);
    globalThis.fetch = async (url, request) => {
      assert.match(new URL(url).hostname, provider === 'deepseek' ? /^api\\.deepseek\\.com$/ : /aliyuncs\\.com$/);
      const payload = JSON.parse(request.body);
      assert.equal(payload.messages.at(-1).role, 'user');
      assert.equal(payload.messages.at(-1).content, fixture.text);
      assert.match(payload.messages[0].content, /Asia\\/Almaty/);
      return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(fixture.expected) } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    };
    process.argv = [process.execPath, runner, '--live', '--provider', provider, '--limit', '1', '--delay-ms', '0'];
    await import(pathToFileURL(runner).href);
  `;
  for (const provider of ['deepseek', 'qwen']) {
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script,
      fileURLToPath(new URL('../src/eval-gemini.js', import.meta.url)),
      fileURLToPath(new URL('../../evals/telegram-intents.jsonl', import.meta.url)), provider], {
      encoding: 'utf8', env: { ...process.env, DEEPSEEK_API_KEY: 'synthetic-test-key', DEEPSEEK_MODEL: '',
        QWEN_API_KEY: 'synthetic-test-key', QWEN_MODEL: '', QWEN_WORKSPACE_ID: '', QWEN_REGION: 'ap-southeast-1' }, timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.stderr, '');
    assert.equal(result.status, 0, result.stdout);
    assert.match(result.stdout, new RegExp('Provider and model: ' + provider + ' '));
    assert.match(result.stdout, /Intent and key fields: 1\/1 \(100\.0%\)/);
    assert.match(result.stdout, /Reported token usage: 10 input, 5 output/);
    assert.doesNotMatch(result.stdout, /synthetic-test-key/);
  }
});
