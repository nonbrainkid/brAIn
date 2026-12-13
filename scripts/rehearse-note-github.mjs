import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID, verify } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import pg from 'pg';
import { Inbox } from '../dist/src/inbox.js';
import { githubNotePath } from '../dist/src/note-github-files.js';
import { SecondBrain } from '../dist/src/second-brain.js';
import { parseTelegramUpdate } from '../dist/src/telegram.js';
import { privacySubject } from '../dist/src/telegram-privacy.js';

const database = new URL(process.env.BRAIN_TEST_DATABASE_URL ?? '');
assert.equal(database.protocol, 'postgresql:');
assert.equal(database.host, '127.0.0.1:55233');
assert.equal(database.username, 'qa_github');
assert.equal(database.pathname, '/brain_github');
assert.equal(database.search + database.hash, '');

const workspace = resolve('.runtime');
await mkdir(workspace, { recursive: true });
const scratch = await mkdtemp(join(workspace, 'note-github-fixture-'));
const repo = join(scratch, 'vault');
const keyPath = join(scratch, 'fixture.pem');
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const text = (bytes) => bytes.toString('utf8');
const run = promisify(execFile);
const config = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false'];
const git = async (...args) => (await run('git', ['-C', repo, ...config, ...args], { encoding: 'buffer',
  env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' } })).stdout;
const gitRef = 'refs/heads/main';
const head = async () => text(await git('rev-parse', gitRef)).trim();
const commitCount = async () => Number(text(await git('rev-list', '--count', gitRef)).trim());

async function change(files, title, parent) {
  for (const [path, bytes] of files) {
    assert.ok(path === 'README.md' || /^brain-notes\/note-[a-f0-9-]{36}\.md$/u.test(path));
    await writeFile(join(repo, path), bytes);
    await git('add', '--', path);
  }
  const tree = text(await git('write-tree')).trim();
  const oid = text(await git('commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', title)).trim();
  await git('update-ref', gitRef, oid, ...(parent ? [parent] : []));
  return oid;
}

const accountId = 'github-vault-fixture-' + randomUUID();
const owner = 7911;
const second = 7912;
const key = randomBytes(32);
const token = '99439:fixture';
const appId = '527311';
const destination = { owner: 'fixture-owner', repo: 'private-vault', branch: 'main', repositoryId: 6551663, installationId: 765481 };
const wrongAccount = { accountId: 'another-bot', ...destination, repo: 'other-private-vault', repositoryId: 6551664 };
const urlName = `${destination.owner}/${destination.repo}`;
const repoPath = `/repos/${urlName}`;
const graphRepoId = 'R_fixture_vault';
const branchId = 'REF_fixture_main';
const scopedToken = 'ghs_fixture_token';
const subject = (sender) => privacySubject(key, 'telegram', accountId, String(sender));
const pool = new pg.Pool({ connectionString: database.href });
const notes = new SecondBrain(pool, key);
const inbox = new Inbox(pool, key);
const replies = [];
let updateId = 0;
let worker;
let failure;
let providerCalls = 0;
let writes = 0;
let publicRepo = false;
let loseCommit = false;
let concurrentCommit = false;

async function send(sender, input) {
  const from = { id: sender, language_code: 'ru' };
  const chat = { id: sender, type: 'private' };
  const payload = typeof input === 'string' || input.forwarded
    ? { message: { chat, from, date: Math.floor(Date.now() / 1000),
      ...(typeof input === 'string' ? { text: input } : { text: input.forwarded, forward_origin: {} }) } }
    : { callback_query: { id: 'fixture:' + updateId, from, message: { chat }, data: input.data } };
  const event = parseTelegramUpdate({ update_id: ++updateId, ...payload }, accountId, '99439');
  assert.ok(event);
  const before = replies.length;
  await inbox.enqueue(event);
  for (let i = 0; i < 300; i++) {
    if (failure) throw failure;
    const { rows: [job] } = await pool.query(`SELECT sealed_event IS NULL AS complete, attempts, reply_accepted_at
      FROM ingress_inbox WHERE account_id=$1 AND event_id=$2`, [accountId, event.eventId]);
    if (job?.complete) {
      assert.equal(job.attempts, 1);
      assert.ok(job.reply_accepted_at);
      assert.equal(replies.length, before + 1);
      assert.equal(String(replies.at(-1).chat_id), String(sender));
      return replies.at(-1);
    }
    await delay(100);
  }
  assert.fail('Worker did not finish ' + event.eventId);
}

try {
  await mkdir(join(repo, 'brain-notes'), { recursive: true });
  await git('init', '--initial-branch', 'main');
  await change([['README.md', 'Private fixture vault\n']], 'Start vault');
  await writeFile(keyPath, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  for (const name of Object.keys(process.env)) {
    if (/^(?:GOOGLE_|NOTION_|GEMINI_|TELEGRAM_|GITHUB_)/u.test(name)) delete process.env[name];
  }
  Object.assign(process.env, { DATABASE_URL: database.href, INBOX_ENCRYPTION_KEY: key.toString('base64'),
    TELEGRAM_ACCOUNT_ID: accountId, TELEGRAM_BOT_TOKEN: token, TELEGRAM_ACTIVE_USER_IDS: `${owner},${second}`,
    GITHUB_NOTES_APP_ID: appId, GITHUB_NOTES_PRIVATE_KEY_PATH: keyPath,
    TELEGRAM_GITHUB_NOTE_REPOS_JSON: JSON.stringify({ [owner]: { accountId, ...destination }, [second]: wrongAccount }) });

  const create = (sender, title, body, tags = [], original) => notes.create(subject(sender), randomUUID(), {
    title, body, tags, mode: 'clean', format: original ? 'audio' : 'text', source: original ?? body,
    ...(original ? { transcript: original } : {}),
  });
  const first = await create(owner, 'Слайды Expo', 'Айдана said, үш слайд, если прототип готов.', ['Экспо', 'Research'], 'ORIGINAL-VOICE-DO-NOT-PUBLISH');
  const linked = await create(owner, 'Репетиция', 'Write the intro and confirm Friday.', ['Экспо']);
  const third = await create(owner, 'Пример', 'This is another selected note.');
  const foreign = await create(second, 'Личное', 'FOREIGN-OWNER-CONTENT');
  for (const [from, to] of [[first, linked], [linked, first]]) {
    assert.equal(await notes.setNoteLink(subject(owner), from.id, to.id, true, new Date().toISOString(), async () => {}), 'linked');
  }

  globalThis.fetch = async (input, init) => {
    const { origin, pathname } = new URL(input);
    try {
      if (origin === 'https://api.telegram.org') {
        if (pathname === `/bot${token}/answerCallbackQuery`) return Response.json({ ok: true, result: true });
        assert.equal(pathname, `/bot${token}/sendMessage`);
        replies.push(JSON.parse(init.body));
        return Response.json({ ok: true, result: { message_id: replies.length } });
      }
      assert.equal(origin, 'https://api.github.com');
      assert.equal(init.redirect, 'error');
      providerCalls++;
      const headers = new Headers(init.headers);
      assert.equal(headers.get('x-github-api-version'), '2026-03-10');
      const payload = init.body ? JSON.parse(init.body) : null;
      if (pathname === `/app/installations/${destination.installationId}/access_tokens`) {
        assert.equal(init.method, 'POST');
        assert.deepEqual(payload, { repository_ids: [destination.repositoryId], permissions: { contents: 'write' } });
        const [, jwt] = headers.get('authorization').split(' ');
        const [alg, claims, signature] = jwt.split('.');
        assert.equal(JSON.parse(Buffer.from(alg, 'base64url')).alg, 'RS256');
        assert.equal(JSON.parse(Buffer.from(claims, 'base64url')).iss, appId);
        assert.ok(verify('RSA-SHA256', Buffer.from(`${alg}.${claims}`), publicKey, Buffer.from(signature, 'base64url')));
        return Response.json({ token: scopedToken, expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          permissions: { contents: 'write', metadata: 'read' }, repository_selection: 'selected',
          repositories: [{ id: destination.repositoryId }] }, { status: 201 });
      }
      assert.equal(headers.get('authorization'), 'Bearer ' + scopedToken);
      if (pathname === repoPath) {
        return Response.json({ id: destination.repositoryId, node_id: graphRepoId, full_name: urlName,
          private: !publicRepo, visibility: publicRepo ? 'public' : 'private', archived: false, disabled: false });
      }
      if (pathname === '/graphql' && payload.query.includes('query ReadNotesBranch')) {
        assert.deepEqual(payload.variables, { id: graphRepoId, ref: gitRef });
        const current = await head();
        const tree = text(await git('rev-parse', `${current}^{tree}`)).trim();
        return Response.json({ data: { node: { __typename: 'Repository', id: graphRepoId, nameWithOwner: urlName,
          isPrivate: true, visibility: 'PRIVATE', isArchived: false, isDisabled: false,
          ref: { id: branchId, name: 'main', prefix: 'refs/heads/', target: { __typename: 'Commit', oid: current, tree: { oid: tree } } } } } });
      }
      if (pathname === '/graphql' && payload.query.includes('mutation CommitNotes')) {
        const { branch, expectedHeadOid, message, fileChanges } = payload.variables.input;
        assert.deepEqual(branch, { id: branchId });
        assert.deepEqual(message, { headline: 'Publish brAIn notes' });
        assert.deepEqual(Object.keys(fileChanges), ['additions']);
        if (concurrentCommit) {
          concurrentCommit = false;
          await change([['README.md', 'Concurrent user edit\n']], 'Concurrent user edit', await head());
        }
        if (expectedHeadOid !== await head()) return Response.json({ errors: [{ type: 'STALE_DATA' }] });
        const files = fileChanges.additions.map(({ path, contents }) => [path, Buffer.from(contents, 'base64')]);
        for (const [, bytes] of files) assert.doesNotMatch(text(bytes), /ORIGINAL-VOICE|FOREIGN-OWNER/u);
        const commit = await change(files, message.headline, expectedHeadOid);
        writes++;
        if (loseCommit) { loseCommit = false; return new Response('Response lost after commit', { status: 200 }); }
        return Response.json({ data: { createCommitOnBranch: { commit: { oid: commit }, ref: { id: branchId, target: { oid: commit } } } } });
      }
      assert.ok(pathname.startsWith(`${repoPath}/git/`));
      const match = /\/git\/(trees|blobs)\/([a-f0-9]{40})$/u.exec(pathname);
      assert.ok(match);
      const [, kind, sha] = match;
      if (kind === 'trees') {
        const entries = text(await git('ls-tree', '-z', sha)).split('\0').filter(Boolean).map((record) => {
          const [metadata, path] = record.split('\t');
          const [mode, type, objectId] = metadata.split(' ');
          return { path, mode, type, sha: objectId };
        });
        return Response.json({ sha, truncated: false, tree: entries });
      }
      const content = await git('cat-file', 'blob', sha);
      return Response.json({ sha, size: content.length, encoding: 'base64', content: content.toString('base64') });
    } catch (error) { failure = error; throw error; }
  };
  worker = import('../dist/src/worker.js').catch((error) => { failure = error; });
  const command = (...entries) => `/note-github ${urlName} ${entries.map(({ id }) => id).join(' ')}`;
  await send(owner, command(first));
  await send(second, command(first));
  await send(owner, { forwarded: command(first) });
  assert.equal(providerCalls, 0);
  publicRepo = true;
  await send(owner, `/note-github-connect ${urlName}`);
  assert.equal(writes, 0);
  publicRepo = false;
  assert.match((await send(owner, `/note-github-connect ${urlName}`)).text, /Разрешена публикация/u);
  const calls = providerCalls;
  await send(owner, command(first, foreign));
  assert.equal(providerCalls, calls);

  concurrentCommit = true;
  await send(owner, command(first, linked));
  assert.equal(writes, 0);
  assert.equal(await commitCount(), 2);
  loseCommit = true;
  const published = await send(owner, command(first, linked));
  assert.match(published.text, /Подтверждено в GitHub.*заметок 2/u);
  assert.match(published.text, new RegExp(`/commit/${await head()}`, 'u'));
  assert.equal(writes, 1);
  assert.equal(await commitCount(), 3);
  const read = async (note) => text(await git('show', `${gitRef}:${githubNotePath(note.id)}`));
  const firstFile = await read(first);
  const linkedFile = await read(linked);
  assert.match(firstFile, /Айдана.*үш слайд/u);
  assert.match(firstFile, /tags:\n\s+- "Экспо"\n\s+- "Research"/u);
  assert.ok(firstFile.includes(`[[note-${linked.id}]]`) && firstFile.includes(`](note-${linked.id}.md)`));
  assert.ok(linkedFile.includes(`[[note-${first.id}]]`) && linkedFile.includes(`](note-${first.id}.md)`));
  assert.doesNotMatch(firstFile, /ORIGINAL-VOICE/u);
  await send(owner, command(first, linked));
  await send(owner, command(first));
  assert.equal(writes, 1);
  assert.equal(await read(first), firstFile);

  await change([[githubNotePath(first.id), firstFile + '\nUser edited this directly in GitHub.\n']], 'User edits the published note', await head());
  await send(owner, command(first, third));
  assert.equal(writes, 1);
  assert.match(await read(first), /User edited this directly/u);
  await assert.rejects(git('cat-file', '-e', `${gitRef}:${githubNotePath(third.id)}`));

  await send(owner, '/note-github-disconnect');
  const disconnected = providerCalls;
  await send(owner, command(third));
  assert.equal(providerCalls, disconnected);
  await send(owner, `/note-github-connect ${urlName}`);
  await send(owner, '/delete-my-data');
  const approve = replies.at(-1).reply_markup.inline_keyboard.flat().find(({ callback_data }) => callback_data.startsWith('erase:'));
  assert.ok(approve);
  await send(owner, { data: approve.callback_data });
  assert.equal((await pool.query('SELECT 1 FROM second_brain_github_grants WHERE subject_key=$1', [subject(owner)])).rowCount, 0);
  assert.equal(await notes.get(subject(owner), first.id), null);
  assert.match(await read(first), /User edited this directly/u);
  assert.equal(await commitCount(), 4);
  console.log(JSON.stringify({ normalTelegramWorker: true, transports: 'simulated Telegram and GitHub APIs', postgres: 'real disposable',
    gitObjectStore: 'real local repository', privateRepoGate: true, rs256ExactRepoScope: true, concurrentHeadProtected: true,
    atomicLinkedSetVerified: true, lostReceiptReconciled: true, replayMadeNoCommit: true, foreignAndForwardedDenied: true,
    remoteEditProtected: true, disconnectAndErasureClearedGrant: true }));
} finally {
  if (worker) { process.emit('SIGTERM'); await worker; }
  await pool.end();
  const directory = relative(workspace, scratch);
  assert.ok(directory.startsWith('note-github-fixture-') && !isAbsolute(directory) && !directory.includes('/') && !directory.includes('\\'));
  await rm(scratch, { recursive: true, force: true });
}
