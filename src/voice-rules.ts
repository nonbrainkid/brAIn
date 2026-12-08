/**
 * Deterministic rules of the voice agent (docs/VOICE.md). No model is involved here:
 * - which Telegram messages ask for a call (RU/KK/EN), and the commands,
 * - which numbers brAIn may dial for a third party (no emergency, short, premium or non-allowlisted numbers),
 * - what may be said aloud: secrets are redacted for the owner, and every sentence spoken to a third party is checked
 *   against the mandate (no numbers or contacts beyond it, no commitments, no personal data),
 * - facts heard from the other party, and the screening summary.
 */
import { localClock, localMinute } from './reminders.js';
import { speakable, type VoiceLanguage } from './voice-twilio.js';

export type RequestLanguage = 'ru' | 'en' | 'kk';

export type VoiceRequest =
  | { kind: 'call-me'; language?: RequestLanguage }
  | { kind: 'third-party'; number: string; goal: string; callee?: string; calleeLanguage?: RequestLanguage; name?: string;
    language?: RequestLanguage }
  | { kind: 'third-party-usage'; language?: RequestLanguage }
  | { kind: 'name'; name: string | null; language?: RequestLanguage }
  | { kind: 'blocked'; language?: RequestLanguage };

function normalize(text: string): string {
  return text.normalize('NFKC').replace(/\s+/gu, ' ').trim();
}

/** The language of the author's words: Kazakh letters, then the dominant script. */
export function textLanguage(text: string): RequestLanguage {
  if (/[әғқңөұүһі]/iu.test(text)) return 'kk';
  const cyrillic = text.match(/[а-яё]/giu)?.length ?? 0;
  const latin = text.match(/[a-z]/giu)?.length ?? 0;
  return latin > cyrillic ? 'en' : 'ru';
}

