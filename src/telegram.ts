import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { ChannelEvent, ChannelSender } from './channels.js';
import { isForwardedMeetingRequest, maxForwardedMeetingTextLength } from './forwarded-meeting.js';

const telegramId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const privateChat = z.object({ id: telegramId, type: z.literal('private') });
const sender = z.object({ id: telegramId, is_bot: z.literal(false).optional() });
const callbackData = z.string().min(1).refine((data) => Buffer.byteLength(data, 'utf8') <= 64);
const forwardedMeeting = z.object({
  chat: privateChat,
  text: z.string().max(maxForwardedMeetingTextLength).refine((text) => text.trim().length > 0),
  forward_origin: z.object({}),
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
});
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

export function parseTelegramUpdate(input: unknown, accountId: string): ChannelEvent | null {
  const parsed = update.safeParse(input);
  if (!parsed.success) return null;

  const { update_id, message: incoming, callback_query } = parsed.data;
  const envelope = { provider: 'telegram' as const, accountId, eventId: String(update_id) };
  if (callback_query && !incoming) {
    if (callback_query.data.startsWith('nc:') && callback_query.message.forward_origin !== undefined) return null;
    return {
      ...envelope,
      receivedAt: new Date().toISOString(),
      chatId: String(callback_query.message.chat.id),
      senderId: String(callback_query.from.id),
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
  if (event.provenance === 'direct' && isForwardedMeetingRequest(incoming.text)) {
    const forwarded = forwardedMeeting.safeParse(incoming.reply_to_message);
    if (forwarded.success && forwarded.data.chat.id === incoming.chat.id) {
      event.forwardedMeetingText = forwarded.data.text;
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

const voiceFile = z.object({
  file_path: z.string().max(256).regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/),
  file_size: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
});
const maxVoiceBytes = 8 * 1024 * 1024;

export interface TelegramButton {
  text: string;
  data: string;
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
    const rows = buttons.map((button) => {
      if (!button.text.trim() || !callbackData.safeParse(button.data).success) {
        throw new TelegramBotApiError('Invalid Telegram inline button', 400);
      }
      return [{ text: button.text, callback_data: button.data }];
    });
    await this.#call('sendMessage', {
      link_preview_options: { is_disabled: true },
      chat_id: chatId,
      text,
      ...(rows.length > 0 ? { reply_markup: { inline_keyboard: rows } } : {}),
    });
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

  async #call(method: 'sendMessage' | 'answerCallbackQuery' | 'getFile', body: Record<string, unknown>): Promise<unknown> {
    let response: Response;
    try {
      response = await this.#request(`https://api.telegram.org/bot${this.#token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new TelegramBotApiError(`Telegram ${method} request failed`);
    }

    const result = apiResponse.safeParse(await response.json().catch(() => undefined));
    if (result.success && result.data.ok && response.ok) return result.data.result;

    const code = result.success ? result.data.error_code : undefined;
    if (response.status === 429 || code === 429) {
      const retryAfter = result.success ? result.data.parameters?.retry_after : undefined;
      throw new TelegramBotApiError(`Telegram ${method} was rate limited`, 429, retryAfter);
    }
    throw new TelegramBotApiError(`Telegram ${method} returned an error`, code ?? response.status);
  }
}
