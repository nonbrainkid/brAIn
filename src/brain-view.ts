import { boundNoteText, noteLabelKey, type NoteExportSnapshot, type SecondBrain, type SecondBrainNote } from './second-brain.js';

/**
 * The read model of one owner's second brain (docs/BRAIN_VIEW.md): folders, tags, notes and the connections between them.
 * The in-chat /brain pages (src/brain-pages.ts) render it, and the Mini App graph of stage B is meant to read the same
 * snapshot. Everything here except loadBrainSnapshot is pure: it only reshapes notes the owner's own store returned.
 */

/** How many of the newest open notes one snapshot holds. Older notes are counted as truncated, never loaded. */
export const brainNoteLimit = 500;
export const brainSnippetLength = 160;
/** Shared-tag relations kept in one snapshot, strongest first. */
export const maxSharedTagRelations = 1000;
/** Per tag, only its newest notes are paired, so one popular tag cannot produce a quadratic number of relations. */
export const sharedTagPairing = 50;

export type BrainNoteSummary = {
  id: string;
  title: string;
  /** Absent: the note is in no folder («Без папки»). */
  folder?: string;
  tags: string[];
  receivedAt: string;
  /** The first characters of the note body on one line. */
  snippet: string;
  photo?: true;
};

/** A folder or a tag. `key` is the case- and ё-insensitive comparison key, `name` the spelling of its newest note. */
export type BrainLabel = { key: string; name: string; count: number };

/** Two notes that share at least one tag. `a` is the newer note. */
export type BrainSharedTag = { a: string; b: string; tags: string[] };

export type BrainSnapshot = {
  /** Newest first. */
  notes: BrainNoteSummary[];
  /** Most notes first, then by name. */
  folders: BrainLabel[];
  /** Notes in no folder. */
  unfiled: number;
  /** Most notes first, then by name. */
  tags: BrainLabel[];
  /** Explicit links (/note_link) between notes of this snapshot. */
  links: { from: string; to: string }[];
  sharedTags: BrainSharedTag[];
  /** The owner has more open notes than the snapshot holds (it keeps the newest brainNoteLimit). */
  truncated: boolean;
  /** sharedTags was capped (maxSharedTagRelations, or a tag with more than sharedTagPairing notes). */
  relationsTruncated: boolean;
};

export type BrainNotesSource = NoteExportSnapshot & { truncated: boolean };

function oneLine(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/gu, ' ').trim();
}

/** A single line of at most `length` characters, with an ellipsis when it was cut. */
export function brainLine(value: string, length: number): string {
  const line = oneLine(value);
  if (line.length <= length) return line;
  return boundNoteText(line, Math.max(1, length - 1)).trimEnd() + '…';
}

function summary(note: SecondBrainNote): BrainNoteSummary {
  const tags = new Map<string, string>();
  for (const tag of note.tags ?? []) {
    const key = noteLabelKey(tag);
    if (key && !tags.has(key)) tags.set(key, tag);
  }
  return {
    id: note.id.toLowerCase(), title: brainLine(note.title, 180) || '…', tags: [...tags.values()], receivedAt: note.receivedAt,
    snippet: brainLine(note.body, brainSnippetLength), ...(note.folder ? { folder: note.folder } : {}),
    ...(note.photo ? { photo: true as const } : {}),
  };
}

function newestFirst(first: { receivedAt: string; id: string }, second: { receivedAt: string; id: string }): number {
  return second.receivedAt.localeCompare(first.receivedAt) || second.id.localeCompare(first.id);
}

function labels(names: Iterable<string>): BrainLabel[] {
  const found = new Map<string, BrainLabel>();
  for (const name of names) {
    const key = noteLabelKey(name);
    if (!key) continue;
    const label = found.get(key);
    if (label) label.count++;
    else found.set(key, { key, name, count: 1 });
  }
  return [...found.values()].sort((first, second) => second.count - first.count || first.key.localeCompare(second.key));
}

