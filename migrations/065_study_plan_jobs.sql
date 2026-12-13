-- Smart study planner (docs/SMART_PLANNER.md), background builds: a plan build takes up to 90 seconds, so the inbox loop only
-- accepts it (counts it, answers "building…") and a separate loop with a small concurrency cap runs it from this table.
-- One row per owner means at most one build in flight per owner. The row is deleted when the owner has been told the outcome,
-- so a build that was accepted is either resumed after a restart (lease expiry) or ends with a failure notice: never lost.
-- sealed_job holds the inbound event, the request and the language; sealed_result holds the finished reply, so a retried
-- delivery sends it again without calling the planning model a second time. Both are sealed with AES-GCM like the other
-- study tables. subject_key and event_key are keyed hashes (the same ones study_plan_builds uses), never plain ids.
CREATE TABLE IF NOT EXISTS study_plan_jobs (
  subject_key text PRIMARY KEY CHECK (subject_key ~ '^[0-9a-f]{64}$'),
  event_key text NOT NULL CHECK (event_key ~ '^[0-9a-f]{64}$'),
  sealed_job bytea NOT NULL CHECK (octet_length(sealed_job) BETWEEN 29 AND 65536),
  sealed_result bytea CHECK (sealed_result IS NULL OR octet_length(sealed_result) BETWEEN 29 AND 65536),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  lease_id uuid,
  lease_until timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp()
);

CREATE INDEX IF NOT EXISTS study_plan_jobs_ready ON study_plan_jobs (available_at);
