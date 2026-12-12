const filler = new Set(['a', 'the', 'about', 'for', 'to', 'in', 'on', 'with', 'do', 'finish', 'complete',
  'про', 'перед', 'в', 'с', 'к', 'на', 'для', 'по', 'и', 'у', 'задача', 'таск', 'task', 'тапсырма',
  'сделать', 'выполнить', 'завершить', 'закрыть']);

const russianTaskObject = '(?:(?:мой|мою|мо[её]|этот|эту|это) )?(?:задач(?:у|ку)|таску?|задание)';
const russianDoneVerb = '(?:сделал|выполнил|завершил|закрыл|закончил)[аи]?';
const russianCompletionVerb = `(?:(?:закрой|заверши|выполни|закончи)(?:те)?|(?:я )?${russianDoneVerb})`;
const russianCoursework = '((?:лабораторн(?:ая(?: работа)?|ую(?: работу)?)|лаб(?:ка|ку|а|у)) (?:по|про) (?<subject>.+?))';
const courseworkDoneVerb = `(?:${russianDoneVerb}|сдал[аи]?)`;
const englishTaskObject = '(?:(?:my|the) )?task';
const russianCompletionStatus = '(?:выполненн|заверш[её]нн|сделанн|готов)(?:ой|ую|ым)';
const completionCommands = [
  new RegExp(`^${russianCompletionVerb} ${russianTaskObject}(?=[ ,])(.+)$`, 'iu'),
  new RegExp(`^${russianCompletionVerb} ${russianCoursework}$`, 'iu'),
  new RegExp(`^(?:я )?сдал[аи]? ${russianCoursework}$`, 'iu'),
  new RegExp(`^(?:я )?${russianCoursework} (?:я )?(?:уже )?${courseworkDoneVerb}$`, 'iu'),
  new RegExp(`^${russianCoursework} (?:уже )?(?:сделана|выполнена|заверш[её]на|закончена|готова)$`, 'iu'),
  new RegExp('^(?:отметь(?:те)?|пометь(?:те)?) ' + russianTaskObject + '(?=[ ,])(.+?),? (?:как )?' + russianCompletionStatus + '$', 'iu'),
  // «Отметь сделанной лабу по электронике»: the status comes before the task.
  new RegExp('^(?:отметь(?:те)?|пометь(?:те)?) (?:как )?' + russianCompletionStatus + ' (?:' + russianTaskObject + ' )?(.+)$', 'iu'),
  new RegExp(`^(?:(?:моя|мо[её]|мой|эта|это|этот) )?(?:задача|таск|задание) (.+?) (?:уже )?(?:(?:сделан|выполнен|заверш[её]н|закончен|готов)[ао]?|(?:я )?${russianDoneVerb})$`, 'iu'),
  new RegExp('^(?:complete|finish|check off|close|(?:i )?(?:completed|finished)) ' + englishTaskObject + '(?=[ ,])(.+)$', 'iu'),
  new RegExp('^mark ' + englishTaskObject + '(?=[ ,])(.+?),? (?:as )?(?:done|complete|completed)$', 'iu'),
  new RegExp('^' + englishTaskObject + ' (.+?) (?:(?:is|was) )?(?:done|complete|completed)$', 'iu'),
  /^(.+?)(?: (?:деген|атты))? тапсырма(?:ны|сын) (?:аяқта(?:ңыз)?|орында(?:ңыз)?|орындалды деп белгіле(?:ңіз)?)$/iu,
  /^(.+?) тапсырма(?:сы)? орындалды$/iu,
];

