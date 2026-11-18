import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import { databasePool, requireEnv } from './config.js';

export async function readTelegramLatency(pool: Pick<Pool, 'query'>, accountId: string, hours: number) {
  if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new Error('Invalid report interval');
  const { rows } = await pool.query(`
      SELECT reply_kind AS kind, count(*)::int AS samples,
        greatest(0, percentile_disc(0.5) WITHIN GROUP (ORDER BY
          floor(extract(epoch FROM reply_accepted_at - enqueued_at) * 1000)
        ))::int AS ingress_to_accept_p50_ms,
        count(provider_message_age_ms)::int AS telegram_timestamp_samples,
        percentile_disc(0.5) WITHIN GROUP (ORDER BY provider_message_age_ms)
          FILTER (WHERE provider_message_age_ms IS NOT NULL) AS telegram_message_to_accept_p50_ms
      FROM ingress_inbox
      WHERE provider = 'telegram' AND account_id = $1 AND reply_accepted_at >= statement_timestamp() - $2 * interval '1 hour'
      GROUP BY reply_kind ORDER BY reply_kind
  `, [accountId, hours]);
  return { hours, samples: rows, measurement: 'Elapsed time to acceptance by the Telegram Bot API.' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { hours: { type: 'string', default: '24' } } });
    if (!/^[1-9]\d{0,2}$/.test(values.hours)) throw new Error('Invalid report interval');
    const accountId = requireEnv('TELEGRAM_ACCOUNT_ID');
    const pool = databasePool();
    try {
      console.log(JSON.stringify(await readTelegramLatency(pool, accountId, Number(values.hours)), null, 2));
    } finally {
      await pool.end();
    }
  } catch {
    console.error('Could not read Telegram reply timings. Check the database and migrations, and use --hours with a value from 1 to 168.');
    process.exitCode = 1;
  }
}
