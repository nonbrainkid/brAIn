import { activeExchangeMinutes } from './agent-contracts.js';

export interface MeetingTimeEvidenceInput {
  scheduledAt: string | null;
  evidence?: {
    source: 'current' | 'earlier' | 'user-history' | 'forwarded' | 'continued';
    quote: string;
    historyIndex?: number;
    referenceQuote?: string;
  };
  timezone: string;
  now: string;
  currentText?: string;
  earlierText?: string;
  earlierReceivedAt?: string;
  conversation?: readonly { role: 'user' | 'assistant'; text: string; receivedAt: string }[];
  forwardedText?: string;
  /**
   * A previewed multi-entry plan may take one entry's clock from the current answer and the
   * others from the earlier request being clarified. The earlier quote must still match exactly.
   */
  allowDifferentCurrentClock?: boolean;
  /**
   * The author's last completed write: the request time of the newest action that was written (or sent) to their workspace.
   * A 'continued' clock must come from a later turn. Undefined means unknown, and then nothing is continued.
   */
  lastWriteRequestAt?: number;
}

type Clock = { hour: number; minute: number; range?: true };
type Candidate = { start: number; length: number } & (Clock | { relativeMinutes: number });

const numbers = new Map<string, number>();
const englishUnits = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const russianUnits = ['ноль', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять', 'десять', 'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать', 'шестнадцать', 'семнадцать', 'восемнадцать', 'девятнадцать'];
const kazakhUnits = ['нөл', 'бір', 'екі', 'үш', 'төрт', 'бес', 'алты', 'жеті', 'сегіз', 'тоғыз'];
for (let value = 0; value < 60; value++) {
  numbers.set(String(value), value);
  if (value < 10) numbers.set(`0${value}`, value);
  const english = value < 20 ? englishUnits[value] : `${['', '', 'twenty', 'thirty', 'forty', 'fifty'][Math.floor(value / 10)]}${value % 10 ? ` ${englishUnits[value % 10]}` : ''}`;
  const russian = value < 20 ? russianUnits[value] : `${['', '', 'двадцать', 'тридцать', 'сорок', 'пятьдесят'][Math.floor(value / 10)]}${value % 10 ? ` ${russianUnits[value % 10]}` : ''}`;
  const kazakh = value < 10 ? kazakhUnits[value] : `${['', 'он', 'жиырма', 'отыз', 'қырық', 'елу'][Math.floor(value / 10)]}${value % 10 ? ` ${kazakhUnits[value % 10]}` : ''}`;
  for (const word of [english, russian, kazakh]) if (word) numbers.set(word, value);
}
numbers.set('две', 2);
numbers.set('одну', 1);
numbers.set('одна', 1);
numbers.set('час', 1);

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const numberPattern = (maximum: number) => `(?:${[...numbers].filter(([, value]) => value <= maximum).map(([word]) => word).sort((a, b) => b.length - a.length).map(word => escape(word).replaceAll(' ', '[ -]+')).join('|')})`;
const HOUR = numberPattern(23);
const MINUTE = numberPattern(59);
const DURATION = numberPattern(24);
const QUALIFIER = '(?:a\\.?m\\.?|p\\.?m\\.?|in the morning|in the afternoon|in the evening|at night|morning|afternoon|evening|утра|утром|дня|днем|днём|вечера|вечером|ночи|ночью|таңғы|таңертең|түскі|түстен кейін|кешкі|кешке|түнгі|түнде)';
const KAZAKH_CASE = '-?(?:да|де|та|те|ға|ге|қа|ке)';
const EDGE = '[\\p{L}\\p{N}:_-]';
const pattern = (body: string) => new RegExp(`(?<!${EDGE})${body}(?!${EDGE})`, 'giu');
// A label colon after a clock ("08:00-10:00: Exam") ends the expression; a colon before digits is a seconds field.
const labelPattern = (body: string) => new RegExp(`(?<!${EDGE})${body}(?![\\p{L}\\p{N}_-]|:\\p{N})`, 'giu');
const RANGE_DASH = '\\s*[-‐‑–—]\\s*';
const CLOCK_RANGE = `([0-2]?\\d):([0-5]\\d)${RANGE_DASH}(?:[0-2]?\\d):(?:[0-5]\\d)`;
const edgeAfter = (source: string, index: number) => /[\p{L}\p{N}_-]/u.test(source[index] ?? '')
  || (source[index] === ':' && /\p{N}/u.test(source[index + 1] ?? ''));
const number = (value: string | undefined) => value === undefined ? undefined : numbers.get(value.toLowerCase().replaceAll('-', ' ').replace(/\s+/g, ' ').trim());
const ENGLISH_MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
const RUSSIAN_MONTH = '(?:январ|феврал|апрел|июн|июл|сентябр|октябр|ноябр|декабр)(?:ь|я|е|ю|ем|ём)|март(?:а|е|у|ом)?|ма(?:й|я|е|ю|ем)|август(?:а|е|у|ом)?';
const KAZAKH_MONTH = '(?:қаңтар|ақпан|наурыз|сәуір|мамыр|маусым|шілде|тамыз|қыркүйек|қазан|қараша|желтоқсан)(?:ның|нің|дың|дің|тың|тің|ға|ге|қа|ке|да|де|та|те|дан|ден|тан|тен|ы|і|сы|сі|дағы|дегі|сына|сіне|сының|сінің)?';
const MONTH = `(?:${ENGLISH_MONTH}|${RUSSIAN_MONTH}|${KAZAKH_MONTH})`;
const ENGLISH_ORDINAL = '(?:(?:twenty|thirty)[ -])?(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth)|tenth|eleventh|twelfth|thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|twentieth|thirtieth';
const RUSSIAN_ORDINAL = '(?:(?:двадцать|тридцать)\\s+)?(?:перв|втор|трет|треть|четв[её]рт|пят|шест|седьм|восьм|девят|десят|одиннадцат|двенадцат|тринадцат|четырнадцат|пятнадцат|шестнадцат|семнадцат|восемнадцат|девятнадцат|двадцат|тридцат)(?:ое|ого|ому|ый|ой|ий|ье|ьего|ьему|е|его|ему)';
const CALENDAR_DAY = `(?:[0-3]?\\d(?:st|nd|rd|th)?|${numberPattern(31)}|${ENGLISH_ORDINAL}|${RUSSIAN_ORDINAL})`;
const russianOrdinalHours = new Map([
  ['первого', 1], ['второго', 2], ['третьего', 3], ['четвертого', 4], ['четвёртого', 4], ['пятого', 5], ['шестого', 6],
  ['седьмого', 7], ['восьмого', 8], ['девятого', 9], ['десятого', 10], ['одиннадцатого', 11], ['двенадцатого', 12],
]);
const ORDINAL_HOUR = `(?:${[...russianOrdinalHours.keys()].sort((a, b) => b.length - a.length).join('|')})`;
const RUSSIAN_HALF = '(?:половин(?:а|е|у)\\s+|пол[- ]?)';

function calendarSpans(text: string): { start: number; end: number }[] {
  // Day/month context owns its number even after a clock-like preposition ("к
  // 20 ноября", "at six November"). A separate HH:mm expression stays outside
  // this span, including "20 November at 20:00". Colon boundaries prevent the
  // minutes of a real clock from being reinterpreted as a calendar day.
  const date = `(?:(?:${RUSSIAN_HALF})?${CALENDAR_DAY}(?:${KAZAKH_CASE})?\\s*${MONTH}|${MONTH}\\s+${CALENDAR_DAY}|\\d{1,2}[./]\\d{1,2}(?:[./]\\d{2,4})?)`;
  const prefix = '(?:(?:at|в|к|сағат(?:та|қа)?)(?:\\s+|(?=\\d)))?';
  return [...text.matchAll(pattern(`${prefix}${date}`))].map(match => ({ start: match.index, end: match.index + match[0].length }));
}

function qualify(hour: number, minute: number, qualifier?: string): Clock | undefined {
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return undefined;
  if (!qualifier) return { hour, minute };
  if (hour > 12) return undefined;
  const word = qualifier.toLowerCase().replaceAll('.', '');
  if (/^(?:am|in the morning|morning|утра|утром|таңғы|таңертең)$/.test(word)) return { hour: hour % 12, minute };
  if (/^(?:at night|ночи|ночью|түнгі|түнде)$/.test(word)) return hour === 12 || hour < 6 ? { hour: hour % 12, minute } : undefined;
  return { hour: hour % 12 + 12, minute };
}

function russianBeforeHour(next: number, minute: number, qualifier?: string): Clock | undefined {
  const hour = next === 1 ? 12 : (next + 23) % 24;
  const word = qualifier?.toLowerCase().replaceAll('.', '');
  // Russian half-next and quarter-to use the completed hour. These bounded
  // boundary cases distinguish half past midnight/noon and the hour before
  // midnight/noon without guessing an unstated daypart.
  if (word && /^(?:at night|ночи|ночью|түнгі|түнде)$/.test(word) && (hour === 10 || hour === 11)) return { hour: hour + 12, minute };
  if (word && /^(?:дня|днем|днём)$/.test(word)) {
    if (next === 12) return { hour: 11, minute };
    if (next > 6) return undefined;
  }
  return qualify(hour, minute, qualifier);
}

function candidates(text: string, allowShort: boolean, allowRelative: boolean): Candidate[] {
  const result: Candidate[] = [];
  const invalid: { start: number; length: number }[] = [];
  const collect = (expression: RegExp, read: (match: RegExpExecArray) => Clock | { relativeMinutes: number } | undefined) => {
    for (const match of text.matchAll(expression)) {
      const clock = read(match);
      if (clock) result.push({ ...clock, start: match.index, length: match[0].length });
      else invalid.push({ start: match.index, length: match[0].length });
    }
  };
  const clock = (hour: string | undefined, minute?: string, qualifier?: string) => {
    const h = number(hour);
    const m = minute === undefined ? 0 : number(minute);
    return h === undefined || m === undefined ? undefined : qualify(h, m, qualifier);
  };

  // An explicit HH:mm–HH:mm interval authorizes only its start clock. Its end is never a separate start.
  collect(labelPattern(CLOCK_RANGE), match => {
    const start = clock(match[1], match[2]);
    return start && { ...start, range: true as const };
  });
  collect(labelPattern(`([0-2]?\\d):([0-5]\\d)(?:${KAZAKH_CASE})?(?:\\s*(${QUALIFIER}))?`), match => clock(match[1], match[2], match[3]));
  collect(pattern(`(?:at|в|к|сағат(?:та|қа)?)(?:\\s+|(?=\\d))(${HOUR})(?::([0-5]\\d)|\\s+(${MINUTE}))?(?:${KAZAKH_CASE})?(?:\\s*(${QUALIFIER}))?`), match => clock(match[1], match[2] ?? match[3], match[4]));
  collect(pattern(`(${HOUR})(?::([0-5]\\d)|\\s+(${MINUTE}))?\\s*(${QUALIFIER})`), match => clock(match[1], match[2] ?? match[3], match[4]));
  collect(pattern(`(${QUALIFIER})\\s+(?:(?:at|в|сағат)\\s+)?(${HOUR})(?::([0-5]\\d)|\\s+(${MINUTE}))?(?:${KAZAKH_CASE})?`), match => clock(match[2], match[3] ?? match[4], match[1]));
  collect(pattern(`(${HOUR})(?:${KAZAKH_CASE})`), match => clock(match[1]));
  collect(pattern(`(?:at\\s+)?(half|quarter) past (${HOUR})(?:\\s*(${QUALIFIER}))?`), match => clock(match[2], match[1]?.toLowerCase() === 'half' ? '30' : '15', match[3]));
  collect(pattern(`(?:at\\s+)?quarter to (${HOUR})(?:\\s*(${QUALIFIER}))?`), match => {
    const next = clock(match[1], '00', match[2]);
    return next && { hour: (next.hour + 23) % 24, minute: 45 };
  });
  collect(pattern(`(?:сағат\\s+)?(${HOUR})\\s+жарым(?:${KAZAKH_CASE})?(?:\\s*(${QUALIFIER}))?`), match => clock(match[1], '30', match[2]));
  collect(pattern(`(?:в\\s+)?${RUSSIAN_HALF}(${ORDINAL_HOUR})(?:\\s*(${QUALIFIER}))?`), match => {
    const next = russianOrdinalHours.get(match[1]?.toLowerCase() ?? '');
    return next === undefined ? undefined : russianBeforeHour(next, 30, match[2]);
  });
  collect(pattern(`(?:в\\s+)?без\\s+четверти\\s+(${HOUR})(?:\\s*(${QUALIFIER}))?`), match => {
    const next = number(match[1]);
    return next === undefined ? undefined : russianBeforeHour(next, 45, match[2]);
  });
  collect(pattern('(?:noon|midday|полдень|полудень|түсте)'), () => ({ hour: 12, minute: 0 }));
  collect(pattern('(?:midnight|полночь|түн ортасы|түн ортасында)'), () => ({ hour: 0, minute: 0 }));

  // A bare hour is meaningful only as the entire answer to a linked clarification.
  if (allowShort) collect(new RegExp(`^\\s*(${HOUR})(?::([0-5]\\d)|\\s+(${MINUTE}))?(?:\\s*(${QUALIFIER}))?[.!]?\\s*$`, 'giu'), match => clock(match[1], match[2] ?? match[3], match[4]));
  if (allowRelative) {
    collect(pattern(`in\\s+(${DURATION}|an?|half an?)\\s+hours?`), match => {
      const token = match[1]?.toLowerCase();
      const value = token === 'a' || token === 'an' ? 1 : token?.startsWith('half') ? 0.5 : number(token);
      return value === undefined || value <= 0 ? undefined : { relativeMinutes: value * 60 };
    });
    collect(pattern(`через\\s+(?:(${DURATION})\\s+час(?:а|ов)?|(полчаса|час))`), match => {
      const token = (match[1] ?? match[2])?.toLowerCase();
      const value = token === 'полчаса' ? 0.5 : token === 'час' ? 1 : number(token);
      return value === undefined || value <= 0 ? undefined : { relativeMinutes: value * 60 };
    });
    collect(pattern(`(${DURATION}|жарты)\\s+сағат(?:тан)?\\s+кейін`), match => {
      const value = match[1]?.toLowerCase() === 'жарты' ? 0.5 : number(match[1]);
      return value === undefined || value <= 0 ? undefined : { relativeMinutes: value * 60 };
    });
  }
  // A qualified expression owns its contained unqualified fragment: "evening
  // at six" must not independently authorize 06:00 through its "at six" suffix.
  return result.filter(candidate => !invalid.some(other => other.start < candidate.start + candidate.length && other.start + other.length > candidate.start)
    && !result.some(other => other !== candidate && other.start <= candidate.start && other.start + other.length >= candidate.start + candidate.length && other.length > candidate.length));
}

function sameTimeReference(text: string): boolean {
  return pattern('(?:(?:at|to|for|on) (?:exactly |precisely |just )?(?:that|this|the same) (?:same )?time|(?:that|this|the) same (?:time|hour)|same (?:time|hour)|(?:в|на) (?:это|то)(?: же)? (?:время|час)|в тот же час|на тот же час|к (?:этому|тому)(?: же)? времени|(?:сол|осы) (?:уақыт|сағат)(?:та|қа)|бұрынғы уақытта|дәл сол (?:кезде|уақытта|уақытқа))').test(text);
}

/** A time the author stated in a later user turn makes an older one stale: “that time” means the most recent time stated. */
function laterStatedTime(conversation: NonNullable<MeetingTimeEvidenceInput['conversation']>, index: number): boolean {
  return conversation.slice(index + 1).some((turn) => turn.role === 'user' && candidates(turn.text, false, true).length > 0);
}

/** A short reply that points back at the request being clarified: «там написано», “see above”. */
export const rereadReply = /^(?:(?:ну|так|да|но|ведь|блин|эм|ээ|well|but|it'?s|oh)[\s,]+)*(?:(?:там|тут|выше|в (?:сообщении|списке|тексте))(?: же| всё| все)? (?:написано|указано|есть|всё есть|все есть|сказано)|в сообщении|(?:я )?(?:же |уже )?(?:написал[аи]?|указал[аи]?)(?: (?:выше|там|время))?|см(?:отри)?\.? выше|читай выше|the times? (?:is|are) (?:in (?:my|the) message|above|there|listed)|(?:it|that)(?:'s| is) (?:written|listed|in the message|above|there)|(?:see|read|check|look) above|i (?:already )?(?:wrote|said|gave|listed) (?:it|them|the times?)(?: above)?|as (?:written|listed)(?: above)?|жоғарыда (?:жазылған|көрсетілген|бар)|хабарламада (?:бар|жазылған))[.!)\s]*$/iu;

