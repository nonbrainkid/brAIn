import type { Pool } from 'pg';
import { MAX_ATTEMPTS } from './inbox.js';

const staleAfterSeconds = { poller: 90, worker: 120, reminders: 120 } as const;
type Component = keyof typeof staleAfterSeconds;
type HeartbeatRow = { component: Component; age_seconds: number; loop_errors: number; meets_cutoff: boolean };
type BacklogRow = { count: number; oldest_age_seconds: number | null };

export class PilotHeartbeat {
  #nextWrite = 0;
  #failed = false;

  constructor(private readonly db: Pick<Pool, 'query'>, private readonly accountId: string,
    private readonly component: Component) {}

  async record(loopErrors = 0): Promise<void> {
    const now = performance.now();
    if (now < this.#nextWrite) return;
    this.#nextWrite = now + 10_000;
    try {
      await this.db.query(`
        INSERT INTO pilot_heartbeats (account_id, component, observed_at, loop_errors)
        VALUES ($1, $2, statement_timestamp(), $3)
        ON CONFLICT (account_id, component) DO UPDATE SET observed_at = EXCLUDED.observed_at,
          loop_errors = EXCLUDED.loop_errors
      `, [this.accountId, this.component, loopErrors]);
      this.#failed = false;
    } catch {
      if (!this.#failed) console.error(`Telegram ${this.component} heartbeat could not be saved. Check the database and migrations.`);
      this.#failed = true;
    }
  }
}

export async function readPilotHealth(db: Pick<Pool, 'query'>, accountId: string, subjects: readonly string[], since?: string) {
  const [heartbeats, inbox, reminders] = await Promise.all([
    db.query<HeartbeatRow>(`
      SELECT component, floor(extract(epoch FROM statement_timestamp() - observed_at))::int AS age_seconds, loop_errors,
        ($2::timestamptz IS NULL OR observed_at >= $2::timestamptz) AS meets_cutoff
      FROM pilot_heartbeats WHERE account_id = $1
    `, [accountId, since ?? null]),
    db.query<BacklogRow>(`
      SELECT count(*)::int, floor(extract(epoch FROM statement_timestamp() - min(enqueued_at)))::int AS oldest_age_seconds
      FROM ingress_inbox WHERE provider = 'telegram' AND account_id = $1
        AND sealed_event IS NOT NULL AND content_expires_at > statement_timestamp()
        AND available_at <= statement_timestamp() AND (lease_until IS NULL OR lease_until <= statement_timestamp())
        AND attempts < $2
    `, [accountId, MAX_ATTEMPTS]),
    db.query<BacklogRow>(`
      SELECT count(*)::int, floor(extract(epoch FROM statement_timestamp() - min(scheduled_at)))::int AS oldest_age_seconds
      FROM one_off_reminders WHERE subject_key = ANY($1::text[]) AND state = 'pending'
        AND scheduled_at <= statement_timestamp()
    `, [subjects]),
  ]);
  const components = (Object.entries(staleAfterSeconds)).map(([component, limit]) => {
    const row = heartbeats.rows.find((entry) => entry.component === component);
    const behindCutoff = row?.meets_cutoff === false;
    const status = !row ? 'missing' : behindCutoff || row.age_seconds > limit ? 'stale' : row.loop_errors > 0 ? 'errors' : 'ok';
    return { component, status, ageSeconds: row?.age_seconds ?? null, loopErrors: row?.loop_errors ?? null,
      ...(behindCutoff ? { reason: 'Last heartbeat preceded the requested cutoff.' } : {}) };
  });
  return {
    ready: components.every(({ status }) => status === 'ok'),
    components,
    readyInbox: inbox.rows[0]!,
    overdueReminders: reminders.rows[0]!,
  };
}