const vagueOrMixed = new Set(['не', 'нет', 'нельзя', 'почти', 'вроде', 'еще', 'ещё', 'если', 'когда', 'кроме', 'только',
  'ее', 'её', 'его', 'эту', 'этот', 'та', 'ту', 'тот', 'она', 'он', 'это', 'предыдущую', 'эти', 'все', 'всё', 'обе', 'оба',
  'первую', 'первые', 'вторую', 'последнюю', 'потом', 'затем', 'вместо', 'плюс', 'или', 'и', 'а',
  'покажи', 'добавь', 'создай', 'сделай', 'запиши', 'убери', 'удали', 'перенеси', 'отмени', 'переименуй',
  'измени', 'обнови', 'заверши', 'закрой', 'отметь', 'выполни',
  'it', 'them', 'that', 'this', 'these', 'those', 'all', 'both', 'first', 'second', 'last', 'other', 'my',
  'latest', 'next', 'previous',
  'not', 'never', 'almost', 'maybe', 'if', 'when', 'except', 'only', 'and', 'or', 'then', 'instead',
  'add', 'show', 'create', 'remove', 'delete', 'move', 'cancel', 'rename', 'update', 'mark', 'finish', 'complete', 'reschedule',
  'оны', 'осы', 'сол', 'соны', 'мұны', 'бұны', 'алдыңғы', 'соңғы', 'келесі', 'бірінші', 'екінші', 'жоқ',
  'барлық', 'барлығын', 'екеуін', 'және', 'немесе', 'сосын', 'жаса', 'қос', 'өшір', 'ауыстыр', 'жылжыт']);

const bareReference = new Set(['задача', 'задачу', 'таск', 'таску', 'задание', 'задачи', 'работа', 'дело', 'task', 'item',
  'things', 'thing', 'items', 'one', 'тапсырма', 'тапсырманы']);
const contextualOrdinal = /^(?:перв|втор|трет|последн|следующ|предыдущ|прошл)(?:ый|ий|ая|яя|ое|ее|ую|юю|ой|ей|ого|его|ому|ему|ым|им|ые|ие|ых|их|ыми|ими)$/u;
const weakNoteEvidence = new Set([...bareReference, ...vagueOrMixed,
  'check', 'review', 'send', 'read', 'write', 'prepare', 'submit', 'get',
  'проверить', 'посмотреть', 'отправить', 'прочитать', 'написать', 'подготовить', 'сдать', 'получить', 'закончить',
  'тексеру', 'жіберу', 'дайындау', 'тапсыру']);
const listQualifier = /^(.+?) (?:из списка|в списке|from (?:the )?list|in (?:the )?list) (.+)$/iu;
const noteMatchLimit = 8192;

function taskTokens(text: string): string[] {
  return text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').match(/[\p{L}\p{M}\p{N}]+(?:\+{1,2}|#)?/gu) ?? [];
}

