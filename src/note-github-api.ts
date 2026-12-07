import { createHash, sign, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import { maxGitHubNoteFileBytes as maxFileBytes } from './note-github-files.js';
import { maxExportNotes } from './second-brain.js';

export type GitHubNotesDestination = { owner: string; repo: string; branch: string; repositoryId: number; installationId: number };
export type GitHubNotesHead = { oid: string; branchId: string; files: Map<string, Uint8Array> };
type Head = Pick<GitHubNotesHead, 'oid' | 'branchId'>;
type Config = { appId: string; privateKey: KeyObject; destination: GitHubNotesDestination; beforeDispatch: () => Promise<void> };
type ErrorCode = 'unavailable' | 'denied' | 'conflict' | 'uncertain';

export class GitHubNotesError extends Error {
  constructor(readonly code: ErrorCode) {
    super(`GitHub note publication ${code}`);
    this.name = 'GitHubNotesError';
  }
}

const api = 'https://api.github.com';
const apiVersion = '2026-03-10';
const folder = 'brain-notes';
const oid = z.string().regex(/^[0-9a-f]{40}$/u);
const nodeId = z.string().min(1).max(300).regex(/^[A-Za-z0-9_+=\/-]+$/u);
const uuid = z.uuid();
const notePath = new RegExp(`^${folder}/note-([a-f0-9-]{36})\\.md$`, 'u');
const gitRepository = z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/u)
  .refine((value) => value !== '.' && value !== '..' && !value.toLowerCase().endsWith('.git'));
const gitBranch = z.string().min(1).max(160).regex(/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/u)
  .refine((name) => name !== 'HEAD' && !name.startsWith('refs/') && !name.includes('..')
    && name.split('/').every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock')));
const numericId = z.number().int().positive();
export const gitHubNotesDestinationSchema = z.strictObject({
  owner: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/u),
  repo: gitRepository, branch: gitBranch, repositoryId: numericId, installationId: numericId,
});
const repoIdentity = z.object({
  id: numericId, node_id: nodeId, full_name: z.string(), private: z.literal(true), visibility: z.literal('private'),
  archived: z.literal(false), disabled: z.literal(false),
});
const credentials = z.object({
  token: z.string().min(1).max(4096).regex(/^[A-Za-z0-9_.-]+$/u), expires_at: z.iso.datetime({ offset: true }),
  permissions: z.strictObject({ contents: z.literal('write'), metadata: z.literal('read').optional() }),
  repository_selection: z.literal('selected'), repositories: z.tuple([z.object({ id: numericId })]),
});
const branchData = z.object({ node: z.object({
  __typename: z.literal('Repository'), id: nodeId, nameWithOwner: z.string(), isPrivate: z.literal(true),
  visibility: z.literal('PRIVATE'), isArchived: z.literal(false), isDisabled: z.literal(false),
  ref: z.object({ id: nodeId, name: z.string(), prefix: z.literal('refs/heads/'), target: z.object({
    __typename: z.literal('Commit'), oid, tree: z.object({ oid }),
  }) }),
}) });
const commitData = z.object({ createCommitOnBranch: z.object({
  commit: z.object({ oid }), ref: z.object({ id: nodeId, target: z.object({ oid }) }),
}) });
const graphResponse = z.object({ data: z.unknown().optional(), errors: z.array(z.object({ type: z.string().optional() })).optional() });
const treeEntry = z.object({ path: z.string(), mode: z.string(), type: z.string(), sha: oid, size: z.number().int().nonnegative().optional() });
const treeShape = z.object({ sha: oid, truncated: z.literal(false), tree: z.array(treeEntry) });
const blobShape = z.object({ sha: oid, size: z.number().int().nonnegative().max(maxFileBytes), encoding: z.literal('base64'), content: z.string() });

const readBranch = `query ReadNotesBranch($id: ID!, $ref: String!) {
  node(id: $id) {
    __typename
    ... on Repository {
      id nameWithOwner visibility isPrivate isArchived isDisabled
      ref(qualifiedName: $ref) { id name prefix target { __typename ... on Commit { oid tree { oid } } } }
    }
  }
}`;
const commitNotes = `mutation CommitNotes($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) { commit { oid } ref { id target { oid } } }
}`;

function parse<T>(schema: z.ZodType<T>, raw: unknown, failure: ErrorCode): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new GitHubNotesError(failure);
  return parsed.data;
}

