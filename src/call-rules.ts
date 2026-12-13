/**
 * Deterministic language rules for "call me if I do not acknowledge a reminder": the settings phrases
 * in Russian, English and Kazakh, the per-reminder opt-in suffix, and quiet hours. No model is involved.
 */
import { localClock, localMinute } from './reminders.js';

export type CallLanguage = 'en' | 'ru' | 'kk';

export type CallRequest =
  | { kind: 'status' }
  | { kind: 'enable'; delayMinutes?: number; language?: CallLanguage }
  | { kind: 'disable'; language?: CallLanguage }
  | { kind: 'delay'; minutes: number; language?: CallLanguage }
  | { kind: 'remove-number'; language?: CallLanguage };

const miss = '(?:прочитаю|отмечу|нажму|увижу|подтвержу)';
const delaySuffix = String.raw`(?:\s+(?:через|за)\s+(\d{1,3})\s*(?:мин[а-яё]*))?`;
const enableForms: Array<[RegExp, CallLanguage]> = [
  [new RegExp(String.raw`^(?:пожалуйста,?\s*)?(?:звони|позвони)(?:те)?\s+мне,?\s+(?:если|когда)\s+(?:я\s+)?не\s+${miss}\s+(?:(?:мо[её]|это|любое|важное)\s+)?(?:напоминани[еяй]|напоминалк[а-яё]*|его|их)${delaySuffix}$`, 'iu'), 'ru'],
  [/^(?:please\s+)?call\s+me\s+if\s+I\s+(?:miss|don['’]?t\s+(?:read|acknowledge|see|confirm)|do\s+not\s+(?:read|acknowledge|see)|haven['’]?t\s+(?:read|acknowledged))\s+(?:a\s+|an\s+|the\s+|my\s+|any\s+)?(?:reminders?|it|them)(?:\s+(?:within|after|in)\s+(\d{1,3})\s*min\w*)?$/iu, 'en'],
  [/^(?:еске\s+сал(?:ғышты|уды|ғыштарды))\s+оқымасам,?\s+(?:маған\s+)?қоңырау\s+шал(?:ыңыз)?(?:\s+(\d{1,3})\s+минуттан\s+кейін)?$/iu, 'kk'],
  [/^маған\s+қоңырау\s+шал,?\s+егер\s+еске\s+сал(?:ғышты|уды)\s+оқымасам(?:\s+(\d{1,3})\s+минуттан\s+кейін)?$/iu, 'kk'],
];
const disableForms: Array<[RegExp, CallLanguage]> = [
  [/^(?:не\s+звони(?:те)?(?:\s+мне)?|не\s+надо\s+(?:мне\s+)?звонить|(?:отключи|выключи)(?:те)?\s+звонки|перестань\s+звонить(?:\s+мне)?)$/iu, 'ru'],
  [/^(?:stop\s+calling\s+me|don['’]?t\s+call\s+me|(?:turn\s+off|disable)\s+(?:reminder\s+)?calls)$/iu, 'en'],
  [/^(?:маған\s+қоңырау\s+шалма|қоңырауларды\s+өшір)$/iu, 'kk'],
];
const removeForms: Array<[RegExp, CallLanguage]> = [
  [/^(?:удали(?:те)?|сотри|забудь)\s+(?:мо[ёе]й?\s+|мой\s+)?(?:номер(?:\s+телефона)?|телефон)$/iu, 'ru'],
  [/^(?:delete|remove|forget|erase)\s+my\s+(?:phone\s+)?(?:number|phone)$/iu, 'en'],
  [/^(?:менің\s+)?(?:нөмірімді|телефон\s+нөмірімді|телефонымды)\s+(?:жой|өшір)$/iu, 'kk'],
];

export function clampCallDelay(minutes: number): number | null {
  return Number.isInteger(minutes) && minutes >= 5 && minutes <= 120 ? minutes : null;
}

function normalize(text: string): string {
  return text.normalize('NFKC').replace(/\s+/gu, ' ').trim().replace(/[.!\s]+$/u, '');
}

/** Recognises a call-settings request, or returns null so ordinary routing continues. */
export function parseCallRequest(text: string): CallRequest | null {
  const value = normalize(text);
  const command = /^\/calls?(?:@[\w_]+)?(?:\s+(.*))?$/iu.exec(value);
  if (command) {
    const argument = (command[1] ?? '').trim().toLowerCase();
    if (!argument) return { kind: 'status' };
    if (argument === 'on') return { kind: 'enable' };
    if (argument === 'off') return { kind: 'disable' };
    if (argument === 'remove' || argument === 'delete') return { kind: 'remove-number' };
    const on = /^on\s+(\d{1,3})$/u.exec(argument) ?? /^(\d{1,3})$/u.exec(argument);
    if (on) {
      const minutes = clampCallDelay(Number(on[1]));
      return minutes === null ? { kind: 'status' } : argument.startsWith('on') ? { kind: 'enable', delayMinutes: minutes } : { kind: 'delay', minutes };
    }
    return { kind: 'status' };
  }
  if (value.length > 200) return null;
  for (const [pattern, language] of enableForms) {
    const match = pattern.exec(value);
    if (!match) continue;
    const delay = match[1] === undefined ? undefined : clampCallDelay(Number(match[1]));
    return delay === null ? { kind: 'status' } : { kind: 'enable', language, ...(delay === undefined ? {} : { delayMinutes: delay }) };
  }
  for (const [pattern, language] of disableForms) if (pattern.test(value)) return { kind: 'disable', language };
  for (const [pattern, language] of removeForms) if (pattern.test(value)) return { kind: 'remove-number', language };
  return null;
}

const optInSuffixes = [
  /(?:[,;]\s*|\s+)(?:и\s+)?позвони(?:те)?(?:\s+мне)?,?\s+(?:если|когда)\s+(?:я\s+)?не\s+(?:прочитаю|отмечу|нажму|увижу|подтвержу)(?:\s+(?:его|это|напоминание|кнопку))?[.!\s]*$/iu,
  /(?:[,;]\s*|\s+)(?:and\s+)?call\s+me\s+if\s+I\s+(?:miss\s+it|(?:don['’]?t|do\s+not|haven['’]?t)\s+(?:read|acknowledge|see|confirm|tap|mark)(?:\s+(?:it|this))?)[.!\s]*$/iu,
  /(?:[,;]\s*|\s+)(?:мен\s+)?оқымасам,?\s+(?:маған\s+)?қоңырау\s+шал(?:ыңыз)?[.!\s]*$/iu,
];

/** Splits «…и позвони, если не прочитаю» off the end of a reminder text. */
export function stripCallOptIn(text: string): { text: string; callRequested: boolean } {
  for (const pattern of optInSuffixes) {
    if (pattern.test(text)) return { text: text.replace(pattern, '').trim().replace(/[,;]+$/u, '').trim(), callRequested: true };
  }
  return { text, callRequested: false };
}

export const quietHoursStart = 23;
export const quietHoursEnd = 8;

/** The app has no user-set quiet hours, so the fixed night window 23:00-08:00 local time applies. */
export function inQuietHours(at: Date, timezone: string): boolean {
  const hour = Number(localMinute(localClock(timezone), at.getTime()).slice(11, 13));
  return hour >= quietHoursStart || hour < quietHoursEnd;
}

/**
 * Whether a call may be placed now. During quiet hours only a reminder that the user explicitly asked
 * to be called about, and whose own time falls in that window, may ring.
 */
export function callAllowedAt(now: Date, timezone: string, reminder: { scheduledAt: Date; callRequested: boolean }): boolean {
  if (!inQuietHours(now, timezone)) return true;
  return reminder.callRequested && inQuietHours(reminder.scheduledAt, timezone);
}
