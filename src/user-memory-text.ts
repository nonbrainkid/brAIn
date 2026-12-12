/**
 * Language rules for the user's long-term memory: recognising requests in Russian, Kazakh and English,
 * validating what may be stored, and rephrasing a stored first-person fact back to the user.
 * Everything here is deterministic. No model sees a memory request before these checks run.
 */

export type MemoryLanguage = 'en' | 'ru' | 'kk';
export type MemoryKind = 'preference' | 'fact' | 'routine';

export const maxMemoryLength = 300;
export const maxMemories = 100;
export const promptMemoryItems = 50;
export const promptMemoryChars = 2000;
const maxRequestLength = 4000;

export type MemoryRequest =
  | { kind: 'capture'; content: string; language: MemoryLanguage }
  | { kind: 'capture-empty'; language: MemoryLanguage }
  | { kind: 'list'; language?: MemoryLanguage; offset?: number }
  | { kind: 'forget'; query: string; language: MemoryLanguage }
  | { kind: 'forget-all'; language: MemoryLanguage };

export function detectLanguage(text: string): MemoryLanguage {
  return /[әғқңөұүһі]/iu.test(text) ? 'kk' : /[а-яё]/iu.test(text) ? 'ru' : 'en';
}

function clean(text: string): string {
  return text.normalize('NFKC').replace(/\s+/gu, ' ').trim();
}

/** Trims request punctuation around a fact without touching its words. */
export function normalizeMemoryText(text: string): string {
  return clean(text).replace(/^[\s,:;—–-]+/u, '').replace(/[\s.!;,…]+$/u, '').trim();
}

const politeness = /^(?:(?:пожалуйста|плиз|слушай|brain|брейн|өтінемін|please|hey|ok|okay|окей|ок)[,!.]?\s+)+/iu;
const trailingPoliteness = /[,\s]+(?:пожалуйста|please|өтінемін)$/iu;
const deictic = /^(?:это|вот это|this|that|it|мынаны|осыны|бұны)$/iu;

const listPatterns: Array<[RegExp, MemoryLanguage]> = [
  [/^(?:а\s+)?(?:что|чего)\s+(?:ты\s+)?(?:обо\s+мне|про\s+меня)\s+(?:ты\s+)?(?:помнишь|знаешь|запомнил[аи]?)$/iu, 'ru'],
  [/^(?:а\s+)?(?:что|чего)\s+(?:ты\s+)?(?:помнишь|знаешь|запомнил[аи]?)\s+(?:обо\s+мне|про\s+меня)$/iu, 'ru'],
  [/^(?:покажи|открой)\s+(?:мою\s+|свою\s+|твою\s+)?память(?:\s+обо\s+мне)?$/iu, 'ru'],
  [/^what\s+(?:do|did)\s+you\s+(?:remember|know)\s+about\s+me$/iu, 'en'],
  [/^what\s+have\s+you\s+(?:remembered|learned|saved)\s+about\s+me$/iu, 'en'],
  [/^(?:show|list)\s+(?:me\s+)?(?:my\s+|your\s+)?(?:memory|memories)(?:\s+about\s+me)?$/iu, 'en'],
  [/^мен\s+туралы\s+(?:не|нені)\s+(?:білесің|білесіз|есіңде|есіңізде|есте\s+сақтадың|есте\s+сақтадыңыз|сақтадың|сақтадыңыз|білдің)$/iu, 'kk'],
  [/^(?:не|нені)\s+(?:білесің|есіңде|есте\s+сақтадың)\s+мен\s+туралы$/iu, 'kk'],
];

