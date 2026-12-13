import { z } from 'zod';

export const bookingTimestampSchema = z.iso.datetime({ offset: true }).refine((value) => Number.isFinite(Date.parse(value)));
export const bookingSlotSchema = z.object({ start: bookingTimestampSchema, end: bookingTimestampSchema })
  .refine(({ start, end }) => Date.parse(start) < Date.parse(end));

const venueAccessSchema = z.string().trim().min(1).max(280).refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value));
export const bookingExecutionInputSchema = z.object({ prepDue: bookingTimestampSchema, deliveryDue: bookingTimestampSchema,
  venueAccess: venueAccessSchema.optional(), expectedSlot: bookingSlotSchema });

export const bookingExecutionRoles = ['owner', 'supplier'] as const;
export const bookingExecutionRole = z.enum(bookingExecutionRoles);
export type BookingExecutionRole = z.infer<typeof bookingExecutionRole>;

const reminderTime = { scheduledAt: bookingTimestampSchema };
const reminderAttempt = { ...reminderTime, attempts: z.int().min(0).max(2) };
const messageId = z.int().positive();
const reminderSchema = z.discriminatedUnion('state', [
  z.object({ ...reminderAttempt, state: z.literal('pending'), nextAt: bookingTimestampSchema }),
  z.object({ ...reminderAttempt, state: z.literal('sending'), claimedAt: bookingTimestampSchema,
    claimToken: z.uuid(), disabled: z.literal(true).optional() }),
  z.object({ ...reminderTime, state: z.literal('sent'), messageId }),
  z.object({ ...reminderTime, state: z.enum(['missed', 'failed', 'uncertain', 'off']) }),
]);
export type StoredExecutionReminder = z.infer<typeof reminderSchema>;

const planSchema = z.object({
  id: z.uuid(), slot: bookingSlotSchema, prepDue: bookingTimestampSchema, deliveryDue: bookingTimestampSchema,
  venueAccess: venueAccessSchema.optional(), expiresAt: bookingTimestampSchema,
  state: z.enum(['draft', 'shared', 'agreed', 'declined', 'withdrawn']),
  invalidated: z.literal(true).optional(),
  reminders: z.partialRecord(bookingExecutionRole, reminderSchema).optional(),
});
export type StoredExecutionPlan = z.infer<typeof planSchema>;
export const bookingExecutionSchema = z.object({
  active: planSchema.refine(({ state }) => state === 'agreed').optional(),
  proposal: planSchema.refine(({ state, reminders }) => state !== 'agreed' && !reminders).optional(),
});
export type StoredBookingExecution = z.infer<typeof bookingExecutionSchema>;

type BookingExecutionReminder = { state: StoredExecutionReminder['state']; scheduledAt: string; messageId?: number };
export type BookingExecutionPlan = Omit<StoredExecutionPlan, 'reminders'> & {
  reminders?: Partial<Record<BookingExecutionRole, BookingExecutionReminder>>;
};
export type BookingExecution = { active?: BookingExecutionPlan; proposal?: BookingExecutionPlan };
export type BookingExecutionReminderTarget = { bookingId: string; planId: string; role: BookingExecutionRole };
export type BookingExecutionReminderOutcome = { state: 'sent' | 'failed' | 'uncertain' | 'retryable' | 'withheld';
  messageId?: number; retryAt?: Date };

export const bookingExecutionReminderLeadMs = 30 * 60_000;
export const bookingExecutionReminderWindowMs = 5 * 60_000;
export const bookingExecutionReminderClaimMs = 2 * 60_000;

export function exposeExecution(execution: StoredBookingExecution): BookingExecution {
  const expose = ({ reminders, ...plan }: StoredExecutionPlan): BookingExecutionPlan => ({
    ...plan,
    ...(reminders ? { reminders: Object.fromEntries(Object.entries(reminders).map(([role, reminder]) => {
      const { scheduledAt, state } = reminder;
      return [role, { scheduledAt, state: state === 'sending' && reminder.disabled ? 'off' : state,
        ...(state === 'sent' ? { messageId: reminder.messageId } : {}) }];
    })) } : {}),
  });
  return { ...(execution.active ? { active: expose(execution.active) } : {}),
    ...(execution.proposal ? { proposal: expose(execution.proposal) } : {}) };
}

export function replaceExecutionReminder(plan: StoredExecutionPlan, role: BookingExecutionRole,
  reminder: StoredExecutionReminder): StoredExecutionPlan {
  return { ...plan, reminders: { ...plan.reminders, [role]: reminder } };
}
