import { createHmac, hkdfSync, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { compactId, notionId, notionPublicationMarkerPrefix } from './notion-api.js';

type NoteVersion = { id: string; lastEditedAt: string };
export type NotionPublishOperation = {
  subject: string;
  sourceId: string;
  from: NoteVersion;
  to?: NoteVersion;
};

type VerifyJob = (client: Pick<PoolClient, 'query'>) => Promise<void>;
type Claim = { kind: 'claimed'; claimId: string } | { kind: 'pending' | 'stale' };

const version = z.object({ id: z.uuid(), lastEditedAt: z.iso.datetime() });
const operation = z.object({
  subject: z.string().min(1), sourceId: notionId, from: version, to: version.optional(),
}).refine(({ from, to }) => from.id.toLowerCase() !== to?.id.toLowerCase());

export class NotionPublicationStore {
  readonly #markerKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer) {
    this.#markerKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn Notion note publication v1', 32));
  }

  marker(request: NotionPublishOperation): string {
    return notionPublicationMarkerPrefix + this.#digest(operation.parse(request));
  }

  async claim(request: NotionPublishOperation, verifyJob: VerifyJob): Promise<Claim> {
    const parsed = operation.safeParse(request);
    if (!parsed.success) return { kind: 'stale' };
    const { subject, from, to } = parsed.data;
    const markerKey = this.#digest(parsed.data);
    const fromId = from.id.toLowerCase();
    const toId = to?.id.toLowerCase();
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      // Note edits, linking and erasure share this owner lock.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [subject]);
      const { rows } = await client.query<{ id: string; updated_at: Date }>(`
        SELECT id, updated_at FROM second_brain_notes
        WHERE subject_key = $1 AND id = ANY($2::uuid[]) AND status = 'open'
      `, [subject, toId ? [fromId, toId] : [fromId]]);
      // Compare at the same precision as the exported note's lastEditedAt.
      const versions = new Map(rows.map(({ id, updated_at }) => [id, updated_at.toISOString()]));
      const current = versions.get(fromId) === from.lastEditedAt && (!to || versions.get(to.id.toLowerCase()) === to.lastEditedAt);
      let linked = true;
      if (current && toId) {
        const edge = await client.query(`
          SELECT 1 FROM second_brain_note_links WHERE subject_key = $1 AND from_note_id = $2 AND to_note_id = $3
        `, [subject, fromId, toId]);
        linked = edge.rowCount === 1;
      }
      if (!current || !linked) {
        await client.query('COMMIT');
        return { kind: 'stale' };
      }

      await verifyJob(client);
      const claimId = randomUUID();
      const result = await client.query(`
        INSERT INTO second_brain_notion_claims (subject_key, marker_key, claim_id, from_note_id, to_note_id)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (subject_key, marker_key) DO NOTHING
      `, [subject, markerKey, claimId, fromId, toId ?? null]);
      await client.query('COMMIT');
      return result.rowCount === 1 ? { kind: 'claimed', claimId } : { kind: 'pending' };
    } catch (error) {
      try { await client.query('ROLLBACK'); }
      catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  async release(request: NotionPublishOperation, claimId: string): Promise<void> {
    const parsed = operation.safeParse(request);
    if (!parsed.success || !z.uuid().safeParse(claimId).success) return;
    // Only a definitive rejection makes the reservation eligible for release.
    await this.pool.query(`
      DELETE FROM second_brain_notion_claims WHERE subject_key = $1 AND marker_key = $2 AND claim_id = $3
    `, [parsed.data.subject, this.#digest(parsed.data), claimId]);
  }

  #digest({ subject, sourceId, from, to }: NotionPublishOperation): string {
    const scope = [subject, compactId(sourceId), from.id.toLowerCase(), to?.id.toLowerCase() ?? null];
    return createHmac('sha256', this.#markerKey).update(JSON.stringify(scope)).digest('hex');
  }
}