const forgetAllPatterns: Array<[RegExp, MemoryLanguage]> = [
  [/^(?:забудь|сотри|удали|очисти)(?:те)?\s+(?:вс[её]|всю\s+память)(?:\s*,?\s*что\s+(?:ты\s+)?(?:знаешь|помнишь|запомнил[аи]?))?(?:\s+(?:обо\s+мне|про\s+меня))?$/iu, 'ru'],
  [/^(?:очисти|сотри|удали)(?:те)?\s+(?:мою\s+|свою\s+|твою\s+)?память(?:\s+обо\s+мне)?$/iu, 'ru'],
  [/^(?:forget|erase|delete|clear)\s+(?:everything|all)(?:\s+(?:you\s+(?:know|remember)\s+)?about\s+me)?$/iu, 'en'],
  [/^(?:clear|erase|wipe)\s+(?:my\s+|your\s+)?memory(?:\s+(?:of|about)\s+me)?$/iu, 'en'],
  [/^(?:мен\s+туралы\s+)?(?:бәрін|барлығын|бәрін\s+де)\s+ұмыт(?:шы|ыңыз)?$/iu, 'kk'],
];

const forgetPatterns: Array<[RegExp, MemoryLanguage]> = [
  [/^забудь(?:те)?(?:\s*,\s*|\s+)(?:(?:о\s+том|про\s+то)\s*,?\s*)?что\s+(.+)$/iu, 'ru'],
  [/^забудь(?:те)?\s*:\s*(.+)$/iu, 'ru'],
  [/^forget\s+(?:that|what\s+i\s+(?:said|told\s+you)\s+about)\s+(.+)$/iu, 'en'],
  [/^forget\s*:\s*(.+)$/iu, 'en'],
  [/^forget\s+((?:i|i'm|i’m|my)\s.+)$/iu, 'en'],
  [/^ұмыт(?:шы|ыңыз)?\s*[,:]\s*(.+)$/iu, 'kk'],
  [/^(.+?)\s+(?:екенін|дегенді|дегенімді)\s+ұмыт(?:шы|ыңыз)?$/iu, 'kk'],
];

const kazakhRemember = String.raw`(?:есіңде|есіңізде|есіңе|есте|жадыңда|жадыңызда)\s+сақта(?:шы|ңыз|ңызшы)?`;
const capturePatterns: Array<[RegExp, MemoryLanguage]> = [
  [/^(?:запомни|запиши\s+в\s+память|сохрани\s+в\s+память)(?:те)?(?=$|[\s,.:!—–-])(?:\s*,?\s*пожалуйста)?\s*(?:[,:—–-]\s*)?(?:(?:обо\s+мне|про\s+меня)\s*[,:—–-]?\s*)?(?:что\s+)?(.*)$/iu, 'ru'],
  [/^(?:remember|memorize|memorise|keep\s+in\s+mind)(?:\s+that\b|\s*[,:—–-])\s*(.*)$/iu, 'en'],
  [/^(?:remember|memorize|memorise|keep\s+in\s+mind)\s+((?:i|i'm|i’m|i've|i’ve|my|me)\s.*)$/iu, 'en'],
  [/^(?:remember|memorize|memorise)$/iu, 'en'],
  [new RegExp(String.raw`^(?:мен\s+туралы\s+)?${kazakhRemember}(?=$|[\s,.:!—–-])\s*(?:[,:—–-]\s*)?(?:мынаны\s*[,:—–-]?\s*)?(.*)$`, 'iu'), 'kk'],
  [new RegExp(String.raw`^(.+?)[,.]?\s+(?:екенін\s+|деп\s+)?${kazakhRemember}$`, 'iu'), 'kk'],
];

/** Recognises a free-form memory request. Returns null for anything else so normal handling continues. */
export function parseMemoryRequest(text: string): MemoryRequest | null {
  if (!text || text.length > maxRequestLength) return null;
  const slash = /^\/memory(?:@[\w_]+)?(?:\s+(\d{1,3}))?\s*$/iu.exec(text.trim());
  if (slash) return { kind: 'list', ...(slash[1] ? { offset: Number(slash[1]) } : {}) };
  if (text.trim().startsWith('/')) return null;
  const request = clean(text).replace(politeness, '').replace(/[?!.…]+$/u, '').replace(trailingPoliteness, '').trim();
  if (!request) return null;
  for (const [pattern, language] of listPatterns) if (pattern.test(request)) return { kind: 'list', language };
  for (const [pattern, language] of forgetAllPatterns) if (pattern.test(request)) return { kind: 'forget-all', language };
  for (const [pattern, language] of forgetPatterns) {
    const query = normalizeMemoryText(pattern.exec(request)?.[1] ?? '');
    if (query) return { kind: 'forget', query, language };
  }
  if (/^(?:remember|memorize)\s+(?:to|when|how|where|why|if|whether|me)\b/iu.test(request)) return null;
  for (const [pattern, language] of capturePatterns) {
    const match = pattern.exec(request);
    if (!match) continue;
    const content = normalizeMemoryText((match[1] ?? '').replace(/^(?:что|that)\s+/iu, ''));
    return content && !deictic.test(content) ? { kind: 'capture', content, language } : { kind: 'capture-empty', language };
  }
  return null;
}

/** Card numbers are only treated as such when they pass the Luhn checksum. */
function luhn(digits: string): boolean {
  let sum = 0;
  for (let index = 0; index < digits.length; index++) {
    let digit = Number(digits[digits.length - 1 - index]);
    if (index % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

const secretTerms = [
  'парол\\p{L}*', 'password\\p{L}*', 'passcode\\p{L}*', 'passphrase\\p{L}*', 'pin(?:[- ]?code)?', 'пин(?:[- ]?код\\p{L}*)?',
  'cvv\\d?', 'cvc\\d?', 'otp', 'one[- ]time (?:code|password|pin)', '(?:verification|security|confirmation|sms|2fa|auth) code',
  'код\\p{L}* (?:из|в|по) (?:смс|sms)', '(?:смс|sms)[- ]?код\\p{L}*', 'одноразов\\p{L}* (?:код|парол)\\p{L}*',
  'код\\p{L}* подтверждени\\p{L}*', 'api[- ]?(?:key|ключ\\p{L}*)', '(?:secret|access|private|recovery) key', 'seed phrase',
  'recovery phrase', 'мнемони\\p{L}*', 'сид[- ]?фраз\\p{L}*', '(?:приватн|секретн)\\p{L}* ключ\\p{L}*', 'токен\\p{L}*',
  'tokens?', 'bearer', 'құпия ?сөз\\p{L}*', 'растау код\\p{L}*', 'бір реттік (?:код|құпия)\\p{L}*', 'iban', 'иин', 'жсн', 'iin',
  'номер\\p{L}* (?:банковской |моей |кредитной |дебетовой )?карт\\p{L}*', '(?:card|account|iban) number', 'номер\\p{L}* сч[её]т\\p{L}*',
  'карта нөмір\\p{L}*', 'шот нөмір\\p{L}*',
];
const secretWord = new RegExp(`(?<![\\p{L}\\p{N}])(?:${secretTerms.join('|')})(?![\\p{L}\\p{N}])`, 'iu');
const secretShapes = [
  /(?<![A-Za-z0-9])(?:sk|pk|rk)[-_](?:live|test|proj)?[-_]?[A-Za-z0-9]{16,}/u,
  /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{30,}/u,
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{30,}/u,
  /(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{10,}/u,
  /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/u,
  /(?<!\d)\d{6,12}:[A-Za-z0-9_-]{30,}/u,
  /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/u,
  /-----BEGIN [A-Z ]+-----/u,
  /(?<![A-Z0-9])[A-Z]{2}\d{2}(?: ?[A-Z0-9]){12,30}(?![A-Z0-9])/u,
  /(?<!\p{L})(?:код|code|коды|кодым|кодом)\p{L}*\s*[:\-—]?\s*\d{4,8}(?!\d)/iu,
];

/** True when the text looks like a credential, payment identifier or one-time code. */
export function containsSecret(text: string): boolean {
  const value = clean(text);
  if (secretWord.test(value) || secretShapes.some((shape) => shape.test(value))) return true;
  for (const match of value.matchAll(/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/gu)) {
    const digits = match[0].replace(/\D/gu, '');
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return true;
  }
  // A long mixed run of letters and digits outside a link is treated as a key or token.
  const withoutLinks = value.replace(/\bhttps?:\/\/\S+/giu, ' ');
  for (const [run] of withoutLinks.matchAll(/[A-Za-z0-9_+/=-]{24,}/gu)) {
    const digits = run.replace(/\D/gu, '').length;
    if (digits >= 4 && /[A-Za-z]/u.test(run) && ((/[a-z]/u.test(run) && /[A-Z]/u.test(run)) || digits >= 8)) return true;
  }
  return false;
}

export type MemoryTextCheck = { ok: true; text: string } | { ok: false; reason: 'empty' | 'too-long' | 'secret' | 'invalid' };

export function checkMemoryText(input: string): MemoryTextCheck {
  // Invisible formatting characters can hide text from the person while a model still reads it.
  if (/[\p{Cf}\p{Co}\p{Cs}]/u.test(input) || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(input)) return { ok: false, reason: 'invalid' };
  const text = normalizeMemoryText(input);
  if (!text || !/[\p{L}\p{N}]/u.test(text)) return { ok: false, reason: 'empty' };
  if (containsSecret(text)) return { ok: false, reason: 'secret' };
  if (Array.from(text).length > maxMemoryLength) return { ok: false, reason: 'too-long' };
  return { ok: true, text };
}

export function memoryKind(text: string): MemoryKind {
  const value = clean(text).toLowerCase().replaceAll('ё', 'е');
  if (/(?<!\p{L})(?:предпочита\p{L}*|люблю|не люблю|нравит\p{L}*|удобн\p{L}*|лучше|prefer\p{L}*|like|love|hate|dislike|rather|ұнатамын|ұнатпаймын|жақсы көремін|қалаймын)(?!\p{L})/iu.test(value)) {
    return 'preference';
  }
  if (/(?<!\p{L})(?:кажд\p{L}*|обычно|всегда|никогда|по (?:понедельник|вторник|сред|четверг|пятниц|суббот|воскресень|утрам|вечерам|выходным|будням)\p{L}*|работаю|встаю|ложусь|every|always|usually|never|weekdays|weekends|mondays|tuesdays|wednesdays|thursdays|fridays|saturdays|sundays|work|күн сайын|әр|әдетте|істеймін|істемеймін|дүйсенбіде|сейсенбіде|сәрсенбіде|бейсенбіде|жұмада|сенбіде|жексенбіде)(?!\p{L})/iu.test(value)) {
    return 'routine';
  }
  return 'fact';
}

const ruPronouns: Readonly<Record<string, string>> = {
  я: 'вы', меня: 'вас', мне: 'вам', мной: 'вами', мною: 'вами', мой: 'ваш', моя: 'ваша', моё: 'ваше', мое: 'ваше', мои: 'ваши',
  моего: 'вашего', моей: 'вашей', моему: 'вашему', моим: 'вашим', моих: 'ваших', моём: 'вашем', моем: 'вашем', моими: 'вашими',
  мою: 'вашу', сам: 'сами', сама: 'сами',
};
const ruVerbs: Readonly<Record<string, string>> = {
  люблю: 'любите', хожу: 'ходите', живу: 'живёте', сплю: 'спите', пью: 'пьёте', ем: 'едите', могу: 'можете', хочу: 'хотите',
  буду: 'будете', встаю: 'встаёте', ложусь: 'ложитесь', езжу: 'ездите', говорю: 'говорите', курю: 'курите', смотрю: 'смотрите',
  учусь: 'учитесь', пишу: 'пишете', сижу: 'сидите', ношу: 'носите', вожу: 'водите', иду: 'идёте', еду: 'едете', беру: 'берёте',
  жду: 'ждёте', звоню: 'звоните', готовлю: 'готовите', ставлю: 'ставите', зову: 'зовёте', веду: 'ведёте', кормлю: 'кормите',
  вижу: 'видите', слышу: 'слышите', терплю: 'терпите', служу: 'служите', ненавижу: 'ненавидите', тружусь: 'трудитесь',
  был: 'были', была: 'были', жил: 'жили', жила: 'жили', работал: 'работали', работала: 'работали', родился: 'родились',
  родилась: 'родились', учился: 'учились', училась: 'учились', женат: 'женаты', замужем: 'замужем', занят: 'заняты',
  занята: 'заняты', свободен: 'свободны', свободна: 'свободны', готов: 'готовы', готова: 'готовы', рад: 'рады', рада: 'рады',
  должен: 'должны', должна: 'должны', болен: 'больны', больна: 'больны',
};
const ruAdverbs = new Set(['не', 'обычно', 'всегда', 'никогда', 'часто', 'редко', 'уже', 'ещё', 'еще', 'тоже', 'также', 'только',
  'сейчас', 'постоянно', 'иногда', 'больше', 'лично', 'принципиально', 'точно', 'вообще', 'почти', 'теперь']);
const ruRegularVerb: Array<[RegExp, string]> = [[/([аяе])юсь$/u, '$1етесь'], [/уюсь$/u, 'уетесь'], [/([аяе])ю$/u, '$1ете'], [/ую$/u, 'уете']];

function ruVerb(word: string): string | null {
  if (ruVerbs[word]) return ruVerbs[word]!;
  for (const [pattern, replacement] of ruRegularVerb) if (pattern.test(word)) return word.replace(pattern, replacement);
  return null;
}

function withCase(source: string, value: string): string {
  return /^\p{Lu}/u.test(source) ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

function lowerFirst(value: string): string {
  return value.charAt(0).toLowerCase() + value.slice(1);
}

function split(text: string): { parts: string[]; words: number[] } {
  const parts = text.split(/([\p{L}\p{N}’'-]+)/u);
  return { parts, words: parts.flatMap((part, index) => (/^[\p{L}\p{N}]/u.test(part) ? [index] : [])) };
}

function addressRussian(text: string): string | null {
  const { parts, words } = split(text);
  const lower = (index: number) => parts[index]!.toLowerCase();
  const subject = words.find((index) => lower(index) === 'я');
  let slot: number | undefined;
  let proDrop = false;
  if (subject !== undefined) {
    slot = words.find((index) => index > subject && !ruAdverbs.has(lower(index)));
  } else {
    // Russian often drops "я": "не работаю по воскресеньям".
    const first = words.find((index) => !ruAdverbs.has(lower(index)));
    if (first !== undefined && (ruVerbs[lower(first)] || ruRegularVerb.some(([pattern]) => pattern.test(lower(first))))) {
      slot = first;
      proDrop = true;
    }
  }
  const firstPerson = subject !== undefined || proDrop;
  if (slot !== undefined) {
    const converted = ruVerb(lower(slot));
    if (converted) parts[slot] = withCase(parts[slot]!, converted);
    else if (/(?:ю|у|юсь|усь)$/u.test(lower(slot))) return null;
  }
  for (const index of words) {
    if (index === slot && firstPerson) continue;
    const pronoun = ruPronouns[lower(index)];
    if (pronoun) {
      parts[index] = withCase(parts[index]!, pronoun);
      continue;
    }
    // Another first-person verb would stay unconjugated, so the caller quotes the fact instead of guessing.
    if (firstPerson && (ruVerbs[lower(index)] || /(?:[аяе]ю|[аяеу]юсь)$/u.test(lower(index)))) return null;
  }
  if (proDrop) {
    const first = words[0]!;
    parts[first] = `${withCase(parts[first]!, 'вы')} ${lowerFirst(parts[first]!)}`;
  }
  return parts.join('');
}

const enPronouns: Readonly<Record<string, string>> = {
  i: 'you', "i'm": "you're", 'i’m': 'you’re', "i've": "you've", 'i’ve': 'you’ve', "i'd": "you'd", 'i’d': 'you’d',
  "i'll": "you'll", 'i’ll': 'you’ll', me: 'you', my: 'your', mine: 'yours', myself: 'yourself',
};

function addressEnglish(text: string): string {
  const { parts, words } = split(text);
  let previous = '';
  for (const index of words) {
    const lower = parts[index]!.toLowerCase();
    const replacement = enPronouns[lower]
      ?? (previous === 'i' && lower === 'am' ? 'are' : previous === 'i' && lower === 'was' ? 'were' : undefined);
    if (replacement) parts[index] = index === words[0] ? withCase(parts[index]!, replacement) : replacement;
    previous = lower;
  }
  return parts.join('');
}

const kkPronouns: Readonly<Record<string, string>> = {
  маған: 'сізге', мені: 'сізді', менде: 'сізде', менен: 'сізден', менімен: 'сізбен', өзім: 'өзіңіз',
};
const kkVerbEnding = /(?:мын|бын|пын|мін|бін|пін)$/u;
const kkPossessive = /(?:ым|ім|ымды|імді|ымның|імнің|ыма|іме|ымда|імде|ымнан|імнен|ыммен|іммен)$/u;

function addressKazakh(text: string): string | null {
  const { parts, words } = split(text);
  if (!words.length) return text;
  const lower = (index: number) => parts[index]!.toLowerCase();
  // Possessive endings ("менің әйелім") would need suffix changes this rule set does not attempt.
  if (words.some((index) => lower(index) === 'менің')) return null;
  const last = words.at(-1)!;
  const pronounFirst = lower(words[0]!) === 'мен';
  let firstPerson = pronounFirst;
  for (const index of words) {
    const word = lower(index);
    if (index === words[0] && pronounFirst) {
      parts[index] = withCase(parts[index]!, 'сіз');
      continue;
    }
    if (kkPronouns[word]) {
      parts[index] = withCase(parts[index]!, kkPronouns[word]!);
      continue;
    }
    if (index === last && kkVerbEnding.test(word)) {
      parts[index] = withCase(parts[index]!, word.replace(/(?:мын|бын|пын)$/u, 'сыз').replace(/(?:мін|бін|пін)$/u, 'сіз'));
      firstPerson = true;
      continue;
    }
    if (kkVerbEnding.test(word) || (word.length > 4 && kkPossessive.test(word))) return null;
  }
  const body = parts.join('');
  if (!firstPerson || pronounFirst) return body;
  return `${withCase(body, 'сіз')} ${lowerFirst(body)}`;
}

/**
 * Rephrases a stored first-person fact for a reply, e.g. "я не работаю по воскресеньям" → "вы не работаете по воскресеньям".
 * Returns null when the grammar is not certain, so callers quote the user's own words instead.
 */
export function addressUser(text: string): string | null {
  const language = detectLanguage(text);
  if (language === 'en') return addressEnglish(text);
  return language === 'ru' ? addressRussian(text) : addressKazakh(text);
}

/** A memory as the assistant says it back: rephrased when certain, otherwise quoted verbatim. */
export function describeMemory(content: string, options: { capitalize?: boolean } = {}): string {
  const addressed = addressUser(content);
  if (addressed === null) return detectLanguage(content) === 'en' ? `“${content}”` : `«${content}»`;
  if (options.capitalize) return addressed.charAt(0).toUpperCase() + addressed.slice(1);
  // Only a pronoun the rephrasing put first is lowered; a name such as "Асан — мой брат" keeps its capital.
  return /^(?:вы|вас|вам|ваш\p{L}*|you|your\p{L}*|сіз\p{L}*)(?!\p{L})/iu.test(addressed) ? lowerFirst(addressed) : addressed;
}

const stopWords = new Set(['я', 'мне', 'меня', 'мой', 'моя', 'мои', 'моё', 'мое', 'что', 'это', 'то', 'не', 'и', 'а', 'в', 'на', 'по',
  'с', 'у', 'о', 'об', 'про', 'для', 'до', 'i', 'me', 'my', 'that', 'the', 'a', 'an', 'to', 'on', 'in', 'at', 'of', 'and', 'is', 'am',
  'are', 'do', 'don', 't', 'not', 'мен', 'менің', 'маған', 'екенін', 'және', 'емес', 'вы', 'you', 'your', 'сіз']);

function stems(text: string): Set<string> {
  const words = text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word && !stopWords.has(word));
  return new Set(words.map((word) => (word.length > 5 ? word.slice(0, 5) : word)));
}

/** Scores how well a "forget that …" phrase matches a stored memory (0…1). */
export function memoryMatchScore(query: string, content: string): number {
  const wanted = stems(query);
  if (!wanted.size) return 0;
  const available = stems(content);
  let found = 0;
  for (const stem of wanted) if (available.has(stem)) found++;
  return found / wanted.size;
}

export function sameMemory(left: string, right: string): boolean {
  const key = (value: string) => normalizeMemoryText(value).toLowerCase().replaceAll('ё', 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return key(left) === key(right);
}
