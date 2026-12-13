import { formatLocalInstant, type CourseMinutes, type StudyPreferences, type UnplacedReason } from './study-scheduler.js';

/**
 * The Telegram preview of a study plan (docs/SMART_PLANNER.md, step 4), in English, Russian or Kazakh. Pure and plain text
 * (the bot sends replies without parse_mode). Blocks are grouped by local day, followed by the minutes per course, what
 * did not fit, the preferences used and the model's questions. The text stays within Telegram's 4096-character limit by
 * collapsing later blocks into one "…N more blocks" line; the totals, warnings and preferences are always kept.
 */

export type StudyPreviewLanguage = 'en' | 'ru' | 'kk';
export const telegramMessageLimit = 4096;

export interface StudyPreviewBlock {
  courseTitle: string;
  topic: string;
  /** ISO instants; any offset, shown in the preferences' timezone. */
  start: string;
  end: string;
}

export interface StudyPreviewUnplaced {
  courseTitle: string;
  topic: string;
  minutesShort: number;
  reason: UnplacedReason;
}

export interface StudyPlanPreviewInput {
  /** A StudySchedule from scheduleStudy() fits as is; so do stored plan blocks with the plan snapshot's prefs. */
  blocks: readonly StudyPreviewBlock[];
  prefs: StudyPreferences;
  unplaced?: readonly StudyPreviewUnplaced[];
  /** Planned and requested minutes per course; computed from the blocks when omitted. */
  minutesByCourse?: Readonly<Record<string, CourseMinutes>>;
  /** The planning model's summary and questions (plain text, cleaned here). */
  summary?: string;
  questions?: readonly string[];
}

interface Copy {
  title: string;
  empty: string;
  blocks: (count: number) => string;
  duration: (hours: number, minutes: number) => string;
  of: (planned: string, requested: string) => string;
  weekdays: readonly string[];
  day: (weekday: string, date: string) => string;
  byCourse: string;
  unplaced: string;
  reasons: Record<UnplacedReason, string>;
  fix: string;
  settings: (hours: string, max: string, block: string, daysOff: string) => string;
  questions: string;
  moreBlocks: (count: number) => string;
  more: (count: number) => string;
}

function russianPlural(count: number, one: string, few: string, many: string): string {
  const tens = count % 100;
  const units = count % 10;
  if (units === 1 && tens !== 11) return one;
  if (units >= 2 && units <= 4 && (tens < 12 || tens > 14)) return few;
  return many;
}

