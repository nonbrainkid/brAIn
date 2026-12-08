import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { EmbeddingError, type Embedder } from './gemini-embeddings.js';
import type { SecondBrain, SemanticRanker } from './second-brain.js';

export interface SemanticIndexOptions {
  /** Texts one owner may send to the embedding API per UTC day (documents and queries together). */
  dailyTexts: number;
  /** Cosine similarity below which a note is not a semantic candidate. Calibrate per model. */
  minScore: number;
  /** Newest vectors scanned per search. Brute force in Node is fine up to a few thousand notes per owner. */
  maxScanned?: number;
  /** Semantic candidates handed to rank fusion. */
  maxCandidates?: number;
}

export const defaultMaxScannedVectors = 3000;
const failedRetryMs = 10 * 60_000;

type VectorRow = { note_id: string; version: string; sealed_vector: Buffer };

/**
 * Per-owner semantic index over sealed vectors (no pgvector). A vector is as sensitive as the note text, so it is sealed
 * with AES-256-GCM under its own key derived from the note key, and bound (AAD) to owner, note, model, size and note version.
 * Similarity is a dot product of unit vectors in Node, over one owner's newest `maxScanned` notes only.
 */
export class SemanticNoteIndex implements SemanticRanker {
  readonly #key: Buffer;
  readonly #failed = new Map<string, number>();
  readonly #maxScanned: number;
  readonly #maxCandidates: number;
  #pausedUntil = 0;

  constructor(private readonly pool: Pool, key: Buffer, private readonly embedder: Embedder,
    private readonly options: SemanticIndexOptions) {
    if (key.length !== 32) throw new Error('Invalid second brain encryption key');
    this.#key = Buffer.from(hkdfSync('sha256', key, '', 'brAIn second brain note embeddings v1', 32));
    this.#maxScanned = options.maxScanned ?? defaultMaxScannedVectors;
    this.#maxCandidates = options.maxCandidates ?? 10;
  }

