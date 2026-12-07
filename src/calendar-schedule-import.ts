import { localClock, localMinute, unambiguousLocalMinute } from './reminders.js';
import { extractCalendarDay } from './task-due-date.js';

type ScheduleEntry = { title: string; start: string; durationMinutes: number; overlaps: boolean };
type ScheduleImport = { kind: 'invalid' } | {
  kind: 'ready';
  entries: ScheduleEntry[];
  acknowledgedOverlap: boolean;
  reschedulePending: boolean;
};

const maximumRows = 5;
const invalid = { kind: 'invalid' } as const;
const russianHeading = /^(?:расписание|график) (?:финалов|файналов|экзаменов)\s*[,.:–—]\s*/iu;
const heading = /^(?:(?:расписание|график) (?:финалов|файналов|экзаменов)|(?:finals?|exams?|events?) schedule|(?:емтихан|емтихандар) кестесі)\s*[:.]?$/iu;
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
const numericDate = /^\d{1,2}\.\d{1,2}$/u;
const datePart = '(?:\\d{4}-\\d{2}-\\d{2}|\\d{1,2}\\.\\d{1,2}(?:\\.\\d{4})?'
  + '|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?\\p{L}+\\.?(?:\\s+\\d{4}(?:\\s+(?:года|г\\.|жылы|жыл))?)?)';
const clockPart = '(?:[01]?\\d|2[0-3]):[0-5]\\d';
const rangePart = '(' + clockPart + ')\\s*[-‐‑–—]\\s*(' + clockPart + ')';
const rangePattern = new RegExp('^' + rangePart + '$', 'u');
const rowPrefix = /^(?:[•*–—-]\s+)?\d{1,4}(?:[.-]|\s)/u;
const rowPattern = new RegExp('^(?:[•*–—-]\\s+)?(?<date>' + datePart + ')(?:\\s*\\((?<weekday>[\\p{L}.]+)\\))?'
  + '\\s*[,;–—]\\s*(?<title>.+?)\\s*:\\s*(?<range>' + rangePart + ')?$', 'iu');

function isDirective(line: string): boolean {
  const normalized = line.replace(/\s+/gu, ' ').replace(russianHeading, '');
  return calendarDirective.some((pattern) => pattern.test(normalized));
}

function rowDay(value: string, weekday: string | undefined, now: string, timezone: string, year: string): string | null {
  const date = value.replace(/\s+/gu, ' ');
  const result = extractCalendarDay(numericDate.test(date) ? date + '.' + year : date, now, timezone);
  if (result.kind !== 'exact') return null;
  if (weekday) {
    const label = weekday.toLowerCase().replace(/\.$/u, '');
    const expected = weekdays.findIndex((names) => names.includes(label));
    if (new Date(result.day + 'T00:00:00Z').getUTCDay() !== expected) return null;
  }
  return result.day;
}

/** A direct add command applies to one contiguous block of explicitly timed event rows. */
export function parseCalendarScheduleImport(text: string, receivedAt: string, timezone: string): ScheduleImport | null {
  if (text.length > 4096) return null;
  const lines = text.split(/\r\n?|\n/u).map((line) => line.trim()).filter(Boolean);
  const directiveCount = lines.filter(isDirective).length;
  const rowCount = lines.filter((line) => rowPrefix.test(line) && !rangePattern.test(line)).length;
  if (!directiveCount || rowCount < 2) return null;
  if (directiveCount !== 1 || rowCount > maximumRows) return invalid;
  const now = Date.parse(receivedAt);
  if (!Number.isFinite(now)) return invalid;
  let clock: Intl.DateTimeFormat;
  try {
    clock = localClock(timezone);
  } catch {
    return invalid;
  }
  const year = localMinute(clock, now).slice(0, 4);
  const parsed: { title: string; start: number; end: number; overlaps: boolean }[] = [];
  let closed = false;
  let headingSeen = false;
  let acknowledgedOverlap = false;
  let reschedulePending = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (isDirective(line)) {
      closed = parsed.length > 0;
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
        closed = true;
        continue;
      }
    }
    const fields = rowPattern.exec(line)?.groups;
    const title = fields?.title?.trim();
    if (closed || !fields?.date || !title || title.length > 180 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(title)) return invalid;
    const day = rowDay(fields.date, fields.weekday, receivedAt, timezone, year);
    const range = rangePattern.exec(fields.range ?? lines[index + 1] ?? '');
    if (!day || !range) return invalid;
    if (!fields.range) index += 1;
    const start = unambiguousLocalMinute(clock, day + 'T' + range[1]!.padStart(5, '0'));
    const end = unambiguousLocalMinute(clock, day + 'T' + range[2]!.padStart(5, '0'));
    if (start === null || end === null || start < now || end <= start || end - start > 86_400_000) return invalid;
    const entry = { title, start, end, overlaps: false };
    for (const other of parsed) {
      if (start >= other.end || end <= other.start) continue;
      if (start !== other.start || end !== other.end
        || title.normalize('NFKC').toLowerCase() === other.title.normalize('NFKC').toLowerCase()) return invalid;
      other.overlaps = true;
      entry.overlaps = true;
    }
    parsed.push(entry);
  }
  const overlappingRows = parsed.filter((entry) => entry.overlaps).length;
  if (parsed.length !== rowCount || overlappingRows !== (acknowledgedOverlap ? 2 : 0)) return invalid;
  return { kind: 'ready', acknowledgedOverlap, reschedulePending, entries: parsed.map(({ title, start, end, overlaps }) => ({
    title, start: new Date(start).toISOString(), durationMinutes: (end - start) / 60_000, overlaps,
  })) };
}
