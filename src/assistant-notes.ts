import type { AgentAccount, AgentReply } from './agent.js';
import type { ChannelEvent } from './channels.js';
import { AssistantWorkspace, mirrorNote, type NoteVault } from './assistant-workspace.js';
import { GeminiNoteWriter, NoteCaptureError } from './second-brain-gemini.js';
import { boundNoteText, parseNoteCommand, type SecondBrain } from './second-brain.js';
import type { GoogleWorkspace } from './google-api.js';
import { GeminiPlannerError } from './gemini.js';
import { JobLeaseLostError } from './job-lease.js';

type Store = Pick<SecondBrain, 'style' | 'setStyle' | 'recall' | 'get'>;

function directText(event: ChannelEvent): string {
  return event.provenance === 'direct' && event.chatId === event.senderId && event.input.kind === 'text' ? event.input.text : '';
}

export class NoteRateLimitError extends Error {}

export async function noteCommand(event: ChannelEvent, options: {
  store: Store;
  vault: NoteVault;
  google?: GoogleWorkspace;
  checkLease(): Promise<void>;
}): Promise<AgentReply | null> {
  const text = directText(event);
  const { store, vault, google, checkLease } = options;
  const subject = vault.subject;
  const syncCommand = /^\/note-sync(?:@[\w_]+)?(?:\s+([^\s]+))?\s*$/iu.exec(text);
  if (syncCommand) {
    if (!syncCommand[1]) return { text: '/note-sync <ID заметки>' };
    if (!google) return { text: 'Для отправки заметки в Docs подключи Google через /google.' };
    const note = await store.get(subject, syncCommand[1]);
    if (!note || note.status !== 'open') return { text: 'Заметка не найдена. Список можно открыть через /notes.' };
    if (note.url && note.documentBinding !== google.binding) {
      return { text: `Эта заметка уже связана с документом предыдущего подключения.\n${note.url}` };
    }
    await checkLease();
    try {
      const mirrored = await mirrorNote(vault, google, note);
      return { text: `Копия в Google Docs · ${mirrored.title}\n${mirrored.url}` };
    } catch (error) {
      if (error instanceof JobLeaseLostError) throw error;
      return { text: 'Заметка есть в brAIn. Google Docs пока не подтвердил копирование. Попробуй /note-sync позже.' };
    }
  }
  const pageMatch = /^(\/note-(?:show|original)(?:@[\w_]+)?\s+[\w-]+)\s+([1-9]\d?)\s*$/iu.exec(text);
  const command = parseNoteCommand(pageMatch?.[1] ?? text);
  if (!command || command.kind === 'capture') return null;
  if (command.kind === 'invalid') return { text: command.usage };
  if (command.kind === 'style') {
    if (command.mode) {
      await checkLease();
      await store.setStyle(subject, command.mode, event.receivedAt);
    }
    const mode = command.mode ?? await store.style(subject);
    return { text: `Режим заметок · ${mode}\nverbatim — дословно\nclean — убрать запинки и слова-паразиты\npolished — также яснее изложить и структурировать\n\n/note-style clean` };
  }
  if (command.kind === 'recall') {
    const notes = await store.recall(subject, command.query, 8);
    if (!notes.length) return { text: 'Заметки не найдены. Напиши /note и текст или надиктуй «Запиши заметку…».' };
    return { text: notes.map((note) => [`• ${boundNoteText(note.title, 100)}`, `/note-show ${note.id}`].join('\n')).join('\n\n') };
  }
  const note = await store.get(subject, command.id);
  if (!note || note.status !== 'open') return { text: 'Заметка не найдена. Список можно открыть через /notes.' };
  const value = command.original ? note.source : note.body;
  const charsPerPage = 2800;
  const characters = Array.from(value);
  const pages = Math.ceil(characters.length / charsPerPage);
  const page = Math.min(Number(pageMatch?.[2] ?? 1), pages);
  const content = characters.slice((page - 1) * charsPerPage, page * charsPerPage).join('');
  const next = page < pages ? `\n\n/note-${command.original ? 'original' : 'show'} ${note.id} ${page + 1}` : '';
  return { text: `${note.title}${command.original ? ' · исходник' : ''}${pages > 1 ? ` · ${page}/${pages}` : ''}\n\n${content}${note.url && !command.original ? `\n\n${note.url}` : ''}${next}` };
}

export function notePlanning(event: ChannelEvent, options: {
  store: Store;
  subject: string;
  writer: GeminiNoteWriter | null;
  workspace: AssistantWorkspace;
  allowModel?: AgentAccount['allowModel'];
  reportUsage?: AgentAccount['reportUsage'];
}): Pick<AgentAccount, 'directPlan' | 'prepareCreate'> {
  const parsed = parseNoteCommand(directText(event));
  const command = parsed?.kind === 'capture' ? parsed : undefined;
  return {
    ...(command ? { directPlan: { kind: 'create' as const,
      entry: { kind: 'note' as const, title: boundNoteText(command.text.trim().split(/\r?\n/u)[0]!, 180),
        scheduledAt: null, body: null } } } : {}),
    prepareCreate: async (entry, { content, transcript, receivedAt, single }) => {
      if (entry.kind !== 'note') return options.workspace.destination(entry);
      const mode = command?.mode ?? await options.store.style(options.subject);
      const preserveInput = (text: string) =>
        options.workspace.destination({ ...entry, body: text, noteRewritePending: mode !== 'verbatim', noteDraft: {
          title: entry.title, source: text, body: text, format: content.kind === 'audio' ? 'audio' : 'text',
          ...(transcript ? { transcript } : {}), mode: 'verbatim', receivedAt,
        } });
      const availableSource = command?.text ?? (single && transcript ? transcript : undefined);
      if (command && mode === 'verbatim') return preserveInput(command.text);
      if (!options.writer) {
        if (availableSource) return preserveInput(availableSource);
        throw new NoteCaptureError('unreadable');
      }
      if (options.allowModel && !await options.allowModel()) {
        if (availableSource) return preserveInput(availableSource);
        throw new NoteRateLimitError();
      }
      const source = command ? { kind: 'text' as const, text: command.text }
        : transcript ? { kind: 'text' as const, text: transcript } : content;
      try {
        const draft = await options.writer.write({ content: source, format: content.kind === 'audio' ? 'audio' : 'text',
          origin: command ? 'command' : 'natural', mode, receivedAt,
          ...(command ? {} : { title: entry.title, body: entry.body }),
          reportUsage: options.reportUsage,
        });
        return options.workspace.destination({ ...entry, title: draft.title, body: draft.body, noteDraft: draft });
      } catch (error) {
        // The slash command already gives us the exact note. Preserve it if the editor fails.
        if (command && (error instanceof GeminiPlannerError || error instanceof NoteCaptureError)) return preserveInput(command.text);
        if (availableSource && error instanceof GeminiPlannerError) return preserveInput(availableSource);
        throw error;
      }
    },
  };
}
