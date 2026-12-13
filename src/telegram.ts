import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { commandFromReply, commandPromptTtlSeconds, normalizeCommandText, parseCommandPrompt } from './commands.js';
import { groupGuestCountPromptHeader, type ChannelEvent, type ChannelSender } from './channels.js';
import { isEventQuoteCapture, maxForwardedQuoteText, supplierEmailCapturePattern } from './event-quote-terms.js';
import { isForwardedMeetingRequest, maxForwardedMeetingTextLength } from './forwarded-meeting.js';
import { noteWorkPromptHeader } from './note-work-command.js';
import { telegramLinkEntities, type ReplyLink } from './reply-links.js';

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
const commandPromptSource = botPrompt.extend({ date: z.number().int().positive().max(8_640_000_000_000) });
export const maxPhotoBytes = 10 * 1024 * 1024;
const photoSize = z.object({
  file_id: z.string().min(1).max(256),
  width: z.number().int().positive().max(100_000),
  height: z.number().int().positive().max(100_000),
  file_size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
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
  contact: z.object({ phone_number: z.string().min(5).max(32), user_id: telegramId.optional() }).passthrough().optional(),
  photo: z.array(photoSize).min(1).max(16).optional(),
  caption: z.string().max(1024).optional(),
  document: z.object({ mime_type: z.string().max(128).optional() }).optional(),
  forward_origin: z.object({}).optional(),
  reply_to_message: z.unknown().optional(),
}).passthrough();

type PhotoSize = z.infer<typeof photoSize>;