  async rank(subjectKey: string, query: string, scope: { start?: string; end?: string }): Promise<string[]> {
    if (!subjectKey || !query.trim() || Date.now() < this.#pausedUntil) return [];
    const { model, dimensions } = this.embedder;
    const { rows } = await this.pool.query<VectorRow>(`
      SELECT vector.note_id, vector.content_version::text AS version, vector.sealed_vector
      FROM second_brain_note_vectors AS vector
      JOIN second_brain_notes AS note ON note.subject_key = vector.subject_key AND note.id = vector.note_id
      WHERE vector.subject_key = $1 AND note.status = 'open' AND vector.model = $2 AND vector.dimensions = $3
        AND vector.content_version = note.updated_at
        AND ($4::timestamptz IS NULL OR note.received_at >= $4) AND ($5::timestamptz IS NULL OR note.received_at < $5)
      ORDER BY note.received_at DESC LIMIT $6
    `, [subjectKey, model, dimensions, scope.start ?? null, scope.end ?? null, this.#maxScanned]);
    if (!rows.length) return [];
    if (!await this.#reserve(subjectKey, 1)) return [];
    let vector: number[];
    try {
      vector = await this.embedder.embedQuery(query.trim());
    } catch (error) {
      await this.#refund(subjectKey, 1);
      this.#pause(error);
      throw error;
    }
    const scored: { id: string; score: number }[] = [];
    for (const row of rows) {
      const stored = this.#unseal(subjectKey, row.note_id, row.version, row.sealed_vector);
      if (!stored) continue;
      let score = 0;
      for (let index = 0; index < vector.length; index++) score += vector[index]! * stored[index]!;
      if (score >= this.options.minScore) scored.push({ id: row.note_id, score });
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, this.#maxCandidates).map(({ id }) => id);
  }

  /** Embeds up to `batch` pending notes (any owner, newest first). Resumable: progress is the table itself. Returns the count stored. */
  async indexPending(brain: Pick<SecondBrain, 'embeddingBacklog'>, batch = 20): Promise<number> {
    if (Date.now() < this.#pausedUntil) return 0;
    const { model, dimensions } = this.embedder;
    const now = Date.now();
    for (const [name, until] of this.#failed) if (until <= now) this.#failed.delete(name);
    const backlog = await brain.embeddingBacklog(model, dimensions, batch, this.options.dailyTexts,
      (subject, id, version) => this.#failed.has(subject + '\n' + id + '\n' + version));
    if (!backlog.length) return 0;
    const grouped = new Map<string, typeof backlog>();
    for (const item of backlog) grouped.set(item.subjectKey, [...(grouped.get(item.subjectKey) ?? []), item]);
    let stored = 0;
    for (const [subjectKey, items] of grouped) {
      const left = Math.max(0, this.options.dailyTexts - await this.#used(subjectKey));
      const allowed = items.slice(0, left);
      if (!allowed.length || !await this.#reserve(subjectKey, allowed.length)) continue;
      let vectors: number[][];
      try {
        vectors = await this.embedder.embedDocuments(allowed.map(({ title, text }) => ({ title, text })));
      } catch (error) {
        await this.#refund(subjectKey, allowed.length);
        // A rejected input must not block the queue forever; transient errors pause everything briefly.
        if (error instanceof EmbeddingError && error.status === 400) {
          for (const item of allowed) this.#failed.set(subjectKey + '\n' + item.id + '\n' + item.version, Date.now() + failedRetryMs);
        } else this.#pause(error);
        continue;
      }
      for (const [index, item] of allowed.entries()) {
        if (await this.#store(subjectKey, item.id, item.version, vectors[index]!)) stored++;
      }
    }
    return stored;
  }

  #pause(error: unknown): void {
    const status = error instanceof EmbeddingError ? error.status : undefined;
    this.#pausedUntil = Date.now() + (status === 429 ? 120_000 : 30_000);
  }

  async #store(subjectKey: string, noteId: string, version: string, vector: number[]): Promise<boolean> {
    const { model, dimensions } = this.embedder;
    const sealed = this.#seal(subjectKey, noteId, version, vector);
    // The foreign key and the version check mean a note forgotten or edited meanwhile never receives this vector.
    const result = await this.pool.query(`
      INSERT INTO second_brain_note_vectors (subject_key, note_id, model, dimensions, content_version, sealed_vector)
      SELECT subject_key, id, $3, $4, $5::timestamptz, $6 FROM second_brain_notes
      WHERE subject_key = $1 AND id = $2 AND updated_at = $5::timestamptz AND status = 'open'
      ON CONFLICT (subject_key, note_id) DO UPDATE SET model = EXCLUDED.model, dimensions = EXCLUDED.dimensions,
        content_version = EXCLUDED.content_version, sealed_vector = EXCLUDED.sealed_vector,
        embedded_at = statement_timestamp()
    `, [subjectKey, noteId, model, dimensions, version, sealed]);
    return result.rowCount === 1;
  }

  async #used(subjectKey: string): Promise<number> {
    const { rows: [row] } = await this.pool.query<{ texts: number }>(`
      SELECT texts FROM second_brain_embedding_budget
      WHERE subject_key = $1 AND day = (statement_timestamp() AT TIME ZONE 'UTC')::date
    `, [subjectKey]);
    return row?.texts ?? 0;
  }

  /** All or nothing: the counter never passes the daily cap, even with concurrent workers. */
  async #reserve(subjectKey: string, texts: number): Promise<boolean> {
    const result = await this.pool.query(`
      INSERT INTO second_brain_embedding_budget AS budget (subject_key, day, texts)
      SELECT $1::text, (statement_timestamp() AT TIME ZONE 'UTC')::date, $2::int WHERE $2::int <= $3::int
      ON CONFLICT (subject_key, day) DO UPDATE SET texts = budget.texts + EXCLUDED.texts
      WHERE budget.texts + EXCLUDED.texts <= $3::int
    `, [subjectKey, texts, this.options.dailyTexts]);
    return result.rowCount === 1;
  }

  async #refund(subjectKey: string, texts: number): Promise<void> {
    await this.pool.query(`
      UPDATE second_brain_embedding_budget SET texts = greatest(0, texts - $2)
      WHERE subject_key = $1 AND day = (statement_timestamp() AT TIME ZONE 'UTC')::date
    `, [subjectKey, texts]).catch(() => undefined);
  }

  #aad(subjectKey: string, noteId: string, version: string): Buffer {
    return Buffer.from(JSON.stringify([subjectKey, noteId, this.embedder.model, this.embedder.dimensions, version]));
  }

  #seal(subjectKey: string, noteId: string, version: string, vector: number[]): Buffer {
    const raw = Buffer.alloc(vector.length * 4);
    vector.forEach((value, index) => raw.writeFloatLE(value, index * 4));
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, nonce);
    cipher.setAAD(this.#aad(subjectKey, noteId, version));
    const sealed = Buffer.concat([cipher.update(raw), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), sealed]);
  }

  #unseal(subjectKey: string, noteId: string, version: string, sealed: Buffer): Float32Array | null {
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.#key, sealed.subarray(0, 12));
      decipher.setAAD(this.#aad(subjectKey, noteId, version));
      decipher.setAuthTag(sealed.subarray(12, 28));
      const raw = Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]);
      if (raw.length !== this.embedder.dimensions * 4) return null;
      const values = new Float32Array(this.embedder.dimensions);
      for (let index = 0; index < values.length; index++) values[index] = raw.readFloatLE(index * 4);
      return values;
    } catch {
      return null;
    }
  }
}
