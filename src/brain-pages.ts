import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import type { AgentReply } from './agent.js';
import { agentMessages } from './agent-messages.js';
import {
  brainLine, brainNoteLimit, canonicalFolder, loadBrainSnapshot, notesInFolder, notesWithTag,
  type BrainLabel, type BrainNoteSummary, type BrainSnapshot,
} from './brain-view.js';
import type { ChannelEvent } from './channels.js';
import { commandPromptMac, commandPromptText, commandSpecs, shortId } from './commands.js';
import {
  noteLabelKey, parseNoteFolder, SecondBrainConflictError, type SecondBrain, type SecondBrainNote, type SecondBrainNoteLinks,
} from './second-brain.js';
import { TelegramBotApiError, type TelegramButton, type TelegramRichBlock, type TelegramRichMessage } from './telegram.js';
import type { BotLanguage } from './telegram-profiles.js';

/**
 * The in-chat pages of the brain view (docs/BRAIN_VIEW.md): /brain opens an overview in the private chat and its buttons
 * edit that message in place to show a folder, a tag, a note or the "move to folder" menu.
 *
 * Every button is `bw:<action>:<ref>:<mac>`. The MAC binds the button to the account and the sender who saw it, so a
 * button copied, forged or pressed by anyone else does nothing. Folder and tag names never travel in a button: the ref is a
 * keyed 8-character hash, resolved against the owner's own snapshot. Note text never travels in a button either.
 */

export type BrainOwner = { accountId: string; senderId: string };
type Action = 'o' | 'F' | 'T' | 'f' | 't' | 'n' | 'm' | 's' | 'p';
type PageLanguage = 'ru' | 'en';

/** Notes or folders per page. */
export const brainPageSize = 8;
const overviewFolderButtons = 6;
const overviewTagButtons = 6;
const overviewRecent = 5;
const listedLabels = 10;
const relatedLimit = 3;
const noteSnippetLength = 600;
const listSnippetLength = 80;
const buttonTitleLength = 40;
const maxPageText = 4000;
const maxPage = 999;

// ---------- buttons ----------

function buttonKey(key: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', key, '', 'brAIn brain view button v1', 32));
}

function buttonMac(key: Buffer, owner: BrainOwner, action: Action, ref: string): Buffer {
  return createHmac('sha256', buttonKey(key)).update(JSON.stringify([owner.accountId, owner.senderId, action, ref])).digest().subarray(0, 12);
}

/** Button data bound to the owner who sees it: `bw:<action>:<ref>:<mac>`, at most 63 bytes (Telegram allows 64). */
export function brainButtonData(key: Buffer, owner: BrainOwner, action: Action, ref: string): string {
  return `bw:${action}:${ref}:${buttonMac(key, owner, action, ref).toString('base64url')}`;
}

/**
 * The short ref of a folder or tag in a button: 8 characters of a keyed hash over the owner and the name's comparison key.
 * It reveals nothing about the name and means nothing for another owner; the server maps it back through the snapshot.
 */
export function brainLabelRef(key: Buffer, owner: BrainOwner, kind: 'folder' | 'tag', labelKey: string): string {
  const refKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn brain view label v1', 32));
  return createHmac('sha256', refKey).update(JSON.stringify([kind, owner.accountId, owner.senderId, labelKey]))
    .digest().subarray(0, 6).toString('base64url');
}

const labelRef = '[A-Za-z0-9_-]{8}';
const hexId = '[0-9a-f]{32}';
const pageRef = '(?:0|[1-9][0-9]{0,2})';
const refPatterns: Record<Action, RegExp> = {
  o: /^-$/u,
  F: new RegExp(`^${pageRef}$`, 'u'),
  T: new RegExp(`^${pageRef}$`, 'u'),
  f: new RegExp(`^(?:${labelRef}|-)\\.${pageRef}$`, 'u'),
  t: new RegExp(`^${labelRef}\\.${pageRef}$`, 'u'),
  n: new RegExp(`^${hexId}$`, 'u'),
  m: new RegExp(`^${hexId}\\.${pageRef}$`, 'u'),
  s: new RegExp(`^${hexId}\\.(?:${labelRef}|-)$`, 'u'),
  p: new RegExp(`^${hexId}$`, 'u'),
};
const buttonPattern = /^bw:([oFTftnmsp]):([A-Za-z0-9_.-]{1,48}):([A-Za-z0-9_-]{16})$/u;

