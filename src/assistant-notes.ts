import { tap } from './commands.js';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { AgentAccount, AgentReply } from './agent.js';
import { NotionWorkspaceError } from './agent-contracts.js';
import type { ChannelEvent } from './channels.js';
import { AssistantWorkspace, mirrorNote, type NoteVault } from './assistant-workspace.js';
import { GeminiNoteWriter, groundedNoteTitle, NoteCaptureError } from './second-brain-gemini.js';
import { boundNoteText, currentNoteDocumentUrl, noteStyles, noteTagsSchema, parseNoteCommand, SecondBrainConflictError,
  type SecondBrain, type SecondBrainNote, type SecondBrainNoteLinks } from './second-brain.js';
import type { GoogleWorkspace } from './google-api.js';
import { GeminiPlannerError } from './gemini.js';
import { JobLeaseLostError } from './job-lease.js';
import { extractTaskDueDay } from './task-due-date.js';
import { linkedLine, safeReplyUrl } from './reply-links.js';
import type { TelegramButton } from './telegram.js';

type Store = Pick<SecondBrain, 'style' | 'setStyle' | 'recall' | 'get'>;
type NoteCommandOptions = {
  store: Store & Pick<SecondBrain, 'correct' | 'rewrite' | 'setTags'>;
  vault: NoteVault;
  google?: GoogleWorkspace;
  checkLease(): Promise<void>;
  writer?: GeminiNoteWriter | null;
  allowModel?: AgentAccount['allowModel'];
  reportUsage?: AgentAccount['reportUsage'];
  /** Signed callback data for the "show photo" button of a photo note. Without it the card has no such button. */
  photoButton?: (noteId: string) => string;
  /** Marks photo notes in lists, in the user's language. */
  photoLabels?: { prefix: string; button: string };
};

type NoteLinksCommandOptions = {
  subject: string;
  store: Pick<SecondBrain, 'linkedNotes' | 'setNoteLink'>;
  checkAccess(): Promise<void>;
  verifyJob(client: Pick<PoolClient, 'query'>): Promise<void>;
};

function directText(event: ChannelEvent): string {
  return event.provenance === 'direct' && event.chatId === event.senderId && event.input.kind === 'text' ? event.input.text : '';
}

const memoryGuidance = [
  {
    capability: /^(?:второй мозг(?: в тебя)? (?:уже )?(?:завезли|появился|есть|доступен|работает)|(?:как работает|что такое) (?:твой )?второй мозг|у тебя (?:уже )?есть второй мозг)[?!.\s]*$/iu,
    organization: /^(?:(?:добавь|перенеси|импортируй|перешли|скопируй|синхронизируй|разметь|организуй)\s+(?:(?:мои|все|сохран[её]нные|эти)\s+)*(?:записи|заметки)(?=$|[\s,.:])|(?:сделай|создай|настрой)\s+(?:там\s+)?(?:теговую систему|систему тегов))/iu,
    introduction: 'Да. Можешь написать или надиктовать «Запиши заметку…». Сохраню заметку и её исходный текст или расшифровку.',
    example: 'Потом спроси «Что я записал про проект?» и открой источник из ответа.',
    notion: 'Открой /notes и выбери нужные записи. /settings показывает подключение Notion. Подготовь колонку тегов через /note_notion_setup. Затем нажми «Скопировать в Notion» в карточке или отправь /note_notion <ID> [ещё ID] для группы до четырёх заметок.',
    tags: 'В brAIn можно разметить выбранную заметку командой /note_tags <ID> учёба, проект.',
  },
  {
    capability: /^(?:екінші ми(?:ың)? (?:бар ма|қосылды ма|жұмыс істей ме)|екінші ми қалай жұмыс істейді|екінші ми деген не)[?!.\s]*$/iu,
    organization: /^(?:(?:менің\s+)?(?:барлық\s+)?жазбаларымды\s+.*(?:көшір|тасымалда|қос)|.*тег(?:тер)? жүйесін\s+(?:құр|бапта))/iu,
    introduction: 'Иә. Мәтінмен немесе дауыспен «Жазба сақта…» деп жібер. Жазбамен бірге бастапқы мәтінді немесе дауыстың транскриптін сақтаймын.',
    example: 'Кейін «Жоба туралы не жаздым?» деп сұра. Жауаптан жазбаның дереккөзін аша аласың.',
    notion: '/notes арқылы керек жазбаларды таңда. Notion қосылымын /settings арқылы тексер. Тегтер бағанын /note_notion_setup пәрменімен дайында. Содан кейін /note_notion <ID> [тағы ID] пәрменімен төрт жазбаға дейін көшір.',
    tags: 'brAIn ішіндегі бір жазбаға тег қосу үшін /note_tags <ID> оқу, жоба пәрменін жібер.',
  },
  {
    capability: /^(?:(?:do you have|have you got|is there) (?:a |the )?second brain|(?:how does|does) (?:your|the) second brain work|(?:is (?:your|the) second brain (?:ready|available)|what is (?:your |a |the )?second brain))[?!.\s]*$/iu,
    organization: /^(?:(?:move|import|add|copy|sync|organize|tag)\s+(?:(?:my|all|these|saved|existing|the)\s+)*notes\b|(?:set up|create)\s+(?:a\s+)?(?:tag system|tagging system)\b)/iu,
    introduction: 'Yes. Say or type “Save a note…” and I’ll keep the note and its original text or transcript.',
    example: 'Later, ask “What did I note about the project?” and open the source from my reply.',
    notion: 'Open /notes and choose the notes to copy. /settings shows whether Notion is connected. Prepare the tags column with /note_notion_setup. Then use /note_notion <ID> [more IDs] to copy up to four notes.',
    tags: 'To tag an individual brAIn note, use /note_tags <ID> study, project.',
  },
];

