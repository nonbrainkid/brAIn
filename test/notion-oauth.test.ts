import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { NotionOAuthError, NotionOnboarding } from '../src/notion-oauth.js';

const options = { clientId: 'test-integration-id', clientSecret: 'test-client-secret', redirectUri: 'https://example.test/oauth/notion/callback' };
const key = Buffer.alloc(32, 17);
const first = { accountId: 'bot-a', senderId: '101' };
const second = { accountId: 'bot-b', senderId: '101' };
const fakeSecret = 'ntn_synthetic_access_token';
const refreshedSecret = 'ntn_synthetic_access_token_rotated';
const refreshSecret = 'nrt_synthetic_refresh_token';
const ids = Object.fromEntries(['root', 'meeting', 'task', 'note', 'person', 'workspace', 'bot'].map((kind) => [kind, randomUUID()]));
const sources = { meeting: ids.meeting!, task: ids.task!, note: ids.note!, person: ids.person! };
const acceptAll = () => true;

const hasReason = (reason: NotionOAuthError['reason']) => (error: unknown) => error instanceof NotionOAuthError && error.reason === reason;

async function start(onboarding: NotionOnboarding, identity = first): Promise<string> {
  const result = await onboarding.begin(identity);
  assert.equal(result.kind, 'authorize');
  const url = new URL(result.url);
  return url.searchParams.get('state')!;
}

function queryPool(query: (sql: string, params?: unknown[]) => Promise<unknown>): pg.Pool {
  return { query, connect: async () => ({ query, release() {} }) } as unknown as pg.Pool;
}

