export type TaskDueDay = { kind: 'exact'; day: string } | { kind: 'ambiguous' } | { kind: 'none' };

const months = [
  ['jan', 'january', 'янв', 'января', 'январь', 'қаңтар'],
  ['feb', 'february', 'фев', 'февраля', 'февраль', 'ақпан'],
  ['mar', 'march', 'мар', 'марта', 'март', 'наурыз'],
  ['apr', 'april', 'апр', 'апреля', 'апрель', 'сәуір'],
  ['may', 'мая', 'май', 'мамыр'],
  ['jun', 'june', 'июн', 'июня', 'июнь', 'маусым'],
  ['jul', 'july', 'июл', 'июля', 'июль', 'шілде'],
  ['aug', 'august', 'авг', 'августа', 'август', 'тамыз'],
  ['sep', 'sept', 'september', 'сен', 'сент', 'сентября', 'сентябрь', 'қыркүйек'],
  ['oct', 'october', 'окт', 'октября', 'октябрь', 'қазан'],
  ['nov', 'november', 'ноя', 'ноября', 'ноябрь', 'қараша'],
  ['dec', 'december', 'дек', 'декабря', 'декабрь', 'желтоқсан'],
];
const monthNumbers = new Map(months.flatMap((names, index) => names.map(name => [name, index + 1] as const)));
const kazakhMonths = months.map(names => names.at(-1)).join('|');
const monthNames = [...monthNumbers.keys()].sort((a, b) => b.length - a.length).join('|');
const monthGroup = `(?:(?<month>${kazakhMonths})(?:ға|ге|қа|ке|да|де|та|те)|(?<plainMonth>${monthNames})\\.?)`;
const ordinal = '(?<day>\\d{1,2})(?:st|nd|rd|th)?';
const year = '(?:[ ,]+(?<year>\\d{4})(?!\\d)(?:[ \t]+(?:года|г\\.|жылы|жыл))?)?';
const datePattern = (value: string) => new RegExp(`(?<![\\p{L}\\p{N}_-])${value}(?![\\p{L}\\p{N}_])`, 'giu');
const iso = datePattern('(?<year>\\d{4})-(?<numericMonth>\\d{2})-(?<day>\\d{2})(?![./-]\\d)');
const dotted = datePattern('(?<day>\\d{1,2})\\.(?<numericMonth>\\d{1,2})\\.(?<year>\\d{4})');
const monthFirst = datePattern(`${monthGroup}[ \t]+${ordinal}${year}`);
const dayFirst = datePattern(`(?:(?<yearFirst>\\d{4})[ \t]+(?:жылғы|жылдың)[ \t]+)?${ordinal}[ \t]+(?:of[ \t]+)?${monthGroup}${year}`);
const relative = datePattern('(?<relative>today|tomorrow|сегодня|завтра|бүгін|ертең)(?:ге|ға)?');
const dueMarker = /(?<![\p{L}\p{N}_])(?:(?:(?:due(?: date)?(?: is)?|deadline(?: is)?)(?: +(?:on|by|for))?|by)(?: +the)?|(?:срок(?:ом)?(?: выполнения)?|дедлайн)(?: +(?:до|на|к|в))?|до|на|к|мерзімі)\s*[:=—–-]?\s*$/iu;
const negative = /(?:^|[^\p{L}\p{N}_])(?:not|без|не|емес)\s*$/iu;
const postDueMarker = /^\s*(?:күні\s+)?дейін(?![\p{L}\p{N}_])/iu;
const alternative = /^\s*,?\s*(?:(?:or|или|либо|немесе|әлде)(?![\p{L}\p{N}_])|(?:to|through|по|до)\s+\d|[\/–—-]\s*\d)/iu;
const listSeparator = /^\s*(?:,\s*)?(?:(?:and|и|және)\s+)?$/iu;
const quoted = /"(?:[^"\\]|\\[\s\S])*"|«[^»]*»|“[^”]*”|‘[^’]*’|`[^`]*`|(?<![\p{L}\p{N}])'(?:[^'\r\n]|'(?=[\p{L}\p{N}]))*'(?![\p{L}\p{N}])/gu;
const dataLabel = /(?<![\p{L}\p{N}_])(?:title|description|body|example|sample|название|описание|текст|пример|цитата|сипаттама|мысал)\s*:(?!\s*\uFFFD)/iu;

