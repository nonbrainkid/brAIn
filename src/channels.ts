export interface ChannelEvent {
  provider: 'telegram' | 'whatsapp';
  accountId: string;
  eventId: string;
  receivedAt: string;
  chatId: string;
  senderId: string;
  // Assigned after authentication for app-held state owned by this account.
  subjectKey?: string;
  provenance: 'direct' | 'forwarded';
  // Factual context for an explicit direct Telegram reply.
  forwardedMeetingText?: string;
  input:
    | { kind: 'text'; text: string }
    | { kind: 'voice'; fileId: string; durationSeconds: number }
    | { kind: 'decision'; callbackId: string; data: string };
}

export interface ChannelSender {
  sendText(chatId: string, text: string): Promise<void>;
}
