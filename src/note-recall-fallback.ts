import { tap } from './commands.js';
import type { AgentReply } from './agent.js';
import type { ChannelEvent } from './channels.js';
import { boundNoteText, type SecondBrain, type SecondBrainNote } from './second-brain.js';

type Language = 'ru' | 'en' | 'kk';
type LookupOptions = {
  store: Pick<SecondBrain, 'recall' | 'get'>;
  subject: string;
  checkAccess(): Promise<void>;
};

const forms: ReadonlyArray<readonly [Language, RegExp]> = [
  ['ru', /^(?:найди|покажи) (?:мне )?(?:мою |мои )?(?:сохран[её]нную |сохран[её]нные )?(?:заметку|заметки|запись|записи) (?:про|об?) (.+)$/iu],
  ['ru', /^что я (?:записал[а]?|сохранил[а]?) (?:про|об?) (.+)$/iu],
  ['en', /^(?:find|show(?: me)?|look up) (?:my (?:saved )?notes?|(?:the )?saved notes?) (?:about|on) (.+)$/iu],
  ['en', /^what did i (?:note|write down|save) (?:in my notes )?(?:about|on) (.+)$/iu],
  ['en', /^what (?:do my|does my) (?:saved )?notes? say about (.+)$/iu],
  ['kk', /^(.+) туралы (?:не|нені) жаздым$/iu],
  ['kk', /^(.+) туралы (?:менің )?(?:сақталған )?жазба(?:мды|ны|ларымды|ларды) (?:тап(?:шы)?|көрсет(?:ші)?)$/iu],
];

const token = /[\p{L}\p{M}\p{N}]+(?:[-/][\p{L}\p{M}\p{N}]+)*/gu;
const simpleTopic = /^[\p{L}\p{M}\p{N}]+(?:[-/][\p{L}\p{M}\p{N}]+)*(?: [\p{L}\p{M}\p{N}]+(?:[-/][\p{L}\p{M}\p{N}]+)*)*$/u;
const joinsOrCommands = [
  /^(?:and|then|also|or|but|not|except|without|delete|remove|archive|create|add|save|write|send|update|edit|change|correct|rewrite|tag|cancel|schedule|pay|forget|move|find|show|open|remind|summarize)$/iu,
  /^(?:и|или|затем|потом|ещ[её]|не|кроме|без|удали(?:ть)?|убери|сотри|добавь|создай|сохрани|запиши|отправь|исправь|перепиши|измени|отмени|оплати|забудь|перенеси|найди|покажи|открой|напомни|расскажи)$/iu,
  /^(?:және|немесе|сосын|кейін|емес|басқа|өшір(?:ші)?|жой(?:шы)?|өзгерт(?:ші)?|қос(?:шы)?|сақта(?:шы)?|жаз(?:шы)?|жібер(?:ші)?|төле(?:ші)?|ұмыт(?:шы)?|ауыстыр(?:шы)?|тап(?:шы)?|көрсет(?:ші)?|аш(?:шы)?)$/iu,
];
const filler = new Set([
  'a', 'an', 'at', 'about', 'for', 'it', 'in', 'me', 'my', 'of', 'our', 'on', 'the', 'to', 'we', 'was', 'what', 'who',
  'when', 'where', 'which', 'is', 'are', 'had', 'have', 'that', 'this', 'these', 'those', 'note', 'notes', 'something', 'anything', 'please',
  'в', 'во', 'для', 'из', 'к', 'ко', 'на', 'не', 'о', 'об', 'по', 'про', 'с', 'со', 'у', 'я', 'это', 'этот', 'его', 'ее', 'там',
  'что', 'где', 'когда', 'заметка', 'заметки', 'запись', 'записи', 'что-то',
  'менің', 'мен', 'ол', 'бұл', 'бір', 'туралы', 'үшін', 'не', 'нені', 'қандай', 'жазба', 'жазбам', 'жазбалар', 'бірдеңе',
]);
const copy = {
  ru: {
    results: 'В сохранённых заметках нашлись такие совпадения по словам запроса.',
    empty: 'По этим словам совпадений в сохранённых заметках нет. Список можно открыть через /notes.',
    untitled: 'Заметка без названия',
  },
  en: {
    results: 'These saved notes match your search words.',
    empty: 'No saved notes matched those words. Open /notes to browse your notes.',
    untitled: 'Untitled note',
  },
  kk: {
    results: 'Сұраудағы сөздерге осы сақталған жазбалар сәйкес келді.',
    empty: 'Бұл сөздерге сәйкес сақталған жазба табылмады. Тізімді /notes арқылы ашуға болады.',
    untitled: 'Атаусыз жазба',
  },
};