function checkFiles(paths: readonly string[]): void {
  if (paths.length > maxExportNotes || new Set(paths).size !== paths.length || paths.some((path) => {
    const match = notePath.exec(path);
    return !match || !uuid.safeParse(match[1]).success;
  })) throw new GitHubNotesError('conflict');
}

function exactTreeEntry(entries: readonly z.infer<typeof treeEntry>[], name: string) {
  const matches = entries.filter(({ path }) => path === name);
  if (matches.length > 1) throw new GitHubNotesError('conflict');
  return matches[0];
}

function statusFailure(response: Response, mutation: boolean): ErrorCode {
  if (response.status === 429 || (response.status === 403 &&
    (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')))) return 'unavailable';
  if ([401, 403, 404].includes(response.status)) return 'denied';
  if ([409, 422].includes(response.status)) return 'conflict';
  return mutation ? 'uncertain' : 'unavailable';
}

async function limitedJson(response: Response, maxBytes: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('GitHub returned an empty body');
  const bytes: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error('GitHub response exceeds the read limit');
      }
      bytes.push(Buffer.from(next.value));
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(bytes, size)));
}

export class GitHubNotesClient {
  readonly #destination: GitHubNotesDestination;
  readonly #repoName: string;
  readonly #repoPath: string;
  #token: { value: string; expiresAt: number } | undefined;

  constructor(private readonly config: Config, private readonly request: typeof fetch = globalThis.fetch) {
    if (!/^[1-9][0-9]{0,19}$/u.test(config.appId) || config.privateKey.type !== 'private' || config.privateKey.asymmetricKeyType !== 'rsa') {
      throw new GitHubNotesError('denied');
    }
    this.#destination = parse(gitHubNotesDestinationSchema, config.destination, 'denied');
    this.#repoName = `${this.#destination.owner}/${this.#destination.repo}`.toLowerCase();
    this.#repoPath = `/repos/${encodeURIComponent(this.#destination.owner)}/${encodeURIComponent(this.#destination.repo)}`;
  }

