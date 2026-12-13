import { strict as assert } from 'node:assert';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { notePlanning } from '../src/assistant-notes.js';
import { AssistantWorkspace } from '../src/assistant-workspace.js';
import type { ChannelEvent } from '../src/channels.js';
import { GeminiNoteWriter } from '../src/second-brain-gemini.js';
import { groundedNoteFolder, maxNoteFolderLength, noteDraftSchema, noteFolderSchema, noteLabelKey, parseNoteFolder, SecondBrain,
  SecondBrainConflictError, type NoteDraft, type SecondBrainNote } from '../src/second-brain.js';

// Fictitious data only.

test('folder names follow the tag rules, up to 60 characters', () => {
  assert.equal(noteFolderSchema.parse('  Учёба  '), 'Учёба');
  for (const valid of ['Работа', 'Project X-2', 'Оқу жоспары', 'a'.repeat(maxNoteFolderLength)]) {
    assert.equal(noteFolderSchema.safeParse(valid).success, true, valid);
  }
  for (const invalid of ['', ' ', 'a'.repeat(maxNoteFolderLength + 1), '/delete_my_data', 'Две  пробела', 'Папка!', '-начало',
    'конец-', 'line\nbreak', 'emoji 🙂', 'тег​']) {
    assert.equal(noteFolderSchema.safeParse(invalid).success, false, invalid);
  }
  assert.equal(parseNoteFolder('  Учёба   и   работа '), 'Учёба и работа');
  assert.equal(parseNoteFolder('Учёба!'), null);
  assert.equal(noteLabelKey(' УЧЁБА '), 'учеба');
  assert.equal(noteDraftSchema.safeParse({ title: 'T', source: 's', body: 's', mode: 'verbatim', format: 'text', folder: 'Работа' }).success, true);
  assert.equal(noteDraftSchema.safeParse({ title: 'T', source: 's', body: 's', mode: 'verbatim', format: 'text', folder: 'x/y' }).success, false);
});

test('a model folder is kept only when it is one of the owner’s folders, in the owner’s spelling', () => {
  const folders = ['Учёба', 'Работа', 'Project X'];
  assert.equal(groundedNoteFolder('учеба', folders), 'Учёба');
  assert.equal(groundedNoteFolder(' PROJECT x ', folders), 'Project X');
  for (const invented of ['Секреты', 'Учёба и работа', '', 42, null, ['Учёба'], { folder: 'Учёба' }, 'у'.repeat(500)]) {
    assert.equal(groundedNoteFolder(invented, folders), undefined, String(invented));
  }
  assert.equal(groundedNoteFolder('Учёба', []), undefined);
});

function noteResponse(value: Record<string, unknown>): Response {
  return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(value) }] } }] });
}

test('capture offers existing folders to the editor and drops any folder it invents', async () => {
  const source = 'Повторить конспект по базам данных к пятнице.';
  const requests: Array<{ context: string; schema: { properties: Record<string, unknown>; required: string[] }; rules: string }> = [];
  const answers: unknown[] = ['учеба', 'Секретная папка', undefined];
  const writer = new GeminiNoteWriter('fixture', 'gemini-test', async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    requests.push({ context: request.contents[0].parts[0].text, schema: request.generationConfig.responseJsonSchema,
      rules: request.systemInstruction.parts[0].text });
    const folder = answers.shift();
    return noteResponse({ usable: true, title: 'Конспект', source, body: source, transcript: '', ...(folder === undefined ? {} : { folder }) });
  });
  const input = { content: { kind: 'text' as const, text: source }, origin: 'command' as const, mode: 'clean' as const,
    folders: ['Учёба', 'Работа', 'bad/name'] };
  assert.equal((await writer.write(input)).folder, 'Учёба');
  assert.equal((await writer.write(input)).folder, undefined);
  assert.equal((await writer.write(input)).folder, undefined);
  const [first] = requests;
  assert.ok(first!.context.includes('"existingFolders":["Учёба","Работа"]'));
  assert.equal((first!.schema.properties.folder as { maxLength: number }).maxLength, maxNoteFolderLength);
  assert.ok(!first!.schema.required.includes('folder'));
  assert.match(first!.rules, /Never invent/u);

  // Without folders (or in verbatim mode) the request is exactly as before: no folder field anywhere.
  requests.length = 0;
  answers.push('Учёба', 'Учёба');
  assert.equal((await writer.write({ ...input, folders: [] })).folder, undefined);
  const verbatim = await writer.write({ content: { kind: 'text', text: source }, origin: 'natural', mode: 'verbatim', folders: ['Учёба'] });
  assert.equal(verbatim.folder, undefined);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.ok(!request.context.includes('existingFolders'));
    assert.equal(request.schema.properties.folder, undefined);
    assert.doesNotMatch(request.rules, /existingFolders/u);
  }
});

