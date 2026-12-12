import { tap } from './commands.js';
import { z } from 'zod';
import type { AgentReply } from './agent.js';
import type { ChannelEvent } from './channels.js';
import { formatBookingSlot, isPrivateBookingEvent, packBookingRequestId, unpackBookingRequestId } from './event-booking-change-chat.js';
import { bookingExecutionReminderLeadMs } from './event-booking-execution-state.js';
import { bookingSlot, openBookingIssueCount, type BookingExecutionPlan, type BookingExecutionRole, type EventBooking, type EventBookingIdentity,
  type EventBookingStore } from './event-booking-store.js';
import { localClock, localMinute, unambiguousLocalMinute } from './reminders.js';

type Options = {
  store: Pick<EventBookingStore, 'get' | 'guest' | 'prepareExecution' | 'decideExecution' | 'setExecutionReminder'>;
  checkLease: () => Promise<void>;
  isActive: (owner: EventBookingIdentity) => Promise<boolean>;
  now?: Date;
};
type Decision = 'share' | 'withdraw' | 'accept' | 'decline';
type RunCommand =
  | { kind: 'prepare'; bookingId: string; role: 'owner'; prep: string; delivery: string; venueAccess?: string }
  | { kind: 'view'; bookingId: string; role: BookingExecutionRole; planId?: string }
  | { kind: 'decision'; bookingId: string; role: BookingExecutionRole; planId: string; decision: Decision }
  | { kind: 'remind'; bookingId: string; role: BookingExecutionRole; planId: string; enabled: boolean };
const id = z.uuid();
const localDateTime = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u;
const planUsage = '/event_run_plan <booking ID> | <preparation YYYY-MM-DD HH:MM> | <delivery YYYY-MM-DD HH:MM> | <optional venue access>';
const unavailable = { text: 'This run sheet is unavailable. Open the current plan for the booking.' };
const actions = { s: 'share', w: 'withdraw', a: 'accept', d: 'decline' } as const;

function parse(event: ChannelEvent): RunCommand | 'invalid' | null {
  if (!isPrivateBookingEvent(event)) return null;
  if (event.input.kind === 'decision') {
    if (!event.input.data.startsWith('be:')) return null;
    const match = /^be:([swad]):([a-f0-9-]{36}):([A-Za-z0-9_-]{22})$/u.exec(event.input.data);
    if (!match) return 'invalid';
    const [, code, bookingId, packed] = match;
    const decision = actions[code as keyof typeof actions];
    const planId = unpackBookingRequestId(packed!);
    return bookingId && id.safeParse(bookingId).success && planId && id.safeParse(planId).success
      ? { kind: 'decision', bookingId, planId, decision, role: decision === 'accept' || decision === 'decline' ? 'supplier' : 'owner' }
      : 'invalid';
  }
  if (event.input.kind !== 'text') return null;
  const match = /^\/(event-run(?:-plan|-remind)?|supplier-run(?:-remind)?)(?:@\w+)?(?:\s+([\s\S]+))?$/iu.exec(event.input.text.trim());
  if (!match) return null;
  const name = match[1]!.toLowerCase();
  const args = match[2]?.trim() ?? '';
  if (name === 'event-run-plan') {
    const [bookingId, prep, delivery, venueAccess, extra] = args.split('|').map((part) => part.trim());
    return bookingId && id.safeParse(bookingId).success && prep && delivery && extra === undefined
      && localDateTime.test(prep) && localDateTime.test(delivery) && (!venueAccess || venueAccess.length <= 400 && !/[\p{Cc}\p{Cf}]/u.test(venueAccess))
      ? { kind: 'prepare', role: 'owner', bookingId: bookingId.toLowerCase(), prep, delivery, ...(venueAccess ? { venueAccess } : {}) } : 'invalid';
  }
  const role = name.startsWith('supplier-') ? 'supplier' : 'owner';
  const [bookingId, planId, setting, extra] = args.toLowerCase().split(/\s+/u);
  if (!bookingId || !id.safeParse(bookingId).success) return 'invalid';
  if (name.endsWith('-remind')) {
    return planId && id.safeParse(planId).success && (setting === 'on' || setting === 'off') && !extra
      ? { kind: 'remind', role, bookingId, planId, enabled: setting === 'on' } : 'invalid';
  }
  if (setting || (planId && (role !== 'supplier' || !id.safeParse(planId).success))) return 'invalid';
  return { kind: 'view', role, bookingId, ...(planId ? { planId } : {}) };
}

function button(bookingId: string, planId: string, code: keyof typeof actions, text: string) {
  return { text, data: `be:${code}:${bookingId}:${packBookingRequestId(planId)}` };
}

function local(booking: EventBooking, value: string): string {
  return localMinute(localClock(booking.timezone), Date.parse(value)).replace('T', ' ');
}