const unsafeReference = /[\r\n?;:,"«»“”„‘’\x60]|\.\s|(?:^|\s)'[^']+'(?=\s|[.!]|$)|\b(?:don't|doesn't|didn't|isn't|wasn't|can't|shouldn't|wouldn't|won't|aren't)\b/iu;
export const googleTaskSourceSuffix = / (?:в|из|in|from) (?:google tasks?|гугл(?:е|а)? таск(?:с|са|ах|сах)?)$/iu;

const relativeTaskPurpose = /^(?:(?:где|которую|в которой) (?:(?:мне )?(?:надо|нужно|необходимо)(?: было)?|я долж(?:ен|на))|(?:where|that|which) (?:i (?:need to|have to|must|was supposed to)|i['’]m supposed to|(?:needs|requires) me to)) (.+)$/iu;
const purposeForSearch = /^(?:чтобы|to) (.+)$/iu;
const kazakhTaskPurpose = /^(?:онда )?(?:мен )?((?:.+ )?[\p{L}\p{M}]{2,}у) (?:керек|қажет)$/iu;

export function isSafeUnquotedTaskReference(reference: string, mode: 'reference' | 'search' = 'reference'): boolean {
  const normalized = reference.normalize('NFKC');
  if (reference.length > 180 || unsafeReference.test(normalized)
    || (mode === 'reference' && (relativeTaskPurpose.test(normalized) || kazakhTaskPurpose.test(normalized)))
    || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}&/]|\s\+\s/u.test(reference)) return false;
  const tokens = taskTokens(reference);
  return tokens.some((word) => /\p{L}/u.test(word) && !filler.has(word) && !bareReference.has(word))
    && tokens.every((word) => contextualOrdinal.test(word) ? mode === 'search' : !vagueOrMixed.has(word));
}

/** Strip a task-purpose clause while preserving the user's identifying words. */
export function taskPurposeReference(text: string, mode: 'reference' | 'search' = 'search'): string | null {
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) return null;
  const source = text.normalize('NFKC').trim().replace(/^,\s*/u, '').replace(/\s+/gu, ' ');
  const reference = relativeTaskPurpose.exec(source)?.[1] ?? kazakhTaskPurpose.exec(source)?.[1]
    ?? (mode === 'search' ? purposeForSearch.exec(source)?.[1] : undefined);
  return reference && isSafeUnquotedTaskReference(reference, mode)
    && taskWords(reference, weakNoteEvidence).some((word) => /\p{L}/u.test(word)) ? reference : null;
}

/** A direct, single task completion with its author's own identifying words. */
export function authoredTaskCompletion(text: string): { reference: string; descriptive?: true } | null {
  const trimmed = text.trim();
  if (trimmed.length > 240 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(trimmed)) return null;
  const command = trimmed.normalize('NFKC').replace(/\s+/gu, ' ').replace(/[.!]+$/u, '')
    .replace(/^(?:please|пожалуйста|өтінемін)[ ,]+/iu, '')
    .replace(googleTaskSourceSuffix, '');
  if (/ (?:в|из|in|from) (?:notion|ноушен(?:е|а)?)$/iu.test(command)) return null;
  const captured = completionCommands.map((pattern) => pattern.exec(command)).find(Boolean);
  const target = captured?.[1]?.trim();
  if (!target) return null;
  const purpose = taskPurposeReference(target, 'reference');
  if (purpose) return { reference: purpose, descriptive: true };
  if (unsafeReference.test(command)) return null;
  const subject = captured?.groups?.subject;
  if (subject && !isSafeUnquotedTaskReference(subject)) return null;
  const reference = target.replace(/^(?:про|по|about|titled|called|named|под названием)\s+/iu, '').trim();
  return reference && isSafeUnquotedTaskReference(reference) ? { reference } : null;
}

export function authoredTaskCompletionReference(text: string): string | null {
  return authoredTaskCompletion(text)?.reference ?? null;
}

function courseAcronym(word: string): 'oib' | 'ois' | undefined {
  if (word === 'oib' || word === 'оиб') return 'oib';
  if (word === 'ois' || word === 'оис') return 'ois';
}

const labWord = /^(?:labs?|лаб(?:а|у|ы|е|ой|ою|ка|ки|ке|ку|кой|кою|ок|кам|ками|ках)?)$/u;
const laboratoryAdjective = /^лабораторн(?:ая|ую|ой|ою|ые|ых|ым|ыми|ое|ого|ому|ом|ый)$/u;

function taskWords(text: string, ignored?: ReadonlySet<string>): string[] {
  const tokens = taskTokens(text);
  return [...new Set(tokens.filter((word, index) => !filler.has(word) && !ignored?.has(word)
    && !(/^работ(?:а|у|ы|е|ой|ою)$/u.test(word) && laboratoryAdjective.test(tokens[index - 1] ?? ''))).map((word) => {
    const acronym = courseAcronym(word);
    if (acronym) return acronym;
    if (/^(?:geo|дж[еэ]о|гео)$/u.test(word)) return 'geo';
    if (/^(?:за)?питч/u.test(word) || /^pitch(?:es|ing)?$/u.test(word)) return 'pitch';
    if (labWord.test(word) || laboratoryAdjective.test(word)) return 'лаб';
    // Fold common Russian case endings while preserving short labels and acronyms.
    return word.replace(/^([а-я]{4,}?)(?:иями|иях|иям|ией|ии|ию|ия|ыми|ими|ами|ями|ого|его|ому|ему|ую|юю|ой|ей|ий|ый|ых|ях|ах|[аеийоуюыя])$/u, '$1');
  }))];
}

function oneTypingError(left: string, right: string): boolean {
  if (left === right || Math.abs(left.length - right.length) > 1
    || !(/^[а-я]{5,}$/u.test(left) && /^[а-я]{5,}$/u.test(right)
      || /^[a-z]{5,}$/u.test(left) && /^[a-z]{5,}$/u.test(right))) return false;
  const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left];
  let first = 0;
  while (shorter[first] === longer[first]) first++;
  if (shorter.length !== longer.length) return shorter.slice(first) === longer.slice(first + 1);
  return shorter.slice(first + 1) === longer.slice(first + 1)
    || (shorter[first] === longer[first + 1] && shorter[first + 1] === longer[first]
      && shorter.slice(first + 2) === longer.slice(first + 2));
}

