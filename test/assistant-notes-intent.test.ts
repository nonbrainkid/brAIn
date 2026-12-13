import { tap } from '../src/commands.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { noteCommand, notePlanning } from '../src/assistant-notes.js';
import { AssistantWorkspace } from '../src/assistant-workspace.js';
import type { ChannelEvent } from '../src/channels.js';
import type { GoogleWorkspace } from '../src/google-api.js';
import { GeminiNoteWriter } from '../src/second-brain-gemini.js';
import { noteBodyHash, SecondBrainConflictError, type SecondBrainNote } from '../src/second-brain.js';

function message(text: string, overrides: Partial<ChannelEvent> = {}): ChannelEvent {
  return {
    provider: 'telegram', accountId: 'test', eventId: 'msg-1', receivedAt: '2026-11-25T00:00:00Z',
    chatId: '10', senderId: '10', provenance: 'direct', input: { kind: 'text', text }, ...overrides,
  };
}

const unexpected = () => assert.fail('Guidance must not read or write notes or call the model');
const store = {
  style: unexpected, setStyle: unexpected, recall: unexpected, get: unexpected, correct: unexpected, rewrite: unexpected, setTags: unexpected,
  create: unexpected, findByOperation: unexpected, search: unexpected, update: unexpected, attachDocument: unexpected,
};
const options = { store, vault: { store, subject: 'owner' }, checkLease: async () => {}, allowModel: unexpected };

test('ordinary questions about the second brain get localized help without using the model', async () => {
  const cases = [
    ['второй мозг в тебя завезли?', /надиктовать/u],
    ['How does your second brain work?', /original text or transcript/u],
    ['Екінші ми қалай жұмыс істейді?', /дереккөзін/u],
  ] as const;
  for (const [question, expected] of cases) {
    let checks = 0;
    const reply = await noteCommand(message(question), { ...options, checkLease: async () => { checks++; } });
    assert.match(reply?.text ?? '', expected);
    assert.match(reply?.text ?? '', /\/notes/u);
    assert.equal(checks, 1);
  }
});

test('a bulk Notion request gives actual note controls and never copies or creates a note', async () => {
  const cases = [
    ['добавь мои записи в ноушен и сделай там теговую систему для второго мозга', /выбери нужные записи/u],
    ['Move all my saved notes to Notion and set up tags', /choose the notes to copy/u],
    ['Жазбаларымды Notion-ға көшір', /керек жазбаларды таңда/u],
  ] as const;
  for (const [request, expected] of cases) {
    const reply = await noteCommand(message(request), options);
    assert.match(reply?.text ?? '', expected);
    assert.match(reply?.text ?? '', /\/notes.*\/settings.*\/note_notion_setup.*\/note_notion <ID>[\s\S]*\/note_tags/u);
  }
});

test('guidance leaves captures, source questions, forwarded requests and other chat types alone', async () => {
  const request = 'добавь мои записи в ноушен и сделай там теговую систему для второго мозга';
  const untouched = [
    message('/note ' + request),
    message('Запиши заметку: второй мозг в тебя завезли?'),
    message('Что я писал про второй мозг?'),
    message('Найди мои заметки про Notion'),
    message('Перенеси мои заметки о Notion в Google Docs'),
    message('Скопируй мои записи из Notion в brAIn'),
    message('Жазбаларымды Notion-да таба аласың ба?'),
    message(request, { provenance: 'forwarded' }),
    message(request, { chatId: '123' }),
    message(request, { provider: 'whatsapp' }),
  ];
  for (const event of untouched) assert.equal(await noteCommand(event, options), null);
});

const noteId = 'f6109043-33a5-4fca-97c5-3270a4724a23';
const before: SecondBrainNote = {
  id: noteId, title: 'План доставки', status: 'open', mode: 'clean', format: 'audio',
  receivedAt: '2026-11-24T00:00:00.000Z', lastEditedAt: '2026-11-24T00:00:01.000Z',
  body: 'Этикетки придут в понедельник.', source: 'Этикетки придут в понедельник.',
  transcript: 'Запиши заметку: этикетки придут в понедельник.',
  url: 'https://docs.google.com/document/d/sample/edit', documentId: 'sample', documentBinding: 'test-google',
  publishedBodyHash: noteBodyHash('Этикетки придут в понедельник.'),
};
const correction = 'Этикетки придут во вторник.';

