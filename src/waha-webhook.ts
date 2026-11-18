import Fastify from 'fastify';
import type { ChannelEvent } from './channels.js';
import { parseWahaEvent, validWahaSignature, type WahaEngine } from './waha.js';

interface WahaWebhookOptions {
  session: string;
  engine?: WahaEngine;
  accountId: string;
  senderId: string;
  secret: string;
  acceptedAt: number;
  enqueue: (event: ChannelEvent) => Promise<void>;
}

export function makeWahaWebhook(options: WahaWebhookOptions) {
  const { session, accountId, senderId, secret, acceptedAt, enqueue } = options;
  const app = Fastify({ bodyLimit: 64 * 1024 });
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, rawBody, done) => done(null, rawBody));
  const utf8 = new TextDecoder('utf-8', { fatal: true });

  app.get('/healthz', async () => ({ ok: true }));
  app.post('/webhooks/waha', async (request, reply) => {
    const rawBody = request.body;
    if (!Buffer.isBuffer(rawBody) || !validWahaSignature(rawBody, request.headers['x-webhook-hmac'], secret)) {
      return reply.code(401).send();
    }

    let body: unknown;
    try {
      body = JSON.parse(utf8.decode(rawBody));
    } catch {
      return reply.code(204).send();
    }

    const event = parseWahaEvent(body, session, options.engine);
    const now = Date.now();
    const sentAt = event ? Date.parse(event.receivedAt) : NaN;
    // Inbox deduplication expires, so an old signed request must not become a new command.
    if (!event || event.chatId !== senderId || event.senderId !== senderId
      || !(sentAt >= Math.max(acceptedAt, now - 15 * 60_000) && sentAt <= now + 2 * 60_000)) {
      return reply.code(204).send();
    }

    try {
      await enqueue({ ...event, accountId });
    } catch {
      console.error('WAHA inbox temporarily unavailable.');
      return reply.code(503).send();
    }
    return reply.code(204).send();
  });
  return app;
}
