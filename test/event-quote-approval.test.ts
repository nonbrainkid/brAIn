import assert from 'node:assert/strict';
import test from 'node:test';
import { parseQuoteApproval, quoteApproval, verifyQuoteApproval } from '../src/event-quote-approval.js';

const key = Buffer.alloc(32, 72);
const now = new Date('2026-11-25T13:10:02.000Z');
const lifetime = 15 * 60_000;
const request = {
  accountId: 'telegram-fixture', senderId: '12345', contactId: 'ab301523-60f9-4459-b9a6-6163d17dcacb',
  revision: 17, briefId: '59ee5077-d596-4dc9-b0aa-7486b49235e7', briefVersion: 25,
  source: JSON.stringify(['quote | 90000.25 | …', { amountMinor: 9_000_025, scope: 'matches' }]),
};

function replaceField(data: string, index: number, value: string): string {
  const fields = data.split(':');
  fields[index] = value;
  return fields.join(':');
}

test('supplier quote approval encodes routing fields within Telegram byte limits and recognizes exact expiry', () => {
  const approval = quoteApproval(key, request, now);
  const expiresAt = (now.getTime() + lifetime) / 1000;
  assert.ok(Buffer.byteLength(approval) <= 64);
  assert.deepEqual(parseQuoteApproval(approval), {
    contactId: request.contactId, revision: request.revision, briefVersion: request.briefVersion, expiresAt,
  });
  assert.ok(verifyQuoteApproval(key, approval, request, now));
  assert.ok(verifyQuoteApproval(key, approval, request, new Date(now.getTime() + lifetime - 1)));
  assert.equal(verifyQuoteApproval(key, approval, request, new Date(now.getTime() + lifetime)), false);
  assert.equal(verifyQuoteApproval(key, approval, request, new Date(now.getTime() - 1)), false);
  assert.equal(verifyQuoteApproval(key, approval, request, new Date('invalid')), false);

  const limitRequest = { ...request, revision: 24, briefVersion: 2_147_483_647 };
  const maxTime = new Date('+275760-09-12T23:00:00.000Z');
  const limitApproval = quoteApproval(key, limitRequest, maxTime);
  assert.ok(Buffer.byteLength(limitApproval) <= 64);
  assert.ok(verifyQuoteApproval(key, limitApproval, limitRequest, maxTime));
});

test('supplier quote approvals bind the same account, owner, contact, exact reply and current brief', () => {
  const approval = quoteApproval(key, request, now);
  const changedRequests = [
    { accountId: 'other-bot' }, { senderId: '54321' }, { contactId: request.briefId }, { revision: 18 },
    { briefId: request.contactId }, { briefVersion: 26 }, { source: request.source + ' ' },
    { source: request.source.replace('90000.25', '90000.75') },
  ];
  for (const change of changedRequests) assert.equal(verifyQuoteApproval(key, approval, { ...request, ...change }, now), false);
  assert.equal(verifyQuoteApproval(Buffer.alloc(32, 73), approval, request, now), false);
  assert.equal(verifyQuoteApproval(Buffer.alloc(31, 72), approval, request, now), false);
  assert.ok(verifyQuoteApproval(key, approval, { ...request, contactId: request.contactId.toUpperCase() }, now));
});

test('supplier quote approval parsing refuses aliases and verification rejects forged callback fields', () => {
  const approval = quoteApproval(key, request, now);
  const [, contact, revision, version, expiry, signature] = approval.split(':');
  assert.ok(contact && revision && version && expiry && signature);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const alternateSuffix = alphabet[alphabet.indexOf(contact.slice(-1)) + 1]!;
  for (const malformed of [
    `${approval}:extra`, ` ${approval}`, approval.replace('eq:', 'ss:'),
    replaceField(approval, 1, contact.slice(0, -1) + alternateSuffix), replaceField(approval, 2, '0' + revision),
    replaceField(approval, 2, 'p'), replaceField(approval, 3, '0' + version), replaceField(approval, 3, 'zzzzzz'),
    replaceField(approval, 4, '0' + expiry), replaceField(approval, 5, signature.slice(1)),
  ]) assert.equal(parseQuoteApproval(malformed), null, malformed);

  const forgedSignature = (signature.startsWith('A') ? 'B' : 'A') + signature.slice(1);
  const tampered = replaceField(approval, 5, forgedSignature);
  assert.ok(parseQuoteApproval(tampered));
  assert.equal(verifyQuoteApproval(key, tampered, request, now), false);
  const truncatedExpiry = Number.parseInt(expiry, 36) - 1;
  assert.equal(verifyQuoteApproval(key, replaceField(approval, 4, truncatedExpiry.toString(36)), request, now), false);

  for (const malformed of [{ contactId: 'not-a-uuid' }, { briefVersion: 2_147_483_648 }, { revision: 25 }]) {
    assert.throws(() => quoteApproval(key, { ...request, ...malformed }, now), /Invalid supplier quote approval context/u);
  }
});
