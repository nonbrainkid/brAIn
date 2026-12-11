import { setTimeout as delay } from 'node:timers/promises';
import { databasePool, inboxKey, requireEnv, telegramActiveUsers } from './config.js';
import { configuredGroupDigest, configuredGroupSummarizer } from './group-digest-runtime.js';
import { Inbox } from './inbox.js';
import { PilotHeartbeat } from './pilot-health.js';
import { acquirePrivacyRuntime, PrivacyRestoreGateError } from './privacy-restore-gate.js';
import { emergencyHelpEnabled, EmergencyState, EmergencyUpdates } from './emergency.js';
import { configuredStarsUpdates } from './stars-config.js';
import { pollTelegramBatch, TelegramPollError } from './telegram-updates.js';
import { SubscriptionAccess } from './subscriptions.js';
import { TelegramBot, TelegramBotApiError, telegramBotId, telegramCursorAccount } from './telegram.js';

const account = requireEnv('TELEGRAM_ACCOUNT_ID');
const token = requireEnv('TELEGRAM_BOT_TOKEN');
const cursorAccount = telegramCursorAccount(account, telegramBotId(token));
const pool = databasePool();
const inbox = new Inbox(pool, inboxKey());
const active = telegramActiveUsers();
const groupDigest = configuredGroupDigest({ pool, key: inboxKey(), token, accountId: account, bot: new TelegramBot(token),
  subscriptions: new SubscriptionAccess(pool, inboxKey(), (identity) => active.has(identity.senderId)),
  summarizer: configuredGroupSummarizer() });
const starsUpdates = configuredStarsUpdates(pool, inboxKey(), account, token);
const emergency = emergencyHelpEnabled()
  ? new EmergencyUpdates(new TelegramBot(token), new EmergencyState({ pool, key: inboxKey(), accountId: account })) : undefined;
const stopper = new AbortController();
const stop = () => stopper.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

let releasePrivacyRuntime: (() => Promise<void>) | undefined;
try {
  releasePrivacyRuntime = await acquirePrivacyRuntime(pool);
  const connection = await pool.connect();
  connection.on('error', stop);
  try {
    const lock = await connection.query<{ held: boolean }>(
      'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS held', [`brain:telegram-poll:${account}`],
    );
    if (!lock.rows[0]?.held) throw new Error('Poller already running');
    const heartbeat = new PilotHeartbeat(connection, account, 'poller');
    console.log('Telegram long polling started');
    let ready = false;
    let failedPolls = 0;
    while (!stopper.signal.aborted) {
      const { rows } = await connection.query<{ cursor: string }>(`
        SELECT cursor FROM channel_poll_cursors
        WHERE provider = 'telegram' AND account_id = $1
          AND updated_at > statement_timestamp() - interval '6 days'
      `, [cursorAccount]);
      const stored = rows[0] ? Number(rows[0].cursor) : undefined;
      let stage = 'provider request';
      const started = performance.now();
      try {
        const offset = await pollTelegramBatch({ token, account, promptKey: inboxKey(), offset: stored, signal: stopper.signal, emergency,
          group: (update) => groupDigest.service.handleUpdate(update),
          payments: starsUpdates ? { handle: async (update) => { stage = 'payment handling'; return starsUpdates.handle(update); } } : undefined,
          enqueue: async (event) => {
            stage = 'durable enqueue';
            await inbox.enqueue(event);
          } });
        if (offset !== undefined) {
          stage = 'cursor write';
          await connection.query(`
            INSERT INTO channel_poll_cursors (provider, account_id, cursor)
            VALUES ('telegram', $1, $2)
            ON CONFLICT (provider, account_id) DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = statement_timestamp()
          `, [cursorAccount, String(offset)]);
        }
        await heartbeat.record();
        if (!ready) console.log('Telegram long polling ready. First update request completed.');
        if (failedPolls) console.log(`Telegram polling recovered after ${failedPolls} failed requests.`);
        ready = true;
        failedPolls = 0;
      } catch (error) {
        if (stopper.signal.aborted) break;
        if (error instanceof TelegramBotApiError && error.status === 409) {
          console.error('Telegram polling conflicts with an existing webhook or another poller.');
          process.exitCode = 1;
          break;
        }
        if (error instanceof TelegramBotApiError && [401, 403, 404].includes(error.status ?? 0)) {
          console.error('Telegram polling credentials were rejected.');
          process.exitCode = 1;
          break;
        }
        failedPolls += 1;
        const retryAfter = error instanceof TelegramBotApiError ? error.retryAfterSeconds ?? 0 : 0;
        const retryIn = Math.max(Math.min(2 ** Math.min(failedPolls, 5), 30), Math.min(retryAfter, 2_147_483));
        const reason = error instanceof TelegramPollError ? error.reason : stage;
        const status = error instanceof TelegramBotApiError && error.status !== undefined ? `, HTTP ${error.status}` : '';
        console.error(`Telegram poll failed (${reason}${status}, ${Math.round(performance.now() - started)} ms). Retrying in ${retryIn}s without advancing the cursor.`);
        await delay(retryIn * 1000, undefined, { signal: stopper.signal }).catch(() => undefined);
      }
    }
  } finally {
    await groupDigest.service.idle().catch(() => undefined);
    connection.release(true);
  }
} catch (error) {
  console.error(error instanceof PrivacyRestoreGateError ? error.message
    : 'Telegram poller could not use the PostgreSQL connection or cursor table.');
  process.exitCode = 1;
} finally {
  await releasePrivacyRuntime?.();
  await pool.end();
}
