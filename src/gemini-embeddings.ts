import { z } from 'zod';

export class EmbeddingError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'EmbeddingError';
  }
}

export interface Embedder {
  readonly model: string;
  readonly dimensions: number;
  embedDocuments(items: { title: string; text: string }[]): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
}

const maxBatch = 100;
const response = z.object({ embeddings: z.array(z.object({ values: z.array(z.number()) })) });

function normalize(values: number[], dimensions: number): number[] {
  if (values.length !== dimensions || values.some((value) => !Number.isFinite(value))) {
    throw new EmbeddingError('Invalid embedding response', 502);
  }
  const length = Math.hypot(...values);
  if (!(length > 0)) throw new EmbeddingError('Invalid embedding response', 502);
  return values.map((value) => value / length);
}

/**
 * Gemini embeddings over plain fetch (https://ai.google.dev/gemini-api/docs/embeddings). gemini-embedding-001 takes a
 * taskType (RETRIEVAL_DOCUMENT / RETRIEVAL_QUERY); gemini-embedding-2 has no task field and expects the task as a text
 * prefix instead. Vectors are unit length so cosine similarity is a dot product.
 */
export class GeminiEmbedder implements Embedder {
  readonly #taskType: boolean;

  constructor(private readonly key: string, readonly model: string, readonly dimensions: number,
    private readonly request: typeof fetch = globalThis.fetch) {
    if (!key.trim() || !/^gemini-embedding-[a-z0-9.-]{1,60}$/u.test(model) || !Number.isInteger(dimensions)
      || dimensions < 8 || dimensions > 3072) throw new EmbeddingError('Invalid embedding configuration');
    this.#taskType = model.endsWith('-001');
  }

  async embedDocuments(items: { title: string; text: string }[]): Promise<number[][]> {
    const result: number[][] = [];
    for (let start = 0; start < items.length; start += maxBatch) {
      const batch = items.slice(start, start + maxBatch);
      result.push(...await this.#embed(batch.map(({ title, text }) => this.#taskType ? text
        : `title: ${title.trim() || 'none'} | text: ${text}`), 'RETRIEVAL_DOCUMENT',
        this.#taskType ? batch.map(({ title }) => title.trim() || undefined) : []));
    }
    return result;
  }

  async embedQuery(text: string): Promise<number[]> {
    const [vector] = await this.#embed([this.#taskType ? text : `task: search result | query: ${text}`], 'RETRIEVAL_QUERY', []);
    if (!vector) throw new EmbeddingError('Invalid embedding response', 502);
    return vector;
  }

  async #embed(texts: string[], taskType: string, titles: (string | undefined)[]): Promise<number[][]> {
    if (!texts.length) return [];
    let reply: Response;
    try {
      reply = await this.request(`https://generativelanguage.googleapis.com/v1beta/models/${this.model}:batchEmbedContents`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': this.key },
        body: JSON.stringify({ requests: texts.map((text, index) => ({
          model: 'models/' + this.model, content: { parts: [{ text }] }, outputDimensionality: this.dimensions,
          ...(this.#taskType ? { taskType, ...(taskType === 'RETRIEVAL_DOCUMENT' && titles[index] ? { title: titles[index] } : {}) } : {}),
        })) }),
        redirect: 'error', signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new EmbeddingError('Embedding request failed', 503);
    }
    if (!reply.ok) throw new EmbeddingError('Embedding request was rejected', reply.status);
    let parsed: z.infer<typeof response>;
    try { parsed = response.parse(await reply.json()); }
    catch { throw new EmbeddingError('Invalid embedding response', 502); }
    if (parsed.embeddings.length !== texts.length) throw new EmbeddingError('Invalid embedding response', 502);
    return parsed.embeddings.map(({ values }) => normalize(values, this.dimensions));
  }
}
