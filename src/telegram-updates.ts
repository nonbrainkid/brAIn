import { z } from 'zod';
import type { ChannelEvent } from './channels.js';
import { telegramAllowedUpdates } from './config.js';
import { parseTelegramUpdate, TelegramBotApiError, telegramBotId } from './telegram.js';

const telegramResult = z.object({
  ok: z.boolean(),
  result: z.array(z.object({ update_id: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 1) }).passthrough()).optional(),
  error_code: z.number().int().min(100).max(599).optional(),
  parameters: z.object({ retry_after: z.number().int().nonnegative().optional() }).optional(),
});

export type TelegramPollFailure = 'timeout' | 'aborted' | 'transport' | 'body' | 'response' | 'http';

export class TelegramPollError extends TelegramBotApiError {
  constructor(public readonly reason: TelegramPollFailure, status?: number, retryAfterSeconds?: number) {
    super(`Telegram poll failed (${reason})`, status, retryAfterSeconds);
    this.name = 'TelegramPollError';
  }
}

export async function pollTelegramBatch(options: {
  token: string;
  account: string;
  offset?: number;
  signal?: AbortSignal;
  enqueue(event: ChannelEvent): Promise<void>;
  /** Separate pipeline for group chats. Returns true when it consumed the update. Never feeds the agent queue. */
  group?(update: unknown): Promise<boolean>;
  /** Consumes payment updates (pre_checkout_query, successful_payment) before they reach the inbox. */
  payments?: { handle(update: unknown): Promise<boolean> };
  /** Answers emergency messages and shared locations itself (EMERGENCY_HELP_ENABLED). Never throws; false continues to the inbox. */
  emergency?: { handle(update: unknown): Promise<boolean> };
  allowedUpdates?: readonly string[];
  request?: typeof fetch;
  /** Verifies the marks of command prompts (the inbox key). */
  promptKey?: Buffer;
}): Promise<number | undefined> {
  const botId = telegramBotId(options.token);
  const token = encodeURIComponent(options.token).replace('%3A', ':');
  const timeout = AbortSignal.timeout(31_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const ioFailure = (otherwise: 'transport' | 'body', status?: number) => new TelegramPollError(
    options.signal?.aborted ? 'aborted' : timeout.aborted ? 'timeout' : otherwise, status,
  );
  let response: Response;
  try {
    response = await (options.request ?? fetch)(`https://api.telegram.org/bot${token}/getUpdates`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ offset: options.offset, timeout: 25, allowed_updates: options.allowedUpdates ?? telegramAllowedUpdates() }),
      redirect: 'error', signal,
    });
  } catch {
    throw ioFailure('transport');
  }

  let body: string;
  try {
    body = await response.text();
  } catch {
    throw ioFailure('body', response.status);
  }
  let data: unknown;
  try {
    data = JSON.parse(body) as unknown;
  } catch {
    // HTTP errors may carry a non-JSON proxy response. Never include that body in diagnostics.
  }
  const parsed = telegramResult.safeParse(data);
  if (!response.ok || (parsed.success && !parsed.data.ok)) {
    const apiError = parsed.success ? parsed.data : undefined;
    throw new TelegramPollError('http', apiError?.error_code ?? response.status, apiError?.parameters?.retry_after);
  }
  if (!parsed.success || !parsed.data.result) throw new TelegramPollError('response', response.status);

  let next: number | undefined;
  for (const update of parsed.data.result.sort((left, right) => left.update_id - right.update_id)) {
    let grouped = false;
    if (options.group) {
      try {
        grouped = await options.group(update);
      } catch {
        // A failed group update must not hold back the private queue or replay it.
        console.error('Group digest update could not be processed');
        grouped = true;
      }
    }
    // A payment failure leaves the cursor in place, so Telegram delivers the update again.
    if (!grouped && !(await options.emergency?.handle(update)) && !(await options.payments?.handle(update))) {
      const event = parseTelegramUpdate(update, options.account, botId, options.promptKey);
      if (event) await options.enqueue(event);
    }
    next = update.update_id + 1;
  }
  return next;
}
