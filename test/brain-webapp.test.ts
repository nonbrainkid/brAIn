import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { initDataMaxAgeSeconds, initDataMaxSkewSeconds, maxInitDataLength, verifyInitData } from '../src/brain-webapp-auth.js';
import { brainWebAppSettings } from '../src/config.js';
import { brainWebAppApiCsp, brainWebAppCss, brainWebAppHtml, brainWebAppPageCsp } from '../src/brain-webapp-page.js';
import { brainWebAppBodyLimit, brainWebAppSnapshot, loadBrainWebAppScript, WindowLimiter, type BrainWebAppOptions } from '../src/brain-webapp.js';
import { buildBrainSnapshot } from '../src/brain-view.js';
import { SecondBrain, type NoteDraft, type SecondBrainNote } from '../src/second-brain.js';
import { privacySubject } from '../src/telegram-privacy.js';
import { makeHttp } from '../src/webhook.js';

// Fictitious data only: a made-up bot token, made-up Telegram ids, made-up notes.
const botToken = '123456:TEST-fake-token-for-tests';
const owner = 4242;
const inactive = 5151;
const stranger = 7373;
const now = new Date('2026-12-14T10:00:00.000Z');
const nowSeconds = Math.floor(now.getTime() / 1000);

/** Signs initData the way Telegram does (https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app). */
function sign(fields: Record<string, string>, token = botToken): string {
  const dataCheckString = Object.keys(fields).sort().map((key) => `${key}=${fields[key]}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  return new URLSearchParams({ ...fields, hash: createHmac('sha256', secret).update(dataCheckString).digest('hex') }).toString();
}

function launch(userId: number, extra: Record<string, string> = {}, authDate = nowSeconds - 60): Record<string, string> {
  return { auth_date: String(authDate), query_id: 'AAHfakeQueryId0001',
    user: JSON.stringify({ id: userId, first_name: 'Тест', language_code: 'ru' }), signature: 'fake-signature-value', ...extra };
}

function id(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

const bodyTail = 'ХВОСТ-ПОЛНОГО-ТЕКСТА';

function note(index: number, extra: Partial<SecondBrainNote> = {}): SecondBrainNote {
  const at = `2026-12-0${1 + (index % 9)}T10:00:00.000Z`;
  return {
    id: id(index), status: 'open', title: `Курсовая по ООП ${index}`, source: 'Текст', mode: 'verbatim', format: 'text',
    body: `${'Начало заметки. '.repeat(20)}${bodyTail} ${index}`, receivedAt: at, lastEditedAt: at, ...extra,
  };
}

function fakeStore() {
  const notes = new Map<string, SecondBrainNote[]>([
    [`subject:${owner}`, [
      note(1, { folder: 'Учёба', tags: ['ООП', 'Дедлайн'] }), note(2, { folder: 'учеба', tags: ['ооп'] }),
      note(3, { tags: ['идеи'] }), note(4, { status: 'cancelled', title: 'Закрытая заметка' }),
    ]],
    [`subject:${stranger}`, [note(9, { title: 'Чужая заметка', folder: 'Чужая папка' })]],
  ]);
  const calls: string[] = [];
  const store: BrainWebAppOptions['store'] = {
    brainNotes: async (subject, limit) => {
      calls.push(`brainNotes:${subject}:${limit}`);
      return { notes: (notes.get(subject) ?? []).filter((item) => item.status === 'open'), links: [{ from: id(1), to: id(3) }], truncated: false };
    },
    get: async (subject, noteId) => {
      calls.push(`get:${subject}:${noteId}`);
      return (notes.get(subject) ?? []).find((item) => item.id === noteId) ?? null;
    },
  };
  return { store, calls };
}

function server(overrides: Partial<BrainWebAppOptions> = {}) {
  const { store, calls } = fakeStore();
  const logs: string[] = [];
  const subjects: string[] = [];
  const clock = { now };
  const app = makeHttp({
    accountId: 'test-account', enqueue: async () => undefined,
    brainWebApp: {
      botToken, store, now: () => clock.now, log: (line) => { logs.push(line); },
      subjectFor: (senderId) => {
        subjects.push(senderId);
        return `subject:${senderId}`;
      },
      hasAccess: async (senderId) => senderId !== String(inactive),
      ...overrides,
    },
  });
  const post = (path: string, body: unknown, initData?: string, headers: Record<string, string> = {}) => app.inject({
    method: 'POST', url: `/app/brain/api/${path}`, payload: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(initData === undefined ? {} : { authorization: `tma ${initData}` }), ...headers },
  });
  return { app, post, calls, logs, subjects, clock };
}

function assertPrivateHeaders(headers: Record<string, unknown>, csp = brainWebAppApiCsp): void {
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['referrer-policy'], 'no-referrer');
  assert.equal(headers['content-security-policy'], csp);
}

test('initData is verified exactly as Telegram documents it (a fixed vector computed independently)', () => {
  // Hash computed outside Node (Python hmac) for this fake token:
  // data-check-string = sorted "key=value" lines without hash; secret = HMAC_SHA256(key "WebAppData", bot token).
  const pinned = 'auth_date=1790000000&query_id=AAHfakeQueryId0001'
    + '&user=%7B%22id%22%3A4242%2C%22first_name%22%3A%22%D0%A2%D0%B5%D1%81%D1%82%22%2C%22language_code%22%3A%22ru%22%7D'
    + '&signature=fake-signature-value&hash=c9508b262eeadcc4a37216090d7c430f1e13b0a4cc394bfb36a9c6cef3a9b58f';
  const at = new Date(1_790_000_000_000 + 30_000);
  assert.deepEqual(verifyInitData(pinned, botToken, at), { ok: true, userId: '4242', authDate: 1_790_000_000, languageCode: 'ru' });
  assert.equal(sign(launch(owner, {}, 1_790_000_000)), pinned);
  // The same data under another bot's token is worthless.
  assert.deepEqual(verifyInitData(pinned, '654321:another-fake-token', at), { ok: false, reason: 'hash' });
  // Field order in the query string does not matter: the check string is sorted.
  const reordered = pinned.split('&').reverse().join('&');
  assert.equal(verifyInitData(reordered, botToken, at).ok, true);
});

test('tampered, forged, stale, future, repeated and non-private initData is refused', () => {
  const reason = (initData: string) => {
    const result = verifyInitData(initData, botToken, now);
    return result.ok ? 'ok' : result.reason;
  };
  const valid = sign(launch(owner));
  assert.equal(reason(valid), 'ok');

  // Tampered: another user id after signing (the classic "forged user id" attack).
  const tampered = new URLSearchParams(valid);
  tampered.set('user', JSON.stringify({ id: stranger, first_name: 'Тест', language_code: 'ru' }));
  assert.equal(reason(tampered.toString()), 'hash');
  const added = new URLSearchParams(valid);
  added.set('chat_type', 'private');
  assert.equal(reason(added.toString()), 'hash');
  // Wrong, missing, short or uppercase hash.
  const wrong = new URLSearchParams(valid);
  wrong.set('hash', 'a'.repeat(64));
  assert.equal(reason(wrong.toString()), 'hash');
  const upper = new URLSearchParams(valid);
  upper.set('hash', upper.get('hash')!.toUpperCase());
  assert.equal(reason(upper.toString()), 'hash');
  const missing = new URLSearchParams(valid);
  missing.delete('hash');
  assert.equal(reason(missing.toString()), 'hash');
  assert.equal(reason(valid.replace(/hash=[0-9a-f]+/u, 'hash=abc')), 'hash');

  // Expired (older than one hour) or from the future (more than five minutes ahead); the edges still pass.
  assert.equal(reason(sign(launch(owner, {}, nowSeconds - initDataMaxAgeSeconds - 1))), 'expired');
  assert.equal(reason(sign(launch(owner, {}, nowSeconds - initDataMaxAgeSeconds))), 'ok');
  assert.equal(reason(sign(launch(owner, {}, nowSeconds + initDataMaxSkewSeconds + 1))), 'future');
  assert.equal(reason(sign(launch(owner, {}, nowSeconds + initDataMaxSkewSeconds))), 'ok');
  assert.equal(reason(sign({ ...launch(owner), auth_date: 'yesterday' })), 'malformed');

  // A repeated field, even with a hash that covers one reading of it.
  const fields = launch(owner);
  const signedOnce = new URLSearchParams(sign(fields));
  signedOnce.append('auth_date', String(nowSeconds));
  assert.equal(reason(signedOnce.toString()), 'duplicate');
  assert.equal(reason(`${valid}&user=${encodeURIComponent(JSON.stringify({ id: stranger }))}`), 'duplicate');

  // No user, a bad user, or a bot.
  const { user: _user, ...withoutUser } = launch(owner);
  assert.equal(reason(sign(withoutUser)), 'user');
  assert.equal(reason(sign(launch(owner, { user: '{"first_name":"Без id"}' }))), 'user');
  assert.equal(reason(sign(launch(owner, { user: '{"id":-5}' }))), 'user');
  assert.equal(reason(sign(launch(owner, { user: 'not json' }))), 'user');
  assert.equal(reason(sign(launch(owner, { user: JSON.stringify({ id: owner, is_bot: true }) }))), 'user');

  // Launched in a group or channel; the private chat with the bot passes.
  for (const chatType of ['group', 'supergroup', 'channel', 'weird']) assert.equal(reason(sign(launch(owner, { chat_type: chatType }))), 'chat', chatType);
  assert.equal(reason(sign(launch(owner, { chat_type: 'sender' }))), 'ok');
  assert.equal(reason(sign(launch(owner, { chat_type: 'private' }))), 'ok');
  assert.equal(reason(sign(launch(owner, { chat: '{"id":-100,"type":"group","title":"Группа"}' }))), 'chat');

  // Empty, oversized, or no token at all.
  assert.equal(reason(''), 'malformed');
  assert.equal(reason(`${valid}&pad=${'x'.repeat(maxInitDataLength)}`), 'malformed');
  assert.equal(verifyInitData(valid, '', now).ok, false);
});

test('the Mini App routes do not exist while the flags are off', async () => {
  const app = makeHttp({ accountId: 'test-account', enqueue: async () => undefined });
  for (const url of ['/app/brain', '/app/brain/app.js', '/app/brain/app.css']) assert.equal((await app.inject({ url })).statusCode, 404, url);
  for (const url of ['/app/brain/api/snapshot', '/app/brain/api/note']) {
    const response = await app.inject({ method: 'POST', url, payload: '{}', headers: { 'content-type': 'application/json',
      authorization: `tma ${sign(launch(owner))}` } });
    assert.equal(response.statusCode, 404, url);
  }
});

test('the page has a strict CSP and no inline code, and nothing it serves is cached', async () => {
  const { app } = server();
  const page = await app.inject({ url: '/app/brain' });
  assert.equal(page.statusCode, 200);
  assert.match(String(page.headers['content-type']), /^text\/html; charset=utf-8/u);
  assertPrivateHeaders(page.headers, brainWebAppPageCsp);
  assert.equal(brainWebAppPageCsp, "default-src 'none'; script-src 'self' https://telegram.org; style-src 'self'; img-src 'self' data:; "
    + "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors https://web.telegram.org");
  // Only two scripts, both by src: Telegram's SDK and our own file. No inline script, style element or style attribute.
  const html = page.body;
  assert.deepEqual([...html.matchAll(/<script\b[^>]*>/gu)].map(([tag]) => tag),
    ['<script src="https://telegram.org/js/telegram-web-app.js">', '<script type="module" src="/app/brain/app.js">']);
  assert.ok(!/<script\b[^>]*>[^<]+<\/script>/u.test(html));
  assert.ok(!/<style\b/u.test(html) && !/\sstyle=/u.test(html) && !/\son[a-z]+=/u.test(html));
  assert.equal(html, brainWebAppHtml);

  const script = await app.inject({ url: '/app/brain/app.js' });
  assert.equal(script.statusCode, 200);
  assert.match(String(script.headers['content-type']), /^text\/javascript/u);
  assertPrivateHeaders(script.headers);
  assert.equal(script.body, loadBrainWebAppScript());
  const css = await app.inject({ url: '/app/brain/app.css' });
  assert.match(String(css.headers['content-type']), /^text\/css/u);
  assertPrivateHeaders(css.headers);
  assert.equal(css.body, brainWebAppCss);
  // The stylesheet loads nothing from elsewhere.
  assert.ok(!/url\(|@import/u.test(brainWebAppCss));
});

test('the page script only ever writes text, keeps initData out of URLs and storage, and imports nothing', async () => {
  const compiled = loadBrainWebAppScript();
  const source = await readFile(new URL('../../src/brain-webapp/client.ts', import.meta.url), 'utf8');
  for (const code of [compiled, source]) {
    for (const forbidden of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function', 'setAttribute(\'style\'',
      'localStorage', 'sessionStorage', 'indexedDB', 'document.cookie', 'console.', 'XMLHttpRequest', 'sendBeacon', 'WebSocket']) {
      assert.ok(!code.includes(forbidden), forbidden);
    }
  }
  assert.ok(!/^\s*import\b/mu.test(compiled));
  // initData travels only in the Authorization header of a POST to this origin's API.
  assert.match(compiled, /'Authorization': `tma \$\{initData\}`/u);
  assert.deepEqual([...compiled.matchAll(/api(?:<[^>]*>)?\('([^']+)'/gu)].map(([, path]) => path).sort(),
    ['/app/brain/api/note', '/app/brain/api/snapshot']);
  // One fetch, whose URL is the fixed path passed to api(): initData can only be in its headers.
  assert.deepEqual([...compiled.matchAll(/\bfetch\(([^,]*),/gu)].map(([, url]) => url), ['path']);
});

test('a verified owner gets their own snapshot: summaries and snippets, never a body', async () => {
  const { post, calls, subjects } = server();
  const response = await post('snapshot', {}, sign(launch(owner)));
  assert.equal(response.statusCode, 200);
  assertPrivateHeaders(response.headers);
  // The owner is the verified Telegram user: the store is read for that subject only.
  assert.deepEqual(subjects, [String(owner)]);
  assert.deepEqual(calls, [`brainNotes:subject:${owner}:500`]);
  const snapshot = response.json() as ReturnType<typeof brainWebAppSnapshot>;
  assert.deepEqual(Object.keys(snapshot).sort(), ['folders', 'links', 'notes', 'relationsTruncated', 'sharedTags', 'tags', 'truncated', 'unfiled']);
  assert.deepEqual(snapshot.notes.map((item) => item.id), [id(3), id(2), id(1)]);
  for (const item of snapshot.notes) {
    assert.ok(Object.keys(item).every((field) => ['id', 'title', 'folder', 'tags', 'receivedAt', 'snippet', 'photo'].includes(field)), Object.keys(item).join());
    assert.ok(item.snippet.length <= 160);
  }
  assert.ok(!response.body.includes(bodyTail), 'no full body in the snapshot');
  assert.ok(!response.body.includes('"body"'));
  assert.ok(!response.body.includes('Чужая') && !response.body.includes('Закрытая'));
  // «Учёба» and «учеба» are one folder key; tags are keys too, with display names listed once.
  assert.deepEqual(snapshot.notes.map((item) => item.folder ?? null), [null, 'учеба', 'учеба']);
  assert.deepEqual(snapshot.folders, [{ key: 'учеба', name: 'учеба', count: 2 }]);
  assert.deepEqual(snapshot.notes.find((item) => item.id === id(1))?.tags, ['ооп', 'дедлайн']);
  assert.deepEqual(snapshot.links, [{ from: id(1), to: id(3) }]);
  assert.deepEqual(snapshot.sharedTags, [{ a: id(2), b: id(1), count: 1 }]);
});

test('authentication and the bot’s own access check come before any read', async () => {
  const { app, post, calls, subjects } = server();
  const cases: [string, Awaited<ReturnType<typeof post>>, number][] = [
    ['no header', await post('snapshot', {}), 401],
    ['wrong scheme', await post('snapshot', {}, undefined, { authorization: `Bearer ${sign(launch(owner))}` }), 401],
    ['tampered', await post('snapshot', {}, sign(launch(owner)).replace('4242', '7373')), 401],
    ['stale', await post('snapshot', {}, sign(launch(owner, {}, nowSeconds - 7200))), 401],
    ['group launch', await post('snapshot', {}, sign(launch(owner, { chat_type: 'group' }))), 401],
    ['other bot', await post('snapshot', {}, sign(launch(owner), '654321:another-fake-token')), 401],
    ['no access', await post('snapshot', {}, sign(launch(inactive))), 403],
    ['no access, note', await post('note', { id: id(1) }, sign(launch(inactive))), 403],
  ];
  // initData in the URL is never read.
  const inUrl = await app.inject({ method: 'POST', url: `/app/brain/api/snapshot?${sign(launch(owner))}`, payload: '{}',
    headers: { 'content-type': 'application/json' } });
  cases.push(['initData in the URL', inUrl, 401]);
  for (const [name, response, status] of cases) {
    assert.equal(response.statusCode, status, name);
    assertPrivateHeaders(response.headers);
    assert.ok(!response.body.includes('Курсовая'), name);
  }
  assert.deepEqual(calls, []);
  // Only the inactive user reached the access check; no subject was derived for anyone refused earlier.
  assert.deepEqual(subjects, []);
  // CORS: a preflight from another origin finds no route, so a browser never sends the cross-origin request.
  const preflight = await app.inject({ method: 'OPTIONS', url: '/app/brain/api/snapshot', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
  assert.equal(preflight.statusCode, 404);
  assert.equal(preflight.headers['access-control-allow-origin'], undefined);
});

test('the note endpoint returns the owner’s own open note and nothing else', async () => {
  const { post, calls } = server();
  const initData = sign(launch(owner));
  const own = await post('note', { id: id(1).toUpperCase() }, initData);
  assert.equal(own.statusCode, 200);
  assertPrivateHeaders(own.headers);
  assert.deepEqual(own.json(), { id: id(1), title: 'Курсовая по ООП 1', body: note(1).body });
  // Another owner's note id is looked up in the requester's own notes only, and is simply not found.
  const foreign = await post('note', { id: id(9) }, initData);
  assert.equal(foreign.statusCode, 404);
  assert.ok(!foreign.body.includes('Чужая'));
  assert.equal((await post('note', { id: id(4) }, initData)).statusCode, 404, 'a closed note');
  assert.equal((await post('note', { id: id(99) }, initData)).statusCode, 404);
  for (const bad of [{}, { id: 'not-a-uuid' }, { id: id(1), owner: stranger }, { id: [id(1)] }]) {
    assert.equal((await post('note', bad, initData)).statusCode, 400, JSON.stringify(bad));
  }
  assert.ok(calls.every((call) => call.startsWith(`get:subject:${owner}:`)), calls.join());
  assert.ok(calls.includes(`get:subject:${owner}:${id(9)}`));
});

test('requests are JSON only and at most 8 KB', async () => {
  const { app, post, calls } = server();
  const initData = sign(launch(owner));
  const plain = await app.inject({ method: 'POST', url: '/app/brain/api/snapshot', payload: '{}',
    headers: { 'content-type': 'text/plain', authorization: `tma ${initData}` } });
  assert.equal(plain.statusCode, 415);
  assertPrivateHeaders(plain.headers);
  const form = await app.inject({ method: 'POST', url: '/app/brain/api/snapshot', payload: 'a=1',
    headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `tma ${initData}` } });
  assert.equal(form.statusCode, 415);
  const large = await post('note', { id: id(1), pad: 'x'.repeat(brainWebAppBodyLimit) }, initData);
  assert.equal(large.statusCode, 413);
  assertPrivateHeaders(large.headers);
  assert.equal((await post('note', '{"id":', initData)).statusCode, 400);
  assert.equal((await post('snapshot', { extra: true }, initData)).statusCode, 400);
  assert.equal((await post('snapshot', '', initData)).statusCode, 200);
  assert.deepEqual(calls, [`brainNotes:subject:${owner}:500`]);
});

test('each user and everyone together are rate limited, and the limits reset', async () => {
  const { post, clock } = server({ limits: { perUser: 3, global: 5, windowMs: 60_000 } });
  const mine = sign(launch(owner));
  for (let index = 0; index < 3; index++) assert.equal((await post('snapshot', {}, mine)).statusCode, 200);
  const limited = await post('snapshot', {}, mine);
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.headers['retry-after'], '60');
  assertPrivateHeaders(limited.headers);
  // Another user still gets in, until everyone together reaches the global cap (counted before any HMAC).
  assert.equal((await post('snapshot', {}, sign(launch(stranger)))).statusCode, 200);
  assert.equal((await post('snapshot', {}, sign(launch(stranger)))).statusCode, 429);
  const busy = await post('snapshot', {}, 'garbage');
  assert.equal(busy.statusCode, 429);
  assert.deepEqual(busy.json(), { error: 'busy' });
  clock.now = new Date(now.getTime() + 61_000);
  assert.equal((await post('snapshot', {}, sign(launch(owner, {}, nowSeconds)))).statusCode, 200);

  // The per-user table never grows without bound.
  const limiter = new WindowLimiter(1, 1000, 3);
  for (const key of ['a', 'b', 'c']) assert.equal(limiter.take(key, 0), 0);
  assert.ok(limiter.take('d', 10) > 0);
  assert.equal(limiter.size, 3);
  assert.equal(limiter.take('d', 1000), 0);
  assert.equal(limiter.size, 1);
});

test('a failing store answers a neutral 500 and logs neither initData nor note text', async () => {
  const initData = sign(launch(owner));
  const { post, logs } = server({ store: {
    brainNotes: async () => { throw new Error('Курсовая по ООП: connection lost'); },
    get: async () => { throw new Error('Курсовая по ООП: connection lost'); },
  } });
  for (const [path, body] of [['snapshot', {}], ['note', { id: id(1) }]] as const) {
    const response = await post(path, body, initData);
    assert.equal(response.statusCode, 500);
    assert.deepEqual(response.json(), { error: 'unavailable' });
    assertPrivateHeaders(response.headers);
  }
  assert.deepEqual(logs, ['Brain map request failed', 'Brain map request failed']);
});

test('the web snapshot keeps summaries only and reduces folders and tags to their keys', () => {
  const shaped = brainWebAppSnapshot(buildBrainSnapshot({ truncated: true, links: [], notes: [
    note(1, { folder: 'Учёба', tags: ['SQL', 'sql', 'Экзамен'], photo: true }), note(2, { folder: 'УЧЁБА' }),
  ] }));
  assert.equal(shaped.truncated, true);
  assert.deepEqual(shaped.notes.map(({ folder, tags, photo }) => ({ folder, tags, photo })),
    [{ folder: 'учеба', tags: [], photo: undefined }, { folder: 'учеба', tags: ['sql', 'экзамен'], photo: true }]);
  assert.deepEqual(shaped.folders, [{ key: 'учеба', name: 'УЧЁБА', count: 2 }]);
  assert.ok(!JSON.stringify(shaped).includes(bodyTail));
});

test('the preview script refuses any address but 127.0.0.1, cannot be imported, and src never uses it', async () => {
  const script = new URL('../../scripts/preview-brain-webapp.mjs', import.meta.url);
  for (const host of ['0.0.0.0', '::', '192.0.2.10', 'localhost']) {
    const run = spawnSync(process.execPath, [fileURLToPath(script), '--host', host], { encoding: 'utf8', timeout: 20_000 });
    assert.equal(run.status, 1, host);
    assert.match(run.stderr, /Refusing to start/u);
  }
  await assert.rejects(import(script.href), /never import it/u);
  const files: string[] = [];
  const walk = async (directory: URL) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) await walk(new URL(`${entry.name}/`, directory));
      else files.push(await readFile(new URL(entry.name, directory), 'utf8'));
    }
  };
  await walk(new URL('../../src/', import.meta.url));
  assert.ok(files.length > 10);
  assert.ok(files.every((text) => !text.includes('preview-brain-webapp')));
});

test('the Mini App is on only with both flags exactly "true" and an https://<host>/app/brain URL', () => {
  const url = 'https://bot.example.com/app/brain';
  const on = { BRAIN_VIEW_ENABLED: 'true', BRAIN_WEBAPP_ENABLED: 'true', BRAIN_WEBAPP_URL: url };
  assert.deepEqual(brainWebAppSettings(on), { enabled: true, url });
  assert.deepEqual(brainWebAppSettings({ ...on, BRAIN_WEBAPP_URL: ' https://BOT.example.com:8443/app/brain ' }),
    { enabled: true, url: 'https://bot.example.com:8443/app/brain' });
  assert.deepEqual(brainWebAppSettings({}), { enabled: false });
  assert.deepEqual(brainWebAppSettings({ ...on, BRAIN_VIEW_ENABLED: 'false' }), { enabled: false });
  assert.deepEqual(brainWebAppSettings({ ...on, BRAIN_WEBAPP_ENABLED: 'TRUE' }), { enabled: false });
  assert.deepEqual(brainWebAppSettings({ ...on, BRAIN_WEBAPP_ENABLED: '1', BRAIN_WEBAPP_URL: 'junk' }), { enabled: false });
  for (const bad of [undefined, '', 'http://bot.example.com/app/brain', 'https://bot.example.com/', 'https://bot.example.com/app/brain/',
    'https://bot.example.com/app/brain?x=1', 'https://bot.example.com/app/brain#x', 'https://u:p@bot.example.com/app/brain', 'brain']) {
    const env: Record<string, string> = { BRAIN_VIEW_ENABLED: 'true', BRAIN_WEBAPP_ENABLED: 'true', ...(bad === undefined ? {} : { BRAIN_WEBAPP_URL: bad }) };
    // The message names the setting, never echoes the value.
    assert.throws(() => brainWebAppSettings(env), { message: 'BRAIN_WEBAPP_URL must be https://<host>/app/brain when BRAIN_WEBAPP_ENABLED=true' },
      String(bad));
  }
});

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
if (nativeUrl) {
  test('end to end on PostgreSQL: the snapshot and note endpoints read only the verified owner’s notes', async () => {
    const schema = 'test_brain_webapp_' + randomUUID().replaceAll('-', '');
    const schemaOwner = new pg.Pool({ connectionString: nativeUrl });
    const pool = new pg.Pool({ connectionString: nativeUrl, options: '-c search_path=' + schema });
    try {
      await schemaOwner.query('CREATE SCHEMA ' + schema);
      for (const migration of ['018_second_brain.sql', '032_second_brain_forget.sql', '037_second_brain_note_links.sql']) {
        await pool.query(await readFile(new URL('../../migrations/' + migration, import.meta.url), 'utf8'));
      }
      await pool.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
      const key = randomBytes(32);
      const brain = new SecondBrain(pool, key);
      const subjectFor = (senderId: string) => privacySubject(key, 'telegram', 'test-account', senderId);
      const draft: NoteDraft = { title: 'Идеи для стартапа', source: 'Бот для учёта расходов.', body: `Бот для учёта расходов. ${'Подробности заметки. '.repeat(12)}${bodyTail}`,
        mode: 'clean', format: 'text', tags: ['стартап'], folder: 'Идеи' };
      const mine = await brain.create(subjectFor(String(owner)), 'webapp-op-1', draft);
      const theirs = await brain.create(subjectFor(String(stranger)), 'webapp-op-2', { ...draft, title: 'Чужая заметка' });
      const app = makeHttp({ accountId: 'test-account', enqueue: async () => undefined, brainWebApp: {
        botToken, store: brain, subjectFor, hasAccess: async () => true, now: () => now, log: () => undefined } });
      const post = (path: string, body: unknown) => app.inject({ method: 'POST', url: `/app/brain/api/${path}`, payload: JSON.stringify(body),
        headers: { 'content-type': 'application/json', authorization: `tma ${sign(launch(owner))}` } });

      const snapshot = await post('snapshot', {});
      assert.equal(snapshot.statusCode, 200);
      assert.deepEqual((snapshot.json() as { notes: { id: string }[] }).notes.map((item) => item.id), [mine.id]);
      assert.ok(!snapshot.body.includes('Чужая'), 'the stranger note must not leak into the snapshot');
      assert.ok(!snapshot.body.includes(bodyTail), 'the full body must not leak into the snapshot');
      const own = await post('note', { id: mine.id });
      assert.equal((own.json() as { body: string }).body, draft.body);
      assert.equal((await post('note', { id: theirs.id })).statusCode, 404);
    } finally {
      await pool.end();
      await schemaOwner.query('DROP SCHEMA ' + schema + ' CASCADE');
      await schemaOwner.end();
    }
  });
}
