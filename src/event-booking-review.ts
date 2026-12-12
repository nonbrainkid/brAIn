import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import type { EventQuote } from './event-quote-terms.js';
import type { EventSourcingBrief, EventSourcingIdentity } from './event-sourcing-store.js';
import type { SupplierContact } from './event-supplier-store.js';

type Brief = Pick<EventSourcingBrief, 'id' | 'version'>;
type Contact = Pick<SupplierContact, 'id' | 'recipientId' | 'replies'>;
type Quote = Pick<EventQuote, 'id'>;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const buttonPattern = /^evr:([A-Za-z0-9_-]{43}):[A-Za-z0-9_-]{16}$/u;

function uuidFromBytes(bytes: Buffer): string {
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export function bookingReviewButton(key: Buffer, identity: EventSourcingIdentity, brief: Brief, contact: Contact, quote: Quote): string {
  if (key.length !== 32 || ![brief.id, contact.id, quote.id].every((id) => uuid.test(id))) {
    throw new Error('Invalid booking review context');
  }
  const ids = Buffer.from((contact.id + quote.id).replaceAll('-', ''), 'hex').toString('base64url');
  const signingKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn booking review button v1', 32));
  const context = JSON.stringify([identity.accountId, identity.senderId, brief.id.toLowerCase(), brief.version,
    contact.recipientId, contact.replies.length, ids]);
  const mac = createHmac('sha256', signingKey).update(context).digest().subarray(0, 12).toString('base64url');
  return `evr:${ids}:${mac}`;
}

export function parseBookingReview(data: string): { contactId: string; quoteId: string } | null {
  if (data.length !== 64) return null;
  const encoded = buttonPattern.exec(data)?.[1];
  if (!encoded) return null;
  const ids = Buffer.from(encoded, 'base64url');
  if (ids.length !== 32 || ids.toString('base64url') !== encoded) return null;
  return { contactId: uuidFromBytes(ids.subarray(0, 16)), quoteId: uuidFromBytes(ids.subarray(16)) };
}

export function verifyBookingReview(key: Buffer, data: string, identity: EventSourcingIdentity, brief: Brief,
  contact: Contact, quote: Quote): boolean {
  if (key.length !== 32 || !parseBookingReview(data)) return false;
  const current = bookingReviewButton(key, identity, brief, contact, quote);
  return timingSafeEqual(Buffer.from(data), Buffer.from(current));
}