function memoryHelp(text: string): string | undefined {
  const request = text.normalize('NFKC').trim().replace(/\s+/gu, ' ');
  const notion = /(?<![\p{L}\p{N}])(?:(?:to|into|in|inside|в|во|для) (?:notion|ноуш[эе]?н[а-яё]*)|notion[- ](?:ға|да))(?![\p{L}\p{N}])/iu.test(request);
  for (const guidance of memoryGuidance) {
    if (guidance.capability.test(request)) return [guidance.introduction, guidance.example, '/notes', guidance.tags].join('\n');
    if (notion && guidance.organization.test(request)) return [guidance.notion, guidance.tags].join('\n');
  }
}

function noteButtonCommand(event: ChannelEvent): string | undefined {
  if (event.provider !== 'telegram' || event.provenance !== 'direct' || event.chatId !== event.senderId
    || event.input.kind !== 'decision') return undefined;
  const match = /^n:([so]):([\da-f-]{36})$/u.exec(event.input.data);
  if (!match) return undefined;
  return `/note-${match[1] === 'o' ? 'original' : 'show'} ${match[2]}`; // internal-command: handed straight to the handler
}

function tagsLine(note: SecondBrainNote): string {
  return note.tags?.length ? `\nТеги · ${note.tags.join(' · ')}` : '';
}

const linkCommand = /^\/(note-links|note-link|note-unlink)(?:@\w+)?(?=\s|$)/iu;
const noteId = z.uuid();
const unavailableNote = 'Заметка не найдена. Список можно открыть через /notes.';

function linkedNoteTitle(title: string, length: number): string {
  const line = title.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/gu, ' ').trim();
  return boundNoteText(line, length) || 'Без названия';
}

function renderNoteLinks(id: string, links: SecondBrainNoteLinks): AgentReply {
  const sections = [
    { heading: 'Исходящие ссылки', entries: links.outgoing.map((note) => ({ note, tags: [] })) },
    { heading: 'Обратные ссылки', entries: links.incoming.map((note) => ({ note, tags: [] })) },
    { heading: 'По общим тегам', entries: links.related },
  ];
  const lines = ['Связанные заметки'];
  const buttons = new Map<string, TelegramButton>();
  let position = 0;
  for (const { heading, entries } of sections) {
    if (!entries.length) continue;
    lines.push('', heading);
    for (const { note, tags } of entries) {
      position++;
      lines.push(`${position}. ${linkedNoteTitle(note.title, 80)}${tags.length ? ` · ${tags.join(', ')}` : ''}`,
        `${tap('note_show', note.id)}`);
      if (!buttons.has(note.id) && buttons.size < 6) {
        buttons.set(note.id, { text: `${position}. ${linkedNoteTitle(note.title, 40)}`, data: `n:s:${note.id}` });
      }
    }
  }
  if (!position) lines.push('Связей и совпадений по тегам пока нет.');
  if (links.truncated) lines.push('', 'Показаны первые результаты.');
  lines.push('', 'Добавить ссылку из этой заметки', `/note_link ${id} <ID другой заметки>`);
  if (links.outgoing.length) lines.push('Удалить исходящую ссылку', `/note_unlink ${id} <ID другой заметки>`);
  return { text: lines.join('\n'), buttons: [...buttons.values(), { text: 'К заметке', data: `n:s:${id}` }] };
}

