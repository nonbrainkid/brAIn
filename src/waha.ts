import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { ChannelEvent, ChannelSender } from './channels.js';
import { downloadWahaVoice, wahaVoiceIntegritySchema, wahaVoiceReference } from './waha-media.js';

export { WahaMediaError } from './waha-media.js';

const directChatId = /^\d{1,128}@(c\.us|lid)$/;
export type WahaEngine = 'WEBJS' | 'GOWS';
const webjsData = z.object({
  type: z.enum(['chat', 'ptt', 'audio']).optional(),
  duration: z.union([z.number(), z.string().regex(/^\d+(?:\.\d+)?$/u).transform(Number)])
    .pipe(z.number().finite().min(0).max(600)).optional(),
  isForwarded: z.boolean().optional(), hasQuotedMsg: z.boolean().nullish(),
  quotedStanzaID: z.unknown().optional(), quotedStanzaId: z.unknown().optional(),
  quotedParticipant: z.unknown().optional(), quotedMsg: z.unknown().optional(),
  forwardingScore: z.number().nonnegative().optional(),
}).nullish();
const gowsContext = z.strictObject({
  isForwarded: z.boolean().optional(), forwardingScore: z.number().int().nonnegative().optional(),
  quotedMessage: z.unknown().optional(), stanzaID: z.string().optional(), participant: z.string().optional(),
  remoteJID: z.string().optional(), mentionedJID: z.array(z.string()).optional(),
  expiration: z.number().int().nonnegative().optional(), ephemeralSettingTimestamp: z.union([z.number(), z.string()]).optional(),
  ephemeralSharedSecret: z.string().optional(), disappearingMode: z.unknown().optional(),
  mediaDomainInfo: z.strictObject({
    mediaKeyDomain: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
    e2EeMediaKey: z.string().regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u).optional(),
  }).optional(),
});
const gowsData = z.object({
  Info: z.object({ ID: z.string().min(1).max(512), Chat: z.string(), IsFromMe: z.literal(false), IsGroup: z.literal(false), Timestamp: z.string() }),
  Message: z.strictObject({
    conversation: z.string().optional(),
    extendedTextMessage: z.object({ text: z.string(), contextInfo: z.unknown().optional() }).optional(),
    audioMessage: z.object({ seconds: z.number().int().min(0).max(600), mimetype: z.string(), contextInfo: z.unknown().optional(),
      fileLength: z.number().int().positive().max(8 * 1024 * 1024).optional(), fileSHA256: z.string().optional() }).optional(),
    messageContextInfo: z.unknown().optional(),
  }).refine((content) => [content.conversation, content.extendedTextMessage, content.audioMessage]
    .filter((value) => value !== undefined).length === 1),
  IsEdit: z.boolean().optional(), IsBotInvoke: z.boolean().optional(),
});
const message = z.object({
  event: z.literal('message'),
  session: z.string().min(1),
  payload: z.object({
    id: z.string().min(1).max(512),
    timestamp: z.number().positive().max(8_640_000_000_000),
    from: z.string().regex(directChatId),
    fromMe: z.literal(false),
    hasMedia: z.boolean(),
    body: z.string().nullish(),
    media: z.unknown().optional(),
    isForwarded: z.boolean().optional(),
    hasQuotedMsg: z.boolean().nullish(),
    replyTo: z.unknown().optional(),
    _data: z.unknown().optional(),
  }),
});

const voiceMedia = z.object({
  url: z.url().max(2048),
  mimetype: z.string(),
  error: z.null().optional(),
});

