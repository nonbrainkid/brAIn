import { localDate } from './assistant-workspace.js';

const dayMilliseconds = 86_400_000;
const date = '\\d{4}-\\d{2}-\\d{2}';
const dateRange = new RegExp(`^(?:from|starting|с) (${date}) (?:through|to|по|до) (${date})$`, 'iu');
const oneDate = new RegExp(`^(?:on |на )?(${date})$`, 'iu');
const embeddedRange = new RegExp(` ((?:from|starting|с) ${date} (?:through|to|по|до) ${date}|(?:on|на) ${date}|today|tomorrow|сегодня|завтра|бүгін|ертең)$`, 'iu');
const groupCommand = /^(?:(?:please|пожалуйста)[, ]+)?(?:cancel|remove|delete|убери|удали|отмени)\s+(?:all|все)\s+(.+)$/iu;
const weeklyException = /(?:,?\s+(?:but\s+)?(?:keep|leave|except(?:\s+for)?)\s+(?:the\s+)?weekly(?:\s+(?:meetings?|events?|syncs?))?|,?\s+(?:но\s+)?(?:еженедельные\s+(?:встречи|митинги|события)\s+(?:оставь|не\s+трогай)|(?:кроме|оставь)\s+еженедельн[ыо][ех](?:\s+(?:встреч[и]?|митингов|митинги|событий|события))?))$/iu;
const meetingWord = /(?<![\p{L}\p{N}])(?:meetings?|events?|appointments?|встречи|митинги|события|ивенты)(?![\p{L}\p{N}])/iu;
const otherInstruction = /(?:^|\s)(?:except|keep|leave|but|unless|only|and|кроме|оставь|но|только|если|и)(?:\s|$)|[;\r\n]/iu;
const occurrenceCancelStart = /^(?:(?:please|пожалуйста)[,\s]+)?(?:cancel|call\s+off|отмени(?:те)?)\s+(?:(?:the\s+)?(?:occurrence|instance)(?:\s+of)?|повтор(?:ение)?(?:\s+встречи)?|вхождение)(?=\s|$)/iu;
const occurrenceRangeCancelStart = /^(?:(?:please|пожалуйста)[,\s]+)?(?:cancel|call\s+off|remove|delete|отмени(?:те)?|убери(?:те)?|удали(?:те)?)\s+(?:(?:(?:the|all)\s+)?(?:occurrences|instances|repeats)(?:\s+of)?|(?:все\s+)?(?:повторы|повторения|вхождения)(?:\s+встречи)?)(?=\s|$)/iu;
const kazakhOccurrenceCancel = /(?<![\p{L}\p{N}])(?:қайталануын|қайталануды)\s+болдырма(?:ңыз)?$/iu;
const kazakhOccurrenceRangeCancel = /(?<![\p{L}\p{N}])(?:қайталануларын|қайталануларды)\s+болдырма(?:ңыз)?(?![\p{L}\p{N}])/iu;
const occurrenceTitle = '("[^"\\r\\n]+"|«[^»\\r\\n]+»|“[^”\\r\\n]+”)';
const quotedTitles = new RegExp(occurrenceTitle, 'gu');
const spokenOccurrenceTitle = '([^"«»“”?!;,]+?)';
const occurrenceDay = `(${date}|today|tomorrow|сегодня|завтра|бүгін|ертең)`;
const occurrenceRangeTitle = `(?:${occurrenceTitle}|${spokenOccurrenceTitle})`;
const titledOccurrence = new RegExp(`^\\s+${occurrenceTitle}\\s+(?:(?:on|на)\\s+)?${occurrenceDay}$`, 'iu');
const titledKazakhOccurrence = new RegExp(`^${occurrenceTitle}\\s+кездесуінің\\s+${occurrenceDay}\\s+күнгі\\s+қайталануын\\s+болдырма(?:ңыз)?$`, 'iu');
const spokenOccurrence = new RegExp(`^\\s+${spokenOccurrenceTitle}\\s+(?:(?:on|на)\\s+)?${occurrenceDay}$`, 'iu');
const spokenKazakhOccurrence = new RegExp(`^${spokenOccurrenceTitle}\\s+кездесуінің\\s+${occurrenceDay}\\s+күнгі\\s+қайталануын\\s+болдырма(?:ңыз)?$`, 'iu');
const titledOccurrenceRange = new RegExp(`^\\s+${occurrenceRangeTitle}\\s+(?:from|с)\\s+(${date})\\s+(?:through|to|по|до)\\s+(${date})$`, 'iu');
const titledKazakhOccurrenceRange = new RegExp(
  `^${occurrenceRangeTitle}\\s+кездесуінің\\s+(${date})\\s+мен\\s+(${date})\\s+аралығындағы\\s+қайталануларын\\s+болдырма(?:ңыз)?$`, 'iu');