export async function noteLinksCommand(event: ChannelEvent, options: NoteLinksCommandOptions): Promise<AgentReply | null> {
  if (event.provider !== 'telegram' || event.chatId !== event.senderId) return null;
  const { subject, store, checkAccess, verifyJob } = options;
  let args: string[];
  let command: string;
  if (event.input.kind === 'decision' && event.input.data.startsWith('n:l:')) {
    if (event.provenance !== 'direct') return null;
    command = 'note-links';
    args = [event.input.data.slice(4)];
  } else if (event.input.kind === 'text') {
    const text = event.input.text.trim();
    const match = linkCommand.exec(text);
    if (!match) return null;
    if (event.provenance !== 'direct') return { text: 'Отправь команду для связанных заметок напрямую в личном чате.' };
    command = match[1]!.toLowerCase();
    args = text.slice(match[0].length).trim().split(/\s+/u);
  } else {
    return null;
  }
  const from = noteId.safeParse(args[0]);
  if (command === 'note-links') {
    if (args.length !== 1 || !from.success) return { text: '/note_links <ID заметки>' };
    const id = from.data.toLowerCase();
    await checkAccess();
    const links = await store.linkedNotes(subject, id);
    await checkAccess();
    return links ? renderNoteLinks(id, links) : { text: unavailableNote };
  }
  const to = noteId.safeParse(args[1]);
  if (args.length !== 2 || !from.success || !to.success) {
    return { text: `/${command.replaceAll('-', '_')} <ID первой заметки> <ID второй заметки>\nНайди ID через /notes.` };
  }
  const id = from.data.toLowerCase();
  const target = to.data.toLowerCase();
  if (id === target) return { text: 'Выбери две разные заметки.' };
  await checkAccess();
  const result = await store.setNoteLink(subject, id, target, command === 'note-link', event.receivedAt, verifyJob);
  await checkAccess();
  if (result === 'unavailable') return { text: unavailableNote };
  return { text: result === 'linked' ? 'Ссылка добавлена.' : 'Ссылка удалена.',
    buttons: [{ text: 'Связанные заметки', data: `n:l:${id}` }] };
}

export class NoteRateLimitError extends Error {}

