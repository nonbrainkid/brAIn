import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMimeMessage, encodeSubject, MimeError, newMessageId, normalizeEmailAddress, toBase64Url } from '../src/gmail-mime.js';

function decodeWords(header: string): string {
  return header.replace(/\r\n /gu, ' ').split(' ').map((word) => {
    const match = /^=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/u.exec(word);
    assert.ok(match, `encoded-word expected: ${word}`);
    assert.ok(word.length <= 75, 'each encoded-word is at most 75 characters');
    return Buffer.from(match[1]!, 'base64').toString('utf8');
  }).join('');
}

const base = { to: 'Studio@Example.COM', subject: 'Запрос предложения: корпоратив «Алатау» 🎉', replyTo: 'me@example.org',
  body: 'Здравствуйте!\nСможете провести фотосъёмку?\nСпасибо — ответьте до пятницы.', messageId: '<abc123@brain.invalid>',
  date: new Date('2026-12-01T10:00:00Z') };

test('Cyrillic subject becomes RFC 2047 encoded-words that never split a character and decode back', () => {
  const long = 'Запрос предложения на съёмку корпоративного мероприятия в Алматы 🎉🎉🎉 «Алатау» 2026';
  const header = encodeSubject(long);
  assert.equal(decodeWords(header), long);
  assert.equal(encodeSubject('Plain ASCII subject'), 'Plain ASCII subject');
});

test('message has proper headers, a base64 UTF-8 body with CRLF, and survives a base64url round trip', () => {
  const message = buildMimeMessage(base);
  const [head, ...rest] = message.split('\r\n\r\n');
  assert.match(head!, /^MIME-Version: 1\.0\r\n/u);
  assert.match(head!, /\r\nTo: Studio@example\.com\r\n/u);
  assert.match(head!, /\r\nReply-To: me@example\.org\r\n/u);
  assert.match(head!, /\r\nMessage-ID: <abc123@brain\.invalid>\r\n/u);
  assert.match(head!, /\r\nContent-Type: text\/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64$/u);
  assert.match(head!, /Date: Tue, 01 Dec 2026 10:00:00 \+0000/u);
  const subject = /Subject: ([\s\S]*?)\r\nMessage-ID/u.exec(head!)![1]!;
  assert.equal(decodeWords(subject), base.subject);
  const body = Buffer.from(rest.join('\r\n\r\n').replace(/\s+/gu, ''), 'base64').toString('utf8');
  assert.equal(body, base.body.replaceAll('\n', '\r\n'));
  const raw = toBase64Url(message);
  assert.match(raw, /^[A-Za-z0-9_-]+$/u);
  assert.equal(Buffer.from(raw, 'base64url').toString('utf8'), message);
  for (const line of message.split('\r\n')) assert.ok(line.length <= 998);
});

test('a follow-up carries In-Reply-To and References for the same thread', () => {
  const message = buildMimeMessage({ ...base, inReplyTo: '<first@brain.invalid>', references: ['<zero@x.test>'] });
  assert.match(message, /\r\nIn-Reply-To: <first@brain\.invalid>\r\n/u);
  assert.match(message, /\r\nReferences: <zero@x\.test> <first@brain\.invalid>\r\n/u);
  assert.match(newMessageId(), /^<[A-Za-z0-9_-]{24}@brain\.invalid>$/u);
});

test('header injection through the address, subject, reply-to or message id is refused', () => {
  const bad = [
    { to: 'a@example.com\r\nBcc: evil@example.com' }, { to: 'a@example.com, b@example.com' }, { to: 'Name <a@example.com>' },
    { to: 'a@example.com‮' }, { subject: 'Hi\r\nBcc: evil@example.com' }, { subject: 'x\ny' }, { replyTo: 'me@example.org\nBcc: x@y.zz' },
    { messageId: '<a@b>\r\nX: y' }, { body: '   ' }, { body: 'x'.repeat(4001) }, { to: 'no-at-sign' }, { to: 'a..b@example.com' },
  ];
  for (const override of bad) assert.throws(() => buildMimeMessage({ ...base, ...override }), MimeError, JSON.stringify(override));
  assert.equal(normalizeEmailAddress(' Ok@Example.com '), 'Ok@example.com');
  assert.equal(normalizeEmailAddress('кто-то@пример.рф'), null);
});
