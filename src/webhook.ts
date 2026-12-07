import Fastify from 'fastify';
import type { ChannelEvent } from './channels.js';
import { googleConfirmationPattern, type GoogleConnectionCompletion } from './google-oauth.js';
import { notionConfirmationPattern, type NotionConnectionCompletion } from './notion-oauth.js';
import { parseTelegramUpdate, validTelegramSecret } from './telegram.js';

interface TelegramWebhookOptions {
  accountId: string;
  secret?: string;
  botId?: string;
  enqueue: (event: ChannelEvent) => Promise<void>;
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

  if (secret) app.post('/webhooks/telegram', {
    onRequest: async (request, reply) => {
      if (!validTelegramSecret(request.headers['x-telegram-bot-api-secret-token'], secret)) {
        return reply.code(401).send();
      }
    },
  }, async (request, reply) => {
    const event = parseTelegramUpdate(request.body, options.accountId, options.botId);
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
