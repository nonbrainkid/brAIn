import { z } from 'zod';

/**
 * The deterministic half of the smart study planner (docs/SMART_PLANNER.md): the planning model decides WHAT to study
 * (study units), this module decides WHEN. It is pure: no I/O and no clock. The caller passes `now`, the busy intervals
 * (existing calendar events) and the student's preferences, and gets the same blocks for the same input every time.
 *
 * Rules, in order of strength:
 * - Nothing is placed before `now` + 30 minutes (rounded up to a 15-minute boundary), after its unit's deadline, on a day
 *   off, or outside the waking hours of its local day. Block starts sit on the 15-minute grid.
 * - A block keeps `breakMinutes` away from every busy interval and every other block.
 * - A local day holds at most `maxMinutesPerDay` of study and at most `maxBlocksPerCoursePerDay` blocks of one course.
 * - Units longer than `blockMinutes` are split into near-equal chunks. No chunk is shorter than 30 minutes unless its unit
 *   is; to honour that, a chunk may exceed a `blockMinutes` below 60 (by under 30 minutes). A chunk that fits nowhere is
 *   halved (never below 30 minutes) and retried, so fragmented days are still used.
 * - Review units are placed first, into the 48 hours before their deadline; if that is full, on the latest day before it.
 *   Other work follows ordered by deadline, then priority (5 first), then learn before practice, then input order. Each
 *   chunk goes to the earliest feasible slot, trying days without that course first, then days below the course cap.
 * - Work that does not fit is reported in `unplaced` with the minutes missing, never dropped silently.
 *
 * Times are computed in the preferences' IANA timezone with Intl, so DST changes are respected. A waking-hours boundary
 * that falls into a DST gap moves to the end of the gap. Output instants are ISO 8601 strings with the local offset.
 */

export const studyUnitKinds = ['learn', 'practice', 'review'] as const;
export type StudyUnitKind = typeof studyUnitKinds[number];
export const unplacedReasons = ['deadline-passed', 'no-time-before-deadline', 'no-time-in-horizon'] as const;
export type UnplacedReason = typeof unplacedReasons[number];

/** Minimum lead time before the first block, and the grid every block start is aligned to. */
export const studyLeadMinutes = 30;
export const studySlotMinutes = 15;
/** Review units go into this many hours before their deadline when there is room. */
export const studyReviewWindowHours = 48;
/** The scheduler never looks further ahead than this, whatever the deadlines say. */
export const studyMaxHorizonDays = 180;
const minChunkMinutes = 30;
const minute = 60_000;
const dayMs = 24 * 60 * minute;

const clockTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);

function clockMinutes(value: string): number {
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
}

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const timeZoneSchema = z.string().min(1).max(64).refine(isTimeZone, 'Unknown IANA timezone');

/** Defaults of every preference except the timezone, which always comes from the user's profile. */
export const defaultStudySettings = Object.freeze({
  dayStart: '09:00', dayEnd: '22:00', maxMinutesPerDay: 240, daysOff: Object.freeze([] as number[]), blockMinutes: 90,
  breakMinutes: 15, maxBlocksPerCoursePerDay: 2,
});

const settingsShape = {
  /** Waking hours as local 24-hour HH:MM. dayEnd must be at least 30 minutes after dayStart (no overnight windows). */
  dayStart: clockTime.default(defaultStudySettings.dayStart),
  dayEnd: clockTime.default(defaultStudySettings.dayEnd),
  maxMinutesPerDay: z.number().int().min(30).max(960).default(defaultStudySettings.maxMinutesPerDay),
  /** ISO weekdays: 1 = Monday … 7 = Sunday. At least one day must stay free for study. */
  daysOff: z.array(z.number().int().min(1).max(7)).max(7).default([]),
  blockMinutes: z.number().int().min(30).max(120).multipleOf(5).default(defaultStudySettings.blockMinutes),
  breakMinutes: z.number().int().min(0).max(60).default(defaultStudySettings.breakMinutes),
  maxBlocksPerCoursePerDay: z.number().int().min(1).max(6).default(defaultStudySettings.maxBlocksPerCoursePerDay),
};

