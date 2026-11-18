import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ChannelEvent, ChannelSender } from './channels.js';

const endpoint = 'https://api.whatsapp.com/agent/v1';
const mediaOrigin = 'https://lookaside.fbsbx.com';
const maxVoiceBytes = 8 * 1024 * 1024;
const creatorId = z.string().regex(/^user:[^\s\x00-\x1f\x7f]{1,256}$/u);
const agentId = z.string().regex(/^\d{1,20}$/u);
const messageId = z.string().min(7).max(512).startsWith('wamid.');
const mediaId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/u);
const cursor = z.string().regex(/^(?:0|[1-9]\d{0,18})$/u)
  .pipe(z.string().refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n));
const message = z.object({
  from: creatorId,
  id: messageId,
  timestamp: z.string().regex(/^\d{1,13}$/u).transform(Number).pipe(z.number().int().positive().max(8_640_000_000_000)),
  type: z.string().min(1),
  context: z.unknown().optional(),
  text: z.unknown().optional(),
  audio: z.unknown().optional(),
});
const inboundText = z.object({ body: z.string().min(1).max(8192)
  .refine((body) => body.trim().length > 0 && [...body].length <= 4096) });
const inboundVoice = z.object({
  id: mediaId,
  mime_type: z.string().toLowerCase(),
  voice: z.literal(true),
});
const mediaMetadata = z.object({
  messaging_product: z.literal('whatsapp'),
  id: mediaId,
  url: z.url(),
  mime_type: z.string().trim().toLowerCase().optional(),
  sha256: z.string().regex(/^[a-f\d]{64}$/iu).toLowerCase(),
  file_size: z.number().int().safe().positive(),
});
const updateEnvelope = z.object({
  object: z.literal('whatsapp_agent_platform'),
  next_offset: cursor,
  entry: z.tuple([z.object({ id: agentId, changes: z.tuple([z.object({
    field: z.literal('messages'),
    value: z.object({ messaging_product: z.literal('whatsapp'), messages: z.array(message).max(100), statuses: z.array(z.unknown()).max(100) }),
  })]) })]),
});
const sendReceipt = z.object({
  messaging_product: z.literal('whatsapp'),
  contacts: z.tuple([z.object({ input: creatorId, wa_id: creatorId })]),
  messages: z.tuple([z.object({ id: messageId })]),
});
const failureBody = z.object({ error: z.object({ code: z.number().int() }) });

export interface WhatsAppAgentConfig {
  accountId: string;
  creatorId: string;
  token: string;
  /** Ignore replayed messages older than this onboarding point. */
  acceptFrom?: string;
}

export interface WhatsAppAgentUpdates {
  events: ChannelEvent[];
  /** Store only after the corresponding events have been enqueued. */
  nextCursor?: string;
}

export class WhatsAppAgentError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly retryAfterSeconds?: number,
    public readonly outcomeUnknown = false,
  ) {
    super(message);
    this.name = 'WhatsAppAgentError';
  }
}

function parseUpdateJson(raw: string): unknown {
  // The API sends a signed 64-bit JSON integer. Preserve its digits before JS rounds it.
  return JSON.parse(raw, (key: string, value: unknown, context?: { source?: string }) =>
    key === 'next_offset' && typeof value === 'number' ? context?.source : value);
}

function normalize(input: z.infer<typeof message>, account: string): ChannelEvent | null {
  const base = {
    provider: 'whatsapp' as const,
    accountId: account,
    eventId: input.id,
    receivedAt: new Date(input.timestamp * 1000).toISOString(),
    chatId: input.from,
    senderId: input.from,
    // Context proves the creator quoted another message. The API does not expose a native-forward flag.
    provenance: input.context === undefined ? 'direct' as const : 'forwarded' as const,
  };
  if (input.type === 'text') {
    const text = inboundText.safeParse(input.text);
    if (!text.success) throw new WhatsAppAgentError('Invalid WhatsApp text update');
    return { ...base, input: { kind: 'text', text: text.data.body } };
  }
  if (input.type !== 'audio') return null;
  const voice = inboundVoice.safeParse(input.audio);
  if (!voice.success || voice.data.mime_type !== 'audio/ogg') return null;
  // The documented inbound media object has no duration field.
  return { ...base, input: { kind: 'voice', fileId: voice.data.id, durationSeconds: 0 } };
}

