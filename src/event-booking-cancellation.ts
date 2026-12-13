import { tap } from './commands.js';
import type { AgentReply } from './agent.js';
import type { ChannelEvent } from './channels.js';
import { bookingChangeCallback, formatBookingSlot, matchesBookingCalendarEvent, parseBookingChange } from './event-booking-change-chat.js';
import { bookingSlot, type EventBooking, type EventBookingIdentity, type EventBookingStore } from './event-booking-store.js';
import { GoogleApiError, type GoogleWorkspace } from './google-api.js';
import { JobLeaseLostError } from './job-lease.js';
import { SubscriptionInactiveError } from './subscriptions.js';

type Calendar = Pick<GoogleWorkspace, 'binding' | 'bookingCancellations'>;
type Options = {
  store: Pick<EventBookingStore, 'get' | 'guest' | 'prepareCancellation' | 'offerCancellation' | 'decideCancellation'
    | 'withdrawCancellation' | 'claimCancellation' | 'finishCancellation' | 'resetCancellation' | 'failCancellation'>;
  checkLease: () => Promise<void>;
  isActive: (owner: EventBookingIdentity) => Promise<boolean>;
  google: (owner: EventBookingIdentity) => Promise<Calendar | undefined>;
  now?: Date;
};

type BookingWithCancellation = EventBooking & { cancellation: NonNullable<EventBooking['cancellation']> };
type CalendarOutcome = 'verified' | 'legacy-verified' | 'pending' | 'changed' | 'reconnect' | 'stale' | 'expired';

const knownRejections = new Set([400, 401, 403, 422, 429]);
const unavailable = { text: 'This booking cancellation is unavailable.' };
const calendarCopy: Record<CalendarOutcome, string> = {
  verified: 'Cancellation verified in Google Calendar.',
  'legacy-verified': 'Cancellation verified in Google Calendar.',
  pending: 'Calendar cancellation is pending verification.',
  changed: 'The reviewed Calendar event has changed. Check the original event before making any further edits.',
  reconnect: 'Reconnect the original Google Calendar to check the cancellation.',
  stale: 'The Calendar event changed before this cancellation could be applied. This proposal is closed.',
  expired: 'The booking start passed before Calendar cancellation could be sent. This proposal is closed.',
};

function callback(action: 'o' | 'a' | 'd' | 'w', booking: BookingWithCancellation): string {
  return bookingChangeCallback('cancel', action, booking.id, booking.cancellation.id);
}

function withCancellation(booking: EventBooking | null, exact?: string): booking is BookingWithCancellation {
  return Boolean(booking?.cancellation && (!exact || booking.cancellation.id === exact));
}

function formatBooking(booking: EventBooking): string {
  return `${booking.eventTitle}\n${formatBookingSlot(booking.timezone, bookingSlot(booking))}\n\n${booking.termsText}`;
}

async function boundCalendar(booking: EventBooking, owner: EventBookingIdentity, options: Options) {
  const google = await options.google(owner);
  return google?.binding === booking.calendarBinding ? google.bookingCancellations : undefined;
}

function providerOutcome(error: unknown): CalendarOutcome {
  if (error instanceof JobLeaseLostError) throw error;
  if (error instanceof SubscriptionInactiveError
    || (error instanceof GoogleApiError && (error.reason === 'unlinked' || error.status === 401))) return 'reconnect';
  return 'pending';
}

