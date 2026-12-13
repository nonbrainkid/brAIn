import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import type { Entry, Workspace } from '../src/agent-contracts.js';
import { computeReminders, runReminders } from '../src/reminders.js';

const meeting: Entry = {
  id: '3531fbd8-7098-4242-a7ea-13e20127890c', kind: 'meeting', title: 'Call with Asan',
  scheduledAt: '2026-11-20T15:00:00+05:00', body: null, status: 'open',
};
const settings = { timezone: 'Asia/Qyzylorda', reminderMinutes: 15, briefingTime: '08:00' } as const;

test('uses the user’s local day and displays only scheduled meetings in the morning briefing', () => {
  const reminders = computeReminders({ ...settings, now: new Date('2026-11-20T03:00:00Z'), entries: [
    meeting,
    { ...meeting, title: 'Cancelled', scheduledAt: '2026-11-20T08:00:00+05:00', status: 'cancelled' },
    { ...meeting, title: 'Tomorrow', scheduledAt: '2026-11-20T20:00:00Z' },
  ] });
  assert.deepEqual(reminders, [{
    kind: 'briefing', occurrence: '2026-11-20', expiresAt: Date.parse('2026-11-20T03:30:00Z'),
    message: 'Good morning! Today’s plan:\n15:00 · Call with Asan',
  }]);
});

test('localizes briefings and meeting reminders while keeping local times and titles', () => {
  const morning = new Date('2026-11-20T03:00:00Z');
  const russian = computeReminders({ ...settings, language: 'ru', now: morning, entries: [
    { ...meeting, title: '\n', scheduledAt: '2026-11-20' }, meeting,
  ] });
  assert.equal(russian[0]?.message, 'Доброе утро! План на сегодня:\n15:00 · Call with Asan\nВесь день · Без названия');

  const kazakh = computeReminders({ ...settings, language: 'kk', now: morning, entries: [] });
  assert.equal(kazakh[0]?.message, 'Қайырлы таң! Бүгінге ештеңе жоспарланбаған.');

  const due = computeReminders({ ...settings, language: 'kk', now: new Date('2026-11-20T09:45:05Z'), entries: [meeting] });
  assert.equal(due[0]?.message, 'Еске саламын: сағат 15:00 — «Call with Asan».');
  const russianDue = computeReminders({ ...settings, language: 'ru', now: new Date('2026-11-20T09:45:05Z'), entries: [meeting] });
  assert.equal(russianDue[0]?.message, 'Напоминаю: в 15:00 — «Call with Asan».');
});

test('a repeated local clock time uses the first occurrence after fall-back', () => {
  const options = { timezone: 'America/New_York', reminderMinutes: null, briefingTime: '01:30', entries: [] };
  const first = computeReminders({ ...options, now: new Date('2026-11-01T05:30:00Z') });
  const second = computeReminders({ ...options, now: new Date('2026-11-01T06:30:00Z') });
  assert.equal(first[0]?.occurrence, '2026-11-01');
  assert.deepEqual(second, []);
});

test('a missing local clock time rolls forward by the DST gap', () => {
  const options = { timezone: 'America/New_York', reminderMinutes: null, briefingTime: '02:30', entries: [] };
  assert.deepEqual(computeReminders({ ...options, now: new Date('2026-03-08T07:29:00Z') }), []);
  const output = computeReminders({ ...options, now: new Date('2026-03-08T07:30:00Z') });
  assert.equal(output[0]?.kind, 'briefing');
});

test('meeting reminders are early, bounded, normalized by instant, and never sent for all-day entries', () => {
  const options = { ...settings, briefingTime: null, entries: [
    meeting, { ...meeting, scheduledAt: '2026-11-20T10:00:00Z' }, { ...meeting, scheduledAt: '2026-11-20' },
  ] };
  assert.deepEqual(computeReminders({ ...options, now: new Date('2026-11-20T09:44:59Z') }), []);
  const output = computeReminders({ ...options, now: new Date('2026-11-20T09:47:00Z') });
  assert.equal(output.length, 1);
  assert.equal(output[0]?.message, 'Reminder: “Call with Asan” starts at 15:00.');
  assert.equal(output[0]?.expiresAt, Date.parse('2026-11-20T09:50:00Z'));
  assert.deepEqual(computeReminders({ ...options, now: new Date('2026-11-20T09:50:00Z') }), []);
  assert.deepEqual(computeReminders({ ...options, reminderMinutes: 1, now: new Date('2026-11-20T10:00:00Z') }), []);
});

function mockStore() {
  type Status = { state: string; tries: number; retry: number; expiresAt: number };
  const records = new Map<string, Status>();
  const pool = {
    async query(sql: string, params: [string, string, Date, Date | null]) {
      const [key, kindOrState, now, date] = params;
      assert.match(key, /^[a-f0-9]{64}$/);
      const existing = records.get(key);
      if (sql.includes('INSERT')) {
        assert.ok(date);
        assert.match(sql, /ON CONFLICT \(delivery_key\) DO UPDATE/);
        if (date.getTime() <= now.getTime()) return { rowCount: 0 };
        if (existing && (existing.state !== 'rate_limited' || existing.retry > now.getTime()
          || existing.tries >= 3 || existing.expiresAt <= now.getTime())) return { rowCount: 0 };
        records.set(key, { state: 'claimed', tries: (existing?.tries ?? 0) + 1, retry: 0, expiresAt: date.getTime() });
        return { rowCount: 1 };
      }
      assert.equal(existing?.state, 'claimed');
      assert.ok(existing);
      existing.state = kindOrState;
      existing.retry = date?.getTime() ?? 0;
      return { rowCount: 1 };
    },
  } as unknown as Pool;
  return { pool, records };
}

