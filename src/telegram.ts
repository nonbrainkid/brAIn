import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { groupGuestCountPromptHeader, type ChannelEvent, type ChannelSender } from './channels.js';
import { isEventQuoteCapture, maxForwardedQuoteText } from './event-quote-terms.js';
import { isForwardedMeetingRequest, maxForwardedMeetingTextLength } from './forwarded-meeting.js';
import { noteWorkPromptHeader } from './note-work-command.js';

const telegramId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const privateChat = z.object({ id: telegramId, type: z.literal('private') });
const sender = z.object({ id: telegramId, is_bot: z.literal(false).optional(), language_code: z.unknown().optional() });
const callbackData = z.string().min(1).refine((data) => Buffer.byteLength(data, 'utf8') <= 64);
const forwardedText = z.object({
  chat: privateChat,
  text: z.string().max(Math.max(maxForwardedMeetingTextLength, maxForwardedQuoteText)).refine((text) => text.trim().length > 0),
  forward_origin: z.object({}),
});
const directReplySource = z.object({
  forward_origin: z.never().optional(),
  forward_from: z.never().optional(),
  forward_from_chat: z.never().optional(),
  forward_date: z.never().optional(),
  forward_sender_name: z.never().optional(),
  sender_chat: z.never().optional(),
  sender_business_bot: z.never().optional(),
  external_reply: z.never().optional(),
  via_bot: z.never().optional(),
  is_automatic_forward: z.never().optional(),
});
const botPrompt = directReplySource.extend({
  chat: privateChat,
  from: z.object({ id: telegramId, is_bot: z.literal(true) }),
  message_id: telegramId,
  text: z.string().max(4096),
});
const message = z.object({
  chat: privateChat,
  from: sender,
  date: z.number().int().positive().max(8_640_000_000_000),
  text: z.string().refine((text) => text.trim().length > 0).optional(),
  voice: z.object({
    file_id: z.string().min(1),
    duration: z.number().int().nonnegative(),
  }).optional(),
  forward_origin: z.object({}).optional(),
  reply_to_message: z.unknown().optional(),
}).passthrough();
const callback = z.object({
  id: z.string().min(1),
  from: sender,
  message: z.object({ chat: privateChat, forward_origin: z.unknown().optional() }),
  data: callbackData,
});
const update = z.object({
  update_id: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  message: message.optional(),
  callback_query: callback.optional(),
});

export function telegramBotId(token: string): string {
  const match = /^([1-9]\d*):[A-Za-z0-9_-]+$/u.exec(token);
  if (!match) throw new Error('Invalid Telegram bot token format');
  return match[1]!;
}

export function telegramCursorAccount(accountId: string, botId: string): string {
  return JSON.stringify([accountId, botId]);
}

function languageHint(value: unknown): Pick<ChannelEvent, 'languageHint'> {
  if (typeof value !== 'string' || value.length > 35) return {};
  const primary = value.toLowerCase().split('-')[0];
  return primary === 'en' || primary === 'ru' || primary === 'kk' ? { languageHint: primary } : {};
}

function attachedBotPrompt(incoming: z.infer<typeof message>, botId: string | undefined):
  Pick<ChannelEvent, 'noteWorkPromptMessageId' | 'groupGuestCountPromptMessageId'> {
  if (!botId || incoming.chat.id !== incoming.from.id || !directReplySource.safeParse(incoming).success) return {};
  const prompt = botPrompt.safeParse(incoming.reply_to_message);
  if (!prompt.success || String(prompt.data.from.id) !== botId || prompt.data.chat.id !== incoming.chat.id) return {};
  const { text, message_id: messageId } = prompt.data;
  if (text.startsWith(noteWorkPromptHeader)) return { noteWorkPromptMessageId: messageId };
  if (text.startsWith(groupGuestCountPromptHeader) && text.slice(groupGuestCountPromptHeader.length).trim()) {
    return { groupGuestCountPromptMessageId: messageId };
  }
  return {};
}