const taskKey = (text: string) => text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').trim().replace(/\s+/gu, ' ');

function exactTaskTitles<T extends { title: string }>(reference: string, entries: readonly T[]): T[] {
  const key = taskKey(reference);
  return entries.filter(({ title }) => taskKey(title) === key);
}

/**
 * Tasks from a list the author has just seen whose titles carry every identifying word of a short reference
 * («лабу» → “Lab work …”). The visible list bounds the choice, so one distinctive word is enough.
 */
export function visibleTaskMatches<T extends { title: string }>(reference: string, entries: readonly T[]): T[] {
  const exact = exactTaskTitles(reference, entries);
  if (exact.length) return exact;
  const needed = taskWords(reference);
  if (!needed.some((word) => /\p{L}{2}/u.test(word))) return [];
  return entries.filter((entry) => {
    const words = taskWords(entry.title);
    return needed.every((word) => words.includes(word));
  });
}

export function matchingTaskTitles<T extends { title: string }>(reference: string, entries: readonly T[]): T[] {
  const exact = exactTaskTitles(reference, entries);
  if (exact.length) return exact;
  const needed = taskWords(reference);
  if (needed.length < 2) return [];
  return entries.filter((entry) => {
    const words = taskWords(entry.title);
    const missing = needed.filter((word) => !words.includes(word));
    if (!missing.length) return true;
    // A typo is admissible only alongside a separate identifying word, with
    // neither the typo nor its replacement reusing an already matched word.
    return missing.length === 1 && needed.some((word) => /\p{L}{2}/u.test(word) && words.includes(word))
      && words.some((word) => !needed.includes(word) && oneTypingError(missing[0]!, word));
  });
}

/** Look in the connected account only. Notes are evidence for disambiguation, never commands. */
export function matchingTaskContexts<T extends { title: string; notes?: string; listTitle?: string }>(
  reference: string, entries: readonly T[], mode: 'reference' | 'search' = 'reference',
): T[] {
  const literal = exactTaskTitles(reference, entries);
  if (mode === 'reference' && literal.length) return literal;

  const qualifier = literal.length ? null : listQualifier.exec(taskKey(reference));
  const target = qualifier?.[1] ?? reference;
  const scoped = qualifier ? entries.filter(({ listTitle }) => listTitle && taskKey(listTitle) === qualifier[2]) : entries;
  const exact = qualifier ? exactTaskTitles(target, scoped) : [];
  if (mode === 'reference' && exact.length) return exact;

  const requestedAction = taskAction(target);
  const titleMatches = new Set(matchingTaskTitles(target, scoped));
  const needed = taskWords(target, weakNoteEvidence);
  const enoughAnchors = needed.filter((word) => /\p{L}.*\p{L}/u.test(word)).length >= 2;
  const phrase = mode === 'search' ? taskTokens(target).join(' ') : '';
  const readAcronym = mode === 'search' && needed.length === 1 ? courseAcronym(needed[0]!) : undefined;
  if (!enoughAnchors && !phrase) return [...titleMatches];

  const matching = scoped.filter((entry) => {
    if (conflictingTaskActions(requestedAction, taskAction(entry.title))) return false;
    if (titleMatches.has(entry)) return true;
    const text = `${entry.title} ${entry.notes?.slice(0, noteMatchLimit) ?? ''}`;
    // Read-only queries may use a literal word or phrase from the title or notes.
    if (phrase) {
      const tokens = taskTokens(text);
      if (` ${tokens.join(' ')} `.includes(` ${phrase} `)
        || (readAcronym && tokens.some((word) => courseAcronym(word) === readAcronym))) return true;
    }
    if (!enoughAnchors || !entry.notes) return false;
    const context = new Set(taskWords(text, weakNoteEvidence));
    return needed.every((word) => context.has(word));
  });
  return literal.length ? [...literal, ...matching.filter((entry) => !literal.includes(entry))] : matching;
}

export type ExpandTaskQuery = (reference: string) => Promise<string[]>;
export class TaskQueryUnavailableError extends Error {}

