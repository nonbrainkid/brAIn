import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { agentMessages } from '../src/agent-messages.js';
import { noteCommand } from '../src/assistant-notes.js';
import type { ChannelEvent } from '../src/channels.js';
import { defaultModelRequestsPerDay, modelRequestsPerDay } from '../src/config.js';
import { applyDailyLimit } from '../src/daily-limit.js';
import { photoNoteCommand } from '../src/note-photo.js';
import { almatyDay, UsageLedger } from '../src/usage-ledger.js';

const key = Buffer.alloc(32, 41);

function event(eventId: string, senderId = '5001'): ChannelEvent {
  return { provider: 'telegram', accountId: 'daily-test-bot', eventId, receivedAt: '2026-11-17T10:00:00Z', chatId: senderId, senderId,
    provenance: 'direct', input: { kind: 'text', text: 'Synthetic request' } };
}

function withEnv<T>(value: string | undefined, run: () => T): T {
  const previous = process.env.MODEL_REQUESTS_PER_DAY;
  if (value === undefined) delete process.env.MODEL_REQUESTS_PER_DAY; else process.env.MODEL_REQUESTS_PER_DAY = value;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.MODEL_REQUESTS_PER_DAY; else process.env.MODEL_REQUESTS_PER_DAY = previous;
  }
}

test('the daily cap defaults to 150 and treats empty and 0 as the default, never as off', () => {
  assert.equal(defaultModelRequestsPerDay, 150);
  for (const value of [undefined, '', '  ', '0']) assert.equal(withEnv(value, modelRequestsPerDay), 150, String(value));
  assert.equal(withEnv('30', modelRequestsPerDay), 30);
  assert.equal(withEnv(' 400 ', modelRequestsPerDay), 400);
  for (const value of ['-1', '1.5', 'many', '100001', '1e3x']) {
    assert.throws(() => withEnv(value, modelRequestsPerDay), /MODEL_REQUESTS_PER_DAY must be an integer/, value);
  }
});

test('the day boundary is midnight in Asia/Almaty, UTC+5 with no DST', () => {
  assert.equal(almatyDay(new Date('2026-11-17T18:59:59.999Z')), '2026-11-17');
  assert.equal(almatyDay(new Date('2026-11-17T19:00:00.000Z')), '2026-11-18');
  assert.equal(almatyDay(new Date('2026-07-01T19:00:00.000Z')), '2026-07-02');
  assert.equal(almatyDay(new Date('2026-12-31T19:00:00.000Z')), '2027-01-01');
});

test('the daily-limit text is localized and uses the configured number', () => {
  assert.equal(agentMessages('ru').dailyLimit(150), 'Дневной лимит 150 запросов исчерпан. Продолжим завтра после 00:00 по Алматы.');
  assert.equal(agentMessages('ru').dailyLimit(40), 'Дневной лимит 40 запросов исчерпан. Продолжим завтра после 00:00 по Алматы.');
  assert.match(agentMessages('en').dailyLimit(150), /^Daily limit of 150 requests reached\./);
  assert.match(agentMessages('kk').dailyLimit(150), /^Күндік 150 сұрау лимиті таусылды\./);
  for (const language of ['en', 'ru', 'kk'] as const) assert.doesNotMatch(agentMessages(language).dailyLimit(150), /\p{Extended_Pictographic}/u);
});

test('non-model commands never reach the model gate, and a photo over the cap is refused before any model call', async () => {
  const gate = async () => assert.fail('A non-model command must not ask the model gate');
  const unexpected = () => assert.fail('Guidance must not read or write notes');
  const store = { style: unexpected, setStyle: unexpected, recall: unexpected, get: unexpected, correct: unexpected, rewrite: unexpected,
    setTags: unexpected, create: unexpected, findByOperation: unexpected, search: unexpected, update: unexpected, attachDocument: unexpected };
  const guidance = await noteCommand({ ...event('guide-1'), input: { kind: 'text', text: 'How does your second brain work?' } },
    { store, vault: { store, subject: 'owner' }, checkLease: async () => {}, allowModel: gate });
  assert.match(guidance?.text ?? '', /\/notes/u);

  let described = 0;
  const photo: ChannelEvent = { ...event('photo-1'), input: { kind: 'photo', fileId: 'synthetic-file', fileSize: 1000 } };
  const reply = await photoNoteCommand(photo, {
    subject: 'owner', captureSourceKey: 'source', store: { findByEvent: async () => null } as never, language: async () => 'ru',
    checkAccess: async () => {}, allowModel: async () => false,
    download: async () => { described++; return { bytes: new Uint8Array(1), mimeType: 'image/jpeg' }; },
    describe: async () => { described++; throw new Error('Never called'); }, reportUsage: async () => {},
  } as never);
  assert.equal(reply?.text, agentMessages('ru').rateLimited);
  assert.equal(described, 0);
});

