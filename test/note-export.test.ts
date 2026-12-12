import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { buildNoteExport } from '../src/note-export.js';
import type { SecondBrainNote } from '../src/second-brain.js';

const firstId = '2b879957-94e8-487e-8aef-dd77c713c55e';
const secondId = '391241aa-9f13-458a-91e8-e77eb1d12c79';
const missingId = 'aa0ba68c-d83a-4240-aac9-56abe45ad861';

function note(id: string, changes: Partial<SecondBrainNote> = {}): SecondBrainNote {
  return {
    id, title: 'Слайды проекта', status: 'open', body: 'Айдана готовит **три** слайда.',
    source: 'Необработанный текст с личной фразой.', mode: 'clean', format: 'text',
    receivedAt: '2026-11-25T14:00:00.000Z', lastEditedAt: '2026-11-25T14:00:00.000Z', ...changes,
  };
}

test('single note is Markdown with a safe title, searchable alias and compatible tags', () => {
  const first = note(firstId, { title: 'Слайды [Expo]\n---\nforeign: "no"',
    tags: ['Экспо 2026', '123', 'Қазақ', 'қазақ'], correctedSource: 'Скрытая редакция',
    transcript: 'Скрытая расшифровка', originalRequest: 'Скрытый запрос' });
  const snapshot = { notes: [first], links: [{ from: firstId, to: missingId }] };
  const file = buildNoteExport(snapshot, false);
  assert.equal(file.filename, `note-${firstId}.md`);
  assert.equal(file.mimeType, 'text/markdown');
  const markdown = strFromU8(file.bytes);
  assert.match(markdown, /^---\ntitle: "Слайды \[Expo\]\\n---\\nforeign: \\"no\\""/u);
  assert.match(markdown, /\naliases:\n  - "Слайды \[Expo\] --- foreign: \\"no\\""/u);
  assert.match(markdown, /\ncreated_at: "2026-11-25T14:00:00.000Z"/u);
  assert.match(markdown, /\ntags:\n  - "Экспо-2026"\n  - "tag-123"\n  - "Қазақ"\nbrain_tags:\n  - "Экспо 2026"\n  - "123"\n  - "Қазақ"\n  - "қазақ"/u);
  assert.ok(markdown.includes(first.body));
  assert.doesNotMatch(markdown, /Необработанный|Скрытая|Скрытый|^links:|^foreign:/mu);
  assert.ok(!markdown.includes(missingId));
});

test('explicit source selection preserves literal backticks and exports one original representation', () => {
  const first = note(firstId, { format: 'audio', transcript: 'Айдана сказала:\n```\n үш слайда',
    originalRequest: 'Команда захвата' });
  const output = buildNoteExport({ notes: [first], links: [] }, true);
  const markdown = strFromU8(output.bytes);
  assert.ok(markdown.includes('\n## Расшифровка\n\n````\n' + first.transcript + '\n````\n'));
  assert.doesNotMatch(markdown, /Необработанный|Команда захвата/u);
  const verbatim = note(firstId, { body: 'Записано дословно.', source: 'Записано дословно.', mode: 'verbatim' });
  const sameContent = strFromU8(buildNoteExport({ notes: [verbatim], links: [] }, true).bytes);
  assert.equal(sameContent.match(/Записано дословно\./gu)?.length, 1);
});

test('ZIP names resolve when note titles collide, rename, and omit targets outside the selection', () => {
  const snapshot = { notes: [note(firstId), note(secondId)], links: [
    { from: firstId, to: secondId }, { from: secondId, to: missingId },
  ] };
  const archive = buildNoteExport(snapshot, false);
  assert.equal(archive.filename, 'brain-notes.zip');
  assert.equal(archive.mimeType, 'application/zip');
  assert.deepEqual(archive.bytes, buildNoteExport(snapshot, false).bytes);
  const files = unzipSync(archive.bytes);
  assert.deepEqual(Object.keys(files), [`note-${firstId}.md`, `note-${secondId}.md`]);
  const first = strFromU8(files[`note-${firstId}.md`]!);
  assert.match(first, new RegExp(`\\nlinks:\\n  - "\\[\\[note-${secondId}\\]\\]"`, 'u'));
  assert.ok(!strFromU8(files[`note-${secondId}.md`]!).includes(missingId));

  snapshot.notes[1] = note(secondId, { title: 'Переименовано' });
  const renamed = unzipSync(buildNoteExport(snapshot, false).bytes);
  assert.deepEqual(Object.keys(renamed), Object.keys(files));
  assert.equal(strFromU8(renamed[`note-${firstId}.md`]!), first);
  assert.match(strFromU8(renamed[`note-${secondId}.md`]!), /"Переименовано"/u);
});
