import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { requireEnv } from './config.js';
import { parseWahaEvent, type WahaEngine } from './waha.js';

export const wahaTestMarker = 'brAIn WhatsApp test';
const privateChatId = /^\d{1,128}@(c\.us|lid)$/u;
const sessionStatus = z.enum(['STOPPED', 'STARTING', 'SCAN_QR_CODE', 'SCANNING', 'PASSKEY_REQUIRED',
  'PASSKEY_CONFIRMATION_REQUIRED', 'WORKING', 'FAILED']);
type SessionStatus = z.infer<typeof sessionStatus>;
const sessionResponse = z.object({ name: z.string(), status: sessionStatus });
const chatResponse = z.object({ id: z.string() });
const markerResponse = z.object({ body: z.string() });
const gowsIncomingAlias = z.object({ _data: z.object({ Info: z.object({
  Chat: z.string(), Sender: z.string(), SenderAlt: z.string(), IsFromMe: z.literal(false), IsGroup: z.literal(false),
}) }) });
const normalizedGowsId = (id: string) => id.replace(/@s\.whatsapp\.net$/u, '@c.us');

const failureMessages = {
  configuration: 'WAHA test-chat identification needs a valid endpoint, API key, session, marker, and recent ISO cutoff.',
  provider: 'WAHA test-chat identification could not read the API.',
  response: 'WAHA returned an unexpected response during test-chat identification.',
  'not-working': 'The WAHA session must be WORKING before identifying the test chat.',
  'not-found': 'No direct incoming test marker was found in the recent private chats.',
  ambiguous: 'More than one private chat contains the test marker. Use a unique test marker.',
} as const;

export class WahaIdentifyError extends Error {
  constructor(readonly reason: keyof typeof failureMessages, readonly status?: number,
    readonly sessionStatus?: SessionStatus) {
    super(failureMessages[reason]);
    this.name = 'WahaIdentifyError';
  }
}

interface IdentifyOptions {
  baseUrl: string;
  apiKey: string;
  session: string;
  acceptFrom: string;
  marker?: string;
  engine?: WahaEngine;
}

export async function identifyWahaChat(
  { baseUrl, apiKey, session, acceptFrom, marker = wahaTestMarker, engine = 'WEBJS' }: IdentifyOptions,
  request: typeof fetch = globalThis.fetch,
  now: () => number = Date.now,
): Promise<string> {
  let base: URL;
  try { base = new URL(baseUrl); } catch { throw new WahaIdentifyError('configuration'); }
  const cutoff = Date.parse(acceptFrom);
  const checkedAt = now();
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash
    || !apiKey.trim() || /[\r\n]/u.test(apiKey) || !/^[\w-]{1,64}$/u.test(session)
    || !marker.trim() || marker.length > 180 || marker !== marker.trim()
    || (engine !== 'WEBJS' && engine !== 'GOWS')
    || !z.iso.datetime({ offset: true }).safeParse(acceptFrom).success || !(cutoff <= checkedAt)) {
    throw new WahaIdentifyError('configuration');
  }

  const get = async (path: string, parameters?: Record<string, string>): Promise<unknown> => {
    const url = new URL(base);
    url.pathname = `${base.pathname.replace(/\/+$/u, '')}/api/${path}`;
    for (const [key, value] of Object.entries(parameters ?? {})) url.searchParams.set(key, value);
    let response: Response;
    try {
      response = await request(url, { method: 'GET', headers: { 'X-Api-Key': apiKey },
        redirect: 'error', signal: AbortSignal.timeout(8000) });
    } catch { throw new WahaIdentifyError('provider'); }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new WahaIdentifyError('provider', response.status);
    }
    try { return await response.json(); } catch { throw new WahaIdentifyError('response'); }
  };

  const ready = sessionResponse.safeParse(await get(`sessions/${encodeURIComponent(session)}`));
  if (!ready.success || ready.data.name !== session) throw new WahaIdentifyError('response');
  if (ready.data.status !== 'WORKING') throw new WahaIdentifyError('not-working', undefined, ready.data.status);
  const listed = await get(`${encodeURIComponent(session)}/chats`, {
    limit: '10', offset: '0', sortBy: 'conversationTimestamp', sortOrder: 'desc',
  });
  if (!Array.isArray(listed)) throw new WahaIdentifyError('response');
  const candidates = new Set(listed.slice(0, 10).flatMap((chat) => {
    const parsed = chatResponse.safeParse(chat);
    return parsed.success && privateChatId.test(parsed.data.id) ? [parsed.data.id] : [];
  }));
  const matches = new Set<string>();
  for (const chatId of candidates) {
    const messages = await get(`${encodeURIComponent(session)}/chats/${encodeURIComponent(chatId)}/messages`, {
      limit: '5', downloadMedia: 'false', 'filter.fromMe': 'false', 'filter.timestamp.gte': String(Math.ceil(cutoff / 1000)),
    });
    if (!Array.isArray(messages)) throw new WahaIdentifyError('response');
    for (const payload of messages.slice(0, 5)) {
      const body = markerResponse.safeParse(payload);
      if (!body.success || body.data.body !== marker) continue;
      const event = parseWahaEvent({ event: 'message', session, payload }, session, engine);
      const sentAt = event ? Date.parse(event.receivedAt) : NaN;
      let sameChat = event?.chatId === chatId;
      if (!sameChat && event && engine === 'GOWS') {
        const alias = gowsIncomingAlias.safeParse(payload);
        const info = alias.success ? alias.data._data.Info : undefined;
        sameChat = Boolean(info && normalizedGowsId(info.Chat) === event.chatId
          && normalizedGowsId(info.Sender) === event.chatId && privateChatId.test(event.chatId)
          && normalizedGowsId(info.SenderAlt) === chatId && privateChatId.test(chatId)
          && event.chatId.endsWith('@lid') !== chatId.endsWith('@lid'));
      }
      if (event?.provenance === 'direct' && event.input.kind === 'text' && event.input.text === marker
        && sameChat && event.senderId === event.chatId && sentAt >= cutoff && sentAt <= checkedAt + 120_000) {
        matches.add(event.chatId);
      }
    }
    if (matches.size > 1) throw new WahaIdentifyError('ambiguous');
  }
  const [chatId] = matches;
  if (!chatId) throw new WahaIdentifyError('not-found');
  return chatId;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const { values } = parseArgs({ options: { 'accept-from': { type: 'string' }, marker: { type: 'string' } } });
    const engine = z.enum(['WEBJS', 'GOWS']).parse(process.env.WAHA_ENGINE?.trim() || 'WEBJS');
    const chatId = await identifyWahaChat({
      baseUrl: requireEnv('WAHA_BASE_URL'), apiKey: requireEnv('WAHA_API_KEY'),
      session: process.env.WAHA_SESSION?.trim() || 'default', engine,
      acceptFrom: values['accept-from'] ?? new Date(Date.now() - 15 * 60_000).toISOString(), marker: values.marker,
    });
    console.log('WAHA_SESSION_STATUS=WORKING');
    console.log(`WAHA_TEST_CHAT_ID=${chatId}`);
  } catch (error) {
    const known = error instanceof WahaIdentifyError ? error : new WahaIdentifyError('configuration');
    console.error(known.message);
    if (known.sessionStatus) console.error(`WAHA_SESSION_STATUS=${known.sessionStatus}`);
    if (known.status) console.error(`WAHA_HTTP_STATUS=${known.status}`);
    process.exitCode = 1;
  }
}
