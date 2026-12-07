import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GeminiPlanner } from '../src/gemini.js';
import { groundedNoteWorkFields, type NoteWorkLanguageInput } from '../src/note-work-language.js';

const utterance = 'Задача «Expo үшін three slides». Дедлайн завтра, work block завтра с 14:00 до 15:30';
const request: NoteWorkLanguageInput = {
  content: { kind: 'text', text: utterance }, receivedAt: '2026-11-25T22:30:00.000Z', timezone: 'Asia/Almaty',
};
const empty = { transcript: '', title: '', dueDay: '', blockDay: '', startClock: '', endClock: '' };
const extracted = { ...empty, title: 'Expo үшін three slides', dueDay: 'завтра', blockDay: 'завтра',
  startClock: '14:00', endClock: '15:30' };
const expected = { title: 'Expo үшін three slides', dueDay: '2026-11-27', blockDay: '2026-11-27',
  startClock: '14:00', endClock: '15:30' };

function reply(value: unknown, finishReason = 'STOP') {
  return Response.json({ candidates: [{ finishReason, content: { parts: [{ text: JSON.stringify(value) }] } }],
    usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4, totalTokenCount: 12 } });
}

test('note work extraction sends only the fresh authored message and resolves exact mixed-language evidence locally', async () => {
  let attempts = 0;
  const used: string[] = [];
  const planner = new GeminiPlanner('test-key', 'gemini-note-work', async (_url, init) => {
    const packet = JSON.parse(String(init?.body));
    assert.equal(packet.store, false);
    assert.equal(packet.tools, undefined);
    assert.deepEqual(packet.contents, [{ role: 'user', parts: [{ text: JSON.stringify(utterance) }] }]);
    assert.deepEqual(packet.generationConfig.responseJsonSchema.required, Object.keys(empty));
    assert.equal(packet.generationConfig.responseJsonSchema.additionalProperties, false);
    assert.match(packet.systemInstruction.parts[0].text, /IANA timezone: Asia\/Almaty/u);
    return reply(extracted);
  });
  assert.deepEqual(await planner.extractNoteWork({ ...request,
    allowModel: async () => { attempts++; return true; },
    reportUsage: async ({ model, inputTextTokens }) => { assert.equal(inputTextTokens, 8); used.push(model); } }), expected);
  assert.equal(attempts, 1);
  assert.deepEqual(used, ['gemini-note-work']);
});

test('a voice proposal uses only inline audio and produces fields grounded in the returned transcript', async () => {
  const content = { kind: 'audio', mimeType: 'audio/ogg', bytes: Uint8Array.from([79, 103, 103, 83]) } as const;
  const planner = new GeminiPlanner('test-key', 'gemini-note-work', async (_url, init) => {
    const packet = JSON.parse(String(init?.body));
    assert.deepEqual(packet.contents, [{ role: 'user', parts: [{ inlineData: { mimeType: 'audio/ogg', data: 'T2dnUw==' } }] }]);
    assert.match(packet.systemInstruction.parts[0].text, /Missing fields: \["endClock"\]/u);
    return reply({ ...extracted, transcript: 'Жұмысты 3:30 pm аяқтау.', endClock: '3:30 pm' });
  });
  assert.deepEqual(await planner.extractNoteWork({ ...request, content, missing: ['endClock'] }), { endClock: '15:30' });
});

test('an isolated short clarification can fill its supplied slot without inventing the other date', () => {
  const answer = { ...request, content: { kind: 'text', text: 'ертең' }, missing: ['blockDay'] } as const;
  assert.deepEqual(groundedNoteWorkFields(answer, { ...empty, dueDay: 'ертең', blockDay: 'ертең' }), { blockDay: '2026-11-27' });
});

test('the Russian work-card example accepts both literal forms of the weekday evidence', () => {
  const input: NoteWorkLanguageInput = { ...request, content: {
    kind: 'text', text: 'Подготовить слайды к пятнице, поработать над ними завтра с 14:00 до 15:30.',
  } };
  const fields = { ...extracted, title: 'Подготовить слайды' };
  for (const dueDay of ['пятнице', 'к пятнице']) {
    assert.deepEqual(groundedNoteWorkFields(input, { ...fields, dueDay }), { ...expected, title: fields.title });
  }
  const sameWeekday = { ...input, receivedAt: '2026-11-26T21:00:00.000Z' };
  const result = groundedNoteWorkFields(sameWeekday, { ...fields, dueDay: 'к пятнице' });
  assert.equal(result.dueDay, undefined);
  assert.equal(result.blockDay, '2026-11-28');
  for (const blockDay of ['пятнице', 'к пятнице']) {
    assert.equal(groundedNoteWorkFields(input, { ...empty, blockDay }).blockDay, undefined);
  }
});

