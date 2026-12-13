import { tap } from './commands.js';
import type { AgentReply } from './agent.js';
import type { ChannelEvent } from './channels.js';
import { bookingChangeCallback, formatBookingSlot, matchesBookingCalendarEvent, parseBookingChange } from './event-booking-change-chat.js';
import { bookingSlot, type EventBooking, type EventBookingIdentity, type EventBookingStore } from './event-booking-store.js';
import { GoogleApiError, type GoogleBookingRescheduleTarget, type GoogleWorkspace } from './google-api.js';
import { JobLeaseLostError } from './job-lease.js';
import { localClock, unambiguousLocalMinute } from './reminders.js';
import { SubscriptionInactiveError } from './subscriptions.js';

type Calendar = Pick<GoogleWorkspace, 'binding' | 'bookingCancellations' | 'bookingReschedules'>;
type Options = {
  store: Pick<EventBookingStore, 'get' | 'guest' | 'prepareReschedule' | 'offerReschedule' | 'decideReschedule'
    | 'withdrawReschedule' | 'claimReschedule' | 'resetReschedule' | 'finishReschedule' | 'failReschedule'>;
  checkLease: () => Promise<void>;
  isActive: (owner: EventBookingIdentity) => Promise<boolean>;
  google: (owner: EventBookingIdentity) => Promise<Calendar | undefined>;
  now?: Date;
};
type MoveBooking = EventBooking & { reschedule: NonNullable<EventBooking['reschedule']> };
type Outcome = 'verified' | 'pending' | 'changed' | 'reconnect' | 'busy' | 'stale' | 'expired';

const unavailable = { text: 'This booking reschedule is unavailable.' };
const knownRejections = new Set([400, 401, 403, 422, 429]);
const calendarCopy: Record<Outcome, string> = {
  verified: 'Reschedule verified in Google Calendar.',
  pending: 'Calendar reschedule is pending verification.',
  changed: 'The reviewed Calendar event has changed. Check the original event before making any further edits.',
  reconnect: 'Reconnect the original Google Calendar to check the reschedule.',
  busy: 'The proposed time overlaps another Calendar event. Check availability and reopen the reschedule status.',
  stale: 'The Calendar event changed before this reschedule could be applied. This proposal is closed.',
  expired: 'The reschedule expired before it could be applied. This proposal is closed.',
};

function withMove(booking: EventBooking | null, exact?: string): booking is MoveBooking {
  return Boolean(booking?.reschedule && (!exact || booking.reschedule.id === exact));
}

function button(booking: MoveBooking, action: 'o' | 'w' | 'a' | 'd', text: string) {
  return { text, data: bookingChangeCallback('move', action, booking.id, booking.reschedule.id) };
}

function targetFor(booking: EventBooking, etag: string, from: { start: string; end: string }, to: { start: string; end: string }): GoogleBookingRescheduleTarget {
  return { operationId: `event-booking:${booking.id}`, id: booking.calendar!.id, etag, title: booking.eventTitle,
    fromStart: from.start, fromEnd: from.end, toStart: to.start, toEnd: to.end, timeZone: booking.timezone };
}

function targetOf(booking: MoveBooking): GoogleBookingRescheduleTarget {
  const { etag, fromStart, fromEnd, toStart, toEnd } = booking.reschedule;
  return targetFor(booking, etag, { start: fromStart, end: fromEnd }, { start: toStart, end: toEnd });
}

async function boundCalendar(booking: EventBooking, owner: EventBookingIdentity, options: Options) {
  const google = await options.google(owner);
  return google?.binding === booking.calendarBinding ? google : undefined;
}

function providerOutcome(error: unknown): Outcome {
  if (error instanceof JobLeaseLostError) throw error;
  if (error instanceof SubscriptionInactiveError) return 'reconnect';
  if (!(error instanceof GoogleApiError)) return 'pending';
  if (error.reason === 'busy') return 'busy';
  if (error.reason === 'unlinked' || error.status === 401) return 'reconnect';
  if (error.status === 412 || error.reason === 'read-only') return 'changed';
  return 'pending';
}