export function parseWahaEvent(input: unknown, session: string, engine: WahaEngine = 'WEBJS'): ChannelEvent | null {
  const parsed = message.safeParse(input);
  if (!parsed.success || parsed.data.session !== session || (engine !== 'WEBJS' && engine !== 'GOWS')) return null;

  const payload = parsed.data.payload;
  let direct = false;
  let normalizedInput: ChannelEvent['input'];
  if (engine === 'GOWS') {
    const source = gowsData.safeParse(payload._data);
    const raw = source.success ? source.data : undefined;
    const content = raw?.Message;
    const audio = content?.audioMessage;
    const context = gowsContext.safeParse((audio ?? content?.extendedTextMessage)?.contextInfo ?? {});
    const text = content?.conversation ?? content?.extendedTextMessage?.text;
    const consistent = raw && raw.Info.Chat.replace(/@s\.whatsapp\.net$/u, '@c.us') === payload.from
      && payload.id === `false_${payload.from}_${raw.Info.ID}`
      && Math.floor(Date.parse(raw.Info.Timestamp) / 1000) === Math.floor(payload.timestamp)
      && !raw.IsEdit && !raw.IsBotInvoke;
    // GOWS retains the Go protobuf: omitted context flags default to false/zero only in this verified shape.
    direct = Boolean(consistent && context.success && context.data.isForwarded !== true
      && (context.data.forwardingScore ?? 0) === 0 && context.data.quotedMessage == null
      && !context.data.stanzaID && !context.data.participant && !context.data.remoteJID
      && payload.isForwarded !== true && payload.replyTo == null && payload.hasQuotedMsg !== true);
    if (payload.hasMedia) {
      const media = voiceMedia.safeParse(payload.media);
      if (!audio || !media.success || audio.mimetype.split(';')[0]?.trim().toLowerCase() !== 'audio/ogg'
        || media.data.mimetype.split(';')[0]?.trim().toLowerCase() !== 'audio/ogg') return null;
      const hasIntegrity = audio.fileLength !== undefined || audio.fileSHA256 !== undefined;
      const integrity = wahaVoiceIntegritySchema.safeParse({ byteLength: audio.fileLength, sha256: audio.fileSHA256 });
      if (hasIntegrity && !integrity.success) return null;
      normalizedInput = { kind: 'voice', fileId: wahaVoiceReference(session, media.data.url,
        integrity.success ? integrity.data : undefined), durationSeconds: audio.seconds };
    } else {
      if (!payload.body?.trim()) return null;
      direct = direct && text === payload.body;
      normalizedInput = { kind: 'text', text: payload.body.trim() };
    }
  } else {
    const source = webjsData.safeParse(payload._data);
    if (!source.success) return null;
    const raw = source.data;
    const isForwarded = payload.isForwarded ?? raw?.isForwarded;
    const isQuoted = payload.replyTo != null || payload.hasQuotedMsg === true || raw?.hasQuotedMsg === true
      || raw?.quotedStanzaID != null || raw?.quotedStanzaId != null || raw?.quotedParticipant != null || raw?.quotedMsg != null;
    direct = isForwarded === false && raw?.isForwarded !== true && (raw?.forwardingScore ?? 0) === 0 && !isQuoted;
    if (payload.hasMedia) {
      const media = voiceMedia.safeParse(payload.media);
      if (!raw || !['ptt', 'audio'].includes(raw.type ?? '') || raw.duration === undefined || !media.success
        || media.data.mimetype.split(';')[0]?.trim().toLowerCase() !== 'audio/ogg') return null;
      normalizedInput = { kind: 'voice', fileId: wahaVoiceReference(session, media.data.url), durationSeconds: raw.duration };
    } else {
      if ((raw?.type && raw.type !== 'chat') || !payload.body?.trim()) return null;
      normalizedInput = { kind: 'text', text: payload.body.trim() };
    }
  }

  return {
    provider: 'whatsapp',
    accountId: session,
    eventId: payload.id,
    receivedAt: new Date(payload.timestamp * 1000).toISOString(),
    chatId: payload.from,
    senderId: payload.from,
    provenance: direct ? 'direct' : 'forwarded',
    input: normalizedInput,
  };
}

export function validWahaSignature(rawBody: Buffer, actual: unknown, key: string): boolean {
  if (!key || typeof actual !== 'string' || !/^[0-9a-f]{128}$/i.test(actual)) return false;

  const expected = createHmac('sha512', key).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(actual, 'hex'));
}

const sentMessage = z.object({
  id: z.union([
    z.string().min(1),
    z.object({ _serialized: z.string().min(1) }),
  ]),
});

export class WahaSender implements ChannelSender {
  private readonly endpoint: URL;
  private readonly baseUrl: URL;

  constructor(
    baseUrl: string,
    private readonly apiKey: string,
    private readonly session: string,
    private readonly request: typeof fetch = globalThis.fetch,
  ) {
    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      throw new Error('Invalid WAHA endpoint.');
    }

    if ((url.protocol !== 'http:' && url.protocol !== 'https:') ||
        url.username || url.password || url.search || url.hash || !apiKey.trim() || !session.trim()) {
      throw new Error('Invalid WAHA sender configuration.');
    }

    this.baseUrl = new URL(url);
    url.pathname = `${url.pathname.replace(/\/$/, '')}/api/sendText`;
    this.endpoint = url;
  }

  downloadVoice(reference: string): Promise<{ bytes: Uint8Array; mimeType: 'audio/ogg' }> {
    return downloadWahaVoice(reference, this.baseUrl, this.session, this.apiKey, this.request);
  }

  async sendText(chatId: string, text: string): Promise<void> {
    if (!directChatId.test(chatId) || !text.trim()) {
      throw new Error('WAHA text sends require a direct chat and a non-empty message.');
    }

    let response: Response;
    try {
      response = await this.request(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': this.apiKey,
        },
        body: JSON.stringify({ session: this.session, chatId, text, linkPreview: false }),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new Error('WAHA text send outcome is unknown.');
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`WAHA text send failed (HTTP ${response.status}).`);
    }

    const body: unknown = await response.json().catch(() => null);
    if (!sentMessage.safeParse(body).success) {
      throw new Error('WAHA text send returned no message ID.');
    }
  }
}
