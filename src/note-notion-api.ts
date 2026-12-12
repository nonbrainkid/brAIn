import { z } from 'zod';
import { JobLeaseLostError } from './job-lease.js';
import { actionKey, columns, compactId, notionId, notionPublicationMarkerPrefix, NOTION_API_VERSION } from './notion-api.js';
import { maxNoteLength, noteTagsSchema } from './second-brain.js';
import { SubscriptionInactiveError } from './subscriptions.js';

export { notionPublicationMarkerPrefix } from './notion-api.js';
export const notionPublicationLinkLabel = 'Связанная заметка brAIn · ';

const tagsColumn = 'Tags';
const requiredColumns = { [columns.title]: 'title', [columns.body]: 'rich_text', [columns.action]: 'rich_text' };
const sourceObject = z.object({
  object: z.literal('data_source'), id: notionId, in_trash: z.boolean().optional(), is_archived: z.boolean().optional(),
  properties: z.record(z.string(), z.object({ type: z.string() })),
});
const pageObject = z.object({
  object: z.literal('page'), id: notionId, in_trash: z.boolean(), is_archived: z.boolean().optional(),
  parent: z.object({ type: z.literal('data_source_id'), data_source_id: notionId }),
  properties: z.record(z.string(), z.unknown()),
});
const listObject = z.object({
  results: z.array(z.unknown()), has_more: z.boolean(), next_cursor: z.string().min(1).max(2000).nullish(),
});
const richText = z.array(z.object({ plain_text: z.string() }));
const titleProperty = z.object({ title: richText });
const textProperty = z.object({ rich_text: richText });
const tagsProperty = z.object({ multi_select: z.array(z.object({ name: z.string() })) });
const textLabel = z.object({
  type: z.literal('text'), text: z.object({ content: z.literal(notionPublicationLinkLabel), link: z.null().optional() }),
  plain_text: z.literal(notionPublicationLinkLabel).optional(),
});
const pageMention = z.object({ type: z.literal('mention'), mention: z.object({ type: z.literal('page'), page: z.object({ id: notionId }) }) });
const linkBlock = z.object({
  object: z.literal('block'), id: notionId, type: z.literal('paragraph'), in_trash: z.literal(false),
  parent: z.object({ type: z.literal('page_id'), page_id: notionId }),
  paragraph: z.object({ rich_text: z.tuple([textLabel, pageMention]) }),
});
const publisherNote = z.object({ title: z.string().trim().min(1).max(180), body: z.string().min(1).max(maxNoteLength), tags: noteTagsSchema });

type WriteError = 'unavailable' | 'definite' | 'uncertain' | 'conflict';
type Method = 'GET' | 'POST' | 'PATCH';
export type PublishedNotionNote = { id: string; url: string; marker: string; title: string; body: string; tags: string[] };

export class NotionPublicationError extends Error {
  constructor(readonly code: WriteError, readonly retryAfterSeconds?: number) {
    super(`Notion publication ${code}`);
    this.name = 'NotionPublicationError';
  }
}

function textPart(content: string) {
  return { type: 'text', text: { content } };
}

function textParts(input: string) {
  const parts: ReturnType<typeof textPart>[] = [];
  let part = '';
  for (const character of input) {
    if (part.length + character.length > 2000) {
      parts.push(textPart(part));
      part = '';
    }
    part += character;
  }
  if (part) parts.push(textPart(part));
  return parts;
}

function joinText(parts: z.infer<typeof richText>): string {
  return parts.map(({ plain_text }) => plain_text).join('');
}

function checkMarker(marker: string) {
  if (!marker.startsWith(notionPublicationMarkerPrefix) || !actionKey.safeParse(marker).success) {
    throw new NotionPublicationError('definite');
  }
}

function exactLink(value: unknown, fromPageId: string, toPageId: string): boolean {
  const parsed = linkBlock.safeParse(value);
  if (!parsed.success) return false;
  return compactId(parsed.data.parent.page_id) === compactId(fromPageId)
    && compactId(parsed.data.paragraph.rich_text[1].mention.page.id) === compactId(toPageId);
}

