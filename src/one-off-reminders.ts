import { tap } from './commands.js';
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import type { ChannelEvent } from './channels.js';
import { stripCallOptIn } from './call-rules.js';
import { googleTaskWebLink } from './google-api.js';
import { safeReplyUrl, type ReplyLink } from './reply-links.js';
import { localClock, localMinute, rateLimitDelay, unambiguousLocalMinute } from './reminders.js';
import type { BotLanguage } from './telegram-profiles.js';

const day = 24 * 60 * 60_000;
const deliveryWindow = 5 * 60_000;
const dispatchTimeout = 30_000;
const taskCheckRetryDelay = 30_000;
const maxPending = 10;
const maxAttempts = 3;
const maxLength = 240;
const recentLimit = 3;
const recentRetention = 7 * day;
const escalationWindow = 3 * 60 * 60_000;
const recentExcerptLength = 80;
const reminderListLimit = 4_000;
const datePattern = '[0-9]{4}-[0-9]{2}-[0-9]{2}';
const clockPattern = '(?:[01][0-9]|2[0-3]):[0-5][0-9]';
const atDate = new RegExp(`^(${datePattern})\\s+(${clockPattern})\\s+([\\s\\S]+)$`, 'u');
const acknowledgement = /^ra:([a-f0-9-]{36}):([A-Za-z0-9_-]{22})$/u;

const naturalRequests = [
  {
    language: 'ru' as const,
    head: new RegExp(`^напомни\\s+(?:мне\\s+)?(?:сегодня|завтра|${datePattern})(?=[\\s.,?!]|$)`, 'iu'),
    full: new RegExp(`^напомни\\s+(?:мне\\s+)?(сегодня|завтра|${datePattern})\\s+в\\s+(${clockPattern})(?:[,:]\\s*|\\s+)([\\s\\S]+)$`, 'iu'),
    timeHead: new RegExp(`^напомни\\s+(?:мне\\s+)?в\\s+${clockPattern}(?=[\\s.,?!:]|$)`, 'iu'),
    timeOnly: new RegExp(`^напомни\\s+(?:мне\\s+)?в\\s+(${clockPattern})(?:[,:]\\s*|\\s+)([\\s\\S]+)$`, 'iu'),
  },
  {
    language: 'en' as const,
    head: new RegExp(`^remind me\\s+(?:on\\s+)?(?:today|tomorrow|${datePattern})(?=[\\s.,?!]|$)`, 'iu'),
    full: new RegExp(`^remind me\\s+(?:on\\s+)?(today|tomorrow|${datePattern})\\s+at\\s+(${clockPattern})(?:\\s+to\\s+|:\\s*)([\\s\\S]+)$`, 'iu'),
    timeHead: new RegExp(`^remind me\\s+at\\s+${clockPattern}(?=[\\s.,?!:]|$)`, 'iu'),
    timeOnly: new RegExp(`^remind me\\s+at\\s+(${clockPattern})(?:\\s+to\\s+|:\\s*)([\\s\\S]+)$`, 'iu'),
  },
  {
    language: 'kk' as const,
    head: new RegExp(`^(?:бүгін|ертең|${datePattern})(?:\\s+күні)?\\s+сағат\\s+.{0,40}еске сал(?=[\\s:.,?!]|$)`, 'iu'),
    full: new RegExp(`^(бүгін|ертең|${datePattern})(?:\\s+күні)?\\s+сағат\\s+(${clockPattern})(?:-[дт][ае])?\\s+еске сал:\\s*([\\s\\S]+)$`, 'iu'),
    timeHead: new RegExp(`^сағат\\s+${clockPattern}(?:-[дт][ае])?\\s+еске сал(?=[\\s:.,?!]|$)`, 'iu'),
    timeOnly: new RegExp(`^сағат\\s+(${clockPattern})(?:-[дт][ае])?\\s+еске сал:\\s*([\\s\\S]+)$`, 'iu'),
  },
];
const tomorrowWords = new Set(['tomorrow', 'завтра', 'ертең']);
const basePayload = z.object({ message: z.string().min(1).max(maxLength), timezone: z.string(),
  language: z.enum(['en', 'ru', 'kk']) });
const taskSourceSchema = z.object({
  binding: z.string().min(1).max(1024),
  listId: z.string().min(1).max(1024),
  taskId: z.string().min(1).max(1024),
  dueDay: z.iso.date(),
});
export type TaskReminderSource = z.infer<typeof taskSourceSchema>;
export type TaskReminderVerification = { status: 'ready'; url?: string } | { status: 'stale' } | { status: 'retry' };
const payloadSchema = basePayload.extend({ task: taskSourceSchema.optional() });
// Task-linked content has no top-level message so an older scheduler cannot send it without checking the source.
const storedPayload = z.object({ task: taskSourceSchema, payload: basePayload })
  .transform(({ task, payload }) => ({ ...payload, task })).or(basePayload);