test('builds a scoped Notion consent URL with fresh state and stores only sealed identity and HMACs', async () => {
  const writes: unknown[][] = [];
  const pool = queryPool(async (sql, params) => {
    if (sql.includes('INSERT INTO notion_oauth_links')) writes.push(params!);
    return { rows: [] };
  });
  const onboarding = new NotionOnboarding(pool, key, options);
  const result = await onboarding.begin(first);
  assert.equal(result.kind, 'authorize');
  const consent = new URL(result.url);
  const next = await start(onboarding);

  assert.equal(consent.origin + consent.pathname, 'https://api.notion.com/v1/oauth/authorize');
  assert.deepEqual(Object.fromEntries(consent.searchParams), {
    client_id: options.clientId, owner: 'user', response_type: 'code', redirect_uri: options.redirectUri, state: consent.searchParams.get('state'),
  });
  assert.match(next, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(consent.searchParams.get('state'), next);
  const [ownerKey, stateHash, sealed] = writes[0]!;
  assert.match(String(ownerKey), /^[0-9a-f]{64}$/);
  assert.match(String(stateHash), /^[0-9a-f]{64}$/);
  assert.equal(writes[1]![0], ownerKey);
  assert.notEqual(writes[1]![1], stateHash);
  assert.ok(Buffer.isBuffer(sealed) && !sealed.includes(first.accountId));
  assert.throws(() => new NotionOnboarding(pool, key, { ...options, redirectUri: 'http://example.test/oauth/notion/callback' }), /redirect/);
  assert.throws(() => new NotionOnboarding(pool, key, { ...options, redirectUri: 'https://user:password@example.test/callback' }), /redirect/);
});

test('verifies Telegram access before exchanging a code and consumes an inactive callback', async () => {
  let encrypted: unknown[] = [];
  let claiming = true;
  const pool = queryPool(async (sql, params = []) => {
    if (sql.includes('INSERT INTO notion_oauth_links')) encrypted = params;
    if (sql.includes('RETURNING owner_key')) {
      if (!claiming) return { rows: [] };
      claiming = false;
      return { rows: [{ owner_key: encrypted[0], state_hash: encrypted[1], sealed_payload: encrypted[2] }] };
    }
    return { rows: [] };
  });
  let calls = 0;
  const http: typeof fetch = async () => { calls += 1; return new Response('', { status: 401 }); };
  const onboarding = new NotionOnboarding(pool, key, options, http);
  const state = await start(onboarding);
  await assert.rejects(onboarding.complete({ state, code: 'valid-but-inactive' }, (identity) => {
    assert.deepEqual(identity, first);
    return false;
  }), hasReason('inactive'));
  await assert.rejects(onboarding.complete({ state, code: 'replayed' }, acceptAll), hasReason('invalid-state'));
  assert.equal(calls, 0);
});

function syntheticNotion() {
  const descriptors = [
    { title: 'brAIn Meetings', source: sources.meeting, date: 'When' },
    { title: 'brAIn Tasks', source: sources.task, date: 'Due' },
    { title: 'brAIn Notes', source: sources.note },
    { title: 'brAIn People', source: sources.person },
  ].map((kind) => ({ ...kind, database: randomUUID() }));
  const calls = { exchange: 0, refresh: 0, read: 0 };
  const mockFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    assert.equal(url.origin, 'https://api.notion.com');
    assert.equal(init?.redirect, 'error');
    assert.equal(headers.get('notion-version'), '2026-03-11');

    if (url.pathname === '/v1/oauth/token') {
      assert.equal(init?.method, 'POST');
      assert.equal(headers.get('authorization'), `Basic ${Buffer.from(`${options.clientId}:${options.clientSecret}`).toString('base64')}`);
      const body = JSON.parse(String(init.body));
      const refresh = body.grant_type === 'refresh_token';
      const existingPages = body.code === 'existing-pages';
      if (refresh) {
        calls.refresh += 1;
        assert.deepEqual(body, { grant_type: 'refresh_token', refresh_token: refreshSecret });
      } else {
        calls.exchange += 1;
        assert.deepEqual(body, { grant_type: 'authorization_code', code: body.code, redirect_uri: options.redirectUri });
      }
      return Response.json({ token_type: 'bearer', access_token: refresh ? refreshedSecret : fakeSecret,
        refresh_token: refresh ? `${refreshSecret}_replacement` : refreshSecret, workspace_id: ids.workspace,
        bot_id: ids.bot, duplicated_template_id: existingPages || refresh ? null : ids.root });
    }

    calls.read += 1;
    assert.equal(headers.get('authorization'), `Bearer ${fakeSecret}`);
    if (url.pathname === `/v1/pages/${ids.root}`) return Response.json({ object: 'page', id: ids.root, in_trash: false });
    if (url.pathname === `/v1/blocks/${ids.root}/children`) return Response.json({ has_more: false, next_cursor: null,
      results: descriptors.map(({ title, database }) => ({ id: database, type: 'child_database', child_database: { title } })) });

    const resourceId = url.pathname.split('/').at(-1);
    const descriptor = descriptors.find(({ database, source }) => database === resourceId || source === resourceId);
    assert.ok(descriptor, 'Provisioning must remain under the duplicated template root');
    if (url.pathname.startsWith('/v1/databases/')) return Response.json({ object: 'database', id: descriptor.database,
      title: [{ plain_text: descriptor.title }], in_trash: false, parent: { type: 'page_id', page_id: ids.root },
      data_sources: [{ id: descriptor.source }] });

    const properties: Record<string, object> = { Name: { type: 'title' }, Details: { type: 'rich_text' }, 'brAIn Action ID': { type: 'rich_text' } };
    if (descriptor.source === sources.person) properties.Aliases = { type: 'rich_text' };
    if (descriptor.date) {
      properties[descriptor.date] = { type: 'date' };
      properties.Status = { type: 'select', select: { options: ['Open', 'Done', 'Cancelled'].map((name) => ({ name })) } };
      properties.People = { type: 'relation', relation: { data_source_id: sources.person, type: 'single_property', single_property: {} } };
    }
    return Response.json({ object: 'data_source', id: descriptor.source,
      parent: { type: 'database_id', database_id: descriptor.database }, properties });
  };
  return { mockFetch, calls };
}