export function parseTelegramUpdate(input: unknown, accountId: string, botId?: string): ChannelEvent | null {
  const parsed = update.safeParse(input);
  if (!parsed.success) return null;

  const { update_id, message: incoming, callback_query } = parsed.data;
  const envelope = { provider: 'telegram' as const, accountId, eventId: botId ? `${botId}:${update_id}` : String(update_id) };
  if (callback_query && !incoming) {
    if (/^(?:c|d|u|nc|mv|mb|mi|mc|mgv|mgb|mgi|mgc|eb|es|eq|evr|sj|ss|bo|bv|ba|bc|bm|be|bi|nf|n|pi|ra):/u.test(callback_query.data) && callback_query.message.forward_origin !== undefined) return null;
    return {
      ...envelope,
      receivedAt: new Date().toISOString(),
      chatId: String(callback_query.message.chat.id),
      senderId: String(callback_query.from.id),
      ...languageHint(callback_query.from.language_code),
      provenance: 'direct',
      input: { kind: 'decision', callbackId: callback_query.id, data: callback_query.data },
    };
  }

  if (!incoming || callback_query) return null;
  const content = incoming.voice;
  const normalized = {
    ...envelope,
    receivedAt: new Date(incoming.date * 1000).toISOString(),
    chatId: String(incoming.chat.id),
    senderId: String(incoming.from.id),
    ...languageHint(incoming.from.language_code),
    ...attachedBotPrompt(incoming, botId),
    provenance: incoming.forward_origin ? 'forwarded' as const : 'direct' as const,
  };
  if (content) {
    return {
      ...normalized,
      input: { kind: 'voice', fileId: content.file_id, durationSeconds: content.duration },
    };
  }
  if (!incoming.text) return null;
  const event: ChannelEvent = { ...normalized, input: { kind: 'text', text: incoming.text } };
  const meeting = isForwardedMeetingRequest(incoming.text);
  const quote = isEventQuoteCapture(incoming.text) && incoming.chat.id === incoming.from.id;
  if (event.provenance === 'direct' && (meeting || quote)) {
    const forwarded = forwardedText.safeParse(incoming.reply_to_message);
    if (forwarded.success && forwarded.data.chat.id === incoming.chat.id) {
      const text = forwarded.data.text;
      if (meeting && text.length <= maxForwardedMeetingTextLength) event.forwardedMeetingText = text;
      if (quote && text.length <= maxForwardedQuoteText) event.forwardedQuoteText = text;
    }
  }
  return event;
}

const secretPattern = /^[A-Za-z0-9_-]{1,256}$/;

export function validTelegramSecret(actual: unknown, expected: string): boolean {
  if (typeof actual !== 'string' || !secretPattern.test(actual) || !secretPattern.test(expected)) {
    return false;
  }
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

const apiResponse = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  error_code: z.number().int().optional(),
  parameters: z.object({ retry_after: z.number().int().nonnegative().optional() }).optional(),
});
const privateMessageReceipt = z.object({ message_id: telegramId, chat: privateChat });
const definitiveSendRejections = new Set([400, 401, 403, 404, 429]);
const maxDocumentBytes = 1024 * 1024;

function assertPrivateRecipient(chatId: string): void {
  if (!/^[1-9]\d*$/u.test(chatId) || !telegramId.safeParse(Number(chatId)).success) {
    throw new TelegramBotApiError('Invalid Telegram private recipient', 400);
  }
}

function textSendPayload(chatId: string, text: string, buttons: readonly TelegramButton[] = []) {
  const rows = buttons.map((button) => {
    if (!button.text.trim() || !callbackData.safeParse(button.data).success) {
      throw new TelegramBotApiError('Invalid Telegram inline button', 400);
    }
    return [{ text: button.text, callback_data: button.data }];
  });
  return { link_preview_options: { is_disabled: true }, chat_id: chatId, text,
    ...(rows.length ? { reply_markup: { inline_keyboard: rows } } : {}) };
}

const voiceFile = z.object({
  file_path: z.string().max(256).regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/),
  file_size: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
});
const maxVoiceBytes = 8 * 1024 * 1024;

export interface TelegramButton {
  text: string;
  data: string;
}

export interface TelegramDocument {
  filename: string;
  mimeType: 'text/markdown' | 'application/zip';
  bytes: Uint8Array;
}

export class TelegramBotApiError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'TelegramBotApiError';
  }
}

