import { z } from 'zod';
import type { EventBooking, EventBookingStore } from './event-booking-store.js';
import type { EventSourcingIdentity } from './event-sourcing-store.js';
import { GoogleApiError, type GoogleBusyInterval, type GoogleEvent, type GoogleWorkspace } from './google-api.js';

type BookingGoogle = Pick<GoogleWorkspace, 'binding' | 'readPrimaryBusy' | 'createEvent' | 'findEventByOperation'>;
type CalendarOptions = {
  store: Pick<EventBookingStore, 'get' | 'claimCalendar' | 'beginCalendarDispatch' | 'finishCalendar' | 'resetCalendar'>;
  google: () => Promise<BookingGoogle | undefined>;
  checkAccess: () => Promise<void>;
  now?: Date;
};

export type BookingCalendarResult = { state: 'verified'; booking: EventBooking }
  | { state: 'pending' | 'conflict' | 'reconnect' | 'unavailable' | 'issue' };

const timestamp = z.iso.datetime({ offset: true });
const eventId = /^[A-Za-z0-9_.@=+~-]{1,1024}$/u;
const knownRejections = new Set([400, 401, 403, 404, 410, 422, 429]);

function availability(busy: GoogleBusyInterval[], start: number, end: number): 'free' | 'conflict' | 'unavailable' {
  let overlaps = false;
  for (const interval of busy) {
    const from = Date.parse(interval.start);
    const to = Date.parse(interval.end);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) return 'unavailable';
    if (from < end && start < to) overlaps = true;
  }
  return overlaps ? 'conflict' : 'free';
}

function validEventId(id: string): boolean {
  return eventId.test(id) && id !== '.' && id !== '..';
}

function verifiedEvent(found: GoogleEvent, booking: EventBooking): boolean {
  return validEventId(found.id) && found.title === booking.eventTitle && found.status === 'confirmed'
    && found.visibility === 'private' && !found.recurring && !found.recurrence?.length
    && timestamp.safeParse(found.start).success && timestamp.safeParse(found.end).success
    && Date.parse(found.start) === Date.parse(booking.start) && Date.parse(found.end) === Date.parse(booking.end);
}

function reconnect(error: GoogleApiError): boolean {
  return error.reason === 'unlinked' || error.status === 401;
}

export async function syncBookingCalendar(booking: EventBooking, identity: EventSourcingIdentity,
  options: CalendarOptions): Promise<BookingCalendarResult> {
  await options.checkAccess();
  if (booking.state !== 'confirmed') return { state: 'issue' };
  if (booking.calendarState === 'verified') {
    return booking.calendar && validEventId(booking.calendar.id) ? { state: 'verified', booking } : { state: 'issue' };
  }
  const start = Date.parse(booking.start);
  const end = Date.parse(booking.end);
  const now = () => options.now?.getTime() ?? Date.now();
  if (!timestamp.safeParse(booking.start).success || !timestamp.safeParse(booking.end).success
    || !Number.isFinite(start) || !Number.isFinite(end) || start >= end) return { state: 'issue' };
  if (booking.calendarState !== 'writing' && (booking.issue || start <= now())) return { state: 'issue' };

  const google = await options.google();
  if (!google || google.binding !== booking.calendarBinding) return { state: 'reconnect' };
  const operation = `event-booking:${booking.id}`;
  if (booking.calendarState !== 'writing') {
    if (!google.readPrimaryBusy) return { state: 'unavailable' };
    await options.checkAccess();
    const claim = await options.store.claimCalendar(identity, booking.id);
    if (!claim) return { state: 'issue' };
    if (claim.booking.calendarState === 'verified') {
      return claim.booking.calendar && validEventId(claim.booking.calendar.id)
        ? { state: 'verified', booking: claim.booking } : { state: 'issue' };
    }
    const { token } = claim;
    if (!token && claim.booking.calendarState !== 'writing') return { state: 'pending' };
    if (token) {
      let began = false;
      try {
        await options.checkAccess();
        const current = await options.store.get(identity, booking.id);
        if (current?.state !== 'confirmed' || current.calendarState !== 'preparing' || current.issue || start <= now()) return { state: 'issue' };
        const busy = await google.readPrimaryBusy(booking.start, booking.end);
        const available = availability(busy, start, end);
        if (available !== 'free') return { state: available };
        if (start <= now()) return { state: 'issue' };
        await options.checkAccess();
        began = await options.store.beginCalendarDispatch(identity, booking.id, token);
        if (!began) {
          const latest = await options.store.get(identity, booking.id);
          return { state: !latest || latest.issue ? 'issue' : 'pending' };
        }
      } catch (error) {
        if (error instanceof GoogleApiError) return { state: reconnect(error) ? 'reconnect' : 'unavailable' };
        throw error;
      } finally {
        if (!began) await options.store.resetCalendar(identity, booking.id, token, 'preparing');
      }
      try {
        await google.createEvent({ title: booking.eventTitle, start: booking.start, end: booking.end,
          timeZone: booking.timezone, visibility: 'private' }, operation);
      } catch (error) {
        if (!(error instanceof GoogleApiError)) throw error;
        if (error.reason !== 'uncertain' && knownRejections.has(error.status)) {
          await options.store.resetCalendar(identity, booking.id, token, 'writing');
          return { state: reconnect(error) ? 'reconnect' : 'unavailable' };
        }
      }
    }
  }

  // A write response alone does not verify the event. A pending claim is reconciled by GET.
  await options.checkAccess();
  let found: GoogleEvent | null;
  try {
    found = await google.findEventByOperation(operation);
  } catch (error) {
    if (error instanceof GoogleApiError) return { state: reconnect(error) ? 'reconnect' : 'pending' };
    throw error;
  }
  if (!found) return { state: 'pending' };
  if (!verifiedEvent(found, booking)) return { state: 'issue' };
  await options.checkAccess();
  const verified = await options.store.finishCalendar(identity, booking.id, { id: found.id, url: found.url });
  return verified ? { state: 'verified', booking: verified } : { state: 'issue' };
}

export async function recoverBookingCalendarPreparations(identity: EventSourcingIdentity,
  options: CalendarOptions & { store: Pick<EventBookingStore, 'expiredCalendarPreparations'> }): Promise<void> {
  await options.checkAccess();
  const bookings = await options.store.expiredCalendarPreparations(identity);
  for (const booking of bookings) await syncBookingCalendar(booking, identity, options);
}