type SettingsShape = { dayStart: string; dayEnd: string; daysOff: number[] };
const wakingHours = (value: SettingsShape) => clockMinutes(value.dayEnd) - clockMinutes(value.dayStart) >= 30;
const someStudyDay = (value: SettingsShape) => new Set(value.daysOff).size < 7;
const sortedDaysOff = <T extends SettingsShape>(value: T): T => ({ ...value, daysOff: [...new Set(value.daysOff)].sort((a, b) => a - b) });
const wakingHoursMessage = 'Waking hours must span at least 30 minutes on one day';
const studyDayMessage = 'At least one weekday must allow study';

/** Stored per-owner settings (study_preferences.settings): the scheduler preferences without the timezone. */
export const studySettingsSchema = z.strictObject(settingsShape)
  .refine(wakingHours, wakingHoursMessage).refine(someStudyDay, studyDayMessage).transform(sortedDaysOff);
export type StudySettings = z.output<typeof studySettingsSchema>;
export type StudySettingsInput = z.input<typeof studySettingsSchema>;

export const studyPreferencesSchema = z.strictObject({ timezone: timeZoneSchema, ...settingsShape })
  .refine(wakingHours, wakingHoursMessage).refine(someStudyDay, studyDayMessage).transform(sortedDaysOff);
export type StudyPreferences = z.output<typeof studyPreferencesSchema>;
export type StudyPreferencesInput = z.input<typeof studyPreferencesSchema>;

const instant = z.iso.datetime({ offset: true });

export const studyUnitSchema = z.strictObject({
  id: z.string().min(1).max(100),
  courseId: z.string().min(1).max(100),
  courseTitle: z.string().trim().min(1).max(200),
  topic: z.string().trim().min(1).max(200),
  kind: z.enum(studyUnitKinds),
  minutes: z.number().int().min(15).max(240),
  /** Local calendar date (YYYY-MM-DD, in the preferences' timezone) before which the unit must not start. */
  earliest: z.iso.date().optional(),
  /** Every block of the unit ends at or before this instant, for example the exam start. */
  deadline: instant,
  priority: z.number().int().min(1).max(5),
});
export type StudyUnit = z.output<typeof studyUnitSchema>;

/** A half-open busy interval [start, end), for example a calendar event or a free/busy period. */
export const busyIntervalSchema = z.object({ start: instant, end: instant })
  .refine((value) => Date.parse(value.end) >= Date.parse(value.start), 'A busy interval cannot end before it starts');
export type BusyInterval = z.output<typeof busyIntervalSchema>;

export const studyScheduleInputSchema = z.strictObject({
  units: z.array(studyUnitSchema).max(300)
    .refine((units) => new Set(units.map((unit) => unit.id)).size === units.length, 'Study unit ids must be unique'),
  busy: z.array(busyIntervalSchema).max(5000),
  prefs: studyPreferencesSchema,
  now: instant,
  /** Optional end of the planning window. Defaults to the latest deadline; never more than 180 days after `now`. */
  horizonEnd: instant.optional(),
});
export type StudyScheduleInput = z.input<typeof studyScheduleInputSchema>;

export interface StudyBlock {
  unitId: string;
  courseId: string;
  courseTitle: string;
  topic: string;
  kind: StudyUnitKind;
  /** ISO 8601 with the local offset of the preferences' timezone, for example 2026-12-14T09:30:00+05:00. */
  start: string;
  end: string;
  minutes: number;
}

export interface UnplacedStudyUnit {
  unitId: string;
  courseId: string;
  courseTitle: string;
  topic: string;
  kind: StudyUnitKind;
  /** Requested minutes that got no block. Placed minutes plus minutesShort equal the unit's minutes. */
  minutesShort: number;
  reason: UnplacedReason;
}