function savedOutcome(booking: MoveBooking): Outcome | undefined {
  if (booking.reschedule.state === 'applied') return 'verified';
  if (booking.reschedule.state === 'unapplied') return booking.reschedule.failure;
  return undefined;
}

async function reconcile(booking: MoveBooking, owner: EventBookingIdentity, options: Options): Promise<Outcome> {
  const request = booking.reschedule;
  const saved = savedOutcome(booking);
  if (saved) return saved;
  if (!booking.calendar) return 'changed';
  const cutoff = Math.min(Date.parse(request.fromStart), Date.parse(request.toStart));
  const pastCutoff = () => cutoff <= (options.now?.getTime() ?? Date.now());
  const expire = async (): Promise<Outcome> =>
    await options.store.failReschedule(owner, booking.id, request.id, 'expired') ? 'expired' : 'pending';
  let token: string | null = null;
  try {
    await options.checkLease();
    if (!await options.isActive(owner)) return 'reconnect';
    if (request.state === 'accepted' && pastCutoff()) return await expire();
    const moves = (await boundCalendar(booking, owner, options))?.bookingReschedules;
    if (!moves) return 'reconnect';
    const target = targetOf(booking);
    if (request.state === 'accepted') {
      let withheld: 'reconnect' | 'expired' | undefined;
      try {
        const sent = await moves.move(target, request.id, async () => {
          await options.checkLease();
          if (!await options.isActive(owner)) {
            withheld = 'reconnect';
            return false;
          }
          const claim = await options.store.claimReschedule(owner, booking.id, request.id);
          token = claim?.claimed ? claim.token : null;
          if (!token) return false;
          // The claim can wait on a row lock. Calendar has not dispatched while this callback is running.
          try {
            if (!await boundCalendar(booking, owner, options) || !await options.isActive(owner)) withheld = 'reconnect';
            await options.checkLease();
            if (!withheld && pastCutoff()) withheld = 'expired';
          } catch (error) {
            await options.store.resetReschedule(owner, booking.id, request.id, token);
            token = null;
            throw error;
          }
          if (!withheld) return true;
          await options.store.resetReschedule(owner, booking.id, request.id, token);
          token = null;
          return false;
        });
        if (!sent) {
          if (withheld === 'reconnect') return withheld;
          return pastCutoff() ? await expire() : 'pending';
        }
      } catch (error) {
        if (error instanceof GoogleApiError && error.status === 412 && error.reason !== 'uncertain') {
          if (!token && pastCutoff()) return await expire();
          return await options.store.failReschedule(owner, booking.id, request.id, 'stale', token ?? undefined) ? 'stale' : 'pending';
        }
        if (!token) return providerOutcome(error);
        if (error instanceof GoogleApiError && error.reason !== 'uncertain' && knownRejections.has(error.status)) {
          await options.store.resetReschedule(owner, booking.id, request.id, token);
          return providerOutcome(error);
        }
        if (error instanceof JobLeaseLostError) throw error;
      }
    }
    await options.checkLease();
    if (!await options.isActive(owner)) return 'reconnect';
    if (!await moves.verify(target, request.id)) return 'pending';
    await options.checkLease();
    if (!await options.isActive(owner)) return 'reconnect';
    return await options.store.finishReschedule(owner, booking.id, request.id) ? 'verified' : 'pending';
  } catch (error) {
    return providerOutcome(error);
  }
}

function proposedTimes(booking: MoveBooking): string {
  const { fromStart, fromEnd, toStart, toEnd } = booking.reschedule;
  return [booking.eventTitle,
    `Current verified time · ${formatBookingSlot(booking.timezone, { start: fromStart, end: fromEnd })}`,
    `Proposed time · ${formatBookingSlot(booking.timezone, { start: toStart, end: toEnd })}`,
    '', 'Original agreed terms', booking.termsText].join('\n');
}