interface FakeLink {
  owner_key: string; state_hash: string; stage: string; sealed_payload: Buffer; confirmation_hash: string | null; expires_at: number;
}
// SQL boundary fake: no credentials or commands leave this process. Native tests below cover PostgreSQL locking.
function memoryPool() {
  const links = new Map<string, FakeLink>();
  const connections = new Map<string, { sealed_credentials: Buffer }>();
  const resources = new Map<string, string>();
  let now = 0;
  let mutations = 0;
  let snapshot: { links: Map<string, FakeLink>; connections: typeof connections; resources: typeof resources } | undefined;
  const restore = <T>(target: Map<string, T>, original: Map<string, T>) => { target.clear(); for (const [id, row] of original) target.set(id, row); };
  const query = async (raw: string, values: unknown[] = []) => {
    const sql = raw.replace(/\s+/gu, ' ').trim();
    const a = String(values[0]);
    const result = (rows: unknown[] = [], rowCount = rows.length) => ({ rows, rowCount });
    if (sql === 'BEGIN') {
      snapshot = { links: new Map([...links].map(([id, row]) => [id, { ...row }])), connections: new Map(connections), resources: new Map(resources) };
      return result();
    }
    if (sql === 'COMMIT') { snapshot = undefined; return result(); }
    if (sql === 'ROLLBACK') {
      if (snapshot) { restore(links, snapshot.links); restore(connections, snapshot.connections); restore(resources, snapshot.resources); }
      snapshot = undefined;
      return result();
    }
    if (sql.startsWith('SELECT pg_advisory_xact_lock')) return result();
    if (sql.startsWith('SELECT sealed_credentials FROM notion_connections')) return result(connections.has(a) ? [connections.get(a)!] : []);
    if (sql.startsWith('SELECT owner_key, state_hash')) {
      const row = sql.includes('WHERE state_hash') ? [...links.values()].find((link) => link.state_hash === a) : links.get(a);
      if (!row || (sql.includes("stage = 'awaiting_telegram'") && (row.stage !== 'awaiting_telegram' || row.expires_at <= now))
        || (sql.includes('confirmation_hash = $2') && row.confirmation_hash !== values[1])) return result();
      return result([{ ...row, unexpired: row.expires_at > now }]);
    }
    if (sql.startsWith('INSERT INTO notion_oauth_links')) {
      links.set(a, { owner_key: a, state_hash: String(values[1]), stage: 'awaiting_oauth', sealed_payload: values[2] as Buffer, confirmation_hash: null, expires_at: now + 600_000 });
      mutations += 1;
      return result([], 1);
    }
    if (sql.startsWith("UPDATE notion_oauth_links SET stage = 'exchanging'")) {
      const row = [...links.values()].find((link) => link.state_hash === a && link.stage === 'awaiting_oauth' && link.expires_at > now);
      if (!row) return result();
      row.stage = 'exchanging'; mutations += 1;
      return result([{ ...row }]);
    }
    if (sql.startsWith("UPDATE notion_oauth_links SET stage = 'awaiting_telegram'")) {
      const row = links.get(a);
      if (!row || row.state_hash !== values[1] || row.stage !== 'exchanging' || row.expires_at <= now) return result();
      Object.assign(row, { stage: 'awaiting_telegram', confirmation_hash: values[2], sealed_payload: values[3], expires_at: now + 600_000 });
      mutations += 1;
      return result([], 1);
    }
    if (sql.startsWith('DELETE FROM notion_oauth_links')) {
      let count = 0;
      for (const [owner, row] of links) {
        const matching = sql.includes('WHERE owner_key') ? owner === a && (values[1] === undefined || row.state_hash === values[1])
          : sql.includes('WHERE state_hash') ? row.state_hash === a && (sql.includes("stage = 'exchanging'") ? row.stage === 'exchanging' : row.stage === 'awaiting_oauth')
            : row.expires_at <= now;
        if (matching) { links.delete(owner); count += 1; }
      }
      mutations += count;
      return result([], count);
    }
    if (sql.startsWith('INSERT INTO notion_connections')) {
      connections.set(a, { sealed_credentials: values[1] as Buffer }); mutations += 1; return result([], 1);
    }
    if (sql.startsWith('DELETE FROM notion_connections')) {
      const removed = connections.delete(a);
      for (const [resource, owner] of resources) if (owner === a) resources.delete(resource);
      mutations += Number(removed); return result([], Number(removed));
    }
    if (sql.startsWith('DELETE FROM notion_connection_resources')) {
      for (const [resource, owner] of resources) if (owner === a) resources.delete(resource);
      return result();
    }
    if (sql.startsWith('INSERT INTO notion_connection_resources')) {
      for (const resource of values[0] as string[]) {
        if (resources.has(resource)) throw Object.assign(new Error('synthetic unique violation'), { code: '23505' });
        resources.set(resource, String(values[1]));
      }
      return result();
    }
    throw new Error(`Unimplemented fake SQL: ${sql}`);
  };
  return { pool: queryPool(query), links, connections, advance: (ms: number) => { now += ms; }, mutations: () => mutations };
}

