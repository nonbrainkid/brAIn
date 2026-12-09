import { z } from 'zod';
import type { ChannelEvent } from './channels.js';
import { GitHubNotesError, type GitHubNotesClient, type GitHubNotesDestination, type GitHubNotesHead } from './note-github-api.js';
import { githubNotePath, GitHubNoteFileLimitError, type GitHubNoteFiles } from './note-github-files.js';
import { linkedLine, type ReplyLink } from './reply-links.js';
import { maxExportNotes, noteExportVersion, type NoteExportSnapshot, type SecondBrain } from './second-brain.js';

interface Options {
  subject: string;
  destination: GitHubNotesDestination | null;
  store: Pick<SecondBrain, 'exportNotes'>;
  renderer: Pick<GitHubNoteFiles, 'prepare'>;
  grants: { current(): Promise<string | null>; enable(): Promise<void>; disable(): Promise<void> };
  checkAccess(): Promise<void>;
  createClient(beforeDispatch: () => Promise<void>): Pick<GitHubNotesClient, 'read' | 'commit'>;
}

type Reply = { text: string; links?: ReplyLink[] };

const githubCommand = /^\/(note-github(?:-connect|-disconnect)?)(?:@\w+)?(?=\s|$)/iu;
const selectedIds = z.array(z.uuid()).min(1).max(maxExportNotes);
const destinationMissing = 'Для этого чата пока не назначен приватный репозиторий GitHub.';
const verifyLater = 'Пока не удалось подтвердить файлы на ветке GitHub. Повтори ту же команду, чтобы бот сначала сверил текущие файлы.';

class PublicationChanged extends Error {
  constructor(readonly reason: 'selection' | 'grant') { super(reason); }
}

function sameBytes(actual: Uint8Array | undefined, expected: Uint8Array): boolean {
  return actual !== undefined && Buffer.compare(actual, expected) === 0;
}

function receipt(destination: GitHubNotesDestination, head: GitHubNotesHead, count: number, already: boolean): Reply {
  if (!/^[a-f0-9]{40}$/u.test(head.oid)) return { text: verifyLater };
  const url = `https://github.com/${encodeURIComponent(destination.owner)}/${encodeURIComponent(destination.repo)}/commit/${head.oid}`;
  const status = already ? 'Заметки уже на этой ветке GitHub' : 'Подтверждено в GitHub';
  return linkedLine(`${status} · заметок ${count}\n`, 'Открыть коммит', '', url, 'github-commit');
}

function providerIssue(error: unknown): Reply {
  if (!(error instanceof GitHubNotesError)) throw error;
  if (error.code === 'denied') return { text: 'GitHub не подтвердил доступ к приватному репозиторию. Проверь подключение приложения GitHub и целевую ветку.' };
  if (error.code === 'conflict') return { text: 'GitHub вернул неожиданное состояние репозитория или ветки. Проверь назначенную ветку и повтори команду.' };
  if (error.code === 'uncertain') return { text: verifyLater };
  return { text: 'GitHub пока недоступен. Повтори команду позже.' };
}

