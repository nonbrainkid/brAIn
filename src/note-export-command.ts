import { z } from 'zod';
import type { ChannelEvent } from './channels.js';
import { buildNoteExport, maxExportNotes } from './note-export.js';
import { noteExportVersion, type SecondBrain } from './second-brain.js';

interface NoteExportOptions {
  subject: string;
  store: Pick<SecondBrain, 'exportNotes'>;
  checkAccess(): Promise<void>;
}

interface NoteExportReply {
  text: string;
  document?: ReturnType<typeof buildNoteExport>;
  beforeDocumentSend?: () => Promise<boolean>;
}

const command = /^\/note-export(?:@\w+)?(?=\s|$)/iu;
const selectedIds = z.array(z.uuid()).min(1).max(maxExportNotes);
const usage = '/note_export <ID> [<ID> …] [--original]\n'
  + `Выбери до ${maxExportNotes} заметок из /notes. Чтобы включить исходный текст или расшифровку, добавь --original.`;

export async function noteExportCommand(event: ChannelEvent, options: NoteExportOptions): Promise<NoteExportReply | null> {
  if (event.provider !== 'telegram' || event.chatId !== event.senderId) return null;

  let args: string[];
  let includeOriginal = false;
  if (event.input.kind === 'decision' && event.input.data.startsWith('n:x:')) {
    if (event.provenance !== 'direct') return null;
    args = [event.input.data.slice(4)];
  } else if (event.input.kind === 'text') {
    const text = event.input.text.trim();
    const match = command.exec(text);
    if (!match) return null;
    if (event.provenance !== 'direct') return { text: 'Отправь команду экспорта напрямую в личном чате.' };
    args = text.slice(match[0].length).match(/\S+/gu) ?? [];
    if (args.at(-1) === '--original') {
      args.pop();
      includeOriginal = true;
    }
  } else {
    return null;
  }

  const selected = selectedIds.safeParse(args);
  if (!selected.success) return { text: usage };
  const ids = selected.data.map((id) => id.toLowerCase());
  if (new Set(ids).size !== ids.length) return { text: usage };

  const { checkAccess, store, subject } = options;
  await checkAccess();
  const snapshot = await store.exportNotes(subject, ids);
  await checkAccess();
  if (!snapshot) return { text: 'Одна или несколько заметок недоступны. Выбери записи из /notes.' };

  const document = buildNoteExport(snapshot, includeOriginal);
  const version = noteExportVersion(snapshot);
  const caption = ids.length === 1 ? 'Заметка в Markdown.' : 'Заметки в ZIP. Распакуй архив в папку хранилища Obsidian.';
  return {
    text: caption + (includeOriginal ? '\nВ экспорт включён исходный текст или расшифровка.' : ''),
    document,
    beforeDocumentSend: async () => {
      await checkAccess();
      const current = await store.exportNotes(subject, ids);
      await checkAccess();
      return current !== null && noteExportVersion(current) === version;
    },
  };
}