test('the over-cap reply replaces only the generic refusal and is sent once per notice window', async () => {
  const claims: boolean[] = [true, false];
  const ledger = { claimDailyNotice: async () => claims.shift() ?? false };
  const options = { ledger, event: event('x'), limit: 150, language: async () => 'ru' as const };
  const refusal = { text: agentMessages('ru').rateLimited };
  assert.deepEqual(await applyDailyLimit(refusal, options), { text: agentMessages('ru').dailyLimit(150) });
  assert.equal(await applyDailyLimit(refusal, options), null);
  const saved = { text: 'Заметка сохранена.' };
  assert.equal(await applyDailyLimit(saved, options), saved);
  assert.deepEqual(claims, []);
});

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
if (nativeUrl) {
  async function database(): Promise<{ pool: pg.Pool; clean: () => Promise<void> }> {
    const schema = `test_daily_${randomUUID().replaceAll('-', '')}`;
    const owner = new pg.Pool({ connectionString: nativeUrl });
    await owner.query(`CREATE SCHEMA ${schema}`);
    const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
    const migrations = new URL('../../migrations/', import.meta.url);
    for (const name of (await readdir(migrations)).filter((entry) => /^\d+_[a-z_]+\.sql$/.test(entry)).sort()) {
      await pool.query(await readFile(new URL(name, migrations), 'utf8'));
    }
    // Applying every migration a second time must change nothing: src/migrate.ts re-runs them on each deploy.
    await pool.query(await readFile(new URL('063_model_daily_limits.sql', migrations), 'utf8'));
    return { pool, clean: async () => { await pool.end(); await owner.query(`DROP SCHEMA ${schema} CASCADE`); await owner.end(); } };
  }

  async function fill(ledger: UsageLedger, count: number, prefix = 'fill'): Promise<void> {
    for (let index = 0; index < count; index++) assert.equal(await ledger.allowDaily(event(`${prefix}-${index}`), 150), true);
  }

  test('the 150th request passes, the 151st is refused, and a retried event is not counted twice', async () => {
    const { pool, clean } = await database();
    try {
      const ledger = new UsageLedger(pool, key, () => new Date('2026-11-17T10:00:00Z'));
      await fill(ledger, 149);
      assert.equal(await ledger.allowDaily(event('last'), 150), true);
      // Retries of an already counted event pass without a new row, even at the cap.
      assert.equal(await ledger.allowDaily(event('last'), 150), true);
      assert.equal(await ledger.allowDaily(event('fill-0'), 150), true);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM model_daily_requests')).rows[0].n, 150);
      assert.equal(await ledger.allowDaily(event('one-too-many'), 150), false);
      assert.equal(await ledger.allowDaily(event('one-too-many'), 150), false);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM model_daily_requests')).rows[0].n, 150);
      // Another user is not affected.
      assert.equal(await ledger.allowDaily(event('other-user-1', '5002'), 150), true);
    } finally {
      await clean();
    }
  });

  test('a refused event stays refused and a model call is never made for it', async () => {
    const { pool, clean } = await database();
    try {
      const ledger = new UsageLedger(pool, key, () => new Date('2026-11-17T10:00:00Z'));
      await fill(ledger, 150);
      let modelCalls = 0;
      const gated = async (id: string) => {
        if (await ledger.allowModelRequest(event(id), 12, 150) !== 'allowed') return;
        modelCalls++;
      };
      await gated('refused-1');
      await gated('fill-3');
      assert.equal(modelCalls, 1);
      assert.equal(await ledger.allowModelRequest(event('refused-2'), 12, 150), 'daily-limit');
    } finally {
      await clean();
    }
  });

  test('the per-minute check runs first and a minute refusal does not use a daily slot', async () => {
    const { pool, clean } = await database();
    try {
      const ledger = new UsageLedger(pool, key, () => new Date('2026-11-17T10:00:00Z'));
      assert.equal(await ledger.allowModelRequest(event('a'), 1, 150), 'allowed');
      assert.equal(await ledger.allowModelRequest(event('b'), 1, 150), 'minute-limit');
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM model_daily_requests')).rows[0].n, 1);
    } finally {
      await clean();
    }
  });

  test('two concurrent requests at 149 let exactly one through', async () => {
    const { pool, clean } = await database();
    try {
      const ledger = new UsageLedger(pool, key, () => new Date('2026-11-17T10:00:00Z'));
      await fill(ledger, 149);
      const results = await Promise.all([ledger.allowDaily(event('race-a'), 150), ledger.allowDaily(event('race-b'), 150)]);
      assert.deepEqual([...results].sort(), [false, true]);
      const many = await Promise.all(Array.from({ length: 12 }, (_, index) => ledger.allowDaily(event(`burst-${index}`), 152)));
      assert.equal(many.filter(Boolean).length, 2);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM model_daily_requests')).rows[0].n, 152);
    } finally {
      await clean();
    }
  });

  test('the count resets at midnight in Almaty', async () => {
    const { pool, clean } = await database();
    try {
      let now = new Date('2026-11-17T18:59:00Z');
      const ledger = new UsageLedger(pool, key, () => now);
      await fill(ledger, 150);
      assert.equal(await ledger.allowDaily(event('late'), 150), false);
      now = new Date('2026-11-17T19:00:00Z');
      assert.equal(await ledger.allowDaily(event('late'), 150), true);
      assert.deepEqual((await pool.query("SELECT DISTINCT to_char(day, 'YYYY-MM-DD') AS day FROM model_daily_requests ORDER BY 1")).rows
        .map(({ day }) => day), ['2026-11-17', '2026-11-18']);
    } finally {
      await clean();
    }
  });

  test('the over-cap notice is claimed once per 10 minutes per user', async () => {
    const { pool, clean } = await database();
    try {
      let now = new Date('2026-11-17T10:00:00Z');
      const ledger = new UsageLedger(pool, key, () => now);
      assert.equal(await ledger.claimDailyNotice(event('n1')), true);
      assert.equal(await ledger.claimDailyNotice(event('n2')), false);
      now = new Date('2026-11-17T10:09:59Z');
      assert.equal(await ledger.claimDailyNotice(event('n3')), false);
      assert.equal(await ledger.claimDailyNotice(event('n4', '5002')), true);
      now = new Date('2026-11-17T10:10:00Z');
      assert.equal(await ledger.claimDailyNotice(event('n5')), true);
      assert.equal(await ledger.claimDailyNotice(event('n6')), false);
      const results = await Promise.all([1, 2, 3, 4].map(() => {
        now = new Date('2026-11-17T11:00:00Z');
        return ledger.claimDailyNotice(event('n7'));
      }));
      assert.equal(results.filter(Boolean).length, 1);
    } finally {
      await clean();
    }
  });

  test('the purge removes rows older than two days and notices older than two days, and keeps recent ones', async () => {
    const { pool, clean } = await database();
    try {
      const now = new Date('2026-11-17T10:00:00Z');
      const ledger = new UsageLedger(pool, key, () => now);
      for (const [day, name] of [['2026-11-17', 'today'], ['2026-11-16', 'yesterday'], ['2026-11-15', 'two-days'], ['2026-11-14', 'old'], ['2026-10-01', 'older']]) {
        await pool.query('INSERT INTO model_daily_requests (owner_key, day, event_key) VALUES ($1, $2, $3)', ['owner', day, name]);
      }
      await pool.query("INSERT INTO model_daily_notices (owner_key, notified_at) VALUES ('recent', '2026-11-16T10:00:00Z'), ('stale', '2026-11-14T09:00:00Z')");
      await ledger.purge();
      assert.deepEqual((await pool.query('SELECT event_key FROM model_daily_requests ORDER BY event_key')).rows.map(({ event_key }) => event_key),
        ['today', 'two-days', 'yesterday']);
      assert.deepEqual((await pool.query('SELECT owner_key FROM model_daily_notices')).rows, [{ owner_key: 'recent' }]);
    } finally {
      await clean();
    }
  });

  test('the stored keys are hashes and carry no raw sender or event id', async () => {
    const { pool, clean } = await database();
    try {
      const ledger = new UsageLedger(pool, key, () => new Date('2026-11-17T10:00:00Z'));
      await ledger.allowDaily(event('plain-event-77', '5001'), 150);
      await ledger.claimDailyNotice(event('plain-event-77', '5001'));
      const { rows: [row] } = await pool.query('SELECT owner_key, event_key FROM model_daily_requests');
      assert.match(row.owner_key, /^[a-f0-9]{64}$/);
      assert.match(row.event_key, /^[a-f0-9]{64}$/);
      assert.equal((await pool.query('SELECT owner_key FROM model_daily_notices')).rows[0].owner_key, row.owner_key);
    } finally {
      await clean();
    }
  });
}