function localDay(receivedAt: string, timezone: string): string | null {
  const instant = new Date(receivedAt);
  if (!Number.isFinite(instant.getTime())) return null;
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone, calendar: 'iso8601', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(instant).map(({ type, value }) => [type, value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  } catch {
    return null;
  }
}

function absoluteDay(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dayValue = new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);
  return Number(dayValue.slice(8)) === day ? dayValue : null;
}

function parseCandidate(groups: Record<string, string | undefined>, today: string | null): string | null {
  if (groups.relative) {
    if (!today) return null;
    if (['today', 'сегодня', 'бүгін'].includes(groups.relative.toLowerCase())) return today;
    return new Date(Date.parse(today) + 86_400_000).toISOString().slice(0, 10);
  }
  if (groups.yearFirst && groups.year && groups.yearFirst !== groups.year) return null;
  const named = (groups.month ?? groups.plainMonth)?.toLowerCase();
  const monthNumber = named === undefined ? Number(groups.numericMonth) : monthNumbers.get(named);
  const explicitYear = groups.yearFirst ?? groups.year;
  const yearNumber = explicitYear ? Number(explicitYear) : Number(today?.slice(0, 4));
  if (!monthNumber) return null;
  const day = absoluteDay(yearNumber, monthNumber, Number(groups.day));
  // A past month/day without a year could mean either an overdue date or next year.
  return explicitYear || (day && today && day >= today) ? day : null;
}

/**
 * Recovers the calendar day for a single task's explicit due phrase. The caller
 * supplies a direct user utterance after identifying the task operation. Bare
 * names, quoted examples, and unsupported forms stay with the normal planner.
 */
function extractDay(text: string, receivedAt: string, timezone: string, requireMarker: boolean): TaskDueDay {
  if (text.length > 64_000) return { kind: 'none' };
  const unquoted = text.replace(quoted, '\uFFFD');
  const label = dataLabel.exec(unquoted);
  const source = label ? unquoted.slice(0, label.index) : unquoted;
  const candidates = [iso, dotted, dayFirst, monthFirst, relative].flatMap(pattern => [...source.matchAll(pattern)])
    .sort((a, b) => a.index - b.index || b[0].length - a[0].length);
  // Month-first and day-first can overlap on text such as "20 November 2026".
  // The complete date owns its contained fragments.
  let end = -1;
  const complete = candidates.filter(match => {
    const matchEnd = match.index + match[0].length;
    if (matchEnd <= end) return false;
    end = matchEnd;
    return true;
  });
  const marked: typeof complete = [];
  for (const match of complete) {
    const prefix = source.slice(Math.max(0, match.index - 80), match.index);
    const marker = dueMarker.exec(prefix);
    const followsMarked = marked.at(-1);
    const listed = followsMarked && listSeparator.test(source.slice(followsMarked.index + followsMarked[0].length, match.index));
    if (!requireMarker || listed || (marker !== null && !negative.test(prefix.slice(0, marker.index)))
      || postDueMarker.test(source.slice(match.index + match[0].length))) marked.push(match);
  }
  if (!marked.length) return { kind: 'none' };
  if (marked.some(match => alternative.test(source.slice(match.index + match[0].length)))) return { kind: 'ambiguous' };

  const today = localDay(receivedAt, timezone);
  const days = new Set(marked.map(match => parseCandidate(match.groups ?? {}, today)));
  const [day] = days;
  return days.size === 1 && day ? { kind: 'exact', day } : { kind: 'ambiguous' };
}

export function extractTaskDueDay(text: string, receivedAt: string, timezone: string): TaskDueDay {
  return extractDay(text, receivedAt, timezone, true);
}

export function extractCalendarDay(text: string, receivedAt: string, timezone: string): TaskDueDay {
  return extractDay(text, receivedAt, timezone, false);
}
