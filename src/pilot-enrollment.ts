import { createHmac, hkdfSync, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { EntitlementIdentity, SubscriptionAccess } from './subscriptions.js';
import { privacySubject } from './telegram-privacy.js';

export type PilotIdentity = { accountId: string; senderId: string };
export const pilotCohorts = ['founder', 'professor', 'student', 'test'] as const;
export type PilotCohort = typeof pilotCohorts[number];
export type PilotCohortReport = {
  cohort: PilotCohort;
  invited: number;
  joined: number;
  activated: number;
  repeatUsers: number;
  firstInviteDay: string | null;
};

type Queryable = Pick<PoolClient, 'query'>;
type VerifyJob = (client: Queryable) => Promise<void>;
type Invitation = { redeemed_at: Date | null; unexpired: boolean };

const tokenPattern = /^[A-Za-z0-9_-]{32}$/u;
const retention = "interval '2160 hours'";

function validIdentity({ accountId, senderId }: PilotIdentity): boolean {
  return accountId.length > 0 && accountId.length <= 128 && /^[1-9]\d{0,19}$/u.test(senderId);
}

function entitlement(identity: PilotIdentity): EntitlementIdentity {
  return { provider: 'telegram', ...identity };
}

export class PilotEnrollmentStore {
  readonly #invitationKey: Buffer;

  constructor(private readonly pool: Pool, private readonly key: Buffer, private readonly subscriptions: SubscriptionAccess) {
    this.#invitationKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn pilot invitation v1', 32));
  }

  async issue(identity: PilotIdentity, cohort: PilotCohort): Promise<{ token: string; expiresAt: Date } | null> {
    if (!validIdentity(identity) || !pilotCohorts.includes(cohort)) return null;
    return this.#forOwner(identity, async (client, subject) => {
      if (!await this.subscriptions.canAcceptPilotInvite(entitlement(identity), client)) return null;
      const token = randomBytes(24).toString('base64url');
      const { rows: [saved] } = await client.query<{ expires_at: Date }>(`
        INSERT INTO pilot_invitations (account_id, target_subject_key, token_hash, cohort, expires_at)
        VALUES ($1, $2, $3, $4, statement_timestamp() + interval '72 hours')
        ON CONFLICT (account_id, target_subject_key) DO UPDATE SET
          token_hash = EXCLUDED.token_hash, cohort = EXCLUDED.cohort,
          issued_at = EXCLUDED.issued_at, expires_at = EXCLUDED.expires_at
        WHERE pilot_invitations.redeemed_at IS NULL
        RETURNING expires_at
      `, [identity.accountId, subject, this.#tokenHash(subject, token), cohort]);
      return saved ? { token, expiresAt: saved.expires_at } : null;
    });
  }

  async preview(identity: PilotIdentity, token: string): Promise<'available' | 'already-joined' | 'unavailable'> {
    if (!validIdentity(identity) || !tokenPattern.test(token)) return 'unavailable';
    return this.#forOwner(identity, async (client, subject) => {
      const invite = await this.#readInvitation(client, identity, subject, token);
      if (!invite) return 'unavailable';
      if (invite.redeemed_at) {
        return await this.subscriptions.isActive(entitlement(identity), client) ? 'already-joined' : 'unavailable';
      }
      return invite.unexpired && await this.subscriptions.canAcceptPilotInvite(entitlement(identity), client)
        ? 'available' : 'unavailable';
    });
  }

  async claim(identity: PilotIdentity, token: string, receivedAt: string,
    verifyJob: VerifyJob): Promise<'joined' | 'already-joined' | 'unavailable'> {
    const received = new Date(receivedAt);
    if (!validIdentity(identity) || !tokenPattern.test(token) || !Number.isFinite(received.getTime())) return 'unavailable';
    return this.#forOwner(identity, async (client, subject) => {
      const invite = await this.#readInvitation(client, identity, subject, token, true);
      if (!invite) return 'unavailable';
      const erased = await client.query(`
        SELECT 1 FROM telegram_erased_subjects WHERE subject_key = $1 AND erased_at >= $2
      `, [subject, received]);
      if (erased.rowCount) return 'unavailable';

      const access = entitlement(identity);
      if (invite.redeemed_at) {
        await verifyJob(client);
        return await this.subscriptions.isActive(access, client) ? 'already-joined' : 'unavailable';
      }
      if (!invite.unexpired || !await this.subscriptions.canAcceptPilotInvite(access, client)) return 'unavailable';

      await verifyJob(client);
      const consumed = await client.query(`
        UPDATE pilot_invitations SET redeemed_at = statement_timestamp()
        WHERE account_id = $1 AND target_subject_key = $2 AND redeemed_at IS NULL
          AND expires_at > statement_timestamp() AND $3 <= statement_timestamp()
          AND date_trunc('second', issued_at) <= $3::timestamptz
      `, [identity.accountId, subject, received]);
      if (consumed.rowCount !== 1) return 'unavailable';
      if (await this.subscriptions.grantPilotAccess(access, client)) return 'joined';

      // An explicit grant or denial may have been written by the access operator.
      await client.query(`
        UPDATE pilot_invitations SET redeemed_at = NULL WHERE account_id = $1 AND target_subject_key = $2
      `, [identity.accountId, subject]);
      return 'unavailable';
    });
  }

  async recordActivity(identity: PilotIdentity, requestReceivedAt: string, verifyJob: VerifyJob): Promise<void> {
    const occurred = new Date(requestReceivedAt);
    if (!validIdentity(identity) || !Number.isFinite(occurred.getTime())) return;
    await this.#forOwner(identity, async (client, subject) => {
      // Telegram timestamps are rounded to seconds, including immediate requests after enrollment.
      const enrollment = await client.query(`
        SELECT 1 FROM pilot_invitations invite
        JOIN subscription_access access ON access.subject_key = invite.target_subject_key
          AND access.provider = 'telegram' AND access.account_id = invite.account_id
        WHERE invite.account_id = $1 AND invite.target_subject_key = $2 AND access.active
          AND (access.expires_at IS NULL OR access.expires_at > statement_timestamp())
          AND invite.redeemed_at > statement_timestamp() - ${retention}
          AND date_trunc('second', invite.redeemed_at) <= $3::timestamptz
          AND $3 <= statement_timestamp()
        FOR SHARE OF invite, access
      `, [identity.accountId, subject, occurred]);
      if (enrollment.rowCount !== 1) return;
      await verifyJob(client);
      await client.query(`
        INSERT INTO pilot_activity_days (account_id, target_subject_key, activity_day)
        VALUES ($1, $2, ($3::timestamptz AT TIME ZONE 'UTC')::date)
        ON CONFLICT DO NOTHING
      `, [identity.accountId, subject, occurred]);
    });
  }

  async report(accountId: string): Promise<PilotCohortReport[]> {
    const { rows } = await this.pool.query<PilotCohortReport>(`
      WITH active_window AS (
        SELECT target_subject_key, cohort, issued_at, redeemed_at
        FROM pilot_invitations
        WHERE account_id = $1 AND COALESCE(redeemed_at, issued_at) > statement_timestamp() - ${retention}
      ), activity AS (
        SELECT activity.target_subject_key, count(DISTINCT date_trunc('week', activity_day::timestamp)) AS weeks
        FROM pilot_activity_days activity JOIN active_window USING (target_subject_key)
        WHERE activity.account_id = $1
        GROUP BY activity.target_subject_key
      )
      SELECT cohorts.cohort, count(invites.target_subject_key)::int AS invited,
        count(*) FILTER (WHERE invites.redeemed_at IS NOT NULL)::int AS joined,
        count(*) FILTER (WHERE invites.redeemed_at IS NOT NULL AND activity.weeks > 0)::int AS activated,
        count(*) FILTER (WHERE invites.redeemed_at IS NOT NULL AND activity.weeks > 1)::int AS "repeatUsers",
        (min(invites.issued_at) AT TIME ZONE 'UTC')::date::text AS "firstInviteDay"
      FROM unnest($2::text[]) WITH ORDINALITY AS cohorts(cohort, ordinal)
      LEFT JOIN active_window invites USING (cohort)
      LEFT JOIN activity USING (target_subject_key)
      GROUP BY cohorts.ordinal, cohorts.cohort
      ORDER BY cohorts.ordinal
    `, [accountId, [...pilotCohorts]]);
    return rows;
  }

  async purge(): Promise<void> {
    await this.pool.query(`
      DELETE FROM pilot_invitations WHERE COALESCE(redeemed_at, issued_at) <= statement_timestamp() - ${retention}
    `);
  }

  #tokenHash(subject: string, token: string): Buffer {
    return createHmac('sha256', this.#invitationKey).update(JSON.stringify([subject, token])).digest();
  }

  async #readInvitation(db: Queryable, identity: PilotIdentity, subject: string, token: string,
    lock = false): Promise<Invitation | undefined> {
    const { rows: [invite] } = await db.query<Invitation>(`
      SELECT redeemed_at, expires_at > statement_timestamp() AS unexpired
      FROM pilot_invitations
      WHERE account_id = $1 AND target_subject_key = $2 AND token_hash = $3
        AND COALESCE(redeemed_at, issued_at) > statement_timestamp() - ${retention}
      ${lock ? 'FOR UPDATE' : ''}
    `, [identity.accountId, subject, this.#tokenHash(subject, token)]);
    return invite;
  }

  async #forOwner<T>(identity: PilotIdentity, run: (client: PoolClient, subject: string) => Promise<T>): Promise<T> {
    const subject = privacySubject(this.key, 'telegram', identity.accountId, identity.senderId);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [subject]);
      const result = await run(client, subject);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
