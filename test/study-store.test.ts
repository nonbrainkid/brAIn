import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { scheduleStudy } from '../src/study-scheduler.js';
import { deleteStudyData, StudyStore, type StudyBuildEvent, type StudyPlanSnapshot } from '../src/study-store.js';

const key = Buffer.alloc(32, 64);
const subject = (name: string) => createHash('sha256').update(`study-store-fixture:${name}`).digest('hex');
const aliya = subject('aliya');
const timur = subject('timur');
const build = (eventId: string): StudyBuildEvent => ({ provider: 'telegram', accountId: 'study-test-bot', eventId });

const refusing = { query: async () => assert.fail('Never query'), connect: async () => assert.fail('Never connect') } as unknown as pg.Pool;

test('the store refuses a wrong key, a malformed owner and invalid input before touching the database', async () => {
  assert.throws(() => new StudyStore(refusing, Buffer.alloc(16)), /Invalid study planner key/);
  const store = new StudyStore(refusing, key);
  await assert.rejects(store.listCourses('not-a-subject'));
  await assert.rejects(store.upsertCourse(aliya, { title: '   ', source: 'chat' }), /^Error: Invalid study course\.$/);
  await assert.rejects(store.upsertCourse(aliya, { title: 'Statistics', source: 'email' as never }), /Invalid study course/);
  await assert.rejects(store.upsertCourse(aliya, { title: 'Statistics', source: 'chat', priority: 6 }), /Invalid study course/);
  await assert.rejects(store.upsertItem(aliya, { courseId: 'x', kind: 'exam', title: 'Final', dueAt: '2026-12-20T09:00:00+05:00',
    source: 'chat' }), /Invalid study item/);
  await assert.rejects(store.savePreferences(aliya, { dayStart: '22:00', dayEnd: '09:00' }), /Invalid study preferences/);
  await assert.rejects(store.createPreview(aliya, { horizonStart: '2026-12-14T00:00:00Z', horizonEnd: '2026-12-13T00:00:00Z',
    snapshot: snapshot(), blocks: [] }), /Invalid study plan horizon/);
  await assert.rejects(store.updateBlock(aliya, randomUUID(), 0, { state: 'written', googleEventId: 'bad id!' }), /Invalid study calendar event id/);
  // Unknown or malformed ids are simply not found.
  assert.equal(await store.getCourse(aliya, 'course-1'), null);
  assert.equal(await store.getPlan(aliya, '1; DROP TABLE study_plans'), null);
  assert.equal(await store.deleteCourse(aliya, 'nope'), false);
  assert.deepEqual(await store.listItems(aliya, { courseId: 'nope' }), []);
  assert.equal(await store.confirmPlan(aliya, 'nope'), null);
  assert.equal(await store.updateBlock(aliya, randomUUID(), 500, { state: 'deleted' }), false);
});

test('course titles and notes are sealed; only a keyed title hash, ids and numbers reach the database', async () => {
  const parameters: unknown[][] = [];
  const client = {
    query: async (sql: string, values: unknown[] = []) => {
      parameters.push(values);
      if (/^INSERT INTO study_courses/u.test(sql.trim())) {
        return { rowCount: 1, rows: [{ id: values[1], source: values[3], external_id: values[4], exam_at: values[5] ? new Date(String(values[5])) : null,
          priority: values[6], sealed_course: values[7], created_at: new Date(), updated_at: new Date() }] };
      }
      return { rowCount: 0, rows: [] };
    },
    release: () => undefined,
  };
  const store = new StudyStore({ connect: async () => client } as unknown as pg.Pool, key);
  const course = await store.upsertCourse(aliya, { title: '  Statistics   II ', source: 'chat', examAt: '2026-12-20T09:00:00+05:00',
    topics: ['Maximum likelihood'], notes: 'Open-book fixture exam' });
  assert.equal(course.title, 'Statistics   II');
  assert.deepEqual(course.topics, ['Maximum likelihood']);
  assert.equal(course.priority, 3);
  assert.equal(course.examAt, '2026-12-20T04:00:00.000Z');
  const flat = parameters.flat();
  const titleKeys = flat.filter((value) => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value) && value !== aliya);
  assert.ok(titleKeys.length >= 1);
  for (const value of flat) {
    const text = Buffer.isBuffer(value) ? value.toString('latin1') : String(value);
    assert.doesNotMatch(text, /Statistics|likelihood|Open-book/u);
  }
  // The title hash ignores case and spacing, so the same course said twice is found again.
  parameters.length = 0;
  await store.upsertCourse(aliya, { title: 'statistics ii', source: 'file' });
  assert.ok(parameters.flat().includes(titleKeys[0]));
  parameters.length = 0;
  await store.upsertCourse(timur, { title: 'Statistics II', source: 'chat' });
  assert.ok(!parameters.flat().includes(titleKeys[0]), 'title hashes are per owner');
});