/** The largest size Telegram sent that is within the download cap. If every size is over it, the largest is kept so the caller can say "too large". */
function chosenPhoto(sizes: readonly PhotoSize[]): PhotoSize {
  const better = (best: PhotoSize, next: PhotoSize) => {
    const [bestArea, nextArea] = [best.width * best.height, next.width * next.height];
    return nextArea > bestArea || (nextArea === bestArea && (next.file_size ?? 0) > (best.file_size ?? 0)) ? next : best;
  };
  const allowed = sizes.filter((size) => size.file_size === undefined || size.file_size <= maxPhotoBytes);
  const pool = allowed.length ? allowed : sizes;
  return pool.reduce(better);
}
const callback = z.object({
  id: z.string().min(1),
  from: sender,
  message: z.object({ chat: privateChat, message_id: telegramId.optional(), forward_origin: z.unknown().optional() }),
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

/**
 * The bot's own ForceReply prompt for a command ("send the note text") that this message answers. Only a direct reply in the same
 * private chat to a prompt the bot sent, at most 15 minutes ago, whose signed mark was made for this owner, counts.
 */
function answeredPrompt(incoming: z.infer<typeof message>, accountId: string, botId: string | undefined, key: Buffer | undefined) {
  if (!botId || !key || incoming.chat.id !== incoming.from.id || !directReplySource.safeParse(incoming).success) return null;
  const prompt = commandPromptSource.safeParse(incoming.reply_to_message);
  if (!prompt.success || String(prompt.data.from.id) !== botId || prompt.data.chat.id !== incoming.chat.id) return null;
  const age = incoming.date - prompt.data.date;
  if (age < 0 || age > commandPromptTtlSeconds) return null;
  return parseCommandPrompt(prompt.data.text, key, { accountId, senderId: String(incoming.from.id), chatId: String(incoming.chat.id) });
}

/**
 * A text reply to the bot's own prompt stands for that command with the reply as its text, as if it had been typed.
 * A reply that is itself a command is never wrapped.
 */
function promptedCommand(incoming: z.infer<typeof message>, accountId: string, botId: string | undefined, key: Buffer | undefined): string | null {
  const reply = incoming.text;
  if (!reply || reply.trimStart().startsWith('/')) return null;
  const parsed = answeredPrompt(incoming, accountId, botId, key);
  return parsed ? commandFromReply(parsed, reply) : null;
}

/** `promptKey` (the inbox key) verifies the MAC of command prompts; without it a reply to a prompt is just text. */
export function parseTelegramUpdate(input: unknown, accountId: string, botId?: string, promptKey?: Buffer): ChannelEvent | null {
  const parsed = update.safeParse(input);
  if (!parsed.success) return null;

  const { update_id, message: incoming, callback_query } = parsed.data;
  const envelope = { provider: 'telegram' as const, accountId, eventId: botId ? `${botId}:${update_id}` : String(update_id) };
  if (callback_query && !incoming) {
    if (/^(?:c|d|u|nc|mv|mb|mi|mc|mgv|mgb|mgi|mgc|eb|es|eq|evr|sj|ss|bo|bv|ba|bc|bm|be|bi|nf|n|pi|ra|um|st|em|wl|tc|tn|bw):/u.test(callback_query.data) && callback_query.message.forward_origin !== undefined) return null;
    return {
      ...envelope,
      receivedAt: new Date().toISOString(),
      chatId: String(callback_query.message.chat.id),
      senderId: String(callback_query.from.id),
      ...languageHint(callback_query.from.language_code),
      provenance: 'direct',
      ...(callback_query.message.message_id === undefined ? {} : { callbackMessageId: callback_query.message.message_id }),
      input: { kind: 'decision', callbackId: callback_query.id, data: callback_query.data },
    };
  }

  if (!incoming || callback_query) return null;
  const content = incoming.voice;
  const base = {
    ...envelope,
    receivedAt: new Date(incoming.date * 1000).toISOString(),
    chatId: String(incoming.chat.id),
    senderId: String(incoming.from.id),
    ...languageHint(incoming.from.language_code),
    provenance: incoming.forward_origin ? 'forwarded' as const : 'direct' as const,
  };
  const normalized = { ...base, ...attachedBotPrompt(incoming, botId) };
  if (content) {
    // A voice answer to a signed prompt is routed by that prompt ("send the note text"), not read as a new request.
    const prompt = answeredPrompt(incoming, accountId, botId, promptKey);
    return {
      ...normalized,
      ...(prompt ? { promptReply: { command: prompt.spec.name, ...(prompt.id ? { id: prompt.id } : {}) } } : {}),
      input: { kind: 'voice', fileId: content.file_id, durationSeconds: content.duration },
    };
  }
  if (incoming.contact && !incoming.text) {
    // Only a contact the sender attached themselves is considered. A forwarded card is ignored.
    if (incoming.forward_origin || normalized.provenance !== 'direct') return null;
    return { ...normalized, sharedContact: { phoneNumber: incoming.contact.phone_number,
      ...(incoming.contact.user_id === undefined ? {} : { userId: String(incoming.contact.user_id) }) },
      input: { kind: 'text', text: '/calls-contact' } }; // internal-command: never printed
  }
  if (incoming.photo) {
    const photo = chosenPhoto(incoming.photo);
    const caption = incoming.caption?.trim();
    // Never an answer to a bot prompt: a photo is only captured as a note.
    return {
      ...base,
      input: { kind: 'photo', fileId: photo.file_id, ...(photo.file_size === undefined ? {} : { fileSize: photo.file_size }),
        ...(caption ? { caption } : {}) },
    };
  }
  if (incoming.document?.mime_type?.toLowerCase().startsWith('image/')) return { ...base, input: { kind: 'image-document' } };
  if (!incoming.text) return null;
  // The one place where every accepted spelling of a command (hyphen, underscore, tapped short id, @bot) becomes the handlers' form.
  const text = promptedCommand(incoming, accountId, botId, promptKey) ?? normalizeCommandText(incoming.text);
  const event: ChannelEvent = { ...normalized, input: { kind: 'text', text } };
  const meeting = isForwardedMeetingRequest(text);
  const quote = (isEventQuoteCapture(text) || supplierEmailCapturePattern.test(text.trim())) && incoming.chat.id === incoming.from.id;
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
  description: z.string().max(2000).optional(),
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

const maxButtonsPerRow = 4;

/** One button per row, except a button marked sameRow, which joins the row before it (up to four in a row). */
type InlineKeyboardCell = { text: string; callback_data: string } | { text: string; web_app: { url: string } };

/** A Mini App address a web_app button may open: HTTPS, no credentials, no fragment (Telegram appends its own launch data). */
function webAppUrl(value: string): string | null {
  const url = value.length <= 512 ? URL.parse(value) : null;
  return url && url.protocol === 'https:' && !url.username && !url.password && !url.hash ? url.href : null;
}

function inlineKeyboard(buttons: readonly TelegramButton[]): InlineKeyboardCell[][] {
  const rows: InlineKeyboardCell[][] = [];
  for (const button of buttons) {
    const app = button.webApp === undefined ? undefined : webAppUrl(button.webApp);
    if (!button.text.trim() || app === null || (app === undefined && !callbackData.safeParse(button.data).success)) {
      throw new TelegramBotApiError('Invalid Telegram inline button', 400);
    }
    const last = rows.at(-1);
    const cell: InlineKeyboardCell = app ? { text: button.text, web_app: { url: app } } : { text: button.text, callback_data: button.data };
    if (button.sameRow && last && last.length < maxButtonsPerRow) last.push(cell);
    else rows.push([cell]);
  }
  return rows;
}

function textSendPayload(chatId: string, text: string, buttons: readonly TelegramButton[] = [], links?: readonly ReplyLink[]) {
  const rows = inlineKeyboard(buttons);
  const entities = telegramLinkEntities(text, links);
  return { link_preview_options: { is_disabled: true }, chat_id: chatId, text,
    ...(entities.length ? { entities } : {}),
    ...(rows.length ? { reply_markup: { inline_keyboard: rows } } : {}) };
}

/**
 * The part of a Bot API rich message (InputRichMessage, Bot API 10.5) brAIn uses: blocks whose RichText is always a plain
 * string. No html or markdown field is ever sent, so note text inside a block can never become markup or a link.
 */
export type TelegramRichBlock =
  | { type: 'heading'; text: string; size: 2 | 3 }
  | { type: 'paragraph'; text: string }
  | { type: 'list'; items: Array<{ blocks: Array<{ type: 'paragraph'; text: string }> }> }
  | { type: 'divider' }
  | { type: 'footer'; text: string };
export interface TelegramRichMessage { blocks: TelegramRichBlock[] }

const maxRichBlocks = 40;
const maxRichText = 4096;

function richText(block: TelegramRichBlock): string[] {
  if (block.type === 'divider') return [];
  if (block.type === 'list') return block.items.flatMap((item) => item.blocks.map((inner) => inner.text));
  return [block.text];
}

function richPayload(rich: TelegramRichMessage): Record<string, unknown> {
  const texts = rich.blocks.flatMap(richText);
  if (!rich.blocks.length || rich.blocks.length > maxRichBlocks || texts.some((text) => !text.trim())
    || texts.reduce((total, text) => total + text.length, 0) > maxRichText) {
    throw new TelegramBotApiError('Invalid Telegram rich message', 400);
  }
  return { blocks: rich.blocks, skip_entity_detection: true };
}

const voiceFile = z.object({
  file_path: z.string().max(256).regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/),
  file_size: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
});
const maxVoiceBytes = 8 * 1024 * 1024;
const imageTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);

export interface TelegramButton {
  text: string;
  /** callback_data. Ignored for a web_app button. */
  data: string;
  /** Put this button on the same row as the button before it. */
  sameRow?: boolean;
  /** Opens this HTTPS address as a Mini App (web_app button) instead of sending callback data. Private chats only. */
  webApp?: string;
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
    /** Telegram refused an edit because the message already shows exactly this content and these buttons. */
    public readonly notModified = false,
    /** Telegram's description says rich messages themselves are unsupported or unavailable (not one message's problem). */
    public readonly richRefused = false,
  ) {
    super(message);
    this.name = 'TelegramBotApiError';
  }
}

