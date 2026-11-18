import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import type { ChannelEvent } from '../src/channels.js';
import { GoogleApiError } from '../src/google-api.js';
import { googleConnectionCommand } from '../src/google-commands.js';
import { GOOGLE_SCOPES, GoogleOnboarding, GoogleOAuthError, validateGoogleOAuthOptions } from '../src/google-oauth.js';
import { JobLeaseLostError } from '../src/job-lease.js';

const owner = { provider: 'telegram' as const, accountId: 'bot1', senderId: '81111' };
const otherChat = { ...owner, senderId: '81112' };
const options = { clientId: 'test.apps.googleusercontent.com', clientSecret: 'dummySecret',
  redirectUri: 'http://127.0.0.1:3000/oauth/google/callback' };

test('Google OAuth configuration permits the callback on loopback and HTTPS', () => {
  validateGoogleOAuthOptions(options);
  validateGoogleOAuthOptions({ ...options, redirectUri: 'https://app.example.com/oauth/google/callback' });
  for (const redirectUri of [
    'http://app.example.com/oauth/google/callback', 'http://127.0.0.1:3000/elsewhere',
    'https://app.example.com/oauth/google/callback?return=unsafe', 'https://user@app.example.com/oauth/google/callback',
  ]) assert.throws(() => validateGoogleOAuthOptions({ ...options, redirectUri }), /Invalid Google OAuth redirect/u);
});

