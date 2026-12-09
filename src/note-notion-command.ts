import type { Pool } from 'pg';
import { z } from 'zod';
import type { ChannelEvent } from './channels.js';
import { JobLeaseLostError } from './job-lease.js';
import { NotionPublicationError, type NotionNotePublisher } from './note-notion-api.js';
import type { NotionPublicationStore, NotionPublishOperation } from './note-notion-store.js';
import type { ReplyLink } from './reply-links.js';
import { noteExportVersion, type NoteExportSnapshot, type SecondBrain, type SecondBrainNote } from './second-brain.js';
import { SubscriptionInactiveError } from './subscriptions.js';

type Reply = { text: string; links?: ReplyLink[] };
type Publisher = Pick<NotionNotePublisher, 'schema' | 'prepare' | 'find' | 'create' | 'read' | 'hasLink' | 'appendLink'>;
type PublishedNote = NonNullable<Awaited<ReturnType<Publisher['read']>>>;
type Destination = { sourceId: string; publisher: Publisher };
type Copy = Pick<SecondBrainNote, 'title' | 'body'> & { tags: readonly string[] };

interface Options {
  subject: string;
  store: Pick<SecondBrain, 'exportNotes'>;
  publication: Pick<NotionPublicationStore, 'marker' | 'claim' | 'release'>;
  verifyJob(db: Pick<Pool, 'query'>): Promise<void>;
  checkAccess(): Promise<void>;
  connect(beforeDispatch: () => Promise<void>): Promise<Destination | null>;
}

type PageResult = { kind: 'verified' | 'different'; page: PublishedNote }
  | { kind: 'unverified'; detail: string };

const publicationCommand = /^\/(note-notion(?:-setup)?)(?:@\w+)?(?=\s|$)/iu;
const selectedIds = z.array(z.uuid()).min(1).max(4);
const publishUsage = '/note-notion <ID> [<ID> …]\nВыбери до 4 заметок из /notes.';
const connectHint = 'Подключи Notion через /connect, затем повтори команду.';
const prepareHint = 'Сначала отправь /note-notion-setup. Команда добавит в подключённую базу brAIn Notes поле Tags.';

class SelectionChanged extends NotionPublicationError {
  constructor() { super('definite'); }
}

function matchesPage(expected: Copy, actual: PublishedNote): boolean {
  const tags = [...new Set(expected.tags)].sort();
  const received = [...actual.tags].sort();
  return actual.title === expected.title && actual.body === expected.body
    && tags.length === received.length && tags.every((tag, index) => tag === received[index]);
}

async function readPublished(publisher: Publisher, marker: string): Promise<PublishedNote | null> {
  const indexed = await publisher.find(marker);
  if (!indexed) return null;
  const page = await publisher.read(indexed.id);
  if (!page || indexed.marker !== marker || page.marker !== marker) throw new NotionPublicationError('conflict');
  return page;
}

async function writeOnce<T>(options: Options, operation: NotionPublishOperation,
  write: () => Promise<void>, reconcile: () => Promise<T | null>): Promise<T | null> {
  const claim = await options.publication.claim(operation, options.verifyJob);
  if (claim.kind === 'stale') throw new SelectionChanged();
  if (claim.kind !== 'claimed') return reconcile();
  try {
    await write();
  } catch (error) {
    const providerCode = error instanceof NotionPublicationError ? error.code : undefined;
    if (providerCode === 'definite' || error instanceof JobLeaseLostError || error instanceof SubscriptionInactiveError) {
      await options.publication.release(operation, claim.claimId);
    }
    if (providerCode !== 'uncertain') throw error;
    // A timeout or ambiguous response leaves the claim in place. Reconcile by read.
  }
  return reconcile();
}

function providerIssue(error: unknown): string {
  if (!(error instanceof NotionPublicationError) || error instanceof SelectionChanged) throw error;
  if (error.retryAfterSeconds !== undefined) {
    return `Notion просит подождать ${error.retryAfterSeconds} сек.`;
  }
  if (error.code === 'definite') return 'Notion отклонил запись. Проверь доступ к базе или состояние подключения через /settings.';
  if (error.code === 'conflict') return 'Notion вернул несовместимые данные. Проверь подключённую базу через /settings.';
  return 'Notion пока не подтвердил результат.';
}