export async function noteCommand(event: ChannelEvent, options: NoteCommandOptions): Promise<AgentReply | null> {
  const text = noteButtonCommand(event) ?? directText(event);
  const { store, vault, google, checkLease } = options;
  const help = event.provider === 'telegram' ? memoryHelp(text) : undefined;
  if (help) {
    await checkLease();
    return { text: help };
  }
  const subject = vault.subject;
  const tags = /^\/note-tags(?:@[\w_]+)?(?:\s+(\S+)(?:\s+(.+))?)?\s*$/iu.exec(text.trim());
  if (tags) {
    const [, id, value] = tags;
    const usage = '/note_tags <ID> тег, ещё тег\nДо 4 тегов. Для очистки: /note_tags <ID> clear';
    if (!id || !value) return { text: usage };
    const selected = noteTagsSchema.safeParse(value === 'clear' ? [] : value.split(',').map((tag) => tag.trim()));
    if (!selected.success) return { text: usage };
    const before = await store.get(subject, id);
    if (!before || before.status !== 'open') return { text: 'Заметка не найдена. Список можно открыть через /notes.' };
    await checkLease();
    try {
      const updated = await store.setTags(subject, id, selected.data, before.lastEditedAt);
      return { text: updated ? `${updated.title}${tagsLine(updated) || '\nТеги удалены.'}\n${tap('note_show', id)}`
        : 'Заметка недоступна. Открой актуальный список через /notes.' };
    } catch (error) {
      if (!(error instanceof SecondBrainConflictError)) throw error;
      return { text: 'Заметка изменилась. Открой актуальную версию через /notes и повтори команду.' };
    }
  }
  const syncCommand = /^\/note-sync(?:@[\w_]+)?(?:\s+([^\s]+))?\s*$/iu.exec(text);
  if (syncCommand) {
    if (!syncCommand[1]) return { text: '/note_sync <ID заметки>' };
    if (!google) return { text: 'Для отправки заметки в Docs подключи Google через /google.' };
    const note = await store.get(subject, syncCommand[1]);
    if (!note || note.status !== 'open') return { text: 'Заметка не найдена. Список можно открыть через /notes.' };
    if (note.url && note.documentBinding !== google.binding) {
      return linkedLine('Эта заметка уже связана с документом предыдущего подключения.\n', 'Открыть документ', '', note.url);
    }
    await checkLease();
    try {
      const mirrored = await mirrorNote(vault, google, note);
      return linkedLine('Копия в Google Docs · ', mirrored.title, '', mirrored.url);
    } catch (error) {
      if (error instanceof JobLeaseLostError) throw error;
      if (error instanceof NotionWorkspaceError && error.code === 'conflict') {
        return { text: 'Копия в Docs отличается от последней сохранённой версии или недоступна. Заметка в brAIn доступна через /notes.' };
      }
      return { text: 'Заметка есть в brAIn. Google Docs пока не подтвердил копирование. Попробуй /note_sync позже.' };
    }
  }
  const rewrite = /^\/note-rewrite(?:@[\w_]+)?(?:\s+(.*))?$/iu.exec(text.trim());
  if (rewrite) return rewriteNote(rewrite[1]?.trim() ?? '', options);
  const pageMatch = /^(\/note-(?:show|original)(?:@[\w_]+)?\s+[\w-]+)\s+([1-9]\d?)\s*$/iu.exec(text);
  const command = parseNoteCommand(pageMatch?.[1] ?? text);
  if (!command || command.kind === 'capture') return null;
  if (command.kind === 'invalid') return { text: command.usage };
  if (command.kind === 'correct') {
    await checkLease();
    const before = await store.get(subject, command.id);
    if (!before || before.status !== 'open') return { text: 'Заметка не найдена. Список можно открыть через /notes.' };
    await checkLease();
    try {
      const updated = await store.correct(subject, command.id, command.text, before.lastEditedAt);
      if (!updated) return { text: 'Заметка недоступна. Открой актуальный список через /notes.' };
      return { text: `Заметка исправлена в brAIn.\n${tap('note_show', updated.id)}\n${tap('note_original', updated.id)}`
        + (updated.url && !currentNoteDocumentUrl(updated) ? `\nОбновить копию в Docs · ${tap('note_sync', updated.id)}` : '') };
    } catch (error) {
      if (!(error instanceof SecondBrainConflictError)) throw error;
      return { text: 'Заметка изменилась. Открой актуальную версию через /notes и повтори команду.' };
    }
  }
  if (command.kind === 'style') {
    if (command.mode) {
      await checkLease();
      await store.setStyle(subject, command.mode, event.receivedAt);
    }
    const mode = command.mode ?? await store.style(subject);
    return { text: `Режим заметок · ${mode}\nverbatim — дословно\nclean — убрать запинки и слова-паразиты\npolished — также яснее изложить и структурировать\n\n/note_style clean` };
  }
  if (command.kind === 'recall') {
    const notes = await store.recall(subject, command.query, 8);
    await checkLease();
    if (!notes.length) return { text: 'Заметки не найдены. Напиши /note и текст или надиктуй «Запиши заметку…».' };
    const photoPrefix = options.photoLabels?.prefix ?? 'Фото ·';
    return { text: notes.map((note) => `• ${note.photo ? `${photoPrefix} ` : ''}${boundNoteText(note.title, 100)}${tagsLine(note)}\n${tap('note_show', note.id)}`).join('\n\n') };
  }
  const note = await store.get(subject, command.id);
  await checkLease();
  if (!note || note.status !== 'open') return { text: 'Заметка не найдена. Список можно открыть через /notes.' };
  const value = command.original ? note.transcript ?? note.source : note.body;
  const charsPerPage = 2800;
  const characters = Array.from(value);
  const pages = Math.ceil(characters.length / charsPerPage);
  const page = Math.min(Number(pageMatch?.[2] ?? 1), pages);
  const content = characters.slice((page - 1) * charsPerPage, page * charsPerPage).join('');
  const next = page < pages ? `\n\n${tap(command.original ? 'note_original' : 'note_show', note.id, page + 1)}` : '';
  const action = !command.original && page === pages
    ? `\n\n${tap('note_original', note.id)}\n${tap('note_correct', note.id)}\n${tap('note_rewrite', note.id, 'polished')}`
      + (event.provider === 'telegram' ? `\n${tap('note_forget', note.id)}` : '') : '';
  // A current Google Docs copy is a tappable label; the raw document URL is never printed.
  const documentUrl = command.original ? undefined : safeReplyUrl(currentNoteDocumentUrl(note));
  const document = command.original ? '' : documentUrl ? 'Копия в Google Docs'
    : note.url && !currentNoteDocumentUrl(note) ? `Обновить копию в Docs · ${tap('note_sync', note.id)}` : '';
  const originalLabel = note.transcript ? ' · расшифровка' : ' · исходник';
  const head = `${note.title}${command.original ? originalLabel : tagsLine(note)}${pages > 1 ? ` · ${page}/${pages}` : ''}\n\n${content}${document ? '\n\n' : ''}`;
  return {
    text: `${head}${document}${next}${action}`,
    ...(documentUrl ? { links: [{ offset: head.length, length: document.length, url: documentUrl }] } : {}),
    ...(!command.original && event.provider === 'telegram'
      ? { buttons: [
        { text: note.transcript ? 'Расшифровка' : 'Исходник', data: `n:o:${note.id}` },
        { text: 'Задача и рабочий блок', data: `n:w:${note.id}` },
        { text: 'Связанные заметки', data: `n:l:${note.id}` },
        { text: 'Скачать Markdown', data: `n:x:${note.id}` },
        { text: 'Скопировать в Notion', data: `n:p:${note.id}` },
        ...(note.photo && options.photoButton ? [{ text: options.photoLabels?.button ?? 'Показать фото', data: options.photoButton(note.id) }] : []),
      ] } : {}),
  };
}