type Payload = z.infer<typeof payloadSchema>;
type State = 'pending' | 'claimed' | 'sending' | 'cancelled' | 'sent' | 'failed' | 'unknown' | 'missed';
const outcomeStates = ['sent', 'failed', 'unknown', 'missed'] as const;
type OutcomeState = typeof outcomeStates[number];
type ReminderRow = { id: string; event_key: string; sealed_reminder: Buffer; scheduled_at: Date; state: State;
  attempts: number; task_source_changed?: boolean; acknowledged_at?: Date | null; call_requested?: boolean };
type DueReminderRow = ReminderRow & { next_attempt_version: string };
type Reminder = Payload & { id: string; scheduledAt: Date; state: State | 'source_changed'; acknowledgedAt?: Date; callRequested?: boolean };
export type EscalationCandidate = Pick<Reminder, 'id' | 'message' | 'language' | 'scheduledAt'> & { callRequested: boolean };
type VerifyAcknowledgement = (client: Pick<PoolClient, 'query'>) => Promise<void>;
type ScheduleResult = Reminder | 'full' | 'time' | 'erased';
type Parsed =
  | { kind: 'schedule'; match: string[] | null; language?: BotLanguage; /** No day was given: today if the time is still ahead, else tomorrow. */ implicitDay?: true }
  | { kind: 'list' }
  | { kind: 'cancel'; id: string }
  | { kind: 'acknowledge'; data: string };

const copy = {
  en: {
    usage: 'Tell me the day and the exact time, for example: “Remind me tomorrow at 18:00 to submit the coursework”. Use today, tomorrow or a date as YYYY-MM-DD, with 24-hour local time.',
    time: 'Choose a single future date and time within the next year. If your clock changes that day, pick an unambiguous time.',
    body: `Enter reminder text of up to ${maxLength} characters.`,
    full: `You have ${maxPending} pending reminders. Use /reminders to review or cancel one.`,
    recorded: 'Reminder scheduled', previous: 'Previously scheduled reminder', delivered: 'Reminder',
    empty: 'No pending one-off reminders.', list: 'Pending reminders', cancelled: 'Okay, I’ve cancelled that reminder.',
    unavailable: 'That reminder is unavailable or delivery has already started.',
    recent: 'Recent reminder outcomes', sending: 'Sending', sent: 'Sent to Telegram', missed: 'Missed',
    failed: 'Could not send', unknown: 'Delivery uncertain',
    source_changed: 'Skipped because the task changed or is unavailable in Google Tasks',
    recovery: 'Check this chat if delivery is uncertain. Use /remind to schedule a new alert.',
    openTask: 'Open task', seen: 'Seen', acknowledged: 'Marked as read.', acknowledgementUnavailable: 'This reminder acknowledgement is unavailable.',
    acknowledgedByYou: 'Acknowledged by you',
  },
  ru: {
    usage: 'Напишите день и точное время, например: «Напомни завтра в 18:00 сдать курсовую». Подойдут «сегодня», «завтра» или дата в формате ГГГГ-ММ-ДД, время — местное, в формате 24 часов.',
    time: 'Выберите одно точное время в будущем, в пределах года. Если в этот день переводят часы, укажите однозначное время.',
    body: `Напишите текст напоминания — до ${maxLength} символов.`,
    full: `У вас уже ${maxPending} активных напоминаний. Откройте /reminders, чтобы посмотреть или отменить одно из них.`,
    recorded: 'Напоминание запланировано', previous: 'Ранее запланированное напоминание', delivered: 'Напоминание',
    empty: 'Разовых напоминаний нет.', list: 'Запланированные напоминания', cancelled: 'Хорошо, отменил это напоминание.',
    unavailable: 'Это напоминание недоступно или уже отправляется.',
    recent: 'Недавние результаты', sending: 'Отправляется', sent: 'Отправлено в Telegram', missed: 'Пропущено',
    failed: 'Не удалось отправить', unknown: 'Доставку не удалось подтвердить',
    source_changed: 'Пропущено · задача изменилась или недоступна в Google Tasks',
    recovery: 'Если доставка не подтверждена, проверьте этот чат и при необходимости поставьте напоминание заново.',
    openTask: 'Открыть задачу', seen: 'Прочитано', acknowledged: 'Отметил как прочитанное.',
    acknowledgementUnavailable: 'Это напоминание уже нельзя отметить как прочитанное.', acknowledgedByYou: 'Вы отметили как прочитанное',
  },
  kk: {
    usage: 'Күнін және нақты уақытын жазыңыз, мысалы: «Ертең сағат 18:00-де еске сал: курстық жұмысты тапсыру». Бүгін, ертең немесе ЖЖЖЖ-АА-КК түріндегі күн, жергілікті 24 сағаттық уақыт жарайды.',
    time: 'Келесі бір жыл ішіндегі бір нақты күн мен уақытты таңда. Сағат ауысатын күні бірмәнді уақыт көрсет.',
    body: `Еске салу мәтіні ${maxLength} таңбадан аспасын.`,
    full: `${maxPending} белсенді еске салғыш бар. Қарау немесе тоқтату үшін /reminders командасын жібер.`,
    recorded: 'Еске салғыш жоспарланды', previous: 'Бұрын жоспарланған еске салғыш', delivered: 'Еске салу',
    empty: 'Бір реттік еске салғыштар жоқ.', list: 'Жоспарланған еске салғыштар', cancelled: 'Жарайды, бұл еске салғышты тоқтаттым.',
    unavailable: 'Еске салғыш қолжетімсіз немесе жіберіліп жатыр.',
    recent: 'Соңғы еске салғыштардың күйі', sending: 'Жіберіліп жатыр', sent: 'Telegram-ға жіберілді', missed: 'Өткізіліп алынды',
    failed: 'Жіберу сәтсіз аяқталды', unknown: 'Жеткізілгені расталмады',
    source_changed: 'Өткізіліп алынды · Google Tasks тапсырмасы өзгерген немесе қолжетімсіз',
    recovery: 'Жеткізілгені расталмаса, осы чатты тексер. Жаңа еске салғыш үшін /remind командасын қолдан.',
    openTask: 'Тапсырманы ашу', seen: 'Оқыдым', acknowledged: 'Оқылды деп белгіледім.',
    acknowledgementUnavailable: 'Бұл еске салғышты растау қолжетімсіз.', acknowledgedByYou: 'Алғаныңды растадың',
  },
} satisfies Record<BotLanguage, Record<string, string>>;