const spokenRangeInstruction = /(?:^|\s)(?:then|also|потом|затем|ещё|еще|және|сосын|содан)(?:\s|$)/iu;

export interface CancellationDays { firstDay: string; lastDay: string }
export interface CalendarCancellation { title: string; excludeWeekly: boolean; days?: CancellationDays }

function offsetDay(day: string, offset: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + offset * dayMilliseconds).toISOString().slice(0, 10);
}

export function calendarCancellationWindow(now: string, timezone: string): CancellationDays {
  const firstDay = localDate(now, timezone);
  return { firstDay, lastDay: offsetDay(firstDay, 29) };
}

export function calendarCancellationDays(text: string, now: string, timezone: string): CancellationDays | 'invalid' | null {
  const source = text.trim().replace(/[.!]+$/u, '');
  const today = localDate(now, timezone);
  if (/^(?:today|tomorrow|сегодня|завтра|бүгін|ертең)$/iu.test(source)) {
    const chosen = offsetDay(today, /^(?:tomorrow|завтра|ертең)$/iu.test(source) ? 1 : 0);
    return { firstDay: chosen, lastDay: chosen };
  }
  const match = dateRange.exec(source) ?? oneDate.exec(source);
  if (!match) return null;
  const firstDay = match[1]!;
  const lastDay = match[2] ?? firstDay;
  const start = Date.parse(`${firstDay}T00:00:00Z`);
  const end = Date.parse(`${lastDay}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || offsetDay(firstDay, 0) !== firstDay
    || offsetDay(lastDay, 0) !== lastDay || firstDay < today || start > end || end - start >= 31 * dayMilliseconds) return 'invalid';
  return { firstDay, lastDay };
}

export function parseCalendarOccurrenceCancellation(text: string, now: string, timezone: string, spoken = false):
  { title: string; localDay: string; lastDay?: string } | 'unclear' | null {
  const source = text.trim().replace(/[.!]+$/u, '');
  const prefix = occurrenceCancelStart.exec(source);
  const rangePrefix = occurrenceRangeCancelStart.exec(source);
  const kazakhSingle = !prefix && kazakhOccurrenceCancel.test(source);
  const kazakhRange = !prefix && !kazakhSingle && kazakhOccurrenceRangeCancel.test(source.replace(quotedTitles, ''));
  if (rangePrefix || kazakhRange) {
    if (source.length > 260 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(source)) return 'unclear';
    const match = rangePrefix ? titledOccurrenceRange.exec(source.slice(rangePrefix[0].length)) : titledKazakhOccurrenceRange.exec(source);
    if (!match) return 'unclear';
    const [, quoted, heard, firstDay, lastDay] = match;
    const title = (quoted ? quoted.slice(1, -1) : heard ?? '').trim();
    const days = calendarCancellationDays(`from ${firstDay} through ${lastDay}`, now, timezone);
    if (!title || title.length > 180 || !days || days === 'invalid'
      || (!quoted && (!spoken || otherInstruction.test(title) || spokenRangeInstruction.test(title)
        || /\.\s|\d{4}-\d{2}-\d{2}/u.test(title)))) return 'unclear';
    return { title, localDay: days.firstDay, lastDay: days.lastDay };
  }
  if (!prefix && !kazakhSingle) return null;
  if (source.length > 260 || /[\p{Cc}\p{Cf}]/u.test(source)) return 'unclear';
  const details = prefix ? source.slice(prefix[0].length) : source;
  const quoted = (prefix ? titledOccurrence : titledKazakhOccurrence).exec(details);
  const match = quoted ?? (spoken ? (prefix ? spokenOccurrence : spokenKazakhOccurrence).exec(details) : null);
  if (!match) return 'unclear';
  const title = (quoted ? match[1]!.slice(1, -1) : match[1]!).trim();
  if (!quoted && (otherInstruction.test(title) || /\.\s|\d{4}-\d{2}-\d{2}/u.test(title))) return 'unclear';
  const days = calendarCancellationDays(match[2]!, now, timezone);
  if (!title || title.length > 180 || !days || days === 'invalid') return 'unclear';
  return { title, localDay: days.firstDay };
}

export function parseCalendarCancellation(text: string, now: string, timezone: string): CalendarCancellation | 'unclear' | null {
  const source = text.trim().replace(/[.!]+$/u, '').replace(/[^\S\r\n]+/gu, ' ');
  const group = groupCommand.exec(source)?.[1];
  if (!group || !meetingWord.test(group)) return null;
  if (source.length > 400) return 'unclear';
  const exception = weeklyException.exec(group);
  const request = group.slice(0, exception?.index ?? group.length).trim();
  const dateMatch = embeddedRange.exec(request);
  const days = dateMatch ? calendarCancellationDays(dateMatch[1]!, now, timezone) : null;
  const selector = request.slice(0, dateMatch?.index ?? request.length).trim();
  const unquoted = selector.replace(/«[^»]+»|"[^"]+"|“[^”]+”/gu, '');
  if (days === 'invalid' || otherInstruction.test(unquoted)) return 'unclear';
  const title = selector
    .replace(/\s+(?:из\s+расписания|from\s+(?:my|the)\s+(?:calendar|schedule)|в\s+названи[еи])$/iu, '')
    .replace(/^(daily|weekly) (meetings?|events?) (?:with|about|for|called|named) /iu, '$1 $2 ')
    .replace(/^(?:meetings?|events?|appointments?|встречи|митинги|события|ивенты)\s+(?:(?:with|about|for|called|named|с|про|под названием)\s+)?/iu, '')
    .replace(/^(?:«(.+)»|"(.+)"|“(.+)”)$/u, '$1$2$3')
    .trim();
  if (title.length > 180 || !/[\p{L}\p{N}]/u.test(title) || /[,;\r\n?]|\d{4}-\d{2}-\d{2}/u.test(title)
    || new RegExp(`^(?:${meetingWord.source}|daily|weekly|дейли|ежедневные|еженедельные)$`, 'iu').test(title)) return 'unclear';
  return { title, excludeWeekly: exception !== null, ...(days ? { days } : {}) };
}

export function asksForCalendarTitles(text: string): boolean {
  return /^(?:на английском (?:проверь|посмотри) названия|(?:проверь|посмотри) названия на английском|(?:check|show) (?:the )?(?:english|exact|original) (?:names|titles))[.!?]*$/iu.test(text.trim());
}

export const calendarCancellationMessages = {
  ru: {
    scope: 'Укажи, какие встречи отменить. Напиши часть названия и дату или диапазон, например «с 2026-12-01 по 2026-12-07».',
    dates: 'За какой период отменить встречи? Напиши «сегодня», «завтра» или диапазон из будущих дат до 31 дня.',
    missing: (from: string, to: string) => `В Google Calendar с ${from} по ${to} подходящих встреч нет. Уточни даты или часть названия.`,
    found: 'Нашёл в Google Calendar',
    titleOutsideScope: 'Этого названия нет среди подходящих встреч. Если задача изменилась, напиши новый запрос целиком.',
    protected: 'Повторы и встречи с ограничениями можно проверить и отменить в Google Calendar',
    tooMany: 'Укажи более короткий период. В одном подтверждении можно отменить до восьми встреч.',
    incomplete: 'Google Calendar вернул неполный список. Укажи более короткий период и повтори запрос.',
  },
  kk: {
    scope: 'Қай кездесулерді болдырмау керек? Атауының бір бөлігін және күнін немесе күндер аралығын жаз.',
    dates: 'Кездесулерді қай күндерде болдырмау керек? «Бүгін», «ертең» немесе 31 күнге дейінгі аралықты жаз.',
    missing: (from: string, to: string) => `Google Calendar жүйесінде ${from} мен ${to} аралығында сәйкес кездесулер табылмады. Күнін не атауын нақтыла.`,
    found: 'Google Calendar жүйесінен табылды',
    titleOutsideScope: 'Бұл атау сәйкес кездесулер тізімінде жоқ. Тапсырма өзгерсе, жаңа сұрауды толық жаз.',
    protected: 'Қайталанатын және шектеулі кездесулерді Google Calendar жүйесінде қарап, болдырмауға болады',
    tooMany: 'Қысқарақ аралықты жаз. Бір растауда сегізге дейін кездесуді болдырмауға болады.',
    incomplete: 'Google Calendar толық тізім бермеді. Қысқарақ аралықты жазып, қайталап көр.',
  },
  en: {
    scope: 'Which meetings should I cancel? Give me part of the title and a date or date range.',
    dates: 'What dates should I cancel? Say “today,” “tomorrow,” or give a date range of up to 31 days.',
    missing: (from: string, to: string) => `I found no matching meetings in Google Calendar from ${from} through ${to}. Try another date range or title.`,
    found: 'Found in Google Calendar',
    titleOutsideScope: 'That title is outside the current selection. If your request changed, send the full new request.',
    protected: 'Review and cancel recurring or restricted meetings in Google Calendar',
    tooMany: 'Choose a shorter date range. A single confirmation covers up to eight meetings.',
    incomplete: 'Google Calendar returned an incomplete list. Choose a shorter date range and retry.',
  },
};
