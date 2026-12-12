import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import type { Entry, PlannerInput, Workspace } from './agent-contracts.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const REMINDER_GRACE = 5 * MINUTE;
const BRIEFING_GRACE = 30 * MINUTE;

type Schedule = { timezone: string; reminderMinutes: number | null; briefingTime: string | null; language?: PlannerInput['replyLanguage'] };
type ReminderCopy = {
  today: string;
  empty: string;
  more: string;
  allDay: string;
  untitled: string;
  meetingAt: (time: string, title: string) => string;
};
const reminderCopy: Record<NonNullable<Schedule['language']>, ReminderCopy> = {
  en: {
    today: 'Good morning! Here are today’s meetings:', empty: 'Good morning! You have no meetings today.',
    more: 'More meetings in Notion.', allDay: 'All day', untitled: 'Untitled meeting',
    meetingAt: (time, title) => `Reminder: “${title}” starts at ${time}.`,
  },
  ru: {
    today: 'Доброе утро! Вот ваши встречи на сегодня:', empty: 'Доброе утро! На сегодня у вас нет встреч.',
    more: 'Остальные встречи — в Notion.', allDay: 'Весь день', untitled: 'Встреча без названия',
    meetingAt: (time, title) => `Напоминаю: в ${time} встреча «${title}».`,
  },
  kk: {
    today: 'Қайырлы таң! Бүгінгі кездесулеріңіз:', empty: 'Қайырлы таң! Бүгін жоспарланған кездесу жоқ.',
    more: 'Қалған кездесулер Notion жүйесінде.', allDay: 'Күні бойы', untitled: 'Атаусыз кездесу',
    meetingAt: (time, title) => `Еске саламын: сағат ${time} — «${title}» кездесуі.`,
  },
};
type Reminder = {
  kind: 'briefing' | 'meeting';
  occurrence: string;
  expiresAt: number;
  message: string;
  meetingId?: string;
};

export function localClock(timezone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, calendar: 'iso8601', numberingSystem: 'latn', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
}

export function localMinute(clock: Intl.DateTimeFormat, time: number): string {
  const parts = Object.fromEntries(clock.formatToParts(time).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

function localMinuteCandidates(clock: Intl.DateTimeFormat, local: string) {
  const target = Date.parse(`${local}:00Z`);
  return [-DAY, 0, DAY].map((delta) => {
    const sample = target + delta;
    const offset = Date.parse(`${localMinute(clock, sample)}:00Z`) - sample;
    const instant = target - offset;
    return { instant, local: localMinute(clock, instant) };
  });
}

export function unambiguousLocalMinute(clock: Intl.DateTimeFormat, local: string): number | null {
  if (!Number.isFinite(Date.parse(`${local}:00Z`))) return null;
  const matches = new Set(localMinuteCandidates(clock, local).filter((candidate) => candidate.local === local)
    .map(({ instant }) => instant));
  return matches.size === 1 ? matches.values().next().value! : null;
}

function instantForLocalMinute(clock: Intl.DateTimeFormat, local: string): number {
  // For repeated times use the first instant. For a missing time roll forward by the size of the gap.
  const ordered = localMinuteCandidates(clock, local).filter((candidate) => candidate.local >= local).sort((a, b) => {
    if (a.local !== b.local) return a.local < b.local ? -1 : 1;
    return a.instant - b.instant;
  });
  const first = ordered[0];
  if (!first) throw new Error('Could not resolve reminder time');
  return first.instant;
}

function sameDay(when: string, day: string, clock: Intl.DateTimeFormat): boolean {
  return when.includes('T') ? localMinute(clock, Date.parse(when)).startsWith(day) : when === day;
}

function meetingTitle(entry: Entry, untitled: string): string {
  return entry.title.replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 160) || untitled;
}

function briefingFor(schedule: Schedule, clock: Intl.DateTimeFormat, now: number) {
  if (schedule.briefingTime === null) return null;
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(schedule.briefingTime)) throw new Error('Invalid briefing time');
  const day = localMinute(clock, now).slice(0, 10);
  const scheduled = instantForLocalMinute(clock, `${day}T${schedule.briefingTime}`);
  if (now < scheduled || now >= scheduled + BRIEFING_GRACE) return null;
  const followingDay = new Date(Date.parse(`${day}T00:00:00Z`) + DAY).toISOString().slice(0, 10);
  const start = instantForLocalMinute(clock, `${day}T00:00`);
  const end = instantForLocalMinute(clock, `${followingDay}T00:00`);
  const expiresAt = Math.min(scheduled + BRIEFING_GRACE, end);
  return { day, start, end, expiresAt };
}