function makeLegacyPending(row: FakeLink) {
  const sealingKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn Notion OAuth sealing v1', 32));
  const aad = Buffer.from(JSON.stringify(['link', row.owner_key, row.state_hash]));
  const decipher = createDecipheriv('aes-256-gcm', sealingKey, row.sealed_payload.subarray(0, 12));
  decipher.setAAD(aad); decipher.setAuthTag(row.sealed_payload.subarray(12, 28));
  const payload = JSON.parse(Buffer.concat([decipher.update(row.sealed_payload.subarray(28)), decipher.final()]).toString('utf8'));
  delete payload.confirmationCode; delete payload.identity;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', sealingKey, iv); cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
  row.sealed_payload = Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
}

test('repeated connect and browser callback recover one encrypted confirmation with its original expiry', async () => {
  const db = memoryPool();
  const notion = syntheticNotion();
  const onboarding = new NotionOnboarding(db.pool, key, options, notion.mockFetch);
  const state = await start(onboarding);
  const completed = await onboarding.complete({ state, code: 'provider-code' }, acceptAll);
  assert.equal(completed.kind, 'fresh');
  assert.deepEqual(completed.identity, first);
  const row = [...db.links.values()][0]!;
  assert.ok(!row.sealed_payload.includes(completed.confirmationCode) && !row.sealed_payload.includes(fakeSecret));
  const saved = { ...row };
  const mutations = db.mutations();
  db.advance(300_000);
  for (let i = 0; i < 2; i += 1) {
    assert.deepEqual(await onboarding.begin(first), { kind: 'awaiting_confirmation', confirmationCode: completed.confirmationCode });
    assert.deepEqual(await onboarding.complete({ state, code: 'provider-code' }, acceptAll), { ...completed, kind: 'resumed' });
  }
  assert.deepEqual(row, saved);
  assert.equal(db.mutations(), mutations);
  assert.equal(notion.calls.exchange, 1);
  await assert.rejects(onboarding.complete({ state, code: 'provider-code' }, () => false), hasReason('inactive'));
  await assert.rejects(onboarding.confirm(second, completed.confirmationCode), hasReason('invalid-code'));
  await assert.rejects(onboarding.confirm({ ...first, senderId: '202' }, completed.confirmationCode), hasReason('invalid-code'));
  await assert.rejects(onboarding.confirm(first, completed.confirmationCode, [sources.person]), hasReason('overlap'));
  assert.equal(await onboarding.get(first), null);
  await onboarding.confirm(first, completed.confirmationCode);
  const confirmedMutations = db.mutations();
  await assert.rejects(onboarding.confirm(first, completed.confirmationCode), hasReason('invalid-code'));
  await assert.rejects(onboarding.complete({ state, code: 'provider-code' }, acceptAll), hasReason('invalid-state'));
  assert.deepEqual(await onboarding.begin(first), { kind: 'connected' });
  assert.equal(db.mutations(), confirmedMutations);
  assert.equal(notion.calls.exchange, 1);
  assert.equal(await onboarding.disconnect(first), true);
  assert.match(await start(onboarding), /^[A-Za-z0-9_-]{43}$/);
});

test('connect while an OAuth exchange is in flight preserves its state and pending confirmation', async () => {
  const db = memoryPool();
  const notion = syntheticNotion();
  let release!: () => void;
  let claimed!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const exchanging = new Promise<void>((resolve) => { claimed = resolve; });
  const http: typeof fetch = async (url, init) => { claimed(); await waiting; return notion.mockFetch(url, init); };
  const onboarding = new NotionOnboarding(db.pool, key, options, http);
  const state = await start(onboarding);
  const completion = onboarding.complete({ state, code: 'provider-code' }, acceptAll);
  await exchanging;
  const before = { ...[...db.links.values()][0]! };
  const mutations = db.mutations();
  try {
    assert.deepEqual(await onboarding.begin(first), { kind: 'exchanging' });
    assert.deepEqual([...db.links.values()][0], before);
    assert.equal(db.mutations(), mutations);
  } finally { release(); }
  const completed = await completion;
  assert.deepEqual(await onboarding.begin(first), { kind: 'awaiting_confirmation', confirmationCode: completed.confirmationCode });
  assert.equal(notion.calls.exchange, 1);
});