/** Sentences in the assistant's own voice. The time stays explicit: weekday, date and local clock. */
const speech = {
  en: {
    scheduled: (when: string, message: string) => `Okay, I’ll remind you ${when}: ${message}`,
    cancelHint: (id: string) => `To cancel it, send ${tap('remind_cancel', id)}`,
    delivered: (message: string) => `Reminder: ${message}`,
  },
  ru: {
    scheduled: (when: string, message: string) => `Хорошо, напомню ${when}: ${message}`,
    cancelHint: (id: string) => `Если передумаете, отправьте ${tap('remind_cancel', id)}`,
    delivered: (message: string) => `Напоминаю: ${message}`,
  },
  kk: {
    scheduled: (when: string, message: string) => `Жарайды, еске саламын — ${when}: ${message}`,
    cancelHint: (id: string) => `Тоқтату үшін ${tap('remind_cancel', id)} жіберіңіз.`,
    delivered: (message: string) => `Еске саламын: ${message}`,
  },
} satisfies Record<BotLanguage, Record<string, (...args: string[]) => string>>;

const callNotes = {
  en: {
    ready: (minutes: number) => `If you haven’t tapped “Seen” within ${minutes} min, I’ll call you.`,
    unavailable: () => 'Phone calls are not available yet, so I’ll just message you again here if you miss it.',
    'no-number': () => 'I don’t have a verified number yet, so I’ll message you again here. Send /calls to add one.',
  },
  ru: {
    ready: (minutes: number) => `Если не нажмёте «Прочитано» в течение ${minutes} мин., я позвоню.`,
    unavailable: () => 'Звонки пока недоступны, поэтому, если вы пропустите напоминание, я просто напишу ещё раз здесь.',
    'no-number': () => 'У меня нет подтверждённого номера, поэтому я просто напишу ещё раз здесь. Отправьте /calls, чтобы добавить номер.',
  },
  kk: {
    ready: (minutes: number) => `${minutes} минут ішінде «Оқыдым» батырмасын баспасаң, қоңырау шаламын.`,
    unavailable: () => 'Қоңыраулар әзірге қолжетімсіз, сондықтан өткізіп алсаң, осы чатқа тағы жазамын.',
    'no-number': () => 'Расталған нөмір жоқ, сондықтан осы чатқа тағы жазамын. Нөмір қосу үшін /calls жібер.',
  },
} satisfies Record<BotLanguage, Record<'ready' | 'unavailable' | 'no-number', (minutes: number) => string>>;

const ruWeekdays = ['в воскресенье', 'в понедельник', 'во вторник', 'в среду', 'в четверг', 'в пятницу', 'в субботу'];

function spokenTime(reminder: Reminder, language: BotLanguage): string {
  const [day, clock] = localMinute(localClock(reminder.timezone), reminder.scheduledAt.getTime()).split('T') as [string, string];
  const date = new Date(`${day}T00:00:00.000Z`);
  const long = (locale: string, weekday?: 'long') => new Intl.DateTimeFormat(locale, {
    timeZone: 'UTC', day: 'numeric', month: 'long', ...(weekday ? { weekday } : {}),
  }).format(date);
  if (language === 'ru') return `${ruWeekdays[date.getUTCDay()]}, ${long('ru-RU')}, в ${clock}`;
  if (language === 'kk') return `${long('kk-KZ', 'long')}, сағат ${clock}`;
  return `on ${long('en-GB', 'long')} at ${clock}`;
}

