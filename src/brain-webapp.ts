import { readFileSync } from 'node:fs';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { loadBrainSnapshot, type BrainSnapshot } from './brain-view.js';
import { brainWebAppApiCsp, brainWebAppCss, brainWebAppHtml, brainWebAppPageCsp } from './brain-webapp-page.js';
import { verifyInitData } from './brain-webapp-auth.js';
import { noteLabelKey, type SecondBrain } from './second-brain.js';

/**
 * The brain map Mini App server (docs/BRAIN_VIEW.md, stage B). Read-only: GET /app/brain and its script and stylesheet, and
 * two POST endpoints that answer only the Telegram user whose initData (Authorization: tma <initData>) verified.
 *
 *   POST /app/brain/api/snapshot  the owner's graph: ids, titles, folder and tag keys, dates, 160-character snippets, links.
 *   POST /app/brain/api/note      the full body of one of the owner's own open notes, by id.
 *
 * Nothing here logs initData, a user id, a note title or a body.
 */

export const brainWebAppBodyLimit = 8 * 1024;

export type BrainWebAppLimits = {
  /** Requests one verified Telegram user may make per window. */
  perUser: number;
  /** API requests of everyone together per window, counted before any HMAC is computed. */
  global: number;
  windowMs: number;
};

export const defaultBrainWebAppLimits: BrainWebAppLimits = { perUser: 30, global: 600, windowMs: 60_000 };

export interface BrainWebAppOptions {
  botToken: string;
  /** The owner's privacy subject, derived exactly as the worker does: privacySubject(key, 'telegram', TELEGRAM_ACCOUNT_ID, senderId). */
  subjectFor(senderId: string): string;
  /** The same check the bot applies before it answers (subscription, active-user list or the Demo Day window). */
  hasAccess(senderId: string): Promise<boolean>;
  store: Pick<SecondBrain, 'brainNotes' | 'get'>;
  /** The compiled page script. Defaults to dist/src/brain-webapp/client.js next to this module. */
  script?: string;
  limits?: Partial<BrainWebAppLimits>;
  now?: () => Date;
  log?: (line: string) => void;
}

/** What the page receives for one note of the graph. Folder and tags are keys into `folders` and `tags`. */
export type BrainWebAppNote = {
  id: string; title: string; folder?: string; tags: string[]; receivedAt: string; snippet: string; photo?: true;
};

export type BrainWebAppSnapshot = {
  notes: BrainWebAppNote[];
  folders: BrainSnapshot['folders'];
  unfiled: number;
  tags: BrainSnapshot['tags'];
  links: BrainSnapshot['links'];
  /** Two notes that share `count` tags. */
  sharedTags: { a: string; b: string; count: number }[];
  truncated: boolean;
  relationsTruncated: boolean;
};

/**
 * The snapshot as the page gets it: summaries only, never a note body. Folder and tag spellings are reduced to their keys, so
 * «Учёба» and «учеба» are one colour and one chip; the display names come once, in `folders` and `tags`.
 */
export function brainWebAppSnapshot(snapshot: BrainSnapshot): BrainWebAppSnapshot {
  return {
    notes: snapshot.notes.map((note) => {
      const folder = note.folder ? noteLabelKey(note.folder) : '';
      return {
        id: note.id, title: note.title, ...(folder ? { folder } : {}),
        tags: [...new Set(note.tags.map(noteLabelKey).filter(Boolean))], receivedAt: note.receivedAt, snippet: note.snippet,
        ...(note.photo ? { photo: true as const } : {}),
      };
    }),
    folders: snapshot.folders.map(({ key, name, count }) => ({ key, name, count })),
    unfiled: snapshot.unfiled,
    tags: snapshot.tags.map(({ key, name, count }) => ({ key, name, count })),
    links: snapshot.links.map(({ from, to }) => ({ from, to })),
    sharedTags: snapshot.sharedTags.map(({ a, b, tags }) => ({ a, b, count: tags.length })),
    truncated: snapshot.truncated,
    relationsTruncated: snapshot.relationsTruncated,
  };
}

/** The compiled client script (dist/src/brain-webapp/client.js). Read once at startup: a missing build fails fast. */
export function loadBrainWebAppScript(): string {
  return readFileSync(new URL('./brain-webapp/client.js', import.meta.url), 'utf8');
}

/** Fixed-window counters, one per key. Expired windows are dropped as the map grows, so it never holds more than `maxKeys`. */
export class WindowLimiter {
  readonly #windows = new Map<string, { start: number; count: number }>();

  constructor(private readonly limit: number, private readonly windowMs: number, private readonly maxKeys = 10_000) {}