function linkedAnswer(text: string | undefined): boolean {
  if (!text || text.length > 160) return false;
  if (rereadReply.test(text.trim())) return true;
  if (pattern('(?:add|create|schedule|book|organize|meeting|call|appointment)').test(text) || /(?:добав|созда|запланир|назнач|организ|встреч|звон|кездесу|қоңырау|жоспарла|тағайында)/iu.test(text)) return false;
  return sameTimeReference(text) || candidates(text, true, true).length > 0 || /(?:\d{4}-\d{2}-\d{2}|\b(?:today|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|yes|correct)\b|завтра|сегодня|послезавтра|понедельник|вторник|сред[ау]|четверг|пятниц[ау]|суббот[ау]|воскресенье|да[.!\s]*$|ертең|бүгін|дүйсенбі|сейсенбі|сәрсенбі|бейсенбі|жұма|сенбі|жексенбі|иә)/iu.test(text);
}

function isDataSpan(source: string, start: number, end: number): boolean {
  const quoted = /"[^"\r\n]*"|«[^»\r\n]*»|“[^”\r\n]*”|‘[^’\r\n]*’|`[^`]*`|(?<![\p{L}\p{N}])'[^'\r\n]+'(?![\p{L}\p{N}])/gu;
  for (const match of source.matchAll(quoted)) if (match.index < end && match.index + match[0].length > start) return true;
  const lineStart = source.lastIndexOf('\n', start - 1) + 1;
  return /(?:example|sample|quoted(?: text)?|title|body|пример|например|цитата|название|мысал|мысалы)\s*:\s*[^\n]*$/iu.test(source.slice(lineStart, start));
}