async function publishNotes(notes: readonly SecondBrainNote[], links: NoteExportSnapshot['links'], destination: Destination,
  options: Options, guard: () => Promise<void>): Promise<Reply> {
  const { publisher, sourceId } = destination;
  const results = new Map<string, PageResult>();
  const linkIssues = new Set<string>();
  const confirmedPages = () => [...results.values()].filter(({ kind }) => kind === 'verified').length;
  let verifiedLinks = 0;

  try {
    if (await publisher.schema() === 'missing') return { text: prepareHint };
  } catch (error) {
    if (error instanceof SelectionChanged) return { text: 'Заметки изменились. Выбери актуальные записи через /notes и повтори.' };
    if (error instanceof NotionPublicationError && error.code === 'conflict') {
      return { text: 'В подключённой базе brAIn Notes несовместимые поля. Проверь, что Tags имеет тип Multi-select.' };
    }
    return { text: providerIssue(error) };
  }

  try {
    const selection = new Map(notes.map(({ id, lastEditedAt, title, body, tags }) => [id, {
      version: { id, lastEditedAt }, copy: { title, body, tags: tags ?? [] },
    }]));
    for (const [id, { version, copy }] of selection) {
      const operation = { subject: options.subject, sourceId, from: version };
      const marker = options.publication.marker(operation);
      try {
        const read = () => readPublished(publisher, marker);
        const page = await read() ?? await writeOnce(options, operation, () => publisher.create(marker, copy), read);
        results.set(id, page ? { kind: matchesPage(copy, page) ? 'verified' : 'different', page }
          : { kind: 'unverified', detail: 'Notion пока не подтвердил страницу.' });
      } catch (error) {
        results.set(id, { kind: 'unverified', detail: providerIssue(error) });
      }
    }

    for (const { from, to } of links) {
      const left = results.get(from);
      const right = results.get(to);
      if (left?.kind !== 'verified' || right?.kind !== 'verified') continue;
      const source = selection.get(from)!;
      const target = selection.get(to)!;
      const operation = { subject: options.subject, sourceId, from: source.version, to: target.version };
      try {
        const readLink = async () => (await publisher.hasLink(left.page.id, right.page.id)) ? true : null;
        const link = await readLink();
        if (link) {
          verifiedLinks += 1;
          continue;
        }
        const origin = await publisher.read(left.page.id);
        const targetPage = await publisher.read(right.page.id);
        if (!origin || !targetPage || origin.marker !== left.page.marker || targetPage.marker !== right.page.marker
          || !matchesPage(source.copy, origin) || !matchesPage(target.copy, targetPage)) {
          linkIssues.add('Одна из страниц в Notion изменилась. Проверь её перед повтором.');
          continue;
        }
        const appended = await writeOnce(options, operation, () => publisher.appendLink(origin.id, targetPage.id), readLink);
        if (appended) verifiedLinks += 1;
      } catch (error) {
        linkIssues.add(providerIssue(error));
      }
    }
    await guard();
  } catch (error) {
    if (!(error instanceof SelectionChanged)) throw error;
    return { text: 'Заметки или связи изменились во время публикации. Выбери актуальные записи через /notes и повтори.\n'
      + `До остановки подтверждено в Notion · заметки ${confirmedPages()}/${notes.length} · связи ${verifiedLinks}/${links.length}` };
  }

  const verifiedPages = confirmedPages();
  const lines = [`Подтверждено в Notion · заметки ${verifiedPages}/${notes.length} · связи ${verifiedLinks}/${links.length}`];
  // Each published page is a tappable title; the page address is not printed.
  const titleLinks: { line: number; length: number; url: string }[] = [];
  for (const { id, title } of notes) {
    const result = results.get(id)!;
    if (result.kind === 'unverified') lines.push(`• ${title} · ${result.detail}`);
    else {
      const status = result.kind === 'different' ? 'копия отличается, оставил её без изменений' : 'готово';
      titleLinks.push({ line: lines.length, length: title.length, url: result.page.url });
      lines.push(`• ${title} · ${status}`);
    }
  }
  lines.push(...linkIssues);
  if (verifiedPages !== notes.length || verifiedLinks !== links.length) {
    lines.push('Повтори /note-notion с теми же ID, чтобы проверить результат и продолжить после явного отказа.');
  }
  const starts: number[] = [];
  let at = 0;
  for (const line of lines) {
    starts.push(at);
    at += line.length + 1;
  }
  const replyLinks = titleLinks.map(({ line, length, url }) => ({ offset: starts[line]! + 2, length, url }));
  return { text: lines.join('\n'), ...(replyLinks.length ? { links: replyLinks } : {}) };
}

export async function noteNotionCommand(event: ChannelEvent, options: Options): Promise<Reply | null> {
  if (event.provider !== 'telegram' || event.chatId !== event.senderId) return null;

  let setup = false;
  let args: string[];
  if (event.input.kind === 'decision' && event.input.data.startsWith('n:p:')) {
    if (event.provenance !== 'direct') return null;
    args = [event.input.data.slice(4)];
  } else if (event.input.kind === 'text') {
    const text = event.input.text.trim();
    const match = publicationCommand.exec(text);
    if (!match) return null;
    if (event.provenance !== 'direct') return { text: 'Отправь команду для Notion напрямую в личном чате.' };
    setup = match[1]?.toLowerCase() === 'note-notion-setup';
    args = text.slice(match[0].length).match(/\S+/gu) ?? [];
  } else {
    return null;
  }

  if (setup) {
    if (args.length) return { text: '/note-notion-setup' };
    await options.checkAccess();
    const destination = await options.connect(options.checkAccess);
    if (!destination) return { text: connectHint };
    try {
      await destination.publisher.prepare();
      await options.checkAccess();
      return { text: 'Поле Tags готово в подключённой базе brAIn Notes.\n' + publishUsage };
    } catch (error) {
      return { text: providerIssue(error) };
    }
  }

  const selected = selectedIds.safeParse(args);
  if (!selected.success) return { text: publishUsage };
  const ids = selected.data.map((id) => id.toLowerCase());
  if (new Set(ids).size !== ids.length) return { text: publishUsage };

  await options.checkAccess();
  const snapshot = await options.store.exportNotes(options.subject, ids);
  await options.checkAccess();
  if (!snapshot) return { text: 'Одна или несколько заметок недоступны. Выбери записи из /notes.' };
  const expected = noteExportVersion(snapshot);
  const guard = async () => {
    await options.checkAccess();
    const current = await options.store.exportNotes(options.subject, ids);
    await options.checkAccess();
    if (!current || noteExportVersion(current) !== expected) throw new SelectionChanged();
  };
  const destination = await options.connect(guard);
  if (!destination) return { text: connectHint };
  return publishNotes(snapshot.notes, snapshot.links, destination, options, guard);
}
