/**
 * Turns a few well-understood remembered preferences into hard scheduling limits for code that picks
 * time slots itself. Only two shapes are recognised, in Russian, Kazakh and English:
 *   - a weekday the person does not work or meet on ("я не работаю по воскресеньям", "no meetings on Fridays");
 *   - a meeting or working window ("встречи не раньше 11", "I work from 9 to 6pm", "11:00-ден кейін").
 * Anything else stays a prompt-level preference only.
 */

export type SchedulingPreferences = { blockedWeekdays: number[]; earliestMinute?: number; latestMinute?: number };

const letterBefore = '(?<!\\p{L})';
const letterAfter = '(?!\\p{L})';
const weekdays: Array<[string, number[]]> = [
  ['воскресен\\p{L}*|sundays?|жексенбі\\p{L}*', [0]],
  ['понедельник\\p{L}*|mondays?|дүйсенбі\\p{L}*', [1]],
  ['вторник\\p{L}*|tuesdays?|сейсенбі\\p{L}*', [2]],
  ['сред(?:а|у|ы|ам|ах)|wednesdays?|сәрсенбі\\p{L}*', [3]],
  ['четверг\\p{L}*|thursdays?|бейсенбі\\p{L}*', [4]],
  ['пятниц\\p{L}*|fridays?|жұма(?:да|ға|лары|ларда|сы|ны)?', [5]],
  ['суббот\\p{L}*|saturdays?|сенбі(?:де|ге|лері|лерде|сі|ні)?', [6]],
  ['выходн(?:ые|ым|ых|ыми)|weekends?|демалыс\\s+күндер\\p{L}*', [0, 6]],
];

const offMarkers = new RegExp([
  'не\\s+(?:работаю|встречаюсь|созваниваюсь|планирую|беру\\s+(?:встречи|звонки)|провожу\\s+встречи|доступ\\p{L}*)',
  'выходной', 'отдыхаю', 'без\\s+(?:встреч|работы|созвонов|звонков)', 'никаких\\s+(?:встреч|созвонов|звонков|дел)',
  'не\\s+(?:ставь|назначай|планируй|ставьте|назначайте|планируйте)',
  "(?:don['’]?t|do\\s+not|never|can['’]?t|cannot|won['’]?t)\\s+(?:work|meet|take\\s+(?:meetings|calls)|do\\s+(?:meetings|calls)|schedule)",
  'no\\s+(?:meetings|calls|work)', 'day\\s+off', 'off\\s+on', 'not\\s+available', 'unavailable',
  'жұмыс\\s+(?:істемеймін|жасамаймын)', 'демаламын', 'демалыс\\s+күні', 'кездесу(?:лер)?\\s+(?:жоқ|өткізбеймін|қоймаңыз|қойма)',
].join('|'), 'iu');
const exceptions = '(?:кроме|за\\s+исключением|except(?:\\s+(?:on|for))?|excluding|besides)';

const clockCore = '(\\d{1,2})(?:[:.](\\d{2}))?\\s*(a\\.?m\\.?|p\\.?m\\.?|утра|вечера|дня|ночи)?';
// "до 3 встреч", "after 2 hours": a count or a duration is not a clock.
const notCounted = '(?!\\d|\\s*(?:встреч|созвон|звонк|раз(?!\\p{L})|человек|коллег|meetings?|calls?|times?|people|hours?|minutes?|минут|кездесу|адам))';
const clock = `${clockCore}${notCounted}`;
const scheduleContext = /(?<!\p{L})(?:встреч\p{L}*|созвон\p{L}*|звон\p{L}*|работ\p{L}*|митинг\p{L}*|планир\p{L}*|meeting\p{L}*|calls?|work\p{L}*|schedul\p{L}*|кездесу\p{L}*|жұмыс\p{L}*|қоңырау\p{L}*)(?!\p{L})/iu;
const rangePattern = new RegExp(`${letterBefore}(?:с|from|between)\\s+${clock}\\s*(?:до|to|and|-|–|—)\\s*${clock}`, 'iu');
const earliestPatterns: Array<[RegExp, boolean]> = [
  [new RegExp(`${letterBefore}(?:не\\s+раньше|не\\s+ранее|no\\s+earlier\\s+than|not\\s+before)\\s+${clock}`, 'iu'), false],
  [new RegExp(`${letterBefore}(?:после|начиная\\s+с|after|starting(?:\\s+at)?)\\s+${clock}`, 'iu'), true],
  [new RegExp(`(?<![\\d:.])${clockCore}(?:\\s*-?\\s*(?:ден|дан|тен|тан))\\s+(?:кейін|бастап)${letterAfter}`, 'iu'), true],
];
const latestPatterns: Array<[RegExp, boolean]> = [
  [new RegExp(`${letterBefore}(?:не\\s+позже|не\\s+позднее|no\\s+later\\s+than|not\\s+after)\\s+${clock}`, 'iu'), false],
  [new RegExp(`${letterBefore}(?:до|before|until|till)\\s+${clock}`, 'iu'), true],
  [new RegExp(`(?<![\\d:.])${clockCore}(?:\\s*-?\\s*(?:ге|ға|ке|қа))\\s+дейін${letterAfter}`, 'iu'), true],
];