  async read(paths: readonly string[]): Promise<GitHubNotesHead> {
    checkFiles(paths);
    const token = await this.#scopedToken();
    const { oid: current, branchId, treeOid } = await this.#branch(token);
    const head: GitHubNotesHead = { oid: current, branchId, files: new Map() };
    if (!paths.length) return head;
    const root = await this.#tree(token, treeOid);
    const notes = exactTreeEntry(root, folder);
    if (!notes) return head;
    if (notes.type !== 'tree' || notes.mode !== '040000') throw new GitHubNotesError('conflict');
    const entries = await this.#tree(token, notes.sha);
    for (const path of paths) {
      const entry = exactTreeEntry(entries, path.slice(folder.length + 1));
      if (!entry) continue;
      if (entry.type !== 'blob' || entry.mode !== '100644' || (entry.size !== undefined && entry.size > maxFileBytes)) {
        throw new GitHubNotesError('conflict');
      }
      head.files.set(path, await this.#blob(token, entry));
    }
    return head;
  }

  async commit(head: Head, files: ReadonlyMap<string, Uint8Array>): Promise<void> {
    checkFiles([...files.keys()]);
    parse(oid, head.oid, 'conflict');
    parse(nodeId, head.branchId, 'conflict');
    if (!files.size) throw new GitHubNotesError('conflict');
    const additions = [...files].map(([path, bytes]) => {
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > maxFileBytes) throw new GitHubNotesError('conflict');
      return { path, contents: Buffer.from(bytes).toString('base64') };
    });

    const token = await this.#scopedToken();
    const current = await this.#branch(token);
    if (current.oid !== head.oid || current.branchId !== head.branchId) throw new GitHubNotesError('conflict');
    const data = await this.#graph(token, commitNotes, {
      input: {
        branch: { id: head.branchId }, expectedHeadOid: head.oid,
        message: { headline: 'Publish brAIn notes' }, fileChanges: { additions },
      },
    }, true);
    const receipt = parse(commitData, data, 'uncertain').createCommitOnBranch;
    if (receipt.ref.id !== head.branchId || receipt.ref.target.oid !== receipt.commit.oid || receipt.commit.oid === head.oid) {
      throw new GitHubNotesError('uncertain');
    }
  }

  async #scopedToken(): Promise<string> {
    const now = Date.now();
    if (this.#token && this.#token.expiresAt - now > 30_000) return this.#token.value;
    const unix = Math.floor(now / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const claims = Buffer.from(JSON.stringify({ iat: unix - 60, exp: unix + 540, iss: this.config.appId })).toString('base64url');
    const input = `${header}.${claims}`;
    const jwt = `${input}.${sign('RSA-SHA256', Buffer.from(input), this.config.privateKey).toString('base64url')}`;
    const result = await this.#request(`/app/installations/${this.#destination.installationId}/access_tokens`, jwt, {
      repository_ids: [this.#destination.repositoryId], permissions: { contents: 'write' },
    });
    const issued = parse(credentials, result, 'denied');
    const expiresAt = Date.parse(issued.expires_at);
    const remaining = expiresAt - Date.now();
    if (issued.repositories[0].id !== this.#destination.repositoryId || !Number.isFinite(expiresAt) || remaining <= 30_000 || remaining > 65 * 60_000) {
      throw new GitHubNotesError('denied');
    }
    this.#token = { value: issued.token, expiresAt };
    return issued.token;
  }

  async #branch(token: string): Promise<Head & { treeOid: string }> {
    const repo = parse(repoIdentity, await this.#request(this.#repoPath, token), 'denied');
    if (repo.id !== this.#destination.repositoryId || repo.full_name.toLowerCase() !== this.#repoName) throw new GitHubNotesError('denied');
    const raw = await this.#graph(token, readBranch, { id: repo.node_id, ref: `refs/heads/${this.#destination.branch}` });
    const { node } = parse(branchData, raw, 'denied');
    if (node.id !== repo.node_id || node.nameWithOwner.toLowerCase() !== this.#repoName || node.ref.name !== this.#destination.branch) {
      throw new GitHubNotesError('denied');
    }
    return { oid: node.ref.target.oid, branchId: node.ref.id, treeOid: node.ref.target.tree.oid };
  }

  async #tree(token: string, treeOid: string) {
    const result = await this.#request(`${this.#repoPath}/git/trees/${treeOid}`, token, undefined, false, 12 * 1024 * 1024);
    const tree = parse(treeShape, result, 'conflict');
    if (tree.sha !== treeOid) throw new GitHubNotesError('conflict');
    return tree.tree;
  }

  async #blob(token: string, entry: z.infer<typeof treeEntry>): Promise<Uint8Array> {
    const result = await this.#request(`${this.#repoPath}/git/blobs/${entry.sha}`, token, undefined, false, 1024 + maxFileBytes * 2);
    const blob = parse(blobShape, result, 'conflict');
    const canonical = blob.content.replace(/[\r\n]/gu, '');
    const bytes = Buffer.from(canonical, 'base64');
    if (blob.sha !== entry.sha || bytes.byteLength !== blob.size || bytes.toString('base64') !== canonical ||
        (entry.size !== undefined && entry.size !== blob.size)) throw new GitHubNotesError('conflict');
    const hash = createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');
    if (hash !== entry.sha) throw new GitHubNotesError('conflict');
    return bytes;
  }

  async #graph(token: string, query: string, variables: object, mutation = false): Promise<unknown> {
    const failure = mutation ? 'uncertain' : 'unavailable';
    const result = parse(graphResponse, await this.#request('/graphql', token, { query, variables }, mutation), failure);
    if (result.errors?.length) {
      if (result.errors.every(({ type }) => type === 'STALE_DATA')) throw new GitHubNotesError('conflict');
      if (result.errors.every(({ type }) => type === 'FORBIDDEN' || type === 'NOT_FOUND')) throw new GitHubNotesError('denied');
      throw new GitHubNotesError(failure);
    }
    return result.data;
  }

  async #request(path: string, token: string, body?: object, mutation = false, limit = 1024 * 1024): Promise<unknown> {
    const init: RequestInit = {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error',
      headers: {
        accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': apiVersion,
        'user-agent': 'brAIn-Notes', ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(8_000),
    };
    await this.config.beforeDispatch();
    let response: Response;
    try { response = await this.request(api + path, init); }
    catch { throw new GitHubNotesError(mutation ? 'uncertain' : 'unavailable'); }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new GitHubNotesError(statusFailure(response, mutation));
    }
    try { return await limitedJson(response, limit); }
    catch { throw new GitHubNotesError(mutation ? 'uncertain' : 'unavailable'); }
  }
}