function workDetails(booking: EventBooking, plan: BookingExecutionPlan): string {
  return [booking.eventTitle, `Booked time · ${formatBookingSlot(booking.timezone, plan.slot)}`,
    `Organizer preparation and venue access · due ${local(booking, plan.prepDue)} ${booking.timezone}`,
    `Supplier delivery of the agreed work · due ${local(booking, plan.deliveryDue)} ${booking.timezone}`,
    ...(plan.venueAccess ? [`Shared venue access · ${plan.venueAccess}`] : [])].join('\n');
}

function openPlan(booking: EventBooking, plan: BookingExecutionPlan): boolean {
  const slot = bookingSlot(booking);
  return !plan.invalidated && Date.parse(plan.slot.start) === Date.parse(slot.start) && Date.parse(plan.slot.end) === Date.parse(slot.end);
}

function paused(booking: EventBooking): boolean {
  return ['accepted', 'writing', 'cancelled'].includes(booking.cancellation?.state ?? '')
    || ['accepted', 'writing'].includes(booking.reschedule?.state ?? '');
}

function reminderCommand(booking: EventBooking, plan: BookingExecutionPlan, role: BookingExecutionRole) {
  return `/${role === 'owner' ? 'event' : 'supplier'}_run_remind ${booking.id} ${plan.id}`;
}

const reminderState = {
  off: 'off', pending: 'scheduled', sending: 'awaiting Telegram result', sent: 'accepted by Telegram',
  missed: 'missed delivery window', failed: 'rejected', uncertain: 'delivery uncertain',
};

function withIssueSummary(reply: AgentReply, booking: EventBooking, role: BookingExecutionRole): AgentReply {
  const count = openBookingIssueCount(booking);
  return count > 0 ? { ...reply,
    text: `${reply.text}\n\nOpen reports · ${count}\n${tap(role === 'owner' ? 'event_issues' : 'supplier_issues', booking.id)}`,
  } : reply;
}

function agreedView(booking: EventBooking, plan: BookingExecutionPlan, role: BookingExecutionRole, now: Date): AgentReply {
  const state = plan.reminders?.[role]?.state ?? 'off';
  const command = reminderCommand(booking, plan, role);
  const current = openPlan(booking, plan) && !paused(booking);
  const active = current && !booking.complete;
  const pending = role === 'owner' ? !booking.ready : !booking.delivered;
  const due = Date.parse(role === 'owner' ? plan.prepDue : plan.deliveryDue) - bookingExecutionReminderLeadMs;
  const status = state === 'pending' && (!pending || booking.complete) ? 'stopped after milestone completion' : reminderState[state];
  const milestone = role === 'owner' ? `${tap('event_ready', booking.id)}` : `${tap('supplier_delivered', booking.id)}`;
  const view = [current ? 'Run sheet agreed.' : 'Agreed run sheet needs review before future reminders.',
    '', workDetails(booking, plan), '',
    `Organizer preparation · ${booking.ready ? 'recorded' : 'pending'}`,
    `Supplier delivery · ${booking.delivered ? 'recorded' : 'pending'}`,
    `Organizer receipt · ${booking.complete ? 'complete' : 'pending'}`,
    `Your reminder · ${status}`];
  if (active && pending) {
    view.push(milestone);
    if (state === 'off' && due > now.getTime()) view.push(`${command} on · one reminder 30 minutes before your deadline`);
  }
  if (pending && !booking.complete && (state === 'pending' || state === 'sending')) view.push(`${command} off`);
  if (active && role === 'owner' && booking.ready && booking.delivered && openBookingIssueCount(booking) === 0) {
    view.push(`${tap('event_complete', booking.id)}`);
  }
  return withIssueSummary({ text: view.join('\n') }, booking, role);
}

function proposalView(booking: EventBooking, plan: BookingExecutionPlan, role: BookingExecutionRole, now: Date): AgentReply {
  if (plan.state === 'declined' || plan.state === 'withdrawn') return { text: `Run sheet proposal ${plan.state}.` };
  if (!openPlan(booking, plan) || paused(booking) || booking.complete || Date.parse(plan.expiresAt) <= now.getTime()) {
    return role === 'owner' && !paused(booking) && !booking.complete
      ? { text: `This run sheet proposal expired or refers to an earlier slot. Prepare a new plan in ${booking.timezone}.\n${planUsage.replace('<booking ID>', booking.id)}` }
      : { text: 'This run sheet proposal is unavailable. Open the current booking to review its plan.' };
  }
  if (role === 'supplier') {
    if (plan.state !== 'shared') return unavailable;
    return { text: `Review the organizer’s run sheet\n\n${workDetails(booking, plan)}\n\nReply by ${local(booking, plan.expiresAt)} ${booking.timezone}.`,
      buttons: [button(booking.id, plan.id, 'a', 'Accept run sheet'), button(booking.id, plan.id, 'd', 'Decline run sheet')] };
  }
  const withdraw = button(booking.id, plan.id, 'w', 'Withdraw proposal');
  if (plan.state === 'shared') {
    return { text: `Share this command with your booked supplier. Only their private chat can respond.\n${tap('supplier_run', booking.id)} ${plan.id}\n\n${workDetails(booking, plan)}`, buttons: [withdraw] };
  }
  return { text: `Review event run sheet\n\n${workDetails(booking, plan)}\n\nThe supplier will see these deadlines and details.`,
    buttons: [button(booking.id, plan.id, 's', 'Approve run sheet for sharing'), withdraw] };
}

