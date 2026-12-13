import type { Pool } from 'pg';
import { GeminiPlanner } from './gemini.js';
import { GroupDigestService } from './group-digest.js';
import { GroupDigestStore } from './group-digest-store.js';
import type { GroupSummarizer } from './group-digest-summary.js';
import type { SubscriptionAccess } from './subscriptions.js';
import { telegramBotId, type TelegramBot } from './telegram.js';

/** Builds the summarizer from the same Gemini settings the worker uses, including its fallback model. */
export function configuredGroupSummarizer(env: NodeJS.ProcessEnv = process.env): GroupSummarizer | undefined {
  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) return undefined;
  return new GeminiPlanner(apiKey, env.GEMINI_MODEL?.trim() || undefined, fetch, env.GEMINI_FALLBACK_MODEL?.trim() || undefined);
}

export function configuredGroupDigest(options: { pool: Pool; key: Buffer; token: string; accountId: string; bot: TelegramBot;
  subscriptions: SubscriptionAccess; summarizer?: GroupSummarizer }): { service: GroupDigestService; store: GroupDigestStore } {
  const store = new GroupDigestStore(options.pool, options.key, options.accountId);
  let username: string | undefined;
  const service = new GroupDigestService({
    store, botId: telegramBotId(options.token),
    botUsername: async () => username ??= await options.bot.botUsername(),
    isPilot: (senderId) => options.subscriptions.isActive({ provider: 'telegram', accountId: options.accountId, senderId }),
    send: (chatId, text, replyTo) => options.bot.sendGroupText(chatId, text, replyTo),
    ...(options.summarizer ? { summarizer: options.summarizer } : {}),
    log: (message) => console.error(message),
  });
  return { service, store };
}