/** The verified action and ref of a brain button pressed by `owner`, or null for a forged, altered or foreign one. */
export function verifyBrainButton(key: Buffer, owner: BrainOwner, data: string): { action: Action; ref: string } | null {
  const match = buttonPattern.exec(data);
  if (!match) return null;
  const [, action, ref, mac] = match as unknown as [string, Action, string, string];
  if (!refPatterns[action].test(ref)) return null;
  const expected = buttonMac(key, owner, action, ref);
  const actual = Buffer.from(mac, 'base64url');
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? { action, ref } : null;
}

function hex(id: string): string {
  return id.replaceAll('-', '').toLowerCase();
}

function uuid(value: string): string {
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

// ---------- copy ----------

const copy = {
  ru: {
    title: 'Второй мозг',
    totals: (notes: number, folders: number, tags: number) => `Заметок: ${notes} · папок: ${folders} · тегов: ${tags}`,
    truncated: (limit: number) => `Здесь последние ${limit} заметок, более старые не вошли.`,
    folders: 'Папки', tags: 'Теги', recent: 'Недавние', unfiled: 'Без папки',
    noNotes: 'Заметок пока нет. Напиши или надиктуй мысль, и я её сохраню.',
    noFolders: 'Папок пока нет. Открой заметку и нажми «📁 Папка», чтобы создать первую.',
    noTags: 'Тегов пока нет.',
    more: (count: number) => `…и ещё ${count}`,
    allFolders: '📁 Все папки', allTags: '# Все теги',
    folderTitle: (name: string) => `Папка «${name}»`, tagTitle: (name: string) => `Тег «${name}»`,
    count: (count: number) => `Заметок: ${count}`,
    page: (page: number, pages: number) => `Страница ${page} из ${pages}`,
    back: '↩ Назад', overview: '🧠 Обзор', previous: '◀', next: '▶',
    folderLine: (name: string) => `Папка: ${name}`, noFolder: 'Папка: нет',
    tagsLine: (tags: string) => `Теги: ${tags}`,
    outgoing: 'Ссылается на', incoming: 'На неё ссылаются', related: 'Похожие по тегам',
    open: '📄 Открыть целиком', move: '📁 Папка',
    moveTitle: (title: string) => `Куда положить «${title}»?`,
    newFolder: '➕ Новая папка', takeOut: 'Без папки', current: (name: string) => `✓ ${name}`,
    moved: (name: string) => `Заметка теперь в папке «${name}».`, takenOut: 'Заметка теперь без папки.',
    changed: 'Заметка изменилась, пока ты выбирал папку. Открой её снова через /brain.',
    notFound: 'Заметка не найдена. Открой актуальный список через /brain.',
    folderRules: 'Название папки: до 60 символов, только буквы, цифры, пробелы и дефисы. Попробуй ещё раз через «📁 Папка».',
    folderUsage: 'Открой заметку через /brain и нажми «📁 Папка».',
    unavailable: 'Эта команда сейчас недоступна.',
    map: '🧠 Карта мозга',
  },
  en: {
    title: 'Second brain',
    totals: (notes: number, folders: number, tags: number) => `Notes: ${notes} · folders: ${folders} · tags: ${tags}`,
    truncated: (limit: number) => `This shows your latest ${limit} notes; older ones are left out.`,
    folders: 'Folders', tags: 'Tags', recent: 'Recent', unfiled: 'No folder',
    noNotes: 'No notes yet. Write or dictate a thought and I will keep it.',
    noFolders: 'No folders yet. Open a note and tap “📁 Folder” to create the first one.',
    noTags: 'No tags yet.',
    more: (count: number) => `…and ${count} more`,
    allFolders: '📁 All folders', allTags: '# All tags',
    folderTitle: (name: string) => `Folder “${name}”`, tagTitle: (name: string) => `Tag “${name}”`,
    count: (count: number) => `Notes: ${count}`,
    page: (page: number, pages: number) => `Page ${page} of ${pages}`,
    back: '↩ Back', overview: '🧠 Overview', previous: '◀', next: '▶',
    folderLine: (name: string) => `Folder: ${name}`, noFolder: 'Folder: none',
    tagsLine: (tags: string) => `Tags: ${tags}`,
    outgoing: 'Links to', incoming: 'Linked from', related: 'Related by tags',
    open: '📄 Open in full', move: '📁 Folder',
    moveTitle: (title: string) => `Where should “${title}” go?`,
    newFolder: '➕ New folder', takeOut: 'No folder', current: (name: string) => `✓ ${name}`,
    moved: (name: string) => `The note is now in “${name}”.`, takenOut: 'The note is no longer in a folder.',
    changed: 'The note changed while you were choosing a folder. Open it again with /brain.',
    notFound: 'Note not found. Open the current list with /brain.',
    folderRules: 'A folder name has up to 60 characters: letters, digits, spaces and hyphens only. Try again with “📁 Folder”.',
    folderUsage: 'Open a note with /brain and tap “📁 Folder”.',
    unavailable: 'This command is not available right now.',
    map: '🧠 Brain map',
  },
} as const;
type Copy = (typeof copy)[PageLanguage];

/** Pages are written in Russian and English; Kazakh readers get the Russian page, like most of the note screens. */
export function brainPageLanguage(language: BotLanguage | undefined): PageLanguage {
  return language === 'en' ? 'en' : 'ru';
}

// ---------- pages ----------

type PageSection = { heading?: string; lines: string[]; list?: true };

/** One screen, rendered as plain text (always works) and as a rich message (Bot API 10.5). */
export interface BrainPage {
  /** A one-line result shown above the title, e.g. after a move. */
  notice?: string;
  title: string;
  summary?: string;
  sections: PageSection[];
  footer?: string;
  buttons: TelegramButton[];
}

/** The plain-text form of a page: readable on its own, no parse mode, at most 4000 characters. */
export function brainPageText(page: BrainPage): string {
  const parts = [
    ...(page.notice ? [page.notice, ''] : []),
    page.title,
    ...(page.summary ? [page.summary] : []),
    ...page.sections.flatMap((section) => ['', ...(section.heading ? [section.heading] : []),
      ...section.lines.map((line) => section.list ? `• ${line}` : line)]),
    ...(page.footer ? ['', page.footer] : []),
  ];
  const text = parts.join('\n');
  return text.length <= maxPageText ? text : `${text.slice(0, maxPageText - 1)}…`;
}

function paragraphs(text: string): TelegramRichBlock[] {
  return text.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => ({ type: 'paragraph', text: line }));
}

