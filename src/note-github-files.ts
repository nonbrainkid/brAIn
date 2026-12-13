import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { renderNoteMarkdown } from './note-export.js';
import type { NoteExportSnapshot } from './second-brain.js';

type PublicationScope = { subject: string; repositoryId: number; branch: string };

export const maxGitHubNoteFileBytes = 64 * 1024;
const noteId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const frontmatterEnd = '\n---\n\n';
const signatureVersion = 'v1';
const signatureLine = /^<!-- brAIn-notes:v1 ([A-Za-z0-9_-]+) ([a-f0-9]{64}) -->$/u;

export class GitHubNoteFileLimitError extends Error {
  constructor() { super('GitHub note exceeds the supported file size'); }
}

export function githubNotePath(id: string): string {
  const canonical = id.toLowerCase();
  if (!noteId.test(canonical)) throw new Error('Invalid GitHub note ID');
  return `brain-notes/note-${canonical}.md`;
}

function publishedIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((id, index) => typeof id === 'string'
    && noteId.test(id) && (index === 0 || value[index - 1] < id));
}

export class GitHubNoteFiles {
  readonly #signingKey: Buffer;

  constructor(key: Buffer) {
    if (key.length !== 32) throw new Error('GitHub note signing requires a 32-byte key');
    this.#signingKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn GitHub note publication v1', 32));
  }

  prepare(snapshot: NoteExportSnapshot, existing: ReadonlyMap<string, Uint8Array>, scope: PublicationScope): {
    files: Map<string, Uint8Array>;
    conflicts: string[];
  } {
    const selection = new Set(snapshot.notes.map((note) => note.id.toLowerCase()));
    const retained = new Map<string, string[]>();
    const conflicts: string[] = [];
    const files = new Map<string, Uint8Array>();
    for (const note of snapshot.notes) {
      const id = note.id.toLowerCase();
      const oldFile = existing.get(githubNotePath(id));
      if (oldFile === undefined) continue;
      const outgoing = this.#readOutgoing(oldFile, scope, id);
      if (outgoing === null) conflicts.push(note.id);
      else retained.set(id, outgoing.filter((target) => !selection.has(target)));
    }
    if (conflicts.length) return { files, conflicts };

    for (const note of snapshot.notes) {
      const id = note.id.toLowerCase();
      const outgoing = new Set(retained.get(id));
      for (const link of snapshot.links) {
        const target = link.to.toLowerCase();
        if (link.from.toLowerCase() === id && target !== id && selection.has(target)) outgoing.add(target);
      }
      const targets = [...outgoing].sort();
      const unsigned = Buffer.from(renderNoteMarkdown(note, targets, { includeOriginal: false, relativeLinks: true }));
      const metadata = this.#metadata(targets);
      const signature = this.#sign(unsigned, scope, id, metadata).toString('hex');
      const offset = unsigned.indexOf(frontmatterEnd) + frontmatterEnd.length;
      // The normal renderer always opens its Markdown with a YAML frontmatter block.
      const marker = Buffer.from(`<!-- brAIn-notes:${signatureVersion} ${metadata} ${signature} -->\n\n`);
      const bytes = Buffer.concat([unsigned.subarray(0, offset), marker, unsigned.subarray(offset)]);
      if (bytes.byteLength > maxGitHubNoteFileBytes) throw new GitHubNoteFileLimitError();
      files.set(githubNotePath(id), bytes);
    }
    return { files, conflicts };
  }

  #readOutgoing(file: Uint8Array, scope: PublicationScope, id: string): string[] | null {
    if (file.byteLength > maxGitHubNoteFileBytes) return null;
    const bytes = Buffer.from(file);
    const frontmatter = bytes.indexOf(frontmatterEnd);
    if (frontmatter === -1) return null;
    const start = frontmatter + frontmatterEnd.length;
    const end = bytes.indexOf('\n\n', start);
    if (end === -1) return null;
    const marker = signatureLine.exec(bytes.subarray(start, end).toString('utf8'));
    const metadata = marker?.[1];
    const signature = marker?.[2];
    if (!metadata || !signature) return null;
    const unsigned = Buffer.concat([bytes.subarray(0, start), bytes.subarray(end + 2)]);
    if (!timingSafeEqual(Buffer.from(signature, 'hex'), this.#sign(unsigned, scope, id, metadata))) return null;
    let targets: unknown;
    try { targets = JSON.parse(Buffer.from(metadata, 'base64url').toString('utf8')); }
    catch { return null; }
    return publishedIds(targets) && !targets.includes(id) && this.#metadata(targets) === metadata ? targets : null;
  }

  #metadata(targets: readonly string[]): string {
    return Buffer.from(JSON.stringify(targets)).toString('base64url');
  }

  #sign(text: Uint8Array, scope: PublicationScope, id: string, metadata: string): Buffer {
    const binding = JSON.stringify([signatureVersion, scope.subject, scope.repositoryId, scope.branch, id, metadata]);
    return createHmac('sha256', this.#signingKey).update(binding).update('\0').update(text).digest();
  }
}
