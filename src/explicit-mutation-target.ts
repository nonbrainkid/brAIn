type MutationKind = 'update' | 'edit' | 'cancel' | 'complete';
type TargetKind = 'meeting' | 'task';
type Target = { title: string; recordKind: TargetKind | null };

const quote = /"(?:[^"\\\r\n]|\\[^\r\n])*"|«[^»\r\n]*»|“[^”\r\n]*”|„[^“\r\n]*“|‘[^’\r\n]*’|`[^`\r\n]*`|(?<![\p{L}\p{N}])'(?:[^'\r\n]|'(?=[\p{L}\p{N}]))*'(?![\p{L}\p{N}])/u;
const allQuotes = new RegExp(quote.source, 'gu');
const polite = '(?:(?:(?:could|would|can) you(?: please)?|please|пожалуйста|можешь(?: пожалуйста)?|өтінемін)[ ,]+)?';
const meeting = 'meetings?|events?|calls?|appointments?|встреч[ауие]|созвон[ауы]?|звонок|событи[еяею]|мероприяти[еяю]|кездесу(?:ін|ді|інің|ден|інен)?|қоңырау(?:ын|ды|ының|дан)?';
const task = 'tasks?|таск(?:у|а|е|и)?|задач[ауие]|задани[еяею]|тапсырма(?:сын|ны|сының|дан)?';
const noun = `(?:(?<meeting>${meeting})|(?<task>${task}))`;
const record = `(?:(?:the|my|our|a|эту|мою)[ ]+)?(?:existing[ ]+)?${noun}`;
const label = '(?:[ ]+(?:titled|called|named|with the (?:exact )?(?:title|name)|под названием|с (?:точным )?названием|по названию|атты|деген))?';
const boundary = '(?![\\p{L}\\p{M}\\p{N}_-])';

const verbs: Record<MutationKind, string> = {
  update: 'move|reschedule|shift|postpone|push back|bring forward|перенес(?:и|ите|ти)|сдвин(?:ь|ьте|уть)|перепланиру(?:й|йте)|передвин(?:ь|ьте|уть)',
  edit: 'edit|rename|change|update|set|correct|переимену(?:й|йте)|измени(?:те|ть)?|замени(?:те|ть)?|обнови(?:те|ть)?|исправь(?:те)?',
  cancel: 'cancel|call off|отмени(?:те|ть)?|откажись от',
  complete: 'complete|finish|mark|check off|отметь(?:те)?|заверши(?:те|ть)?|закрой(?:те)?',
};
const kazakh: Record<MutationKind, string> = {
  update: 'ауыстыр(?:ыңыз)?|жылжыт(?:ыңыз)?|кейінге қалдыр(?:ыңыз)?',
  edit: 'өзгерт(?:іңіз)?|өшір(?:іңіз)?',
  cancel: 'бас тарт(?:ыңыз)?|болдырма(?:ңыз)?',
  complete: 'орында(?:ңыз)?|аяқта(?:ңыз)?|белгіле(?:ңіз)?',
};
const field: Record<MutationKind, string> = {
  update: '(?:(?:(?:the )?(?:due date|deadline|date|time) (?:of|for)|срок(?: выполнения)?|дату|время)[ ]+)?',
  edit: '(?:(?:(?:the )?(?:title|name|description|details) (?:of|for)|название|описание|детали)[ ]+)?',
  cancel: '',
  complete: '',
};

const targetIntroduction = new RegExp(`^${polite}(?:у[ ]+)?${record}${label}$`, 'iu');
const objectFirst = new RegExp(`^[ ,]*(?:(?:деген|атты)[ ]+)?${noun}${boundary}`, 'iu');
const direct = (kind: MutationKind) => new RegExp(`^${polite}(?:${verbs[kind]}|${kazakh[kind]})(?:[ ]+${field[kind]}${record}${label})?[:,]?$`, 'iu');
const startsWithVerb = (kind: MutationKind) => new RegExp(`^[ ,:;—-]*${polite}(?:${verbs[kind]}|${kazakh[kind]})${boundary}`, 'iu');
const endsWithVerb = (kind: MutationKind) => new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_-])(?:${kazakh[kind]})[ ,]*$`, 'iu');

function recordKind(match: RegExpExecArray | null): TargetKind | null {
  return match?.groups?.meeting ? 'meeting' : match?.groups?.task ? 'task' : null;
}

function explicitTarget(text: string, kind: MutationKind): Target | null {
  if (text.length > 64_000) return null;
  const first = quote.exec(text);
  if (!first) return null;
  const title = first[0].slice(1, -1).trim();
  if (!title || title.length > 180) return null;
  const before = text.slice(0, first.index).trim();
  if (before.includes('\n')) return null;
  const front = direct(kind).exec(before.replace(/\s+/gu, ' '));
  if (front) return { title, recordKind: recordKind(front) };

  // Object-first requests are common in Kazakh. A noun immediately before or
  // after the authored quote must bind it to the same clause as the imperative.
  const preposed = targetIntroduction.exec(before);
  if (before && !preposed) return null;
  const after = text.slice(first.index + first[0].length);
  const clause = after.replace(allQuotes, '\uFFFD').split(/\r?\n|[.!?](?=\s|$)/u, 1)[0]!.trim();
  const followingNoun = objectFirst.exec(clause);
  const headKind = recordKind(preposed);
  const tailKind = recordKind(followingNoun);
  if (headKind && tailKind && headKind !== tailKind) return null;
  const targetKind = headKind ?? tailKind;
  if (!targetKind) return null;
  if (!startsWithVerb(kind).test(clause) && !endsWithVerb(kind).test(clause)) return null;
  return { title, recordKind: targetKind };
}

/** A quoted title occupies the direct target slot. Quotes elsewhere remain text. */
export function explicitMutationTitle(text: string, kind: MutationKind): string | null {
  return explicitTarget(text, kind)?.title ?? null;
}

export function explicitMutationRecordKind(text: string, kind: MutationKind): TargetKind | null {
  return explicitTarget(text, kind)?.recordKind ?? null;
}
