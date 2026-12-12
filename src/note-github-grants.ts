import { createHmac, hkdfSync, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { GitHubNotesDestination } from './note-github-api.js';

type VerifyJob = (db: Pick<Pool, 'query'>) => Promise<void>;

export class GitHubNoteGrants {
  readonly #key: Buffer;

  constructor(private readonly pool: Pool, key: Buffer) {
    this.#key = Buffer.from(hkdfSync('sha256', key, '', 'brAIn GitHub notes grant v1', 32));
  }

  forOwner(subject: string, appId: string | undefined, destination: GitHubNotesDestination | null, receivedAt: string,
    verifyWrite: VerifyJob, verifyRevoke: VerifyJob) {
    const binding = destination && appId ? this.#bindingKey(subject, appId, destination) : null;
    return {
      current: async (): Promise<string | null> => {
        if (!binding) return null;
        const { rows } = await this.pool.query<{ generation: string }>(`
          SELECT generation FROM second_brain_github_grants WHERE subject_key = $1 AND binding_key = $2
        `, [subject, binding]);
        return rows[0]?.generation ?? null;
      },
      enable: async (): Promise<void> => {
        if (!binding) throw new Error('GitHub notes destination unavailable');
        await this.#update(subject, verifyWrite, async (client) => {
          const result = await client.query(`
            INSERT INTO second_brain_github_grants (subject_key, binding_key, generation)
            SELECT $1, $2, $3 WHERE NOT EXISTS (
              SELECT 1 FROM telegram_erased_subjects WHERE subject_key = $1 AND erased_at >= $4
            )
            ON CONFLICT (subject_key) DO UPDATE SET binding_key = EXCLUDED.binding_key, generation = EXCLUDED.generation
          `, [subject, binding, randomUUID(), receivedAt]);
          if (result.rowCount !== 1) throw new Error('GitHub notes request expired');
        });
      },
      disable: (): Promise<void> => this.#update(subject, verifyRevoke, async (client) => {
        await client.query('DELETE FROM second_brain_github_grants WHERE subject_key = $1', [subject]);
      }),
    };
  }

  #bindingKey(subject: string, appId: string, { installationId, repositoryId, owner, repo, branch }: GitHubNotesDestination): string {
    return createHmac('sha256', this.#key).update(JSON.stringify([subject, appId, installationId, repositoryId,
      owner.toLowerCase(), repo.toLowerCase(), branch])).digest('hex');
  }

  async #update(subject: string, verifyJob: VerifyJob, action: (client: Pick<Pool, 'query'>) => Promise<void>): Promise<void> {
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [subject]);
      await verifyJob(client);
      await action(client);
      await client.query('COMMIT');
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  }
}