const relativeWords = {
  en: { today: 'today at', tomorrow: 'tomorrow at' },
  ru: { today: 'сегодня в', tomorrow: 'завтра в' },
  kk: { today: 'бүгін сағат', tomorrow: 'ертең сағат' },
} as const;

/** «сегодня в 18:00»: used when only a time was given, so the confirmation says which day was chosen. */
function relativeTime(reminder: Reminder, language: BotLanguage, relativeDay: 'today' | 'tomorrow'): string {
  const clock = localMinute(localClock(reminder.timezone), reminder.scheduledAt.getTime()).split('T')[1]!;
  return `${relativeWords[language][relativeDay]} ${clock}`;
}

function sentence(text: string): string {
  return /[.!?…]$/u.test(text) ? text : `${text}.`;
}

function parse(event: ChannelEvent, voiceTranscript?: string): Parsed | null {
  if (event.provider !== 'telegram' || event.provenance !== 'direct' || event.chatId !== event.senderId
    || !/^[1-9]\d{0,19}$/u.test(event.senderId)) return null;
  if (event.input.kind === 'decision') {
    return event.input.data.startsWith('ra:') ? { kind: 'acknowledge', data: event.input.data } : null;
  }
  const text = (event.input.kind === 'text' ? event.input.text :
    event.input.kind === 'voice' ? voiceTranscript : undefined)?.trim();
  if (!text) return null;
  const command = event.input.kind === 'text'
    ? /^\/(remind-cancel|reminders|remind)(?:@[\w_]+)?(?=\s|$)/iu.exec(text) : null;
  if (command) {
    const argument = text.slice(command[0].length).trim();
    switch (command[1]!.toLowerCase()) {
      case 'remind-cancel': return { kind: 'cancel', id: argument };
      case 'reminders': return { kind: 'list' };
      default: return { kind: 'schedule', match: atDate.exec(argument) };
    }
  }
  for (const form of naturalRequests) {
    if (form.head.test(text)) return { kind: 'schedule', match: form.full.exec(text), language: form.language };
    if (form.timeHead.test(text)) {
      const timeOnly = form.timeOnly.exec(text);
      return { kind: 'schedule', match: timeOnly ? [timeOnly[0], '', timeOnly[1]!, timeOnly[2]!] : null, language: form.language, implicitDay: true };
    }
  }
  return null;
}

function display(reminder: Reminder, at = reminder.scheduledAt): string {
  return localMinute(localClock(reminder.timezone), at.getTime()).replace('T', ' ') + ' ' + reminder.timezone;
}

function outcome(reminder: Reminder, messages: typeof copy[BotLanguage]): string {
  const state = reminder.state === 'claimed' ? 'unknown' : reminder.state;
  if (state === 'pending') return messages.recorded;
  return messages[state];
}

export function formatReminderSchedule(reminder: ScheduleResult, language: BotLanguage, relativeDay?: 'today' | 'tomorrow'):
  { text: string } | null {
  const messages = copy[language];
  if (reminder === 'erased') return null;
  if (reminder === 'time' || reminder === 'full') return { text: messages[reminder] };
  if (reminder.state !== 'pending') {
    return { text: `${messages.previous} · ${outcome(reminder, messages)} · ${display(reminder)}\n${reminder.message}` };
  }
  // No inline button can cancel a reminder yet, so the typed command stays as the one way to do it.
  const words = speech[language];
  const when = relativeDay ? relativeTime(reminder, language, relativeDay) : spokenTime(reminder, language);
  return { text: `${words.scheduled(when, sentence(reminder.message))}\n${words.cancelHint(reminder.id)}` };
}

