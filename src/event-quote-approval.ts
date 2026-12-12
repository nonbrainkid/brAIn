import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { maxSupplierReplyRevision } from './event-quote-terms.js';

type QuoteApprovalRequest = {
  accountId: string;
  senderId: string;
  contactId: string;
  revision: number;
  briefId: string;
  briefVersion: number;
  source: string;
};

type QuoteApproval = Pick<QuoteApprovalRequest, 'contactId' | 'revision' | 'briefVersion'> & {
  /** Unix timestamp in seconds. */
  expiresAt: number;
};

const approvalLifetimeSeconds = 15 * 60;
const maxBriefVersion = 2_147_483_647;
const macBytes = 12;
const maxCallbackBytes = 64;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const pattern = /^eq:([A-Za-z0-9_-]{22}):([0-9a-z]{1,2}):([0-9a-z]{1,6}):([0-9a-z]{1,9}):([A-Za-z0-9_-]{16})$/u;

function validInteger(value: number, max = Number.MAX_SAFE_INTEGER): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= max;
}

function decodeInteger(encoded: string, max?: number): number | null {
  const value = Number.parseInt(encoded, 36);
  return validInteger(value, max) && value.toString(36) === encoded ? value : null;
}

function decodeApproval(data: string): { approval: QuoteApproval; signature: Buffer } | null {
  if (data.length > maxCallbackBytes) return null;
  const match = pattern.exec(data);
  if (!match) return null;
  const [, encodedContact, encodedRevision, encodedVersion, encodedExpiry, encodedMac] = match;
  if (!encodedContact || !encodedRevision || !encodedVersion || !encodedExpiry || !encodedMac) return null;
  const contact = Buffer.from(encodedContact, 'base64url');
  if (contact.length !== 16 || contact.toString('base64url') !== encodedContact) return null;
  const hex = contact.toString('hex');
  const contactId = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  const revision = decodeInteger(encodedRevision, maxSupplierReplyRevision);
  const briefVersion = decodeInteger(encodedVersion, maxBriefVersion);
  const expiresAt = decodeInteger(encodedExpiry);
  if (revision === null || briefVersion === null || expiresAt === null) return null;
  return { approval: { contactId, revision, briefVersion, expiresAt }, signature: Buffer.from(encodedMac, 'base64url') };
}

function sign(key: Buffer, request: QuoteApprovalRequest, expiresAt: number): Buffer {
  const signingKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn supplier quote approval v1', 32));
  const { accountId, senderId, contactId, revision, briefId, briefVersion, source } = request;
  const contents = JSON.stringify([accountId, senderId, contactId.toLowerCase(), revision,
    briefId.toLowerCase(), briefVersion, expiresAt, source]);
  return createHmac('sha256', signingKey).update(contents).digest().subarray(0, macBytes);
}

export function quoteApproval(key: Buffer, request: QuoteApprovalRequest, now: Date): string {
  const issuedAt = Math.floor(now.getTime() / 1000);
  const { contactId, revision, briefId, briefVersion } = request;
  if (key.length !== 32 || !uuid.test(contactId) || !uuid.test(briefId) || !validInteger(issuedAt)
    || !validInteger(revision, maxSupplierReplyRevision) || !validInteger(briefVersion, maxBriefVersion)) {
    throw new Error('Invalid supplier quote approval context');
  }
  const expiresAt = issuedAt + approvalLifetimeSeconds;
  const compactContact = Buffer.from(contactId.replaceAll('-', ''), 'hex').toString('base64url');
  const signature = sign(key, request, expiresAt).toString('base64url');
  return `eq:${compactContact}:${revision.toString(36)}:${briefVersion.toString(36)}:${expiresAt.toString(36)}:${signature}`;
}

/** Decode routing fields only. Use verifyQuoteApproval before recording a quote. */
export function parseQuoteApproval(data: string): QuoteApproval | null {
  return decodeApproval(data)?.approval ?? null;
}

export function verifyQuoteApproval(key: Buffer, data: string, request: QuoteApprovalRequest, now: Date): boolean {
  const decoded = decodeApproval(data);
  const observedAt = now.getTime() / 1000;
  if (!decoded || key.length !== 32 || !Number.isFinite(observedAt)) return false;
  const { approval, signature } = decoded;
  return approval.contactId === request.contactId.toLowerCase() && approval.revision === request.revision
    && approval.briefVersion === request.briefVersion && approval.expiresAt > observedAt
    && approval.expiresAt <= observedAt + approvalLifetimeSeconds
    && timingSafeEqual(signature, sign(key, request, approval.expiresAt));
}
