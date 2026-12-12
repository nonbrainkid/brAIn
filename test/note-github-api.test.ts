import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { test } from 'node:test';
import { GitHubNotesClient, GitHubNotesError } from '../src/note-github-api.js';

const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
const destination = { owner: 'VaultOwner', repo: 'private-vault', branch: 'pilot/notes', repositoryId: 112233, installationId: 445566 };
const repoPath = `/repos/${destination.owner}/${destination.repo}`;
const repoName = `${destination.owner}/${destination.repo}`;
const repoId = 'R_private_fixture';
const branchId = 'REF_pilot_notes';
const initialOid = '1'.repeat(40);
const previousOid = '2'.repeat(40);
const newOid = '3'.repeat(40);
const rootOid = 'a'.repeat(40);
const directoryOid = 'b'.repeat(40);
const pathA = 'brain-notes/note-a1b2c3d4-f5a6-4444-8000-000000000001.md';
const pathB = 'brain-notes/note-a1b2c3d4-f5a6-4444-8000-000000000002.md';
const oldContent = Buffer.from('# Черновик 📝\n');
const newContent = Buffer.from('# Жаңартылған 🧠\n');
const additionalContent = Buffer.from('# New idea 💡\n');
const blobOid = (bytes: Uint8Array) => createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');
const expectedError = (code: GitHubNotesError['code']) => (error: unknown) => error instanceof GitHubNotesError && error.code === code;

function fixture() {
  const files = new Map([[pathA, oldContent]]);
  const setting = {
    current: initialOid, visibility: 'private', graphVisibility: 'PRIVATE', branchPrefix: 'refs/heads/', mode: '100644',
    providerDenied: false, broadenTokens: false, compareConflict: false, lostReply: false, badHash: false, truncateTree: false,
  };
  const requests: string[] = [];
  const request: typeof fetch = async (input, init) => {
    const target = new URL(String(input));
    assert.equal(target.origin, 'https://api.github.com');
    assert.equal(init?.redirect, 'error');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('x-github-api-version'), '2026-03-10');
    const parsed = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (target.pathname === `/app/installations/${destination.installationId}/access_tokens`) {
      requests.push('mint');
      assert.equal(init?.method, 'POST');
      const [header, claims, sig] = (headers.get('authorization') ?? '').slice('Bearer '.length).split('.');
      assert.deepEqual(JSON.parse(Buffer.from(header!, 'base64url').toString()), { alg: 'RS256', typ: 'JWT' });
      const payload = JSON.parse(Buffer.from(claims!, 'base64url').toString());
      assert.equal(payload.iss, '123');
      assert.equal(payload.exp - payload.iat, 600);
      assert.equal(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), key.publicKey, Buffer.from(sig!, 'base64url')), true);
      assert.deepEqual(parsed, { repository_ids: [destination.repositoryId], permissions: { contents: 'write' } });
      return Response.json({ token: 'ghs_fixture_scoped', expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
        permissions: { contents: 'write', metadata: 'read', ...(setting.broadenTokens && { actions: 'write' }) },
        repository_selection: 'selected', repositories: [{ id: destination.repositoryId }] });
    }
    assert.equal(headers.get('authorization'), 'Bearer ghs_fixture_scoped');
    if (target.pathname === repoPath) {
      requests.push('repo');
      if (setting.providerDenied) return new Response(null, { status: 404 });
      return Response.json({ id: destination.repositoryId, node_id: repoId, full_name: repoName, private: true,
        visibility: setting.visibility, archived: false, disabled: false });
    }
    if (target.pathname === '/graphql' && String(parsed.query).startsWith('query ReadNotesBranch')) {
      requests.push('head');
      assert.deepEqual(parsed.variables, { id: repoId, ref: `refs/heads/${destination.branch}` });
      return Response.json({ data: { node: { __typename: 'Repository', id: repoId, nameWithOwner: repoName,
        isPrivate: true, visibility: setting.graphVisibility, isArchived: false, isDisabled: false,
        ref: { name: destination.branch, prefix: setting.branchPrefix, id: branchId,
          target: { __typename: 'Commit', oid: setting.current, tree: { oid: rootOid } } },
      } } });
    }
    if (target.pathname === '/graphql' && String(parsed.query).startsWith('mutation CommitNotes')) {
      requests.push('mutate');
      const args = parsed.variables.input;
      assert.deepEqual(args.branch, { id: branchId });
      assert.equal(args.expectedHeadOid, initialOid);
      assert.deepEqual(args.message, { headline: 'Publish brAIn notes' });
      assert.deepEqual(args.fileChanges, { additions: [
        { path: pathA, contents: newContent.toString('base64') }, { path: pathB, contents: additionalContent.toString('base64') },
      ] });
      if (setting.compareConflict) {
        setting.current = previousOid;
        return Response.json({ errors: [{ type: 'STALE_DATA', message: 'Unexpected branch head' }] });
      }
      for (const { path, contents } of args.fileChanges.additions) files.set(path, Buffer.from(contents, 'base64'));
      setting.current = newOid;
      if (setting.lostReply) throw new Error('Connection dropped after acceptance');
      return Response.json({ data: { createCommitOnBranch: { commit: { oid: newOid }, ref: { id: branchId, target: { oid: newOid } } } } });
    }
    if (target.pathname === `${repoPath}/git/trees/${rootOid}`) {
      requests.push('root');
      return Response.json({ sha: rootOid, truncated: setting.truncateTree, tree: [{ path: 'brain-notes', mode: '040000', type: 'tree', sha: directoryOid }] });
    }
    if (target.pathname === `${repoPath}/git/trees/${directoryOid}`) {
      requests.push('folder');
      return Response.json({ sha: directoryOid, truncated: false, tree: [...files].map(([path, bytes]) => ({
        path: path.split('/').at(-1), mode: setting.mode, type: 'blob', sha: blobOid(bytes), size: bytes.length,
      })) });
    }
    for (const bytes of files.values()) {
      if (target.pathname !== `${repoPath}/git/blobs/${blobOid(bytes)}`) continue;
      requests.push('blob');
      const base64 = (setting.badHash ? Buffer.alloc(bytes.length, 88) : bytes).toString('base64');
      return Response.json({ sha: blobOid(bytes), encoding: 'base64', size: bytes.length, content: `${base64.slice(0, 8)}\n${base64.slice(8)}\n` });
    }
    assert.fail(`Unexpected GitHub route ${target.pathname}`);
  };
  const make = (beforeDispatch = async () => {}) => new GitHubNotesClient({ appId: '123', privateKey: key.privateKey, destination, beforeDispatch }, request);
  return { setting, requests, make };
}

