import { z } from 'zod';
import type { EntryInput } from './agent-contracts.js';
import type { ChannelEvent } from './channels.js';
import { localClock, unambiguousLocalMinute } from './reminders.js';

export type NoteWorkPlan = {
  kind: 'plan';
  noteId: string;
  title: string;
  dueDay: string;
  blockDay: string;
  startClock: string;
  endClock: string;
};

export const noteWorkFieldNames = ['title', 'dueDay', 'blockDay', 'startClock', 'endClock'] as const;
export type NoteWorkFields = Partial<Pick<NoteWorkPlan, typeof noteWorkFieldNames[number]>>;
export type NoteWorkPrompt = { noteId: string; lastEditedAt: string; timezone: string; partial?: NoteWorkFields };
export const noteWorkPromptHeader = 'Задача и рабочий блок\n';

type NoteWorkRequest = NoteWorkPlan | { kind: 'help'; noteId: string } | { kind: 'invalid' };

const command = /^\/note-work(?:@\w+)?(?=\s|$)/iu;
const buttonPrefix = 'n:w:';
const uuid = z.uuid();
const day = z.iso.date();
const block = /^(?<blockDay>\d{4}-\d{2}-\d{2})\s+(?<startClock>(?:[01]\d|2[0-3]):[0-5]\d)\s*[-–—]\s*(?<endClock>(?:[01]\d|2[0-3]):[0-5]\d)$/u;
const hiddenMarkup = /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u;

export function parseNoteWork(event: ChannelEvent): NoteWorkRequest | null {
  if (event.provider !== 'telegram' || event.chatId !== event.senderId) return null;
  if (event.input.kind === 'decision' && event.input.data.startsWith(buttonPrefix)) {
    if (event.provenance !== 'direct') return { kind: 'invalid' };
    const id = uuid.safeParse(event.input.data.slice(buttonPrefix.length));
    return id.success ? { kind: 'help', noteId: id.data.toLowerCase() } : { kind: 'invalid' };
  }
  if (event.input.kind !== 'text') return null;

  const text = event.input.text.trim();
  const prefix = command.exec(text);
  if (!prefix) return null;
  if (event.provenance !== 'direct' || hiddenMarkup.test(text)) return { kind: 'invalid' };

  const fields = text.slice(prefix[0].length).split('|').map((field) => field.trim());
  const [id, title, dueDay, interval] = fields;
  const parsedId = uuid.safeParse(id);
  const timing = block.exec(interval ?? '')?.groups;
  if (fields.length !== 4 || !parsedId.success || !title || title.length > 180 || !dueDay || !day.safeParse(dueDay).success
    || !timing?.blockDay || !day.safeParse(timing.blockDay).success || !timing.startClock || !timing.endClock) {
    return { kind: 'invalid' };
  }
  return {
    kind: 'plan', noteId: parsedId.data.toLowerCase(), title, dueDay, blockDay: timing.blockDay,
    startClock: timing.startClock, endClock: timing.endClock,
  };
}

export function noteWorkUsage(noteId = '<ID заметки>'): string {
  return `/note-work ${noteId} | название задачи | ГГГГ-ММ-ДД | ГГГГ-ММ-ДД ЧЧ:ММ-ЧЧ:ММ\n\n`
    + 'Первая дата — срок задачи. Во второй части укажите дату, начало и конец рабочего блока в вашем часовом поясе. '
    + 'Перед записью в Google я покажу план.';
}

export function noteWorkPromptText(missing?: readonly (keyof NoteWorkFields)[]): string {
  if (!missing) return noteWorkPromptHeader
    + 'Добавлю задачу в Google Tasks и выделю время в Google Calendar. '
    + 'Напишите или надиктуйте, что сделать, к какому сроку и когда над этим поработать.\n\n'
    + 'Например: «Подготовить слайды к пятнице, поработать над ними завтра с 14:00 до 15:30».';
  const labels = { title: 'название задачи', dueDay: 'дату дедлайна', blockDay: 'день рабочего блока',
    startClock: 'время начала блока', endClock: 'время окончания блока' };
  return `${noteWorkPromptHeader}Уточните ${missing.map((field) => labels[field]).join(', ')}. Достаточно написать только недостающее.`;
}

export function completeNoteWorkPlan(noteId: string, fields: NoteWorkFields): NoteWorkPlan | null {
  const { title, dueDay, blockDay, startClock, endClock } = fields;
  return title && dueDay && blockDay && startClock && endClock
    ? { kind: 'plan', noteId, title, dueDay, blockDay, startClock, endClock } : null;
}

export function noteWorkEntries(plan: NoteWorkPlan, timezone: string, now: Date): EntryInput[] | null {
  const date = now.getTime();
  if (!Number.isFinite(date) || !day.safeParse(plan.dueDay).success || !day.safeParse(plan.blockDay).success) return null;
  const clock = localClock(timezone);
  const start = unambiguousLocalMinute(clock, `${plan.blockDay}T${plan.startClock}`);
  const end = unambiguousLocalMinute(clock, `${plan.blockDay}T${plan.endClock}`);
  if (start === null || end === null || start <= date || end <= start) return null;
  return [
    { kind: 'task', title: plan.title, scheduledAt: plan.dueDay, body: null },
    { kind: 'meeting', title: plan.title, scheduledAt: new Date(start).toISOString(), durationMinutes: (end - start) / 60_000,
      privateEvent: true, body: null },
  ];
}