function checkedId(id: string): string {
  if (!notionId.safeParse(id).success) throw new NotionPublicationError('definite');
  return id;
}

function boundaryError(error: unknown): boolean {
  return error instanceof JobLeaseLostError || error instanceof SubscriptionInactiveError;
}

export class NotionNotePublisher {
  readonly #sourceId: string;
  readonly #sourcePath: string;

  constructor(private readonly config: { token: string; sourceId: string }, private readonly request = globalThis.fetch) {
    if (!config.token || /\s/u.test(config.token)) throw new NotionPublicationError('definite');
    this.#sourceId = checkedId(config.sourceId);
    this.#sourcePath = `/data_sources/${this.#sourceId}`;
  }

  async schema(): Promise<'ready' | 'missing'> {
    const source = sourceObject.safeParse(await this.#api(this.#sourcePath, 'GET'));
    if (!source.success || source.data.in_trash || source.data.is_archived
      || compactId(source.data.id) !== compactId(this.#sourceId)
      || Object.entries(requiredColumns).some(([name, type]) => source.data.properties[name]?.type !== type)) {
      throw new NotionPublicationError('conflict');
    }
    const tags = source.data.properties[tagsColumn];
    if (!tags) return 'missing';
    if (tags.type !== 'multi_select') throw new NotionPublicationError('conflict');
    return 'ready';
  }

  async prepare(): Promise<void> {
    if (await this.schema() === 'ready') return;
    try {
      await this.#api(this.#sourcePath, 'PATCH', { properties: { [tagsColumn]: { multi_select: {} } } });
    } catch (error) {
      if (!(error instanceof NotionPublicationError && error.code === 'uncertain')) throw error;
    }
    try {
      if (await this.schema() === 'ready') return;
    } catch (error) {
      if (boundaryError(error)) throw error;
    }
    throw new NotionPublicationError('uncertain');
  }

  async find(marker: string): Promise<PublishedNotionNote | null> {
    checkMarker(marker);
    const list = listObject.safeParse(await this.#api(`${this.#sourcePath}/query`, 'POST', {
      page_size: 2, result_type: 'page', filter: { property: columns.action, rich_text: { equals: marker } },
    }));
    if (!list.success) throw new NotionPublicationError('unavailable');
    if (list.data.has_more || list.data.next_cursor || list.data.results.length > 1) throw new NotionPublicationError('conflict');
    if (!list.data.results.length) return null;
    const page = this.#decodeNote(list.data.results[0]);
    if (page.marker !== marker) throw new NotionPublicationError('conflict');
    return page;
  }

  async create(marker: string, note: { title: string; body: string; tags: readonly string[] }): Promise<void> {
    checkMarker(marker);
    const parsed = publisherNote.safeParse(note);
    if (!parsed.success) throw new NotionPublicationError('definite');
    const { title, body, tags } = parsed.data;
    const response = await this.#api('/pages', 'POST', {
      parent: { type: 'data_source_id', data_source_id: this.#sourceId }, notifications: { mode: 'silent' },
      properties: {
        [columns.title]: { title: [textPart(title)] },
        [columns.body]: { rich_text: textParts(body) },
        [columns.action]: { rich_text: [textPart(marker)] },
        [tagsColumn]: { multi_select: [...new Set(tags)].map((name) => ({ name })) },
      },
    });
    try {
      if (this.#decodeNote(response).marker === marker) return;
    } catch (error) {
      if (!(error instanceof NotionPublicationError)) throw error;
    }
    throw new NotionPublicationError('uncertain');
  }

  async read(pageId: string): Promise<PublishedNotionNote | null> {
    const response = await this.#api(`/pages/${checkedId(pageId)}`, 'GET', undefined, true);
    if (response === null) return null;
    const page = this.#decodeNote(response);
    if (compactId(page.id) !== compactId(pageId)) throw new NotionPublicationError('conflict');
    return page;
  }