/** The rich form of a page: only plain-string blocks (one paragraph per line), so no note text can become markup. */
export function brainPageRich(page: BrainPage): TelegramRichMessage {
  const blocks: TelegramRichBlock[] = [
    ...(page.notice ? paragraphs(page.notice) : []),
    { type: 'heading', text: page.title, size: 2 },
    ...(page.summary ? paragraphs(page.summary) : []),
  ];
  for (const section of page.sections) {
    const lines = section.lines.map((line) => line.trim()).filter(Boolean);
    if (!lines.length) continue;
    if (section.heading) blocks.push({ type: 'heading', text: section.heading, size: 3 });
    if (section.list) blocks.push({ type: 'list', items: lines.map((text) => ({ blocks: [{ type: 'paragraph', text }] })) });
    else blocks.push(...lines.map((text) => ({ type: 'paragraph' as const, text })));
  }
  if (page.footer) blocks.push({ type: 'footer', text: page.footer });
  return { blocks };
}

/** What a page handler returns: the plain page in `text` plus its rich form for the Telegram sender. */
export type BrainReply = AgentReply & { rich?: TelegramRichMessage };

export interface BrainPageContext {
  key: Buffer;
  owner: BrainOwner;
  language: PageLanguage;
  timezone: string;
  /** The brain map Mini App (BRAIN_WEBAPP_URL). Absent: the overview has no map button. */
  webAppUrl?: string;
}

function button(context: BrainPageContext, text: string, action: Action, ref: string, sameRow = false): TelegramButton {
  return { text, data: brainButtonData(context.key, context.owner, action, ref), ...(sameRow ? { sameRow: true } : {}) };
}