export class OneOffReminders {
  readonly #sealKey: Buffer;
  readonly #eventKey: Buffer;
  readonly #acknowledgementKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer) {
    if (key.length !== 32) throw new Error('Invalid reminder encryption key');
    this.#sealKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn one-off reminder content v1', 32));
    this.#eventKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn one-off reminder lookup v1', 32));
    this.#acknowledgementKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn one-off reminder acknowledgement v1', 32));
  }

  async schedule(subject: string, event: ChannelEvent, scheduledAt: Date, payload: Payload, now: Date,
    restoreDestination?: (db: Pick<Pool, 'query'>) => Promise<void>, options: { callRequested?: boolean } = {}):
    Promise<ScheduleResult> {
    const eventKey = this.#keyForEvent(subject, event);
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      // Erasure takes this lock and deletes reminders before recording its cutoff.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [subject]);
      const erased = await client.query('SELECT 1 FROM telegram_erased_subjects WHERE subject_key = $1 AND erased_at >= $2',
        [subject, event.receivedAt]);
      if (erased.rowCount) {
        await client.query('COMMIT');
        return 'erased';
      }
      const { rows: [previous] } = await client.query<ReminderRow>(
        'SELECT * FROM one_off_reminders WHERE subject_key = $1 AND event_key = $2', [subject, eventKey]);
      if (previous) {
        const reminder = this.#read(subject, previous);
        if (reminder.state === 'pending') await restoreDestination?.(client);
        await client.query('COMMIT');
        return reminder;
      }
      if (!(scheduledAt.getTime() > now.getTime() && scheduledAt.getTime() <= now.getTime() + 365 * day)) {
        await client.query('COMMIT');
        return 'time';
      }
      const id = randomUUID();
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', this.#sealKey, nonce).setAAD(Buffer.from(JSON.stringify([subject, id, eventKey])));
      const { task, ...content } = payloadSchema.parse(payload);
      const sealed = Buffer.concat([cipher.update(JSON.stringify(task ? { task, payload: content } : content), 'utf8'), cipher.final()]);
      const { rows: [created] } = await client.query<ReminderRow>(`
        INSERT INTO one_off_reminders (subject_key, id, event_key, sealed_reminder, scheduled_at, next_attempt_at, call_requested)
        SELECT $1, $2, $3, $4, $5, $5, $8::boolean
        WHERE (SELECT count(*) FROM one_off_reminders
          WHERE subject_key = $1 AND state IN ('pending', 'claimed', 'sending') AND scheduled_at > $6) < $7
        RETURNING *
      `, [subject, id, eventKey, Buffer.concat([nonce, cipher.getAuthTag(), sealed]), scheduledAt,
        new Date(now.getTime() - deliveryWindow), maxPending, options.callRequested === true]);
      const reminder = created ? this.#read(subject, created) : 'full';
      if (created) await restoreDestination?.(client);
      await client.query('COMMIT');
      return reminder;
    } catch (error) {
      try { await client.query('ROLLBACK'); }
      catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  async findForEvent(subject: string, event: ChannelEvent): Promise<Reminder | null> {
    const { rows: [row] } = await this.pool.query<ReminderRow>(`
      SELECT * FROM one_off_reminders WHERE subject_key = $1 AND event_key = $2
        AND NOT EXISTS (SELECT 1 FROM telegram_erased_subjects WHERE subject_key = $1 AND erased_at >= $3)
    `, [subject, this.#keyForEvent(subject, event), event.receivedAt]);
    return row ? this.#read(subject, row) : null;
  }

  async pending(subject: string, now: Date): Promise<Reminder[]> {
    const { rows } = await this.pool.query<ReminderRow>(`
      SELECT * FROM one_off_reminders WHERE subject_key = $1 AND state = 'pending' AND scheduled_at > $2
      ORDER BY scheduled_at, id LIMIT $3
    `, [subject, new Date(now.getTime() - deliveryWindow), maxPending]);
    return rows.map((row) => this.#read(subject, row));
  }

  async recent(subject: string, now: Date): Promise<Reminder[]> {
    await this.#settleExpired(subject, now);
    const { rows } = await this.pool.query<ReminderRow>(`
      SELECT * FROM one_off_reminders WHERE subject_key = $1
        AND (state = ANY($2::text[]) OR (state = 'sending' AND acknowledged_at IS NOT NULL))
        AND scheduled_at > $3 AND scheduled_at <= $4
      ORDER BY scheduled_at DESC, id LIMIT $5
    `, [subject, outcomeStates, new Date(now.getTime() - recentRetention), now, recentLimit]);
    return rows.flatMap((row) => {
      try { return [this.#read(subject, row)]; }
      catch { return []; }
    });
  }

  /**
   * Delivered, still unacknowledged reminders from the last few hours that nobody has decided about yet
   * and that the owner wants to be called about (per-reminder opt-in or the default rule).
   */
  async escalationCandidates(subject: string, now: Date): Promise<EscalationCandidate[]> {
    const { rows } = await this.pool.query<ReminderRow>(`
      SELECT r.* FROM one_off_reminders AS r
      LEFT JOIN reminder_call_settings AS s ON s.subject_key = r.subject_key
      WHERE r.subject_key = $1 AND r.state = 'sent' AND r.acknowledged_at IS NULL AND r.attempts > 0
        AND r.scheduled_at <= $2 AND r.scheduled_at > $3
        AND (r.call_requested OR COALESCE(s.call_by_default, false))
        AND NOT EXISTS (SELECT 1 FROM reminder_call_attempts AS a WHERE a.subject_key = r.subject_key AND a.reminder_id = r.id)
      ORDER BY r.scheduled_at, r.id LIMIT 10
    `, [subject, now, new Date(now.getTime() - escalationWindow)]);
    return rows.flatMap((row) => {
      try {
        const { message, language, scheduledAt, id } = this.#read(subject, row);
        return [{ id, message, language, scheduledAt, callRequested: row.call_requested === true }];
      } catch { return []; }
    });
  }

  /** Callback data of the «Прочитано» button for a reminder, for follow-up messages. */
  acknowledgementData(subject: string, id: string): string {
    return `ra:${id}:${this.#ackSignature(subject, id)}`;
  }

  /** Ids that start with a short id from a tapped command, among this requester's own records only. At most `limit`. */
  async idsByPrefix(subject: string, prefix: string, limit = 7): Promise<string[]> {
    if (!/^[0-9a-f]{8,12}$/u.test(prefix)) return [];
    const { rows } = await this.pool.query<{ id: string }>(`
      SELECT id FROM one_off_reminders
      WHERE subject_key = $1 AND state IN ('pending', 'cancelled') AND replace(id::text, '-', '') LIKE $2
      ORDER BY scheduled_at, id LIMIT $3
    `, [subject, `${prefix}%`, limit]);
    return rows.map((row) => row.id);
  }

  async cancel(subject: string, id: string): Promise<boolean> {
    const updated = await this.pool.query(`
      UPDATE one_off_reminders SET state = 'cancelled' WHERE subject_key = $1 AND id = $2
        AND state IN ('pending', 'cancelled')
    `, [subject, id]);
    return updated.rowCount === 1;
  }

  async acknowledge(subject: string, data: string, verify: VerifyAcknowledgement): Promise<boolean> {
    const match = acknowledgement.exec(data);
    if (!match) return false;
    const id = z.uuid().safeParse(match[1]);
    if (!id.success || !timingSafeEqual(Buffer.from(match[2]!), Buffer.from(this.#ackSignature(subject, id.data)))) return false;
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [subject]);
      await verify(client);
      // Keep provider delivery state intact. Only the owner's first acknowledgement supplies this timestamp.
      const { rows: [eligible] } = await client.query<Pick<ReminderRow, 'acknowledged_at'>>(`
        SELECT acknowledged_at FROM one_off_reminders
        WHERE subject_key = $1 AND id = $2 AND attempts > 0
          AND state IN ('sending', 'sent', 'unknown')
          AND scheduled_at > statement_timestamp() - $3::double precision * interval '1 millisecond'
        FOR UPDATE
      `, [subject, id.data, recentRetention]);
      if (eligible && !eligible.acknowledged_at) {
        await client.query('UPDATE one_off_reminders SET acknowledged_at = statement_timestamp() WHERE subject_key = $1 AND id = $2',
          [subject, id.data]);
      }
      await client.query('COMMIT');
      return Boolean(eligible);
    } catch (error) {
      try { await client.query('ROLLBACK'); }
      catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  async dispatch(subject: string, destinationActive: () => Promise<boolean>,
    send: (message: string, buttons: { text: string; data: string }[], links?: ReplyLink[]) => Promise<void>,
    clock = () => new Date(), verifyTask?: (source: TaskReminderSource) => Promise<TaskReminderVerification>): Promise<void> {
    await this.#settleExpired(subject, clock());
    for (let deliveries = 0; deliveries < maxPending; deliveries += 1) {
      const now = clock();
      // pg decodes timestamps to millisecond Dates. Keep all six fractional digits for the claim.
      const { rows: [row] } = await this.pool.query<DueReminderRow>(`
        SELECT *, next_attempt_at::text AS next_attempt_version
        FROM one_off_reminders WHERE subject_key = $1 AND state = 'pending'
          AND scheduled_at <= $2 AND scheduled_at > $3 AND next_attempt_at <= $2 AND attempts < $4
        ORDER BY scheduled_at, id LIMIT 1
      `, [subject, now, new Date(now.getTime() - deliveryWindow), maxAttempts]);
      if (!row) return;

      let reminder: Reminder;
      try { reminder = this.#read(subject, row); }
      catch {
        await this.#rejectPending(subject, row);
        continue;
      }
      if (!await destinationActive()) {
        await this.#rejectPending(subject, row);
        continue;
      }
      let taskLink: string | undefined;
      if (reminder.task) {
        const verification = await verifyTask?.(reminder.task);
        if (!await destinationActive()) {
          await this.#rejectPending(subject, row);
          continue;
        }
        if (!verification || verification.status === 'stale') {
          await this.pool.query(`
            UPDATE one_off_reminders SET state = 'failed', task_source_changed = true
            WHERE subject_key = $1 AND id = $2 AND state = 'pending' AND attempts = $3 AND next_attempt_at = $4::timestamptz
          `, [subject, row.id, row.attempts, row.next_attempt_version]);
          continue;
        }
        if (verification.status === 'retry') {
          const retryAt = new Date(Math.min(clock().getTime() + taskCheckRetryDelay, row.scheduled_at.getTime() + deliveryWindow));
          await this.pool.query(`
            UPDATE one_off_reminders SET next_attempt_at = $5
            WHERE subject_key = $1 AND id = $2 AND state = 'pending' AND attempts = $3 AND next_attempt_at = $4::timestamptz
          `, [subject, row.id, row.attempts, row.next_attempt_version, retryAt]);
          continue;
        }
        taskLink = googleTaskWebLink(verification.url);
      }

      // The sending transition is the cancellation boundary. Before it, a restart leaves the reminder pending.
      const dispatchAt = clock();
      const claim = await this.pool.query(`
        UPDATE one_off_reminders SET state = 'sending', attempts = attempts + 1, dispatch_deadline = $5
        WHERE subject_key = $1 AND id = $2 AND state = 'pending' AND attempts = $3 AND next_attempt_at <= $4
          AND scheduled_at > $6 AND next_attempt_at = $7::timestamptz
      `, [subject, row.id, row.attempts, dispatchAt, new Date(dispatchAt.getTime() + dispatchTimeout),
        new Date(dispatchAt.getTime() - deliveryWindow), row.next_attempt_version]);
      if (claim.rowCount !== 1) continue;

      const attempt = row.attempts + 1;
      let result: OutcomeState | 'pending' = 'sent';
      let nextAttempt = row.scheduled_at;
      try {
        const words = copy[reminder.language];
        const text = speech[reminder.language].delivered(reminder.message);
        // The task is a tappable label on its own line; the raw URL never appears in the text.
        const url = safeReplyUrl(taskLink);
        await send(url ? `${text}\n${words.openTask}` : text, [{
          text: words.seen, data: `ra:${row.id}:${this.#ackSignature(subject, row.id)}`,
        }], url ? [{ offset: text.length + 1, length: words.openTask.length, url }] : undefined);
      } catch (error) {
        result = 'unknown';
        const wait = rateLimitDelay(error);
        if (wait !== null) {
          nextAttempt = new Date(clock().getTime() + wait);
          const expiry = row.scheduled_at.getTime() + deliveryWindow;
          result = nextAttempt.getTime() < expiry && attempt < maxAttempts ? 'pending' : 'failed';
        }
      }
      await this.pool.query(`
        UPDATE one_off_reminders SET state = $3, next_attempt_at = $4, dispatch_deadline = NULL
        WHERE subject_key = $1 AND id = $2 AND state = 'sending' AND attempts = $5
      `, [subject, row.id, result, nextAttempt, attempt]);
      if (result === 'pending') return;
    }
  }

  async #rejectPending(subject: string, row: DueReminderRow): Promise<void> {
    await this.pool.query(`
      UPDATE one_off_reminders SET state = 'failed'
      WHERE subject_key = $1 AND id = $2 AND state = 'pending' AND attempts = $3 AND next_attempt_at = $4::timestamptz
    `, [subject, row.id, row.attempts, row.next_attempt_version]);
  }

  async #settleExpired(subject: string, now: Date): Promise<void> {
    await this.pool.query(`
      UPDATE one_off_reminders
      SET state = CASE WHEN state = 'pending' THEN 'missed' ELSE 'unknown' END, dispatch_deadline = NULL
      WHERE subject_key = $1 AND (
        (state = 'pending' AND scheduled_at <= $2)
        OR state = 'claimed'
        OR (state = 'sending' AND dispatch_deadline <= $3)
      )
    `, [subject, new Date(now.getTime() - deliveryWindow), now]);
  }

  async purge(now = new Date()): Promise<void> {
    await this.pool.query("DELETE FROM one_off_reminders WHERE scheduled_at <= $1::timestamptz - interval '7 days'", [now]);
  }

  #keyForEvent(subject: string, event: ChannelEvent): string {
    return createHmac('sha256', this.#eventKey).update(JSON.stringify([subject, event.accountId, event.eventId])).digest('hex');
  }

  #ackSignature(subject: string, id: string): string {
    return createHmac('sha256', this.#acknowledgementKey).update(JSON.stringify([subject, id]))
      .digest().subarray(0, 16).toString('base64url');
  }

  #read(subject: string, row: ReminderRow): Reminder {
    const envelope = row.sealed_reminder;
    const decipher = createDecipheriv('aes-256-gcm', this.#sealKey, envelope.subarray(0, 12))
      .setAAD(Buffer.from(JSON.stringify([subject, row.id, row.event_key])));
    decipher.setAuthTag(envelope.subarray(12, 28));
    const plaintext = Buffer.concat([decipher.update(envelope.subarray(28)), decipher.final()]).toString('utf8');
    return { ...storedPayload.parse(JSON.parse(plaintext)), id: row.id, scheduledAt: row.scheduled_at,
      ...(row.acknowledged_at ? { acknowledgedAt: row.acknowledged_at } : {}),
      ...(row.call_requested ? { callRequested: true } : {}),
      state: row.state === 'failed' && row.task_source_changed ? 'source_changed' : row.state };
  }
}

export async function oneOffReminderCommand(event: ChannelEvent, options: {
  subject: string;
  store: Pick<OneOffReminders, 'schedule' | 'pending' | 'recent' | 'cancel'> & Partial<Pick<OneOffReminders, 'acknowledge'>>;
  checkAccess(): Promise<void>;
  verifyAcknowledgement?: VerifyAcknowledgement;
  settings(): Promise<{ timezone: string; language?: BotLanguage }>;
  restoreDestination(db: Pick<Pool, 'query'>): Promise<void>;
  now?: Date;
  voiceTranscript?: string;
  /** What a «call me if I do not read it» opt-in can deliver right now. Omit when calls are not wired in. */
  callStatus?: () => Promise<{ status: 'ready' | 'unavailable' | 'no-number'; delayMinutes: number }>;
}): Promise<{ text: string } | null> {
  const command = parse(event, options.voiceTranscript);
  if (!command) return null;
  await options.checkAccess();
  const { timezone, language = 'en' } = await options.settings();
  const messages = copy[command.kind === 'schedule' ? command.language ?? language : language];
  const { store, subject } = options;
  const now = options.now ?? new Date();
  if (command.kind === 'acknowledge') {
    const verified = options.verifyAcknowledgement && await store.acknowledge?.(subject, command.data, options.verifyAcknowledgement);
    return { text: verified ? messages.acknowledged : messages.acknowledgementUnavailable };
  }
  if (command.kind === 'list') {
    const [reminders, recent] = await Promise.all([store.pending(subject, now), store.recent(subject, now)]);
    const items = reminders.map((reminder) => `• ${display(reminder)} · ${reminder.message}\n${tap('remind_cancel', reminder.id)}`);
    let text = items.length ? [messages.list, ...items].join('\n\n') : messages.empty;
    let heading = `\n\n${messages.recent}`;
    let needsRecovery = false;
    for (const reminder of recent) {
      const characters = Array.from(reminder.message);
      const excerpt = characters.length > recentExcerptLength
        ? `${characters.slice(0, recentExcerptLength - 1).join('').trimEnd()}…` : reminder.message;
      const acknowledged = reminder.acknowledgedAt
        ? ` · ${messages.acknowledgedByYou} · ${display(reminder, reminder.acknowledgedAt)}` : '';
      const line = `\n• ${outcome(reminder, messages)} · ${display(reminder)} · ${excerpt}${acknowledged}`;
      if (text.length + heading.length + line.length > reminderListLimit) break;
      text += heading + line;
      heading = '';
      needsRecovery ||= !reminder.acknowledgedAt && reminder.state !== 'sent' && reminder.state !== 'source_changed';
    }
    if (needsRecovery && text.length + messages.recovery.length + 2 <= reminderListLimit) text += `\n\n${messages.recovery}`;
    return { text };
  }
  if (command.kind === 'cancel') {
    if (!z.uuid().safeParse(command.id).success) return { text: '/remind_cancel <ID> · /reminders' };
    await options.checkAccess();
    return { text: await store.cancel(subject, command.id) ? messages.cancelled : messages.unavailable };
  }
  if (!command.match) return { text: messages.usage };
  const [, requestedDate, time, body] = command.match;
  const stripped = stripCallOptIn(body!.trim().replace(/\s+/gu, ' '));
  const message = stripped.text;
  if (command.language && /^(?:или|or|немесе)(?:\s|$)/iu.test(message)) return { text: messages.usage };
  if (!message || message.length > maxLength || /[\p{Cc}\u202A-\u202E\u2066-\u2069]/u.test(message)) return { text: messages.body };
  const formatter = localClock(timezone);
  let date = requestedDate!;
  let relativeDay: 'today' | 'tomorrow' | undefined;
  if (command.implicitDay) {
    // Only a time was given: today if it is still at least a minute ahead in the person's time zone, otherwise tomorrow.
    const current = localMinute(formatter, now.getTime()).slice(0, 10);
    const today = unambiguousLocalMinute(formatter, `${current}T${time}`);
    if (today !== null && today >= now.getTime() + 60_000) {
      date = current;
      relativeDay = 'today';
    } else {
      date = new Date(Date.parse(current) + day).toISOString().slice(0, 10);
      relativeDay = 'tomorrow';
    }
  } else if (!/^\d/u.test(date)) {
    date = localMinute(formatter, Date.parse(event.receivedAt)).slice(0, 10);
    if (tomorrowWords.has(requestedDate!.toLowerCase())) {
      date = new Date(Date.parse(date) + day).toISOString().slice(0, 10);
    }
  }
  const when = unambiguousLocalMinute(formatter, `${date}T${time}`);
  if (when === null) return { text: messages.time };
  await options.checkAccess();
  const replyLanguage = command.language ?? language;
  const reminder = await store.schedule(subject, event, new Date(when), {
    message, timezone, language: replyLanguage,
  }, now, options.restoreDestination, { callRequested: stripped.callRequested });
  const scheduled = formatReminderSchedule(reminder, replyLanguage, relativeDay);
  if (!scheduled || !stripped.callRequested || typeof reminder === 'string' || reminder.state !== 'pending' || !options.callStatus) {
    return scheduled;
  }
  const call = await options.callStatus();
  return { text: `${scheduled.text}\n${callNotes[replyLanguage][call.status](call.delayMinutes)}` };
}