  /** 0 when the request may go ahead, otherwise the seconds until the key's window resets. */
  take(key: string, now: number): number {
    let window = this.#windows.get(key);
    if (!window || now - window.start >= this.windowMs) {
      if (!window && this.#windows.size >= this.maxKeys) {
        for (const [stale, entry] of this.#windows) if (now - entry.start >= this.windowMs) this.#windows.delete(stale);
        // Still full: every key is inside its window. Refuse the new one rather than grow without bound.
        if (this.#windows.size >= this.maxKeys) return Math.max(1, Math.ceil(this.windowMs / 1000));
      }
      window = { start: now, count: 0 };
      this.#windows.set(key, window);
    }
    if (window.count >= this.limit) return Math.max(1, Math.ceil((window.start + this.windowMs - now) / 1000));
    window.count++;
    return 0;
  }

  get size(): number {
    return this.#windows.size;
  }
}

const noteRequest = z.object({ id: z.uuid() }).strict();
const snapshotRequest = z.object({}).strict();

type Refusal = { status: number; error: string; retryAfter?: number };

/** Common to every answer of this scope. Pages and API alike are personal: never cached, never sent with a referrer. */
function secureHeaders(reply: FastifyReply, csp: string): void {
  reply.header('cache-control', 'no-store')
    .header('x-content-type-options', 'nosniff')
    .header('referrer-policy', 'no-referrer')
    .header('content-security-policy', csp);
}

/**
 * Adds the Mini App routes. Called only when brainWebAppSettings() is enabled; otherwise none of these paths exist and
 * Fastify answers 404.
 */
export function registerBrainWebApp(app: FastifyInstance, options: BrainWebAppOptions): void {
  const limits = { ...defaultBrainWebAppLimits, ...options.limits };
  const now = options.now ?? (() => new Date());
  const log = options.log ?? ((line: string) => console.log(line));
  const script = options.script ?? loadBrainWebAppScript();
  const everyone = new WindowLimiter(limits.global, limits.windowMs, 1);
  const perUser = new WindowLimiter(limits.perUser, limits.windowMs);
  const owners = new WeakMap<FastifyRequest, string>();

  app.register(async (scope) => {
    // JSON only, at most 8 KB. Any other content type is 415, a larger body 413, before a handler runs.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: brainWebAppBodyLimit }, (_request, body, done) => {
      try {
        done(null, body === '' ? {} : JSON.parse(body as string));
      } catch {
        done(Object.assign(new Error('Invalid JSON'), { statusCode: 400 }), undefined);
      }
    });

    scope.addHook('onSend', async (request, reply, payload) => {
      secureHeaders(reply, request.routeOptions.url === '/app/brain' && reply.statusCode === 200 ? brainWebAppPageCsp : brainWebAppApiCsp);
      return payload;
    });

    scope.setErrorHandler((error: FastifyError, _request, reply) => {
      const status = error.statusCode === 413 || error.statusCode === 415 || error.statusCode === 400 ? error.statusCode : 500;
      if (status === 500) log('Brain map request failed');
      return reply.code(status).type('application/json; charset=utf-8').send({ error: status === 500 ? 'unavailable' : 'bad_request' });
    });

    scope.get('/app/brain', async (_request, reply) => reply.type('text/html; charset=utf-8').send(brainWebAppHtml));
    scope.get('/app/brain/app.js', async (_request, reply) => reply.type('text/javascript; charset=utf-8').send(script));
    scope.get('/app/brain/app.css', async (_request, reply) => reply.type('text/css; charset=utf-8').send(brainWebAppCss));

    const refuse = (reply: FastifyReply, { status, error, retryAfter }: Refusal) => {
      if (retryAfter) reply.header('retry-after', String(retryAfter));
      return reply.code(status).type('application/json; charset=utf-8').send({ error });
    };

    /**
     * Runs before both API handlers: global cap, initData check, per-user cap, then the bot's own access check. Only a
     * request that passed all four reaches a handler, and the handler reads the owner from here, never from the body.
     */
    const authenticate = async (request: FastifyRequest, reply: FastifyReply) => {
      const at = now();
      const busy = everyone.take('all', at.getTime());
      if (busy) return refuse(reply, { status: 429, error: 'busy', retryAfter: busy });
      const header = request.headers.authorization;
      const match = typeof header === 'string' ? /^tma ([^\s]+)$/u.exec(header) : null;
      const verified = match ? verifyInitData(match[1]!, options.botToken, at) : null;
      if (!verified?.ok) return refuse(reply, { status: 401, error: 'auth' });
      const wait = perUser.take(verified.userId, at.getTime());
      if (wait) return refuse(reply, { status: 429, error: 'slow_down', retryAfter: wait });
      if (!await options.hasAccess(verified.userId)) return refuse(reply, { status: 403, error: 'forbidden' });
      owners.set(request, options.subjectFor(verified.userId));
    };

    scope.post('/app/brain/api/snapshot', { bodyLimit: brainWebAppBodyLimit, preHandler: authenticate }, async (request, reply) => {
      const subject = owners.get(request);
      if (!subject) return refuse(reply, { status: 401, error: 'auth' });
      if (!snapshotRequest.safeParse(request.body ?? {}).success) return refuse(reply, { status: 400, error: 'bad_request' });
      const snapshot = brainWebAppSnapshot(await loadBrainSnapshot(options.store, subject));
      return reply.type('application/json; charset=utf-8').send(snapshot);
    });

    scope.post('/app/brain/api/note', { bodyLimit: brainWebAppBodyLimit, preHandler: authenticate }, async (request, reply) => {
      const subject = owners.get(request);
      if (!subject) return refuse(reply, { status: 401, error: 'auth' });
      const body = noteRequest.safeParse(request.body);
      if (!body.success) return refuse(reply, { status: 400, error: 'bad_request' });
      // The store reads only this owner's rows: another owner's id is simply not found, exactly like an id that never existed.
      const note = await options.store.get(subject, body.data.id.toLowerCase());
      if (!note || note.status !== 'open') return refuse(reply, { status: 404, error: 'not_found' });
      return reply.type('application/json; charset=utf-8').send({ id: note.id.toLowerCase(), title: note.title, body: note.body });
    });
  });
}
