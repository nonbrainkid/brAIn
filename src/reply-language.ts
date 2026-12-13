import type { ConversationTurn } from './agent-contracts.js';

export type ReplyLanguage = 'en' | 'ru' | 'kk';

const listLine = /^\s*(?:[•·▪◦‣*–—-]|\d{1,2}[.)]|\d{1,2}[./]\d{1,2}|\d{4}-\d{2}-\d{2}|\d{1,2}\s+\p{L}{3,}\.?\s*(?:\(|,))/u;
const englishWords = new Set(['the', 'a', 'an', 'to', 'at', 'on', 'in', 'of', 'for', 'and', 'or', 'is', 'are', 'it', 'my', 'me', 'i', 'you',
  'we', 'that', 'this', 'with', 'from', 'please', 'add', 'remind', 'what', 'when', 'where', 'can', 'could', 'will', 'would', 'have', 'has',
  'be', 'not', 'do', 'tomorrow', 'today', 'meeting', 'time', 'about', 'after', 'before', 'next']);
/** Latin text must be this long to pull a conversation away from Russian or Kazakh: a lone slang word or a pasted phrase must not. */
const switchWords = 8;

/**
 * The language of the author's own words, or undefined when the message does not say: times, numbers, dates, emoji, a lone slang
 * or transliterated word. Pasted list rows (a Russian timetable under “Add it to my schedule”) and quoted titles do not count.
 * `from` is the language the conversation is already in; English must then be written out in full to replace it.
 */
export function detectLanguage(text: string, from?: ReplyLanguage): ReplyLanguage | undefined {
  const lines = text.split(/\r\n?|\n/u);
  const own = lines.length > 1 ? lines.filter((line) => !listLine.test(line)).join(' ') : text;
  const basis = own.replace(/«[^»]*»|“[^”]*”|"[^"]*"/gu, ' ');
  if (/[әғқңөұүһі]/iu.test(basis)) return 'kk';
  const cyrillic = basis.match(/[а-яё]/giu)?.length ?? 0;
  const words = basis.match(/[a-z]{2,}/giu) ?? [];
  const latin = words.join('').length;
  if (cyrillic >= 2 && cyrillic >= latin) return 'ru';
  if (!words.length || words.length < 2) return undefined;
  const known = words.filter((word) => englishWords.has(word.toLowerCase())).length;
  // A short line counts only when almost every word is plain English (“What can you do?”), not when it holds a slang word.
  if (from && from !== 'en') return (words.length >= switchWords && known >= 3) || (words.length >= 3 && known / words.length >= 0.8) ? 'en' : undefined;
  return known >= 1 ? 'en' : undefined;
}

/** The language of the newest user message in the recent conversation that says one. */
export function conversationLanguage(turns: readonly ConversationTurn[] | undefined): ReplyLanguage | undefined {
  for (const turn of [...(turns ?? [])].reverse()) {
    if (turn.role !== 'user') continue;
    const language = detectLanguage(turn.text);
    if (language) return language;
  }
}

/** Configured language first, then the message itself, then the conversation, then the Telegram hint, then English. */
export function resolveReplyLanguage(options: { configured?: ReplyLanguage; text?: string; turns?: readonly ConversationTurn[];
  hint?: ReplyLanguage }): ReplyLanguage {
  if (options.configured) return options.configured;
  const earlier = conversationLanguage(options.turns);
  const stated = options.text === undefined ? undefined : detectLanguage(options.text, earlier);
  return stated ?? earlier ?? options.hint ?? 'en';
}