test('note correction verifies private access and fresh owner version before writing only to brAIn', async () => {
  const request = message('/note-correct ' + noteId + ' ' + correction);
  for (const untrusted of [{ provenance: 'forwarded' as const }, { chatId: 'group' }]) {
    assert.equal(await noteCommand({ ...request, ...untrusted }, options), null);
  }
  assert.match((await noteCommand(message('/note-correct unknown ' + correction), options))?.text ?? '', /<ID заметки>/u);
  let checks = 0;
  let writes = 0;
  const localStore = {
    ...store,
    get: async (owner: string, id: string) => {
      assert.equal(id, noteId);
      return owner === options.vault.subject ? before : null;
    },
    correct: async (owner: string, id: string, body: string, expectedVersion: string): Promise<SecondBrainNote> => {
      assert.deepEqual([owner, id, body, expectedVersion], [options.vault.subject, noteId, correction, before.lastEditedAt]);
      assert.equal(checks, 2);
      writes++;
      return { ...before, body, correctedSource: body, mode: 'verbatim' };
    },
  };
  const google = { binding: 'test-google', getNote: unexpected, createNote: unexpected, updateNote: unexpected } as unknown as GoogleWorkspace;
  const correctionOptions = { ...options, store: localStore, google, checkLease: async () => { checks++; } };
  const result = await noteCommand(request, correctionOptions);
  assert.match(result?.text ?? '', /исправлена в brAIn/u);
  assert.ok(result?.text.includes(tap('note_sync', noteId)));
  assert.equal(writes, 1);
  const foreign = await noteCommand(request, { ...correctionOptions, vault: { ...options.vault, subject: 'another-owner' } });
  assert.match(foreign?.text ?? '', /не найдена/u);
  const expired = new Error('Lease expired');
  let leaseChecks = 0;
  await assert.rejects(noteCommand(request, { ...correctionOptions, checkLease: async () => {
    if (++leaseChecks === 2) throw expired;
  } }), (error) => error === expired);
  assert.equal(writes, 1);
  const changed = await noteCommand(request, { ...correctionOptions, store: {
    ...localStore, correct: async () => { throw new SecondBrainConflictError(); },
  } });
  assert.match(changed?.text ?? '', /Заметка изменилась/u);
});

test('formatting a corrected note submits only the correction and preserves the original view', async () => {
  const corrected = { ...before, body: correction, correctedSource: correction, mode: 'verbatim' as const };
  const formatted = 'Доставка этикеток ожидается во вторник.';
  const writer = new GeminiNoteWriter('test-key', undefined, async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    assert.match(JSON.stringify(body.contents), /Этикетки придут во вторник/u);
    assert.doesNotMatch(JSON.stringify(body), /понедельник/u);
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({
      usable: true, title: corrected.title, source: correction, body: formatted, transcript: '',
    }) }] } }] });
  });
  const correctedStore = {
    ...store, get: async () => corrected,
    rewrite: async (_owner: string, _id: string, input: { mode: string; body: string }, expectedVersion: string): Promise<SecondBrainNote> => {
      assert.deepEqual(input, { mode: 'polished', body: formatted });
      assert.equal(expectedVersion, before.lastEditedAt);
      return { ...corrected, mode: 'polished', body: formatted };
    },
  };
  const google = { binding: 'test-google', getNote: unexpected, createNote: unexpected, updateNote: unexpected } as unknown as GoogleWorkspace;
  const rewriteOptions = { ...options, store: correctedStore, writer, allowModel: async () => true, google };
  const rewritten = await noteCommand(message('/note-rewrite ' + noteId + ' polished'), rewriteOptions);
  assert.match(rewritten?.text ?? '', /polished/u);
  assert.ok(rewritten?.text.includes(tap('note_sync', noteId)));
  const current = await noteCommand(message('/note-show ' + noteId), rewriteOptions);
  assert.ok(current?.text.includes(correction));
  assert.ok(current?.text.includes(tap('note_correct', noteId)));
  assert.ok(!current?.text.includes(before.url!));
  const original = await noteCommand(message('/note-original ' + noteId), rewriteOptions);
  assert.ok(original?.text.includes(before.transcript!));
});

