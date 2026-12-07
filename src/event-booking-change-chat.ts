import { z } from 'zod';
import type { ChannelEvent } from './channels.js';
import { bookingSlot, type EventBooking } from './event-booking-store.js';
import type { GoogleEvent } from './google-api.js';
import { localClock, localMinute } from './reminders.js';

type ChangeKind = 'cancel' | 'move';
const actions = { o: 'share', a: 'accept', d: 'decline', w: 'withdraw' } as const;
type Action = 'preview' | 'status' | 'supplier-view' | typeof actions[keyof typeof actions];
type Command = { action: Action; bookingId: string; requestId?: string; localStart?: string };
const uuid = z.uuid();

export function bookingChangeCallback(kind: ChangeKind, action: keyof typeof actions, bookingId: string, requestId: string): string {
  return `b${kind[0]}:${action}:${bookingId}:${packBookingRequestId(requestId)}`;
}

export function packBookingRequestId(requestId: string): string {
  return Buffer.from(requestId.replaceAll('-', ''), 'hex').toString('base64url');
}

export function unpackBookingRequestId(token: string): string | undefined {
  const bytes = Buffer.from(token, 'base64url');
  if (bytes.length !== 16 || bytes.toString('base64url') !== token) return undefined;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export function isPrivateBookingEvent(event: ChannelEvent): boolean {
  return event.provider === 'telegram' && event.provenance === 'direct' && event.chatId === event.senderId
    && /^[1-9]\d{0,19}$/u.test(event.senderId);
}

export function parseBookingChange(event: ChannelEvent, kind: ChangeKind): Command | 'invalid' | null {
  if (!isPrivateBookingEvent(event)) return null;
  if (event.input.kind === 'decision') {
    if (!event.input.data.startsWith(`b${kind[0]}:`)) return null;
    const match = /^b[cm]:([oadw]):([a-f0-9-]{36}):([A-Za-z0-9_-]{22})$/u.exec(event.input.data);
    const id = match && unpackBookingRequestId(match[3]!);
    if (!match || !id || !uuid.safeParse(id).success || !uuid.safeParse(match[2]).success) return 'invalid';
    return { action: actions[match[1] as keyof typeof actions], bookingId: match[2]!, requestId: id };
  }
  if (event.input.kind !== 'text') return null;
  const match = /^\/([a-z-]+)(?:@\w+)?(?:\s+([\s\S]+))?$/iu.exec(event.input.text.trim());
  const name = match?.[1]?.toLowerCase();
  const action = name === `event-${kind}` ? 'preview' : name === `event-${kind}-status` ? 'status'
    : name === `supplier-${kind}` ? 'supplier-view' : null;
  if (!match || !action) return null;
  const args = match[2]?.trim().toLowerCase().split(/\s+/u) ?? [];
  const bookingId = args[0];
  if (!bookingId || !uuid.safeParse(bookingId).success) return 'invalid';
  if (action === 'supplier-view') {
    return args.length === 2 && uuid.safeParse(args[1]).success ? { action, bookingId, requestId: args[1] } : 'invalid';
  }
  if (action === 'preview' && kind === 'move') {
    return args.length === 3 && /^\d{4}-\d{2}-\d{2}$/u.test(args[1]!) && /^\d{2}:\d{2}$/u.test(args[2]!)
      ? { action, bookingId, localStart: `${args[1]}T${args[2]}` } : 'invalid';
  }
  return args.length === 1 ? { action, bookingId } : 'invalid';
}

export function formatBookingSlot(timezone: string, { start, end }: { start: string; end: string }): string {
  const clock = localClock(timezone);
  const show = (iso: string) => localMinute(clock, Date.parse(iso)).replace('T', ' ');
  return `${show(start)} – ${show(end)} ${timezone}`;
}

export function matchesBookingCalendarEvent(booking: EventBooking, event: GoogleEvent): boolean {
  const slot = bookingSlot(booking);
  return event.id === booking.calendar?.id && event.status === 'confirmed' && event.visibility === 'private'
    && !event.recurring && !event.recurrence?.length && event.title === booking.eventTitle
    && Date.parse(event.start) === Date.parse(slot.start) && Date.parse(event.end) === Date.parse(slot.end);
}
