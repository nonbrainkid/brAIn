/**
 * Which kind of destination a link may point at. Each policy accepts only its own provider endpoint, so a sign-in link
 * can never be redirected to a record host and a record link can never be an authorize endpoint. Default: `record`.
 */
export type ReplyLinkPolicy = 'record' | 'google-oauth' | 'notion-oauth' | 'github-commit' | 'notion-help';

/** A tappable span of a reply. `offset` and `length` count UTF-16 code units (JS string indices) in the reply text. */
export interface ReplyLink {
  offset: number;
  length: number;
  url: string;
  policy?: ReplyLinkPolicy;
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

const policies: Record<Exclude<ReplyLinkPolicy, 'record'>, (url: URL) => boolean> = {
  'google-oauth': (url) => url.hostname === 'accounts.google.com' && url.pathname === '/o/oauth2/v2/auth',
  'notion-oauth': (url) => url.hostname === 'api.notion.com' && url.pathname === '/v1/oauth/authorize',
  'github-commit': (url) => url.hostname === 'github.com' && /^\/[^/]+\/[^/]+\/commit\/[0-9a-f]{7,64}$/u.test(url.pathname),
  'notion-help': (url) => url.hostname === 'www.notion.com' && url.pathname.startsWith('/help/'),
};

/**
 * Only plain https links are ever shown as links. By default these are the Google and Notion hosts that produce records;
 * other policies accept exactly one provider endpoint each.
 */
export function safeReplyUrl(value: string | undefined, policy: ReplyLinkPolicy = 'record'): string | undefined {
  if (!value || value.length > maxLinkUrlLength) return undefined;
  try {
    const url = new URL(value);
    const allowed = policy === 'record' ? allowedHosts.has(url.hostname) : policies[policy]?.(url) === true;
    return url.protocol === 'https:' && allowed && !url.username && !url.password && !url.port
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
    const url = safeReplyUrl(link.url, link.policy);
    if (!url || !Number.isInteger(link.offset) || !Number.isInteger(link.length) || link.offset < end || link.length < 1
      || link.offset + link.length > text.length || !text.slice(link.offset, link.offset + link.length).trim()) continue;
    if (result.length >= maxTelegramEntities) break;
    result.push({ offset: link.offset, length: link.length, url, ...(link.policy ? { policy: link.policy } : {}) });
    end = link.offset + link.length;
  }
  return result;
}

/** Telegram `entities` for the text, or none when the message could not be sent as one message anyway. */
export function telegramLinkEntities(text: string, links: readonly ReplyLink[] | undefined): TelegramTextLink[] {
  if (!links?.length || text.length > maxTelegramTextLength) return [];
  return validReplyLinks(text, links).map(({ offset, length, url }) => ({ type: 'text_link', offset, length, url }));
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

/**
 * Reply text `before + label + after` whose `label` is a tappable link. A URL that fails its policy leaves the label as
 * plain text, so an unverified address is never shown.
 */
export function linkedLine(before: string, label: string, after: string, url: string | undefined, policy: ReplyLinkPolicy = 'record'):
  { text: string; links?: ReplyLink[] } {
  const text = `${before}${label}${after}`;
  const safe = safeReplyUrl(url, policy);
  return safe ? { text, links: [{ offset: before.length, length: label.length, url: safe, policy }] } : { text };
}

/** A reply line with an optional tappable span, `start`/`end` being string indices within that line. */
export type LinkedReplyLine = string | { text: string; link?: { start: number; end: number; url: string; policy?: ReplyLinkPolicy } };

/** Joins lines with newlines and turns each line's span into a link on the joined text. */
export function joinReplyLines(lines: readonly LinkedReplyLine[], separator = '\n'): { text: string; links?: ReplyLink[] } {
  const links: ReplyLink[] = [];
  let text = '';
  lines.forEach((line, index) => {
    if (index) text += separator;
    if (typeof line === 'string') {
      text += line;
      return;
    }
    if (line.link) links.push({ offset: text.length + line.link.start, length: line.link.end - line.link.start, url: line.link.url,
      ...(line.link.policy ? { policy: line.link.policy } : {}) });
    text += line.text;
  });
  return links.length ? { text, links } : { text };
}

/** The line `before + title + after`, with `title` tappable when `url` is a valid record link; otherwise the line shows `fallback`. */
export function titleLinkLine(before: string, title: string, after: string, url: string | undefined): LinkedReplyLine {
  const safe = safeReplyUrl(url);
  return safe && title.trim() ? { text: `${before}${title}${after}`, link: { start: before.length, end: before.length + title.length, url: safe } }
    : `${before}${title}${after}`;
}