async function readLimitedBytes(response: Response, maxBytes: number, noun: 'voice' | 'photo'): Promise<Buffer> {
  const limit = `Telegram ${noun === 'voice' ? 'voice note' : 'photo'} is larger than ${maxBytes / 1024 / 1024} MiB`;
  const reader = response.body?.getReader();
  if (!reader) throw new TelegramBotApiError(`Telegram ${noun} download has no content`);
  const chunks: Uint8Array[] = [];
  let total = 0;
  let finished = false;
  try {
    if (Number(response.headers.get('content-length')) > maxBytes) throw new TelegramBotApiError(limit, 413);
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) throw new TelegramBotApiError(limit, 413);
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof TelegramBotApiError) throw error;
    throw new TelegramBotApiError(`Telegram ${noun} download failed`);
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

  async sendText(chatId: string, text: string, buttons: readonly TelegramButton[] = [], links?: readonly ReplyLink[]): Promise<void> {
    await this.#call('sendMessage', textSendPayload(chatId, text, buttons, links));
  }

  /** Text with a one-time keyboard button that shares the user's own contact (request_contact). */
  async sendContactRequest(chatId: string, text: string, buttonText: string): Promise<void> {
    assertPrivateRecipient(chatId);
    if (!buttonText.trim()) throw new TelegramBotApiError('Invalid Telegram keyboard button', 400);
    await this.#call('sendMessage', { ...textSendPayload(chatId, text), reply_markup: {
      keyboard: [[{ text: buttonText, request_contact: true }]], resize_keyboard: true, one_time_keyboard: true } });
  }

  /** Text with a one-time keyboard button that shares the sender's current location (request_location). Private chats only. */
  async sendLocationRequest(chatId: string, text: string, buttonText: string): Promise<void> {
    assertPrivateRecipient(chatId);
    if (!buttonText.trim()) throw new TelegramBotApiError('Invalid Telegram keyboard button', 400);
    await this.#call('sendMessage', { ...textSendPayload(chatId, text), reply_markup: {
      keyboard: [[{ text: buttonText, request_location: true }]], resize_keyboard: true, one_time_keyboard: true } });
  }

  /** Replaces the text and buttons of a message the bot sent in a private chat. */
  async editText(chatId: string, messageId: number, text: string, buttons: readonly TelegramButton[] = [],
    links?: readonly ReplyLink[]): Promise<void> {
    assertPrivateRecipient(chatId);
    if (!Number.isSafeInteger(messageId) || messageId < 1) throw new TelegramBotApiError('Invalid Telegram message', 400);
    const payload = textSendPayload(chatId, text, buttons, links);
    await this.#call('editMessageText', { ...payload, message_id: messageId,
      reply_markup: payload.reply_markup ?? { inline_keyboard: [] } });
  }

  /** A rich message (sendRichMessage) with inline buttons, in a private chat. */
  async sendRich(chatId: string, rich: TelegramRichMessage, buttons: readonly TelegramButton[] = []): Promise<void> {
    assertPrivateRecipient(chatId);
    const rows = inlineKeyboard(buttons);
    await this.#call('sendRichMessage', { chat_id: chatId, rich_message: richPayload(rich),
      ...(rows.length ? { reply_markup: { inline_keyboard: rows } } : {}) });
  }

  /** Replaces a private-chat message the bot sent with a rich message (editMessageText with rich_message). */
  async editRich(chatId: string, messageId: number, rich: TelegramRichMessage, buttons: readonly TelegramButton[] = []): Promise<void> {
    assertPrivateRecipient(chatId);
    if (!Number.isSafeInteger(messageId) || messageId < 1) throw new TelegramBotApiError('Invalid Telegram message', 400);
    await this.#call('editMessageText', { chat_id: chatId, message_id: messageId, rich_message: richPayload(rich),
      reply_markup: { inline_keyboard: inlineKeyboard(buttons) } });
  }

  /**
   * Plain text into a group, optionally as a reply. No entities, no parse mode and no previews:
   * group summaries must never carry hidden link text.
   */
  async sendGroupText(chatId: string, text: string, replyToMessageId?: number): Promise<void> {
    if (!/^-[1-9]\d{0,18}$/u.test(chatId) || text.length === 0 || text.length > 4096
      || (replyToMessageId !== undefined && (!Number.isSafeInteger(replyToMessageId) || replyToMessageId < 1))) {
      throw new TelegramBotApiError('Invalid Telegram group message', 400);
    }
    await this.#call('sendMessage', { chat_id: chatId, text, link_preview_options: { is_disabled: true },
      ...(replyToMessageId === undefined ? {} : { reply_parameters: { message_id: replyToMessageId, allow_sending_without_reply: true } }) });
  }

  /** The bot's own @username, used to recognise mentions in groups. */
  async botUsername(): Promise<string | undefined> {
    const me = z.object({ username: z.string().regex(/^[A-Za-z0-9_]{3,64}$/u) }).safeParse(await this.#call('getMe', {}));
    return me.success ? me.data.username : undefined;
  }

  async sendTextWithReceipt(chatId: string, text: string, buttons: readonly TelegramButton[] = [],
    links?: readonly ReplyLink[]): Promise<{ messageId: number }> {
    assertPrivateRecipient(chatId);
    return this.#sendWithReceipt(chatId, 'sendMessage', textSendPayload(chatId, text, buttons, links));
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

  async #sendWithReceipt(chatId: string, method: 'sendMessage' | 'sendDocument' | 'sendPhoto', body: Record<string, unknown> | FormData):
  Promise<{ messageId: number }> {
    const receipt = privateMessageReceipt.safeParse(await this.#call(method, body, 'require-rejection'));
    if (!receipt.success || String(receipt.data.chat.id) !== chatId) {
      throw new TelegramBotApiError(`Telegram ${method} did not verify the private recipient and message ID`);
    }
    return { messageId: receipt.data.message_id };
  }

  /**
   * Re-sends a photo the user already sent, by the Telegram file_id kept with their note. The file_id is only ever
   * passed to the user's own private chat. An expired or invalid id comes back as a 400 TelegramBotApiError.
   */
  async sendPhoto(chatId: string, fileId: string): Promise<{ messageId: number }> {
    assertPrivateRecipient(chatId);
    if (!fileId || fileId.length > 256) throw new TelegramBotApiError('Invalid Telegram photo', 400);
    return this.#sendWithReceipt(chatId, 'sendPhoto', { chat_id: chatId, photo: fileId });
  }

  async answerCallback(callbackId: string): Promise<void> {
    await this.#call('answerCallbackQuery', { callback_query_id: callbackId });
  }

  /** Telegram Stars invoice: currency XTR, empty provider token, exactly one price line. */
  async sendInvoice(chatId: string, invoice: { title: string; description: string; payload: string; label: string; amount: number }):
  Promise<void> {
    assertPrivateRecipient(chatId);
    if (!Number.isInteger(invoice.amount) || invoice.amount < 1 || invoice.amount > 10_000
      || invoice.title.length < 1 || invoice.title.length > 32 || invoice.description.length < 1 || invoice.description.length > 255
      || Buffer.byteLength(invoice.payload) < 1 || Buffer.byteLength(invoice.payload) > 128) {
      throw new TelegramBotApiError('Invalid Telegram invoice', 400);
    }
    await this.#call('sendInvoice', { chat_id: chatId, title: invoice.title, description: invoice.description,
      payload: invoice.payload, provider_token: '', currency: 'XTR', prices: [{ label: invoice.label, amount: invoice.amount }] });
  }

  /** Must run within 10 seconds of the pre_checkout_query update or Telegram cancels the payment. */
  async answerPreCheckoutQuery(queryId: string, answer: { ok: true } | { ok: false; errorMessage: string }): Promise<void> {
    await this.#call('answerPreCheckoutQuery', answer.ok ? { pre_checkout_query_id: queryId, ok: true }
      : { pre_checkout_query_id: queryId, ok: false, error_message: answer.errorMessage.slice(0, 200) });
  }

  async refundStarPayment(userId: string, chargeId: string): Promise<void> {
    assertPrivateRecipient(userId);
    await this.#call('refundStarPayment', { user_id: Number(userId), telegram_payment_charge_id: chargeId });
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
    const bytes = await readLimitedBytes(response, maxVoiceBytes, 'voice');
    if (!hasOpusHeader(bytes)) throw new TelegramBotApiError('Telegram voice note must be Ogg Opus audio', 415);
    return { bytes, mimeType: 'audio/ogg' };
  }

  /**
   * Downloads one photo for recognition. Same host, redirect and timeout rules as the voice download.
   * The bytes are held only in memory for the model call and are never stored.
   */
  async downloadPhoto(fileId: string): Promise<{ bytes: Uint8Array; mimeType: string }> {
    const file = voiceFile.safeParse(await this.#call('getFile', { file_id: fileId }));
    if (!file.success) throw new TelegramBotApiError('Telegram returned an invalid photo file reference', 422);
    if ((file.data.file_size ?? 0) > maxPhotoBytes) throw new TelegramBotApiError('Telegram photo is larger than 10 MiB', 413);

    let response: Response;
    try {
      response = await this.#request(`https://api.telegram.org/file/bot${this.#token}/${file.data.file_path}`, {
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new TelegramBotApiError('Telegram photo download failed');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new TelegramBotApiError('Telegram photo download returned an error', response.status);
    }
    const bytes = await readLimitedBytes(response, maxPhotoBytes, 'photo');
    if (bytes.byteLength === 0) throw new TelegramBotApiError('Telegram photo download has no content', 422);
    const declared = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    return { bytes, mimeType: declared && imageTypes.has(declared) ? declared : 'image/jpeg' };
  }

  async #call(method: 'sendMessage' | 'sendRichMessage' | 'editMessageText' | 'sendDocument' | 'sendPhoto' | 'answerCallbackQuery' | 'getFile' | 'getMe' | 'sendInvoice'
    | 'answerPreCheckoutQuery' | 'refundStarPayment', body: Record<string, unknown> | FormData,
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
    const description = result.success ? result.data.description ?? '' : '';
    const notModified = method === 'editMessageText' && /message is not modified/iu.test(description);
    const richRefused = /rich[_ ]?messages?/iu.test(description)
      && /not (?:supported|available|allowed|enabled)|unsupported|unknown|disabled|forbidden/iu.test(description);
    throw new TelegramBotApiError(`Telegram ${method} returned an error`, code ?? response.status, undefined, notModified, richRefused);
  }
}