async function rewriteNote(argument: string, options: NoteCommandOptions): Promise<AgentReply> {
  const [id, requested, extra] = argument.split(/\s+/u);
  const requestedMode = noteStyles.find((style) => style === requested?.toLowerCase());
  if (!id || extra || (requested && !requestedMode)) return { text: '/note_rewrite <ID заметки> [verbatim|clean|polished]' };
  const { store, vault, google, checkLease, writer, allowModel, reportUsage } = options;
  const subject = vault.subject;
  const before = await store.get(subject, id);
  if (!before || before.status !== 'open') return { text: 'Заметка не найдена. Список можно открыть через /notes.' };
  const mode = requestedMode ?? await store.style(subject);
  let updated: SecondBrainNote | null = before;
  if (before.mode !== mode) {
    const source = before.correctedSource ?? before.source;
    let body = source;
    if (mode !== 'verbatim') {
      if (!writer || (allowModel && !await allowModel())) {
        return { text: 'Редактор сейчас недоступен. Сохранённую заметку можно открыть через /notes.' };
      }
      try {
        const draft = await writer.write({
          content: { kind: 'text', text: source }, origin: 'command', mode, title: before.title, reportUsage, allowFallback: allowModel,
        });
        if (draft.mode !== mode) {
          return { text: `Редактор изменил числовые данные. Текущая версия заметки сохранена.\n${tap('note_show', id)}` };
        }
        body = draft.body;
      } catch (error) {
        if (!(error instanceof GeminiPlannerError || error instanceof NoteCaptureError)) throw error;
        return { text: 'Редактор не вернул готовый текст. Исходник и текущая версия доступны через /notes.' };
      }
    }
    await checkLease();
    try {
      updated = await store.rewrite(subject, id, { mode, body }, before.lastEditedAt);
    } catch (error) {
      if (!(error instanceof SecondBrainConflictError)) throw error;
      return { text: 'Заметка изменилась. Открой актуальную версию через /notes и повтори команду.' };
    }
    if (!updated) return { text: 'Заметка недоступна. Открой актуальный список через /notes.' };
  }
  const note = updated;
  const summary = `Заметка · ${note.title} · ${note.mode}\n${tap('note_show', note.id)}`;
  if (note.correctedSource !== undefined) {
    return { text: note.url && !currentNoteDocumentUrl(note) ? `${summary}\nОбновить копию в Docs · ${tap('note_sync', note.id)}` : summary };
  }
  if (!google) {
    return { text: note.url && note !== before ? `${summary}\nВерсия в brAIn сохранена. Для обновления Docs подключи Google.` : summary };
  }
  await checkLease();
  try {
    const mirrored = await mirrorNote(vault, google, note);
    return linkedLine(`${summary}\n`, 'Открыть копию в Google Docs', '', mirrored.url);
  } catch (error) {
    if (error instanceof JobLeaseLostError) throw error;
    if (error instanceof NotionWorkspaceError && error.code === 'conflict') {
      return { text: `${summary}\nСохранил версию в brAIn. В Docs есть другая версия или документ недоступен.` };
    }
    return { text: `${summary}\nДокумент пока не обновился. Повтори через ${tap('note_sync', note.id)}.` };
  }
}

