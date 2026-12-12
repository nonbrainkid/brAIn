import { localClock, localMinute, unambiguousLocalMinute } from './reminders.js';
import { extractCalendarDay } from './task-due-date.js';

type ScheduleEntry = { title: string; start: string; durationMinutes: number; overlaps: boolean };
export type ScheduleLanguage = 'en' | 'ru' | 'kk';
export type ScheduleInvalidReason = 'date' | 'time' | 'past' | 'overlap' | 'rows';
export type ScheduleImport = { kind: 'invalid'; reason: ScheduleInvalidReason; line?: string; language: ScheduleLanguage } | {
  kind: 'ready';
  entries: ScheduleEntry[];
  acknowledgedOverlap: boolean;
  reschedulePending: boolean;
  /** Minutes before each start for a one-off reminder the author asked for in the same message. */
  reminderMinutes?: number;
  /** The author asked for reminders but gave no lead time we can read. */
  reminderUnclear?: boolean;
  /** Rows whose written weekday disagrees with the inferred date. Shown in the preview, never silently fixed. */
  weekdayMismatches: string[];
  /** Language of the author's own instruction, not of the pasted rows. */
  language: ScheduleLanguage;
};

const maximumRows = 8;
const russianHeading = /^(?:расписание|график) (?:финалов|файналов|экзаменов|сессии|сессий)\s*[,.:–—]\s*/iu;
const heading = /^(?:(?:расписание|график) (?:финалов|файналов|экзаменов|сессии|сессий)|(?:finals?|exams?|events?) schedule|(?:емтихан|емтихандар) кестесі)\s*[:.]?$/iu;
const russianDestination = 'в (?:(?:мо[её]|мой) )?(?:календарь|расписание|google calendar)';
const russianEvents = '(?:события|экзамены|ф(?:ай|и)налы)';
const russianCalendarDirective = new RegExp(
  '^(?:(?:пожалуйста|будь добр(?:а)?)[ ,]+)?(?:добавь(?:те)?|внеси|запиши) (?:'
  + russianDestination + '(?: (?:вс[её](?: это)?|эти ' + russianEvents + '|то,? что в это время ' + russianEvents + '))?'
  + '|(?:это(?: расписание)?|вс[её](?: это)?|(?:все|эти) ' + russianEvents + ') ' + russianDestination + ')\\s*[.:!]?$', 'iu',
);
const calendarDirective = [
  russianCalendarDirective,
  /^(?:please )?add (?:(?:all |these |the )(?:entries|events|exams|finals) |this schedule |all of these |these |them )?to (?:my |the )?(?:google )?calendar\s*[.:!]?$/iu,
  /^(?:өтінемін[ ,]+)?(?:(?:осы|бұл) (?:кестені|емтихандарды|оқиғаларды) |барлығын )?(?:менің )?күнтізбеге қос(?:ыңыз)?\s*[.:!]?$/iu,
];
// A free-form instruction to put the pasted rows into the schedule or to be reminded about them.
const scheduleVerb = /(?:^|[^\p{L}])(?:добав|внес|внеси|запиш|запис|занес|занеси|постав|состав|сделай|созда|запланир|закин|кинь|забей|забронир|отмет|сохран|импортир|напомн|add|put|schedule|create|make|book|plan|save|import|insert|remind|block|set up|қос|енгіз|жаз|сақта|еске сал)/iu;
const scheduleNoun = /(?:календар|расписан|график|сесси|экзамен|пар[ыау]|заняти|событи|встреч|calendar|schedule|timetable|exam|session|event|class|күнтізбе|кесте|емтихан|оқиға|it|them|this|these|это|эти|их|них|всё|все|осы|бұл)/iu;
const negated = /(?:^|[^\p{L}])(?:не|нельзя|don'?t|do not|never|no need|қоспа|керек емес)(?:[^\p{L}]|$)/iu;
const overlapNotice = [
  /^(?:ещ[её] )?(?:так как )?(?:дв[ае] (?:из них|события|финала|файнала|экзамена|сессии)|две записи) (?:в одно (?:и то же )?время|совпадают по времени)(?:(?:[,;] | )(?<pending>(?:один|одну) из них перенесут)(?:, (?:ещ[её] не сказали когда|новое время неизвестно))?(?:, но держи в голове это)?)?[.!]?$/iu,
  /^two (?:entries|events|exams|finals) (?:overlap|are at the same time)(?:[.;,] (?<pending>one will be rescheduled)(?:, (?:time|the new time) (?:is unknown|is not known yet))?)?[.!]?$/iu,
  /^екі (?:емтихан|оқиға) бір уақытта(?:, (?<pending>біреуі ауыстырылады)(?:, жаңа уақыты белгісіз)?)?[.!]?$/iu,
];
const weekdays = [
  ['вс', 'воскресенье', 'sun', 'sunday', 'жс', 'жексенбі'],
  ['пн', 'понедельник', 'mon', 'monday', 'дс', 'дүйсенбі'],
  ['вт', 'вторник', 'tue', 'tuesday', 'сс', 'сейсенбі'],
  ['ср', 'среда', 'wed', 'wednesday', 'сәрсенбі'],
  ['чт', 'четверг', 'thu', 'thursday', 'бс', 'бейсенбі'],
  ['пт', 'пятница', 'fri', 'friday', 'жм', 'жұма'],
  ['сб', 'суббота', 'sat', 'saturday', 'сенбі'],
];
const weekdayWords = weekdays.flat().sort((a, b) => b.length - a.length).join('|');
const numericDate = /^\d{1,2}\.\d{1,2}$/u;
const explicitYear = /\d{4}/u;
const monthWord = '(?:янв|фев|мар|апр|мая|май|июн|июл|авг|сен|окт|ноя|дек|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec'
  + '|қаңтар|ақпан|наурыз|сәуір|мамыр|маусым|шілде|тамыз|қыркүйек|қазан|қараша|желтоқсан)\\p{L}*\\.?';
const datePart = '(?:\\d{4}-\\d{2}-\\d{2}|\\d{1,2}\\.\\d{1,2}(?:\\.\\d{4})?'
  + '|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?' + monthWord + '(?:\\s+\\d{4}(?:\\s+(?:года|г\\.|жылы|жыл))?)?'
  + '|' + monthWord + '\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?)';
const bullet = '(?:[•*–—-]\\s+|\\d{1,2}[.)]\\s+)?';
const weekdayPart = `(?:\\s*\\((?<weekday>[\\p{L}.]+)\\)|,?\\s+(?<bareWeekday>${weekdayWords})\\.?(?![\\p{L}]))?`;
const clockPart = '(?:[01]?\\d|2[0-3]):[0-5]\\d';
const rangePart = '(' + clockPart + ')\\s*[-‐‑–—]\\s*(' + clockPart + ')';
const rangePattern = new RegExp('^' + rangePart + '$', 'u');
// A row starts with a real calendar date, not just any number (“1. Call Asan” is not a schedule row).
const datedRow = new RegExp('^' + bullet + datePart + '(?![\\p{L}\\p{N}])', 'iu');
// “18 дек (пт), Экзамен: 08:00-10:00” or the time on the next line.
const titleFirstRow = new RegExp('^' + bullet + '(?<date>' + datePart + ')' + weekdayPart
  + '\\s*[,;–—]\\s*(?<title>.+?)\\s*:\\s*(?<range>' + rangePart + ')?$', 'iu');
// “• 18 дек (пт), 08:00-10:00: Экзамен, ауд. 301”.
const timeFirstRow = new RegExp('^' + bullet + '(?<date>' + datePart + ')' + weekdayPart
  + '\\s*[,;–—]?\\s*(?<range>' + rangePart + ')\\s*(?:[:,;–—-]\\s*|\\s+)(?<title>\\S.*)$', 'iu');

const reminderUnits: Record<string, number> = {
  минут: 1, минуту: 1, минуты: 1, мин: 1, minute: 1, minutes: 1, min: 1, mins: 1,
  час: 60, часа: 60, часов: 60, hour: 60, hours: 60, сағат: 60,
  день: 1440, дня: 1440, дней: 1440, сутки: 1440, суток: 1440, day: 1440, days: 1440, күн: 1440,
  неделю: 10080, недели: 10080, week: 10080, weeks: 10080, апта: 10080,
};
const countWords: Record<string, number> = {
  один: 1, одну: 1, одни: 1, два: 2, две: 2, три: 3, четыре: 4, пять: 5, a: 1, an: 1, one: 1, two: 2, three: 3, бір: 1, екі: 2, үш: 3,
};
const reminderPatterns = [
  /напомн\p{L}*(?:\s+\p{L}+){0,3}?\s+за\s+(?<count>\d{1,3}|\p{L}+)?\s*(?<unit>минут[уы]?|мин|час(?:а|ов)?|день|дня|дней|сутки|суток|неделю|недели)(?![\p{L}])/iu,
  /за\s+(?<count>\d{1,3}|\p{L}+)?\s*(?<unit>минут[уы]?|мин|час(?:а|ов)?|день|дня|дней|сутки|суток|неделю|недели)\s+(?:до\s+\p{L}+\s+)?напомн/iu,
  /remind\p{L}*(?:\s+\p{L}+){0,3}?\s+(?<count>\d{1,3}|an?|one|two|three)?\s*(?<unit>minutes?|mins?|hours?|days?|weeks?)\s+(?:before|ahead|in advance|earlier)/iu,
  /remind\p{L}*(?:\s+\p{L}+){0,3}?\s+the\s+(?<unit>day)\s+before/iu,
  /(?<count>\d{1,3}|бір|екі|үш)?\s*(?<unit>минут|сағат|күн|апта)\s+(?:бұрын|ерте)\s+еске\s+сал/iu,
];
const reminderVerb = /(?:напомн|remind|еске сал)/iu;

function instructionLanguage(lines: string[]): ScheduleLanguage {
  const text = lines.join(' ');
  if (/[әғқңөұүһі]/iu.test(text)) return 'kk';
  const cyrillic = (text.match(/[а-яё]/giu) ?? []).length;
  const latin = (text.match(/[a-z]/giu) ?? []).length;
  return cyrillic > latin ? 'ru' : latin > 0 ? 'en' : 'ru';
}

function isDirective(line: string): boolean {
  const normalized = line.replace(/\s+/gu, ' ').trim();
  if (calendarDirective.some((pattern) => pattern.test(normalized.replace(russianHeading, '')))) return true;
  // A short, non-question instruction with a scheduling verb and an object or destination.
  return normalized.length <= 200 && !normalized.includes('?') && !negated.test(normalized)
    && scheduleVerb.test(normalized) && (scheduleNoun.test(normalized) || reminderVerb.test(normalized));
}

export function scheduleReminderMinutes(text: string): number | 'unclear' | undefined {
  const normalized = text.replace(/\s+/gu, ' ');
  if (!reminderVerb.test(normalized)) return undefined;
  for (const pattern of reminderPatterns) {
    const groups = pattern.exec(normalized)?.groups;
    if (!groups?.unit) continue;
    const unit = groups.unit.toLowerCase();
    const perUnit = reminderUnits[unit] ?? (unit.startsWith('минут') ? 1 : unit.startsWith('час') ? 60 : undefined);
    const rawCount = groups.count?.toLowerCase();
    const count = rawCount === undefined ? 1 : /^\d+$/u.test(rawCount) ? Number(rawCount) : rawCount === 'пол' ? 0.5 : countWords[rawCount];
    if (!perUnit || count === undefined) continue;
    const minutes = Math.round(perUnit * count);
    if (minutes >= 1 && minutes <= 30 * 1440) return minutes;
  }
  return 'unclear';
}

function rowFields(line: string) {
  return (timeFirstRow.exec(line) ?? titleFirstRow.exec(line))?.groups;
}

function shiftYear(day: string, years: number): string {
  return `${Number(day.slice(0, 4)) + years}${day.slice(4)}`;
}

function rowDay(value: string, weekday: string | undefined, now: string, timezone: string, year: string):
  { day: string; weekdayMatches: boolean } | 'date' | 'past' {
  const date = value.replace(/\s+/gu, ' ');
  const yearless = !explicitYear.test(date);
  const result = extractCalendarDay(numericDate.test(date) ? date + '.' + year : yearless ? `${date} ${year}` : date, now, timezone);
  if (result.kind !== 'exact') return 'date';
  const expected = weekday ? weekdays.findIndex((names) => names.includes(weekday.toLowerCase().replace(/\.$/u, ''))) : -1;
  const matches = (day: string) => expected < 0 || new Date(day + 'T00:00:00Z').getUTCDay() === expected;
  const today = localMinute(localClock(timezone), Date.parse(now)).slice(0, 10);
  let day = result.day;
  // A date without a year is its next occurrence. The written weekday must agree before rolling to next year.
  if (yearless && day < today) {
    const next = shiftYear(day, 1);
    if (!matches(day) || matches(next)) day = next;
    else return 'past';
  }
  return { day, weekdayMatches: matches(day) };
}

/**
 * A pasted block of explicitly dated and timed rows plus the author's own instruction to add them
 * (or to be reminded about them). Rows keep their written times; anything else goes to the planner.
 */
export function parseCalendarScheduleImport(text: string, receivedAt: string, timezone: string): ScheduleImport | null {
  if (text.length > 4096) return null;
  const lines = text.split(/\r\n?|\n/u).map((line) => line.trim()).filter(Boolean);
  const isRowLine = (line: string) => datedRow.test(line) && !rangePattern.test(line);
  const isNotice = (line: string) => overlapNotice.some((pattern) => pattern.test(line.replace(/\s+/gu, ' ')));
  const rowLines = lines.filter(isRowLine);
  if (rowLines.length < 2) return null;
  const directives = lines.filter((line) => !isRowLine(line) && !rangePattern.test(line) && !isNotice(line) && isDirective(line));
  if (!directives.length) return null;
  const language = instructionLanguage(directives);
  const invalid = (reason: ScheduleInvalidReason, line?: string): ScheduleImport => ({ kind: 'invalid', reason, language, ...(line ? { line } : {}) });
  if (rowLines.length > maximumRows) return invalid('rows');
  const now = Date.parse(receivedAt);
  if (!Number.isFinite(now)) return null;
  let clock: Intl.DateTimeFormat;
  try {
    clock = localClock(timezone);
  } catch {
    return null;
  }
  const year = localMinute(clock, now).slice(0, 4);
  const parsed: { title: string; start: number; end: number; overlaps: boolean }[] = [];
  const weekdayMismatches: string[] = [];
  let headingSeen = false;
  let acknowledgedOverlap = false;
  let reschedulePending = false;
  let reminder: number | 'unclear' | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const isRow = isRowLine(line);
    if (!isRow && directives.includes(line)) {
      const requested = scheduleReminderMinutes(line);
      if (requested !== undefined && (reminder === undefined || reminder === 'unclear')) reminder = requested;
      continue;
    }
    if (!parsed.length && !headingSeen && heading.test(line)) {
      headingSeen = true;
      continue;
    }
    if (parsed.length && !acknowledgedOverlap) {
      const normalized = line.replace(/\s+/gu, ' ');
      const notice = overlapNotice.map((pattern) => pattern.exec(normalized)).find(Boolean);
      if (notice) {
        acknowledgedOverlap = true;
        reschedulePending = Boolean(notice.groups?.pending);
        continue;
      }
    }
    // Any other free text is something this importer did not understand: leave the message to the planner.
    if (!isRow) return null;
    const fields = rowFields(line);
    const title = fields?.title?.trim().replace(/[.;,]+$/u, '');
    if (!fields?.date || !title || title.length > 180 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(title)) {
      // The row has a real date, so the missing piece is its title or its start–end interval.
      return invalid(fields?.date && !fields.range && !title ? 'rows' : 'time', line);
    }
    const day = rowDay(fields.date, fields.weekday ?? fields.bareWeekday, receivedAt, timezone, year);
    if (day === 'date' || day === 'past') return invalid(day, line);
    const range = rangePattern.exec(fields.range ?? lines[index + 1] ?? '');
    if (!range) return invalid('time', line);
    if (!fields.range) index += 1;
    if (!day.weekdayMatches) weekdayMismatches.push(line);
    const start = unambiguousLocalMinute(clock, day.day + 'T' + range[1]!.padStart(5, '0'));
    const end = unambiguousLocalMinute(clock, day.day + 'T' + range[2]!.padStart(5, '0'));
    if (start === null || end === null || end <= start || end - start > 86_400_000) return invalid('time', line);
    if (start < now) return invalid('past', line);
    const entry = { title, start, end, overlaps: false };
    for (const other of parsed) {
      if (start >= other.end || end <= other.start) continue;
      if (start !== other.start || end !== other.end
        || title.normalize('NFKC').toLowerCase() === other.title.normalize('NFKC').toLowerCase()) return invalid('overlap', line);
      other.overlaps = true;
      entry.overlaps = true;
    }
    parsed.push(entry);
  }
  const overlappingRows = parsed.filter((entry) => entry.overlaps).length;
  if (parsed.length !== rowLines.length) return invalid('rows');
  if (overlappingRows !== (acknowledgedOverlap ? 2 : 0)) return invalid('overlap');
  return {
    kind: 'ready', acknowledgedOverlap, reschedulePending, weekdayMismatches, language,
    ...(typeof reminder === 'number' ? { reminderMinutes: reminder } : reminder === 'unclear' ? { reminderUnclear: true } : {}),
    entries: parsed.map(({ title, start, end, overlaps }) => ({
      title, start: new Date(start).toISOString(), durationMinutes: (end - start) / 60_000, overlaps,
    })),
  };
}