export interface CourseMinutes {
  courseTitle: string;
  requested: number;
  planned: number;
}

export interface StudySchedule {
  blocks: StudyBlock[];
  unplaced: UnplacedStudyUnit[];
  /** Keyed by courseId, in order of first appearance in the input units. */
  minutesByCourse: Record<string, CourseMinutes>;
  /** The resolved preferences (with defaults), for the preview. */
  prefs: StudyPreferences;
  /** The earliest allowed block start and the end of the planning window, ISO with the local offset. */
  firstStart: string;
  horizonEnd: string;
}

export interface StudyDayCapacity {
  /** Local date YYYY-MM-DD and ISO weekday (1 = Monday … 7 = Sunday). */
  date: string;
  weekday: number;
  dayOff: boolean;
  /** Free study minutes within waking hours, after busy time and breaks, capped by maxMinutesPerDay. */
  freeMinutes: number;
}

export class StudyScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StudyScheduleError';
  }
}

// ---------- timezone arithmetic ----------

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string): Intl.DateTimeFormat {
  let result = formatters.get(zone);
  if (!result) {
    result = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric',
      day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    formatters.set(zone, result);
  }
  return result;
}

/** The local wall clock of a whole-second instant, as the epoch milliseconds of the same calendar fields read as UTC. */
function wallClock(at: number, zone: string): number {
  const fields: Partial<Record<Intl.DateTimeFormatPartTypes, number>> = {};
  for (const part of formatter(zone).formatToParts(at)) if (part.type !== 'literal') fields[part.type] = Number(part.value);
  return Date.UTC(fields.year!, fields.month! - 1, fields.day!, fields.hour!, fields.minute!, fields.second!);
}

function offsetAt(at: number, zone: string): number {
  const second = at - (((at % 1000) + 1000) % 1000);
  return wallClock(second, zone) - second;
}

/** The earliest instant whose local wall clock reaches `wall`. A wall time inside a DST gap resolves to the gap's end. */
function instantAt(wall: number, zone: string): number {
  const candidates = [...new Set([wall - offsetAt(wall - dayMs, zone), wall - offsetAt(wall, zone), wall - offsetAt(wall + dayMs, zone)])];
  const exact = candidates.filter((at) => wallClock(at, zone) === wall);
  if (exact.length) return Math.min(...exact);
  let low = Math.min(...candidates);
  let high = Math.max(...candidates);
  while (high - low > minute) {
    const middle = low + Math.floor((high - low) / minute / 2) * minute;
    if (wallClock(middle, zone) >= wall) high = middle; else low = middle;
  }
  return high;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** ISO 8601 with the zone's local offset at that instant, to the second. */
export function formatLocalInstant(at: number, zone: string): string {
  const offset = offsetAt(at, zone);
  const local = new Date(at - (((at % 1000) + 1000) % 1000) + offset).toISOString().slice(0, 19);
  const minutes = Math.round(offset / minute);
  const size = Math.abs(minutes);
  return `${local}${minutes < 0 ? '-' : '+'}${pad(Math.floor(size / 60))}:${pad(size % 60)}`;
}

/** The local calendar date (YYYY-MM-DD) of an instant. */
export function localDate(at: number, zone: string): string {
  return new Date(wallClock(at - (((at % 1000) + 1000) % 1000), zone)).toISOString().slice(0, 10);
}

// ---------- intervals ----------

type Interval = { start: number; end: number };
const slot = studySlotMinutes * minute;
const alignUp = (at: number) => Math.ceil(at / slot) * slot;

/** Busy intervals and placed blocks: disjoint, sorted by start (and therefore by end). */
class Obstacles {
  readonly #items: Interval[] = [];

  constructor(busy: readonly Interval[]) {
    for (const item of [...busy].sort((a, b) => a.start - b.start || a.end - b.end)) {
      if (item.end <= item.start) continue;
      const last = this.#items.at(-1);
      if (last && item.start <= last.end) last.end = Math.max(last.end, item.end);
      else this.#items.push({ ...item });
    }
  }

  /** Index of the first item whose end plus `gap` is after `at`. */
  #firstAfter(at: number, gap: number): number {
    let low = 0;
    let high = this.#items.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.#items[middle]!.end + gap > at) high = middle; else low = middle + 1;
    }
    return low;
  }

  /** The earliest aligned start in [low, high − length] that keeps `gap` from every item, or null. */
  earliest(low: number, high: number, length: number, gap: number): number | null {
    let start = alignUp(low);
    let index = this.#firstAfter(start, gap);
    while (start + length <= high) {
      const next = this.#items[index];
      if (!next || next.start - gap >= start + length) return start;
      start = Math.max(start, alignUp(next.end + gap));
      index++;
    }
    return null;
  }

  /** Free minutes in [low, high) in aligned gaps of at least `shortest`, keeping `gap` from every item. */
  free(low: number, high: number, gap: number, shortest: number): number {
    let cursor = alignUp(low);
    let total = 0;
    for (let index = this.#firstAfter(cursor, gap); index < this.#items.length && cursor < high; index++) {
      const item = this.#items[index]!;
      const until = Math.min(high, item.start - gap);
      if (until - cursor >= shortest) total += until - cursor;
      cursor = Math.max(cursor, alignUp(item.end + gap));
    }
    if (high - cursor >= shortest) total += high - cursor;
    return total;
  }

  add(item: Interval): void {
    let low = 0;
    let high = this.#items.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.#items[middle]!.start < item.start) low = middle + 1; else high = middle;
    }
    this.#items.splice(low, 0, item);
  }
}