function day(value: string, context: BrainPageContext): string {
  const date = new Date(value);
  const options: Intl.DateTimeFormatOptions = { day: '2-digit', month: '2-digit', year: 'numeric' };
  try {
    return new Intl.DateTimeFormat(context.language === 'en' ? 'en-GB' : 'ru-RU', { ...options, timeZone: context.timezone }).format(date);
  } catch {
    return new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' }).format(date);
  }
}

function pages(count: number): number {
  return Math.max(1, Math.ceil(count / brainPageSize));
}

function clampPage(page: number, count: number): number {
  return Math.min(Math.max(0, page), pages(count) - 1);
}

function pager(context: BrainPageContext, action: Action, refFor: (page: number) => string, page: number, count: number): TelegramButton[] {
  const last = pages(count) - 1;
  const buttons: TelegramButton[] = [];
  if (page > 0) buttons.push(button(context, copy[context.language].previous, action, refFor(page - 1)));
  if (page < last) buttons.push(button(context, copy[context.language].next, action, refFor(page + 1), buttons.length > 0));
  return buttons;
}

function folderRef(context: BrainPageContext, name: string | undefined): string {
  return name === undefined ? '-' : brainLabelRef(context.key, context.owner, 'folder', noteLabelKey(name));
}

function tagRef(context: BrainPageContext, name: string): string {
  return brainLabelRef(context.key, context.owner, 'tag', noteLabelKey(name));
}

function labelLine(label: BrainLabel): string {
  return `${label.name} · ${label.count}`;
}

function capped(lines: string[], limit: number, text: Copy): string[] {
  return lines.length > limit ? [...lines.slice(0, limit), text.more(lines.length - limit)] : lines;
}

/** The overview: totals, folders, top tags and the latest notes. */
export function overviewPage(snapshot: BrainSnapshot, context: BrainPageContext): BrainPage {
  const text = copy[context.language];
  const folders = [...snapshot.folders.map(labelLine), ...(snapshot.unfiled && snapshot.folders.length ? [`${text.unfiled} · ${snapshot.unfiled}`] : [])];
  const buttons: TelegramButton[] = [
    ...snapshot.folders.slice(0, overviewFolderButtons).map((folder) => button(context, `📁 ${brainLine(folder.name, buttonTitleLength)} · ${folder.count}`, 'f', `${folderRef(context, folder.name)}.0`)),
    ...(snapshot.unfiled && snapshot.folders.length ? [button(context, `${text.unfiled} · ${snapshot.unfiled}`, 'f', '-.0')] : []),
    ...(snapshot.folders.length > overviewFolderButtons ? [button(context, text.allFolders, 'F', '0')] : []),
    ...snapshot.tags.slice(0, overviewTagButtons).map((tag, index) => button(context, `# ${brainLine(tag.name, 20)} · ${tag.count}`, 't', `${tagRef(context, tag.name)}.0`, index % 3 !== 0)),
    ...(snapshot.tags.length > overviewTagButtons ? [button(context, text.allTags, 'T', '0')] : []),
    ...snapshot.notes.slice(0, overviewRecent).map((note, index) => button(context, `${index + 1}. ${brainLine(note.title, buttonTitleLength)}`, 'n', hex(note.id))),
  ];
  // The map button opens the Mini App (a web_app button, no callback data): first, and even for an empty brain.
  const map: TelegramButton[] = context.webAppUrl ? [{ text: text.map, data: '', webApp: context.webAppUrl }] : [];
  if (!snapshot.notes.length) return { title: text.title, sections: [{ lines: [text.noNotes] }], buttons: map };
  return {
    title: text.title,
    summary: text.totals(snapshot.notes.length, snapshot.folders.length, snapshot.tags.length),
    sections: [
      { heading: text.folders, lines: folders.length ? capped(folders, listedLabels, text) : [text.noFolders], ...(folders.length ? { list: true as const } : {}) },
      { heading: text.tags, lines: snapshot.tags.length ? [capped(snapshot.tags.map(labelLine), listedLabels, text).join(' · ')] : [text.noTags] },
      { heading: text.recent, lines: snapshot.notes.slice(0, overviewRecent).map((note, index) => `${index + 1}. ${brainLine(note.title, 80)} · ${day(note.receivedAt, context)}`) },
    ],
    ...(snapshot.truncated ? { footer: text.truncated(brainNoteLimit) } : {}),
    buttons: [...map, ...buttons],
  };
}