function moveResult(booking: MoveBooking, result: Outcome, supplier: boolean): AgentReply {
  const time = result === 'verified'
    ? { start: booking.reschedule.toStart, end: booking.reschedule.toEnd }
    : bookingSlot(booking);
  const status = supplier ? `${tap('supplier_booking', booking.id)}` : `${tap('event_move_status', booking.id)}`;
  const calendar = supplier && result === 'reconnect'
    ? 'The organizer needs to check their Calendar access.' : calendarCopy[result];
  return { text: ['Reschedule accepted by both parties.', calendar,
    `${result === 'verified' ? 'Current' : 'Last'} verified time · ${formatBookingSlot(booking.timezone, time)}`, status].join('\n') };
}

async function ownerView(booking: MoveBooking, owner: EventBookingIdentity, options: Options): Promise<AgentReply> {
  const request = booking.reschedule;
  if (request.state === 'accepted' || request.state === 'writing' || request.state === 'applied' || request.state === 'unapplied') {
    return moveResult(booking, await reconcile(booking, owner, options), false);
  }
  if (request.state === 'declined' || request.state === 'withdrawn') return { text: `Reschedule proposal ${request.state}. The verified booking time stays in place.` };
  if (Date.parse(request.expiresAt) <= (options.now ?? new Date()).getTime()) return { text: 'This reschedule proposal expired. Enter a new time to try again.' };
  const withdraw = button(booking, 'w', 'Withdraw proposal');
  if (request.state === 'offered') return { text: `Share this command with the booked supplier. Only their original private account can respond.\n\n/supplier_move ${booking.id} ${request.id}\n\n${tap('event_move_status', booking.id)}`,
    buttons: [withdraw] };
  return { text: `Review booking reschedule\n\n${proposedTimes(booking)}\n\nIf the supplier agrees, brAIn will recheck availability and move the original private Calendar event.\nReply by ${request.expiresAt}.`,
    buttons: [button(booking, 'o', 'Approve reschedule request'), withdraw] };
}

function supplierView(booking: MoveBooking, now: Date): AgentReply {
  const request = booking.reschedule;
  const saved = savedOutcome(booking);
  if (saved) return moveResult(booking, saved, true);
  if (request.state === 'accepted' || request.state === 'writing') {
    return moveResult(booking, 'pending', true);
  }
  if (request.state === 'declined') return { text: 'Reschedule declined. The verified booking time stays in place.' };
  if (request.state !== 'offered' || Date.parse(request.expiresAt) <= now.getTime()) return unavailable;
  return { text: `The organizer requests a new time for this booking.\n\n${proposedTimes(booking)}\n\nAccept or decline by ${request.expiresAt}.`,
    buttons: [button(booking, 'a', 'Accept new time'), button(booking, 'd', 'Decline reschedule')] };
}