test('note capture asks for the owner’s folders only for an edited note', async () => {
  const source = 'Купить тетради для лабораторных.';
  let asked = 0;
  const offered: unknown[] = [];
  const writer = new GeminiNoteWriter('fixture', 'gemini-test', async (_url, init) => {
    offered.push(JSON.parse(JSON.parse(String(init?.body)).contents[0].parts[0].text.replace(/^[^{]*/u, '')).existingFolders);
    return noteResponse({ usable: true, title: 'Тетради', source, body: source, transcript: '', folder: 'Учёба' });
  });
  const unexpected = () => assert.fail('not used');
  const store = { style: async () => 'clean' as const, setStyle: unexpected, recall: unexpected, get: unexpected };
  const vault = { store: { ...store, create: unexpected, findByOperation: unexpected, search: unexpected, update: unexpected,
    attachDocument: unexpected } as never, subject: 'owner' };
  const workspace = new AssistantWorkspace({ now: '2026-12-01T10:00:00.000Z', timezone: 'Asia/Almaty', vault });
  const event: ChannelEvent = { provider: 'telegram', accountId: 'bot', eventId: '1', receivedAt: '2026-12-01T10:00:00.000Z', chatId: '7',
    senderId: '7', provenance: 'direct', input: { kind: 'text', text: '/note ' + source } };
  const folders = async () => { asked++; return ['Учёба']; };
  const planning = notePlanning(event, { store, subject: 'owner', writer, workspace, folders });
  const prepared = await planning.prepareCreate!({ kind: 'note', title: 'Тетради', body: null, scheduledAt: null },
    { single: true, receivedAt: event.receivedAt, content: { kind: 'text', text: source } });
  assert.ok(!('question' in prepared));
  assert.equal(prepared.noteDraft?.folder, 'Учёба');
  assert.equal(asked, 1);
  assert.deepEqual(offered, [['Учёба']]);

  const verbatim = notePlanning({ ...event, input: { kind: 'text', text: '/note verbatim ' + source } },
    { store, subject: 'owner', writer, workspace, folders });
  const exact = await verbatim.prepareCreate!({ kind: 'note', title: 'Тетради', body: null, scheduledAt: null },
    { single: true, receivedAt: event.receivedAt, content: { kind: 'text', text: source } });
  assert.ok(!('question' in exact));
  assert.equal(exact.noteDraft?.folder, undefined);
  assert.equal(asked, 1);
});

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
if (nativeUrl) {
  test('a folder is sealed, owner-scoped and filing only: the text revision stays and stale edits conflict', async () => {
    const schema = 'test_note_folders_' + randomUUID().replaceAll('-', '');
    const schemaOwner = new pg.Pool({ connectionString: nativeUrl });
    const pool = new pg.Pool({ connectionString: nativeUrl, options: '-c search_path=' + schema });
    try {
      await schemaOwner.query('CREATE SCHEMA ' + schema);
      for (const migration of ['018_second_brain.sql', '032_second_brain_forget.sql', '037_second_brain_note_links.sql']) {
        await pool.query(await readFile(new URL('../../migrations/' + migration, import.meta.url), 'utf8'));
      }
      await pool.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
      const brain = new SecondBrain(pool, randomBytes(32));
      const draft: NoteDraft = { title: 'План семинара', source: 'Подготовить вопросы к семинару.', body: 'Подготовить вопросы к семинару.',
        mode: 'verbatim', format: 'text', tags: ['семинар'] };
      const note = await brain.create('owner-one', 'folder-op-1', { ...draft, folder: 'Учёба' });
      assert.equal(note.folder, 'Учёба');
      const plain = await brain.create('owner-one', 'folder-op-2', { ...draft, title: 'Без папки' });
      assert.equal(plain.folder, undefined);

      // The folder name never reaches a plaintext column.
      const { rows } = await pool.query('SELECT * FROM second_brain_notes');
      assert.ok(!JSON.stringify(rows).includes('Учёба'));
      assert.ok(!rows.some((row: { sealed_note: Buffer }) => row.sealed_note.includes(Buffer.from('Учёба'))));

      // Another owner can neither move nor read the note.
      assert.equal(await brain.setFolder('owner-two', note.id, 'Чужая', note.lastEditedAt), null);
      assert.equal((await brain.get('owner-one', note.id))?.folder, 'Учёба');

      const moved = (await brain.setFolder('owner-one', note.id, 'Работа', note.lastEditedAt))!;
      assert.equal(moved.folder, 'Работа');
      assert.equal(moved.lastEditedAt, note.lastEditedAt);
      assert.equal(moved.body, note.body);
      assert.deepEqual(moved.tags, note.tags);
      assert.equal((await brain.recall('owner-one', 'семинару')).length, 2);
      assert.deepEqual(await brain.recall('owner-one', 'Работа'), []);

      // A text edit keeps the folder and moves the text revision on; an old revision then conflicts.
      const renamed = (await brain.update('owner-one', note.id, { title: 'Семинар: вопросы', mode: 'clean',
        body: 'Подготовить вопросы и слайды к семинару.' }, moved.lastEditedAt))!;
      assert.equal(renamed.folder, 'Работа');
      assert.notEqual(renamed.lastEditedAt, moved.lastEditedAt);
      await assert.rejects(brain.setFolder('owner-one', note.id, 'Учёба', moved.lastEditedAt), SecondBrainConflictError);
      assert.equal((await brain.setFolder('owner-one', note.id, 'Работа', renamed.lastEditedAt))?.folder, 'Работа');

      const cleared = (await brain.setFolder('owner-one', note.id, null))!;
      assert.equal(cleared.folder, undefined);
      assert.equal(cleared.title, 'Семинар: вопросы');
      await assert.rejects(brain.setFolder('owner-one', note.id, 'bad/name'));
      assert.equal(await brain.setFolder('owner-one', 'not-a-note', 'Работа'), null);

      // A closed note cannot be filed.
      await brain.update('owner-one', plain.id, { status: 'cancelled' });
      assert.equal(await brain.setFolder('owner-one', plain.id, 'Работа'), null);
    } finally {
      await pool.end();
      await schemaOwner.query('DROP SCHEMA ' + schema + ' CASCADE');
      await schemaOwner.end();
    }
  });

  test('the brain reader returns one owner’s newest open notes, their links and a truncation mark', async () => {
    const schema = 'test_brain_notes_' + randomUUID().replaceAll('-', '');
    const schemaOwner = new pg.Pool({ connectionString: nativeUrl });
    const pool = new pg.Pool({ connectionString: nativeUrl, options: '-c search_path=' + schema });
    try {
      await schemaOwner.query('CREATE SCHEMA ' + schema);
      for (const migration of ['018_second_brain.sql', '032_second_brain_forget.sql', '037_second_brain_note_links.sql']) {
        await pool.query(await readFile(new URL('../../migrations/' + migration, import.meta.url), 'utf8'));
      }
      await pool.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
      const brain = new SecondBrain(pool, randomBytes(32));
      const at = (minute: number) => `2026-12-01T10:${String(minute).padStart(2, '0')}:00.000Z`;
      const create = (owner: string, index: number) => brain.create(owner, `op-${index}`, { title: `Заметка ${index}`, source: `Текст ${index}`,
        body: `Текст ${index}`, mode: 'verbatim', format: 'text', ...(index % 2 ? { folder: 'Учёба' } : {}) }, at(index));
      const notes: SecondBrainNote[] = [];
      for (let index = 1; index <= 4; index++) notes.push(await create('owner-one', index));
      const foreign = await create('owner-two', 9);
      const verifyJob = async () => {};
      assert.equal(await brain.setNoteLink('owner-one', notes[0]!.id, notes[3]!.id, true, at(30), verifyJob), 'linked');
      assert.equal(await brain.setNoteLink('owner-one', notes[1]!.id, notes[2]!.id, true, at(30), verifyJob), 'linked');
      await brain.update('owner-one', notes[2]!.id, { status: 'cancelled' });

      const all = await brain.brainNotes('owner-one', 10);
      assert.deepEqual(all.notes.map((note) => note.title), ['Заметка 4', 'Заметка 2', 'Заметка 1']);
      assert.deepEqual(all.links, [{ from: notes[0]!.id, to: notes[3]!.id }]);
      assert.equal(all.truncated, false);
      assert.equal(all.notes.find((note) => note.id === notes[0]!.id)?.folder, 'Учёба');
      assert.ok(!all.notes.some((note) => note.id === foreign.id));

      const newest = await brain.brainNotes('owner-one', 2);
      assert.deepEqual(newest.notes.map((note) => note.title), ['Заметка 4', 'Заметка 2']);
      assert.deepEqual(newest.links, []);
      assert.equal(newest.truncated, true);
      assert.deepEqual((await brain.brainNotes('owner-three', 5)), { notes: [], links: [], truncated: false });
      await assert.rejects(brain.brainNotes('owner-one', 0));
    } finally {
      await pool.end();
      await schemaOwner.query('DROP SCHEMA ' + schema + ' CASCADE');
      await schemaOwner.end();
    }
  });
}