/** Every folder (or every tag), eight per page. */
export function labelsPage(snapshot: BrainSnapshot, kind: 'folder' | 'tag', page: number, context: BrainPageContext): BrainPage {
  const text = copy[context.language];
  const labels = kind === 'folder' ? snapshot.folders : snapshot.tags;
  const current = clampPage(page, labels.length);
  const shown = labels.slice(current * brainPageSize, (current + 1) * brainPageSize);
  const action: Action = kind === 'folder' ? 'F' : 'T';
  return {
    title: kind === 'folder' ? text.folders : text.tags,
    summary: text.page(current + 1, pages(labels.length)),
    sections: [{ lines: shown.length ? shown.map(labelLine) : [kind === 'folder' ? text.noFolders : text.noTags], ...(shown.length ? { list: true as const } : {}) }],
    buttons: [
      ...shown.map((label) => kind === 'folder'
        ? button(context, `📁 ${brainLine(label.name, buttonTitleLength)} · ${label.count}`, 'f', `${folderRef(context, label.name)}.0`)
        : button(context, `# ${brainLine(label.name, buttonTitleLength)} · ${label.count}`, 't', `${tagRef(context, label.name)}.0`)),
      ...(kind === 'folder' && snapshot.unfiled && current === pages(labels.length) - 1 ? [button(context, `${text.unfiled} · ${snapshot.unfiled}`, 'f', '-.0')] : []),
      ...pager(context, action, String, current, labels.length),
      button(context, text.overview, 'o', '-'),
    ],
  };
}

/** The notes of one folder or tag, eight per page, newest first. */
export function notesPage(title: string, notes: readonly BrainNoteSummary[], page: number, action: 'f' | 't', ref: string,
  context: BrainPageContext): BrainPage {
  const text = copy[context.language];
  const current = clampPage(page, notes.length);
  const shown = notes.slice(current * brainPageSize, (current + 1) * brainPageSize);
  const first = current * brainPageSize;
  return {
    title,
    summary: `${text.count(notes.length)} · ${text.page(current + 1, pages(notes.length))}`,
    sections: [{ lines: shown.flatMap((note, index) => [
      `${first + index + 1}. ${brainLine(note.title, 80)} · ${day(note.receivedAt, context)}`,
      ...(note.snippet && note.snippet !== brainLine(note.title, 180) ? [`   ${brainLine(note.snippet, listSnippetLength)}`] : []),
    ]) }],
    buttons: [
      ...shown.map((note, index) => button(context, `${first + index + 1}. ${brainLine(note.title, buttonTitleLength)}`, 'n', hex(note.id))),
      ...pager(context, action, (target) => `${ref}.${target}`, current, notes.length),
      button(context, text.overview, 'o', '-'),
    ],
  };
}

function titled(notes: ReadonlyArray<{ id: string; title: string }>): string[] {
  return notes.map((note) => brainLine(note.title, 60));
}

/** One note: title, folder, tags, a body snippet, its links and up to three notes that share its tags. */
export function notePage(note: SecondBrainNote, links: SecondBrainNoteLinks | null, context: BrainPageContext, notice?: string): BrainPage {
  const text = copy[context.language];
  const outgoing = links?.outgoing ?? [];
  const incoming = links?.incoming ?? [];
  const related = (links?.related ?? []).slice(0, relatedLimit);
  const linked = new Map<string, string>();
  for (const item of [...outgoing, ...incoming, ...related.map(({ note: relatedNote }) => relatedNote)]) {
    if (item.id.toLowerCase() !== note.id.toLowerCase() && !linked.has(item.id.toLowerCase())) linked.set(item.id.toLowerCase(), item.title);
  }
  const id = hex(note.id);
  return {
    ...(notice ? { notice } : {}),
    title: brainLine(note.title, 180) || '…',
    summary: [note.folder ? text.folderLine(note.folder) : text.noFolder,
      ...(note.tags?.length ? [text.tagsLine(note.tags.join(' · '))] : [])].join('\n'),
    sections: [
      { lines: [brainLine(note.body, noteSnippetLength)] },
      ...(outgoing.length ? [{ heading: text.outgoing, lines: titled(outgoing), list: true as const }] : []),
      ...(incoming.length ? [{ heading: text.incoming, lines: titled(incoming), list: true as const }] : []),
      ...(related.length ? [{ heading: text.related, lines: related.map(({ note: item, tags }) => `${brainLine(item.title, 60)} (${tags.join(', ')})`), list: true as const }] : []),
    ],
    footer: day(note.receivedAt, context),
    buttons: [
      ...[...linked].slice(0, brainPageSize).map(([linkedId, title]) => button(context, `↗ ${brainLine(title, buttonTitleLength)}`, 'n', hex(linkedId))),
      { text: text.open, data: `n:s:${note.id.toLowerCase()}` },
      button(context, text.move, 'm', `${id}.0`, true),
      button(context, text.back, 'f', `${folderRef(context, note.folder)}.0`),
      button(context, text.overview, 'o', '-', true),
    ],
  };
}

