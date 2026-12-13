import { z } from 'zod';
import type { JournalAction } from './action-journal.js';
import type { ChannelEvent } from './channels.js';
import { taskDeadlineReminderCommand } from './task-deadline-reminder.js';

export const noteWorkScope = 'google-note-work';

const command = /^\/note-work-remind(?:@\w+)?(?=\s|$)/iu;
const usage = '/note_work_remind <ID плана> 1 19:00\nУкажи от 1 до 30 дней до срока задачи и местное время.';

type ReminderOptions = Parameters<typeof taskDeadlineReminderCommand>[1] & {
  getAction(id: string): Promise<JournalAction | null>;
};

export async function noteWorkReminderCommand(event: ChannelEvent, options: ReminderOptions) {
  if (event.provider !== 'telegram' || event.chatId !== event.senderId || event.input.kind !== 'text') return null;
  const text = event.input.text.trim();
  const prefix = command.exec(text);
  if (!prefix) return null;
  if (event.provenance !== 'direct') return { text: 'Отправь команду напрямую в личном чате.' };
  const args = /^(\S+) ([1-9]|[12][0-9]|30) ((?:[01][0-9]|2[0-3]):[0-5][0-9])$/u.exec(text.slice(prefix[0].length).trim());
  const id = z.uuid().safeParse(args?.[1]);
  if (!args || !id.success) return { text: usage };

  await options.checkAccess();
  const action = await options.getAction(id.data.toLowerCase());
  await options.checkAccess();
  const task = action?.approval === 'accepted' && action.noteWork !== undefined && action.mutations[0]?.kind === 'create'
      && action.mutations[0].input.kind === 'task' && action.results[0]?.stage === 'applied' ? action.results[0].after : null;
  if (!task || task.kind !== 'task' || task.status !== 'open' || task.storageLabel !== 'Google Tasks' || !task.lastEditedAt
    || !task.id.startsWith('gtask:')) {
    return { text: 'Эта задача пока недоступна из плана. Открой /tasks и выбери актуальную задачу для напоминания.' };
  }

  return taskDeadlineReminderCommand({ ...event, input: { kind: 'text', text: `/remind-task ${args[2]} ${args[3]} #1` } }, { // internal-command: never printed
    ...options, visibleTasks: async () => [{ id: task.id, etag: task.lastEditedAt! }],
  });
}