function leadTime(minutes: number | null): number | null {
  if (minutes === null) return null;
  if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error('Invalid meeting reminder offset');
  return minutes * MINUTE;
}

export function computeReminders(options: Schedule & { now: Date; entries: Entry[] }): Reminder[] {
  if (options.reminderMinutes === null && options.briefingTime === null) return [];
  const now = options.now.getTime();
  const clock = localClock(options.timezone);
  const lead = leadTime(options.reminderMinutes);
  const briefing = briefingFor(options, clock, now);
  const copy = reminderCopy[options.language ?? 'en'];
  const entries = options.entries.filter((entry) => entry.kind === 'meeting' && entry.status === 'open'
    && entry.scheduledAt && Number.isFinite(Date.parse(entry.scheduledAt)));
  const output: Reminder[] = [];

  if (briefing) {
    const meetings = entries.filter((entry) => entry.scheduledAt && sameDay(entry.scheduledAt, briefing.day, clock))
      .map((entry) => {
        const when = entry.scheduledAt as string;
        return { entry, time: when.includes('T') ? localMinute(clock, Date.parse(when)).slice(11) : null };
      })
      .sort((left, right) => (left.time ?? '24:00').localeCompare(right.time ?? '24:00'));
    const lines = meetings.slice(0, 8).map(({ entry, time }) => `${time ?? copy.allDay} · ${meetingTitle(entry, copy.untitled)}`);
    if (meetings.length > 8) lines.push(copy.more);
    output.push({
      kind: 'briefing', occurrence: briefing.day, expiresAt: briefing.expiresAt,
      message: lines.length ? `${copy.today}\n${lines.join('\n')}` : copy.empty,
    });
  }

  if (lead === null) return output;
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!entry.scheduledAt?.includes('T')) continue;
    const startsAt = Date.parse(entry.scheduledAt);
    const triggerAt = startsAt - lead;
    const expiresAt = Math.min(triggerAt + REMINDER_GRACE, startsAt);
    const occurrence = JSON.stringify([entry.id, startsAt]);
    if (now < triggerAt || now >= expiresAt || seen.has(occurrence)) continue;
    seen.add(occurrence);
    output.push({
      kind: 'meeting', occurrence, expiresAt, meetingId: entry.id,
      message: copy.meetingAt(localMinute(clock, startsAt).slice(11), meetingTitle(entry, copy.untitled)),
    });
  }
  return output;
}

function deliveryKey(identity: string, reminder: Reminder): string {
  return createHash('sha256').update(JSON.stringify(['brAIn reminder v1', identity, reminder.kind, reminder.occurrence])).digest('hex');
}

async function claim(pool: Pool, key: string, reminder: Reminder, now: Date, subjectKey?: string): Promise<boolean> {
  const result = await pool.query(`
    INSERT INTO reminder_deliveries (delivery_key, kind, state, attempts, updated_at, expires_at, subject_key)
    SELECT $1, $2, 'claimed', 1, $3::timestamptz, $4::timestamptz, $5
    WHERE $3::timestamptz < $4::timestamptz
    ON CONFLICT (delivery_key) DO UPDATE
      SET state = 'claimed', attempts = reminder_deliveries.attempts + 1,
          updated_at = EXCLUDED.updated_at, next_attempt_at = NULL, subject_key = EXCLUDED.subject_key
      WHERE reminder_deliveries.state = 'rate_limited'
        AND reminder_deliveries.next_attempt_at <= EXCLUDED.updated_at
        AND reminder_deliveries.expires_at > EXCLUDED.updated_at
        AND reminder_deliveries.attempts < 3
    RETURNING delivery_key
  `, [key, reminder.kind, now, new Date(reminder.expiresAt), subjectKey ?? null]);
  return result.rowCount === 1;
}

