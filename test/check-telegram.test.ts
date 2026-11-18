import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { checkTelegram } from '../src/check-telegram.js';
import { assertTelegramWorkerSchema, TelegramWorkerSchemaError } from '../src/telegram-schema.js';

const telegramToken = '101:synthetic-bot-key';
const geminiKey = 'synthetic-gemini-key';
const notionToken = 'synthetic-notion-key';
const dataSourceIds = {
  meeting: '10000000-0000-4000-8000-000000000001',
  task: '10000000-0000-4000-8000-000000000002',
  note: '10000000-0000-4000-8000-000000000003',
};
const manualEnv = {
  DATABASE_URL: 'postgresql://brain:synthetic-db-password@127.0.0.1:55432/brain',
  INBOX_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  TELEGRAM_BOT_TOKEN: telegramToken,
  TELEGRAM_ACCOUNT_ID: 'sandbox',
  TELEGRAM_ACTIVE_USER_IDS: '101',
  TELEGRAM_WORKSPACES_JSON: JSON.stringify({ 101: { token: notionToken, timezone: 'Asia/Almaty', dataSourceIds } }),
  GEMINI_API_KEY: geminiKey,
};
const oauthEnv = {
  ...manualEnv, TELEGRAM_WORKSPACES_JSON: '{}',
  NOTION_OAUTH_CLIENT_ID: 'synthetic-oauth-id',
  NOTION_OAUTH_CLIENT_SECRET: 'synthetic-oauth-secret',
  NOTION_OAUTH_REDIRECT_URI: 'https://sandbox.invalid/oauth/notion/callback',
};

test('offline readiness reports missing prerequisites and does not call providers or the database', async () => {
  const never = async () => { throw new Error('Unexpected network attempt'); };
  let requests = 0;
  const results = await checkTelegram({}, {
    env: {}, request: async () => { requests += 1; return never(); },
    readSchema: async () => { requests += 1; return never(); },
  });
  assert.equal(requests, 0);
  assert.equal(results.filter(({ status }) => status === 'fail').length, 6);
  assert.match(JSON.stringify(results), /GEMINI_API_KEY/);
  assert.match(JSON.stringify(results), /access:manage/);
});

test('offline readiness accepts a complete manual mapping and hides configured secrets', async () => {
  const results = await checkTelegram({}, { env: manualEnv });
  assert.ok(results.every(({ status }) => status === 'pass'));
  const output = JSON.stringify(results);
  for (const secret of [telegramToken, geminiKey, notionToken, manualEnv.DATABASE_URL, manualEnv.INBOX_ENCRYPTION_KEY]) {
    assert.ok(!output.includes(secret));
  }
});

test('optional database check requires OAuth tables when applicable and hides DB failures', async () => {
  const missing = await checkTelegram({ database: true }, {
    env: oauthEnv,
    readSchema: async (connectionString, tableNames) => {
      assert.equal(connectionString, manualEnv.DATABASE_URL);
      assert.deepEqual(tableNames, ['ingress_inbox', 'notion_actions', 'channel_poll_cursors', 'reminder_deliveries', 'model_usage',
        'telegram_profiles', 'pending_clarifications', 'model_request_limits', 'telegram_erasure_confirmations', 'telegram_erased_subjects',
        'subscription_access', 'notion_request_budget', 'conversation_memory',
        'notion_oauth_links', 'notion_connections', 'notion_connection_resources']);
      return { missingTables: ['notion_connections'], missingColumns: [] };
    },
  });
  assert.ok(missing.some(({ name, status, detail }) => name === 'PostgreSQL schema' && status === 'fail' && detail.includes('1 required')));
  const unavailable = await checkTelegram({ database: true }, {
    env: manualEnv, readSchema: async () => { throw new Error(manualEnv.DATABASE_URL); },
  });
  assert.ok(!JSON.stringify(unavailable).includes(manualEnv.DATABASE_URL));
  assert.ok(unavailable.some(({ name, status }) => name === 'PostgreSQL schema' && status === 'fail'));
});

test('readiness fails on stale Telegram columns even when every required table exists', async () => {
  const results = await checkTelegram({ database: true }, {
    env: manualEnv,
    readSchema: async () => ({ missingTables: [], missingColumns: ['ingress_inbox.reply_accepted_at', 'telegram_profiles.pending_notification'] }),
    activeSenders: async () => { throw new Error('Should not use an outdated schema'); },
  });
  assert.deepEqual(results.find(({ name }) => name === 'PostgreSQL schema'), {
    name: 'PostgreSQL schema', status: 'fail',
    detail: 'PostgreSQL is missing required Telegram columns (ingress_inbox.reply_accepted_at, telegram_profiles.pending_notification). Run npm run migrate.',
  });
  assert.ok(!results.some(({ name }) => name === 'Subscription access'));
});