function planFor(booking: EventBooking, planId: string) {
  return [booking.execution?.proposal, booking.execution?.active].find((plan) => plan?.id === planId);
}

export async function eventBookingExecutionCommand(event: ChannelEvent, options: Options): Promise<AgentReply | null> {
  const command = parse(event);
  if (!command) return null;
  if (command === 'invalid') return { text: `Use /event_run <booking ID> to open your plan. To prepare one, use:\n${planUsage}` };
  const actor = { accountId: event.accountId, senderId: event.senderId };
  await options.checkLease();
  const { bookingId, role } = command;
  if (role === 'owner' && !await options.isActive(actor)) return unavailable;
  const booking = await (role === 'owner' ? options.store.get(actor, bookingId) : options.store.guest(actor, bookingId));
  if (!booking || booking.state !== 'confirmed') return unavailable;
  if (booking.calendarState !== 'verified' || !booking.calendar) {
    return command.kind === 'view' && !command.planId && openBookingIssueCount(booking) > 0
      ? withIssueSummary({ text: 'Calendar verification pending.' }, booking, role) : unavailable;
  }
  const owner = { accountId: actor.accountId, senderId: booking.ownerId };
  const now = options.now ?? new Date();
  if (command.kind === 'view') {
    const selected = command.planId ? planFor(booking, command.planId) : booking.execution?.active;
    const proposal = booking.execution?.proposal;
    if (selected?.state === 'agreed') {
      const view = agreedView(booking, selected, role, now);
      if (role === 'owner' && proposal && ['draft', 'shared'].includes(proposal.state)) {
        const review = proposalView(booking, proposal, role, now);
        return { text: `${view.text}\n\n${review.text}`, buttons: review.buttons };
      }
      return view;
    }
    const displayPlan = selected ?? (!command.planId && role === 'owner' ? proposal : undefined);
    if (displayPlan) {
      const review = proposalView(booking, displayPlan, role, now);
      return review === unavailable ? review : withIssueSummary(review, booking, role);
    }
    if (role === 'owner') return withIssueSummary({
      text: `Enter the preparation and delivery deadlines in ${booking.timezone}.\n${planUsage.replace('<booking ID>', booking.id)}`,
    }, booking, role);
    return !command.planId && openBookingIssueCount(booking) > 0
      ? withIssueSummary({ text: 'The organizer has not prepared a shared run sheet.' }, booking, role) : unavailable;
  }
  await options.checkLease();
  if (!(command.kind === 'remind' && !command.enabled) && !await options.isActive(owner)) return unavailable;
  if (command.kind === 'prepare') {
    const clock = localClock(booking.timezone);
    const prep = unambiguousLocalMinute(clock, command.prep.replace(' ', 'T'));
    const delivery = unambiguousLocalMinute(clock, command.delivery.replace(' ', 'T'));
    const slot = bookingSlot(booking);
    if (prep === null || delivery === null || prep <= now.getTime()) {
      return { text: `Use unambiguous local deadlines in ${booking.timezone}, with preparation still ahead.\n${planUsage}` };
    }
    const updated = await options.store.prepareExecution(actor, booking.id, {
      expectedSlot: slot, prepDue: new Date(prep).toISOString(), deliveryDue: new Date(delivery).toISOString(),
      ...(command.venueAccess ? { venueAccess: command.venueAccess } : {}),
    });
    return updated?.execution?.proposal ? proposalView(updated, updated.execution.proposal, role, now)
      : { text: `Preparation is due by event start and delivery within 30 days after event end. Check for an open proposal or booking change.\n${tap('event_run', booking.id)}` };
  }
  if (command.kind === 'remind') {
    const updated = await options.store.setExecutionReminder(actor, booking.id, command.planId, role, command.enabled);
    return updated?.execution?.active
      ? { text: `Reminder ${command.enabled ? 'enabled' : 'disabled'}.\n${agreedView(updated, updated.execution.active, role, now).text}` }
      : { text: 'Open the current run sheet to check its deadline and reminder options.' };
  }
  const updated = await options.store.decideExecution(actor, booking.id, command.planId, command.decision);
  const selected = updated && planFor(updated, command.planId);
  return updated && selected ? selected.state === 'agreed' ? agreedView(updated, selected, role, now) : proposalView(updated, selected, role, now) : unavailable;
}