function expandedWords(text: string): string[] {
  const wording = text.replace(/\b(?:sales|commercial|business) (?:proposals?|quotes?|quotations?|offers?)\b/giu, 'commercial proposal');
  return taskWords(wording, weakNoteEvidence).map((word) => word.replace(/^([a-z]{4,})(?:ing|s)$/u, '$1'));
}

const taskActions = new Map([
  ['send', 'send'], ['email', 'send'], ['forward', 'send'], ['отправить', 'send'], ['переслать', 'send'],
  ['отправка', 'send'], ['отправку', 'send'], ['отправки', 'send'], ['пересылка', 'send'], ['пересылку', 'send'],
  ['review', 'review'], ['check', 'review'], ['проверить', 'review'], ['просмотреть', 'review'],
  ['проверка', 'review'], ['проверку', 'review'], ['проверки', 'review'],
  ['collect', 'collect'], ['забрать', 'collect'], ['получить', 'collect'],
  ['return', 'return'], ['вернуть', 'return'], ['возвратить', 'return'],
]);

function taskAction(text: string): string | undefined {
  return taskActions.get(taskTokens(text)[0] ?? '');
}

const alternateTaskActions = new Map([['send', 'review'], ['review', 'send'], ['collect', 'return'], ['return', 'collect']]);

function conflictingTaskActions(left: string | undefined, right: string | undefined): boolean {
  return right !== undefined && alternateTaskActions.get(right) === left;
}

function hasExpandedOverlap(query: string, entry: { title: string; notes?: string }, protectedWords: string[]): boolean {
  if (conflictingTaskActions(taskAction(query), taskAction(entry.notes ?? ''))) return false;
  const needed = new Set(expandedWords(query));
  if (needed.size < 2) return false;
  const text = `${entry.title} ${entry.notes?.slice(0, noteMatchLimit) ?? ''}`;
  const tokens = new Set(taskTokens(text));
  if (protectedWords.some((word) => !tokens.has(word))) return false;
  const titleWords = new Set(expandedWords(entry.title));
  const words = new Set(expandedWords(text));
  const shared = [...needed].filter((word) => words.has(word)).length;
  return shared >= 2 && (shared * 3 >= needed.size * 2
    || titleWords.size >= 2 && [...titleWords].every((word) => needed.has(word)));
}

/** Model output can supply search words. Only the linked account can supply candidates. */
export async function expandedTaskMatches<T extends { title: string; notes?: string; listTitle?: string }>(
  reference: string, entries: readonly T[], expand: ExpandTaskQuery, mode: 'reference' | 'search' = 'reference',
): Promise<T[]> {
  const qualifier = listQualifier.exec(reference.normalize('NFKC').trim().replace(/\s+/gu, ' '));
  const scoped = qualifier ? entries.filter(({ listTitle }) => listTitle && taskKey(listTitle) === taskKey(qualifier[2]!)) : entries;
  if (!scoped.length) return [];
  const target = qualifier?.[1] ?? reference;
  const requestedAction = taskAction(target);
  const identifiers = (text: string) => [...new Set(taskTokens(text).filter((word) => /[\p{N}+#]/u.test(word)))];
  const protectedWords = identifiers(target);
  const candidates = new Set<T>();
  for (const query of (await expand(target)).slice(0, 4)) {
    if (query.length > 100 || unsafeReference.test(query.normalize('NFKC')) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(query)
      || !taskWords(query, weakNoteEvidence).some((word) => /\p{L}/u.test(word)) || listQualifier.test(query)) continue;
    const queryIdentifiers = identifiers(query);
    if (protectedWords.length !== queryIdentifiers.length || protectedWords.some((word) => !queryIdentifiers.includes(word))) continue;
    const queryAction = taskAction(query);
    if (requestedAction && queryAction && requestedAction !== queryAction) continue;
    const action = requestedAction ?? queryAction;
    const eligible = action ? scoped.filter(({ title }) => !conflictingTaskActions(action, taskAction(title))) : scoped;
    for (const entry of matchingTaskContexts(query, eligible, mode)) candidates.add(entry);
    for (const entry of eligible) {
      if (!candidates.has(entry) && hasExpandedOverlap(query, entry, protectedWords)) candidates.add(entry);
    }
  }
  return scoped.filter((entry) => candidates.has(entry));
}