function directReference(source: string | undefined, quote: string | undefined): boolean {
  if (!source || !quote || quote.length > 220 || !sameTimeReference(quote)) return false;
  for (let offset = source.indexOf(quote); offset !== -1; offset = source.indexOf(quote, offset + 1)) {
    if (!isDataSpan(source, offset, offset + quote.length) && !/[\p{L}\p{N}_-]/u.test(source[offset - 1] ?? '') && !/[\p{L}\p{N}_-]/u.test(source[offset + quote.length] ?? '')) return true;
  }
  return false;
}

/**
 * Bounded clock evidence, not a general natural-language or intent verifier. Supports
 * HH:mm, AM/PM, qualified numeric/spoken EN/RU/KK hours (and simple minutes),
 * noon/midnight, half/quarter past/to, Russian половина/пол- + ordinal1–12
 * and без четверти + hour, Kazakh -да/-ға forms, and half or 1–24
 * relative hours. Unqualified hours mean their literal 24-hour value ("at six" = 06:00);
 * the guard never adds an unstated PM qualifier. Output must have zero seconds.
 * A source quote must be verbatim and a complete recognizable expression;
 * dates and embedded identifier fragments cannot supply a clock. Unsupported or
 * ambiguous forms fail closed so the caller can ask one time question. Only user
 * words authorize a clock; stored assistant/Notion times are never source text.
 */