// ---------- days ----------

interface Day {
  date: string;
  weekday: number;
  off: boolean;
  start: number;
  end: number;
  used: number;
  courses: Map<string, number>;
}

function studyDays(prefs: StudyPreferences, from: number, until: number): Day[] {
  const days: Day[] = [];
  if (until <= from) return days;
  const dayStart = clockMinutes(prefs.dayStart) * minute;
  const dayEnd = clockMinutes(prefs.dayEnd) * minute;
  const firstWall = wallClock(from - (((from % 1000) + 1000) % 1000), prefs.timezone);
  for (let date = firstWall - (firstWall % dayMs); days.length <= studyMaxHorizonDays + 2; date += dayMs) {
    const start = instantAt(date + dayStart, prefs.timezone);
    if (start >= until) break;
    const end = instantAt(date + dayEnd, prefs.timezone);
    const weekday = ((new Date(date).getUTCDay() + 6) % 7) + 1;
    days.push({ date: new Date(date).toISOString().slice(0, 10), weekday, off: prefs.daysOff.includes(weekday), start, end,
      used: 0, courses: new Map() });
  }
  return days;
}

/**
 * Splits a unit into near-equal chunks of at most `blockMinutes` (multiples of 5 minutes when the total is). No chunk is
 * shorter than 30 minutes unless the total is; a `blockMinutes` below 60 may then be exceeded by less than 30 minutes.
 */
export function splitStudyMinutes(total: number, blockMinutes: number): number[] {
  if (total <= blockMinutes || total < 2 * minChunkMinutes) return [total];
  let count = Math.ceil(total / blockMinutes);
  if (total / count < minChunkMinutes) count = Math.floor(total / minChunkMinutes);
  const quantum = total % 5 === 0 ? 5 : 1;
  const quanta = total / quantum;
  const base = Math.floor(quanta / count);
  const extra = quanta % count;
  return Array.from({ length: count }, (_, index) => (base + (index < extra ? 1 : 0)) * quantum);
}

function halve(total: number): [number, number] {
  let first = Math.max(minChunkMinutes, Math.round(total / 10) * 5);
  if (total - first < minChunkMinutes) first = total - minChunkMinutes;
  return [first, total - first];
}

