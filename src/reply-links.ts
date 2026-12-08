/** A tappable span of a reply. `offset` and `length` count UTF-16 code units (JS string indices) in the reply text. */
export interface ReplyLink {
  offset: number;
  length: number;
  url: string;
}

/** Telegram entity for a tappable text span. The message text itself stays plain. */
export interface TelegramTextLink {
  type: 'text_link';
  offset: number;
  length: number;
  url: string;
}

export const maxTelegramTextLength = 4096;
export const maxTelegramEntities = 100;
const maxLinkUrlLength = 2048;
const allowedHosts = new Set([
  'calendar.google.com', 'www.google.com', 'tasks.google.com', 'docs.google.com',
  'app.notion.com', 'www.notion.so', 'notion.so',
]);

/** Only plain https links to the Google and Notion hosts that produce records are ever shown as links. */
export function safeReplyUrl(value: string | undefined): string | undefined {
  if (!value || value.length > maxLinkUrlLength) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && allowedHosts.has(url.hostname) && !url.username && !url.password && !url.port
      && url.href.length <= maxLinkUrlLength ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** Keeps only links that are valid for this text: in range, non-overlapping, allowed URL, within the entity limit. */
export function validReplyLinks(text: string, links: readonly ReplyLink[] | undefined): ReplyLink[] {
  const result: ReplyLink[] = [];
  let end = 0;
  for (const link of [...links ?? []].sort((a, b) => a.offset - b.offset)) {
    const url = safeReplyUrl(link.url);
    if (!url || !Number.isInteger(link.offset) || !Number.isInteger(link.length) || link.offset < end || link.length < 1
      || link.offset + link.length > text.length || !text.slice(link.offset, link.offset + link.length).trim()) continue;
    if (result.length >= maxTelegramEntities) break;
    result.push({ offset: link.offset, length: link.length, url });
    end = link.offset + link.length;
  }
  return result;
}

/** Telegram `entities` for the text, or none when the message could not be sent as one message anyway. */
export function telegramLinkEntities(text: string, links: readonly ReplyLink[] | undefined): TelegramTextLink[] {
  if (!links?.length || text.length > maxTelegramTextLength) return [];
  return validReplyLinks(text, links).map((link) => ({ type: 'text_link', ...link }));
}

/** Plain-text form for channels without entities: the URL follows the linked text, at the end of its line. */
export function inlineReplyLinks(text: string, links: readonly ReplyLink[] | undefined): string {
  let result = text;
  for (const link of validReplyLinks(text, links).reverse()) {
    const newline = result.indexOf('\n', link.offset + link.length);
    const at = newline === -1 ? result.length : newline;
    result = `${result.slice(0, at)} ${link.url}${result.slice(at)}`;
  }
  return result;
}