test('confirmation expires without renewal from connect or browser refresh and expired pending state can restart', async () => {
  const db = memoryPool();
  const notion = syntheticNotion();
  const onboarding = new NotionOnboarding(db.pool, key, options, notion.mockFetch);
  const state = await start(onboarding);
  const completed = await onboarding.complete({ state, code: 'provider-code' }, acceptAll);
  db.advance(599_999);
  assert.equal((await onboarding.begin(first)).kind, 'awaiting_confirmation');
  await onboarding.complete({ state, code: 'provider-code' }, acceptAll);
  db.advance(1);
  await assert.rejects(onboarding.confirm(first, completed.confirmationCode), hasReason('invalid-code'));
  await assert.rejects(onboarding.complete({ state, code: 'provider-code' }, acceptAll), hasReason('invalid-state'));
  assert.equal(await onboarding.get(first), null);
  const nextState = await start(onboarding);
  assert.notEqual(nextState, state);
  assert.equal(notion.calls.exchange, 1);
});

test('legacy encrypted pending credentials survive reconnect and retain their manual one-use command', async () => {
  const db = memoryPool();
  const notion = syntheticNotion();
  const onboarding = new NotionOnboarding(db.pool, key, options, notion.mockFetch);
  const state = await start(onboarding);
  const completed = await onboarding.complete({ state, code: 'provider-code' }, acceptAll);
  const row = [...db.links.values()][0]!;
  makeLegacyPending(row);
  const before = { ...row };
  assert.deepEqual(await onboarding.begin(first), { kind: 'awaiting_confirmation' });
  assert.deepEqual(row, before);
  await assert.rejects(onboarding.complete({ state, code: 'provider-code' }, acceptAll), hasReason('invalid-state'));
  await onboarding.confirm(first, completed.confirmationCode);
  assert.equal((await onboarding.get(first))?.token, fakeSecret);
  await assert.rejects(onboarding.confirm(first, completed.confirmationCode), hasReason('invalid-code'));
});

