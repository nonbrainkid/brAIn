import Fastify from 'fastify';
import type { ChannelEvent } from './channels.js';
import { googleConfirmationPattern, type GoogleConnectionCompletion } from './google-oauth.js';
import { notionConfirmationPattern, type NotionConnectionCompletion } from './notion-oauth.js';
import { parseTelegramUpdate, validTelegramSecret } from './telegram.js';
import { parseWhatsAppCloudWebhook, verifyWhatsAppSignature, whatsappVerificationChallenge } from './whatsapp-cloud.js';
import { registerVoiceRoutes, type VoiceWebhookOptions } from './voice-webhooks.js';
import { registerBrainWebApp, type BrainWebAppOptions } from './brain-webapp.js';

/** Meta batches up to 1000 updates; webhook payloads can be up to 3 MB. */
const whatsappBodyLimit = 3 * 1024 * 1024;

interface TelegramWebhookOptions {
  accountId: string;
  secret?: string;
  botId?: string;
  /** Verifies the marks of command prompts (the inbox key). */
  promptKey?: Buffer;
  enqueue: (event: ChannelEvent) => Promise<void>;
  /** Separate group-chat pipeline. Returns true when it consumed the update; the agent queue never sees it. */
  group?: (update: unknown) => Promise<boolean>;
  /** Consumes payment updates before they reach the inbox. A throw answers 503 so Telegram redelivers. */
  payments?: { handle(update: unknown): Promise<boolean> };
  /** Answers emergency messages itself (EMERGENCY_HELP_ENABLED). Never throws; false continues to the inbox. */
  emergency?: { handle(update: unknown): Promise<boolean> };
  notion?: {
    complete(state: string, code: string): Promise<NotionConnectionCompletion>;
    notify?(confirmation: NotionConnectionCompletion): Promise<void>;
    cancel(state: string): Promise<void>;
  };
  google?: {
    complete(state: string, code: string): Promise<GoogleConnectionCompletion>;
    notify?(confirmation: GoogleConnectionCompletion): Promise<void>;
    cancel(state: string): Promise<void>;
  };
  /** Official WhatsApp Business Cloud API webhook (WHATSAPP_CLOUD_ENABLED). Absent: the route does not exist (404). */
  whatsappCloud?: { accountId: string; phoneNumberId: string; appSecret: string; verifyToken: string };
  /** Twilio voice agent webhooks (VOICE_LIVE_ENABLED, VOICE_THIRD_PARTY_CALLS_ENABLED, VOICE_SCREENING_ENABLED). Absent: no /voice route (404). */
  voice?: VoiceWebhookOptions;
  /** The brain map Mini App (BRAIN_VIEW_ENABLED and BRAIN_WEBAPP_ENABLED). Absent: no /app/brain route (404). */
  brainWebApp?: BrainWebAppOptions;
}