async function readMedia(response: Response, size: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) throw new WhatsAppAgentError('WhatsApp media download returned no bytes', 422);

  const bytes = new Uint8Array(size);
  let position = 0;
  let ended = false;
  try {
    if (Number(response.headers.get('content-length')) > maxVoiceBytes) {
      throw new WhatsAppAgentError('WhatsApp voice note is larger than 8 MiB', 413);
    }
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        ended = true;
        break;
      }
      if (position + value.byteLength > bytes.length) {
        throw new WhatsAppAgentError('WhatsApp media size does not match its metadata', 422);
      }
      bytes.set(value, position);
      position += value.byteLength;
    }
  } catch (error) {
    if (error instanceof WhatsAppAgentError) throw error;
    throw new WhatsAppAgentError('WhatsApp media download failed');
  } finally {
    if (!ended) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (position !== bytes.length) throw new WhatsAppAgentError('WhatsApp media size does not match its metadata', 422);
  return bytes;
}

function isOggOpus(bytes: Uint8Array): boolean {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length < 28 || buffer.toString('latin1', 0, 4) !== 'OggS' || buffer[4] !== 0 || buffer[5] !== 2) return false;
  const segments = buffer.readUInt8(26);
  const packetStart = 27 + segments;
  const firstSegment = buffer.readUInt8(27);
  return segments > 0 && firstSegment >= 19 && buffer.length >= packetStart + firstSegment
    && buffer.toString('latin1', packetStart, packetStart + 8) === 'OpusHead';
}

export class WhatsAppAgent implements ChannelSender {
  readonly #accountId: string;
  readonly #creatorId: string;
  readonly #token: string;
  readonly #acceptFrom: number;

  constructor(config: WhatsAppAgentConfig, private readonly request: typeof fetch = globalThis.fetch) {
    const acceptFrom = config.acceptFrom === undefined ? 0 : Date.parse(config.acceptFrom);
    if (!agentId.safeParse(config.accountId).success || !creatorId.safeParse(config.creatorId).success ||
        !/^[\x21-\x7e]+$/u.test(config.token) || !Number.isFinite(acceptFrom)) {
      throw new WhatsAppAgentError('Invalid WhatsApp Agent configuration');
    }
    this.#accountId = config.accountId;
    this.#creatorId = config.creatorId;
    this.#token = config.token;
    this.#acceptFrom = acceptFrom;
  }

  async poll(previousCursor?: string, signal?: AbortSignal): Promise<WhatsAppAgentUpdates> {
    if (previousCursor !== undefined && !cursor.safeParse(previousCursor).success) {
      throw new WhatsAppAgentError('Invalid WhatsApp cursor');
    }
    const url = new URL(`${endpoint}/updates`);
    url.searchParams.set('limit', '50');
    url.searchParams.set('timeout', '15');
    if (previousCursor !== undefined) url.searchParams.set('offset', previousCursor);

    const response = await this.#fetch(url, { method: 'GET' }, 20_000, signal);
    if (response.status === 204) return { events: [], nextCursor: previousCursor };
    let data: unknown;
    try {
      data = parseUpdateJson(await response.text());
    } catch {
      throw new WhatsAppAgentError('Invalid WhatsApp update response');
    }
    const batch = updateEnvelope.safeParse(data);
    if (!batch.success) throw new WhatsAppAgentError('Invalid WhatsApp update response');

    const { entry: [{ id, changes: [{ value: { messages } }] }], next_offset: nextCursor } = batch.data;
    if (id !== this.#accountId || messages.some(({ from }) => from !== this.#creatorId)) {
      throw new WhatsAppAgentError('WhatsApp update doesn’t match the configured agent and creator');
    }
    if (previousCursor !== undefined && BigInt(nextCursor) <= BigInt(previousCursor)) {
      throw new WhatsAppAgentError('WhatsApp update cursor did not advance');
    }
    const events: ChannelEvent[] = [];
    for (const incoming of messages) {
      if (incoming.timestamp * 1000 < this.#acceptFrom) continue;
      const event = normalize(incoming, this.#accountId);
      if (event) events.push(event);
    }
    return { events, nextCursor };
  }

  async sendText(chatId: string, text: string): Promise<void> {
    if (chatId !== this.#creatorId || !inboundText.safeParse({ body: text }).success) {
      throw new WhatsAppAgentError('WhatsApp text sends require the configured creator and a valid message', 400);
    }
    const response = await this.#fetch(new URL(`${endpoint}/messages`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: chatId, type: 'text', text: { body: text, preview_url: false } }),
    }, 15_000);
    const sent = sendReceipt.safeParse(await response.json().catch(() => null));
    if (!sent.success || sent.data.contacts[0].input !== chatId || sent.data.contacts[0].wa_id !== chatId) {
      throw new WhatsAppAgentError('WhatsApp send receipt could not be verified', response.status, undefined, true);
    }
  }