function normalize(text: string): string {
  return text.normalize('NFKC').replace(/\p{Pd}/gu, '-').replaceAll('ё', 'е').replaceAll('Ё', 'Е');
}

function lookupRequest(event: ChannelEvent) {
  if (event.provider !== 'telegram' || event.chatId !== event.senderId || event.provenance !== 'direct' ||
    event.forwardedQuoteText !== undefined || event.forwardedMeetingText !== undefined || event.input.kind !== 'text') return null;
  const text = event.input.text;
  if (text.length > 240 || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text)) return null;
  const input = normalize(text).trim().replace(/\p{Zs}+/gu, ' ').replace(/[.!?]+$/u, '').trimEnd();
  for (const [language, form] of forms) {
    const query = form.exec(input)?.[1]?.trim();
    if (!query) continue;
    if (query.length > 180 || !simpleTopic.test(query)) return null;
    const words = query.match(token) ?? [];
    if (words.some((word) => joinsOrCommands.some((pattern) => pattern.test(word)))) return null;
    const anchors = words.map((word) => word.toLowerCase())
      .filter((word) => (word.length >= 2 || /^\p{N}$/u.test(word)) && !filler.has(word));
    if (!anchors.some((word) => word.length >= 2)) return null;
    return { language, anchors };
  }
  return null;
}

function matches(words: Set<string>, anchors: string[], language: Language): boolean {
  const hasExactAnchor = anchors.some((anchor) => words.has(anchor));
  return anchors.every((anchor) => {
    if (words.has(anchor)) return true;
    // A second exact anchor supports the common accusative form of an ordinary Russian noun.
    if (language !== 'ru' || !hasExactAnchor || !/^[а-я]{4,}[ую]$/u.test(anchor)) return false;
    return words.has(anchor.slice(0, -1) + (anchor.endsWith('у') ? 'а' : 'я'));
  });
}

function matchEvidence(note: SecondBrainNote, anchors: string[], language: Language): 'current' | 'original' | null {
  if (note.status !== 'open') return null;
  const content = [note.title, note.body, ...(note.tags ?? [])].join(' ');
  const words = new Set(normalize(content).toLowerCase().match(token) ?? []);
  if (matches(words, anchors, language)) return 'current';
  if (note.correctedSource !== undefined) return null;
  for (const word of normalize(note.source).toLowerCase().match(token) ?? []) words.add(word);
  return matches(words, anchors, language) ? 'original' : null;
}

export async function noteRecallFallback(event: ChannelEvent, { store, subject, checkAccess }: LookupOptions): Promise<AgentReply | null> {
  const request = lookupRequest(event);
  if (!request) return null;
  const { anchors, language } = request;
  const message = copy[language];
  await checkAccess();
  const candidates = (await store.recall(subject, anchors.join(' '), 20)).filter((note) => matchEvidence(note, anchors, language)).slice(0, 3);
  await checkAccess();
  const current = await Promise.all(candidates.map((note) => store.get(subject, note.id)));
  await checkAccess();
  const hits = current.flatMap((note, index) => {
    const candidate = candidates[index];
    if (!note || !candidate || note.id !== candidate.id || note.lastEditedAt !== candidate.lastEditedAt) return [];
    const evidence = matchEvidence(note, anchors, language);
    if (!evidence) return [];
    const title = boundNoteText(note.title.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').trim(), 100) || message.untitled;
    const original = evidence === 'original' ? `\n${tap('note_original', note.id)}` : '';
    return [`• ${title}\n${tap('note_show', note.id)}${original}`];
  });
  return { text: hits.length ? [message.results, ...hits].join('\n\n') : message.empty };
}