async function readVoiceBytes(response: Response): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) throw new TelegramBotApiError('Telegram voice download has no content');
  const chunks: Uint8Array[] = [];
  let total = 0;
  let finished = false;
  try {
    if (Number(response.headers.get('content-length')) > maxVoiceBytes) {
      throw new TelegramBotApiError('Telegram voice note is larger than 8 MiB', 413);
    }
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      total += value.byteLength;
      if (total > maxVoiceBytes) throw new TelegramBotApiError('Telegram voice note is larger than 8 MiB', 413);
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof TelegramBotApiError) throw error;
    throw new TelegramBotApiError('Telegram voice download failed');
  } finally {
    if (!finished) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

function hasOpusHeader(bytes: Buffer): boolean {
  if (bytes.length < 28 || bytes.toString('latin1', 0, 4) !== 'OggS' || bytes[4] !== 0 || bytes[5] !== 2) return false;

  // An Opus stream starts with a dedicated Ogg page carrying the identification packet.
  const segmentCount = bytes.readUInt8(26);
  const packetStart = 27 + segmentCount;
  const firstSegment = bytes.readUInt8(27);
  return segmentCount > 0 && firstSegment >= 19 && bytes.length >= packetStart + firstSegment
    && bytes.toString('latin1', packetStart, packetStart + 8) === 'OpusHead';
}

export class TelegramBot implements ChannelSender {
  readonly #token: string;
  readonly #request: typeof fetch;

  constructor(token: string, request = globalThis.fetch) {
    this.#token = encodeURIComponent(token).replace('%3A', ':');
    this.#request = request;
  }

  async sendText(chatId: string, text: string, buttons: readonly TelegramButton[] = []): Promise<void> {
    await this.#call('sendMessage', textSendPayload(chatId, text, buttons));
  }

  async sendTextWithReceipt(chatId: string, text: string, buttons: readonly TelegramButton[] = []): Promise<{ messageId: number }> {
    assertPrivateRecipient(chatId);
    return this.#sendWithReceipt(chatId, 'sendMessage', textSendPayload(chatId, text, buttons));
  }

  async sendReplyPrompt(chatId: string, text: string): Promise<{ messageId: number }> {
    assertPrivateRecipient(chatId);
    return this.#sendWithReceipt(chatId, 'sendMessage', { ...textSendPayload(chatId, text), reply_markup: { force_reply: true } });
  }

  async sendDocument(chatId: string, { filename, mimeType, bytes }: TelegramDocument,
    caption: string): Promise<{ messageId: number }> {
    assertPrivateRecipient(chatId);
    const extension = /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}\.(md|zip)$/u.exec(filename)?.[1];
    if (!extension || (extension === 'md' ? mimeType !== 'text/markdown' : mimeType !== 'application/zip')
      || caption.length > 1024 || bytes.byteLength === 0) {
      throw new TelegramBotApiError('Invalid Telegram document', 400);
    }
    if (bytes.byteLength > maxDocumentBytes) {
      throw new TelegramBotApiError('Telegram document is larger than 1 MiB', 413);
    }

    const body = new FormData();
    body.set('chat_id', chatId);
    if (caption) body.set('caption', caption);
    body.set('disable_content_type_detection', 'true');
    body.set('document', new Blob([Buffer.from(bytes)], { type: mimeType }), filename);
    return this.#sendWithReceipt(chatId, 'sendDocument', body);
  }

  async #sendWithReceipt(chatId: string, method: 'sendMessage' | 'sendDocument', body: Record<string, unknown> | FormData):
  Promise<{ messageId: number }> {
    const receipt = privateMessageReceipt.safeParse(await this.#call(method, body, 'require-rejection'));
    if (!receipt.success || String(receipt.data.chat.id) !== chatId) {
      throw new TelegramBotApiError(`Telegram ${method} did not verify the private recipient and message ID`);
    }
    return { messageId: receipt.data.message_id };
  }

  async answerCallback(callbackId: string): Promise<void> {
    await this.#call('answerCallbackQuery', { callback_query_id: callbackId });
  }

  async downloadVoice(fileId: string): Promise<{ bytes: Uint8Array; mimeType: string }> {
    const file = voiceFile.safeParse(await this.#call('getFile', { file_id: fileId }));
    if (!file.success) throw new TelegramBotApiError('Telegram returned an invalid voice file reference', 422);
    if ((file.data.file_size ?? 0) > maxVoiceBytes) {
      throw new TelegramBotApiError('Telegram voice note is larger than 8 MiB', 413);
    }

    let response: Response;
    try {
      response = await this.#request(`https://api.telegram.org/file/bot${this.#token}/${file.data.file_path}`, {
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new TelegramBotApiError('Telegram voice download failed');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new TelegramBotApiError('Telegram voice download returned an error', response.status);
    }
    const bytes = await readVoiceBytes(response);
    if (!hasOpusHeader(bytes)) throw new TelegramBotApiError('Telegram voice note must be Ogg Opus audio', 415);
    return { bytes, mimeType: 'audio/ogg' };
  }

  async #call(method: 'sendMessage' | 'sendDocument' | 'answerCallbackQuery' | 'getFile', body: Record<string, unknown> | FormData,
    errorHandling: 'standard' | 'require-rejection' = 'standard'): Promise<unknown> {
    let response: Response;
    try {
      const multipart = body instanceof FormData;
      response = await this.#request(`https://api.telegram.org/bot${this.#token}/${method}`, {
        method: 'POST',
        ...(multipart ? { body } : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new TelegramBotApiError(`Telegram ${method} request failed`);
    }

    const result = apiResponse.safeParse(await response.json().catch(() => undefined));
    if (result.success && result.data.ok && response.ok
      && (errorHandling === 'standard' || result.data.error_code === undefined)) return result.data.result;

    const code = result.success ? result.data.error_code : undefined;
    if (errorHandling === 'require-rejection' && (!result.success || result.data.ok || code === undefined
      || !definitiveSendRejections.has(code) || (!response.ok && response.status !== code))) {
      throw new TelegramBotApiError(`Telegram ${method} delivery is uncertain`);
    }
    if (response.status === 429 || code === 429) {
      const retryAfter = result.success ? result.data.parameters?.retry_after : undefined;
      throw new TelegramBotApiError(`Telegram ${method} was rate limited`, 429, retryAfter);
    }
    throw new TelegramBotApiError(`Telegram ${method} returned an error`, code ?? response.status);
  }
}
