import { strToU8, zipSync } from 'fflate';
import type { NoteExportSnapshot, SecondBrainNote } from './second-brain.js';

export { maxExportNotes } from './second-brain.js';

export type NoteExportFile = {
  filename: string;
  mimeType: 'text/markdown' | 'application/zip';
  bytes: Uint8Array;
};

// ZIP stores local dates with 1980 as the lower bound. An unchanged selection has stable bytes.
const zipTimestamp = new Date(1980, 0, 1);

function yamlString(value: string): string {
  return JSON.stringify(value.toWellFormed()).replace(/[\u007f-\u009f\u2028\u2029\ufffe\uffff]/gu,
    (character) => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'));
}

function appendProperty(lines: string[], name: string, values: string[]): void {
  if (values.length) lines.push(name + ':', ...values.map((value) => '  - ' + yamlString(value)));
}

function obsidianTags(tags: string[]): string[] {
  const seen = new Set<string>();
  return tags.flatMap((tag) => {
    const normalized = /^\p{N}+$/u.test(tag) ? 'tag-' + tag : tag.replaceAll(' ', '-');
    const key = normalized.normalize('NFKC').toLowerCase();
    if (seen.has(key)) return [];
    seen.add(key);
    return [normalized];
  });
}

function originalSection(note: SecondBrainNote): string {
  const original = note.transcript ?? note.source;
  if (original === note.body) return '';
  let length = 3;
  for (const [ticks] of original.matchAll(/`+/gu)) length = Math.max(length, ticks.length + 1);
  const fence = '`'.repeat(length);
  const heading = note.transcript ? 'Расшифровка' : 'Исходный текст';
  return `\n\n## ${heading}\n\n${fence}\n${original}\n${fence}`;
}

export function renderNoteMarkdown(note: SecondBrainNote, outgoingIds: readonly string[],
  { includeOriginal, relativeLinks = false }: { includeOriginal: boolean; relativeLinks?: boolean }): string {
  const rawTags = note.tags ?? [];
  const tags = obsidianTags(rawTags);
  const title = note.title.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  const heading = title.replace(/[\\`*_{}\[\]()#!<>|~]/gu, '\\$&') || 'Заметка';
  const lines = ['---', `title: ${yamlString(note.title)}`];
  if (title) appendProperty(lines, 'aliases', [title]);
  lines.push(`created_at: ${yamlString(note.receivedAt)}`);
  appendProperty(lines, 'tags', tags);
  if (tags.length !== rawTags.length || tags.some((tag, index) => tag !== rawTags[index])) {
    appendProperty(lines, 'brain_tags', rawTags);
  }
  appendProperty(lines, 'links', outgoingIds.map((id) => `[[note-${id}]]`));
  lines.push('---', '', `# ${heading}`, '');
  if (relativeLinks && outgoingIds.length) {
    lines.push('## Связанные заметки', '',
      ...outgoingIds.map((id) => `- [Заметка ${id.slice(0, 8)}](note-${id}.md)`), '', '---', '');
  }
  lines.push(note.body);
  return lines.join('\n') + (includeOriginal ? originalSection(note) : '') + '\n';
}

export function buildNoteExport({ notes, links }: NoteExportSnapshot, includeOriginal: boolean): NoteExportFile {
  const names = new Map(notes.map(({ id }) => [id, 'note-' + id]));
  const files = notes.map((note) => {
    const outgoing = links.flatMap(({ from, to }) => from === note.id && names.has(to) ? [to] : []);
    return { filename: names.get(note.id) + '.md', bytes: strToU8(renderNoteMarkdown(note, outgoing, { includeOriginal })) };
  });
  if (files.length === 1) return { ...files[0]!, mimeType: 'text/markdown' };
  return {
    filename: 'brain-notes.zip', mimeType: 'application/zip',
    bytes: zipSync(Object.fromEntries(files.map(({ filename, bytes }) => [filename, bytes])), { mtime: zipTimestamp }),
  };
}