const copies: Record<StudyPreviewLanguage, Copy> = {
  en: {
    title: 'Study plan',
    empty: 'No free time for study was found.',
    blocks: (count) => `${count} ${count === 1 ? 'block' : 'blocks'}`,
    duration: (hours, minutes) => [hours ? `${hours} h` : '', minutes || !hours ? `${minutes} min` : ''].filter(Boolean).join(' '),
    of: (planned, requested) => `${planned} of ${requested}`,
    weekdays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
    day: (weekday, date) => `${weekday} ${date}`,
    byCourse: 'By course:',
    unplaced: 'Did not fit:',
    reasons: { 'deadline-passed': 'the deadline has passed', 'no-time-before-deadline': 'no free time before the deadline',
      'no-time-in-horizon': 'no free time in the plan period' },
    fix: 'Start earlier, allow more hours a day or shorten?',
    settings: (hours, max, block, daysOff) => `Settings: ${hours}, up to ${max} a day, ${block} blocks${daysOff ? `, days off: ${daysOff}` : ''}`,
    questions: 'Questions:',
    moreBlocks: (count) => `…and ${count} more ${count === 1 ? 'block' : 'blocks'}`,
    more: (count) => `…and ${count} more`,
  },
  ru: {
    title: 'План занятий',
    empty: 'Свободного времени для занятий не нашлось.',
    blocks: (count) => `${count} ${russianPlural(count, 'блок', 'блока', 'блоков')}`,
    duration: (hours, minutes) => [hours ? `${hours} ч` : '', minutes || !hours ? `${minutes} мин` : ''].filter(Boolean).join(' '),
    of: (planned, requested) => `${planned} из ${requested}`,
    weekdays: ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'],
    day: (weekday, date) => `${weekday} ${date}`,
    byCourse: 'По курсам:',
    unplaced: 'Не поместилось:',
    reasons: { 'deadline-passed': 'срок уже прошёл', 'no-time-before-deadline': 'не хватает времени до срока',
      'no-time-in-horizon': 'не хватает времени в плане' },
    fix: 'Начать раньше, добавить часов в день или сократить?',
    settings: (hours, max, block, daysOff) => `Настройки: ${hours}, до ${max} в день, блоки по ${block}${daysOff ? `, выходные: ${daysOff}` : ''}`,
    questions: 'Вопросы:',
    moreBlocks: (count) => `…ещё ${count} ${russianPlural(count, 'блок', 'блока', 'блоков')}`,
    more: (count) => `…и ещё ${count}`,
  },
  kk: {
    title: 'Оқу жоспары',
    empty: 'Оқуға бос уақыт табылмады.',
    blocks: (count) => `${count} блок`,
    duration: (hours, minutes) => [hours ? `${hours} сағ` : '', minutes || !hours ? `${minutes} мин` : ''].filter(Boolean).join(' '),
    of: (planned, requested) => `${planned} (қажет ${requested})`,
    weekdays: ['Дс', 'Сс', 'Ср', 'Бс', 'Жм', 'Сб', 'Жс'],
    day: (weekday, date) => `${weekday} ${date}`,
    byCourse: 'Курстар бойынша:',
    unplaced: 'Сыймады:',
    reasons: { 'deadline-passed': 'мерзімі өтіп кетті', 'no-time-before-deadline': 'мерзімге дейін бос уақыт жетпейді',
      'no-time-in-horizon': 'жоспар кезеңінде бос уақыт жетпейді' },
    fix: 'Ертерек бастаймыз ба, күніне көбірек сағат қосамыз ба, әлде қысқартамыз ба?',
    settings: (hours, max, block, daysOff) => `Баптаулар: ${hours}, күніне ${max} дейін, блок ${block}${daysOff ? `, демалыс: ${daysOff}` : ''}`,
    questions: 'Сұрақтар:',
    moreBlocks: (count) => `…тағы ${count} блок`,
    more: (count) => `…тағы ${count}`,
  },
};

const maxCourseLines = 12;
const maxUnplacedLines = 8;

/** One line of untrusted text: control and format characters removed, spaces collapsed, cut with an ellipsis. */
function clean(value: string, max: number): string {
  const line = value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').replace(/\s+/gu, ' ').trim();
  return line.length > max ? line.slice(0, max - 1).trimEnd() + '…' : line;
}

function duration(copy: Copy, total: number): string {
  return copy.duration(Math.floor(total / 60), total % 60);
}

function capped(lines: string[], max: number, copy: Copy): string[] {
  return lines.length > max ? [...lines.slice(0, max - 1), copy.more(lines.length - max + 1)] : lines;
}