/** Where to put a note: the owner's folders, «Без папки» and «Новая папка». */
export function movePage(note: SecondBrainNote, snapshot: BrainSnapshot, page: number, context: BrainPageContext): BrainPage {
  const text = copy[context.language];
  const id = hex(note.id);
  const current = clampPage(page, snapshot.folders.length);
  const shown = snapshot.folders.slice(current * brainPageSize, (current + 1) * brainPageSize);
  const noteFolder = note.folder === undefined ? undefined : noteLabelKey(note.folder);
  return {
    title: text.moveTitle(brainLine(note.title, 80)),
    summary: [note.folder ? text.folderLine(note.folder) : text.noFolder,
      ...(snapshot.folders.length > brainPageSize ? [text.page(current + 1, pages(snapshot.folders.length))] : [])].join('\n'),
    sections: [],
    buttons: [
      ...shown.map((folder) => button(context, folder.key === noteFolder ? text.current(brainLine(folder.name, buttonTitleLength))
        : `📁 ${brainLine(folder.name, buttonTitleLength)}`, 's', `${id}.${folderRef(context, folder.name)}`)),
      ...pager(context, 'm', (target) => `${id}.${target}`, current, snapshot.folders.length),
      button(context, text.newFolder, 'p', id),
      ...(note.folder ? [button(context, text.takeOut, 's', `${id}.-`, true)] : []),
      button(context, text.back, 'n', id),
    ],
  };
}

// ---------- handler ----------

export interface BrainViewOptions {
  /** BRAIN_VIEW_ENABLED. Off: a stale button or a folder answer only gets a short neutral reply; /brain stays ordinary text. */
  enabled: boolean;
  /** The inbox key. Button MACs, label refs and the new-folder prompt are derived from it. */
  key: Buffer;
  /** The sender's own privacy subject: every read and write is limited to it. */
  subject: string;
  store: Pick<SecondBrain, 'brainNotes' | 'get' | 'linkedNotes' | 'setFolder'>;
  language: () => Promise<BotLanguage | undefined>;
  timezone: () => Promise<string | undefined>;
  /** Throws SubscriptionInactiveError without access; also checks the job lease before a write. */
  checkAccess: () => Promise<void>;
  /** The brain map Mini App URL (BRAIN_WEBAPP_ENABLED and BRAIN_WEBAPP_URL). Absent: no map button on the overview. */
  webAppUrl?: string;
}

const brainCommand = /^\/brain(?:@[\w_]+)?\s*$/iu;
const folderCommand = /^\/note-folder(?:@[\w_]+)?(?=\s|$)/iu;
const folderArguments = /^\/note-folder(?:@[\w_]+)?(?:\s+(\S+)(?:\s+([\s\S]+))?)?\s*$/iu;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

function privateOwner(event: ChannelEvent): boolean {
  return event.provider === 'telegram' && event.provenance === 'direct' && event.chatId === event.senderId && event.channel === undefined;
}

function pageReply(page: BrainPage, edit: boolean): BrainReply {
  return { text: brainPageText(page), buttons: page.buttons, rich: brainPageRich(page), ...(edit ? { edit: true as const } : {}) };
}

/**
 * The brain view: `/brain`, its `bw:` buttons and the note_folder command (the answer to the «Новая папка» prompt).
 * Null for any other input. While BRAIN_VIEW_ENABLED is off a stale button or a folder answer only gets a short neutral
 * reply and `/brain` goes on as ordinary text, as before the feature existed.
 */
