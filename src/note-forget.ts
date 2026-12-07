import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { AgentReply } from './agent.js';
import type { ChannelEvent } from './channels.js';
import { boundNoteText, type SecondBrain, type SecondBrainNote } from './second-brain.js';

type Options = {
  subject: string;
  store: Pick<SecondBrain, 'beginForget' | 'confirmForget'>;
  checkLease: () => Promise<void>;
  verifyJob: (client: Pick<PoolClient, 'query'>) => Promise<void>;
  scrub: (client: Pick<PoolClient, 'query'>, note: SecondBrainNote,
    matchesOperation: (operationId: string) => boolean) => Promise<string[]>;
};

const command = /^\/note-forget(?:@\w+)?(?=\s|$)/iu;
const uuid = z.uuid();
const token = uuid.refine((value) => value === value.toLowerCase());
const replies = {
  forgotten: 'Заметка удалена из памяти brAIn.',
  changed: 'Заметка изменилась после запроса. Открой её через /notes и повтори /note-forget.',
  unavailable: 'Подтверждение недоступно. Проверь список заметок через /notes.',
};

export async function noteForgetCommand(event: ChannelEvent, options: Options): Promise<AgentReply | null> {
  if (event.provider !== 'telegram' || event.provenance !== 'direct' || event.chatId !== event.senderId
      || !/^[1-9]\d{0,19}$/u.test(event.senderId)) return null;
  const { subject, store, checkLease, verifyJob, scrub } = options;
  if (event.input.kind === 'decision') {
    if (!event.input.data.startsWith('nf:')) return null;
    const confirmed = token.safeParse(event.input.data.slice(3));
    if (!confirmed.success) return { text: replies.unavailable };
    await checkLease();
    const result = await store.confirmForget(subject, confirmed.data, { verifyJob, scrub });
    await checkLease();
    return { text: replies[result] };
  }
  if (event.input.kind !== 'text') return null;
  const text = event.input.text.trim();
  const match = command.exec(text);
  if (!match) return null;
  const id = uuid.safeParse(text.slice(match[0].length).trim());
  if (!id.success) return { text: 'Формат /note-forget <ID заметки>. Найди ID через /notes.' };
  await checkLease();
  const preview = await store.beginForget(subject, id.data.toLowerCase());
  await checkLease();
  if (!preview) return { text: 'Заметка не найдена. Список можно открыть через /notes.' };
  const title = boundNoteText(preview.title.replace(/[\p{Cc}\p{Cf}]/gu, ' '), 180).trim();
  const confirmation = token.parse(preview.token);
  return {
    text: `Удалить из памяти brAIn заметку «${title}»?\n\n` +
      'Текст заметки, теги и исходная расшифровка будут удалены. Сообщения в Telegram и копии в Google Docs останутся. ' +
      'Подтверждение действует 10 минут.',
    buttons: [{ text: 'Удалить заметку', data: `nf:${confirmation}` }],
  };
}