function minuteOf(match: RegExpExecArray, offset = 0): number | undefined {
  let hour = Number(match[1 + offset]);
  const minute = Number(match[2 + offset] ?? 0);
  const qualifier = (match[3 + offset] ?? '').toLowerCase().replaceAll('.', '');
  if (hour > 23 || minute > 59) return undefined;
  if (qualifier === 'pm' || qualifier === 'вечера' || (qualifier === 'дня' && hour < 12)) hour = hour === 12 ? 12 : hour + 12;
  else if ((qualifier === 'am' || qualifier === 'ночи') && hour === 12) hour = 0;
  // A bare small hour in a working-hours preference means the afternoon: "до 6" is 18:00.
  else if (!qualifier && hour >= 1 && hour <= 7) hour += 12;
  return hour > 23 ? undefined : hour * 60 + minute;
}

function clockLimit(text: string, patterns: Array<[RegExp, boolean]>): number | undefined {
  for (const [pattern, needsContext] of patterns) {
    const match = pattern.exec(text);
    if (match && (!needsContext || scheduleContext.test(text))) return minuteOf(match);
  }
  return undefined;
}

/** Reads the hard limits from the person's own remembered statements. */
export function schedulingPreferences(memories: readonly string[]): SchedulingPreferences {
  const blocked = new Set<number>();
  let earliest: number | undefined;
  let latest: number | undefined;
  for (const memory of memories) {
    const text = memory.normalize('NFKC').replace(/\s+/gu, ' ').trim();
    const negative = offMarkers.test(text);
    for (const [source, days] of weekdays) {
      const day = new RegExp(`${letterBefore}(?:${source})${letterAfter}`, 'iu');
      if (!day.test(text)) continue;
      const excepted = new RegExp(`${letterBefore}${exceptions}\\s+(?:по\\s+|on\\s+)?(?:${source})${letterAfter}`, 'iu').test(text);
      if (negative || excepted) days.forEach((value) => blocked.add(value));
    }
    const range = scheduleContext.test(text) ? rangePattern.exec(text) : null;
    const from = range ? minuteOf(range) : clockLimit(text, earliestPatterns);
    const to = range ? minuteOf(range, 3) : clockLimit(text, latestPatterns);
    if (from !== undefined) earliest = Math.max(earliest ?? 0, from);
    if (to !== undefined) latest = Math.min(latest ?? 24 * 60, to);
  }
  const consistent = earliest === undefined || latest === undefined || earliest < latest;
  return {
    blockedWeekdays: [...blocked].sort(),
    ...(consistent && earliest !== undefined ? { earliestMinute: earliest } : {}),
    ...(consistent && latest !== undefined ? { latestMinute: latest } : {}),
  };
}

export function hasSchedulingPreferences(preferences: SchedulingPreferences | null | undefined): preferences is SchedulingPreferences {
  return Boolean(preferences && (preferences.blockedWeekdays.length || preferences.earliestMinute !== undefined
    || preferences.latestMinute !== undefined));
}

/**
 * Checks one local slot. `localStart` is the slot's local wall-clock time encoded as a UTC instant
 * (the representation the slot finders already use), so weekday and minute need no timezone lookup.
 */
export function allowsLocalSlot(preferences: SchedulingPreferences, localStart: number, durationMinutes: number): boolean {
  const start = new Date(localStart);
  if (preferences.blockedWeekdays.includes(start.getUTCDay())) return false;
  const minute = start.getUTCHours() * 60 + start.getUTCMinutes();
  if (preferences.earliestMinute !== undefined && minute < preferences.earliestMinute) return false;
  return preferences.latestMinute === undefined || minute + durationMinutes <= preferences.latestMinute;
}