export function hasSupportedMeetingTime(input: MeetingTimeEvidenceInput): boolean {
  const evidence = input.evidence;
  if (!evidence || typeof evidence.quote !== 'string' || !evidence.quote.trim() || evidence.quote.length > 220) return false;
  if (!input.scheduledAt || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(input.scheduledAt)) return false;
  const scheduled = Date.parse(input.scheduledAt);
  if (!Number.isFinite(scheduled) || scheduled % 60_000 !== 0) return false;

  let source: string | undefined;
  let reference: string | undefined;
  switch (evidence.source) {
    case 'current': source = input.currentText; reference = input.now; break;
    case 'earlier':
      if (!linkedAnswer(input.currentText)) return false;
      source = input.earlierText; reference = input.earlierReceivedAt; break;
    case 'forwarded': source = input.forwardedText; break;
    case 'user-history': {
      const index = evidence.historyIndex;
      if (!Number.isInteger(index) || index === undefined || index < 0 || index >= 12 || !input.conversation || input.conversation.length > 12) return false;
      const turn = input.conversation[index];
      if (!turn || turn.role !== 'user' || !directReference(input.currentText, evidence.referenceQuote)
        || laterStatedTime(input.conversation, index)) return false;
      source = turn.text;
      reference = turn.receivedAt;
      break;
    }
    case 'continued': {
      // A follow-up to the author's own unfinished request a moment ago keeps its clock: “add it with the room number”.
      const index = evidence.historyIndex;
      if (!Number.isInteger(index) || index === undefined || index < 0 || index >= 12 || !input.conversation
        || input.conversation.length > 12 || evidence.referenceQuote !== undefined) return false;
      const turn = input.conversation[index];
      const received = Date.parse(turn?.receivedAt ?? '');
      const age = Date.parse(input.now) - received;
      if (!turn || turn.role !== 'user' || !(age >= 0 && age <= activeExchangeMinutes * 60_000)
        || input.lastWriteRequestAt === undefined || !(received > input.lastWriteRequestAt)
        || laterStatedTime(input.conversation, index) || candidates(input.currentText ?? '', false, true).length > 0) return false;
      source = turn.text;
      reference = turn.receivedAt;
      break;
    }
    default: return false;
  }
  if (!source || source.length > 64_000 || !source.includes(evidence.quote)) return false;
  if (evidence.source !== 'user-history' && evidence.source !== 'continued'
    && (evidence.historyIndex !== undefined || evidence.referenceQuote !== undefined)) return false;

  let local: Clock;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: input.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(scheduled);
    local = { hour: Number(parts.find(part => part.type === 'hour')?.value), minute: Number(parts.find(part => part.type === 'minute')?.value) };
  } catch { return false; }
  const allowShort = evidence.source === 'current' && Boolean(input.earlierText?.trim()) && source.trim() === evidence.quote.trim();
  const clocks = candidates(evidence.quote, allowShort, evidence.source !== 'forwarded');
  const sourceClocks = candidates(source, allowShort, evidence.source !== 'forwarded');
  const dates = calendarSpans(source);
  if ((evidence.source === 'earlier' && !input.allowDifferentCurrentClock) || evidence.source === 'user-history') {
    const explicitCurrent = candidates(input.currentText ?? '', false, false);
    if (explicitCurrent.length && !explicitCurrent.some(candidate => 'hour' in candidate && candidate.hour === local.hour && candidate.minute === local.minute)) return false;
  }
  // Validate boundaries against the real source too: a quote of "15:00" must not
  // turn the suffix of an identifier such as "QA15:00" into time evidence.
  for (let offset = source.indexOf(evidence.quote); offset !== -1; offset = source.indexOf(evidence.quote, offset + 1)) {
    for (const candidate of clocks) {
      const start = offset + candidate.start;
      const end = start + candidate.length;
      if (dates.some(date => date.start < end && date.end > start)) continue;
      // The quote may omit an adjacent PM/daypart/minute qualifier. The entire
      // real source expression retains authority over every quoted fragment.
      const containing = sourceClocks.filter(other => other.start < end && other.start + other.length > start);
      if (!containing.length || containing.some(other => 'relativeMinutes' in other
        ? !('relativeMinutes' in candidate) || other.relativeMinutes !== candidate.relativeMinutes
        : !('hour' in candidate) || other.hour !== candidate.hour || other.minute !== candidate.minute)) continue;
      const suffix = new RegExp(`^${KAZAKH_CASE}(?!${EDGE})`, 'iu').exec(source.slice(end));
      const ownedSuffix = suffix && containing.some(other => other.start <= start && other.start + other.length >= end + suffix[0].length);
      // A quoted range start ("08:00" of "08:00-10:00") ends where its source interval ends.
      const interval = containing.find(other => 'range' in other && other.range && other.start === start && other.start + other.length >= end);
      const boundary = interval ? interval.start + interval.length : end;
      if (/[\p{L}\p{N}:_-]/u.test(source[start - 1] ?? '') || (edgeAfter(source, boundary) && !ownedSuffix)) continue;
      if (evidence.source !== 'forwarded' && isDataSpan(source, start, end)) continue;
      if ('relativeMinutes' in candidate) {
        const received = reference === undefined ? Number.NaN : Date.parse(reference);
        if (Number.isFinite(received) && Math.floor(scheduled / 60_000) === Math.floor(received / 60_000) + candidate.relativeMinutes) return true;
      } else if (candidate.hour === local.hour && candidate.minute === local.minute) return true;
    }
  }
  return false;
}
