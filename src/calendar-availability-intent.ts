import { taskGroupDay } from './recent-task-group.js';
import { extractCalendarDay } from './task-due-date.js';

type Language = 'en' | 'ru' | 'kk';
export type CalendarAvailabilityIntent = { kind: 'free' | 'meet'; language: Language; details: string };
type GroupCalendarAvailabilityIntent = { language: Language; details: string; guestCount: number | null; missingCount?: true };

type Opening = Omit<CalendarAvailabilityIntent, 'details'> & { phrase: RegExp; atEnd?: true };

const openings: Opening[] = [
  { kind: 'meet', language: 'ru', phrase: /^(?:подбери|предложи|найди|поищи)\s+(?:(?:(?:свободное|удобное)\s+)?время|(?:несколько\s+)?вариантов?\s+времени|варианты|слоты)\s+(?:для\s+встречи|на\s+встречу)(?=\s|[,.:]|$)/iu },
  { kind: 'meet', language: 'en', phrase: /^(?:suggest|find|propose|pick)\s+(?:(?:me|some)\s+)?(?:(?:available|free|possible)\s+)?(?:times?|slots?)\s+for\s+(?:(?:a|the)\s+)?meeting(?=\s|[,.:]|$)/iu },
  { kind: 'meet', language: 'kk', phrase: /(?:кездесуіне|кездесуге|кездесуі\s+үшін)(?=\s|[,.:]|$).*?(?:\s+(?:қолайлы|бос))?\s+уақыт\s+(?:ұсын|таңда|тап)(?:шы|ші|ыңыз|іңіз)?$/iu, atEnd: true },
  { kind: 'meet', language: 'kk', phrase: /^(?:кездесуге|кездесу\s+үшін)\s+(?:(?:қолайлы|бос)\s+)?уақыт\s+(?:ұсын|таңда|тап)(?:шы|ші|ыңыз|іңіз)?(?=\s|[,.:]|$)/iu },
  { kind: 'free', language: 'ru', phrase: /^(?:(?:когда|во сколько)\s+я\s+(?:буду\s+)?свобод(?:ен|на)|есть\s+ли\s+у\s+меня\s+свободное\s+время|(?:найди|покажи|подбери|поищи)(?:\s+мне)?\s+(?:свободное\s+время|свободные\s+(?:слоты|окна|интервалы)))(?=\s|[,.:]|$)/iu },
  { kind: 'free', language: 'en', phrase: /^(?:(?:when|what time)\s+(?:am I|will I be)\s+(?:free|available)|(?:show|find|list)(?:\s+me)?(?:\s+(?:my|some))?\s+(?:free|available)\s+(?:slots|times?|windows))(?=\s|[,.:]|$)/iu },
  { kind: 'free', language: 'kk', phrase: /^(?:(?:мен\s+)?(?:қашан|қай\s+уақытта)\s+бос(?:пын|\s+боламын)?|бос\s+уақыт\s+(?:тап|көрсет|ұсын)(?:шы|ші|ыңыз|іңіз)?)(?=\s|[,.:]|$)/iu },
  { kind: 'free', language: 'kk', phrase: /(?:^|\s)(?:(?:мен\s+)?(?:қашан|қай\s+уақытта)\s+бос(?:пын|\s+боламын)?|бос\s+уақыт\s+(?:тап|көрсет|ұсын)(?:шы|ші|ыңыз|іңіз)?)$/iu, atEnd: true },
];

const groupOpenings: Readonly<Record<Language, RegExp>> = {
  ru: /^(?:подбери|предложи|найди|поищи)\s+(?:(?:(?:свободное|удобное)\s+)?время|(?:несколько\s+)?вариантов?\s+времени|варианты|слоты)\s+(?:для\s+групповой\s+встречи|на\s+групповую\s+встречу)(?=\s|[,.:]|$)/iu,
  en: /^(?:suggest|find|propose|pick)\s+(?:(?:me|some)\s+)?(?:(?:available|free|possible)\s+)?(?:times?|slots?)\s+for\s+(?:(?:a|the)\s+)?group\s+meeting(?=\s|[,.:]|$)/iu,
  kk: /^топтық\s+(?:кездесуге|кездесу\s+үшін)\s+(?:(?:қолайлы|бос)\s+)?уақыт\s+(?:ұсын|таңда|тап)(?:шы|ші|ыңыз|іңіз)?(?=\s|[,.:]|$)/iu,
};