async function reconcile(booking: BookingWithCancellation, owner: EventBookingIdentity, options: Options,
  adoptLegacy = false): Promise<CalendarOutcome> {
  const request = booking.cancellation;
  if (request.state === 'unapplied') return request.failure ?? 'pending';
  if (request.state === 'cancelled' && booking.calendarReleased) return 'verified';
  if (request.state === 'cancelled' && !adoptLegacy) return 'legacy-verified';
  const id = booking.calendar?.id;
  if (!id) return 'changed';
  const operation = `event-booking:${booking.id}`;
  const cutoff = Date.parse(bookingSlot(booking).start);
  const pastCutoff = () => cutoff <= (options.now?.getTime() ?? Date.now());
  const close = async (reason: 'stale' | 'expired', token?: string): Promise<CalendarOutcome> => {
    // A definitive provider rejection can clear only this worker's exact reservation.
    if (!token) {
      await options.checkLease();
      if (!await options.isActive(owner)) return 'reconnect';
    }
    return await options.store.failCancellation(owner, booking.id, request.id, reason, token) ? reason : 'pending';
  };
  const finish = async (evidence: 'reserved-dispatch' | 'verified-existing' = 'reserved-dispatch'): Promise<CalendarOutcome> => {
    await options.checkLease();
    if (!await options.isActive(owner)) return 'reconnect';
    return (await options.store.finishCancellation(owner, booking.id, request.id, evidence))?.calendarReleased ? 'verified' : 'pending';
  };
  try {
    await options.checkLease();
    if (!await options.isActive(owner)) return 'reconnect';
    // Older rows already contain the verified cancellation in their encrypted record.
    if (request.state === 'cancelled') return await finish();
    if (request.state === 'accepted' && pastCutoff()) return await close('expired');
    const calendar = await boundCalendar(booking, owner, options);
    if (!calendar) return 'reconnect';
    const observed = await calendar.read(operation, id);
    if (request.state === 'writing') {
      return observed.state === 'cancelled' ? await finish() : 'pending';
    }
    if (request.state !== 'accepted') return 'pending';
    if (observed.state === 'cancelled') return await finish('verified-existing');
    if (pastCutoff()) return await close('expired');
    if (observed.state === 'unavailable') return 'pending';
    if (!matchesBookingCalendarEvent(booking, observed.event) || observed.event.etag !== request.etag) return await close('stale');
    let token: string | null = null;
    let withheld: 'reconnect' | 'expired' | undefined;
    try {
      const sent = await calendar.cancel(operation, id, request.etag, async () => {
        await options.checkLease();
        if (!await options.isActive(owner)) {
          withheld = 'reconnect';
          return false;
        }
        if (pastCutoff()) return false;
        const claim = await options.store.claimCancellation(owner, booking.id, request.id);
        token = claim?.claimed ? claim.token : null;
        if (!token) return false;
        // Calendar has not dispatched while this callback checks the possibly delayed claim.
        try {
          if (!await boundCalendar(booking, owner, options) || !await options.isActive(owner)) withheld = 'reconnect';
          await options.checkLease();
          if (!withheld && pastCutoff()) withheld = 'expired';
        } catch (error) {
          await options.store.resetCancellation(owner, booking.id, request.id, token);
          token = null;
          throw error;
        }
        if (!withheld) return true;
        await options.store.resetCancellation(owner, booking.id, request.id, token);
        token = null;
        return false;
      });
      if (!sent) {
        if (withheld === 'reconnect') return withheld;
        return pastCutoff() ? await close('expired') : 'pending';
      }
    } catch (error) {
      if (error instanceof GoogleApiError && error.reason !== 'uncertain' && error.status === 412) {
        return !token && pastCutoff() ? await close('expired') : await close('stale', token ?? undefined);
      }
      if (!token || error instanceof JobLeaseLostError) return providerOutcome(error);
      if (error instanceof GoogleApiError && error.reason !== 'uncertain' && knownRejections.has(error.status)) {
        await options.store.resetCancellation(owner, booking.id, request.id, token);
        return providerOutcome(error);
      }
    }
    await options.checkLease();
    if (!await options.isActive(owner)) return 'reconnect';
    const fresh = await calendar.read(operation, id);
    return fresh.state === 'cancelled' ? await finish() : 'pending';
  } catch (error) {
    return providerOutcome(error);
  }
}

function cancellationResult(booking: BookingWithCancellation, outcome: CalendarOutcome, supplier: boolean): AgentReply {
  const result = supplier && outcome === 'reconnect' ? 'The organizer needs to check their Calendar access.' : calendarCopy[outcome];
  const status = supplier ? `/supplier_cancel ${booking.id} ${booking.cancellation.id}` : `${tap('event_cancel_status', booking.id)}`;
  const next = supplier ? '' : outcome === 'verified' ? `\n/event_replace ${booking.id} <contact ID> <quote ID>`
    : outcome === 'stale' ? `\n${tap('event_cancel', booking.id)}` : '';
  return { text: `Cancellation accepted by both parties.\n${result}\n${status}${next}` };
}

async function ownerView(booking: BookingWithCancellation, owner: EventBookingIdentity, options: Options,
  adoptLegacy = false): Promise<AgentReply> {
  const request = booking.cancellation;
  if (['accepted', 'writing', 'cancelled', 'unapplied'].includes(request.state)) {
    return cancellationResult(booking, await reconcile(booking, owner, options, adoptLegacy), false);
  }
  if (request.state === 'declined' || request.state === 'withdrawn') return { text: `Cancellation proposal ${request.state}. The booking stays active.` };
  if (Date.parse(request.expiresAt) <= (options.now ?? new Date()).getTime()) return { text: 'This cancellation proposal expired. Start a fresh request with /event_cancel.' };
  const withdraw = { text: 'Withdraw proposal', data: callback('w', booking) };
  if (request.state === 'offered') return { text: `Share this command with the booked supplier. Only their original private account can respond.\n\n/supplier_cancel ${booking.id} ${request.id}\n\n${tap('event_cancel_status', booking.id)}`,
    buttons: [withdraw] };
  return { text: `Review booking cancellation\n\n${formatBooking(booking)}\n\nIf the supplier agrees, brAIn will cancel the reviewed private Google Calendar event. Settle any deposit or refund separately.\nReply by ${request.expiresAt}.`,
    buttons: [{ text: 'Approve cancellation request', data: callback('o', booking) }, withdraw] };
}

