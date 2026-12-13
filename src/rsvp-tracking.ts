import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { AgentReply } from './agent.js';
import type { ChannelEvent } from './channels.js';
import { GoogleApiError, type GoogleRsvpStatus, type GoogleWorkspace } from './google-api.js';
import { tap } from './commands.js';
import { privacySubject } from './telegram-privacy.js';
import type { BotLanguage } from './telegram-profiles.js';

/**
 * Tracks answers (responseStatus) to Google Calendar invitations that brAIn created with attendees.
 * Polling, not push channels: there is no public HTTPS endpoint yet. Attendee data comes from Google and is treated
 * as data: only the address (for matching), a sanitised first name and the status are ever used.
 */

type Identity = { accountId: string; senderId: string };
const statusSchema = z.enum(['accepted', 'declined', 'tentative', 'needsAction']);
const emailSchema = z.email().max(254);
const payloadSchema = z.object({
  kind: z.enum(['group', 'single']),
  meetingId: z.uuid(),
  eventId: z.string().min(1).max(1024),
  binding: z.string().min(1).max(128),
  title: z.string().max(300),
  timezone: z.string().min(1).max(100),
  start: z.iso.datetime({ offset: true }),
  end: z.iso.datetime({ offset: true }),
  attendees: z.array(z.object({ email: emailSchema, label: z.string().min(1).max(60), status: statusSchema })).min(1).max(10),
});
export type RsvpPayload = z.infer<typeof payloadSchema>;
export type RsvpWatchInput = Omit<RsvpPayload, 'attendees'> & { emails: readonly string[] };
export type RsvpWatch = RsvpPayload & { id: string; version: number; step: number; failures: number };

type Row = { id: string; sealed_payload: Buffer; version: number; poll_step: number; failures: number; state: string };

const minute = 60_000;
/** Minutes between polls while nothing changes; the last value repeats. */
export const pollLadderMinutes = [10, 15, 30, 60, 120, 240, 360] as const;
const maxFailureMinutes = 360;
const claimMinutes = 5;
const graceMinutes = 60;
const retainAfterEndDays = 2;

/** Pure scheduling rules, exported so tests pin them down. */
export function nextPollDelayMs(step: number, startsAt: number, now: number, failures = 0): number {
  if (failures > 0) return Math.min(5 * 2 ** (failures - 1), maxFailureMinutes) * minute;
  const base = pollLadderMinutes[Math.min(step, pollLadderMinutes.length - 1)]!;
  // Answers matter most just before the meeting: never wait longer than half an hour inside the last day.
  const cap = startsAt - now <= 24 * 60 * minute ? 30 : Infinity;
  return Math.min(base, cap) * minute;
}

export function labelFromEmail(email: string): string {
  const local = email.split('@')[0] ?? '';
  const first = local.split(/[._+-]/u).find((part) => part.length >= 2) ?? local;
  const clean = first.replace(/[^\p{L}\p{N}]/gu, '').slice(0, 30);
  return clean ? clean[0]!.toUpperCase() + clean.slice(1) : 'Guest';
}

