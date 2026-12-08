import { callAllowedAt } from './call-rules.js';
import type { CallClaim, CallNudgeReason, CallSettings } from './call-store.js';
import type { EscalationCandidate } from './one-off-reminders.js';
import type { BotLanguage } from './telegram-profiles.js';
import { reminderTwiml, spokenReminderText, type VoiceCallProvider } from './voice-calls.js';

/** A reminder stops being worth a call this long after its deadline. */
export const escalationGraceMs = 60 * 60_000;

export const callCopy = {
  en: {
    called: (text: string) => `I just called you about: ${text}`,
    missed: (text: string) => `You haven’t marked this reminder as seen: ${text}`,
    button: 'Seen',
  },
  ru: {
    called: (text: string) => `Позвонил вам насчёт: ${text}`,
    missed: (text: string) => `Вы не отметили напоминание: ${text}`,
    button: 'Прочитано',
  },
  kk: {
    called: (text: string) => `Сізге мына туралы қоңырау шалдым: ${text}`,
    missed: (text: string) => `Сіз бұл еске салғышты белгілемедіңіз: ${text}`,
    button: 'Оқыдым',
  },
} satisfies Record<BotLanguage, Record<string, string | ((text: string) => string)>>;

type EscalationStore = {
  get(subject: string): Promise<CallSettings>;
  claim(subject: string, id: string, intent: { call: true } | { call: false; reason: CallNudgeReason }, now: Date): Promise<CallClaim>;
  finish(subject: string, id: string, outcome: 'called' | 'failed', reason?: string): Promise<void>;
  markFollowup(subject: string, id: string): Promise<void>;
};

/**
 * One pass for one user: reminders that were delivered, are still not acknowledged and are past their
 * deadline get exactly one phone call, or, when no call is possible, one chat message.
 * Every decision is written to the database BEFORE the provider or Telegram is contacted, so a
 * repeated pass (or a restart) never calls twice. Returns how many reminders were handled.
 */
export async function escalateUnacknowledged(options: {
  subject: string;
  now: Date;
  timezone: string;
  /** Candidate reminders: delivered, unacknowledged, with no attempt recorded yet. */
  candidates: EscalationCandidate[];
  store: EscalationStore;
  provider: VoiceCallProvider;
  /** Callback data of the «Прочитано» button for a reminder. */
  acknowledgementData(id: string): string;
  /** False when the user's access has lapsed: nothing is sent and nothing is claimed. */
  canAct(): Promise<boolean>;
  send(message: string, buttons: { text: string; data: string }[]): Promise<void>;
}): Promise<number> {
  if (!options.candidates.length) return 0;
  const settings = await options.store.get(options.subject);
  let handled = 0;
  for (const reminder of options.candidates) {
    const wanted = reminder.callRequested || settings.callByDefault;
    const deadline = reminder.scheduledAt.getTime() + settings.delayMinutes * 60_000;
    const now = options.now.getTime();
    if (!wanted || now < deadline || now > deadline + escalationGraceMs) continue;
    if (!await options.canAct()) return handled;

    let reason: CallNudgeReason | undefined;
    if (!options.provider.enabled) reason = 'disabled';
    else if (!settings.phone) reason = 'no-number';
    else if (!callAllowedAt(options.now, options.timezone, reminder)) reason = 'quiet-hours';

    const claim = await options.store.claim(options.subject, reminder.id, reason ? { call: false, reason } : { call: true }, options.now);
    if (claim === 'skip') continue;
    handled += 1;
    const words = callCopy[reminder.language];
    const excerpt = spokenReminderText(reminder.message);
    const button = [{ text: words.button, data: options.acknowledgementData(reminder.id) }];
    let called = false;
    if (claim === 'call' && settings.phone) {
      const result = await options.provider.placeCall({ to: settings.phone, twiml: reminderTwiml(reminder.message, reminder.language) })
        .catch(() => ({ ok: false as const, reason: 'transport' }));
      called = result.ok;
      await options.store.finish(options.subject, reminder.id, result.ok ? 'called' : 'failed', result.ok ? undefined : result.reason);
    }
    await options.send(called ? words.called(excerpt) : words.missed(excerpt), button);
    await options.store.markFollowup(options.subject, reminder.id);
  }
  return handled;
}