function countedGuests(prefix: string, countAndNoun: string) {
  const clause = `${countAndNoun}(?=\\s|[,.:!?;]|$)`;
  return {
    opening: new RegExp(`^${prefix}${clause}`, 'iu'),
    repeated: new RegExp(`(?<![\\p{L}\\p{N}_])${clause}`, 'iu'),
  };
}

const guestClauses = {
  ru: countedGuests(String.raw`(?:с|для|на)\s+`, String.raw`(\d{1,2}|дв(?:а|ое|ух|умя)|три|тр(?:емя|[её]х|ое)|четыр(?:е|ьмя|[её]х)|пят(?:ь|ью|и))\s+гост(?:ь|я|ей|ями)`),
  en: countedGuests(String.raw`(?:with|for)\s+`, String.raw`(\d{1,2}|two|three|four|five)\s+guests?`),
  kk: countedGuests('', String.raw`(\d{1,2}|екі|үш|төрт|бес)\s+қонақ(?:қа|пен)?`),
};

const guestNumbers: Readonly<Partial<Record<string, number>>> = {
  two: 2, three: 3, four: 4, five: 5, екі: 2, екеу: 2, үш: 3, үшеу: 3, төрт: 4, төртеу: 4, бес: 5, бесеу: 5,
  два: 2, двое: 2, двух: 2, двумя: 2, три: 3, тремя: 3, трех: 3, трое: 3,
  четыре: 4, четверо: 4, четырьмя: 4, четырех: 4, пять: 5, пятеро: 5, пятью: 5, пяти: 5,
};
const guestNoun = String.raw`(?:guests?|гост(?:ь|и|я|ей|ям|ями|ях|ем|ю)|қонақ(?:тар(?:ға|мен|ды)?|қа|пен)?)`;
const guestAnswer = new RegExp(String.raw`^([^\s.!]+)(?:\s+${guestNoun})?[.!]?$`, 'iu');
const guestMention = new RegExp(
  String.raw`(?<![\p{L}\p{N}_])(?:${guestNoun}|persons?|people|participants?|attendees?|invitees?|folks|colleagues?|teammates?|team\s+members?|человек(?:а|ом)?|люд(?:и|ей|ьми)|участни[кц][\p{L}]*|коллег[\p{L}]*|адам(?:дар|ға|мен)?|қатысушы(?:лар|ға|мен)?)(?![\p{L}\p{N}_])`, 'iu',
);

function validGuestCount(value: string): number | null {
  const normalized = value.toLowerCase().replaceAll('ё', 'е');
  const count = /^\d{1,2}$/u.test(normalized) ? Number(normalized) : guestNumbers[normalized];
  return typeof count === 'number' && count >= 2 && count <= 5 ? count : null;
}

export function groupGuestCountAnswer(text: string): number | null {
  const answer = text.trim().normalize('NFC');
  if (answer.length > 32 || /[\p{Cc}\p{Cf}]/u.test(answer)) return null;
  const count = guestAnswer.exec(answer)?.[1];
  return count && !/^0/u.test(count) ? validGuestCount(count) : null;
}