test('Google chat commands match only the private direct owner, including a manual WhatsApp confirmation', async () => {
  const calls: string[] = [];
  const setup = {
    onboarding: {
      begin: async () => ({ kind: 'awaiting_confirmation' as const, confirmationCode: 'testCode12345678' }),
      confirm: async (identity: { provider?: string }, code: string) => { calls.push(`${identity.provider}:${code}`); },
      disconnect: async () => { calls.push('disconnect'); return true; },
    },
    isActive: async () => true,
    checkLease: async () => { calls.push('lease'); },
  };
  const event: ChannelEvent = { ...owner, chatId: owner.senderId, eventId: '1', receivedAt: new Date(0).toISOString(),
    provenance: 'direct', input: { kind: 'text', text: '/google' } };
  assert.equal((await googleConnectionCommand(event, setup))?.buttons?.[0]?.data, 'gc:testCode12345678');
  assert.equal((await googleConnectionCommand({ ...event, chatId: 'group' }, setup))?.buttons, undefined);
  assert.equal((await googleConnectionCommand({ ...event, provenance: 'forwarded' }, setup))?.buttons, undefined);
  assert.equal(await googleConnectionCommand({ ...event, input: { kind: 'text', text: '/settings' } }, setup), null);
  assert.match((await googleConnectionCommand({ ...event, provider: 'whatsapp', senderId: '123@c.us', chatId: '123@c.us',
    input: { kind: 'text', text: '/google testCode12345678' } }, setup))?.text ?? '', /Google подключён/u);
  assert.match((await googleConnectionCommand({ ...event, input: { kind: 'text', text: '/google-disconnect' } }, setup))?.text ?? '', /отключена/u);
  assert.deepEqual(calls, ['lease', 'lease', 'whatsapp:testCode12345678', 'lease', 'disconnect']);
});

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
if (nativeUrl) {
  test('native Google OAuth enforces PKCE and owner confirmation, refreshes once and binds journal writes to one grant', async () => {
    const schema = `test_google_oauth_${randomUUID().replaceAll('-', '')}`;
    const ownerPool = new pg.Pool({ connectionString: nativeUrl });
    const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
    const key = Buffer.alloc(32, 19);
    let now = Date.now();
    let exchangeCount = 0;
    let refreshCount = 0;
    let taskCreates = 0;
    let docCreates = 0;
    let firstChallenge = '';
    let taskTimeout = false;
    let uploadedFile: { id: string; name: string; mimeType: string; appProperties: Record<string, string> } | undefined;
    const originalAccess = 'example_access';
    const refreshSecret = 'example_refresh';
    const newAccess = 'example_rotated';
    const request: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 'oauth2.googleapis.com') {
        assert.equal(url.pathname, '/token');
        const form = new URLSearchParams(String(init?.body));
        assert.equal(form.get('client_secret'), options.clientSecret);
        const grant = form.get('grant_type');
        if (grant === 'authorization_code') {
          exchangeCount++;
          const verifier = form.get('code_verifier');
          assert.ok(verifier);
          if (exchangeCount === 1) assert.equal(createHash('sha256').update(verifier).digest('base64url'), firstChallenge);
          const scope = form.get('code') === 'partial-consent' ? GOOGLE_SCOPES[0] : GOOGLE_SCOPES.join(' ');
          return Response.json({ access_token: originalAccess, refresh_token: refreshSecret, expires_in: 3600, token_type: 'Bearer', scope });
        }
        assert.equal(form.get('refresh_token'), refreshSecret);
        refreshCount++;
        return Response.json({ access_token: newAccess, expires_in: 3600, token_type: 'Bearer' });
      }
      const token = new Headers(init?.headers).get('authorization');
      assert.ok(token === `Bearer ${originalAccess}` || token === `Bearer ${newAccess}`);
      if (url.pathname === '/upload/drive/v3/files') {
        docCreates++;
        const match = /"brAInOperation":"([a-f0-9]{64})"/u.exec(String(init?.body));
        assert.ok(match?.[1]);
        uploadedFile = { id: 'doc-1', name: 'Recovered doc', mimeType: 'application/vnd.google-apps.document',
          appProperties: { brAInNote: '1', brAInOperation: match[1] } };
        throw new Error('connection interrupted after insert');
      }
      if (url.hostname === 'docs.googleapis.com') {
        return Response.json({ documentId: uploadedFile?.id, revisionId: 'rev1', body: { content: [] } });
      }
      if (url.pathname === '/drive/v3/files') return Response.json({ files: uploadedFile ? [uploadedFile] : [] });
      if (url.pathname === '/drive/v3/files/doc-1') return Response.json(uploadedFile);
      if (url.pathname.endsWith('/calendar/v3/calendars/primary/events')) return Response.json({ items: [] });
      if (init?.method === 'POST') {
        taskCreates++;
        if (taskTimeout) throw new Error('unknown provider outcome');
      }
      return Response.json({ id: 'task-1', title: 'A task', status: 'needsAction', due: '2026-11-20T00:00:00.000Z' });
    };
    const app = new GoogleOnboarding(pool, key, options, request, () => now);
    const active = () => true;

    async function stateFor(identity = owner) {
      const value = await app.begin(identity);
      assert.equal(value.kind, 'authorize');
      const url = new URL(value.url);
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(url.searchParams.get('access_type'), 'offline');
      if (!firstChallenge) firstChallenge = url.searchParams.get('code_challenge')!;
      return url.searchParams.get('state')!;
    }

    try {
      await ownerPool.query(`CREATE SCHEMA ${schema}`);
      await pool.query(await readFile(new URL('../../migrations/017_google_workspace.sql', import.meta.url), 'utf8'));
      const state = await stateFor();
      assert.equal(await stateFor(), state);
      const linked = await app.complete({ state, code: 'code-1' }, active);
      assert.equal(linked.kind, 'fresh');
      assert.equal(await app.get(owner), null);
      assert.equal(exchangeCount, 1);
      await assert.rejects(app.complete({ state, code: 'another-code' }, active), oauth('invalid-state'));
      assert.equal((await app.complete({ state, code: 'code-1' }, active)).kind, 'resumed');
      assert.equal(exchangeCount, 1);
      await assert.rejects(app.confirm(otherChat, linked.confirmationCode), oauth('invalid-code'));
      await app.confirm(owner, linked.confirmationCode);
      await assert.rejects(app.confirm(owner, linked.confirmationCode), oauth('invalid-code'));
      const { rows: [sealed] } = await pool.query<{ sealed_credentials: Buffer }>('SELECT sealed_credentials FROM google_connections');
      assert.ok(sealed && !sealed.sealed_credentials.includes(originalAccess) && !sealed.sealed_credentials.includes(refreshSecret));

      const workspace = await app.get(owner);
      assert.ok(workspace?.binding);
      now += 3600_000;
      const window = { timeMin: '2026-11-20T00:00:00Z', timeMax: '2026-11-21T00:00:00Z' };
      await Promise.all([workspace.listEvents(window), workspace.listEvents(window)]);
      assert.equal(refreshCount, 1);

      const input = { title: 'A task', due: '2026-11-20' };
      const limited = await app.get(owner, async () => { throw new JobLeaseLostError(); });
      assert.ok(limited);
      await assert.rejects(limited.createTask(input, undefined, 'known-unsent'), JobLeaseLostError);
      assert.equal(taskCreates, 0);
      assert.equal((await workspace.createTask(input, undefined, 'known-unsent')).id, 'task-1');
      assert.equal((await workspace.createTask(input, undefined, 'known-unsent')).id, 'task-1');
      assert.equal((await workspace.findTaskByOperation('known-unsent'))?.id, 'task-1');
      assert.equal(taskCreates, 1);
      taskTimeout = true;
      await assert.rejects(workspace.createTask(input, undefined, 'uncertain'), uncertain);
      await assert.rejects(workspace.createTask(input, undefined, 'uncertain'), uncertain);
      assert.equal(await workspace.findTaskByOperation('uncertain'), null);
      assert.equal(taskCreates, 2);

      const note = { title: 'Recovered doc', body: 'A recovered document' };
      assert.equal((await workspace.createNote(note, 'doc-operation')).id, 'doc-1');
      assert.equal((await workspace.createNote(note, 'doc-operation')).id, 'doc-1');
      assert.equal((await workspace.findNoteByOperation('doc-operation'))?.id, 'doc-1');
      assert.equal(docCreates, 1);

      assert.equal(await app.disconnect(owner), true);
      assert.equal((await pool.query('SELECT * FROM google_creates')).rowCount, 0);
      const partial = await stateFor();
      await assert.rejects(app.complete({ state: partial, code: 'partial-consent' }, active), oauth('scope'));
      assert.equal(await app.get(owner), null);
      const state2 = await stateFor();
      const link2 = await app.complete({ state: state2, code: 'code-2' }, active);
      await app.confirm(owner, link2.confirmationCode);
      assert.notEqual((await app.get(owner))?.binding, workspace.binding);
      await assert.rejects(workspace.listEvents(window), (value: unknown) => value instanceof GoogleApiError && value.reason === 'unlinked');
    } finally {
      await pool.end();
      await ownerPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await ownerPool.end();
    }
  });
}

function oauth(reason: GoogleOAuthError['reason']) {
  return (value: unknown) => value instanceof GoogleOAuthError && value.reason === reason;
}

function uncertain(value: unknown) { return value instanceof GoogleApiError && value.reason === 'uncertain'; }