async function prepare(booking: EventBooking, owner: EventBookingIdentity, localStart: string, options: Options, now: Date): Promise<AgentReply> {
  const original = bookingSlot(booking);
  const start = unambiguousLocalMinute(localClock(booking.timezone), localStart);
  const originalStart = Date.parse(original.start);
  if (start === null || start <= now.getTime() || originalStart <= now.getTime()) return { text: `Enter an unambiguous future time in ${booking.timezone}.` };
  if (withMove(booking)) {
    const { state, expiresAt } = booking.reschedule;
    const live = (state === 'preview' || state === 'offered') && Date.parse(expiresAt) > now.getTime();
    if (live || state === 'accepted' || state === 'writing') {
      if (Date.parse(booking.reschedule.toStart) !== start) {
        return { text: `A different reschedule proposal is already open. Review its status before choosing another time.\n${tap('event_move_status', booking.id)}` };
      }
      return ownerView(booking, owner, options);
    }
  }
  if (start === originalStart) return { text: `This booking is already scheduled for ${formatBookingSlot(booking.timezone, original)}.` };
  const cancellation = booking.cancellation;
  if (cancellation && !['declined', 'withdrawn', 'unapplied'].includes(cancellation.state)
    && (['accepted', 'writing', 'cancelled'].includes(cancellation.state) || Date.parse(cancellation.expiresAt) > now.getTime())) {
    return { text: `Review the current cancellation before requesting another change.\n${tap('event_cancel_status', booking.id)}` };
  }
  const next = { start: new Date(start).toISOString(), end: new Date(start + Date.parse(original.end) - originalStart).toISOString() };
  try {
    const google = await boundCalendar(booking, owner, options);
    if (!google?.bookingCancellations || !google.bookingReschedules) return { text: calendarCopy.reconnect };
    const source = await google.bookingCancellations.read(`event-booking:${booking.id}`, booking.calendar!.id);
    if (source.state !== 'active' || !source.event.etag || !matchesBookingCalendarEvent(booking, source.event)) return { text: calendarCopy.changed };
    if (!await google.bookingReschedules.available(targetFor(booking, source.event.etag, original, next))) return { text: calendarCopy.busy };
    await options.checkLease();
    if (!await options.isActive(owner)) return unavailable;
    const prepared = await options.store.prepareReschedule(owner, booking.id, { ...next, etag: source.event.etag, expectedSlot: original });
    return withMove(prepared) ? ownerView(prepared, owner, options) : unavailable;
  } catch (error) {
    return { text: calendarCopy[providerOutcome(error)] };
  }
}

export async function eventBookingRescheduleCommand(event: ChannelEvent, options: Options): Promise<AgentReply | null> {
  const command = parseBookingChange(event, 'move');
  if (!command) return null;
  if (command === 'invalid') return { text: 'Use /event_move <booking ID> YYYY-MM-DD HH:MM.' };
  const actor = { accountId: event.accountId, senderId: event.senderId };
  const { action, bookingId, requestId } = command;
  const supplier = action === 'supplier-view' || action === 'accept' || action === 'decline';
  await options.checkLease();
  if (!supplier && action !== 'withdraw' && !await options.isActive(actor)) return unavailable;
  const booking = await (supplier ? options.store.guest(actor, bookingId) : options.store.get(actor, bookingId));
  if (!booking || booking.state !== 'confirmed' || booking.calendarState !== 'verified' || !booking.calendar) return unavailable;
  if (booking.complete) return { text: 'This booking is already complete.' };
  if (booking.cancellation && ['accepted', 'writing', 'cancelled'].includes(booking.cancellation.state)) {
    return { text: 'Cancellation accepted by both parties.' };
  }
  const owner = { accountId: actor.accountId, senderId: booking.ownerId };
  const now = options.now ?? new Date();
  if (action === 'preview') return prepare(booking, owner, command.localStart!, options, now);
  if (!withMove(booking, requestId)) return unavailable;
  if (action === 'status') return ownerView(booking, owner, options);
  if (action === 'supplier-view') return supplierView(booking, now);
  await options.checkLease();
  if ((action === 'share' || action === 'accept') && !await options.isActive(owner)) return unavailable;
  const id = booking.reschedule.id;
  if (action === 'share' || action === 'withdraw') {
    const updated = action === 'share' ? await options.store.offerReschedule(owner, booking.id, id)
      : await options.store.withdrawReschedule(owner, booking.id, id);
    return withMove(updated, id) ? ownerView(updated, owner, options) : unavailable;
  }
  const decided = await options.store.decideReschedule(actor, booking.id, id, action);
  if (!withMove(decided, id)) return unavailable;
  if (action === 'accept') return moveResult(decided, await reconcile(decided, owner, options), true);
  return supplierView(decided, now);
}