async function recordDelivery(pool: Pool, key: string, now: Date, state: 'sent' | 'unknown' | 'failed' | 'rate_limited', retry: Date | null = null): Promise<void> {
  await pool.query(`
    UPDATE reminder_deliveries SET state = $2, updated_at = $3, next_attempt_at = $4
    WHERE delivery_key = $1 AND state = 'claimed'
  `, [key, state, now, retry]);
}

export function rateLimitDelay(error: unknown): number | null {
  if (!error || typeof error !== 'object' || !('status' in error) || error.status !== 429) return null;
  const retry = 'retryAfterSeconds' in error ? error.retryAfterSeconds : undefined;
  return typeof retry === 'number' && Number.isSafeInteger(retry) && retry > 0 ? retry * 1000 : 30_000;
}

export async function runReminders(options: Schedule & {
  pool: Pool;
  workspace: Workspace;
  now?: Date;
  identity: string;
  subjectKey?: string;
  send: (message: string) => Promise<void>;
}): Promise<void> {
  if (options.briefingTime === null && options.reminderMinutes === null) return;
  if (!options.identity) throw new Error('Missing reminder account identity');
  const getNow = () => options.now ?? new Date();
  const discoveryTime = getNow();
  const now = discoveryTime.getTime();
  const clock = localClock(options.timezone);
  const lead = leadTime(options.reminderMinutes);
  const briefing = briefingFor(options, clock, now);
  const entries: Entry[] = [];
  if (briefing) {
    entries.push(...await options.workspace.query({
      query: 'agenda', start: new Date(briefing.start).toISOString(), end: new Date(briefing.end).toISOString(),
    }));
  }
  if (lead !== null) {
    const meetingWindow = await options.workspace.query({
      query: 'agenda', start: new Date(Math.max(now, now + lead - REMINDER_GRACE)).toISOString(),
      end: new Date(now + lead + 1).toISOString(),
    });
    const keys = new Set(entries.map((entry) => entry.id));
    entries.push(...meetingWindow.filter((entry) => !keys.has(entry.id)));
  }

  for (const candidate of computeReminders({ ...options, now: discoveryTime, entries })) {
    let reminder = candidate;
    if (candidate.meetingId) {
      const entry = await options.workspace.get('meeting', candidate.meetingId);
      if (!entry) continue;
      const current = computeReminders({ ...options, briefingTime: null, now: getNow(), entries: [entry] })
        .find((item) => item.occurrence === candidate.occurrence);
      if (!current) continue;
      reminder = current;
    }
    const key = deliveryKey(options.identity, reminder);
    if (!await claim(options.pool, key, reminder, getNow(), options.subjectKey)) continue;
    try {
      await options.send(reminder.message);
    } catch (error) {
      const delay = rateLimitDelay(error);
      const currentTime = getNow();
      if (delay === null) {
        await recordDelivery(options.pool, key, currentTime, 'unknown');
        continue;
      }
      const retryAt = currentTime.getTime() + delay;
      if (retryAt >= reminder.expiresAt) {
        await recordDelivery(options.pool, key, currentTime, 'failed');
      } else {
        await recordDelivery(options.pool, key, currentTime, 'rate_limited', new Date(retryAt));
      }
      return;
    }
    await recordDelivery(options.pool, key, getNow(), 'sent');
  }
}

export async function purgeReminders(pool: Pool, now = new Date()): Promise<void> {
  await pool.query("DELETE FROM reminder_deliveries WHERE expires_at <= $1::timestamptz - interval '7 days'", [now]);
}
