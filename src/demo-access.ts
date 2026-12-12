import { createHmac, hkdfSync } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { PlannerInput } from './agent-contracts.js';

export type AccessTier = 'member' | 'guest' | 'none';
export interface DemoWindow { readonly from: Date; readonly until: Date }
export interface DemoLimits { readonly perGuest: number; readonly total: number }
export type DemoOutcome = 'ok' | 'guest-limit' | 'total-limit';

const maxWindowMs = 72 * 60 * 60_000;
const isoWithOffset = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/u;

function parseInstant(name: string, value: string): Date {
  const parts = isoWithOffset.exec(value);
  if (!parts) throw new Error(`${name} must be an ISO-8601 timestamp with an explicit UTC offset`);
  const [, year, month, day, hour, minute, second = '0', zone] = parts;
  const [y, mo, d, h, mi, s] = [year, month, day, hour, minute, second].map(Number) as [number, number, number, number, number, number];
  const calendar = new Date(Date.UTC(y, mo - 1, d));
  if (calendar.getUTCMonth() !== mo - 1 || calendar.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) {
    throw new Error(`${name} is not a valid date`);
  }
  if (zone !== 'Z') {
    const [zh, zm] = zone!.slice(1).split(':').map(Number) as [number, number];
    if (zh > 14 || zm > 59) throw new Error(`${name} has an invalid UTC offset`);
  }
  const time = Date.parse(value);
  if (Number.isNaN(time)) throw new Error(`${name} is not a valid timestamp`);
  return new Date(time);
}

/** Reads the Demo Day window. Both unset means off. Anything inconsistent throws so a bad deploy fails at startup. */
export function demoWindowFromEnv(env: NodeJS.ProcessEnv = process.env): DemoWindow | null {
  const from = env.DEMO_ACCESS_FROM?.trim();
  const until = env.DEMO_ACCESS_UNTIL?.trim();
  if (!from && !until) return null;
  if (!from || !until) throw new Error('DEMO_ACCESS_FROM and DEMO_ACCESS_UNTIL must be set together');
  const window = { from: parseInstant('DEMO_ACCESS_FROM', from), until: parseInstant('DEMO_ACCESS_UNTIL', until) };
  if (window.until.getTime() <= window.from.getTime()) throw new Error('DEMO_ACCESS_UNTIL must be after DEMO_ACCESS_FROM');
  if (window.until.getTime() - window.from.getTime() > maxWindowMs) throw new Error('The demo access window cannot be longer than 72 hours');
  return window;
}

export function demoLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): DemoLimits {
  const limit = (name: string, fallback: number) => {
    const raw = env[name]?.trim();
    const result = z.coerce.number().int().min(1).max(100_000).safeParse(raw ? raw : fallback);
    if (!result.success) throw new Error(`${name} must be an integer from 1 to 100000`);
    return result.data;
  };
  return { perGuest: limit('DEMO_GUEST_LIMIT', 25), total: limit('DEMO_TOTAL_LIMIT', 400) };
}

export function isDemoOpen(window: DemoWindow | null, now: Date): boolean {
  return window !== null && now.getTime() >= window.from.getTime() && now.getTime() < window.until.getTime();
}

/** Human-readable end of the window in Almaty time, e.g. "до 23:59 14 декабря". */
export function demoEndLabel(window: DemoWindow, language: NonNullable<PlannerInput['replyLanguage']>): string {
  const locale = { ru: 'ru-RU', en: 'en-GB', kk: 'kk-KZ' }[language];
  const parts = new Intl.DateTimeFormat(locale, { timeZone: 'Asia/Almaty', day: 'numeric', month: 'long',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(window.until);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  const [time, date] = [`${get('hour')}:${get('minute')}`, `${get('day')} ${get('month')}`];
  return language === 'en' ? `${time} on ${date}` : `${time} ${date}`;
}

/** A guest request is a message that can spend model quota. Start, privacy, data and plain settings commands are free. */
export function countsAsGuestRequest(event: { input: { kind: string; text?: string }; provenance: string }): boolean {
  // A photo calls the model whether it is direct or forwarded, so a forward cannot be a free request.
  if (event.input.kind === 'photo') return true;
  if (event.provenance !== 'direct') return false;
  if (event.input.kind === 'voice') return true;
  if (event.input.kind !== 'text') return false;
  const text = (event.input.text ?? '').trim();
  if (!text) return false;
  if (!text.startsWith('/')) return true;
  return /^\/(?:note|note-rewrite|note-work)(?:@[\w_]+)?(?:\s|$)/u.test(text);
}

/** Atomic per-guest and total counters. All guests share one lock row per window, so concurrent workers cannot overshoot. */
export class DemoGuestUsage {
  private readonly hmacKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer) {
    this.hmacKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn demo guest event v1', 32));
  }

  eventKey(accountId: string, eventId: string): string {
    return createHmac('sha256', this.hmacKey).update(JSON.stringify([accountId, eventId])).digest('hex');
  }

  async consume(window: DemoWindow, subjectKey: string, eventKey: string, limits: DemoLimits): Promise<DemoOutcome> {
    const start = window.from;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('INSERT INTO demo_window_usage (window_start) VALUES ($1) ON CONFLICT DO NOTHING', [start]);
      await client.query('SELECT 1 FROM demo_window_usage WHERE window_start = $1 FOR UPDATE', [start]);
      const seen = await client.query(
        'INSERT INTO demo_guest_events (window_start, event_key) VALUES ($1, $2) ON CONFLICT DO NOTHING', [start, eventKey]);
      if (seen.rowCount === 0) {
        await client.query('COMMIT');
        return 'ok';
      }
      const guest = await client.query(`
        INSERT INTO demo_guest_usage (window_start, subject_key, requests) VALUES ($1, $2, 1)
        ON CONFLICT (window_start, subject_key) DO UPDATE SET requests = demo_guest_usage.requests + 1, updated_at = statement_timestamp()
        WHERE demo_guest_usage.requests < $3
      `, [start, subjectKey, limits.perGuest]);
      if (guest.rowCount === 0) {
        await client.query('ROLLBACK');
        return 'guest-limit';
      }
      const total = await client.query(
        'UPDATE demo_window_usage SET requests = requests + 1 WHERE window_start = $1 AND requests < $2', [start, limits.total]);
      if (total.rowCount === 0) {
        await client.query('ROLLBACK');
        return 'total-limit';
      }
      await client.query('COMMIT');
      return 'ok';
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async summary(window: DemoWindow): Promise<{ guests: number; requests: number }> {
    const { rows: [row] } = await this.pool.query<{ guests: string; requests: string }>(`
      SELECT (SELECT count(*) FROM demo_guest_usage WHERE window_start = $1) AS guests,
             COALESCE((SELECT requests FROM demo_window_usage WHERE window_start = $1), 0) AS requests
    `, [window.from]);
    return { guests: Number(row?.guests ?? 0), requests: Number(row?.requests ?? 0) };
  }

  /** Counters from windows that ended long ago are only noise. */
  async purge(before: Date): Promise<void> {
    for (const table of ['demo_guest_events', 'demo_guest_usage', 'demo_window_usage']) {
      await this.pool.query(`DELETE FROM ${table} WHERE window_start < $1`, [before]);
    }
  }
}
