import type { Pool } from 'pg';
import { telegramActiveUsers, telegramStarsSettings } from './config.js';
import { StarPayments } from './stars.js';
import { StarsUpdateHandler } from './stars-updates.js';
import { SubscriptionAccess } from './subscriptions.js';
import { TelegramBot } from './telegram.js';

/** https://<PUBLIC_ORIGIN>/terms (served from public/legal/terms.html), or null when no public origin is set. */
export function publicTermsUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    const origin = new URL(env.PUBLIC_ORIGIN?.trim() ?? '');
    return origin.protocol === 'https:' && !origin.username && !origin.password ? new URL('/terms', origin).toString() : null;
  } catch {
    return null;
  }
}

/** Payment store for the configured bot account, or null while Stars payments are off. */
export function configuredStarPayments(pool: Pool, key: Buffer, accountId: string,
  subscriptions?: SubscriptionAccess): StarPayments | null {
  const settings = telegramStarsSettings();
  if (!settings.enabled) return null;
  const active = telegramActiveUsers();
  return new StarPayments(pool, key, subscriptions ?? new SubscriptionAccess(pool, key, (identity) => active.has(identity.senderId)),
    { accountId, price: settings.price, periodDays: settings.periodDays });
}

/** Ingestion-side handler for pre_checkout_query and successful_payment, or undefined while Stars payments are off. */
export function configuredStarsUpdates(pool: Pool, key: Buffer, accountId: string, token: string): StarsUpdateHandler | undefined {
  const payments = configuredStarPayments(pool, key, accountId);
  return payments ? new StarsUpdateHandler(payments, new TelegramBot(token)) : undefined;
}