test('legacy active-plus-pending state cannot replace an existing connection without disconnect', async () => {
  const db = memoryPool();
  const notion = syntheticNotion();
  const onboarding = new NotionOnboarding(db.pool, key, options, notion.mockFetch);
  const state = await start(onboarding);
  const completed = await onboarding.complete({ state, code: 'provider-code' }, acceptAll);
  const pending = { ...[...db.links.values()][0]! };
  await onboarding.confirm(first, completed.confirmationCode);
  db.links.set(pending.owner_key, pending);
  const before = [...db.connections.values()][0]!.sealed_credentials;
  const mutations = db.mutations();
  assert.deepEqual(await onboarding.begin(first), { kind: 'connected' });
  await assert.rejects(onboarding.confirm(first, completed.confirmationCode), hasReason('invalid-code'));
  assert.deepEqual([...db.connections.values()][0]!.sealed_credentials, before);
  assert.equal(db.mutations(), mutations);
  assert.equal(notion.calls.exchange, 1);
});

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
if (nativeUrl) {
  test('native Postgres consumes OAuth and Telegram codes once, seals credentials, rejects overlap, and rotates under lock', async () => {
    const schema = `test_notion_oauth_${randomUUID().replaceAll('-', '')}`;
    const ownerPool = new pg.Pool({ connectionString: nativeUrl });
    const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
    try {
      await ownerPool.query(`CREATE SCHEMA ${schema}`);
      await pool.query(await readFile(new URL('../../migrations/006_notion_connections.sql', import.meta.url), 'utf8'));
      const notion = syntheticNotion();
      const onboarding = new NotionOnboarding(pool, key, options, notion.mockFetch);
      const oldFirstState = await start(onboarding);
      const firstState = await start(onboarding);
      await assert.rejects(onboarding.complete({ state: oldFirstState, code: 'old' }, acceptAll), hasReason('invalid-state'));
      const requests = await Promise.allSettled([
        onboarding.complete({ state: firstState, code: 'fresh' }, acceptAll),
        onboarding.complete({ state: firstState, code: 'replay' }, acceptAll),
      ]);
      const firstCode = requests.find((result) => result.status === 'fulfilled' && result.value.kind === 'fresh');
      assert.ok(firstCode && firstCode.status === 'fulfilled');
      const pendingBefore = (await pool.query('SELECT expires_at, sealed_payload FROM notion_oauth_links')).rows;
      assert.deepEqual(await onboarding.begin(first), { kind: 'awaiting_confirmation', confirmationCode: firstCode.value.confirmationCode });
      assert.deepEqual(await onboarding.complete({ state: firstState, code: 'fresh' }, acceptAll), { ...firstCode.value, kind: 'resumed' });
      assert.deepEqual((await pool.query('SELECT expires_at, sealed_payload FROM notion_oauth_links')).rows, pendingBefore);
      assert.equal(notion.calls.exchange, 1);
      assert.equal(notion.calls.read, 10);
      assert.equal(await onboarding.get(first), null);
      await assert.rejects(onboarding.confirm(second, firstCode.value.confirmationCode), hasReason('invalid-code'));
      await assert.rejects(onboarding.confirm(first, firstCode.value.confirmationCode, [sources.person]), hasReason('overlap'));

      const secondState = await start(onboarding, second);
      const secondCode = await onboarding.complete({ state: secondState, code: 'another-owner-same-data' }, acceptAll);
      const confirmations = await Promise.allSettled([
        onboarding.confirm(first, firstCode.value.confirmationCode), onboarding.confirm(second, secondCode.confirmationCode),
      ]);
      assert.equal(confirmations.filter((result) => result.status === 'fulfilled').length, 1);
      const denied = confirmations.find((result) => result.status === 'rejected');
      assert.ok(denied && hasReason('overlap')(denied.reason));
      const owner = confirmations[0]?.status === 'fulfilled' ? first : second;
      const outsider = owner === first ? second : first;
      const usedCode = owner === first ? firstCode.value.confirmationCode : secondCode.confirmationCode;
      assert.deepEqual(await onboarding.get(owner), { token: fakeSecret, rootPageId: ids.root, dataSourceIds: sources });
      assert.equal(await onboarding.get(outsider), null);
      await assert.rejects(onboarding.confirm(owner, usedCode), hasReason('invalid-code'));

      const { rows } = await pool.query<{ sealed_credentials: Buffer }>('SELECT sealed_credentials FROM notion_connections');
      assert.ok(!rows[0]?.sealed_credentials.includes(fakeSecret) && !rows[0]?.sealed_credentials.includes(refreshSecret));
      const rotated = await Promise.all([onboarding.refresh(owner, fakeSecret), onboarding.refresh(owner, fakeSecret)]);
      assert.equal(notion.calls.refresh, 1);
      assert.deepEqual(rotated.map((value) => value?.token), [refreshedSecret, refreshedSecret]);

      assert.deepEqual(await onboarding.begin(owner), { kind: 'connected' });
      assert.equal((await onboarding.get(owner))?.token, refreshedSecret);
      assert.equal(await onboarding.disconnect(owner), true);
      assert.equal(await onboarding.get(owner), null);
      assert.equal((await pool.query('SELECT resource_key FROM notion_connection_resources')).rowCount, 0);
      const unsupportedState = await start(onboarding, owner);
      const readBeforeFailure = notion.calls.read;
      await assert.rejects(onboarding.complete({ state: unsupportedState, code: 'existing-pages' }, acceptAll), hasReason('template'));
      assert.equal(notion.calls.read, readBeforeFailure);
      assert.equal(await onboarding.get(owner), null);
      await assert.rejects(onboarding.complete({ state: unsupportedState, code: 'retry' }, acceptAll), hasReason('invalid-state'));
      const expiredState = await start(onboarding, owner);
      await pool.query("UPDATE notion_oauth_links SET expires_at = statement_timestamp() - interval '1 second'");
      await assert.rejects(onboarding.complete({ state: expiredState, code: 'expired' }, acceptAll), hasReason('invalid-state'));
      await onboarding.purge();
      assert.equal((await pool.query('SELECT owner_key FROM notion_oauth_links')).rowCount, 0);
      const racingState = await start(onboarding, owner);
      const racingCode = await onboarding.complete({ state: racingState, code: 'race-confirm-connect' }, acceptAll);
      const [resumed] = await Promise.all([onboarding.begin(owner), onboarding.confirm(owner, racingCode.confirmationCode)]);
      assert.ok(resumed.kind === 'awaiting_confirmation' || resumed.kind === 'connected');
      assert.deepEqual(await onboarding.begin(owner), { kind: 'connected' });
    } finally {
      await pool.end();
      await ownerPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await ownerPool.end();
    }
  });
}
