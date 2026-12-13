import { taskGroupDay } from './recent-task-group.js';
import { googleTaskSourceSuffix, isSafeUnquotedTaskReference, taskPurposeReference } from './task-reference.js';

type AuthoredTaskChange = {
  reference: string;
  changes: { scheduledAt: string } | { title: string };
  descriptive?: true;
};

const polite = '(?:(?:please|could you(?: please)?|можешь(?: пожалуйста)?|пожалуйста|өтінемін)[ ,]+)?';
const task = '(?:task|таск(?:у)?|задач(?:у|ку)|задание)';
const taskObject = `(?:(?:my|the|мою|мой|мо[её]) )?${task}`;
const target = `${taskObject} (?<reference>.+?)`;
const purposeTarget = `${taskObject}(?=[ ,])(?<reference>.+)`;
const coursework = '(?:лабораторн(?:ую|ой)(?: работ[уы])?|лаб(?:ку|ки|у|ы))';
const russianMove = '(?:перенес(?:и(?:те)?|ти)|сдвин(?:ь(?:те)?|уть)|передвин(?:ь(?:те)?|уть)|отлож(?:и(?:те)?|ить))';
const englishMove = '(?:move|reschedule|shift|postpone)';
const kazakhTask = 'тапсырма(?:ны|сын)';
const exact = (pattern: string) => new RegExp(`^${polite}${pattern}$`, 'iu');
const purposeMoves = [
  exact(`${englishMove} ${purposeTarget} (?:to|for|until) (?<day>.+)`),
  exact(`${russianMove} ${purposeTarget} (?:на|к) (?<day>.+)`),
  exact(`${russianMove} (?:на|к) (?<day>.+?) ${purposeTarget}`),
  exact(`${englishMove} (?:to|for|until) (?<day>.+?) ${purposeTarget}`),
];
const moves = [
  exact(`${englishMove} ${target} (?:to|for|until) (?<day>.+)`),
  exact(`${russianMove} ${target} (?:на|к) (?<day>.+)`),
  exact(`${russianMove} (?:дедлайн (?:по|для) )?(?<reference>${coursework} .+?) (?:на|к) (?<day>.+)`),
  exact(`(?<reference>.+?) ${kazakhTask} (?<day>.+?) (?:жылжыт|ауыстыр)(?:ыңыз)?`),
];
const quote = '"[^"]+"|«[^»]+»|“[^”]+”';
const quotedTitle = `(?<title>${quote})`;
const quoteOrWhitespace = new RegExp(`${quote}|\\s+`, 'gu');
const renames = [
  exact(`rename ${purposeTarget} to ${quotedTitle}`),
  exact(`переименуй(?:те)? ${purposeTarget} (?:в|на) ${quotedTitle}`),
];

const scopeQualifier = /(?<![\p{L}\p{M}\p{N}])(?:from|in (?:the )?list|since|notion|ноуш[еэ]?н\p{L}*|из списка|в списке|с прошлого|со вчера|сегодняшний|вчерашний)(?![\p{L}\p{M}\p{N}])/iu;
const namedList = /^(.+?) (?:из списка|в списке|from (?:the )?list|in (?:the )?list) (.+)$/iu;
const originalDay = /(?<![\p{L}\p{M}\p{N}])(?:с|за) (?:\d|вчера|сегодня|завтра|понедельник|вторник|сред|четверг|пятниц|суббот|воскресень)/iu;

function usableReference(reference: string): boolean {
  const list = namedList.exec(reference);
  const parts = list ? [list[1]!, list[2]!] : [reference];
  return isSafeUnquotedTaskReference(reference) && !/[&+/]/u.test(reference)
    && parts.every((part) => !scopeQualifier.test(part) && !originalDay.test(part));
}

const moveForms = [
  ...purposeMoves.map((pattern) => ({ pattern, purposeOnly: true })),
  ...moves.map((pattern) => ({ pattern, purposeOnly: false })),
];

/** Recognize a single task change whose target and requested value both come from the user's words. */
export function authoredGoogleTaskChange(text: string, receivedAt: string, timezone: string): AuthoredTaskChange | null {
  if (text.length > 420 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) return null;
  const source = text.trim().replace(quoteOrWhitespace, (part) => part.trim() ? part : ' ')
    .replace(/[.!]$/u, '').trimEnd().replace(googleTaskSourceSuffix, '');
  for (const { pattern, purposeOnly } of moveForms) {
    const groups = pattern.exec(source)?.groups;
    if (!groups?.reference) continue;
    const purpose = taskPurposeReference(groups.reference.trimEnd().replace(/,$/u, ''), 'reference');
    const reference = purpose ?? (purposeOnly ? null : groups.reference);
    if (!reference || !usableReference(reference)) continue;
    const scheduledAt = taskGroupDay(groups.day, receivedAt, timezone);
    if (scheduledAt) return { reference, changes: { scheduledAt }, ...(purpose ? { descriptive: true } : {}) };
  }
  for (const rename of renames) {
    const groups = rename.exec(source)?.groups;
    if (!groups?.reference || !groups.title) continue;
    const purpose = taskPurposeReference(groups.reference.trimEnd().replace(/,$/u, ''), 'reference');
    const reference = purpose ?? groups.reference.trim();
    if (!usableReference(reference)) continue;
    const title = groups.title.slice(1, -1).trim();
    if (title && title.length <= 180) return { reference, changes: { title }, ...(purpose ? { descriptive: true } : {}) };
  }
  return null;
}
