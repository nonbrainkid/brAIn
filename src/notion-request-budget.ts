import { createHmac, hkdfSync } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';

export const notionRequestSpacingMs = 350;

interface BudgetOptions {
  maxWaitMs?: number;
  beforeDispatch?: () => Promise<void>;
  now?: () => number;
  sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
}

function abortable<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function rateLimited(waitMs: number): Response {
  const seconds = Number.isFinite(waitMs) ? Math.max(1, Math.ceil(waitMs / 1000)) : 2_147_483_647;
  return new Response(null, { status: 429, headers: { 'retry-after': String(seconds) } });
}

export function createNotionBudgetedFetch(
  db: Pick<Pool, 'query'>,
  key: Buffer,
  request: typeof fetch = globalThis.fetch,
  { maxWaitMs = 1500, beforeDispatch, now = performance.now.bind(performance),
    sleep = async (milliseconds, signal) => { await delay(milliseconds, undefined, { signal }); } }: BudgetOptions = {},
): typeof fetch {
  if (key.length !== 32 || !Number.isInteger(maxWaitMs) || maxWaitMs < 0 || maxWaitMs > 5000) {
    throw new Error('Invalid Notion request budget settings');
  }
  const identityKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn Notion request budget v1', 32));

  return async (input, init) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    signal?.throwIfAborted();
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const bearer = /^Bearer ([^\s]+)$/u.exec(headers.get('authorization') ?? '');
    if (!bearer?.[1]) throw new Error('A Notion request needs bearer authorization');
    const tokenKey = createHmac('sha256', identityKey).update(bearer[1]).digest('hex');
    const deadline = now() + maxWaitMs;

    while (true) {
      signal?.throwIfAborted();
      // Only reserve an immediately available slot. Waiting callers never extend the queue.
      const reserved = await abortable(db.query(`
        INSERT INTO notion_request_budget (token_key, next_request_at)
        VALUES ($1, clock_timestamp() + $2 * interval '1 millisecond')
        ON CONFLICT (token_key) DO UPDATE
          SET next_request_at = clock_timestamp() + $2 * interval '1 millisecond', updated_at = clock_timestamp()
          WHERE notion_request_budget.next_request_at <= clock_timestamp()
            AND notion_request_budget.cooldown_until <= clock_timestamp()
        RETURNING token_key
      `, [tokenKey, notionRequestSpacingMs]), signal);
      signal?.throwIfAborted();
      if (reserved.rowCount === 1) break;

      const { rows } = await abortable(db.query<{ wait_ms: string }>(`
        SELECT CASE WHEN greatest(next_request_at, cooldown_until) = 'infinity'::timestamptz THEN 'Infinity'
          ELSE greatest(0, ceil(extract(epoch FROM
            greatest(next_request_at, cooldown_until) - clock_timestamp()) * 1000))::text END AS wait_ms
        FROM notion_request_budget WHERE token_key = $1
      `, [tokenKey]), signal);
      const waitMs = Number(rows[0]?.wait_ms ?? 0);
      const remaining = deadline - now();
      if (Number.isNaN(waitMs) || waitMs < 0) throw new Error('Invalid Notion request budget state');
      if (remaining <= 0 || waitMs >= remaining) return rateLimited(waitMs);
      await sleep(Math.max(1, waitMs), signal);
    }

    await beforeDispatch?.();
    signal?.throwIfAborted();
    const response = await request(input, init);
    if (response.status === 429 || response.status === 529) {
      const raw = response.headers.get('retry-after') ?? '';
      const integerHeader = /^\d+$/u.test(raw);
      const parsed = integerHeader ? Number(raw) : NaN;
      // An extreme integer must not overflow PostgreSQL's interval or shorten the provider's pause.
      const indefinite = integerHeader && (!Number.isSafeInteger(parsed) || parsed > 2_147_483_647);
      const seconds = indefinite ? 0 : Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 1;
      try {
        await abortable(db.query(`
          UPDATE notion_request_budget
          SET cooldown_until = greatest(cooldown_until,
              CASE WHEN $3::boolean THEN 'infinity'::timestamptz ELSE clock_timestamp() + $2 * interval '1 second' END),
            updated_at = clock_timestamp()
          WHERE token_key = $1
        `, [tokenKey, seconds, indefinite]), signal);
      } catch {
        // Preserve the provider's known non-acceptance even if the shared store becomes unavailable.
      }
    }
    return response;
  };
}