/** Formats the preview; `maxLength` (default 4096, Telegram's limit) is never exceeded. */
export function formatStudyPlanPreview(input: StudyPlanPreviewInput, language: StudyPreviewLanguage,
  maxLength = telegramMessageLimit): string {
  const copy = copies[language];
  const zone = input.prefs.timezone;
  const blocks = [...input.blocks].sort((left, right) => Date.parse(left.start) - Date.parse(right.start));
  const planned = blocks.reduce((sum, block) => sum + Math.round((Date.parse(block.end) - Date.parse(block.start)) / 60_000), 0);

  const head = [blocks.length ? `${copy.title}: ${copy.blocks(blocks.length)}, ${duration(copy, planned)}` : copy.title];
  const summary = input.summary ? clean(input.summary, 300) : '';
  if (summary) head.push(summary);
  if (!blocks.length) head.push(copy.empty);

  const days: { key: string; lines: string[] }[] = [];
  for (const block of blocks) {
    const start = formatLocalInstant(Date.parse(block.start), zone);
    const end = formatLocalInstant(Date.parse(block.end), zone);
    const date = start.slice(0, 10);
    const weekday = copy.weekdays[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7]!;
    const label = language === 'en' ? `${date.slice(8, 10)} ${monthNames[Number(date.slice(5, 7)) - 1]}` : `${date.slice(8, 10)}.${date.slice(5, 7)}`;
    const line = `${copy.day(weekday, label)} · ${start.slice(11, 16)}–${end.slice(11, 16)} ${clean(block.courseTitle, 60)}: ${clean(block.topic, 80)}`;
    if (days.at(-1)?.key !== date) days.push({ key: date, lines: [] });
    days.at(-1)!.lines.push(line);
  }

  const courses = Object.values(input.minutesByCourse ?? blocks.reduce<Record<string, CourseMinutes>>((totals, block) => {
    const minutes = Math.round((Date.parse(block.end) - Date.parse(block.start)) / 60_000);
    const entry = totals[block.courseTitle] ??= { courseTitle: block.courseTitle, requested: 0, planned: 0 };
    entry.planned += minutes;
    entry.requested += minutes;
    return totals;
  }, {})).filter((course) => course.requested > 0 || course.planned > 0)
    .sort((left, right) => right.planned - left.planned || left.courseTitle.localeCompare(right.courseTitle));
  const tail: string[][] = [];
  if (courses.length) {
    tail.push([copy.byCourse, ...capped(courses.map((course) => `• ${clean(course.courseTitle, 60)} — ${course.planned < course.requested
      ? copy.of(duration(copy, course.planned), duration(copy, course.requested)) : duration(copy, course.planned)}`), maxCourseLines, copy)]);
  }
  const unplaced = input.unplaced ?? [];
  if (unplaced.length) {
    tail.push([copy.unplaced, ...capped(unplaced.map((unit) => `• ${clean(unit.courseTitle, 60)}: ${clean(unit.topic, 80)} — `
      + `${duration(copy, unit.minutesShort)}, ${copy.reasons[unit.reason]}`), maxUnplacedLines, copy), copy.fix]);
  }
  const prefs = input.prefs;
  tail.push([copy.settings(`${prefs.dayStart}–${prefs.dayEnd}`, duration(copy, prefs.maxMinutesPerDay), copy.duration(0, prefs.blockMinutes),
    prefs.daysOff.map((day) => copy.weekdays[day - 1]!).join(', '))]);
  const questions = (input.questions ?? []).map((question) => clean(question, 200)).filter(Boolean).slice(0, 3);
  if (questions.length) tail.push([copy.questions, ...questions.map((question) => `• ${question}`)]);

  const render = (sections: string[][]) => sections.map((lines) => lines.join('\n')).join('\n\n');
  const fixed = render([head, ...tail]).length;
  const shown: string[][] = [];
  let total = blocks.length;
  let used = fixed;
  outer: for (const day of days) {
    const lines: string[] = [];
    for (const line of day.lines) {
      const extra = line.length + (lines.length ? 1 : 2);
      const reserve = total > 1 ? copy.moreBlocks(total - 1).length + 2 : 0;
      if (used + extra + reserve > maxLength) {
        if (lines.length) shown.push(lines);
        break outer;
      }
      lines.push(line);
      used += extra;
      total--;
    }
    shown.push(lines);
  }
  if (total > 0) shown.push([copy.moreBlocks(total)]);
  const text = render([head, ...shown, ...tail]);
  return text.length > maxLength ? text.slice(0, maxLength - 1) + '…' : text;
}

const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