function supplierView(booking: BookingWithCancellation, now: Date): AgentReply {
  const request = booking.cancellation;
  if (request.state === 'accepted' || request.state === 'writing') return cancellationResult(booking, 'pending', true);
  if (request.state === 'cancelled') return cancellationResult(booking, 'verified', true);
  if (request.state === 'unapplied') return cancellationResult(booking, request.failure ?? 'pending', true);
  if (request.state === 'declined') return { text: 'Cancellation declined. The booking stays active.' };
  if (request.state !== 'offered' || Date.parse(request.expiresAt) <= now.getTime()) return unavailable;
  return { text: `The organizer requests cancellation of this booking.\n\n${formatBooking(booking)}\n\nAccept or decline by ${request.expiresAt}. Settle any deposit or refund separately.`,
    buttons: [{ text: 'Accept cancellation', data: callback('a', booking) }, { text: 'Decline cancellation', data: callback('d', booking) }] };
}

export async function eventBookingCancellationCommand(event: ChannelEvent, options: Options): Promise<AgentReply | null> {
  const command = parseBookingChange(event, 'cancel');
  if (!command) return null;
  if (command === 'invalid') return unavailable;
  const identity = { accountId: event.accountId, senderId: event.senderId };
  const { action, bookingId, requestId: exact } = command;
  const supplier = action === 'supplier-view' || action === 'accept' || action === 'decline';
  await options.checkLease();
  if (!supplier && action !== 'withdraw' && !await options.isActive(identity)) return unavailable;
  const booking = await (supplier ? options.store.guest(identity, bookingId) : options.store.get(identity, bookingId));
  if (!booking || booking.state !== 'confirmed') return unavailable;
  if (booking.complete) return { text: 'This booking is already complete.' };
  const owner = { accountId: identity.accountId, senderId: booking.ownerId };
  const now = options.now ?? new Date();
  if (action === 'preview') {
    if (withCancellation(booking)) {
      const { state, expiresAt } = booking.cancellation;
      const expired = (state === 'preview' || state === 'offered') && Date.parse(expiresAt) <= now.getTime();
      if (!expired && !['declined', 'withdrawn', 'unapplied'].includes(state)) return ownerView(booking, owner, options);
    }
    const move = booking.reschedule;
    if (move && (['accepted', 'writing'].includes(move.state)
      || (['preview', 'offered'].includes(move.state) && Date.parse(move.expiresAt) > now.getTime()))) {
      return { text: `Review the current reschedule before requesting cancellation.\n${tap('event_move_status', booking.id)}` };
    }
    if (!booking.calendar || booking.calendarState !== 'verified' || Date.parse(bookingSlot(booking).start) <= now.getTime()) return unavailable;
    let source;
    try {
      const calendar = await boundCalendar(booking, owner, options);
      if (!calendar) return { text: calendarCopy.reconnect };
      source = await calendar.read(`event-booking:${booking.id}`, booking.calendar.id);
    } catch (error) {
      return { text: calendarCopy[providerOutcome(error)] };
    }
    if (source.state !== 'active' || !source.event.etag || !matchesBookingCalendarEvent(booking, source.event)) return { text: calendarCopy.changed };
    await options.checkLease();
    if (!await options.isActive(owner)) return unavailable;
    const prepared = await options.store.prepareCancellation(owner, booking.id, source.event.etag, bookingSlot(booking));
    return withCancellation(prepared) ? ownerView(prepared, owner, options) : unavailable;
  }
  if (!withCancellation(booking, exact)) return unavailable;
  if (action === 'status') return ownerView(booking, owner, options, true);
  if (action === 'supplier-view') return supplierView(booking, now);
  await options.checkLease();
  if ((action === 'share' || action === 'accept') && !await options.isActive(owner)) return unavailable;
  const id = booking.cancellation.id;
  if (action === 'share' || action === 'withdraw') {
    const updated = action === 'share' ? await options.store.offerCancellation(owner, booking.id, id)
      : await options.store.withdrawCancellation(owner, booking.id, id);
    return withCancellation(updated, id) ? ownerView(updated, owner, options) : unavailable;
  }
  const decided = await options.store.decideCancellation(identity, booking.id, id, action);
  if (!withCancellation(decided, id)) return unavailable;
  if (action === 'accept') return cancellationResult(decided, await reconcile(decided, owner, options), true);
  return supplierView(decided, now);
}