export function notePlanning(event: ChannelEvent, options: {
  store: Store;
  subject: string;
  captureSourceKey?: string;
  writer: GeminiNoteWriter | null;
  workspace: AssistantWorkspace;
  allowModel?: AgentAccount['allowModel'];
  reportUsage?: AgentAccount['reportUsage'];
  /** The owner's existing folders (BRAIN_VIEW_ENABLED), so the editor may file a new note into one of them. */
  folders?: () => Promise<string[]>;
}): Pick<AgentAccount, 'directPlan' | 'prepareCreate'> {
  const parsed = parseNoteCommand(directText(event));
  const command = parsed?.kind === 'capture' ? parsed : undefined;
  return {
    ...(command ? { directPlan: { kind: 'create' as const,
      entry: { kind: 'note' as const, title: boundNoteText(command.text.trim().split(/\r?\n/u)[0]!, 180),
        scheduledAt: null, body: null } } } : {}),
    prepareCreate: async (entry, { content, transcript, receivedAt, single }) => {
      if (entry.kind !== 'note') {
        const routed = options.workspace.destination(entry);
        const authorText = content.kind === 'text' ? content.text : transcript;
        if (routed.kind !== 'task' || !routed.destination?.startsWith('google:') || !single || !authorText) return routed;
        const due = extractTaskDueDay(authorText, receivedAt, options.workspace.localTimezone);
        if (due.kind === 'exact') return { ...routed, scheduledAt: due.day };
        if (due.kind === 'ambiguous') {
          return { question: /[әғқңөұүһі]/iu.test(authorText) ? 'Тапсырманың нақты мерзімі қай күн?'
            : /[а-яё]/iu.test(authorText) ? 'На какую дату поставить срок задачи?' : 'What exact date is the task due?' };
        }
        return routed;
      }
      const mode = command?.mode ?? await options.store.style(options.subject);
      const noteEntry = { ...entry, ...(options.captureSourceKey ? { noteCaptureSourceKey: options.captureSourceKey } : {}) };
      const preserveInput = (text: string) => {
        const title = command ? entry.title : groundedNoteTitle(entry.title, text);
        return options.workspace.destination({ ...noteEntry, title, body: text, noteRewritePending: mode !== 'verbatim', noteDraft: {
          title, source: text, body: text, format: content.kind === 'audio' ? 'audio' : 'text',
          ...(transcript ? { transcript } : {}), mode: 'verbatim', receivedAt,
        } });
      };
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
      const folders = mode !== 'verbatim' && options.folders ? await options.folders() : [];
      try {
        const draft = await options.writer.write({ content: source, format: content.kind === 'audio' ? 'audio' : 'text',
          origin: command ? 'command' : 'natural', mode, receivedAt, ...(folders.length ? { folders } : {}),
          ...(command ? {} : { suggestedTitle: entry.title, body: entry.body }),
          reportUsage: options.reportUsage, allowFallback: options.allowModel,
        });
        return options.workspace.destination({ ...noteEntry, title: draft.title, body: draft.body, noteDraft: draft,
          ...(draft.mode !== mode ? { noteRewritePending: true } : {}) });
      } catch (error) {
        // The slash command already gives us the exact note. Preserve it if the editor fails.
        if (command && (error instanceof GeminiPlannerError || error instanceof NoteCaptureError)) return preserveInput(command.text);
        if (availableSource && error instanceof GeminiPlannerError) return preserveInput(availableSource);
        throw error;
      }
    },
  };
}