test('erasure deletes every study table for the subject only', async () => {
  const statements: [string, unknown[]][] = [];
  await deleteStudyData({ query: async (sql: string, values: unknown[]) => { statements.push([sql, values]); return { rows: [] }; } } as never, aliya);
  assert.deepEqual(statements.map(([sql]) => sql.match(/^DELETE FROM ([a-z_]+) WHERE subject_key = \$1$/u)?.[1]),
    ['study_plan_blocks', 'study_plans', 'study_items', 'study_courses', 'study_preferences', 'study_plan_builds', 'study_plan_jobs']);
  assert.ok(statements.every(([, values]) => values.length === 1 && values[0] === aliya));
  await assert.rejects(deleteStudyData({ query: async () => assert.fail('Never query') } as never, 'Aliya'));
});

function snapshot(summary = 'Two fictitious courses before the winter session.'): StudyPlanSnapshot {
  return {
    units: [{ id: 'u1', courseId: 'statistics', courseTitle: 'Statistics', topic: 'Maximum likelihood', kind: 'learn', minutes: 90,
      deadline: '2026-12-20T09:00:00+05:00', priority: 4 }],
    prefs: { timezone: 'Asia/Almaty', dayStart: '09:00', dayEnd: '22:00', maxMinutesPerDay: 240, daysOff: [], blockMinutes: 90,
      breakMinutes: 15, maxBlocksPerCoursePerDay: 2 },
    summary,
  };
}

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
if (nativeUrl) {
  async function database(): Promise<{ pool: pg.Pool; clean: () => Promise<void> }> {
    const schema = `test_study_${randomUUID().replaceAll('-', '')}`;
    const owner = new pg.Pool({ connectionString: nativeUrl });
    await owner.query(`CREATE SCHEMA ${schema}`);
    const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
    const migrations = new URL('../../migrations/', import.meta.url);
    for (const name of (await readdir(migrations)).filter((entry) => /^\d+_[a-z_]+\.sql$/.test(entry)).sort()) {
      await pool.query(await readFile(new URL(name, migrations), 'utf8'));
    }
    // Applying the migration a second time must change nothing: src/migrate.ts re-runs them on each deploy.
    await pool.query(await readFile(new URL('064_study_planner.sql', migrations), 'utf8'));
    await pool.query(await readFile(new URL('065_study_plan_jobs.sql', migrations), 'utf8'));
    return { pool, clean: async () => { await pool.end(); await owner.query(`DROP SCHEMA ${schema} CASCADE`); await owner.end(); } };
  }

  test('courses and dated items upsert by title and date, stay sealed and stay per owner', async () => {
    const { pool, clean } = await database();
    try {
      const store = new StudyStore(pool, key);
      const statistics = await store.upsertCourse(aliya, { title: 'Statistics', source: 'chat', examAt: '2026-12-20T09:00:00+05:00',
        priority: 4, topics: ['MLE'], notes: 'Fictitious professor prefers proofs' });
      const again = await store.upsertCourse(aliya, { title: '  STATISTICS ', source: 'chat', topics: ['MLE', 'Bayes'] });
      assert.equal(again.id, statistics.id);
      assert.equal(again.title, 'STATISTICS');
      assert.deepEqual(again.topics, ['MLE', 'Bayes']);
      assert.equal(again.notes, 'Fictitious professor prefers proofs');
      assert.equal(again.examAt, '2026-12-20T04:00:00.000Z');
      assert.equal(again.priority, 4);
      const cleared = await store.upsertCourse(aliya, { title: 'Statistics', source: 'chat', examAt: null, notes: null });
      assert.equal(cleared.examAt, null);
      assert.equal(cleared.notes, null);
      const canvas = await store.upsertCourse(aliya, { title: 'Algorithms', source: 'canvas', externalId: 'course-4411',
        examAt: '2026-12-18T10:00:00+05:00' });
      const renamed = await store.upsertCourse(aliya, { title: 'Algorithms and Data Structures', source: 'canvas', externalId: 'course-4411' });
      assert.equal(renamed.id, canvas.id);
      assert.equal(renamed.examAt, '2026-12-18T05:00:00.000Z');
      assert.deepEqual((await store.listCourses(aliya)).map(({ title }) => title), ['Algorithms and Data Structures', 'Statistics']);
      assert.deepEqual(await store.listCourses(timur), []);
      assert.equal(await store.getCourse(timur, canvas.id), null);
      assert.equal(await store.deleteCourse(timur, canvas.id), false);

      const raw = (await pool.query('SELECT sealed_course, title_key FROM study_courses')).rows;
      for (const row of raw) assert.doesNotMatch((row.sealed_course as Buffer).toString('latin1'), /Statistics|Algorithms|professor/u);

      const exam = await store.upsertItem(aliya, { courseId: statistics.id, kind: 'exam', title: 'Final exam',
        dueAt: '2026-12-20T09:00:00+05:00', source: 'chat', notes: 'Room fixture' });
      const same = await store.upsertItem(aliya, { courseId: statistics.id, kind: 'exam', title: 'Final exam (written)',
        dueAt: '2026-12-20T04:00:00Z', source: 'chat' });
      assert.equal(same.id, exam.id);
      assert.equal(same.title, 'Final exam (written)');
      assert.equal(same.notes, 'Room fixture');
      await store.upsertItem(aliya, { courseId: canvas.id, kind: 'assignment', title: 'Homework 3', dueAt: '2026-12-15T23:59:00+05:00',
        source: 'canvas', externalId: 'assignment-9' });
      await store.upsertItem(aliya, { courseId: canvas.id, kind: 'assignment', title: 'Homework 3', dueAt: '2026-12-16T23:59:00+05:00',
        source: 'canvas', externalId: 'assignment-9' });
      assert.deepEqual((await store.listItems(aliya)).map(({ title, dueAt }) => [title, dueAt]),
        [['Homework 3', '2026-12-16T18:59:00.000Z'], ['Final exam (written)', '2026-12-20T04:00:00.000Z']]);
      assert.deepEqual((await store.listItems(aliya, { from: new Date('2026-12-17T00:00:00Z') })).map(({ kind }) => kind), ['exam']);
      assert.deepEqual((await store.listItems(aliya, { courseId: canvas.id })).map(({ kind }) => kind), ['assignment']);
      await assert.rejects(store.upsertItem(timur, { courseId: statistics.id, kind: 'quiz', title: 'Quiz', dueAt: '2026-12-19T09:00:00Z',
        source: 'chat' }), /Unknown study course/);
      assert.equal(await store.deleteCourse(aliya, canvas.id), true);
      assert.deepEqual((await store.listItems(aliya)).map(({ kind }) => kind), ['exam']);
    } finally {
      await clean();
    }
  });

  test('preferences default to null, keep canonical settings and ignore stored values that no longer validate', async () => {
    const { pool, clean } = await database();
    try {
      const store = new StudyStore(pool, key);
      assert.equal(await store.getPreferences(aliya), null);
      const saved = await store.savePreferences(aliya, { dayStart: '10:00', daysOff: [7, 6, 7] });
      assert.deepEqual(saved, { dayStart: '10:00', dayEnd: '22:00', maxMinutesPerDay: 240, daysOff: [6, 7], blockMinutes: 90,
        breakMinutes: 15, maxBlocksPerCoursePerDay: 2 });
      assert.deepEqual(await store.getPreferences(aliya), saved);
      assert.equal(await store.getPreferences(timur), null);
      await pool.query(`UPDATE study_preferences SET settings = '{"dayStart":"25:00"}'::jsonb`);
      assert.equal(await store.getPreferences(aliya), null);
    } finally {
      await clean();
    }
  });

  test('a plan goes from preview to active, replaces the previous one, and its blocks record calendar outcomes', async () => {
    const { pool, clean } = await database();
    try {
      const store = new StudyStore(pool, key);
      const course = await store.upsertCourse(aliya, { title: 'Statistics', source: 'chat' });
      const plan = snapshot();
      const schedule = scheduleStudy({ units: plan.units, busy: [], prefs: plan.prefs, now: '2026-12-13T08:00:00+05:00' });
      const blocks = schedule.blocks.map((block) => ({ ...block, courseId: course.id }));
      assert.ok(blocks.length >= 1);
      const horizon = { horizonStart: schedule.firstStart, horizonEnd: schedule.horizonEnd };

      const first = await store.createPreview(aliya, { ...horizon, snapshot: plan, blocks });
      assert.equal(first.state, 'previewed');
      assert.deepEqual(first.snapshot, plan);
      assert.deepEqual(first.blocks.map(({ index, topic, state, start }) => [index, topic, state, start]),
        blocks.map((block, index) => [index, 'Maximum likelihood', 'planned', new Date(block.start).toISOString()]));
      const second = await store.createPreview(aliya, { ...horizon, snapshot: snapshot('Rebuilt'), blocks });
      assert.equal((await store.getPlan(aliya, first.id))?.state, 'declined');
      assert.equal(await store.confirmPlan(aliya, first.id), null);
      assert.equal((await store.pendingPreview(aliya))?.id, second.id);
      assert.equal(await store.confirmPlan(timur, second.id), null);
      assert.equal(await store.getPlan(timur, second.id), null);

      const confirmed = await store.confirmPlan(aliya, second.id);
      assert.equal(confirmed?.plan.state, 'active');
      assert.equal(confirmed?.replaced, null);
      assert.equal(await store.pendingPreview(aliya), null);
      assert.equal(await store.updateBlock(aliya, second.id, 0, { state: 'written', googleEventId: 'studyevent0001' }), true);
      assert.equal(await store.updateBlock(aliya, second.id, 0, { state: 'written', googleEventId: 'studyevent0002' }), false);
      assert.equal(await store.updateBlock(timur, second.id, 0, { state: 'deleted' }), false);

      const third = await store.createPreview(aliya, { ...horizon, snapshot: snapshot('Change'), blocks, replacesPlanId: second.id });
      const swapped = await store.confirmPlan(aliya, third.id);
      assert.equal(swapped?.replaced?.id, second.id);
      assert.equal(swapped?.replaced?.state, 'replaced');
      assert.equal(swapped?.replaced?.blocks[0]?.googleEventId, 'studyevent0001');
      assert.equal(swapped?.plan.replacesPlanId, second.id);
      assert.equal((await store.activePlan(aliya))?.id, third.id);
      assert.equal(await store.updateBlock(aliya, second.id, 0, { state: 'deleted' }), true);
      assert.equal((await store.getPlan(aliya, second.id))?.blocks[0]?.googleEventId, 'studyevent0001');
      assert.equal(await store.updateBlock(aliya, second.id, 0, { state: 'written', googleEventId: 'studyevent0003' }), false);

      assert.equal(await store.undoPlan(aliya, third.id), true);
      assert.equal(await store.undoPlan(aliya, third.id), false);
      assert.equal(await store.activePlan(aliya), null);
      assert.equal(await store.declinePlan(aliya, third.id), false);
      for (const row of (await pool.query('SELECT sealed_snapshot FROM study_plans')).rows) {
        assert.doesNotMatch((row.sealed_snapshot as Buffer).toString('latin1'), /likelihood|Statistics|fictitious/u);
      }
    } finally {
      await clean();
    }
  });

  test('plan builds have their own daily cap, count a retried event once and can be refunded', async () => {
    const { pool, clean } = await database();
    try {
      const store = new StudyStore(pool, key, () => new Date('2026-12-13T10:00:00Z'));
      assert.equal(await store.allowPlanBuild(aliya, build('1'), 2), true);
      assert.equal(await store.allowPlanBuild(aliya, build('1'), 2), true);
      assert.equal(await store.allowPlanBuild(aliya, build('2'), 2), true);
      assert.equal(await store.allowPlanBuild(aliya, build('3'), 2), false);
      assert.equal(await store.allowPlanBuild(aliya, build('2'), 2), true);
      assert.equal(await store.planBuildsToday(aliya), 2);
      assert.equal(await store.allowPlanBuild(timur, build('3'), 2), true);
      await store.refundPlanBuild(aliya, build('2'));
      assert.equal(await store.allowPlanBuild(aliya, build('3'), 2), true);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM model_daily_requests')).rows[0].n, 0);
      // The next Almaty day starts at 19:00 UTC.
      const tomorrow = new StudyStore(pool, key, () => new Date('2026-12-13T19:00:00Z'));
      assert.equal(await tomorrow.planBuildsToday(aliya), 0);
      assert.equal(await tomorrow.allowPlanBuild(aliya, build('4'), 2), true);
    } finally {
      await clean();
    }
  });

  test('purge erases declined, undone and stale previews after 30 days, and erasure removes only one subject', async () => {
    const { pool, clean } = await database();
    try {
      let now = new Date('2026-12-13T10:00:00Z');
      const store = new StudyStore(pool, key, () => now);
      const course = await store.upsertCourse(aliya, { title: 'Statistics', source: 'chat' });
      const horizon = { horizonStart: '2026-12-13T05:00:00Z', horizonEnd: '2026-12-20T04:00:00Z' };
      const block = { unitId: 'u1', courseId: course.id, courseTitle: 'Statistics', topic: 'MLE', kind: 'learn' as const,
        start: '2026-12-14T09:00:00+05:00', end: '2026-12-14T10:30:00+05:00' };
      const ids: Record<string, string> = {};
      for (const state of ['declined', 'undone', 'replaced', 'active', 'previewed']) {
        ids[state] = (await store.createPreview(aliya, { ...horizon, snapshot: snapshot(), blocks: [block] })).id;
        if (state === 'replaced' || state === 'active') await store.confirmPlan(aliya, ids[state]!);
        if (state === 'undone') {
          await store.confirmPlan(aliya, ids[state]!);
          await store.undoPlan(aliya, ids[state]!);
        }
      }
      assert.deepEqual(Object.fromEntries(await Promise.all(Object.entries(ids)
        .map(async ([state, id]) => [state, (await store.getPlan(aliya, id))?.state]))),
      { declined: 'declined', undone: 'undone', replaced: 'replaced', active: 'active', previewed: 'previewed' });
      await store.allowPlanBuild(aliya, build('old'), 10);
      await store.purge();
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM study_plans')).rows[0].n, 5);

      now = new Date('2027-01-13T10:00:01Z');
      await store.purge();
      assert.deepEqual((await pool.query('SELECT state FROM study_plans ORDER BY state')).rows.map(({ state }) => state), ['active', 'replaced']);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM study_plan_blocks')).rows[0].n, 2);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM study_plan_builds')).rows[0].n, 0);

      await store.savePreferences(aliya, {});
      await store.savePreferences(timur, {});
      await store.upsertCourse(timur, { title: 'Statistics', source: 'chat' });
      await store.allowPlanBuild(aliya, build('new'), 10);
      const client = await pool.connect();
      try {
        await deleteStudyData(client, aliya);
      } finally {
        client.release();
      }
      for (const table of ['study_courses', 'study_items', 'study_preferences', 'study_plans', 'study_plan_blocks', 'study_plan_builds', 'study_plan_jobs']) {
        const { rows } = await pool.query(`SELECT DISTINCT subject_key FROM ${table}`);
        assert.ok(rows.every(({ subject_key }) => subject_key === timur), table);
      }
      assert.equal((await store.listCourses(timur)).length, 1);
    } finally {
      await clean();
    }
  });
  test('background builds: one job per owner, resumed after a lease expires, result kept, finished once', async () => {
    const { pool, clean } = await database();
    try {
      const store = new StudyStore(pool, key);
      const event = (eventId: string) => ({ provider: 'telegram' as const, accountId: 'study-test-bot', eventId, receivedAt: '2026-12-14T03:00:00Z',
        chatId: '700100', senderId: '700100', provenance: 'direct' as const, input: { kind: 'text' as const, text: 'build me a plan' } });
      const job = (eventId: string) => ({ event: event(eventId), request: { mode: 'build' as const, text: 'build me a plan', prefs: {} }, language: 'en' as const });
      assert.equal(await store.buildState(aliya, event('e1')), 'none');
      assert.equal(await store.enqueueBuild(aliya, job('e1')), 'queued');
      assert.equal(await store.enqueueBuild(aliya, job('e1')), 'duplicate');
      assert.equal(await store.enqueueBuild(aliya, job('e2')), 'busy');
      assert.equal(await store.buildState(aliya, event('e1')), 'same');
      assert.equal(await store.buildState(aliya, event('e2')), 'other');
      assert.equal(await store.enqueueBuild(timur, job('e3')), 'queued', 'owners do not block each other');
      const sealed = (await pool.query('SELECT sealed_job FROM study_plan_jobs WHERE subject_key = $1', [aliya])).rows[0];
      assert.doesNotMatch(String(sealed.sealed_job.toString('latin1')), /build me a plan/u);
      const first = await store.claimBuild(60);
      assert.ok(first);
      assert.equal(first.attempts, 1);
      assert.equal(first.job?.request.text, 'build me a plan');
      const other = await store.claimBuild(60);
      assert.ok(other && other.subjectKey !== first.subjectKey, 'a leased job is not claimed twice');
      assert.equal(await store.claimBuild(60), null);
      assert.equal(await store.saveBuildResult(first.subjectKey, first.leaseId, { reply: { text: 'Preview', buttons: [{ text: 'Add', data: 'sp:c:x' }] } }), true);
      assert.equal(await store.saveBuildResult(first.subjectKey, randomUUID(), { reply: { text: 'Other' } }), false);
      // A dead worker: the lease expires and the next claim resumes with the stored result.
      await pool.query("UPDATE study_plan_jobs SET lease_until = statement_timestamp() - interval '1 second' WHERE subject_key = $1", [first.subjectKey]);
      assert.equal(await store.renewBuild(first.subjectKey, first.leaseId), false);
      const resumed = await store.claimBuild(60);
      assert.ok(resumed && resumed.subjectKey === first.subjectKey);
      assert.equal(resumed.attempts, 2);
      assert.deepEqual(resumed.result, { reply: { text: 'Preview', buttons: [{ text: 'Add', data: 'sp:c:x' }] } });
      await store.releaseBuild(resumed.subjectKey, resumed.leaseId, 0);
      const again = await store.claimBuild(60);
      assert.ok(again && again.attempts === 3);
      await store.finishBuild(again.subjectKey, again.leaseId);
      assert.equal(await store.buildState(aliya, event('e1')), 'none');
      assert.equal(await store.enqueueBuild(aliya, job('e2')), 'queued', 'a finished build frees the owner');
    } finally {
      await clean();
    }
  });
}