test('the startup guard checks latency, notification, and shared Notion budget columns with a read-only catalog query', async () => {
  let rows: { name: string }[] = [{ name: 'ingress_inbox.reply_kind' }];
  const query = async (sql: string, parameters: unknown[]) => {
    assert.match(sql.trimStart(), /^SELECT\b/);
    assert.match(sql, /pg_catalog\.pg_attribute/);
    assert.match(sql, /pg_catalog\.to_regclass\(split_part\(required\.name/);
    assert.match(sql, /NOT attribute\.attisdropped/);
    assert.deepEqual(parameters, [[
      'ingress_inbox.enqueued_at', 'ingress_inbox.reply_accepted_at', 'ingress_inbox.reply_kind', 'ingress_inbox.provider_message_age_ms',
      'telegram_profiles.pending_notification', 'telegram_profiles.pending_notification_hash', 'telegram_profiles.pending_notification_expires_at',
      'notion_request_budget.token_key', 'notion_request_budget.next_request_at', 'notion_request_budget.cooldown_until',
      'conversation_memory.owner_key', 'conversation_memory.event_key', 'conversation_memory.sealed_exchange',
    ]]);
    return { rows };
  };
  const db = { query } as unknown as Pick<Pool, 'query'>;
  await assert.rejects(assertTelegramWorkerSchema(db), (error: unknown) => {
    assert.ok(error instanceof TelegramWorkerSchemaError);
    assert.deepEqual(error.missing, ['ingress_inbox.reply_kind']);
    return true;
  });
  rows = [];
  await assertTelegramWorkerSchema(db);
});

function providerFixtures(webhook = '') {
  const visits: URL[] = [];
  const request: typeof fetch = async (input, init) => {
    assert.equal(init?.method, 'GET');
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.body, undefined);
    const url = new URL(String(input));
    visits.push(url);
    if (url.hostname === 'api.telegram.org' && url.pathname.endsWith('/getMe')) {
      return Response.json({ ok: true, result: { id: 101, is_bot: true, username: 'synthetic_bot_name' } });
    }
    if (url.hostname === 'api.telegram.org' && url.pathname.endsWith('/getWebhookInfo')) {
      return Response.json({ ok: true, result: { url: webhook } });
    }
    const headers = new Headers(init?.headers);
    if (url.hostname === 'generativelanguage.googleapis.com') {
      assert.equal(headers.get('x-goog-api-key'), geminiKey);
      assert.equal(url.pathname, '/v1beta/models/gemini-3.5-flash-lite');
      return Response.json({ supportedGenerationMethods: ['generateContent'] });
    }
    assert.equal(url.hostname, 'api.notion.com');
    assert.equal(headers.get('Authorization'), `Bearer ${notionToken}`);
    const id = url.pathname.split('/').at(-1);
    const props = {
      Name: { type: 'title' }, Details: { type: 'rich_text' }, 'brAIn Action ID': { type: 'rich_text' },
      When: { type: 'date' }, Due: { type: 'date' },
      Status: { type: 'select', select: { options: ['Open', 'Done', 'Cancelled'].map((name) => ({ name })) } },
    };
    return Response.json({ object: 'data_source', id,
      parent: { type: 'database_id', database_id: '20000000-0000-4000-8000-000000000001' }, properties: props });
  };
  return { visits, request };
}

test('explicit live polling uses read-only metadata and validates the pinned Notion sources', async () => {
  const { visits, request } = providerFixtures();
  const results = await checkTelegram({ live: true }, { env: manualEnv, request });
  assert.ok(results.every(({ status }) => status === 'pass'), JSON.stringify(results));
  assert.deepEqual(visits.map(({ hostname }) => hostname), [
    'api.telegram.org', 'api.telegram.org', 'generativelanguage.googleapis.com', 'api.notion.com', 'api.notion.com', 'api.notion.com',
  ]);
  assert.ok(!JSON.stringify(results).includes('synthetic_bot_name'));
});

test('webhook mode compares the registered endpoint and reports a mismatch without leaking either URL', async () => {
  const origin = 'https://actual.invalid';
  const { request } = providerFixtures('https://unexpected.invalid/private-hook');
  const results = await checkTelegram({ webhook: true, live: true }, {
    env: { ...manualEnv, PUBLIC_ORIGIN: origin, TELEGRAM_WEBHOOK_SECRET: 'synthetic-hook-secret' }, request,
  });
  assert.ok(results.some(({ name, status }) => name === 'Telegram webhook status' && status === 'fail'));
  assert.doesNotMatch(JSON.stringify(results), /private-hook|actual\.invalid|synthetic-hook-secret/);
});

test('OAuth-only readiness does not attempt a token exchange and skips workspace checks', async () => {
  const { visits, request } = providerFixtures();
  const results = await checkTelegram({ live: true }, { env: oauthEnv, request });
  assert.equal(visits.length, 3);
  assert.ok(results.some(({ name, status }) => name === 'Notion OAuth data-source access' && status === 'skip'));
  assert.ok(results.every(({ status }) => status !== 'fail'), JSON.stringify(results));
});

test('live database check verifies a saved OAuth binding without exchanging or refreshing tokens', async () => {
  const { visits, request } = providerFixtures();
  const results = await checkTelegram({ live: true, database: true }, {
    env: { ...oauthEnv, NOTION_OAUTH_REDIRECT_URI: 'http://localhost:3000/oauth/notion/callback' }, request,
    readSchema: async () => ({ missingTables: [], missingColumns: [] }),
    activeSenders: async (_url, _key, _account, senders) => senders,
    storedWorkspaces: async ({ accountId, senderIds }) => {
      assert.equal(accountId, 'sandbox');
      assert.deepEqual(senderIds, ['101']);
      return [{ token: notionToken, timezone: 'UTC', dataSourceIds }];
    },
  });
  assert.equal(visits.length, 6);
  assert.ok(results.every(({ status }) => status === 'pass'), JSON.stringify(results));
});