export function safeName(value: string | undefined, fallback: string): string {
  const clean = (value ?? '').normalize('NFKC').replace(/[^\p{L}\p{N} .'’-]/gu, '').replace(/\s+/gu, ' ').trim().slice(0, 40);
  return clean || fallback;
}

export class RsvpStore {
  readonly #key: Buffer;
  readonly #sealKey: Buffer;
  readonly #lookupKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer) {
    if (key.length !== 32) throw new Error('RSVP tracking requires a 32-byte encryption key');
    this.#key = Buffer.from(key);
    this.#sealKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn rsvp watch content v1', 32));
    this.#lookupKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn rsvp watch lookup v1', 32));
  }

  #subject(identity: Identity): string {
    return privacySubject(this.#key, 'telegram', identity.accountId, identity.senderId);
  }

  /** Starts (or refreshes) tracking for one meeting. Statuses already seen for the same event and address are kept. */
  async watch(identity: Identity, input: RsvpWatchInput, now = new Date()): Promise<string | null> {
    const subject = this.#subject(identity);
    const emails = [...new Set(input.emails.map((email) => emailSchema.parse(email).toLowerCase()))].slice(0, 10);
    if (!emails.length) return null;
    const endsAt = Date.parse(input.end);
    if (!Number.isFinite(endsAt) || endsAt <= now.getTime()) return null;
    const meetingKey = createHmac('sha256', this.#lookupKey).update(JSON.stringify([subject, input.kind, input.meetingId])).digest('hex');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [existing] } = await client.query<Row>(
        'SELECT id, sealed_payload, version, poll_step, failures, state FROM calendar_rsvp_watches WHERE subject_key = $1 AND meeting_key = $2 FOR UPDATE',
        [subject, meetingKey]);
      const previous = existing ? this.#open(subject, existing) : undefined;
      const known = new Map(previous?.eventId === input.eventId ? previous.attendees.map((person) => [person.email, person]) : []);
      const { emails: _ignored, ...rest } = input;
      const payload: RsvpPayload = payloadSchema.parse({ ...rest, attendees: emails.map((email) => known.get(email)
        ?? { email, label: labelFromEmail(email), status: 'needsAction' }) });
      const expiresAt = new Date(endsAt + graceMinutes * minute);
      const nextPoll = new Date(now.getTime() + nextPollDelayMs(0, Date.parse(input.start), now.getTime()));
      let id = existing?.id;
      if (existing) {
        await client.query(`
          UPDATE calendar_rsvp_watches SET sealed_payload = $3, state = 'active', next_poll_at = $4, poll_step = 0, failures = 0,
            expires_at = $5, version = version + 1, updated_at = statement_timestamp()
          WHERE subject_key = $1 AND id = $2
        `, [subject, existing.id, this.#seal(subject, existing.id, payload), nextPoll, expiresAt]);
      } else {
        id = randomUUID();
        await client.query(`
          INSERT INTO calendar_rsvp_watches (subject_key, id, meeting_key, sealed_payload, next_poll_at, expires_at)
          VALUES ($1, $2, $3, $4, $5, $6)
        `, [subject, id, meetingKey, this.#seal(subject, id, payload), nextPoll, expiresAt]);
      }
      await client.query('COMMIT');
      return id ?? null;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Claims the organizer's due watches: their next poll moves a few minutes ahead, so a crash retries and nothing overlaps. */
  async claimDue(identity: Identity, now: Date, limit = 5): Promise<RsvpWatch[]> {
    const subject = this.#subject(identity);
    const { rows } = await this.pool.query<Row>(`
      UPDATE calendar_rsvp_watches SET next_poll_at = $2::timestamptz + make_interval(mins => $4), version = version + 1
      WHERE (subject_key, id) IN (
        SELECT subject_key, id FROM calendar_rsvp_watches
        WHERE subject_key = $1 AND state = 'active' AND next_poll_at <= $2 ORDER BY next_poll_at LIMIT $3 FOR UPDATE SKIP LOCKED)
      RETURNING id, sealed_payload, version, poll_step, failures, state
    `, [subject, now, limit, claimMinutes]);
    return rows.map((row) => this.#watch(subject, row));
  }

  async get(identity: Identity, id: string): Promise<RsvpWatch | null> {
    if (!z.uuid().safeParse(id).success) return null;
    const subject = this.#subject(identity);
    const { rows: [row] } = await this.pool.query<Row>(
      'SELECT id, sealed_payload, version, poll_step, failures, state FROM calendar_rsvp_watches WHERE subject_key = $1 AND id = $2', [subject, id]);
    return row ? this.#watch(subject, row) : null;
  }

  /** Writes the outcome of one poll. A stale version (another writer got there first) changes nothing. */
  async record(identity: Identity, watch: RsvpWatch, outcome: { payload: RsvpPayload; done: boolean; step: number; failures: number; nextAt: Date }): Promise<boolean> {
    const subject = this.#subject(identity);
    const { rowCount } = await this.pool.query(`
      UPDATE calendar_rsvp_watches SET sealed_payload = $4, state = $5, poll_step = $6, failures = $7, next_poll_at = $8,
        expires_at = $9, version = version + 1, updated_at = statement_timestamp()
      WHERE subject_key = $1 AND id = $2 AND version = $3
    `, [subject, watch.id, watch.version, this.#seal(subject, watch.id, payloadSchema.parse(outcome.payload)), outcome.done ? 'done' : 'active',
      Math.min(outcome.step, 20), Math.min(outcome.failures, 100), outcome.nextAt,
      new Date(Date.parse(outcome.payload.end) + graceMinutes * minute)]);
    return rowCount === 1;
  }

  async purge(now = new Date()): Promise<number> {
    const { rowCount } = await this.pool.query(
      `DELETE FROM calendar_rsvp_watches WHERE expires_at < $1::timestamptz - make_interval(days => $2)`, [now, retainAfterEndDays]);
    return rowCount ?? 0;
  }

  #watch(subject: string, row: Row): RsvpWatch {
    return { ...this.#open(subject, row), id: row.id, version: row.version, step: row.poll_step, failures: row.failures };
  }

  #open(subject: string, row: Row): RsvpPayload {
    const message = row.sealed_payload;
    const decipher = createDecipheriv('aes-256-gcm', this.#sealKey, message.subarray(0, 12))
      .setAAD(Buffer.from(JSON.stringify(['rsvp', subject, row.id])));
    decipher.setAuthTag(message.subarray(12, 28));
    return payloadSchema.parse(JSON.parse(Buffer.concat([decipher.update(message.subarray(28)), decipher.final()]).toString('utf8')));
  }

  #seal(subject: string, id: string, payload: RsvpPayload): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#sealKey, nonce).setAAD(Buffer.from(JSON.stringify(['rsvp', subject, id])));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
  }
}

const weekdayRu = ['воскресенье', 'понедельник', 'вторник', 'среду', 'четверг', 'пятницу', 'субботу'];
const weekdayKk = ['жексенбі', 'дүйсенбі', 'сейсенбі', 'сәрсенбі', 'бейсенбі', 'жұма', 'сенбі'];
const weekdayEn = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** "пятницу 15:00" in the event's own time zone. Dates further than a week away get the day of the month too. */
export function whenPhrase(startIso: string, timezone: string, language: BotLanguage, now = new Date()): string {
  const start = new Date(startIso);
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, weekday: 'short', day: '2-digit', month: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(start);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? '';
  const index = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(part('weekday'));
  const names = language === 'ru' ? weekdayRu : language === 'kk' ? weekdayKk : weekdayEn;
  const clock = `${part('hour')}:${part('minute')}`;
  const far = Math.abs(start.getTime() - now.getTime()) > 7 * 86_400_000;
  return `${names[index] ?? ''}${far ? ` ${part('day')}.${part('month')}` : ''} ${clock}`.trim();
}

const copy = {
  en: {
    accepted: (name: string, when: string) => `${name} accepted the invitation for ${when}`,
    tentative: (name: string, when: string) => `${name} replied “maybe” to the invitation for ${when}`,
    declined: (name: string, when: string) => `${name} declined the invitation for ${when}. Find another time?`,
    button: 'Find another time',
    help: (title: string) => `Let’s find another time for “${title}”.`,
    suggestions: 'Times that look free for everyone I can see (tap one to preview the move):',
    none: 'I could not find a free time in the next days. Pick a time yourself:',
    usage: 'Send the new local start',
    gone: 'This meeting is no longer tracked. Open it with the usual move command.',
  },
  ru: {
    accepted: (name: string, when: string) => `${name} принял(а) приглашение на ${when}`,
    tentative: (name: string, when: string) => `${name} ответил(а) «возможно» на приглашение на ${when}`,
    declined: (name: string, when: string) => `${name} отклонил(а) приглашение на ${when}. Подобрать другое время?`,
    button: 'Подобрать другое время',
    help: (title: string) => `Подберём другое время для «${title}».`,
    suggestions: 'Эти времена свободны у всех, чей календарь я вижу (нажми, чтобы увидеть перенос):',
    none: 'В ближайшие дни свободного времени не нашёл. Укажи время сам:',
    usage: 'Отправь новое местное время',
    gone: 'Эта встреча больше не отслеживается. Перенеси её обычной командой.',
  },
  kk: {
    accepted: (name: string, when: string) => `${name} ${when} шақыруын қабылдады`,
    tentative: (name: string, when: string) => `${name} ${when} шақыруына «мүмкін» деп жауап берді`,
    declined: (name: string, when: string) => `${name} ${when} шақыруынан бас тартты. Басқа уақыт таңдайық па?`,
    button: 'Басқа уақыт таңдау',
    help: (title: string) => `«${title}» үшін басқа уақыт таңдайық.`,
    suggestions: 'Көрінетін күнтізбелер бойынша бәріне бос уақыттар (басып, ауыстыруды қарап шық):',
    none: 'Таяу күндері бос уақыт таппадым. Уақытты өзің көрсет:',
    usage: 'Жаңа жергілікті уақытты жібер',
    gone: 'Бұл кездесу енді бақыланбайды. Әдеттегі ауыстыру пәрменін қолдан.',
  },
} satisfies Record<BotLanguage, unknown>;

export type RsvpChange = { email: string; name: string; status: Exclude<GoogleRsvpStatus, 'needsAction'> };

export function rsvpNotification(watch: RsvpPayload & { id: string }, change: RsvpChange, language: BotLanguage, now = new Date()): AgentReply {
  const when = whenPhrase(watch.start, watch.timezone, language, now);
  const text = copy[language][change.status](safeName(change.name, 'Guest'), when);
  return change.status === 'declined' ? { text, buttons: [{ text: copy[language].button, data: `rv:${watch.id}` }] } : { text };
}

export type RsvpPollOptions = {
  store: Pick<RsvpStore, 'claimDue' | 'record'>;
  identity: Identity;
  /** The organizer's current Google connection, or undefined when it is unavailable. */
  google: () => Promise<Pick<GoogleWorkspace, 'binding' | 'readEventRsvp'> | undefined>;
  language: BotLanguage;
  canSend: () => Promise<boolean>;
  send: (reply: AgentReply) => Promise<void>;
  now?: () => Date;
};

/**
 * One scheduler pass for one organizer. Returns how many notifications were sent.
 * Every attendee status is persisted only after its notification went out, so a repeated poll never repeats a message
 * and a failed send is retried at the next poll.
 */
export async function pollRsvps(options: RsvpPollOptions): Promise<number> {
  const now = (options.now ?? (() => new Date()))();
  let sent = 0;
  for (const watch of await options.store.claimDue(options.identity, now)) {
    const finish = (payload: RsvpPayload, done: boolean, changed: boolean, failed: boolean) => {
      const step = changed ? 0 : watch.step + 1;
      const failures = failed ? watch.failures + 1 : 0;
      return options.store.record(options.identity, watch, { payload, done, step, failures,
        nextAt: new Date(now.getTime() + nextPollDelayMs(step, Date.parse(payload.start), now.getTime(), failures)) });
    };
    if (Date.parse(watch.end) <= now.getTime()) { await finish(watch, true, false, false); continue; }
    let google;
    try { google = await options.google(); } catch { google = undefined; }
    if (!google?.readEventRsvp) { await finish(watch, false, false, true); continue; }
    if (google.binding !== watch.binding) { await finish(watch, true, false, false); continue; }
    let answer;
    try { answer = await google.readEventRsvp(watch.eventId); }
    catch (error) {
      if (!(error instanceof GoogleApiError)) throw error;
      await finish(watch, false, false, true);
      continue;
    }
    if (answer.state !== 'active') { await finish(watch, true, false, false); continue; }

    const payload: RsvpPayload = { ...watch, start: answer.start, end: answer.end, attendees: watch.attendees.map((person) => ({ ...person })) };
    const current = new Map(answer.attendees.map((person) => [person.email.toLowerCase(), person]));
    let changed = false;
    let failed = false;
    for (const person of payload.attendees) {
      const latest = current.get(person.email);
      if (!latest || latest.status === person.status) continue;
      changed = true;
      if (latest.status === 'needsAction') { person.status = 'needsAction'; continue; }
      if (!await options.canSend()) { failed = true; break; }
      try {
        await options.send(rsvpNotification({ ...payload, id: watch.id }, { email: person.email, status: latest.status,
          name: safeName(latest.name, person.label) }, options.language, now));
      } catch { failed = true; break; }
      person.status = latest.status;
      sent += 1;
    }
    await finish(payload, Date.parse(payload.end) <= now.getTime(), changed, failed);
  }
  return sent;
}

const rescheduleDecision = /^rv:([0-9a-f-]{36})$/iu;

export type RescheduleOptions = {
  store: Pick<RsvpStore, 'get'>;
  checkLease: () => Promise<void>;
  isActive: () => Promise<boolean>;
  language: () => Promise<BotLanguage>;
  /** Optional: free slots for the people who have not declined, already filtered by the organizer's memory rules. */
  suggest?: (watch: RsvpWatch) => Promise<Array<{ date: string; time: string }>>;
};

/** The "find another time" button: shows free times and the existing move command for that meeting. */
export async function rsvpRescheduleCommand(event: ChannelEvent, options: RescheduleOptions): Promise<AgentReply | null> {
  if (event.provider !== 'telegram' || event.provenance !== 'direct' || event.chatId !== event.senderId
    || !/^[1-9]\d{0,19}$/u.test(event.senderId) || event.input.kind !== 'decision') return null;
  const match = rescheduleDecision.exec(event.input.data);
  if (!match) return null;
  await options.checkLease();
  const language = await options.language();
  if (!await options.isActive()) return null;
  const watch = await options.store.get({ accountId: event.accountId, senderId: event.senderId }, match[1]!.toLowerCase());
  const messages = copy[language];
  if (!watch) return { text: messages.gone };
  const name = watch.kind === 'group' ? 'meet_group_move' : 'meet_move';
  const command = `/${name}`;
  const slots = await options.suggest?.(watch).catch(() => []) ?? [];
  const lines = [messages.help(watch.title)];
  if (slots.length) {
    lines.push(messages.suggestions, ...slots.map(({ date, time }) => `${command} ${watch.meetingId} ${date} ${time}`));
  } else {
    lines.push(messages.none, tap(name, watch.meetingId));
  }
  return { text: lines.join('\n') };
}