function parseInput(input: StudyScheduleInput) {
  const parsed = studyScheduleInputSchema.safeParse(input);
  if (!parsed.success) throw new StudyScheduleError('Invalid study schedule input');
  return parsed.data;
}

function windowFor(now: number, units: readonly StudyUnit[], horizonEnd: string | undefined) {
  const firstStart = alignUp(now + studyLeadMinutes * minute);
  const latest = units.reduce((last, unit) => Math.max(last, Date.parse(unit.deadline)), firstStart);
  const until = Math.min(horizonEnd === undefined ? latest : Date.parse(horizonEnd), firstStart + studyMaxHorizonDays * dayMs);
  return { firstStart, until };
}

const toInterval = (busy: BusyInterval): Interval => ({ start: Date.parse(busy.start), end: Date.parse(busy.end) });

/**
 * Free study minutes per local day over the horizon, for the planning model to size the work realistically. Counts gaps of
 * at least 30 minutes inside waking hours, after `now` + 30 minutes, keeping the break from busy time; days off are 0.
 */
export function studyCapacity(input: { busy: BusyInterval[]; prefs: StudyPreferencesInput; now: string; horizonEnd: string }):
  StudyDayCapacity[] {
  const { busy, prefs, now, horizonEnd } = parseInput({ units: [], ...input });
  const { firstStart, until } = windowFor(Date.parse(now), [], horizonEnd);
  const obstacles = new Obstacles(busy.map(toInterval));
  return studyDays(prefs, firstStart, until).map((day) => {
    const low = Math.max(day.start, firstStart);
    const high = Math.min(day.end, until);
    const free = day.off || high <= low ? 0
      : obstacles.free(low, high, prefs.breakMinutes * minute, minChunkMinutes * minute) / minute;
    return { date: day.date, weekday: day.weekday, dayOff: day.off, freeMinutes: Math.min(prefs.maxMinutesPerDay, free) };
  });
}

// ---------- placement ----------

type Pass = { fresh: boolean; latestFirst: boolean; window?: 'review' };

interface UnitState {
  unit: StudyUnit;
  order: number;
  deadline: number;
  lower: number;
  upper: number;
  placed: number;
}

const kindOrder: Record<StudyUnitKind, number> = { review: 0, learn: 1, practice: 2 };

