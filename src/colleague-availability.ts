import { z } from 'zod';
import { GoogleApiError, type GoogleBusyInterval, type GoogleWorkspace } from './google-api.js';
import { meetingAvailability } from './meeting-coordination.js';
import { localClock, localMinute } from './reminders.js';
import { labelFromEmail } from './rsvp-tracking.js';
import type { BotLanguage } from './telegram-profiles.js';
import type { SchedulingPreferences } from './user-memory-rules.js';

/**
 * Other people's free time through Google FreeBusy. Busy intervals live only in memory for the duration of one
 * proposal. A person whose free/busy cannot be read (other domain, private calendar, notFound) is "unknown", never
 * "free": they stay on the link/vote flow.
 */

export const maxColleagues = 5;
const emailSchema = z.email().max(254);
const dayMs = 86_400_000;

export type Colleague = { email: string; label: string };
export type ColleagueLookup =
  | { kind: 'ok'; checked: Colleague[]; unknown: Colleague[]; busy: GoogleBusyInterval[] }
  /** The connection was made before the free/busy permission existed: ask the person to reconnect. */
  | { kind: 'scope' }
  | { kind: 'unavailable' }
  | { kind: 'limited' };

/** Pulls e-mail addresses out of a request tail ("Sync aidar@x.com, dinara@y.com") and returns the text without them. */
export function extractColleagueEmails(text: string): { text: string; emails: string[]; tooMany: boolean } {
  const emails: string[] = [];
  const kept: string[] = [];
  for (const token of text.split(/\s+/u)) {
    const bare = token.replace(/^[<(\[“"«,;]+|[>)\].,;”"»]+$/gu, '');
    if (bare.includes('@') && emailSchema.safeParse(bare).success) {
      const email = bare.toLowerCase();
      if (!emails.includes(email)) emails.push(email);
    } else if (!/^[,;+]$/u.test(token)) kept.push(token);
  }
  return { text: kept.join(' ').trim(), emails: emails.slice(0, maxColleagues), tooMany: emails.length > maxColleagues };
}

/** At most `limit` FreeBusy lookups per organizer in a sliding window. In memory: one scheduler or worker process. */
export class FreeBusyLimiter {
  readonly #calls = new Map<string, number[]>();
  constructor(private readonly limit = 10, private readonly windowMs = 10 * 60_000) {}

  allow(subject: string, now = Date.now()): boolean {
    const recent = (this.#calls.get(subject) ?? []).filter((time) => now - time < this.windowMs);
    if (recent.length >= this.limit) { this.#calls.set(subject, recent); return false; }
    recent.push(now);
    this.#calls.set(subject, recent);
    if (this.#calls.size > 5000) for (const [key, times] of this.#calls) if (!times.some((time) => now - time < this.windowMs)) this.#calls.delete(key);
    return true;
  }
}
export const sharedFreeBusyLimiter = new FreeBusyLimiter();

type FreeBusyGoogle = Pick<GoogleWorkspace, 'queryFreeBusy' | 'hasScope'>;

export async function lookupColleagues(google: FreeBusyGoogle | undefined, emails: readonly string[],
  range: { start: string; end: string }, limiter?: { allow(): boolean }): Promise<ColleagueLookup> {
  if (!emails.length) return { kind: 'ok', checked: [], unknown: [], busy: [] };
  if (!google?.queryFreeBusy) return { kind: 'unavailable' };
  if (limiter && !limiter.allow()) return { kind: 'limited' };
  try {
    const answers = await google.queryFreeBusy(emails, range.start, range.end);
    const checked: Colleague[] = [];
    const unknown: Colleague[] = [];
    const busy: GoogleBusyInterval[] = [];
    for (const email of emails) {
      const person = { email, label: labelFromEmail(email) };
      const entry = answers.get(email.toLowerCase());
      if (entry?.kind === 'busy') { checked.push(person); busy.push(...entry.busy); }
      else unknown.push(person);
    }
    return { kind: 'ok', checked, unknown, busy };
  } catch (error) {
    if (error instanceof GoogleApiError) return error.reason === 'scope' ? { kind: 'scope' } : { kind: 'unavailable' };
    throw error;
  }
}

const names = (people: readonly Colleague[]) => people.map(({ label }) => label).join(', ');

/** The reply line that says who was checked in Google and who still has to answer through the link. */
export function colleagueSummary(language: BotLanguage, lookup: ColleagueLookup, linkOnly: number): string {
  const summary = {
    en: {
      checked: (who: string) => `I checked ${who} in Google.`, unknown: (who: string) => `${who}: their calendar is not shared with me, so they answer through the link.`,
      anonymous: (count: number) => `${count} more answer through the link.`,
      scope: 'To see colleagues’ free time automatically, reconnect Google with /google_reconnect: brAIn now asks for a read-only “availability” permission (free/busy only, no event details). Until then everyone answers through the link.',
      unavailable: 'I could not read colleagues’ free time in Google right now, so everyone answers through the link.',
      limited: 'Too many Google availability lookups in a short time; everyone answers through the link this time.',
    },
    ru: {
      checked: (who: string) => `Свободное время (${who}) я посмотрел в Google.`, unknown: (who: string) => `${who}: календарь мне недоступен, отправлю ссылку.`,
      anonymous: (count: number) => `Ещё ${count} ответят по ссылке.`,
      scope: 'Чтобы видеть свободное время коллег автоматически, переподключи Google через /google_reconnect: brAIn теперь просит право «видеть занятость» (только занят/свободен, без названий событий). Пока что все отвечают по ссылке.',
      unavailable: 'Сейчас не удалось прочитать свободное время коллег в Google, поэтому все отвечают по ссылке.',
      limited: 'Слишком много проверок занятости за короткое время; в этот раз все отвечают по ссылке.',
    },
    kk: {
      checked: (who: string) => `Бос уақытты (${who}) Google-да қарадым.`, unknown: (who: string) => `${who}: күнтізбесі маған қолжетімсіз, сілтеме жіберемін.`,
      anonymous: (count: number) => `Тағы ${count} адам сілтеме арқылы жауап береді.`,
      scope: 'Әріптестердің бос уақытын автоматты көру үшін Google-ды /google_reconnect арқылы қайта қос: brAIn енді «бос/бос емес» оқу рұқсатын сұрайды (оқиға мәліметтерінсіз). Әзірге бәрі сілтеме арқылы жауап береді.',
      unavailable: 'Қазір әріптестердің бос уақытын Google-дан оқи алмадым, сондықтан бәрі сілтеме арқылы жауап береді.',
      limited: 'Қысқа уақытта тым көп тексеру болды; бұл жолы бәрі сілтеме арқылы жауап береді.',
    },
  }[language];
  if (lookup.kind !== 'ok') return summary[lookup.kind];
  const lines: string[] = [];
  if (lookup.checked.length) lines.push(summary.checked(names(lookup.checked)));
  if (lookup.unknown.length) lines.push(summary.unknown(names(lookup.unknown)));
  const anonymous = linkOnly - lookup.unknown.length;
  if (anonymous > 0) lines.push(summary.anonymous(anonymous));
  return lines.join(' ');
}

type Window = NonNullable<ReturnType<typeof meetingAvailability>>;

/** Slots free for the organizer and every checked colleague, honouring the organizer's remembered limits. */
export function commonSlots(window: Window, ownBusy: readonly GoogleBusyInterval[], lookup: ColleagueLookup, now: Date,
  preferences?: SchedulingPreferences) {
  const colleagueBusy = lookup.kind === 'ok' ? lookup.busy : [];
  return window.slots([...ownBusy, ...colleagueBusy], now, preferences);
}

/** First free start per day over the next days, for the "find another time" button. */
export async function rescheduleSuggestions(input: {
  google: Pick<GoogleWorkspace, 'readPrimaryBusy' | 'queryFreeBusy' | 'hasScope'> | undefined;
  emails: readonly string[];
  timezone: string;
  durationMinutes: number;
  now: Date;
  preferences?: SchedulingPreferences;
  limiter?: { allow(): boolean };
  days?: number;
}): Promise<Array<{ date: string; time: string; start: string; end: string }>> {
  const { google, timezone, now } = input;
  if (!google?.readPrimaryBusy) return [];
  const clock = localClock(timezone);
  const today = localMinute(clock, now.getTime()).slice(0, 10);
  const from = input.preferences?.earliestMinute ?? 9 * 60;
  const to = Math.min(input.preferences?.latestMinute ?? 18 * 60, 24 * 60 - 1);
  const hhmm = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  const days = Math.min(input.days ?? 6, 6);
  const dates = Array.from({ length: days + 1 }, (_value, offset) => new Date(Date.parse(today) + offset * dayMs).toISOString().slice(0, 10));
  const windows = dates.map((day) => ({ day, window: meetingAvailability(`${day} ${hhmm(from)}-${hhmm(to)} ${input.durationMinutes}`, 'free', timezone, now) }))
    .filter((entry): entry is { day: string; window: Window } => entry.window !== null);
  if (!windows.length) return [];
  const range = { start: windows[0]!.window.checkedWindow.start, end: windows.at(-1)!.window.checkedWindow.end };
  const own = await google.readPrimaryBusy(range.start, range.end);
  const others = await lookupColleagues(google, input.emails, range, input.limiter);
  const found: Array<{ date: string; time: string; start: string; end: string }> = [];
  for (const { day, window } of windows) {
    const slot = commonSlots(window, own, others, now, input.preferences)[0];
    if (!slot) continue;
    found.push({ date: day, time: localMinute(clock, Date.parse(slot.start)).slice(11, 16), start: slot.start, end: slot.end });
    if (found.length === 3) break;
  }
  return found;
}
