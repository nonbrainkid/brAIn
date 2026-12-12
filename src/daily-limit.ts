import { agentMessages } from './agent-messages.js';
import type { ChannelEvent } from './channels.js';
import type { UsageLedger } from './usage-ledger.js';

type Language = 'en' | 'ru' | 'kk';
const languages: readonly Language[] = ['en', 'ru', 'kk'];

/**
 * A model call refused by the daily cap ends in the generic "too many requests" reply. That reply becomes the daily-limit notice,
 * sent at most once per 10 minutes per user and otherwise dropped (null). Any other reply stays, for example a note saved as typed
 * or a local note lookup, because those did not need the model.
 */
export async function applyDailyLimit<Reply extends { text: string }>(reply: Reply, options: {
  ledger: Pick<UsageLedger, 'claimDailyNotice'>;
  event: Pick<ChannelEvent, 'provider' | 'accountId' | 'senderId'>;
  limit: number;
  language: () => Promise<Language>;
  beforeNotice?: () => Promise<void>;
}): Promise<Reply | { text: string } | null> {
  if (!languages.some((language) => reply.text === agentMessages(language).rateLimited)) return reply;
  await options.beforeNotice?.();
  if (!await options.ledger.claimDailyNotice(options.event)) {
    console.log('Daily model limit reached');
    return null;
  }
  return { text: agentMessages(await options.language()).dailyLimit(options.limit) };
}