export async function brainViewCommand(event: ChannelEvent, options: BrainViewOptions): Promise<BrainReply | null> {
  const data = event.input.kind === 'decision' ? event.input.data : undefined;
  const text = event.input.kind === 'text' ? event.input.text.trim() : '';
  const isButton = data?.startsWith('bw:') ?? false;
  const isFolder = folderCommand.test(text);
  const isBrain = brainCommand.test(text);
  if (!isButton && !isFolder && !isBrain) return null;
  if (!options.enabled && isBrain) return null;
  const language = await options.language() ?? event.languageHint;
  const expired = { text: agentMessages(language).buttonExpired };
  if (!options.enabled) return isButton ? expired : { text: copy[brainPageLanguage(language)].unavailable };
  if (!privateOwner(event)) return isButton ? expired : null;
  const owner = { accountId: event.accountId, senderId: event.senderId };
  const context: BrainPageContext = { key: options.key, owner, language: brainPageLanguage(language),
    timezone: await options.timezone() ?? 'Asia/Almaty', ...(options.webAppUrl ? { webAppUrl: options.webAppUrl } : {}) };
  if (isBrain) {
    await options.checkAccess();
    return pageReply(overviewPage(await loadBrainSnapshot(options.store, options.subject), context), false);
  }
  if (isFolder) return folderAnswer(text, options, context);
  const button = verifyBrainButton(options.key, owner, data!);
  if (!button) return expired;
  await options.checkAccess();
  return await pressed(button.action, button.ref, options, context, language) ?? expired;
}

async function pressed(action: Action, ref: string, options: BrainViewOptions, context: BrainPageContext,
  language: BotLanguage | undefined): Promise<BrainReply | null> {
  const { store, subject } = options;
  const [first = '', second = ''] = ref.split('.');
  if (action === 'n') return openNote(uuid(first), options, context);
  if (action === 'p') {
    const note = await store.get(subject, uuid(first));
    if (!note || note.status !== 'open') return null;
    const spec = commandSpecs.find((candidate) => candidate.name === 'note_folder')!;
    const id = shortId(note.id);
    const mac = commandPromptMac(options.key, { ...context.owner, chatId: context.owner.senderId }, spec.name, id);
    return { text: commandPromptText(spec, language ?? 'ru', id, mac), bindReplyPrompt: async () => undefined };
  }
  if (action === 's') return setFolder(uuid(first), second, options, context);
  const snapshot = await loadBrainSnapshot(store, subject);
  if (action === 'o') return pageReply(overviewPage(snapshot, context), true);
  if (action === 'F' || action === 'T') return pageReply(labelsPage(snapshot, action === 'F' ? 'folder' : 'tag', Number(first), context), true);
  if (action === 'm') {
    const note = await store.get(subject, uuid(first));
    if (!note || note.status !== 'open') return null;
    return pageReply(movePage(note, snapshot, Number(second), context), true);
  }
  const text = copy[context.language];
  if (action === 'f') {
    if (first === '-') return pageReply(notesPage(text.unfiled, notesInFolder(snapshot, null), Number(second), 'f', '-', context), true);
    const folder = snapshot.folders.find((candidate) => folderRef(context, candidate.name) === first);
    return folder ? pageReply(notesPage(text.folderTitle(folder.name), notesInFolder(snapshot, folder.key), Number(second), 'f', first, context), true) : null;
  }
  const tag = snapshot.tags.find((candidate) => tagRef(context, candidate.name) === first);
  return tag ? pageReply(notesPage(text.tagTitle(tag.name), notesWithTag(snapshot, tag.key), Number(second), 't', first, context), true) : null;
}

async function openNote(id: string, options: BrainViewOptions, context: BrainPageContext, notice?: string, edit = true): Promise<BrainReply | null> {
  const note = await options.store.get(options.subject, id);
  if (!note || note.status !== 'open') return null;
  return pageReply(notePage(note, await options.store.linkedNotes(options.subject, note.id), context, notice), edit);
}

async function setFolder(id: string, ref: string, options: BrainViewOptions, context: BrainPageContext): Promise<BrainReply | null> {
  let folder: string | null = null;
  if (ref !== '-') {
    const snapshot = await loadBrainSnapshot(options.store, options.subject);
    const found = snapshot.folders.find((candidate) => folderRef(context, candidate.name) === ref);
    if (!found) return null;
    folder = found.name;
  }
  return moveNote(id, folder, options, context, true);
}