function workspaceWith(current: Entry | null = meeting, agenda = [meeting]): Workspace {
  return {
    query: async () => agenda,
    get: async () => current,
    findByTitle: async () => { throw new Error('Unexpected title lookup'); },
    findByAction: async () => { throw new Error('Unexpected action lookup'); },
    create: async () => { throw new Error('Unexpected create'); },
    update: async () => { throw new Error('Unexpected update'); },
    archive: async () => { throw new Error('Unexpected archive'); },
  };
}

test('concurrent passes send only once and keep new meeting times independently deduped', async () => {
  const store = mockStore();
  const messages: string[] = [];
  const options = { ...settings, briefingTime: null, pool: store.pool, identity: 'account-scoped',
    workspace: workspaceWith(), now: new Date('2026-11-20T09:45:05Z'), send: async (message: string) => { messages.push(message); } };
  await Promise.all([runReminders(options), runReminders(options)]);
  const rescheduled = { ...meeting, scheduledAt: '2026-11-20T16:00:00+05:00' };
  await runReminders({ ...options, workspace: workspaceWith(rescheduled, [rescheduled]), now: new Date('2026-11-20T10:45:05Z') });
  assert.deepEqual(messages, ['Reminder: “Call with Asan” starts at 15:00.', 'Reminder: “Call with Asan” starts at 16:00.']);
  assert.deepEqual([...store.records.values()].map(({ state }) => state), ['sent', 'sent']);
});

test('detects a newly cancelled meeting before the send claim', async () => {
  const store = mockStore();
  await runReminders({
    ...settings, briefingTime: null, pool: store.pool, workspace: workspaceWith({ ...meeting, status: 'cancelled' }),
    identity: 'account', now: new Date('2026-11-20T09:45:05Z'), send: async () => { throw new Error('Unexpected delivery'); },
  });
  assert.equal(store.records.size, 0);
});

test('does not send again after an uncertain delivery error', async () => {
  const store = mockStore();
  let tries = 0;
  const options = { ...settings, briefingTime: null, pool: store.pool, identity: 'account', workspace: workspaceWith(),
    now: new Date('2026-11-20T09:45:05Z'), send: async () => { tries += 1; throw new Error('Response timed out'); } };
  await runReminders(options);
  await runReminders({ ...options, now: new Date('2026-11-20T09:46:05Z') });
  assert.equal(tries, 1);
  assert.equal([...store.records.values()][0]?.state, 'unknown');
});

test('honors an explicit rate limit and retries only inside the reminder window', async () => {
  const store = mockStore();
  let tries = 0;
  const options = { ...settings, briefingTime: null, pool: store.pool, identity: 'account', workspace: workspaceWith(),
    now: new Date('2026-11-20T09:45:05Z'), send: async () => {
      tries += 1;
      if (tries === 1) throw Object.assign(new Error('Rate limited'), { status: 429, retryAfterSeconds: 90 });
    } };
  await runReminders(options);
  assert.equal([...store.records.values()][0]?.state, 'rate_limited');
  await runReminders({ ...options, now: new Date('2026-11-20T09:46:34Z') });
  assert.equal(tries, 1);
  await runReminders({ ...options, now: new Date('2026-11-20T09:46:35Z') });
  assert.equal(tries, 2);
  assert.equal([...store.records.values()][0]?.state, 'sent');
});

test('the briefing calls events a plan, not meetings, in every language, and keeps event titles as written', () => {
  const morning = new Date('2026-11-20T03:00:00Z');
  for (const language of ['en', 'ru', 'kk'] as const) {
    const [full] = computeReminders({ ...settings, language, now: morning, entries: [meeting] });
    const [empty] = computeReminders({ ...settings, language, now: morning, entries: [] });
    for (const message of [full!.message, empty!.message]) assert.doesNotMatch(message, /meeting|встреч|кездесу/iu, message);
    assert.match(full!.message, /15:00 · Call with Asan/u);
  }
  assert.equal(computeReminders({ ...settings, now: morning, entries: [] })[0]?.message, 'Good morning! Nothing is planned for today.');
  // A Russian-speaking user whose profile has no chosen language gets the language they last wrote in (see profileLanguage).
  const [due] = computeReminders({ ...settings, language: 'ru', now: new Date('2026-11-20T09:45:05Z'),
    entries: [{ ...meeting, title: 'Pitch run-through', scheduledAt: '2026-11-20T09:30:00+05:00' }] });
  assert.doesNotMatch(due?.message ?? '', /Reminder:/u);
});
