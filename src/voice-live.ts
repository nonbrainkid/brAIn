/**
 * The worker's half of the owner's live call (VOICE_LIVE_ENABLED, docs/VOICE.md). The webhook puts each utterance into the
 * inbox as a Telegram-shaped event with channel 'voice'; the worker answers it with the same agent as a Telegram message and
 * this module turns that answer into speech:
 * - nothing secret is read aloud (links, codes, tokens, long numbers stay in Telegram: ownerSpokenText);
 * - a confirmation card becomes a spoken question; «да» / «нет» on the call presses its button (voice-webhooks.ts);
 * - what cannot be spoken (other buttons, documents, long answers, confirmed results with their undo buttons) is also sent to
 *   Telegram, and so is every answer the caller did not wait for.
 */
import type { AgentReply } from './agent.js';
import type { ChannelEvent } from './channels.js';
import { ownerSpokenText } from './voice-rules.js';
import type { PendingConfirmation, VoiceSessionStore } from './voice-session-store.js';
import type { VoiceLanguage } from './voice-twilio.js';

/** The worker's reply type, reduced to what decides how it is delivered. */
export type LiveAgentReply = AgentReply & {
  document?: unknown;
  emergencyHelp?: true;
  followUp?: AgentReply;
};

const words = {
  ru: {
    confirm: 'Подтвердить? Скажите «да» или «нет».',
    telegram: 'Подробности — в Телеграме.',
    shortened: 'Полный ответ — в Телеграме.',
    empty: 'Принято.',
    busy: 'Сейчас не могу ответить, пришлю ответ в Телеграм.',
    marker: 'в Телеграме',
    confirmed: '📞 Подтверждено голосом во время звонка:',
    fromCall: '📞 Из звонка:',
  },
  en: {
    confirm: 'Shall I go ahead? Say yes or no.',
    telegram: 'The details are in Telegram.',
    shortened: 'The full answer is in Telegram.',
    empty: 'Got it.',
    busy: 'I can’t answer right now, I’ll send the answer to Telegram.',
    marker: 'in Telegram',
    confirmed: '📞 Confirmed by voice during the call:',
    fromCall: '📞 From the call:',
  },
} as const;

const confirmData = /^c:[\w-]{1,80}$/u;
const declineData = /^d:[\w-]{1,80}$/u;

export type SpokenReply = { speech: string; pending: PendingConfirmation | null; telegram: boolean };

/** How an agent reply sounds on the call, and whether it must also go to Telegram. */
export function spokenAgentReply(reply: LiveAgentReply | null, language: VoiceLanguage): SpokenReply {
  const copy = words[language];
  if (!reply) return { speech: copy.empty, pending: null, telegram: false };
  const buttons = reply.buttons ?? [];
  const confirm = buttons.find(({ data }) => confirmData.test(data));
  const decline = buttons.find(({ data }) => declineData.test(data));
  const others = buttons.filter((button) => button !== confirm && button !== decline);
  const spoken = ownerSpokenText(reply.text, language);
  const redacted = spoken.text.includes(copy.marker) && !reply.text.includes(copy.marker);
  const telegram = spoken.shortened || redacted || others.length > 0 || Boolean(reply.document || reply.bindReplyPrompt
    || reply.contactRequest || reply.locationRequest || reply.emergencyHelp || reply.followUp);
  const parts = [spoken.text || copy.empty];
  if (spoken.shortened) parts.push(copy.shortened);
  else if (telegram && !redacted) parts.push(copy.telegram);
  // Only a card with a real confirm button can be confirmed by voice; anything else needs Telegram.
  const pending = confirm ? { confirm: confirm.data, ...(decline ? { decline: decline.data } : {}) } : null;
  if (pending) parts.push(copy.confirm);
  return { speech: parts.join(' '), pending, telegram };
}

function prefixed<T extends LiveAgentReply>(reply: T, prefix: string): T {
  return reply.text.length + prefix.length + 1 <= 4000 ? { ...reply, text: `${prefix}\n${reply.text}` } : reply;
}

export interface LiveTurnOptions {
  store: Pick<VoiceSessionStore, 'session' | 'answerLiveTurn'>;
}

/**
 * True only for an utterance of the owner's own live call whose one-time code was accepted. The worker checks this before
 * the agent sees anything, so even a queued event of an unlocked call can neither read data nor run an action.
 */
export async function voiceCallUnlocked(event: ChannelEvent, options: Pick<LiveTurnOptions, 'store'>): Promise<boolean> {
  const voice = event.voiceSession;
  if (event.channel !== 'voice' || !voice) return false;
  const session = await options.store.session(voice.id);
  return Boolean(session && session.kind === 'live' && session.pinAccepted && session.owner.senderId === event.senderId
    && session.owner.accountId === event.accountId);
}

/**
 * Speaks the worker's reply to one utterance. Returns what Telegram must receive (null: nothing). The session must be the
 * owner's own live call: an event that does not match it is dropped.
 */
export async function liveVoiceTurn<T extends LiveAgentReply>(event: ChannelEvent, reply: T | null, options: LiveTurnOptions): Promise<T | null> {
  const voice = event.voiceSession;
  if (event.channel !== 'voice' || !voice) return null;
  const session = await options.store.session(voice.id);
  if (!session || session.kind !== 'live' || !session.pinAccepted || session.owner.senderId !== event.senderId
    || session.owner.accountId !== event.accountId) return null;
  const language: VoiceLanguage = session.owner.language === 'en' ? 'en' : 'ru';
  const confirmed = event.input.kind === 'decision' && confirmData.test(event.input.data);
  const spoken = spokenAgentReply(reply, language);
  const answered = await options.store.answerLiveTurn(voice.id, voice.seq, spoken.speech, spoken.pending, confirmed && reply !== null);
  if (!reply) return null;
  // Anything confirmed by voice is also written down, with its undo buttons.
  if (confirmed) return prefixed(reply, words[language].confirmed);
  // The caller hung up or stopped waiting: the whole answer, confirmation buttons included, goes to Telegram.
  if (!answered || spoken.telegram) return prefixed(reply, words[language].fromCall);
  return null;
}

/** The agent asked to retry later (model limit): the caller hears that the answer will come to Telegram. */
export async function liveVoiceBusy(event: ChannelEvent, options: LiveTurnOptions): Promise<void> {
  const voice = event.voiceSession;
  if (event.channel !== 'voice' || !voice) return;
  const session = await options.store.session(voice.id);
  if (!session || session.kind !== 'live' || session.owner.senderId !== event.senderId) return;
  const language: VoiceLanguage = session.owner.language === 'en' ? 'en' : 'ru';
  await options.store.answerLiveTurn(voice.id, voice.seq, words[language].busy, null, false);
}