  async hasLink(fromPageId: string, toPageId: string): Promise<boolean> {
    const path = `/blocks/${checkedId(fromPageId)}/children`;
    checkedId(toPageId);
    if (compactId(fromPageId) === compactId(toPageId)) throw new NotionPublicationError('definite');
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const query = new URLSearchParams({ page_size: '100', ...(cursor && { start_cursor: cursor }) });
      const list = listObject.safeParse(await this.#api(`${path}?${query}`, 'GET'));
      if (!list.success || list.data.results.length > 100) throw new NotionPublicationError('unavailable');
      if (list.data.results.some((result) => exactLink(result, fromPageId, toPageId))) return true;
      if (!list.data.has_more && !list.data.next_cursor) return false;
      if (!list.data.has_more || !list.data.next_cursor || seenCursors.has(list.data.next_cursor)) break;
      cursor = list.data.next_cursor;
      seenCursors.add(cursor);
    }
    throw new NotionPublicationError('unavailable');
  }

  async appendLink(fromPageId: string, toPageId: string): Promise<void> {
    const path = `/blocks/${checkedId(fromPageId)}/children`;
    checkedId(toPageId);
    if (compactId(fromPageId) === compactId(toPageId)) throw new NotionPublicationError('definite');
    const receipt = listObject.safeParse(await this.#api(path, 'PATCH', {
      children: [{ object: 'block', type: 'paragraph', paragraph: { rich_text: [
        textPart(notionPublicationLinkLabel), { type: 'mention', mention: { type: 'page', page: { id: toPageId } } },
      ] } }],
      notifications: { mode: 'silent' },
    }));
    if (!receipt.success || receipt.data.has_more || receipt.data.results.length !== 1
        || !exactLink(receipt.data.results[0], fromPageId, toPageId)) throw new NotionPublicationError('uncertain');
  }

  #decodeNote(value: unknown): PublishedNotionNote {
    const page = pageObject.safeParse(value);
    if (!page.success || page.data.in_trash || page.data.is_archived
      || compactId(page.data.parent.data_source_id) !== compactId(this.#sourceId)) throw new NotionPublicationError('conflict');
    const { id, properties } = page.data;
    const title = titleProperty.safeParse(properties[columns.title]);
    const body = textProperty.safeParse(properties[columns.body]);
    const action = textProperty.safeParse(properties[columns.action]);
    const tags = tagsProperty.safeParse(properties[tagsColumn]);
    if (!title.success || !body.success || !action.success || !tags.success) throw new NotionPublicationError('conflict');
    const marker = joinText(action.data.rich_text);
    if (!marker.startsWith(notionPublicationMarkerPrefix)) throw new NotionPublicationError('conflict');
    return { id, url: `https://app.notion.com/p/${compactId(id)}`, marker,
      title: joinText(title.data.title), body: joinText(body.data.rich_text), tags: tags.data.multi_select.map(({ name }) => name) };
  }

  async #api(path: string, method: Method, body?: object, missingAllowed = false): Promise<unknown> {
    const writes = method !== 'GET' && !path.endsWith('/query');
    const failure = writes ? 'uncertain' : 'unavailable';
    let response: Response;
    try {
      response = await this.request(`https://api.notion.com/v1${path}`, {
        method, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error',
        headers: { authorization: `Bearer ${this.config.token}`, 'notion-version': NOTION_API_VERSION, 'content-type': 'application/json' },
        signal: AbortSignal.timeout(7_000),
      });
    } catch (error) {
      if (error instanceof NotionPublicationError || boundaryError(error)) throw error;
      throw new NotionPublicationError(failure);
    }

    if (!response.ok) {
      if (missingAllowed && response.status === 404) return null;
      const retry = Number(response.headers.get('retry-after'));
      const retryAfter = response.status === 429 && Number.isSafeInteger(retry) && retry > 0 ? retry : undefined;
      const definitive = [400, 401, 403, 404, 422, 429].includes(response.status);
      throw new NotionPublicationError(writes && definitive ? 'definite' : failure, retryAfter);
    }
    return response.json().catch(() => { throw new NotionPublicationError(failure); });
  }
}