function sharedTagRelations(notes: readonly BrainNoteSummary[]): { relations: BrainSharedTag[]; truncated: boolean } {
  const position = new Map(notes.map((note, index) => [note.id, index]));
  const members = new Map<string, { name: string; ids: string[] }>();
  for (const note of notes) {
    for (const tag of note.tags) {
      const key = noteLabelKey(tag);
      const entry = members.get(key);
      if (entry) entry.ids.push(note.id);
      else members.set(key, { name: tag, ids: [note.id] });
    }
  }
  let truncated = false;
  const pairs = new Map<string, BrainSharedTag>();
  for (const { name, ids } of members.values()) {
    if (ids.length > sharedTagPairing) truncated = true;
    const paired = ids.slice(0, sharedTagPairing);
    for (let first = 0; first < paired.length; first++) {
      for (let second = first + 1; second < paired.length; second++) {
        const a = paired[first]!;
        const b = paired[second]!;
        const pair = pairs.get(`${a}|${b}`);
        if (pair) pair.tags.push(name);
        else pairs.set(`${a}|${b}`, { a, b, tags: [name] });
      }
    }
  }
  const weight = (relation: BrainSharedTag) => position.get(relation.a)! + position.get(relation.b)!;
  const relations = [...pairs.values()].sort((first, second) => second.tags.length - first.tags.length
    || weight(first) - weight(second) || first.a.localeCompare(second.a) || first.b.localeCompare(second.b));
  if (relations.length > maxSharedTagRelations) truncated = true;
  return { relations: relations.slice(0, maxSharedTagRelations), truncated };
}

/** Builds the snapshot from what the owner's store returned. Repeated notes, closed notes and foreign links are dropped. */
export function buildBrainSnapshot(source: BrainNotesSource, limit = brainNoteLimit): BrainSnapshot {
  const unique = new Map<string, SecondBrainNote>();
  for (const note of source.notes) if (note.status === 'open' && !unique.has(note.id.toLowerCase())) unique.set(note.id.toLowerCase(), note);
  const ordered = [...unique.values()].map(summary).sort(newestFirst);
  const notes = ordered.slice(0, limit);
  const known = new Set(notes.map((note) => note.id));
  const links = new Map<string, { from: string; to: string }>();
  for (const link of source.links) {
    const from = link.from.toLowerCase();
    const to = link.to.toLowerCase();
    if (from !== to && known.has(from) && known.has(to)) links.set(`${from}|${to}`, { from, to });
  }
  const { relations, truncated: relationsTruncated } = sharedTagRelations(notes);
  return {
    notes,
    folders: labels(notes.flatMap((note) => note.folder ? [note.folder] : [])),
    unfiled: notes.filter((note) => !note.folder).length,
    tags: labels(notes.flatMap((note) => note.tags)),
    links: [...links.values()].sort((first, second) => first.from.localeCompare(second.from) || first.to.localeCompare(second.to)),
    sharedTags: relations,
    truncated: source.truncated || ordered.length > limit,
    relationsTruncated,
  };
}

/** The snapshot of one owner: the newest open notes of `subject` only, from the owner-scoped store. */
export async function loadBrainSnapshot(store: Pick<SecondBrain, 'brainNotes'>, subject: string): Promise<BrainSnapshot> {
  return buildBrainSnapshot(await store.brainNotes(subject, brainNoteLimit), brainNoteLimit);
}

/** The owner's folder names, most used first: what a new note may be filed into at capture. */
export async function brainFolderNames(store: Pick<SecondBrain, 'brainNotes'>, subject: string): Promise<string[]> {
  return (await loadBrainSnapshot(store, subject)).folders.map(({ name }) => name);
}

/** Notes of one folder (by key), or of no folder (null), newest first. */
export function notesInFolder(snapshot: BrainSnapshot, key: string | null): BrainNoteSummary[] {
  return snapshot.notes.filter((note) => key === null ? !note.folder : note.folder !== undefined && noteLabelKey(note.folder) === key);
}

/** Notes with one tag (by key), newest first. */
export function notesWithTag(snapshot: BrainSnapshot, key: string): BrainNoteSummary[] {
  return snapshot.notes.filter((note) => note.tags.some((tag) => noteLabelKey(tag) === key));
}

/** The existing folder a typed name refers to (same key), or the typed name itself for a new folder. */
export function canonicalFolder(snapshot: Pick<BrainSnapshot, 'folders'>, name: string): string {
  const key = noteLabelKey(name);
  return snapshot.folders.find((folder) => folder.key === key)?.name ?? name;
}