async function publish(selection: NoteExportSnapshot, ids: readonly string[], destination: GitHubNotesDestination,
  generation: string, options: Options): Promise<Reply> {
  const paths = ids.map(githubNotePath);
  const expected = noteExportVersion(selection);
  const guard = async () => {
    await options.checkAccess();
    const current = await options.store.exportNotes(options.subject, ids);
    if (!current || noteExportVersion(current) !== expected) throw new PublicationChanged('selection');
    if (await options.grants.current() !== generation) throw new PublicationChanged('grant');
    await options.checkAccess();
  };

  try {
    const client = options.createClient(guard);
    const initial = await client.read(paths);
    await guard();
    const { files, conflicts } = options.renderer.prepare(selection, initial.files, {
      subject: options.subject, repositoryId: destination.repositoryId, branch: destination.branch,
    });
    if (conflicts.length) {
      return { text: 'В GitHub уже есть другие версии этих файлов. Весь набор оставлен без изменений. '
        + 'Проверь файлы на ветке или выбери другой набор через /notes.\n' + conflicts.map(githubNotePath).join('\n') };
    }
    if (files.size !== paths.length || paths.some((path) => !files.has(path))) {
      return { text: 'Не удалось подготовить весь набор заметок. Открой /notes и повтори выбор.' };
    }
    const changes = new Map([...files].filter(([path, bytes]) => !sameBytes(initial.files.get(path), bytes)));
    if (!changes.size) return receipt(destination, initial, ids.length, true);

    try {
      await client.commit({ oid: initial.oid, branchId: initial.branchId }, changes);
    } catch (error) {
      if (!(error instanceof GitHubNotesError) || (error.code !== 'uncertain' && error.code !== 'conflict')) throw error;
      // A timed-out or conflicting request can already be reflected on the branch.
    }

    let verified: GitHubNotesHead;
    try {
      verified = await client.read(paths);
    } catch (error) {
      if (!(error instanceof GitHubNotesError)) throw error;
      return { text: verifyLater };
    }
    await guard();
    if (verified.branchId === initial.branchId && [...files].every(([path, bytes]) => sameBytes(verified.files.get(path), bytes))) {
      return receipt(destination, verified, ids.length, false);
    }
    if (verified.oid !== initial.oid || verified.branchId !== initial.branchId) {
      return { text: 'Ветка GitHub изменилась. Файлы выбранного набора пока не подтверждены. Повтори команду, чтобы сверить новую версию ветки.' };
    }
    return { text: verifyLater };
  } catch (error) {
    if (error instanceof PublicationChanged) {
      return { text: error.reason === 'grant'
        ? 'Разрешение на публикацию в GitHub изменилось. Проверь ветку и состояние подключения через /note-github.'
        : 'Выбранные заметки или связи изменились. Проверь ветку в GitHub и заново выбери заметки через /notes.' };
    }
    if (error instanceof GitHubNoteFileLimitError) {
      return { text: 'Одна из заметок вместе со связями превышает лимит размера для публикации. Открой /notes и выбери другой набор.' };
    }
    return providerIssue(error);
  }
}

export async function noteGitHubCommand(event: ChannelEvent, options: Options): Promise<Reply | null> {
  if (event.provider !== 'telegram' || event.chatId !== event.senderId || event.input.kind !== 'text') return null;
  const text = event.input.text.trim();
  const parsed = githubCommand.exec(text);
  if (!parsed) return null;
  if (event.provenance !== 'direct') return { text: 'Отправь эту команду напрямую в личном чате.' };
  const command = parsed[1]?.toLowerCase();
  const args = text.slice(parsed[0].length).match(/\S+/gu) ?? [];

  if (command === 'note-github-disconnect') {
    if (args.length) return { text: '/note-github-disconnect' };
    await options.grants.disable();
    return { text: 'Публикация в GitHub отключена. Ранее сохранённые файлы доступны в репозитории и его истории.' };
  }

  await options.checkAccess();
  const { destination } = options;
  if (!destination) return { text: destinationMissing };
  const target = `${destination.owner}/${destination.repo}`;
  const connect = `/note-github-connect ${target}`;
  const usage = `/note-github ${target} <ID> [<ID> …]\nВыбери до ${maxExportNotes} заметок через /notes.`;

  if (command === 'note-github' && !args.length) {
    const generation = await options.grants.current();
    await options.checkAccess();
    return { text: `Приватный репозиторий · ${target}\nВетка · ${destination.branch}\n` + (generation
      ? `Публикация разрешена в brAIn.\n${usage}\n/note-github-disconnect`
      : `Чтобы разрешить публикацию в этот репозиторий, отправь ${connect}.`) };
  }

  if (args[0]?.toLowerCase() !== target.toLowerCase()) {
    return { text: 'Укажи назначенный репозиторий.\n' + (command === 'note-github-connect' ? connect : usage) };
  }
  if (command === 'note-github-connect') {
    if (args.length !== 1) return { text: connect };
    try {
      await options.createClient(options.checkAccess).read([]);
      await options.checkAccess();
      await options.grants.enable();
      return { text: `Разрешена публикация заметок в ${target} · ${destination.branch}.\n${usage}\n/note-github-disconnect` };
    } catch (error) {
      return providerIssue(error);
    }
  }

  const selected = selectedIds.safeParse(args.slice(1));
  if (!selected.success) return { text: usage };
  const ids = selected.data.map((id) => id.toLowerCase());
  if (new Set(ids).size !== ids.length) return { text: usage };

  const generation = await options.grants.current();
  if (!generation) return { text: `Сначала разреши публикацию командой ${connect}.` };
  const snapshot = await options.store.exportNotes(options.subject, ids);
  await options.checkAccess();
  if (!snapshot) return { text: 'Одна или несколько заметок недоступны. Выбери записи через /notes.' };
  return publish(snapshot, ids, destination, generation, options);
}