async function moveNote(id: string, folder: string | null, options: BrainViewOptions, context: BrainPageContext, edit: boolean): Promise<BrainReply | null> {
  const text = copy[context.language];
  const before = await options.store.get(options.subject, id);
  if (!before || before.status !== 'open') return null;
  await options.checkAccess();
  let moved: SecondBrainNote | null;
  try {
    moved = await options.store.setFolder(options.subject, before.id, folder, before.lastEditedAt);
  } catch (error) {
    if (error instanceof SecondBrainConflictError) return { text: text.changed };
    throw error;
  }
  if (!moved) return null;
  return pageReply(notePage(moved, await options.store.linkedNotes(options.subject, moved.id), context,
    folder === null ? text.takenOut : text.moved(folder)), edit);
}

/** note_folder with a note id and a name (or clear): the answer to the «Новая папка» prompt, or the same command typed by hand. */
async function folderAnswer(command: string, options: BrainViewOptions, context: BrainPageContext): Promise<BrainReply> {
  const text = copy[context.language];
  const [, id, value] = folderArguments.exec(command) ?? [];
  if (!id || !value) return { text: text.folderUsage };
  if (!uuidPattern.test(id)) return { text: text.notFound };
  const cleared = /^(?:clear|-)$/iu.test(value.trim());
  const typed = cleared ? null : parseNoteFolder(value);
  if (!cleared && typed === null) return { text: text.folderRules };
  await options.checkAccess();
  // A new name that only differs in case or ё from an existing folder joins that folder.
  const folder = typed === null ? null : canonicalFolder(await loadBrainSnapshot(options.store, options.subject), typed);
  return await moveNote(id.toLowerCase(), folder, options, context, false) ?? { text: text.notFound };
}

// ---------- delivery ----------

export interface RichPageSender {
  sendRich(chatId: string, rich: TelegramRichMessage, buttons?: readonly TelegramButton[]): Promise<void>;
  editRich(chatId: string, messageId: number, rich: TelegramRichMessage, buttons?: readonly TelegramButton[]): Promise<void>;
}

/** Whether this process still tries rich messages. Telegram refusing sendRichMessage itself turns them off until a restart. */
export type RichPageState = { enabled: boolean };

/** Rethrows anything but a 400 or 404 from the Bot API (Telegram refused this request), e.g. a rate limit or a network failure. */
function assertRefused(error: unknown): asserts error is TelegramBotApiError {
  if (!(error instanceof TelegramBotApiError) || (error.status !== 400 && error.status !== 404)) throw error;
}

function richOff(state: RichPageState, warn: (message: string) => void): false {
  state.enabled = false;
  warn('Telegram refused a rich brain page; brain pages use plain text until the worker restarts');
  return false;
}

/**
 * Sends (or, with a message id, edits in place) the rich form of a page. True when Telegram accepted it, or when an edit
 * changed nothing because the message already shows this page. False means "send the plain page instead".
 *
 * Only a refusal of sendRichMessage itself (400/404: an older Bot API or a schema change), or an error that says rich messages
 * are unsupported, turns rich pages off for the rest of the process. A refused EDIT is usually about that one message (too
 * old to edit, deleted, not the bot's): the page is then sent as a new rich message and rich pages stay on. Any other failure
 * (rate limit, network) is thrown, so the job is retried as usual.
 */
export async function deliverRichPage(sender: RichPageSender, chatId: string, messageId: number | undefined, rich: TelegramRichMessage,
  buttons: readonly TelegramButton[], state: RichPageState, warn: (message: string) => void = console.warn): Promise<boolean> {
  if (!state.enabled) return false;
  if (messageId !== undefined) {
    try {
      await sender.editRich(chatId, messageId, rich, buttons);
      return true;
    } catch (error) {
      if (error instanceof TelegramBotApiError && error.notModified) return true;
      assertRefused(error);
      if (error.richRefused) return richOff(state, warn);
    }
  }
  try {
    await sender.sendRich(chatId, rich, buttons);
    return true;
  } catch (error) {
    assertRefused(error);
    return richOff(state, warn);
  }
}