export function makeHttp(options: TelegramWebhookOptions) {
  const app = Fastify({ bodyLimit: 64 * 1024 });
  app.get('/healthz', async () => ({ ok: true }));

  const { secret, notion, google } = options;
  if (notion) app.get('/oauth/notion/callback', async (request, reply) => {
    reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer')
      .header('content-security-policy', "default-src 'none'; frame-ancestors 'none'")
      .header('x-content-type-options', 'nosniff').type('text/plain; charset=utf-8');
    const query = request.query;
    const state = query && typeof query === 'object' ? Reflect.get(query, 'state') as unknown : undefined;
    const code = query && typeof query === 'object' ? Reflect.get(query, 'code') as unknown : undefined;
    const error = query && typeof query === 'object' ? Reflect.get(query, 'error') as unknown : undefined;
    try {
      if (typeof state !== 'string' || state.length > 128) throw new Error('Invalid OAuth state');
      if (typeof error === 'string') {
        await notion.cancel(state);
        return reply.code(400).send('Authorization was cancelled. Return to Telegram and send /connect to try again.');
      }
      if (typeof code !== 'string' || !code || code.length > 2048) throw new Error('Invalid OAuth code');
      const confirmation = await notion.complete(state, code);
      if (confirmation.identity.accountId !== options.accountId || !/^[1-9]\d{0,19}$/u.test(confirmation.identity.senderId)
        || !notionConfirmationPattern.test(confirmation.confirmationCode)) throw new Error('Invalid confirmation destination');
      // Authorization is already saved. A delivery failure must leave the manual fallback usable.
      if (confirmation.kind === 'fresh') {
        try { await notion.notify?.(confirmation); } catch { /* The pending confirmation remains recoverable. */ }
      }
      return reply.send(`Notion authorization is ready. Return to the brAIn bot in Telegram and tap “Подтвердить Notion”.\nIf the button did not arrive, send /connect in Telegram to show it again, or send this fallback command within the original 10-minute confirmation window:\n\n/connect ${confirmation.confirmationCode}`);
    } catch {
      return reply.code(400).send('Could not connect Notion. Return to the brAIn bot and send /connect for a new link.');
    }
  });

  if (google) app.get('/oauth/google/callback', async (request, reply) => {
    reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer')
      .header('content-security-policy', "default-src 'none'; frame-ancestors 'none'")
      .header('x-content-type-options', 'nosniff').type('text/plain; charset=utf-8');
    const { state, code, error } = request.query as Record<string, unknown>;
    try {
      if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(state)) throw new Error('Invalid OAuth state');
      if (typeof error === 'string') {
        await google.cancel(state);
        return reply.code(400).send('Подключение Google отменено. Для новой ссылки отправь /google в том же чате.');
      }
      if (typeof code !== 'string' || !code || code.length > 2048) throw new Error('Invalid OAuth code');
      const confirmation = await google.complete(state, code);
      if (!googleConfirmationPattern.test(confirmation.confirmationCode)) throw new Error('Invalid confirmation');
      if (confirmation.identity.provider !== 'whatsapp') {
        if (confirmation.identity.accountId !== options.accountId || !/^[1-9]\d{0,19}$/u.test(confirmation.identity.senderId)) {
          throw new Error('Invalid confirmation destination');
        }
        if (confirmation.kind === 'fresh') {
          try { await google.notify?.(confirmation); } catch { /* The manual confirmation remains usable. */ }
        }
      }
      return reply.send(`Вернись в исходный личный чат с brAIn и подтверди подключение в течение 10 минут.\n\n/google ${confirmation.confirmationCode}`);
    } catch {
      return reply.code(400).send('Не удалось подключить Google. В том же чате отправь /google для новой ссылки.');
    }
  });

  const cloud = options.whatsappCloud;
  if (cloud) app.register(async (scope) => {
    // The signature covers the exact bytes Meta sent, so this scope keeps the raw body and parses JSON only after the check.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: whatsappBodyLimit }, (_request, body, done) => done(null, body));
    scope.get('/webhooks/whatsapp', async (request, reply) => {
      reply.header('cache-control', 'no-store').type('text/plain; charset=utf-8');
      const challenge = whatsappVerificationChallenge(request.query, cloud.verifyToken);
      return challenge === null ? reply.code(403).send() : reply.code(200).send(challenge);
    });
    scope.post('/webhooks/whatsapp', { bodyLimit: whatsappBodyLimit }, async (request, reply) => {
      const raw = request.body;
      if (!Buffer.isBuffer(raw) || !verifyWhatsAppSignature(raw, request.headers['x-hub-signature-256'], cloud.appSecret)) {
        return reply.code(401).send();
      }
      let payload: unknown;
      try {
        payload = JSON.parse(raw.toString('utf8'));
      } catch {
        return reply.code(400).send();
      }
      const batch = parseWhatsAppCloudWebhook(payload, { accountId: cloud.accountId, phoneNumberId: cloud.phoneNumberId });
      if (batch.statuses || batch.ignored) console.log(`WhatsApp webhook: ${batch.statuses} status update(s), ${batch.ignored} ignored message(s)`);
      try {
        // Duplicates (Meta retries for up to 7 days) are dropped by the inbox's unique message id.
        for (const event of batch.events) await options.enqueue(event);
      } catch {
        console.error('WhatsApp inbox temporarily unavailable');
        return reply.code(503).send();
      }
      return reply.code(200).send();
    });
  });

  if (options.voice) registerVoiceRoutes(app, options.voice);
  if (options.brainWebApp) registerBrainWebApp(app, options.brainWebApp);

  if (secret) app.post('/webhooks/telegram', {
    onRequest: async (request, reply) => {
      if (!validTelegramSecret(request.headers['x-telegram-bot-api-secret-token'], secret)) {
        return reply.code(401).send();
      }
    },
  }, async (request, reply) => {
    if (options.group) {
      try {
        if (await options.group(request.body)) return reply.code(204).send();
      } catch {
        console.error('Group digest update could not be processed');
        return reply.code(204).send();
      }
    }
    if (options.emergency && await options.emergency.handle(request.body)) return reply.code(204).send();
    if (options.payments) {
      try {
        if (await options.payments.handle(request.body)) return reply.code(204).send();
      } catch {
        console.error('Telegram payment temporarily unavailable');
        return reply.code(503).send();
      }
    }
    const event = parseTelegramUpdate(request.body, options.accountId, options.botId, options.promptKey);
    if (event) {
      try {
        await options.enqueue(event);
      } catch {
        console.error('Telegram inbox temporarily unavailable');
        return reply.code(503).send();
      }
    }
    return reply.code(204).send();
  });

  return app;
}
