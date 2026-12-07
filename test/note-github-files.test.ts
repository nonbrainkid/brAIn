import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GitHubNoteFiles, githubNotePath } from '../src/note-github-files.js';
import { buildNoteExport } from '../src/note-export.js';
import type { NoteExportSnapshot, SecondBrainNote } from '../src/second-brain.js';

const firstId = '2b879957-94e8-487e-8aef-dd77c713c55e';
const secondId = '391241aa-9f13-458a-91e8-e77eb1d12c79';
const thirdId = 'aa0ba68c-d83a-4240-aac9-56abe45ad861';
const scope = { subject: 'fixture-owner', repositoryId: 4815162, branch: 'main' };
const writer = new GitHubNoteFiles(Buffer.alloc(32, 9));
const text = (file: Uint8Array) => Buffer.from(file).toString('utf8');

function note(id: string, changes: Partial<SecondBrainNote> = {}): SecondBrainNote {
  return {
    id, title: 'Слайды [Expo]', status: 'open', body: 'Айдана готовит **три** слайда.🙂',
    source: 'Личный исходный текст.', transcript: 'Личная расшифровка.', originalRequest: 'Личный запрос.',
    correctedSource: 'Личная редакция.', tags: ['Expo 2026', 'Қазақ'], mode: 'clean', format: 'audio',
    receivedAt: '2026-11-25T14:00:00.000Z', lastEditedAt: '2026-11-25T14:00:00.000Z', ...changes,
  };
}

test('GitHub Markdown has deterministic links, normalized tags and no separate original', () => {
  const snapshot = { notes: [note(firstId), note(secondId), note(thirdId)], links: [
    { from: firstId, to: thirdId }, { from: firstId, to: secondId },
  ] };
  const publication = writer.prepare(snapshot, new Map(), scope);
  assert.deepEqual(publication.conflicts, []);
  const markdown = text(publication.files.get(githubNotePath(firstId))!);
  assert.match(markdown, /\ntags:\n  - "Expo-2026"\n  - "Қазақ"\nbrain_tags:\n  - "Expo 2026"/u);
  assert.ok(markdown.includes(`\nlinks:\n  - "[[note-${secondId}]]"\n  - "[[note-${thirdId}]]"`));
  assert.ok(markdown.includes(`](note-${secondId}.md)`));
  assert.ok(markdown.includes(snapshot.notes[0]!.body));
  assert.match(markdown, /\n---\n\n<!-- brAIn-notes:v1 [A-Za-z0-9_-]+ [a-f0-9]{64} -->\n\n#/u);
  assert.doesNotMatch(markdown, /Личн|fixture-owner|4815162/u);
  const reordered = { notes: [...snapshot.notes].reverse(), links: [...snapshot.links].reverse() };
  assert.deepEqual(writer.prepare(reordered, publication.files, scope), publication);
  assert.equal(githubNotePath(firstId.toUpperCase()), githubNotePath(firstId));
  assert.throws(() => githubNotePath('../outside'), /Invalid GitHub note ID/u);
});

test('publishing one note preserves existing links and republishing both can remove a link', () => {
  const first = note(firstId);
  const second = note(secondId);
  const snapshot = { notes: [first, second], links: [{ from: firstId, to: secondId }, { from: secondId, to: firstId }] };
  const publication = writer.prepare(snapshot, new Map(), scope);
  const unchanged = writer.prepare({ notes: [first], links: [] }, publication.files, scope);
  assert.deepEqual(unchanged.conflicts, []);
  assert.deepEqual(unchanged.files.get(githubNotePath(firstId)), publication.files.get(githubNotePath(firstId)));
  const edited = writer.prepare({ notes: [{ ...first, body: 'Новый текст' }], links: [] }, publication.files, scope);
  assert.ok(text(edited.files.get(githubNotePath(firstId))!).includes(`](note-${secondId}.md)`));
  assert.match(text(edited.files.get(githubNotePath(firstId))!), /Новый текст/u);
  const withoutLink = writer.prepare({ ...snapshot, links: [{ from: secondId, to: firstId }] }, publication.files, scope);
  assert.doesNotMatch(text(withoutLink.files.get(githubNotePath(firstId))!), /Связанные заметки|\nlinks:\n/u);
  assert.deepEqual(withoutLink.files.get(githubNotePath(secondId)), publication.files.get(githubNotePath(secondId)));
});

test('an unsigned or edited selected file denies the whole publication', () => {
  const snapshot: NoteExportSnapshot = { notes: [note(firstId), note(secondId)], links: [{ from: firstId, to: secondId }] };
  const publication = writer.prepare(snapshot, new Map(), scope);
  const path = githubNotePath(firstId);
  const markdown = text(publication.files.get(path)!);
  for (const bytes of [
    Buffer.from('Readme I created manually.\n'), Buffer.from(markdown + '\n'),
    Buffer.from(markdown.replace('Айдана', 'Другой человек')),
    Buffer.from(markdown.replace(/(brAIn-notes:v1 )[A-Za-z0-9_-]+/u, '$1W10')),
    publication.files.get(githubNotePath(secondId))!,
  ]) {
    const existing = new Map([[path, bytes]]);
    assert.deepEqual(writer.prepare(snapshot, existing, scope), { files: new Map(), conflicts: [firstId] });
  }

  for (const otherScope of [{ ...scope, subject: 'different-owner' }, { ...scope, repositoryId: 19 }, { ...scope, branch: 'other' }]) {
    assert.deepEqual(writer.prepare(snapshot, publication.files, otherScope), { files: new Map(), conflicts: [firstId, secondId] });
  }
  const otherKey = new GitHubNoteFiles(Buffer.alloc(32, 10));
  assert.deepEqual(otherKey.prepare(snapshot, publication.files, scope), { files: new Map(), conflicts: [firstId, secondId] });
});

test('the Telegram Markdown export retains its exact unsigned format and optional transcript', () => {
  const snapshot = { notes: [note(firstId)], links: [] };
  const expected = '---\ntitle: "Слайды [Expo]"\naliases:\n  - "Слайды [Expo]"\ncreated_at: "2026-11-25T14:00:00.000Z"\n'
    + 'tags:\n  - "Expo-2026"\n  - "Қазақ"\nbrain_tags:\n  - "Expo 2026"\n  - "Қазақ"\n---\n\n# Слайды \\[Expo\\]\n\n'
    + 'Айдана готовит **три** слайда.🙂\n';
  assert.equal(text(buildNoteExport(snapshot, false).bytes), expected);
  assert.equal(text(buildNoteExport(snapshot, true).bytes), expected.trimEnd() + '\n\n## Расшифровка\n\n```\nЛичная расшифровка.\n```\n');
});
