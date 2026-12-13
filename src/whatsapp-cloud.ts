import { createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { ChannelEvent } from './channels.js';

/**
 * Official WhatsApp Business Cloud API (Meta Graph API) protocol layer: webhook verification and signature, inbound
 * message parsing, outbound rendering within the interactive limits, and a rate-limited sender. No user data is logged.
 * Facts and sources: docs/WHATSAPP.md.
 */

export type WhatsAppLanguage = 'ru' | 'kk' | 'en';
export interface WhatsAppAddress { phone?: string; userId?: string }

/** Customer service window: free-form messages are allowed for 24 hours after the user's latest message. */
export const serviceWindowMs = 24 * 60 * 60_000;
/** Interactive and text limits from the Cloud API reference. */
export const whatsappLimits = {
  textBody: 4096,
  buttonBody: 1024,
  buttons: 3,
  buttonTitle: 20,
  buttonId: 256,
  listBody: 4096,
  listRows: 10,
  rowTitle: 24,
  rowDescription: 72,
  rowId: 200,
  listButton: 20,
  locationBody: 1024,
} as const;
/** Error code Meta returns for a free-form message outside the customer service window. */
export const windowClosedErrorCode = 131047;

const length = (value: string) => [...value].length;
const cut = (value: string, limit: number) => [...value].slice(0, limit).join('');

// ---------------------------------------------------------------------------------------------------------------------
// Webhook verification and signature

const signatureHeader = /^sha256=([0-9a-f]{64})$/iu;

/**
 * X-Hub-Signature-256 check: HMAC-SHA256 of the exact raw request body keyed with the app secret, compared in constant
 * time. Must run before the body is parsed.
 */
export function verifyWhatsAppSignature(rawBody: Buffer, header: unknown, appSecret: string): boolean {
  if (!Buffer.isBuffer(rawBody) || typeof header !== 'string' || !appSecret) return false;
  const match = signatureHeader.exec(header.trim());
  if (!match) return false;
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  const given = Buffer.from(match[1]!.toLowerCase(), 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function sameSecret(actual: string, expected: string): boolean {
  const left = createHash('sha256').update(actual).digest();
  const right = createHash('sha256').update(expected).digest();
  return timingSafeEqual(left, right) && actual.length === expected.length;
}

/** GET verification handshake: the challenge to echo with 200, or null for a 403. */
export function whatsappVerificationChallenge(query: unknown, verifyToken: string): string | null {
  if (!query || typeof query !== 'object' || !verifyToken) return null;
  const mode = Reflect.get(query, 'hub.mode') as unknown;
  const token = Reflect.get(query, 'hub.verify_token') as unknown;
  const challenge = Reflect.get(query, 'hub.challenge') as unknown;
  if (mode !== 'subscribe' || typeof token !== 'string' || typeof challenge !== 'string') return null;
  if (!/^[A-Za-z0-9._~-]{1,256}$/u.test(challenge) || token.length > 256 || !sameSecret(token, verifyToken)) return null;
  return challenge;
}

// ---------------------------------------------------------------------------------------------------------------------
// Inbound webhook parsing

const phone = z.string().regex(/^[1-9]\d{5,19}$/u);
const businessScopedUserId = z.string().regex(/^[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9]{1,128}$/u);
const reply = z.object({ id: z.string().min(1).max(256) }).passthrough();
const inboundMessage = z.object({
  id: z.string().min(1).max(512).regex(/^[\x21-\x7e]+$/u),
  from: phone.optional(),
  from_user_id: businessScopedUserId.optional(),
  timestamp: z.string().regex(/^\d{1,12}$/u),
  type: z.string().min(1).max(64),
  group_id: z.unknown().optional(),
  context: z.object({ forwarded: z.boolean().optional(), frequently_forwarded: z.boolean().optional() }).passthrough().optional(),
  text: z.object({ body: z.string() }).passthrough().optional(),
  interactive: z.object({
    type: z.string(),
    button_reply: reply.optional(),
    list_reply: reply.optional(),
  }).passthrough().optional(),
  location: z.object({ latitude: z.number(), longitude: z.number() }).passthrough().optional(),
  audio: z.object({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/u),
    mime_type: z.string().max(128).optional(),
    voice: z.boolean().optional(),
  }).passthrough().optional(),
}).passthrough();
const change = z.object({
  field: z.string(),
  value: z.object({
    metadata: z.object({ phone_number_id: z.string() }).passthrough().optional(),
    messages: z.array(z.unknown()).max(1000).optional(),
    statuses: z.array(z.unknown()).max(1000).optional(),
  }).passthrough(),
}).passthrough();
const envelope = z.object({
  object: z.literal('whatsapp_business_account'),
  entry: z.array(z.object({ changes: z.array(change).max(1000) }).passthrough()).max(1000),
}).passthrough();
const silentTypes = new Set(['reaction', 'system', 'request_welcome', 'ephemeral', 'revoke', 'edit']);

export interface WhatsAppCloudBatch {
  events: ChannelEvent[];
  /** Delivery status callbacks (sent, delivered, read, failed): counted, never processed. */
  statuses: number;
  /** Messages for another number, from groups, malformed or silent (reactions, system notices). */
  ignored: number;
}

function inputOf(message: z.infer<typeof inboundMessage>):
  Pick<ChannelEvent, 'input' | 'sharedLocation' | 'unsupportedMessage'> | null {
  switch (message.type) {
    case 'text': {
      const body = message.text?.body ?? '';
      if (!body.trim() || length(body) > whatsappLimits.textBody) return null;
      return { input: { kind: 'text', text: body } };
    }
    case 'interactive': {
      const choice = message.interactive?.type === 'button_reply' ? message.interactive.button_reply
        : message.interactive?.type === 'list_reply' ? message.interactive.list_reply : undefined;
      if (!choice) return { input: { kind: 'text', text: '/unsupported' }, unsupportedMessage: true };
      return { input: { kind: 'decision', callbackId: message.id, data: choice.id } };
    }
    case 'location': {
      const latitude = message.location?.latitude;
      const longitude = message.location?.longitude;
      if (latitude === undefined || longitude === undefined || !Number.isFinite(latitude) || !Number.isFinite(longitude)
        || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
      return { input: { kind: 'text', text: '/location' }, sharedLocation: { latitude, longitude } };
    }
    case 'audio': {
      const audio = message.audio;
      const ogg = audio?.mime_type?.split(';')[0]?.trim().toLowerCase() === 'audio/ogg';
      if (audio && (audio.voice === true || ogg)) return { input: { kind: 'voice', fileId: audio.id, durationSeconds: 0 } };
      return { input: { kind: 'text', text: '/unsupported' }, unsupportedMessage: true };
    }
    default:
      if (silentTypes.has(message.type)) return null;
      return { input: { kind: 'text', text: '/unsupported' }, unsupportedMessage: true };
  }
}

/**
 * Turns one verified Cloud API webhook into inbox events: only the configured business number, only 1:1 chats.
 * The sender is the business-scoped user ID when present (it is in every webhook since April 2026 and survives a hidden
 * phone number), else the phone number.
 */
export function parseWhatsAppCloudWebhook(payload: unknown, route: { accountId: string; phoneNumberId: string }): WhatsAppCloudBatch {
  const batch: WhatsAppCloudBatch = { events: [], statuses: 0, ignored: 0 };
  const parsed = envelope.safeParse(payload);
  if (!parsed.success) return batch;
  for (const entry of parsed.data.entry) {
    for (const { field, value } of entry.changes) {
      batch.statuses += value.statuses?.length ?? 0;
      const messages = value.messages ?? [];
      if (field !== 'messages' || value.metadata?.phone_number_id !== route.phoneNumberId) {
        batch.ignored += messages.length;
        continue;
      }
      for (const candidate of messages) {
        const message = inboundMessage.safeParse(candidate);
        const sender = message.success ? message.data.from_user_id ?? message.data.from : undefined;
        const seconds = message.success ? Number(message.data.timestamp) : NaN;
        const content = message.success && message.data.group_id === undefined ? inputOf(message.data) : null;
        if (!message.success || !sender || !content || !Number.isSafeInteger(seconds) || seconds <= 0) {
          batch.ignored += 1;
          continue;
        }
        const forwarded = message.data.context?.forwarded === true || message.data.context?.frequently_forwarded === true;
        batch.events.push({
          provider: 'whatsapp',
          accountId: route.accountId,
          eventId: message.data.id,
          receivedAt: new Date(seconds * 1000).toISOString(),
          chatId: sender,
          senderId: sender,
          provenance: forwarded ? 'forwarded' : 'direct',
          whatsapp: {
            ...(message.data.from ? { phone: message.data.from } : {}),
            ...(message.data.from_user_id ? { userId: message.data.from_user_id } : {}),
          },
          ...content,
        });
      }
    }
  }
  return batch;
}

// ---------------------------------------------------------------------------------------------------------------------
// Buttons bound to their recipient, the service window and masking

/**
 * Reply-button and list-row ids carry the Telegram callback data plus an HMAC over (recipient identity, data), so an
 * id can only come back from the chat it was sent to and cannot be forged by a modified client.
 */
export class WhatsAppButtonBinder {
  readonly #key: Buffer;

  constructor(key: Buffer) {
    if (key.length !== 32) throw new Error('WhatsApp button binding requires a 32-byte key.');
    this.#key = Buffer.from(hkdfSync('sha256', key, '', 'brAIn whatsapp button v1', 32));
  }

  bind(identityKey: string, data: string): string {
    return `${data}~${this.#mac(identityKey, data)}`;
  }

  verify(identityKey: string, id: string): string | null {
    const at = id.lastIndexOf('~');
    if (at < 1) return null;
    const data = id.slice(0, at);
    const given = Buffer.from(id.slice(at + 1));
    const expected = Buffer.from(this.#mac(identityKey, data));
    return given.length === expected.length && timingSafeEqual(given, expected) ? data : null;
  }

  #mac(identityKey: string, data: string): string {
    return createHmac('sha256', this.#key).update(JSON.stringify([identityKey, data])).digest().subarray(0, 16).toString('base64url');
  }
}

/** True while a free-form (non-template) message may be sent: within 24 hours of the user's latest message, minus a margin. */
export function withinServiceWindow(lastInboundAt: Date | string | null | undefined, now: Date, marginMs = 5 * 60_000): boolean {
  if (!lastInboundAt) return false;
  const last = typeof lastInboundAt === 'string' ? Date.parse(lastInboundAt) : lastInboundAt.getTime();
  if (!Number.isFinite(last)) return false;
  return now.getTime() - last < serviceWindowMs - marginMs;
}

/** "+7 7•• ••• •• 12": country code, first national digit and the last two digits; the same shape for every length. */
export function maskWhatsAppAddress(address: WhatsAppAddress): string {
  if (address.phone && /^\d{7,20}$/u.test(address.phone)) {
    const digits = address.phone;
    const codeLength = Math.min(3, Math.max(1, digits.length - 10));
    const national = digits.slice(codeLength);
    return `+${digits.slice(0, codeLength)} ${national[0]}•• ••• •• ${digits.slice(-2)}`;
  }
  if (address.userId) {
    const [country] = address.userId.split('.');
    return `WhatsApp ${country ?? ''} …${address.userId.slice(-4)}`.replace('  ', ' ');
  }
  return 'WhatsApp';
}

export function whatsappLanguage(event: Pick<ChannelEvent, 'languageHint' | 'input'>): WhatsAppLanguage {
  if (event.languageHint) return event.languageHint;
  const text = event.input.kind === 'text' ? event.input.text.trim() : '';
  // Commands and bare link codes are Latin in every language: they keep the default.
  if (text.startsWith('/') || /^[0-9A-Za-z]{4}[-\s]?[0-9A-Za-z]{4}[-\s]?[0-9A-Za-z]{4}$/u.test(text)) return 'ru';
  if (/[әғқңөұүһі]/iu.test(text)) return 'kk';
  if (/[a-z]/iu.test(text) && !/[а-яё]/iu.test(text)) return 'en';
  return 'ru';
}

// ---------------------------------------------------------------------------------------------------------------------
// Outbound rendering

export type CloudMessage =
  | { kind: 'text'; text: string }
  | { kind: 'buttons'; body: string; buttons: { id: string; title: string }[] }
  | { kind: 'list'; body: string; button: string; rows: { id: string; title: string; description?: string }[] }
  | { kind: 'location-request'; body: string };

export interface CloudRenderable {
  text: string;
  buttons?: readonly { text: string; data: string }[];
  locationRequest?: { button: string };
  contactRequest?: { button: string };
}

const renderCopy: Record<WhatsAppLanguage, {
  choose: string; chooseAction: string; answerNumber: (count: number) => string; starsOnly: string; contactOnly: string;
  sendLocation: string;
}> = {
  ru: {
    choose: 'Выбрать',
    chooseAction: 'Выберите действие:',
    answerNumber: (count) => `Ответьте номером от 1 до ${count}.`,
    starsOnly: 'Оплата через Telegram Stars доступна только в Telegram-боте brAIn.',
    contactOnly: 'Номер для звонков подтверждается только в Telegram: откройте бота brAIn и отправьте /calls.',
    sendLocation: 'Отправьте геолокацию кнопкой ниже.',
  },
  kk: {
    choose: 'Таңдау',
    chooseAction: 'Әрекетті таңдаңыз:',
    answerNumber: (count) => `1-ден ${count}-ге дейінгі нөмірмен жауап беріңіз.`,
    starsOnly: 'Telegram Stars арқылы төлем тек brAIn Telegram-ботында қолжетімді.',
    contactOnly: 'Қоңырау нөмірі тек Telegram-да расталады: brAIn ботына /calls жіберіңіз.',
    sendLocation: 'Төмендегі батырмамен геолокация жіберіңіз.',
  },
  en: {
    choose: 'Choose',
    chooseAction: 'Choose an action:',
    answerNumber: (count) => `Reply with a number from 1 to ${count}.`,
    starsOnly: 'Telegram Stars payment is available only in the brAIn Telegram bot.',
    contactOnly: 'The number for calls is confirmed only in Telegram: open the brAIn bot and send /calls.',
    sendLocation: 'Share your location with the button below.',
  },
};

/** Button data that only Telegram can act on (Stars invoices). */
export function telegramOnlyButton(data: string): boolean {
  return data.startsWith('pay:');
}

/** Splits text into chunks within the limit, preferring paragraph, line and word boundaries. */
export function splitWhatsAppText(text: string, limit: number = whatsappLimits.textBody): string[] {
  const chunks: string[] = [];
  let rest = [...text];
  while (rest.length > limit) {
    const window = rest.slice(0, limit).join('');
    const floor = Math.floor(limit / 2);
    let at = window.lastIndexOf('\n\n');
    if (at < floor) at = window.lastIndexOf('\n');
    if (at < floor) at = window.lastIndexOf(' ');
    const take = at >= floor ? length(window.slice(0, at)) : limit;
    const chunk = rest.slice(0, take).join('').trimEnd();
    if (chunk) chunks.push(chunk);
    rest = rest.slice(take);
    while (rest.length && /\s/u.test(rest[0]!)) rest = rest.slice(1);
  }
  const tail = rest.join('').trimEnd();
  if (tail || !chunks.length) chunks.push(tail || text);
  return chunks;
}

function fit(title: string, limit: number): { title: string; description?: string } {
  const clean = title.replace(/\s+/gu, ' ').trim();
  if (length(clean) <= limit) return { title: clean };
  return { title: `${cut(clean, limit - 1)}…`, description: length(clean) <= whatsappLimits.rowDescription
    ? clean : `${cut(clean, whatsappLimits.rowDescription - 1)}…` };
}

/**
 * Maps a brAIn reply to Cloud API messages: up to 3 short unique options become reply buttons, up to 10 a list,
 * more a numbered text menu (`menu` lists the callback data to answer by number). Telegram-only parts degrade to a line
 * of text. `bind` turns callback data into the button id.
 */
export function renderWhatsAppCloudReply(reply: CloudRenderable, bind: (data: string) => string, language: WhatsAppLanguage = 'ru'):
  { messages: CloudMessage[]; menu: string[] | null } {
  const words = renderCopy[language];
  let text = reply.text.trim() || '…';
  const all = (reply.buttons ?? []).filter((button) => button.text.trim() && button.data);
  if (all.some((button) => telegramOnlyButton(button.data))) text = `${text}\n\n${words.starsOnly}`;
  if (reply.contactRequest) text = `${text}\n\n${words.contactOnly}`;
  const seen = new Set<string>();
  const options = all.filter((button) => !telegramOnlyButton(button.data) && !seen.has(button.data) && seen.add(button.data))
    .map((button) => ({ title: button.text.replace(/\s+/gu, ' ').trim(), id: bind(button.data), data: button.data }))
    .filter((option) => length(option.id) <= whatsappLimits.rowId);
  const messages: CloudMessage[] = [];

  if (reply.locationRequest) {
    if (length(text) <= whatsappLimits.locationBody) messages.push({ kind: 'location-request', body: text });
    else {
      messages.push(...splitWhatsAppText(text).map((chunk) => ({ kind: 'text' as const, text: chunk })));
      messages.push({ kind: 'location-request', body: words.sendLocation });
    }
    if (!options.length) return { messages, menu: null };
    text = words.chooseAction;
  }
  if (!options.length) {
    messages.push(...splitWhatsAppText(text).map((chunk) => ({ kind: 'text' as const, text: chunk })));
    return { messages, menu: null };
  }
  const titles = new Set(options.map(({ title }) => title));
  if (options.length <= whatsappLimits.buttons && titles.size === options.length
    && options.every(({ title }) => length(title) <= whatsappLimits.buttonTitle) && length(text) <= whatsappLimits.buttonBody) {
    messages.push({ kind: 'buttons', body: text, buttons: options.map(({ id, title }) => ({ id, title })) });
    return { messages, menu: null };
  }
  if (options.length <= whatsappLimits.listRows) {
    const chunks = splitWhatsAppText(text, whatsappLimits.listBody);
    messages.push(...chunks.slice(0, -1).map((chunk) => ({ kind: 'text' as const, text: chunk })));
    messages.push({ kind: 'list', body: chunks.at(-1)!, button: words.choose,
      rows: options.map(({ id, title }) => ({ id, ...fit(title, whatsappLimits.rowTitle) })) });
    return { messages, menu: null };
  }
  const numbered = `${text}\n\n${options.map(({ title }, index) => `${index + 1}. ${title}`).join('\n')}\n\n${words.answerNumber(options.length)}`;
  messages.push(...splitWhatsAppText(numbered).map((chunk) => ({ kind: 'text' as const, text: chunk })));
  return { messages, menu: options.map(({ data }) => data) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Graph API client

export class WhatsAppCloudError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: number,
    readonly retryAfterSeconds?: number,
    /** The request may have reached Meta (network failure or unverifiable receipt): never resend automatically. */
    readonly outcomeUnknown = false,
  ) {
    super(message);
    this.name = 'WhatsAppCloudError';
  }
}

/** Throughput (130429), pair rate (131056), app/account rate limits (4, 80007) and temporary unavailability (131016). */
const retryableCodes = new Set([4, 80007, 130429, 131056, 131016]);
const errorBody = z.object({ error: z.object({ code: z.number().int() }).passthrough() }).passthrough();
const sendReceipt = z.object({ messages: z.array(z.object({ id: z.string().min(1).max(512) }).passthrough()).min(1) }).passthrough();
const mediaMetadata = z.object({
  url: z.url(),
  mime_type: z.string().max(128).optional(),
  sha256: z.string().max(128).optional(),
  file_size: z.union([z.number().int().positive(), z.string().regex(/^[1-9]\d{0,9}$/u).transform(Number)]),
}).passthrough();
const maxVoiceBytes = 8 * 1024 * 1024;

export function retryableWhatsAppError(error: unknown): error is WhatsAppCloudError {
  return error instanceof WhatsAppCloudError && !error.outcomeUnknown
    && (error.status === 429 || (error.status ?? 0) >= 500 || (error.code !== undefined && retryableCodes.has(error.code)));
}

export function cloudPayload(to: WhatsAppAddress, message: CloudMessage): Record<string, unknown> {
  const target = to.phone ? { to: to.phone } : to.userId ? { recipient: to.userId } : null;
  if (!target) throw new WhatsAppCloudError('WhatsApp recipient is missing', 400);
  const base = { messaging_product: 'whatsapp', recipient_type: 'individual', ...target };
  switch (message.kind) {
    case 'text':
      if (!message.text.trim() || length(message.text) > whatsappLimits.textBody) throw new WhatsAppCloudError('Invalid WhatsApp text', 400);
      return { ...base, type: 'text', text: { body: message.text, preview_url: false } };
    case 'buttons':
      if (!message.buttons.length || message.buttons.length > whatsappLimits.buttons || length(message.body) > whatsappLimits.buttonBody
        || message.buttons.some(({ id, title }) => !title || length(title) > whatsappLimits.buttonTitle || length(id) > whatsappLimits.buttonId)) {
        throw new WhatsAppCloudError('Invalid WhatsApp reply buttons', 400);
      }
      return { ...base, type: 'interactive', interactive: { type: 'button', body: { text: message.body },
        action: { buttons: message.buttons.map(({ id, title }) => ({ type: 'reply', reply: { id, title } })) } } };
    case 'list':
      if (!message.rows.length || message.rows.length > whatsappLimits.listRows || length(message.body) > whatsappLimits.listBody
        || length(message.button) > whatsappLimits.listButton
        || message.rows.some(({ id, title, description }) => !title || length(title) > whatsappLimits.rowTitle
          || length(id) > whatsappLimits.rowId || (description !== undefined && length(description) > whatsappLimits.rowDescription))) {
        throw new WhatsAppCloudError('Invalid WhatsApp list', 400);
      }
      return { ...base, type: 'interactive', interactive: { type: 'list', body: { text: message.body },
        action: { button: message.button, sections: [{ rows: message.rows }] } } };
    case 'location-request':
      if (!message.body.trim() || length(message.body) > whatsappLimits.locationBody) throw new WhatsAppCloudError('Invalid WhatsApp location request', 400);
      return { ...base, type: 'interactive', interactive: { type: 'location_request_message', body: { text: message.body },
        action: { name: 'send_location' } } };
  }
}

function isOggOpus(bytes: Buffer): boolean {
  if (bytes.length < 28 || bytes.toString('latin1', 0, 4) !== 'OggS' || bytes[4] !== 0 || bytes[5] !== 2) return false;
  const segments = bytes.readUInt8(26);
  const packetStart = 27 + segments;
  const firstSegment = bytes.readUInt8(27);
  return segments > 0 && firstSegment >= 19 && bytes.length >= packetStart + firstSegment
    && bytes.toString('latin1', packetStart, packetStart + 8) === 'OpusHead';
}

export interface WhatsAppCloudSender {
  send(to: WhatsAppAddress, message: CloudMessage): Promise<string>;
}

export interface WhatsAppCloudClientOptions {
  request?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Total tries for one message on 429/5xx and rate-limit codes. */
  maxAttempts?: number;
  /** Local pacing below Meta's per-recipient (pair) and per-number throughput limits. */
  perRecipientPerMinute?: number;
  perSecond?: number;
}

/** Sends through POST /{phone-number-id}/messages. Retries with backoff only when Meta definitely did not accept the message. */
export class WhatsAppCloudClient implements WhatsAppCloudSender {
  readonly #graph: string;
  readonly #phoneNumberId: string;
  readonly #token: string;
  readonly #request: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  readonly #maxAttempts: number;
  readonly #perRecipient: number;
  readonly #perSecond: number;
  readonly #recent = new Map<string, number[]>();
  #global: number[] = [];

  constructor(settings: { phoneNumberId: string; accessToken: string; apiVersion: string }, options: WhatsAppCloudClientOptions = {}) {
    if (!/^[1-9]\d{4,24}$/u.test(settings.phoneNumberId) || !/^[\x21-\x7e]{20,2048}$/u.test(settings.accessToken)
      || !/^v\d{1,3}\.\d{1,2}$/u.test(settings.apiVersion)) throw new WhatsAppCloudError('Invalid WhatsApp Cloud API configuration');
    this.#graph = `https://graph.facebook.com/${settings.apiVersion}`;
    this.#phoneNumberId = settings.phoneNumberId;
    this.#token = settings.accessToken;
    this.#request = options.request ?? globalThis.fetch;
    this.#sleep = options.sleep ?? ((ms) => delay(ms));
    this.#now = options.now ?? Date.now;
    this.#maxAttempts = Math.max(1, Math.min(options.maxAttempts ?? 3, 5));
    this.#perRecipient = options.perRecipientPerMinute ?? 10;
    this.#perSecond = options.perSecond ?? 40;
  }

  async send(to: WhatsAppAddress, message: CloudMessage): Promise<string> {
    const payload = cloudPayload(to, message);
    await this.#pace(to.phone ?? to.userId!);
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.#post(payload);
      } catch (error) {
        if (!retryableWhatsAppError(error) || attempt >= this.#maxAttempts) throw error;
        const wait = Math.min(30_000, Math.max((error.retryAfterSeconds ?? 0) * 1000, 1000 * 2 ** (attempt - 1)));
        await this.#sleep(wait);
      }
    }
  }

  /** Voice note bytes: metadata from GET /{media-id}, then the authenticated download, checked for size, digest and Ogg Opus. */
  async downloadVoice(mediaId: string): Promise<{ bytes: Uint8Array; mimeType: string }> {
    if (!/^[A-Za-z0-9_-]{1,256}$/u.test(mediaId)) throw new WhatsAppCloudError('Invalid WhatsApp media reference', 400);
    const metadataUrl = `${this.#graph}/${mediaId}?phone_number_id=${this.#phoneNumberId}`;
    const metadataResponse = await this.#get(metadataUrl, 8_000);
    const metadata = mediaMetadata.safeParse(await metadataResponse.json().catch(() => null));
    if (!metadata.success) throw new WhatsAppCloudError('Invalid WhatsApp media metadata', 422);
    const media = metadata.data;
    if (media.file_size > maxVoiceBytes) throw new WhatsAppCloudError('WhatsApp voice note is larger than 8 MiB', 413);
    if (media.mime_type && media.mime_type.split(';')[0]?.trim().toLowerCase() !== 'audio/ogg') {
      throw new WhatsAppCloudError('WhatsApp voice note must be Ogg Opus audio', 415);
    }
    const url = new URL(media.url);
    if (url.protocol !== 'https:' || url.username || url.password || !(url.hostname === 'lookaside.fbsbx.com' || url.hostname.endsWith('.fbsbx.com'))) {
      throw new WhatsAppCloudError('Invalid WhatsApp media download URL', 422);
    }
    const file = await this.#get(url.href, 12_000);
    if (Number(file.headers.get('content-length')) > maxVoiceBytes) {
      await file.body?.cancel().catch(() => undefined);
      throw new WhatsAppCloudError('WhatsApp voice note is larger than 8 MiB', 413);
    }
    let bytes: Buffer;
    try {
      bytes = Buffer.from(await file.arrayBuffer());
    } catch {
      throw new WhatsAppCloudError('WhatsApp media download failed');
    }
    if (bytes.length !== media.file_size || bytes.length > maxVoiceBytes) throw new WhatsAppCloudError('WhatsApp media size does not match', 422);
    if (media.sha256) {
      const digest = createHash('sha256').update(bytes).digest();
      const accepted = [digest.toString('hex'), digest.toString('base64'), digest.toString('base64url')];
      if (!accepted.includes(media.sha256) && !accepted.includes(media.sha256.toLowerCase())) {
        throw new WhatsAppCloudError('WhatsApp media digest does not match', 422);
      }
    }
    if (!isOggOpus(bytes)) throw new WhatsAppCloudError('WhatsApp voice note must be Ogg Opus audio', 415);
    return { bytes, mimeType: 'audio/ogg' };
  }

  async #pace(recipient: string): Promise<void> {
    for (let round = 0; round < 3; round += 1) {
      const now = this.#now();
      this.#global = this.#global.filter((at) => now - at < 1000);
      const times = (this.#recent.get(recipient) ?? []).filter((at) => now - at < 60_000);
      const waitGlobal = this.#global.length >= this.#perSecond ? 1000 - (now - this.#global[0]!) : 0;
      const waitRecipient = times.length >= this.#perRecipient ? 60_000 - (now - times[0]!) : 0;
      const wait = Math.max(waitGlobal, waitRecipient);
      if (wait <= 0) {
        times.push(now);
        this.#recent.set(recipient, times);
        this.#global.push(now);
        if (this.#recent.size > 5000) for (const [id, list] of this.#recent) if (!list.some((at) => now - at < 60_000)) this.#recent.delete(id);
        return;
      }
      if (wait > 15_000) throw new WhatsAppCloudError('Local WhatsApp rate limit reached', 429, undefined, Math.ceil(wait / 1000));
      await this.#sleep(wait);
    }
    throw new WhatsAppCloudError('Local WhatsApp rate limit reached', 429, undefined, 1);
  }

  async #post(payload: Record<string, unknown>): Promise<string> {
    let response: Response;
    try {
      response = await this.#request(`${this.#graph}/${this.#phoneNumberId}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.#token}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new WhatsAppCloudError('WhatsApp Cloud API request failed', undefined, undefined, undefined, true);
    }
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) throw this.#failure(response, body);
    const receipt = sendReceipt.safeParse(body);
    if (!receipt.success) throw new WhatsAppCloudError('WhatsApp send receipt could not be verified', response.status, undefined, undefined, true);
    return receipt.data.messages[0]!.id;
  }

  async #get(url: string, timeout: number): Promise<Response> {
    let response: Response;
    try {
      response = await this.#request(url, {
        method: 'GET', headers: { authorization: `Bearer ${this.#token}` }, redirect: 'error', signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw new WhatsAppCloudError('WhatsApp Cloud API request failed');
    }
    if (!response.ok) throw this.#failure(response, await response.json().catch(() => null));
    return response;
  }

  #failure(response: Response, body: unknown): WhatsAppCloudError {
    const parsed = errorBody.safeParse(body);
    const retryAfter = Number(response.headers.get('retry-after'));
    return new WhatsAppCloudError('WhatsApp Cloud API returned an error', response.status, parsed.success ? parsed.data.error.code : undefined,
      Number.isSafeInteger(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 900) : undefined);
  }
}

/** A log-safe description of a send failure: status and Meta error code only. */
export function whatsappErrorClass(error: unknown): string {
  if (error instanceof WhatsAppCloudError) return `WhatsAppCloudError:${error.status ?? 'none'}:${error.code ?? 'none'}`;
  return error instanceof Error ? error.name : 'non-error';
}