function updates() { return new Map([[pathA, newContent], [pathB, additionalContent]]); }

test('sends one scoped atomic commit and reads exact branch bytes independently', async () => {
  const { requests, make } = fixture();
  let guards = 0;
  const client = make(async () => { guards++; });
  const before = await client.read([pathB, pathA]);
  assert.deepEqual(before, { oid: initialOid, branchId, files: new Map([[pathA, oldContent]]) });
  await client.commit(before, updates());
  const after = await client.read([pathA, pathB]);
  assert.deepEqual(after, { oid: newOid, branchId, files: updates() });
  assert.deepEqual(requests, ['mint', 'repo', 'head', 'root', 'folder', 'blob', 'repo', 'head', 'mutate', 'repo', 'head', 'root', 'folder', 'blob', 'blob']);
  assert.equal(guards, requests.length);
});

test('rejects broadened credentials, public or inaccessible repositories, and branch lookalikes without writing', async () => {
  for (const unsafe of [{ broadenTokens: true }, { visibility: 'internal' }, { providerDenied: true }, { graphVisibility: 'PUBLIC' }, { branchPrefix: 'refs/tags/' }]) {
    const { setting, requests, make } = fixture();
    Object.assign(setting, unsafe);
    await assert.rejects(make().read([pathA]), expectedError('denied'));
    assert.ok(!requests.includes('mutate') && !requests.includes('root'));
  }
  const { setting, requests, make } = fixture();
  const client = make();
  const before = await client.read([pathA]);
  setting.visibility = 'public';
  await assert.rejects(client.commit(before, updates()), expectedError('denied'));
  assert.ok(!requests.includes('mutate'));
});

test('compares the current head before dispatch, and handles a later conflict without retrying', async () => {
  const { setting, requests, make } = fixture();
  const client = make();
  const before = await client.read([pathA]);
  setting.current = previousOid;
  await assert.rejects(client.commit(before, updates()), expectedError('conflict'));
  assert.ok(!requests.includes('mutate'));
  setting.current = initialOid;
  setting.compareConflict = true;
  await assert.rejects(client.commit(before, updates()), expectedError('conflict'));
  assert.equal(requests.filter((call) => call === 'mutate').length, 1);
});

test('leaves a lost accepted mutation uncertain and permits an independent read for recovery', async () => {
  const { setting, requests, make } = fixture();
  const client = make();
  const before = await client.read([pathA]);
  setting.lostReply = true;
  await assert.rejects(client.commit(before, updates()), expectedError('uncertain'));
  assert.deepEqual(await client.read([pathA, pathB]), { oid: newOid, branchId, files: updates() });
  assert.equal(requests.filter((call) => call === 'mutate').length, 1);
});

test('keeps a last-moment access guard error and sends nothing after revocation', async () => {
  const { requests, make } = fixture();
  const error = new Error('Owner revoked consent');
  let revokeOnMutation = false;
  const client = make(async () => {
    if (revokeOnMutation && requests.at(-1) === 'head') throw error;
  });
  const before = await client.read([pathA]);
  revokeOnMutation = true;
  await assert.rejects(client.commit(before, updates()), (received) => received === error);
  assert.ok(!requests.includes('mutate'));
});

test('rejects unbound paths, symlinks, truncated trees, and altered blob bytes', async () => {
  const bad = fixture();
  await assert.rejects(bad.make().read(['brain-notes/../README.md']), expectedError('conflict'));
  assert.equal(bad.requests.length, 0);
  for (const unsafe of [{ mode: '120000' }, { truncateTree: true }, { badHash: true }]) {
    const { setting, requests, make } = fixture();
    Object.assign(setting, unsafe);
    await assert.rejects(make().read([pathA]), expectedError('conflict'));
    assert.ok(!requests.includes('mutate'));
  }
});