  async downloadVoice(fileId: string): Promise<{ bytes: Uint8Array; mimeType: string }> {
    if (!mediaId.safeParse(fileId).success) throw new WhatsAppAgentError('Invalid WhatsApp voice reference', 400);
    const response = await this.#fetch(new URL(`${endpoint}/media/${fileId}`), { method: 'GET' }, 8_000);
    const metadata = mediaMetadata.safeParse(await response.json().catch(() => null));
    if (!metadata.success || metadata.data.id !== fileId) throw new WhatsAppAgentError('Invalid WhatsApp media metadata', 422);
    const media = metadata.data;
    if (media.file_size > maxVoiceBytes) throw new WhatsAppAgentError('WhatsApp voice note is larger than 8 MiB', 413);
    if (media.mime_type !== undefined && media.mime_type.split(';')[0]?.trim() !== 'audio/ogg') {
      throw new WhatsAppAgentError('WhatsApp voice note must be Ogg Opus audio', 415);
    }

    const url = new URL(media.url);
    if (url.origin !== mediaOrigin || url.username || url.password || url.hash ||
        url.pathname !== `/agent/v1/media/${fileId}/content`) {
      throw new WhatsAppAgentError('Invalid WhatsApp media download URL', 422);
    }
    const file = await this.#fetch(url, { method: 'GET' }, 12_000);
    const bytes = await readMedia(file, media.file_size);
    if (createHash('sha256').update(bytes).digest('hex') !== media.sha256) {
      throw new WhatsAppAgentError('WhatsApp media digest does not match its metadata', 422);
    }
    if (!isOggOpus(bytes)) throw new WhatsAppAgentError('WhatsApp voice note must be Ogg Opus audio', 415);
    return { bytes, mimeType: 'audio/ogg' };
  }

  async #fetch(url: URL, init: RequestInit, timeout: number, signal?: AbortSignal): Promise<Response> {
    const writes = init.method === 'POST';
    const deadline = AbortSignal.timeout(timeout);
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${this.#token}`);
    let response: Response;
    try {
      response = await this.request(url, {
        ...init, headers, redirect: 'error', signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
    } catch {
      throw new WhatsAppAgentError('WhatsApp Agent request failed', undefined, undefined, writes);
    }
    if (!response.ok) {
      const payload = failureBody.safeParse(await response.json().catch(() => null));
      const definitelyNotSent = response.status === 503 && payload.success && payload.data.error.code === 131016;
      const delay = Number(response.headers.get('retry-after'));
      throw new WhatsAppAgentError(
        'WhatsApp Agent returned an error', response.status, Number.isSafeInteger(delay) && delay > 0 ? delay : undefined,
        writes && response.status >= 500 && !definitelyNotSent,
      );
    }
    return response;
  }
}