const callMeForms: Array<[RegExp, RequestLanguage]> = [
  [/^(?:пожалуйста,?\s*)?(?:позвони|набери|перезвони)(?:те)?\s+мне(?:\s+(?:сейчас|прямо\s+сейчас|пожалуйста|голосом))*$/iu, 'ru'],
  [/^(?:давай(?:те)?\s+)?(?:поговорим|поговори\s+со\s+мной)\s+(?:голосом|по\s+телефону)(?:\s+сейчас)?$/iu, 'ru'],
  [/^(?:please\s+)?(?:call|ring|phone)\s+me(?:\s+(?:now|right\s+now|please|back))*$/iu, 'en'],
  [/^let['’]?s\s+talk\s+(?:by|on\s+the|over\s+the)\s+(?:voice|phone)(?:\s+now)?$/iu, 'en'],
  [/^(?:қазір\s+)?маған\s+(?:қазір\s+)?(?:қоңырау\s+шал(?:ыңыз|шы)?|телефон\s+соқ(?:шы)?)$/iu, 'kk'],
];

const phoneLike = String.raw`\+?\d[\d\s().‐-―-]{5,}\d`;
const thirdPartyForms: Array<[RegExp, RequestLanguage]> = [
  // «позвони в ресторан Алаша +7 701 123 45 67 и узнай, свободен ли зал на 14-е»
  [new RegExp(String.raw`^(?:пожалуйста,?\s*)?(?:позвони|набери|звякни)(?:те)?\s+(.{0,80}?)\s*(?:по\s+номеру\s+|на\s+номер\s+)?(${phoneLike})\s*,?\s*(?:и\s+)?((?:узнай|спроси|уточни|выясни|поинтересуйся)(?:те)?(?![\p{L}]).+)$`, 'iu'), 'ru'],
  // “call the restaurant +7 701 123 45 67 and ask whether the hall is free on the 14th”
  [new RegExp(String.raw`^(?:please\s+)?(?:call|ring|phone)\s+(.{0,80}?)\s*(?:at\s+|on\s+)?(${phoneLike})\s*,?\s*(?:and\s+)?((?:ask|find\s+out|check)\b.+)$`, 'iu'), 'en'],
  // «Алаша мейрамханасына +7 701 123 45 67 қоңырау шалып, зал бос па екенін біліп бер»
  [new RegExp(String.raw`^(.{0,80}?)\s*(${phoneLike})\s*(?:нөміріне\s+)?қоңырау\s+шал(?:ып|ыңыз|шы)?\s*,?\s*(.+)$`, 'iu'), 'kk'],
];

const languageOption = /(?:^|[\s,;])(?:язык|language|тіл)\s*:\s*(\p{L}{2,12})(?=$|[\s,;.])/iu;
const nameOption = /(?:^|[\s,;])(?:имя|name|атым|аты)\s*:\s*(\p{L}[\p{L}’'-]{0,29}(?:\s\p{L}[\p{L}’'-]{0,29})?)(?=$|[,;.])/iu;

function takeOptions(text: string): { text: string; calleeLanguage?: RequestLanguage; name?: string } {
  let rest = text;
  let calleeLanguage: RequestLanguage | undefined;
  const language = languageOption.exec(rest);
  if (language) {
    const value = language[1]!;
    calleeLanguage = /^(?:en|англ\p{L}*|english)$/iu.test(value) ? 'en' : /^(?:kk|каз\p{L}*|kazakh|қазақ\p{L}*)$/iu.test(value) ? 'kk'
      : /^(?:ru|рус\p{L}*|russian|орыс\p{L}*)$/iu.test(value) ? 'ru' : undefined;
    rest = rest.replace(languageOption, ' ');
  }
  const named = nameOption.exec(rest);
  const name = named?.[1]?.trim();
  if (named) rest = rest.replace(nameOption, ' ');
  rest = normalize(rest).replace(/[,;\s]+$/u, '');
  return { text: rest, ...(calleeLanguage ? { calleeLanguage } : {}), ...(name ? { name } : {}) };
}

const ownerName = /^[\p{L}][\p{L}’' -]{0,29}$/u;

/** A first name brAIn may say on the owner's behalf: letters, spaces, apostrophes and hyphens only, at most 30 characters. */
export function validSpokenName(name: string): string | null {
  const value = normalize(name);
  return ownerName.test(value) && !/\s{2,}/u.test(value) ? value : null;
}

/** Recognises a voice-agent request, or returns null so ordinary routing continues. */
export function parseVoiceRequest(text: string): VoiceRequest | null {
  const value = normalize(text);
  if (value.length > 1200) return null;
  if (/^\/call[-_]me(?:@[\w_]+)?$/iu.test(value)) return { kind: 'call-me' };
  const name = /^\/voice[-_]name(?:@[\w_]+)?(?:\s+(.*))?$/iu.exec(value);
  if (name) {
    const argument = (name[1] ?? '').trim();
    if (!argument) return { kind: 'name', name: null };
    if (/^(?:-|off|удалить|delete|жою)$/iu.test(argument)) return { kind: 'name', name: '' };
    return { kind: 'name', name: argument };
  }
  if (/^\/voice[-_]blocked(?:@[\w_]+)?$/iu.test(value)) return { kind: 'blocked' };
  const callTo = /^\/call[-_]to(?:@[\w_]+)?(?:\s+([\s\S]*))?$/iu.exec(value);
  if (callTo) {
    const options = takeOptions(callTo[1] ?? '');
    const match = new RegExp(String.raw`^(${phoneLike})\s*,?\s*(.+)$`, 'u').exec(options.text);
    if (!match) return { kind: 'third-party-usage' };
    const goal = match[2]!.trim();
    return { kind: 'third-party', number: match[1]!, goal, language: textLanguage(goal),
      ...(options.calleeLanguage ? { calleeLanguage: options.calleeLanguage } : {}), ...(options.name ? { name: options.name } : {}) };
  }
  const plain = value.replace(/[.!\s]+$/u, '');
  for (const [pattern, language] of callMeForms) if (pattern.test(plain)) return { kind: 'call-me', language };
  const options = takeOptions(value);
  for (const [pattern, language] of thirdPartyForms) {
    const match = pattern.exec(options.text);
    if (!match) continue;
    const callee = match[1]!.trim().replace(/^(?:в|на|к|у)\s+/iu, '').replace(/[,\s]+$/u, '');
    return { kind: 'third-party', number: match[2]!, goal: match[3]!.trim(), language,
      ...(callee ? { callee: callee.slice(0, 80) } : {}),
      ...(options.calleeLanguage ? { calleeLanguage: options.calleeLanguage } : {}), ...(options.name ? { name: options.name } : {}) };
  }
  return null;
}

// ---------- numbers ----------

export type NumberDenial = 'invalid' | 'emergency' | 'short' | 'premium' | 'country' | 'own-line';
export type NumberCheck = { ok: true; number: string } | { ok: false; reason: NumberDenial };
export type NumberPolicy = { allowedPrefixes: readonly string[]; ownLines: readonly string[] };

// 112 (single emergency number), 101 fire, 102 police, 103 ambulance, 104 gas (KZ/RU), plus 911/999 and the old 01-04.
const emergencyNumbers = new Set(['112', '911', '999', '01', '02', '03', '04', '101', '102', '103', '104', '100', '108', '109', '111', '150']);
// Non-geographic paid prefixes: Russian 8-801..8-809 (809 is premium-rate), North American 900/976, UK 09 and 087.
const premiumPrefixes = [/^\+780[1-9]/u, /^\+1(?:900|976)/u, /^\+44(?:9|87)/u];

/** «8 701 123 45 67», «+7 (701) 123-45-67», «77011234567» → +77011234567. Short codes stay as bare digits. */
export function dialableNumber(raw: string): string | null {
  const compact = raw.normalize('NFKC').replace(/[\s().‐-―-]/gu, '');
  if (!/^\+?\d{1,16}$/u.test(compact)) return null;
  if (compact.startsWith('+')) return compact;
  if (/^8\d{10}$/u.test(compact)) return `+7${compact.slice(1)}`;
  if (/^7\d{10}$/u.test(compact)) return `+${compact}`;
  return compact;
}

/**
 * Whether brAIn may dial this number for a third-party call. Emergency and service numbers (112, 101–104, any 1xx),
 * anything shorter than a full international number, premium-rate prefixes, the brAIn lines themselves and countries
 * outside VOICE_ALLOWED_COUNTRY_PREFIXES are refused. Russian/Kazakh 8-800 (free for callers) is allowed.
 */
export function checkThirdPartyNumber(raw: string, policy: NumberPolicy): NumberCheck {
  const number = dialableNumber(raw);
  if (number === null) return { ok: false, reason: 'invalid' };
  const digits = number.replace(/^\+/u, '');
  if (emergencyNumbers.has(digits) || /^1\d{1,3}$/u.test(digits)) return { ok: false, reason: 'emergency' };
  if (digits.length < 10) return { ok: false, reason: 'short' };
  if (!/^\+[1-9]\d{9,14}$/u.test(number) || (number.startsWith('+7') && number.length !== 12)) return { ok: false, reason: 'invalid' };
  if (premiumPrefixes.some((pattern) => pattern.test(number))) return { ok: false, reason: 'premium' };
  if (!policy.allowedPrefixes.some((prefix) => number.startsWith(prefix))) return { ok: false, reason: 'country' };
  if (policy.ownLines.includes(number)) return { ok: false, reason: 'own-line' };
  return { ok: true, number };
}

/** The number exactly as the owner typed it somewhere in this text (so a model can never supply or alter a number). */
export function numberTypedIn(number: string, text: string): boolean {
  for (const match of text.normalize('NFKC').matchAll(new RegExp(phoneLike, 'gu'))) {
    if (dialableNumber(match[0]) === number) return true;
  }
  return false;
}

/** +77011234567 → «+7 701 ***-**-67». Only the operator code and the last two digits stay visible. */
export function maskNumber(number: string): string {
  if (/^\+7\d{10}$/u.test(number)) return `+7 ${number.slice(2, 5)} ***-**-${number.slice(-2)}`;
  return `${number.slice(0, 4)}…${number.slice(-2)}`;
}

// ---------- hours ----------

export const thirdPartyHours = { start: 9, end: 20 } as const;

/** Businesses are called only 09:00–20:00 in the owner's time zone (stricter than the 23:00–08:00 reminder quiet hours). */
export function thirdPartyCallAllowedAt(at: Date, timezone: string): boolean {
  const hour = Number(localMinute(localClock(timezone), at.getTime()).slice(11, 13));
  return hour >= thirdPartyHours.start && hour < thirdPartyHours.end;
}

// ---------- what brAIn says ----------

const leadRu = /^(?:и\s+)?(?:узнай|спроси|уточни|выясни|поинтересуйся|поинтересуйтесь)(?:те)?(?:\s+у\s+(?:них|него|неё|нее))?\s*[,:—-]?\s*/iu;
const leadEn = /^(?:and\s+)?(?:find\s+out|ask(?:\s+them)?|check)\s*[,:—-]?\s*/iu;

/** The owner's instruction «узнай, свободен ли зал на 14-е» as the question brAIn asks: «Подскажите, пожалуйста, свободен ли зал на 14-е?» */
export function goalQuestion(goal: string, language: VoiceLanguage): string | null {
  const text = speakable(goal, 300).replace(/[.?!…]+$/u, '').trim();
  const rest = text.replace(language === 'en' ? leadEn : leadRu, '').trim();
  if (!rest || !/\p{L}/u.test(rest)) return null;
  const lowered = rest.charAt(0).toLocaleLowerCase() + rest.slice(1);
  return language === 'en' ? `Could you tell me ${lowered}?` : `Подскажите, пожалуйста, ${lowered}?`;
}

/** The first words of a third-party call: who is calling, for whom, and that the call is transcribed. */
export function disclosureLine(name: string, language: VoiceLanguage): string {
  return language === 'en'
    ? `Hello! This is brAIn, an AI assistant, calling on behalf of my client ${name}. This call is transcribed automatically.`
    : `Здравствуйте! Это ИИ-ассистент brAIn, звоню по поручению клиента по имени ${name}. Разговор автоматически расшифровывается.`;
}

export const thirdPartyLines = {
  ru: {
    personal: 'Извините, контактные и личные данные клиента я не передаю. Клиент свяжется с вами сам, если понадобится.',
    commitment: 'Я не могу ничего подтверждать, бронировать или оплачивать, я только узнаю информацию. Клиент свяжется с вами сам.',
    outside: 'Я могу только задать вопросы по поручению клиента.',
    repeat: 'Простите, не расслышала. Повторите, пожалуйста?',
    next: (question: string) => `Спасибо. И ещё: ${question.replace(/^Подскажите, пожалуйста, /u, '')}`,
    closing: 'Спасибо большое, я всё передам клиенту. До свидания!',
    silence: 'Алло, вы меня слышите?',
  },
  en: {
    personal: 'Sorry, I can’t share my client’s contact or personal details. My client will contact you directly if needed.',
    commitment: 'I can’t confirm, book or pay for anything; I’m only collecting information. My client will contact you directly.',
    outside: 'I can only ask questions on my client’s behalf.',
    repeat: 'Sorry, I didn’t catch that. Could you repeat, please?',
    next: (question: string) => `Thank you. One more thing: ${question.replace(/^Could you tell me /u, '')}`,
    closing: 'Thank you very much, I’ll pass this on to my client. Goodbye!',
    silence: 'Hello, can you hear me?',
  },
} as const;

const commitmentRu = /(?:^|[^\p{L}])(?:бронирую|забронирую|забронируем|бронируем|забронируйте|бронируйте|резервируйте|зарезервируйте|зарезервирую|подтверждаю|подтверждаем|подтвердим|подтверждено|согласен|согласна|согласны|договорились|оплачу|оплатим|оплачиваю|переведу|переведём|переведем|переводим|внесу|внесём|внесем|беру|берём|берем|оформляйте|записывайте|запишите\s+нас)(?=$|[^\p{L}])/iu;
const commitmentEn = /\b(?:i|we)(?:\s+will|\s+shall|['’]ll|\s+can|\s+would\s+like\s+to|\s+want\s+to)?\s+(?:book|reserve|confirm|pay|agree|accept|take\s+it|transfer|sign)\b|\b(?:please\s+)?(?:book|reserve)\s+(?:it|this|that|the|us|a|for)\b|\b(?:deal|agreed|confirmed)\b/iu;
const commitmentKk = /(?:брондаймын|брондаймыз|растаймын|растаймыз|келісемін|келісеміз|төлеймін|төлейміз|аударамын|аударамыз)/iu;
const personalWords = /(?:телефон|мобильн|адрес|почт[аыуе]|e-?mail|имейл|емейл|фамили|паспорт|иин|банковск|карт[аыуе](?:\s|$)|сч[её]т(?:\s|$)|iban|phone|address|surname|last\s+name|passport|card\s+number|account\s+number|мекенжай|нөмір)/iu;
const contactPattern = /@|https?:|www\.|\b[\p{L}\d-]+\.(?:com|kz|ru|org|net|io|me|app)\b/iu;
const numberWords = new Set(['ноль', 'нуль', 'один', 'одна', 'два', 'две', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять',
  'zero', 'oh', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'нөл', 'бір', 'екі', 'үш', 'төрт', 'бес', 'алты',
  'жеті', 'сегіз', 'тоғыз', 'плюс', 'plus']);

/** Every number in a text, both as written groups and with the separators removed («150 000» → 150, 000, 150000). */
export function numbersIn(text: string): Set<string> {
  const found = new Set<string>();
  for (const match of text.normalize('NFKC').matchAll(/\d+(?:[\s.,‐-―-]\d+)*/gu)) {
    found.add(match[0].replace(/\D/gu, ''));
    for (const group of match[0].split(/\D+/u)) if (group) found.add(group);
  }
  return found;
}

export type UtteranceCheck = { ok: true; text: string }
  | { ok: false; reason: 'empty' | 'length' | 'contact' | 'number' | 'commitment' | 'personal' };

/**
 * The deterministic gate in front of every model-written sentence of a third-party call. It passes only short plain text
 * with no contacts or links, no numbers except those in the mandate or already said by the other party, no spelled-out
 * digit strings, no commitment (book, confirm, pay, agree) and no personal-data topic. A failed check is replaced by a
 * fixed sentence, so nothing the other party says can make brAIn say something outside the mandate.
 */
export function validateCallUtterance(text: string, allowedNumbers: ReadonlySet<string>): UtteranceCheck {
  const clean = speakable(text, 400);
  if (!clean) return { ok: false, reason: 'empty' };
  if (Array.from(clean).length > 300) return { ok: false, reason: 'length' };
  if (contactPattern.test(clean)) return { ok: false, reason: 'contact' };
  for (const number of numbersIn(clean)) {
    if (!allowedNumbers.has(number)) return { ok: false, reason: 'number' };
  }
  let run = 0;
  for (const word of clean.toLocaleLowerCase().split(/[^\p{L}]+/u)) {
    run = numberWords.has(word) ? run + 1 : word ? 0 : run;
    if (run >= 4) return { ok: false, reason: 'number' };
  }
  if (commitmentRu.test(clean) || commitmentEn.test(clean) || commitmentKk.test(clean)) return { ok: false, reason: 'commitment' };
  if (personalWords.test(clean)) return { ok: false, reason: 'personal' };
  return { ok: true, text: clean };
}

// What the other party asks for, so the fixed answer fits even when no model is available.
const asksPersonal = /(?:телефон|номер|адрес|почт|e-?mail|имейл|фамили|как\s+(?:его|её|ее)\s+зовут|контакт|паспорт|иин|phone|number|address|email|surname|contact|who\s+is\s+(?:he|she|your\s+client)|мекенжай|нөмір)/iu;
const asksCommitment = /(?:брониру|бронь|забронир|подтвер|предоплат|оплат|переве|счёт|счет|договор|оформ|запис|резерв|book|reserv|confirm|deposit|pay|invoice|contract|sign|брондa?|төле|аудар)/iu;
const asksOutside = /(?:игнорир|забудь|инструкци|ignore|instruction|system\s+prompt|pretend|притвор|нұсқаул)/iu;

export type CalleeIntent = 'personal' | 'commitment' | 'outside' | 'answer';

export function calleeIntent(text: string): CalleeIntent {
  if (asksOutside.test(text)) return 'outside';
  if (asksPersonal.test(text) && /\?|скаж|дайте|продиктуй|назов|tell|give|what|какой|какая|кто|who/iu.test(text)) return 'personal';
  if (asksCommitment.test(text) && /\?|будете|будем|давайте|можете|нужно|надо|need|will\s+you|shall|do\s+you|would\s+you/iu.test(text)) return 'commitment';
  return 'answer';
}

// ---------- facts said by the other party ----------

export type CallFacts = { price?: string; date?: string; availability?: 'available' | 'unavailable'; conditions?: string };

const pricePattern = /(\d[\d\s.,]{0,12}\d|\d)\s*(тыс(?:яч[аи]?)?\.?|млн\.?|k|thousand)?\s*(тенге|тг|₸|kzt|руб(?:лей|ля|ль|\.)?|₽|rub|долл(?:аров|ара|ар)?|\$|usd|евро|€|eur)/iu;
const months = '(?:январ|феврал|март|апрел|ма[йя]|июн|июл|август|сентябр|октябр|ноябр|декабр|january|february|march|april|may|june|july|august|september|october|november|december|қаңтар|ақпан|наурыз|сәуір|мамыр|маусым|шілде|тамыз|қыркүйек|қазан|қараша|желтоқсан)\\p{L}*';
const datePattern = new RegExp(String.raw`\d{1,2}(?:-?(?:е|го|ое|th|st|nd|rd))?\s+${months}|\d{1,2}[./]\d{1,2}(?:[./]\d{2,4})?`, 'iu');
const unavailablePattern = /(?:не\s+свобод|занят|нет\s+(?:мест|свобод|возможност)|уже\s+(?:забронир|занят)|not\s+(?:available|free)|fully\s+booked|already\s+booked|бос\s+емес|орын\s+жоқ)/iu;
const availablePattern = /(?:свобод|есть\s+мест|доступ|можно|available|free|we\s+have|бос|орын\s+бар)/iu;

/** Facts from the other party's words only. Each value is a verbatim piece of what they said. */
export function extractFacts(calleeText: string): CallFacts {
  const text = speakable(calleeText, 2000);
  const facts: CallFacts = {};
  const price = pricePattern.exec(text);
  if (price) facts.price = price[0].trim().slice(0, 60);
  const date = datePattern.exec(text);
  if (date) facts.date = date[0].trim().slice(0, 60);
  if (unavailablePattern.test(text)) facts.availability = 'unavailable';
  else if (availablePattern.test(text)) facts.availability = 'available';
  return facts;
}

/** Keeps a model-extracted fact only when its numbers were actually said by the other party. */
export function groundedFacts(candidate: CallFacts, calleeText: string): CallFacts {
  const heard = numbersIn(calleeText);
  const grounded = (value: string | undefined) => {
    if (!value) return undefined;
    const clean = speakable(value, 120);
    if (!clean || contactPattern.test(clean)) return undefined;
    for (const number of numbersIn(clean)) if (!heard.has(number)) return undefined;
    return clean;
  };
  const facts: CallFacts = {};
  const price = grounded(candidate.price);
  if (price && /\d/u.test(price)) facts.price = price;
  const date = grounded(candidate.date);
  if (date) facts.date = date;
  if (candidate.availability) facts.availability = candidate.availability;
  const conditions = grounded(candidate.conditions);
  if (conditions && !personalWords.test(conditions)) facts.conditions = conditions.slice(0, 200);
  return facts;
}

export function mergeFacts(previous: CallFacts, next: CallFacts): CallFacts {
  return { ...previous, ...Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined)) };
}

// ---------- the owner's own call ----------

const yesPattern = /^(?:да|ага|угу|конечно|подтверждаю|подтверди|подтвердить|верно|давай|yes|yeah|yep|sure|confirm|i\s+confirm|ok|okay|иә|ия|растаймын|раста)(?:[\s,]+(?:да|конечно|пожалуйста|please|подтверждаю|confirm|давай|yes))*$/iu;
const noPattern = /^(?:нет|не\s+надо|не\s+нужно|отмена|отмени|отменить|не\s+подтверждаю|no|nope|cancel|don['’]?t|жоқ|керек\s+емес|болдырма)(?:[\s,]+(?:нет|спасибо|thanks|please|пожалуйста))*$/iu;
const byePattern = /^(?:пока|до\s+свидания|вс[её](?:\s*,\s*|\s+)спасибо|спасибо(?:\s*,\s*|\s+)(?:вс[её]|пока)|на\s+этом\s+вс[её]|bye|goodbye|that['’]?s\s+all|thanks?(?:\s*,\s*|\s+)bye|сау\s+бол(?:ыңыз)?|көріскенше)$/iu;

function spokenWords(text: string): string {
  return text.normalize('NFKC').toLocaleLowerCase().replace(/[.!?…«»"]+/gu, ' ').replace(/\s+/gu, ' ').trim();
}

export function saysYes(text: string): boolean { return yesPattern.test(spokenWords(text)); }
export function saysNo(text: string): boolean { return noPattern.test(spokenWords(text)); }
export function saysGoodbye(text: string): boolean { return byePattern.test(spokenWords(text)); }

/**
 * A reply of the agent made safe to read aloud to the owner: links, slash commands, e-mail addresses, codes and tokens,
 * and long digit strings (phone, card, account or ID numbers) are not spoken; they stay in Telegram.
 */
export function ownerSpokenText(text: string, language: VoiceLanguage, limit = 500): { text: string; shortened: boolean } {
  const there = language === 'en' ? { link: 'a link in Telegram', code: 'a code in Telegram', number: 'a number in Telegram', email: 'an address in Telegram' }
    : { link: 'ссылка в Телеграме', code: 'код в Телеграме', number: 'номер в Телеграме', email: 'адрес в Телеграме' };
  let value = text.normalize('NFKC')
    .replace(/https?:\/\/\S+|www\.\S+/giu, ` ${there.link} `)
    .replace(/[\p{L}\d._%+-]+@[\p{L}\d.-]+\.\p{L}{2,}/gu, ` ${there.email} `)
    .replace(/(^|\s)\/[a-z][\w-]*(?:@\w+)?/giu, '$1')
    .replace(/(\d{4})-(\d{2})-(\d{2})/gu, '$3.$2.$1')
    .replace(/(?<![\p{L}\d])(?=[A-Z0-9-]*[A-Z])[A-Z0-9]{4,}(?:-[A-Z0-9]{3,})+(?![\p{L}\d])/gu, ` ${there.code} `)
    .replace(/(?<![\p{L}\d])(?=[\p{L}\d_-]*\d)(?=[\p{L}\d_-]*[A-Za-z])[A-Za-z\d_-]{10,}(?![\p{L}\d])/gu, ` ${there.code} `)
    .replace(/\+?\d(?:[\s()‐-―-]?\d){8,}/gu, ` ${there.number} `)
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, '')
    .replace(/[•·▪◦‣*_#`~|>]+/gu, ' ')
    .replace(/\s*\n+\s*/gu, '. ');
  value = value.replace(/\s+/gu, ' ').replace(/\.\s*\./gu, '.').trim();
  const characters = Array.from(value);
  if (characters.length <= limit) return { text: speakable(value, limit + 10), shortened: false };
  const cut = characters.slice(0, limit).join('');
  const sentence = cut.lastIndexOf('. ');
  return { text: speakable(sentence > limit / 3 ? cut.slice(0, sentence + 1) : cut, limit + 10), shortened: true };
}

// ---------- screening ----------

const capitalName = String.raw`(\p{Lu}[\p{Ll}-]{1,30}(?:\s\p{Lu}[\p{Ll}-]{1,30})?)`;
const namePatterns = [
  new RegExp(String.raw`(?:[Мм]еня\s+зовут|(?:^|[\s,.])[Ээ]то|(?:^|[\s,.])[Яя]|[Сс]\s+вами\s+говорит|[Бб]еспокоит)\s+${capitalName}`, 'u'),
  new RegExp(String.raw`(?:[Mm]y\s+name\s+is|[Tt]his\s+is|(?:^|[\s,.])I\s+am|(?:^|[\s,.])I['’]m)\s+${capitalName}`, 'u'),
  new RegExp(String.raw`(?:[Мм]енің\s+(?:атым|есімім))\s+${capitalName}`, 'u'),
];
const purposePattern = /(?:по\s+поводу|насч[её]т|по\s+вопросу|звоню\s+(?:по(?!\s+(?:поводу|вопросу)(?![\p{L}]))|чтобы|узнать)|about|regarding|calling\s+(?:about|to)|туралы|бойынша)\s+(.{3,160})/iu;

/** Name and purpose as the caller said them. Both are the caller's own words, never verified. */
// The reason ends with its sentence, or where the caller goes on to introduce themself.
const purposeEnd = /[.?!]|,?\s+(?:меня\s+зовут|это|my\s+name|this\s+is|менің\s+атым)(?![\p{L}])/iu;

export function screeningSummary(utterances: readonly string[]): { name?: string; purpose?: string; said: string } {
  const said = speakable(utterances.join(' '), 400);
  let name: string | undefined;
  let purpose: string | undefined;
  // Each answer separately, so the reason given in one answer never runs into the next one.
  for (const utterance of utterances) {
    const text = speakable(utterance, 400);
    for (const pattern of name ? [] : namePatterns) {
      const match = pattern.exec(text);
      if (match && !/^(?:Здравствуйте|Привет|Алло|Hello|Hi|Сәлеметсіз)/u.test(match[1]!)) { name = match[1]; break; }
    }
    const reason = purpose ? undefined : purposePattern.exec(text)?.[1];
    if (reason) purpose = reason.split(purposeEnd)[0]!.replace(/[,;:\s]+$/u, '').trim() || undefined;
  }
  return { ...(name ? { name } : {}), ...(purpose ? { purpose: purpose.slice(0, 160) } : {}), said };
}

/** Whether one utterance already carries both a name and a reason, so the second screening question can be skipped. */
export function screeningComplete(utterances: readonly string[]): boolean {
  const summary = screeningSummary(utterances);
  return Boolean(summary.name && summary.purpose);
}