const kazakhMeetingTail = /(?:\s+(?:қолайлы|бос))?\s+уақыт\s+(?:ұсын|таңда|тап)(?:шы|ші|ыңыз|іңіз)?$/iu;
const quoted = /"[^"\r\n]*"|«[^»\r\n]*»|“[^”\r\n]*”|„[^“\r\n]*“/gu;
const negation = /(?:^|[^\p{L}])(?:not|never|don['’]?t|do\s+not|не|без|емес|жоқ)(?=$|[^\p{L}])/iu;
const extraAction = /(?:(?:^|[\s,;.!?])(?:and|then|also|и|потом|затем|сосын|және)\s+|[,;.!?]\s*)(?:add|book|cancel|change|create|delete|invite|move|reserve|reschedule|schedule|send|добавь|забронируй|запиши|измени|отмени|отправь|перенеси|пригласи|создай|удали|ауыстыр|жой|жібер|жоспарла|қос|құр|шақыр)(?=$|[^\p{L}])/iu;
const kazakhExtraAction = /(?:^|\s)(?:сосын|содан\s+кейін|және)\s+[^«»"“”]*?\s(?:ауыстыр|жой|жібер|жоспарла|қос|құр|шақыр)(?:ыңыз|іңіз|шы|ші)?(?=$|[^\p{L}])/iu;
const alternatives = /(?:^|[^\p{L}])(?:or|либо|или|немесе|әлде)(?=$|[^\p{L}])/iu;
const weekday = /(?:^|[^\p{L}])(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday|воскресенье|понедельник|вторник|сред[ау]|четверг|пятниц[ау]|суббот[ау]|жексенбі(?:ге)?|дүйсенбі(?:ге)?|сейсенбі(?:ге)?|сәрсенбі(?:ге)?|бейсенбі(?:ге)?|жұма(?:ға)?|сенбі(?:ге)?)(?=$|[^\p{L}])/iu;
const clock = '\\d{1,2}(?:[:.]\\d{2})?';
const windowPhrase = new RegExp(
  `(?<![\\p{L}\\p{N}:.-])(?:(?:from|between|с)\\s+)?(${clock})(?:\\s*(?:-|–|—)\\s*|,?\\s+(?:to|and|до)\\s+|[ -]?(?:ден|дан|тен|тан)\\s+)(${clock})(?:[ -]?(?:ге|ға|ке|қа)\\s+дейін)?(?![\\p{L}\\p{N}:.-])`,
  'giu',
);

const spokenHours: Readonly<Partial<Record<string, number>>> = {
  'half an hour': 30, 'an hour': 60, 'one hour': 60, 'two hours': 120, 'a quarter of an hour': 15,
  'полчаса': 30, 'пол часа': 30, 'час': 60, 'один час': 60, 'два часа': 120,
  'жарты сағат': 30, 'жарты сағатқа': 30, 'бір сағат': 60, 'бір сағатқа': 60, 'екі сағат': 120, 'екі сағатқа': 120,
};
const spokenMinutes: Readonly<Partial<Record<string, number>>> = {
  fifteen: 15, thirty: 30, 'forty five': 45, 'forty-five': 45, sixty: 60, ninety: 90,
  пятнадцать: 15, тридцать: 30, 'сорок пять': 45, шестьдесят: 60, девяносто: 90,
  'он бес': 15, отыз: 30, 'қырық бес': 45, алпыс: 60, тоқсан: 90,
};
const alternation = (terms: object) => Object.keys(terms).sort((left, right) => right.length - left.length).join('|');
const minuteUnit = '(?:минут(?:ы|а|тық|қа)?|мин\\.?|minutes?|mins?\\.?)';
const durationPhrase = new RegExp(`(?<![\\p{L}\\p{N}:.-])(?:(?:for|на)\\s+)?(?:(?<minutes>\\d{1,3}|${alternation(spokenMinutes)})\\s+${minuteUnit}|(?<hours>${alternation(spokenHours)}))(?![\\p{L}\\p{N}_])`, 'giu');

function maskQuotes(text: string): string {
  return text.replace(quoted, (value) => '\uE000'.repeat(value.length));
}

function trimPunctuation(text: string): string {
  return text.replace(/^[\s,:]+|[\s,:]+$/gu, '');
}

export function calendarAvailabilityIntent(text: string): CalendarAvailabilityIntent | null {
  const message = calendarRequest(text);
  if (!message || hasUnrelatedAction(message.authored)) return null;
  const { request, authored } = message;
  for (const { kind, language, phrase, atEnd } of openings) {
    const start = phrase.exec(authored);
    if (!start) continue;
    // Kazakh can put the request verb last. Keep the title and all parameters ahead of it.
    const details = atEnd && kind === 'meet'
      ? request.slice(0, kazakhMeetingTail.exec(authored)?.index)
      : atEnd ? request.slice(0, start.index) : request.slice(start[0].length);
    return { kind, language, details: trimPunctuation(details) };
  }
  return null;
}

function calendarRequest(text: string): { request: string; authored: string } | null {
  if (!text || text.length > 420 || /[\p{Cc}\p{Cf}]/u.test(text.trim())) return null;
  const request = text.normalize('NFC').trim().replace(/^(?:please|пожалуйста|өтінемін)[, ]+|[.!?]+$/giu, '').trim();
  return { request, authored: maskQuotes(request) };
}

function hasUnrelatedAction(authored: string): boolean {
  return negation.test(authored) || extraAction.test(authored) || kazakhExtraAction.test(authored);
}

function mentionsGuests(authoredDetails: string): boolean {
  if (guestMention.test(authoredDetails)) return true;
  // A bare qualifier such as "with Asan" or "for 3" can otherwise become the meeting title.
  const outsideSchedule = authoredDetails.replace(windowPhrase, '').replace(durationPhrase, '').trim();
  return /^(?:for|с|для)(?=\s|$)|(?<![\p{L}\p{N}_])(?:with|вместе\s+с)(?=\s|$)/iu.test(outsideSchedule)
    || /(?<![\p{L}\p{N}_])(?:for|с|для)\s+\d+(?![\p{L}\p{N}_])/iu.test(outsideSchedule);
}

export function groupCalendarAvailabilityIntent(text: string): GroupCalendarAvailabilityIntent | null {
  const message = calendarRequest(text);
  if (!message) return null;
  const { request, authored } = message;
  for (const language of ['ru', 'en', 'kk'] as const) {
    const group = groupOpenings[language].exec(authored);
    const single = openings.find((opening) => opening.language === language && opening.kind === 'meet' && !opening.atEnd);
    const start = group ?? single?.phrase.exec(authored);
    if (!start) continue;

    const rest = trimPunctuation(request.slice(start[0].length));
    const authoredRest = maskQuotes(rest);
    const guests = guestClauses[language].opening.exec(authoredRest);
    if (!group && !guests) continue;
    const unrelated = hasUnrelatedAction(authored);
    if (!guests) return { language, guestCount: null, details: unrelated ? '' : rest,
      ...(!unrelated && !mentionsGuests(authoredRest) ? { missingCount: true } : {}) };

    const details = trimPunctuation(rest.slice(guests[0].length));
    const authoredDetails = maskQuotes(details);
    const ambiguousCount = /^(?:(?:or|либо|или|немесе|әлде)\s+|[-–—])/iu.test(authoredDetails)
      || guestClauses[language].repeated.test(authoredDetails);
    const guestCount = ambiguousCount ? null : validGuestCount(guests[1]!);
    return { language, guestCount, details: unrelated ? '' : details };
  }
  return null;
}

export function groupAvailabilityArguments(intent: GroupCalendarAvailabilityIntent, receivedAt: string, timezone: string): string | null {
  if (intent.guestCount === null) return null;
  const argumentsForMeeting = availabilityArguments({ kind: 'meet', language: intent.language, details: intent.details }, receivedAt, timezone);
  return argumentsForMeeting ? `${intent.guestCount} ${argumentsForMeeting}` : null;
}

export function missingGroupGuestCountWindow(intent: GroupCalendarAvailabilityIntent, receivedAt: string, timezone: string): string | null {
  if (intent.guestCount !== null || !intent.missingCount) return null;
  return availabilityArguments({ kind: 'meet', language: intent.language, details: intent.details }, receivedAt, timezone);
}

function readClock(value: string): string | null {
  const [hours, minutes = '00'] = value.split(/[.:]/u);
  if (hours === undefined || Number(hours) > 23 || Number(minutes) > 59) return null;
  if (/^\d{1,2}$/u.test(value) && Number(hours) > 0 && Number(hours) <= 12) return null;
  return `${hours.padStart(2, '0')}:${minutes}`;
}

function validDuration(match: RegExpMatchArray): number | null {
  const raw = (match.groups?.minutes ?? match.groups?.hours ?? '').toLowerCase().replace(/\s+/gu, ' ');
  const minutes = /^\d+$/u.test(raw) ? Number(raw) : (match.groups?.hours ? spokenHours : spokenMinutes)[raw];
  return minutes !== undefined && minutes >= 15 && minutes <= 120 && minutes % 15 === 0 ? minutes : null;
}

function dayFrom(text: string, receivedAt: string, timezone: string): string | null {
  const candidate = trimPunctuation(text).replace(/^(?:on|на|в)\s+/iu, '').trim();
  return taskGroupDay(candidate, receivedAt, timezone);
}

function trimTitle(value: string, receivedAt: string, timezone: string): string | null {
  if (weekday.test(maskQuotes(value)) || extractCalendarDay(value, receivedAt, timezone).kind !== 'none') return null;
  const title = trimPunctuation(value).replace(/^(?:called|named|под\s+названием)\s+/iu, '')
    .replace(/\s+(?:кездесуі\s+үшін|кездесуіне|кездесуге)$/iu, '').trim();
  const unwrapped = /^"([^"]+)"$|^«([^»]+)»$|^“([^”]+)”$|^„([^“]+)“$/u.exec(title)?.slice(1).find(Boolean) ?? title;
  return unwrapped && unwrapped.length <= 120 && /[\p{L}\p{N}]/u.test(unwrapped) ? unwrapped : null;
}

function dayWithTitle(prefix: string, suffix: string, receivedAt: string, timezone: string): { day: string; title: string } | null {
  if (extractCalendarDay(prefix, receivedAt, timezone).kind === 'ambiguous') return null;
  const day = dayFrom(prefix, receivedAt, timezone);
  if (day) {
    const titleMarker = /^(?:for\s+(?:(?:a|the)\s+)?(?:meeting\s+)?|для\s+встречи\s+|на\s+встречу\s+)?(.+)$/iu.exec(suffix);
    const title = titleMarker?.[1] && trimTitle(titleMarker[1], receivedAt, timezone);
    return title ? { day, title } : null;
  }
  if (suffix) return null;
  for (const split of maskQuotes(prefix).matchAll(/[\s,]+/gu)) {
    const title = trimTitle(prefix.slice(0, split.index), receivedAt, timezone);
    if (!title) continue;
    const found = dayFrom(prefix.slice(split.index + split[0].length), receivedAt, timezone);
    if (found) return { day: found, title };
  }
  return null;
}

export function availabilityArguments(intent: CalendarAvailabilityIntent, receivedAt: string, timezone: string): string | null {
  const text = intent.details;
  const authored = maskQuotes(text);
  if (alternatives.test(authored)) return null;
  const windows = [...authored.matchAll(windowPhrase)];
  const lengths = [...authored.matchAll(durationPhrase)];
  if (windows.length > 1 || lengths.length > 1) return null;
  const [window] = windows;
  const [length] = lengths;
  if (intent.kind === 'meet' && (!window || !length)) return null;
  const from = window?.[1] ? readClock(window[1]) : '09:00';
  const to = window?.[2] ? readClock(window[2]) : '18:00';
  const duration = length ? validDuration(length) : 30;
  if (!from || !to || from >= to || !duration) return null;
  const clockMinutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
  if (clockMinutes(to) - clockMinutes(from) > 12 * 60) return null;

  const end = window ? window.index + window[0].length : 0;
  if (length && (length.index < end || (window && trimPunctuation(text.slice(end, length.index))))) return null;
  const before = trimPunctuation(text.slice(0, window?.index ?? length?.index ?? text.length));
  const afterAt = length ? length.index + length[0].length : window ? end : text.length;
  const after = trimPunctuation(text.slice(afterAt));
  const windowAndDuration = `${from}-${to} ${duration}`;
  if (intent.kind === 'meet') {
    const chosen = dayWithTitle(before, after, receivedAt, timezone);
    return chosen ? `${chosen.day} ${windowAndDuration} ${chosen.title}` : null;
  }
  const day = after ? null : dayFrom(before, receivedAt, timezone);
  return day ? `${day} ${windowAndDuration}` : null;
}
