export const groupGuestCountPromptHeader = 'brAIn · Group poll\n';

export interface ChannelEvent {
  provider: 'telegram' | 'whatsapp';
  accountId: string;
  eventId: string;
  receivedAt: string;
  chatId: string;
  senderId: string;
  languageHint?: 'en' | 'ru' | 'kk';
  // Assigned after authentication for app-held state owned by this account.
  subjectKey?: string;
  provenance: 'direct' | 'forwarded';
  // Factual context for an explicit direct Telegram reply.
  forwardedMeetingText?: string;
  forwardedQuoteText?: string;
  // A contact the sender shared with Telegram's request_contact button. userId is the contact's own Telegram ID.
  sharedContact?: { phoneNumber: string; userId?: string };
  // The message that carried a pressed inline button, so a reply can edit it in place.
  callbackMessageId?: number;
  // Set only by the worker when a WhatsApp Cloud API message runs as its canonical (linked or WhatsApp-only) account:
  // provider/accountId/senderId are then the canonical Telegram-shaped owner and replies go back to WhatsApp.
  // 'voice' is set only by the voice webhook (VOICE_LIVE_ENABLED) for an utterance of the owner's own phone call: the
  // worker answers it through the same replyFor, but the reply is spoken (voiceSession) instead of sent to Telegram.
  channel?: 'whatsapp' | 'voice';
  voiceSession?: { id: string; seq: number };
  // WhatsApp Cloud API sender: phone number (wa_id) and business-scoped user ID (BSUID); either can be absent.
  whatsapp?: { phone?: string; userId?: string };
  // A location the WhatsApp sender shared. Answered only for emergency help and never stored.
  sharedLocation?: { latitude: number; longitude: number };
  // A WhatsApp message type brAIn does not read (image, video, document, sticker, contact card).
  unsupportedMessage?: true;
  noteWorkPromptMessageId?: number;
  groupGuestCountPromptMessageId?: number;
  // Set only by the Telegram parser, for a voice reply to the bot's own signed ForceReply prompt (MAC, owner and age verified):
  // the command that prompt asked for. The recording answers that prompt; it is never read against older chat.
  promptReply?: { command: string; id?: string };
  input:
    | { kind: 'text'; text: string }
    | { kind: 'voice'; fileId: string; durationSeconds: number }
    // A Telegram photo. It is only ever captured as a note, never planned or turned into an action.
    | { kind: 'photo'; fileId: string; fileSize?: number; caption?: string }
    // An image sent as a file. It only gets a reply asking to resend it as a photo.
    | { kind: 'image-document' }
    | { kind: 'decision'; callbackId: string; data: string };
}

export interface ChannelSender {
  sendText(chatId: string, text: string): Promise<void>;
}