/** Places study units into free time. Pure and deterministic; throws StudyScheduleError on invalid input. */
export function scheduleStudy(input: StudyScheduleInput): StudySchedule {
  const { units, busy, prefs, now, horizonEnd } = parseInput(input);
  const zone = prefs.timezone;
  const { firstStart, until } = windowFor(Date.parse(now), units, horizonEnd);
  const days = studyDays(prefs, firstStart, until);
  const latestFirstDays = [...days].reverse();
  const obstacles = new Obstacles(busy.map(toInterval));
  const gap = prefs.breakMinutes * minute;
  const placed: (Interval & { state: UnitState; minutes: number })[] = [];

  const states: UnitState[] = units.map((unit, order) => {
    const deadline = Date.parse(unit.deadline);
    const earliest = unit.earliest === undefined ? -Infinity : instantAt(Date.parse(unit.earliest), zone);
    return { unit, order, deadline, lower: Math.max(firstStart, earliest), upper: Math.min(deadline, until), placed: 0 };
  });

  const search = (state: UnitState, minutes: number, pass: Pass) => {
    const length = minutes * minute;
    const lower = pass.window === 'review' ? Math.max(state.lower, state.deadline - studyReviewWindowHours * 3_600_000) : state.lower;
    if (state.upper - lower < length) return null;
    for (const day of pass.latestFirst ? latestFirstDays : days) {
      if (day.off || day.end <= lower || day.start >= state.upper || day.used + minutes > prefs.maxMinutesPerDay) continue;
      const count = day.courses.get(state.unit.courseId) ?? 0;
      if (pass.fresh ? count > 0 : count >= prefs.maxBlocksPerCoursePerDay) continue;
      const start = obstacles.earliest(Math.max(day.start, lower), Math.min(day.end, state.upper), length, gap);
      if (start !== null) return { day, start };
    }
    return null;
  };

  /** Places `minutes` with the first pass that fits; halves what fits nowhere. Returns the minutes placed. */
  const place = (state: UnitState, minutes: number, passes: readonly Pass[]): number => {
    for (const pass of passes) {
      const found = search(state, minutes, pass);
      if (!found) continue;
      const block = { start: found.start, end: found.start + minutes * minute };
      obstacles.add(block);
      found.day.used += minutes;
      found.day.courses.set(state.unit.courseId, (found.day.courses.get(state.unit.courseId) ?? 0) + 1);
      placed.push({ ...block, state, minutes });
      state.placed += minutes;
      return minutes;
    }
    if (minutes < 2 * minChunkMinutes) return 0;
    const [first, second] = halve(minutes);
    const done = place(state, first, passes);
    return done === 0 ? 0 : done + place(state, second, passes);
  };

  const byDeadline = (a: UnitState, b: UnitState) => a.deadline - b.deadline || b.unit.priority - a.unit.priority
    || kindOrder[a.unit.kind] - kindOrder[b.unit.kind] || a.order - b.order;
  const reviews = states.filter((state) => state.unit.kind === 'review').sort(byDeadline);
  const others = states.filter((state) => state.unit.kind !== 'review').sort(byDeadline);
  const spread: Pass[] = [{ fresh: true, latestFirst: false }, { fresh: false, latestFirst: false }];
  const reviewWindow: Pass[] = spread.map((pass) => ({ ...pass, window: 'review' }));
  // A review that missed its window stays as close to the deadline as the course cap allows, rather than spreading out.
  const reviewFallback: Pass[] = [{ fresh: false, latestFirst: true }];

  const leftovers: [UnitState, number][] = [];
  for (const state of reviews) {
    for (const chunk of splitStudyMinutes(state.unit.minutes, prefs.blockMinutes)) {
      const done = place(state, chunk, reviewWindow);
      if (done < chunk) leftovers.push([state, chunk - done]);
    }
  }
  for (const state of others) {
    for (const chunk of splitStudyMinutes(state.unit.minutes, prefs.blockMinutes)) place(state, chunk, spread);
  }
  for (const [state, minutes] of leftovers) {
    for (const chunk of splitStudyMinutes(minutes, prefs.blockMinutes)) place(state, chunk, reviewFallback);
  }

  const blocks: StudyBlock[] = placed.sort((a, b) => a.start - b.start).map(({ start, end, state: { unit }, minutes }) => ({
    unitId: unit.id, courseId: unit.courseId, courseTitle: unit.courseTitle, topic: unit.topic, kind: unit.kind,
    start: formatLocalInstant(start, zone), end: formatLocalInstant(end, zone), minutes,
  }));

  const unplaced: UnplacedStudyUnit[] = [];
  const minutesByCourse: Record<string, CourseMinutes> = {};
  for (const state of states) {
    const { unit } = state;
    const course = minutesByCourse[unit.courseId] ??= { courseTitle: unit.courseTitle, requested: 0, planned: 0 };
    course.requested += unit.minutes;
    course.planned += state.placed;
    if (state.placed === unit.minutes) continue;
    const reason: UnplacedReason = state.deadline <= firstStart ? 'deadline-passed'
      : state.deadline > until || state.lower >= until ? 'no-time-in-horizon' : 'no-time-before-deadline';
    unplaced.push({ unitId: unit.id, courseId: unit.courseId, courseTitle: unit.courseTitle, topic: unit.topic, kind: unit.kind,
      minutesShort: unit.minutes - state.placed, reason });
  }

  return { blocks, unplaced, minutesByCourse, prefs, firstStart: formatLocalInstant(firstStart, zone),
    horizonEnd: formatLocalInstant(Math.max(until, firstStart), zone) };
}