test('ungrounded, quoted, alternative and contradicted temporal suggestions cannot silently fill a plan', () => {
  function ground(source: string, fields: Partial<typeof empty>) {
    return groundedNoteWorkFields({ ...request, content: { kind: 'text', text: source } }, { ...empty, ...fields });
  }
  assert.deepEqual(ground('Дедлайн завтра, блок 14:00–15:30', { ...extracted }), {
    dueDay: '2026-11-27', startClock: '14:00', endClock: '15:30',
  });
  assert.deepEqual(ground('Work block Friday, task due tomorrow', { dueDay: 'Friday', blockDay: 'tomorrow' }), {});
  assert.deepEqual(ground('Work block next Friday', { blockDay: 'Friday' }), {});
  assert.deepEqual(ground('Дедлайн завтра или в пятницу, блок 14:00', { dueDay: 'завтра', startClock: '14:00' }), {});
  assert.deepEqual(ground('Егер ертең, сағат 15:30', { blockDay: 'ертең', startClock: '15:30' }), {});
  assert.deepEqual(ground('Do not create "Send slides" tomorrow', { title: 'Send slides', dueDay: 'tomorrow' }), {});
  assert.deepEqual(ground('Название «Слайды к 2026-12-14 в 14:30»', {
    title: 'Слайды к 2026-12-14 в 14:30', dueDay: '2026-12-14', startClock: '14:30',
  }), { title: 'Слайды к 2026-12-14 в 14:30' });
  assert.deepEqual(ground('block 2026-12-14 at 6', { blockDay: '2026-12-14', startClock: '14', endClock: '6' }), {
    blockDay: '2026-12-14',
  });
  assert.deepEqual(ground('Block 02:00 pm', { startClock: '02:00' }), {});
  assert.deepEqual(ground('Block 02:00 pm', { startClock: '02:00 pm' }), { startClock: '14:00' });
  assert.deepEqual(ground('Block 16:00+03:00', { startClock: '16:00' }), {});
  assert.deepEqual(ground('Block UTC 16:00', { startClock: '16:00' }), {});
});

test('extraction meters both model attempts and preserves scoped overload errors', async () => {
  const called: string[] = [];
  const planner = new GeminiPlanner('test-key', 'gemini-primary', async (url) => {
    called.push(String(url));
    return String(url).includes('gemini-primary') ? new Response(null, { status: 503 }) : reply(extracted);
  }, 'gemini-backup');
  assert.deepEqual(await planner.extractNoteWork({ ...request, allowModel: async () => false }), {});
  assert.equal(called.length, 0);
  let budget = 1;
  await assert.rejects(planner.extractNoteWork({ ...request, allowModel: async () => budget-- > 0 }), { status: 503 });
  assert.equal(called.length, 1);
  assert.deepEqual(await planner.extractNoteWork({ ...request, allowModel: async () => true }), expected);
  assert.equal(called.length, 3);
  assert.match(called.at(-1) ?? '', /gemini-backup/u);
});

test('blocked model output and unsupported input cannot escape the bounded extraction path', async () => {
  const blocked = new GeminiPlanner('test-key', 'gemini-primary', async (url) => {
    assert.match(String(url), /gemini-primary/u);
    return reply(extracted, 'SAFETY');
  }, 'gemini-backup');
  await assert.rejects(blocked.extractNoteWork(request), { message: 'Invalid note work extraction response' });
  const unexpected = new GeminiPlanner('test-key', 'gemini-primary', async () => assert.fail('unexpected call'));
  assert.deepEqual(await unexpected.extractNoteWork({ ...request, timezone: 'Invalid/Timezone' }), {});
  assert.deepEqual(await unexpected.extractNoteWork({ ...request, content: { kind: 'audio', mimeType: 'image/gif', bytes: Uint8Array.of(1) } }), {});
  const extra = new GeminiPlanner('test-key', 'gemini-primary', async () => reply({ ...extracted, noteId: 'invented' }));
  await assert.rejects(extra.extractNoteWork(request), { status: 502 });
});
