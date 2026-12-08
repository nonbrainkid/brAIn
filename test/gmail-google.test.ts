import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import type { ChannelEvent } from '../src/channels.js';
import { gmailSettings } from '../src/config.js';
import { GoogleApi, GoogleApiError } from '../src/google-api.js';
import { googleConnectionCommand } from '../src/google-commands.js';
import { GOOGLE_EMAIL_SCOPE, GOOGLE_GMAIL_READONLY_SCOPE, GOOGLE_GMAIL_SEND_SCOPE, GOOGLE_SCOPES, GoogleOnboarding } from '../src/google-oauth.js';

const raw = Buffer.from('To: a@example.com\r\n\r\nhello world body').toString('base64url');
const granted = [...GOOGLE_SCOPES, GOOGLE_GMAIL_SEND_SCOPE, GOOGLE_EMAIL_SCOPE];

function api(scopes: readonly string[] | undefined, request: typeof fetch) {
  return new GoogleApi({ accessToken: async () => 'tok', ...(scopes ? { scopes: async () => scopes } : {}), request });
}

test('sendGmail posts the base64url message and thread id to users.messages.send and returns the ids', async () => {
  let seen: { url: string; body: Record<string, unknown>; auth: string | null } | undefined;
  const result = await api(granted, async (input, init) => {
    seen = { url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown>, auth: new Headers(init?.headers).get('authorization') };
    return Response.json({ id: 'msg1', threadId: 'thr1', labelIds: ['SENT'] });
  }).sendGmail(raw, 'thr0');
  assert.deepEqual(result, { id: 'msg1', threadId: 'thr1' });
  assert.equal(seen!.url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
  assert.deepEqual(seen!.body, { raw, threadId: 'thr0' });
  assert.equal(seen!.auth, 'Bearer tok');
});

test('sendGmail without gmail.send never calls Google, and rejects malformed input', async () => {
  let calls = 0;
  const request: typeof fetch = async () => { calls++; return Response.json({ id: 'a', threadId: 'b' }); };
  for (const scopes of [[...GOOGLE_SCOPES], undefined, [GOOGLE_GMAIL_READONLY_SCOPE]]) {
    await assert.rejects(api(scopes, request).sendGmail(raw), (error: unknown) => error instanceof GoogleApiError && error.reason === 'scope');
  }
  await assert.rejects(api(granted, request).sendGmail('not base64url!!'), (error: unknown) => error instanceof GoogleApiError && error.reason === 'invalid');
  await assert.rejects(api(granted, request).sendGmail(raw, 'bad thread'), (error: unknown) => error instanceof GoogleApiError && error.reason === 'invalid');
  assert.equal(calls, 0);
  await assert.rejects(api(granted, async () => new Response('{}', { status: 403 })).sendGmail(raw),
    (error: unknown) => error instanceof GoogleApiError && error.status === 403);
});

test('the account email comes from userinfo only with its non-sensitive scope', async () => {
  let calls = 0;
  const request: typeof fetch = async () => { calls++; return Response.json({ email: 'Me@Example.org', email_verified: true }); };
  assert.equal(await api(granted, request).readAccountEmail(), 'me@example.org');
  assert.equal(await api([...GOOGLE_SCOPES, GOOGLE_GMAIL_SEND_SCOPE], request).readAccountEmail(), null);
  assert.equal(calls, 1);
  assert.equal(await api(granted, async () => new Response('', { status: 500 })).readAccountEmail(), null);
});

test('reading a thread needs gmail.readonly, skips sent messages and decodes the plain text part', async () => {
  const body = (text: string) => Buffer.from(text).toString('base64url');
  const thread = { messages: [
    { id: 'm1', labelIds: ['SENT'], internalDate: '1', payload: { headers: [{ name: 'From', value: 'me@example.org' }] } },
    { id: 'm2', labelIds: ['INBOX'], internalDate: '1764000000000', payload: { mimeType: 'multipart/alternative',
      headers: [{ name: 'From', value: 'Studio <a@studio.example>' }, { name: 'Subject', value: 'Re: Запрос' }, { name: 'Message-ID', value: '<x@y>' }],
      parts: [{ mimeType: 'text/html', body: { data: body('<b>no</b>') } }, { mimeType: 'text/plain', body: { data: body('Цена 85000 ₸') } }] } },
  ] };
  const urls: string[] = [];
  const messages = await api([...GOOGLE_SCOPES, GOOGLE_GMAIL_READONLY_SCOPE], async (input) => { urls.push(String(input)); return Response.json(thread); }).readGmailThread('thr1');
  assert.deepEqual(messages.map(({ id, from, text }) => [id, from, text]), [['m2', 'Studio <a@studio.example>', 'Цена 85000 ₸']]);
  assert.match(urls[0]!, /\/gmail\/v1\/users\/me\/threads\/thr1\?format=full$/u);
  await assert.rejects(api(granted, async () => Response.json(thread)).readGmailThread('thr1'), (error: unknown) => error instanceof GoogleApiError && error.reason === 'scope');
});

test('GMAIL flags are off unless exactly "true", and reading replies needs sending', () => {
  assert.deepEqual(gmailSettings({}), { sendEnabled: false, readRepliesEnabled: false, sendsPerDay: 20 });
  assert.equal(gmailSettings({ GMAIL_SEND_ENABLED: 'yes' }).sendEnabled, false);
  assert.deepEqual(gmailSettings({ GMAIL_SEND_ENABLED: 'true' }), { sendEnabled: true, readRepliesEnabled: false, sendsPerDay: 20 });
  assert.equal(gmailSettings({ GMAIL_READ_REPLIES_ENABLED: 'true' }).readRepliesEnabled, false);
  assert.equal(gmailSettings({ GMAIL_SEND_ENABLED: 'true', GMAIL_READ_REPLIES_ENABLED: 'true' }).readRepliesEnabled, true);
});

test('/google-gmail asks for exactly the send scopes, only when the flag is on, and the default connection never includes Gmail', async () => {
  const calls: Array<{ forced: boolean; extras: readonly string[] }> = [];
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('redirect_uri', 'https://app.example.com/oauth/google/callback');
  const onboarding = { begin: async (_identity: unknown, forced = false, extras: readonly string[] = []) => {
    calls.push({ forced, extras });
    return { kind: 'authorize' as const, url: url.href };
  }, confirm: async () => undefined, disconnect: async () => true };
  const event = (body: string): ChannelEvent => ({ provider: 'telegram', accountId: 'bot', senderId: '5', chatId: '5', eventId: '1',
    receivedAt: new Date(0).toISOString(), provenance: 'direct', input: { kind: 'text', text: body } });
  const base = { onboarding, isActive: async () => true, checkLease: async () => undefined };
  assert.equal(await googleConnectionCommand(event('/google-gmail'), base), null);
  assert.equal(await googleConnectionCommand(event('/google-gmail'), { ...base, gmail: { sendEnabled: false, readRepliesEnabled: true } }), null);
  const send = await googleConnectionCommand(event('/google-gmail'), { ...base, gmail: { sendEnabled: true, readRepliesEnabled: false } });
  assert.match(send!.text, /отправлять письма/u);
  assert.equal(await googleConnectionCommand(event('/google-gmail-read'), { ...base, gmail: { sendEnabled: true, readRepliesEnabled: false } }), null);
  await googleConnectionCommand(event('/google-gmail-read'), { ...base, gmail: { sendEnabled: true, readRepliesEnabled: true } });
  await googleConnectionCommand(event('/google'), { ...base, gmail: { sendEnabled: true, readRepliesEnabled: true } });
  assert.deepEqual(calls, [
    { forced: true, extras: [GOOGLE_GMAIL_SEND_SCOPE, GOOGLE_EMAIL_SCOPE] },
    { forced: true, extras: [GOOGLE_GMAIL_READONLY_SCOPE] },
    { forced: false, extras: [] },
  ]);
});

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
if (nativeUrl) {
  test('incremental authorization adds Gmail scopes to the consent URL only on request and keeps include_granted_scopes', async () => {
    const schema = `test_gmail_oauth_${randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Pool({ connectionString: nativeUrl });
    const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      for (const name of ['017_google_workspace', '050_google_connected_at']) await pool.query(await readFile(new URL(`../../migrations/${name}.sql`, import.meta.url), 'utf8'));
      const onboarding = new GoogleOnboarding(pool, Buffer.alloc(32, 3), { clientId: 'test.apps.googleusercontent.com', clientSecret: 'dummySecret',
        redirectUri: 'http://127.0.0.1:3000/oauth/google/callback' });
      const scopeOf = (start: Awaited<ReturnType<GoogleOnboarding['begin']>>) => {
        assert.equal(start.kind, 'authorize');
        const params = new URL((start as { url: string }).url).searchParams;
        assert.equal(params.get('include_granted_scopes'), 'true');
        return params.get('scope')!.split(' ');
      };
      const plain = scopeOf(await onboarding.begin({ accountId: 'bot', senderId: '71' }));
      assert.ok(!plain.some((scope) => scope.includes('gmail')) && !plain.includes(GOOGLE_EMAIL_SCOPE));
      const sendScopes = scopeOf(await onboarding.begin({ accountId: 'bot', senderId: '71' }, true, [GOOGLE_GMAIL_SEND_SCOPE, GOOGLE_EMAIL_SCOPE]));
      assert.ok(sendScopes.includes(GOOGLE_GMAIL_SEND_SCOPE) && sendScopes.includes(GOOGLE_EMAIL_SCOPE) && !sendScopes.includes(GOOGLE_GMAIL_READONLY_SCOPE));
      for (const scope of GOOGLE_SCOPES) assert.ok(sendScopes.includes(scope));
      const again = scopeOf(await onboarding.begin({ accountId: 'bot', senderId: '71' }, true, [GOOGLE_GMAIL_SEND_SCOPE, GOOGLE_EMAIL_SCOPE]));
      assert.deepEqual(again, sendScopes);
      const readScopes = scopeOf(await onboarding.begin({ accountId: 'bot', senderId: '71' }, true, [GOOGLE_GMAIL_READONLY_SCOPE]));
      assert.ok(readScopes.includes(GOOGLE_GMAIL_READONLY_SCOPE) && !readScopes.includes(GOOGLE_GMAIL_SEND_SCOPE));
      await assert.rejects(onboarding.begin({ accountId: 'bot', senderId: '71' }, true, ['https://mail.google.com/']));
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  });
}
