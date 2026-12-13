import { randomBytes } from 'node:crypto';

/**
 * RFC 2822 / MIME message builder for the Gmail API (users.messages.send takes the whole message as base64url `raw`).
 * Everything that reaches a header is checked for CR, LF and other control characters first: a recipient or subject
 * that carried a line break could otherwise add a Bcc or a second To header (header injection).
 */

export class MimeError extends Error {
  constructor(readonly reason: 'address' | 'subject' | 'body' | 'header') {
    super(`Invalid email ${reason}`);
    this.name = 'MimeError';
  }
}

export interface MimeInput {
  to: string;
  subject: string;
  body: string;
  replyTo?: string;
  messageId: string;
  inReplyTo?: string;
  references?: readonly string[];
  date?: Date;
}

const controls = /[\u0000-\u001f\u007f\u0080-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/u;
const addressPattern = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/u;
const messageIdPattern = /^<[A-Za-z0-9._~!$&'()*+,;=:@%-]{1,200}>$/u;
export const maxSubjectLength = 200;
export const maxBodyLength = 4000;

/** One plain ASCII address (no display name, no comma list). Internationalised local parts are rejected on purpose. */
export function normalizeEmailAddress(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length > 254 || controls.test(trimmed) || !addressPattern.test(trimmed)) return null;
  const [local, domain] = [trimmed.slice(0, trimmed.lastIndexOf('@')), trimmed.slice(trimmed.lastIndexOf('@') + 1)];
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return null;
  return `${local}@${domain.toLowerCase()}`;
}

/** RFC 2047 encoded-words, each at most 75 characters, never splitting a multi-byte UTF-8 character. */
export function encodeSubject(subject: string): string {
  if (/^[\x20-\x7e]*$/u.test(subject)) return subject;
  const words: string[] = [];
  let chunk = '';
  const flush = () => {
    if (chunk) words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`);
    chunk = '';
  };
  for (const character of subject) {
    // 45 source bytes encode to 60 base64 characters, so each word stays below the 75-character limit.
    if (Buffer.byteLength(chunk + character, 'utf8') > 45) flush();
    chunk += character;
  }
  flush();
  return words.join('\r\n ');
}

export function newMessageId(domain = 'brain.invalid'): string {
  return `<${randomBytes(18).toString('base64url')}@${domain}>`;
}

function wrap(base64: string): string {
  return base64.replace(/.{1,76}/gu, '$&\r\n').trimEnd();
}

/** Message text in CRLF line endings; a lone CR or LF never survives. */
function bodyLines(body: string): string {
  return body.replace(/\r\n|\r|\n/gu, '\r\n');
}

export function buildMimeMessage(input: MimeInput): string {
  const to = normalizeEmailAddress(input.to);
  const replyTo = input.replyTo === undefined ? undefined : normalizeEmailAddress(input.replyTo);
  if (!to || (input.replyTo !== undefined && !replyTo)) throw new MimeError('address');
  if (!input.subject.trim() || input.subject.length > maxSubjectLength || controls.test(input.subject)) throw new MimeError('subject');
  if (!input.body.trim() || input.body.length > maxBodyLength || /[\u0000\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/u.test(input.body)) {
    throw new MimeError('body');
  }
  const ids = [input.messageId, ...(input.inReplyTo ? [input.inReplyTo] : []), ...(input.references ?? [])];
  if (!ids.every((id) => messageIdPattern.test(id))) throw new MimeError('header');
  const references = [...(input.references ?? [])];
  if (input.inReplyTo && !references.includes(input.inReplyTo)) references.push(input.inReplyTo);
  const headers = [
    'MIME-Version: 1.0',
    `Date: ${(input.date ?? new Date()).toUTCString().replace('GMT', '+0000')}`,
    `To: ${to}`,
    ...(replyTo ? [`Reply-To: ${replyTo}`] : []),
    `Subject: ${encodeSubject(input.subject)}`,
    `Message-ID: ${input.messageId}`,
    ...(input.inReplyTo ? [`In-Reply-To: ${input.inReplyTo}`] : []),
    ...(references.length ? [`References: ${references.join(' ')}`] : []),
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
  ];
  return `${headers.join('\r\n')}\r\n\r\n${wrap(Buffer.from(bodyLines(input.body), 'utf8').toString('base64'))}\r\n`;
}

export function toBase64Url(message: string): string {
  return Buffer.from(message, 'utf8').toString('base64url');
}