test('capture prepares a verbatim note and an honest fallback receipt when the editor changes a fact', async () => {
  const source = 'Айдана айтты: 3 slides, 27.11.2026, prototype дайын болса.';
  const transcript = 'Сохрани заметку, ' + source;
  const now = before.receivedAt;
  const writer = new GeminiNoteWriter('fixture', 'gemini-test', async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    assert.equal(request.store, false);
    assert.ok(request.contents[0].parts[0].text.includes(transcript));
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({
      usable: true, title: 'Expo 30 slides', source, body: source.replace('3 slides', '30 slides'), transcript: '',
    }) }] } }] });
  });
  const event = message('', { input: { kind: 'voice', fileId: 'fixture-voice', durationSeconds: 8 } });
  const workspace = new AssistantWorkspace({ now, timezone: 'Asia/Almaty', vault: options.vault });
  const planning = notePlanning(event, { store: { ...store, style: async () => 'clean' }, subject: 'owner', writer, workspace });
  const proposed = { kind: 'note', title: 'Expo 99 slides', body: 'Proposal only', scheduledAt: null } as const;
  const prepared = await planning.prepareCreate!(proposed, { single: true, receivedAt: now, transcript,
    content: { kind: 'audio', mimeType: 'audio/ogg', bytes: new Uint8Array([1, 2, 3]) } });
  assert.ok(!('question' in prepared));
  assert.equal(prepared.noteRewritePending, true);
  assert.equal(prepared.title, source);
  assert.equal(prepared.body, source);
  assert.deepEqual(prepared.noteDraft, { title: source, mode: 'verbatim', format: 'audio',
    source, body: source, transcript, receivedAt: now, originalRequest: undefined });
});

test('an explicit rejected rewrite leaves the saved note and its Docs copy untouched', async () => {
  const source = 'Этикетки 27.11.2026.';
  const current: SecondBrainNote = { ...before, body: source, correctedSource: source, mode: 'verbatim' };
  const writer = new GeminiNoteWriter('fixture', 'gemini-test', async () =>
    Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({
      usable: true, title: current.title, source, body: source.replace('27.11.2026', '28.11.2026'), transcript: '',
    }) }] } }] }));
  const google = { binding: 'test-google', getNote: unexpected, createNote: unexpected, updateNote: unexpected } as unknown as GoogleWorkspace;
  const reply = await noteCommand(message(`/note-rewrite ${noteId} polished`),
    { ...options, store: { ...store, get: async () => current }, writer, allowModel: async () => true, google });
  assert.match(reply?.text ?? '', /изменил числовые данные/u);
  assert.ok(reply?.text.includes(tap('note_show', noteId)));
  assert.doesNotMatch(reply?.text ?? '', /28\.11\.2026/u);
});

test('a note with a current Google Docs copy shows a tappable label instead of the document URL', async () => {
  const docUrl = 'https://docs.google.com/document/d/fixture-doc/edit';
  const current = { ...before, url: docUrl, correctedSource: undefined };
  const shown = await noteCommand(message('/note-show ' + noteId), { ...options, store: { ...store, get: async () => current } });
  assert.ok(shown);
  assert.doesNotMatch(shown.text, /https?:/u);
  assert.equal(shown.links?.length, 1);
  assert.equal(shown.links![0]!.url, docUrl);
  assert.equal(shown.text.slice(shown.links![0]!.offset, shown.links![0]!.offset + shown.links![0]!.length), 'Копия в Google Docs');
  // A document URL that is not a Google Docs record is never displayed.
  const foreign = await noteCommand(message('/note-show ' + noteId), { ...options, store: { ...store, get: async () => ({ ...current, url: 'https://evil.example/doc' }) } });
  assert.doesNotMatch(foreign?.text ?? '', /https?:|evil/u);
  assert.equal(foreign?.links, undefined);
});
