import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JournalAction, MutationResult } from '../src/action-journal.js';
import { maxCompoundOperations, type ConversationTurn, type Entry } from '../src/agent-contracts.js';
import { parseRecentTaskGroup, recentTaskGroupTargets, type RecentTaskGroupRequest } from '../src/recent-task-group.js';

const previousAt = '2026-11-19T18:30:00Z';
const now = '2026-11-19T18:34:00Z';
const timezone = 'Asia/Almaty';
const previousUser: ConversationTurn = { role: 'user', text: 'Создай задачу «Сценарий» и создай задачу «Материалы».', receivedAt: previousAt };

const task = (key: string, overrides?: Partial<Entry>): Entry => ({
  id: 'gtask:grant:' + key, kind: 'task', storageLabel: 'Google Tasks', title: 'Task ' + key,
  body: null, scheduledAt: '2026-11-20', status: 'open', lastEditedAt: 'version-' + key, ...overrides,
});
const tasks = [task('two'), task('one')];
const both: RecentTaskGroupRequest = { kind: 'complete', slots: 'both' };
const all: RecentTaskGroupRequest = { kind: 'move', slots: 'all', scheduledAt: '2026-11-25' };

function action(entries = tasks, overrides?: Partial<JournalAction>): JournalAction {
  return { id: 'action', ownerKey: 'actor', version: 5, requestReceivedAt: previousAt,
    approval: 'accepted', confirmBy: Date.parse(previousAt) + 10 * 60_000,
    mutations: entries.map((entry) => ({ kind: 'create', input: entry })),
    results: entries.map((after) => ({ stage: 'applied', after })), ...overrides };
}

test('understands short paired and all-task completion requests in Russian, English, and Kazakh', () => {
  for (const text of ['закрой обе', 'Заверши обе задачи!', 'Отметь обе таски как выполненными', 'Complete both',
    'Please mark both tasks as done', 'екеуін де аяқта', 'Екі тапсырманы да орындаңыз']) {
    assert.deepEqual(parseRecentTaskGroup(text, now, timezone), both, text);
  }
  for (const text of ['закрой все', 'Заверши все задачи', 'Finish all of them', 'Check off all tasks', 'Барлық тапсырманы аяқта']) {
    assert.deepEqual(parseRecentTaskGroup(text, now, timezone), { kind: 'complete', slots: 'all' }, text);
  }
});

test('resolves a single authored calendar day in the user timezone', () => {
  for (const text of ['перенеси обе задачи на завтра', 'Пожалуйста, сдвинь обе на пятницу!', 'Move both tasks to tomorrow',
    'Shift both of them until Friday', 'Перенеси обе на 20.11.2026', 'reschedule both for November 20, 2026',
    'Move both tasks to 2026-11-20', 'Екеуін де жұмаға жылжыт', 'екі тапсырманы да ертеңге ауыстыр',
    'екеуін де 2026 жылғы 20 қарашаға ауыстыр']) {
    assert.deepEqual(parseRecentTaskGroup(text, now, timezone), { kind: 'move', slots: 'both', scheduledAt: '2026-11-20' }, text);
  }
  assert.deepEqual(parseRecentTaskGroup('перенеси все задачи на завтра', now, timezone), {
    kind: 'move', slots: 'all', scheduledAt: '2026-11-20',
  });
  assert.deepEqual(parseRecentTaskGroup('move all to tomorrow', '2026-11-19T19:04:00Z', timezone), {
    kind: 'move', slots: 'all', scheduledAt: '2026-11-21',
  });
  assert.deepEqual(parseRecentTaskGroup('move both to today', now, 'Asia/Tokyo'), {
    kind: 'move', slots: 'both', scheduledAt: '2026-11-20',
  });
});

test('hands an ambiguous destination to clarification and leaves unrelated requests to their handlers', () => {
  for (const text of ['Перенеси обе', 'Move both to', 'перенеси обе на завтра или пятницу', 'move both tasks to tomorrow at 11',
    'move both to November 31', 'move both to Friday and create an event', 'move both tasks to 20.11.26', 'move both tasks to "tomorrow"']) {
    assert.deepEqual(parseRecentTaskGroup(text, now, timezone), { kind: 'move', slots: 'both', scheduledAt: null }, text);
  }
  assert.deepEqual(parseRecentTaskGroup('перенеси обе на пятницу', '2026-11-19T19:04:00Z', timezone), {
    kind: 'move', slots: 'both', scheduledAt: null,
  });
  assert.deepEqual(parseRecentTaskGroup('move both to tomorrow', now, 'Invalid/Timezone'), {
    kind: 'move', slots: 'both', scheduledAt: null,
  });
  for (const text of ['Не закрывай обе', 'Закрой вторую', 'Перенеси обе встречи на завтра', 'Move both tasks and events to Friday',
    '«закрой обе»', 'закрой обе и добавь третью', 'move both meetings to Friday', 'move both tasks from Friday to Monday',
    'что значит «перенеси обе на завтра»', 'move both tasks\nto tomorrow']) {
    assert.equal(parseRecentTaskGroup(text, now, timezone), null, text);
  }
});

test('resolves the full immediately preceding Google task group in journal order', () => {
  assert.deepEqual(recentTaskGroupTargets(both, action(), previousUser, now), tasks);
  const group = [...tasks, task('three')];
  assert.deepEqual(recentTaskGroupTargets(all, action(group), previousUser, now), group);
  const updated = action(tasks, { mutations: tasks.map((before) => ({ kind: 'change', before, changes: { scheduledAt: '2026-11-22' } })) });
  assert.deepEqual(recentTaskGroupTargets(all, updated, previousUser, now), tasks);
  assert.deepEqual(recentTaskGroupTargets(both, action(), previousUser, '2026-11-19T18:40:00Z'), tasks);
});

test('refuses missing, intervening, same-timestamp, stale, and unapplied actions', () => {
  const resolve = (latest: JournalAction | undefined, previous: ConversationTurn | undefined = previousUser, receivedAt = now) =>
    recentTaskGroupTargets(both, latest, previous, receivedAt);
  assert.equal(resolve(undefined), null);
  assert.equal(resolve(action(), { ...previousUser, role: 'assistant' }), null);
  assert.equal(recentTaskGroupTargets(both, action(), undefined, now), null);
  assert.equal(resolve(action(), { ...previousUser, text: ' ' }), null);
  assert.equal(resolve(action(), { ...previousUser, receivedAt: '2026-11-19T18:33:00Z' }), null);
  assert.equal(resolve(action(), previousUser, previousAt), null);
  assert.equal(resolve(action(), previousUser, '2026-11-19T18:40:00.001Z'), null);
  assert.equal(resolve(action(), previousUser, '2026-11-18T18:40:00Z'), null);
  assert.equal(resolve(action(), previousUser, 'invalid'), null);
  assert.equal(resolve(action(tasks, { requestReceivedAt: undefined })), null);
  assert.equal(resolve(action(tasks, { approval: 'pending' })), null);
  assert.equal(resolve(action(tasks, { approval: 'declined' })), null);
  for (const stage of ['prepared', 'dispatched', 'rejected', 'conflict', 'undoing', 'undone'] as const) {
    const results: MutationResult[] = [{ stage, after: tasks[0] }, { stage: 'applied', after: tasks[1] }];
    assert.equal(resolve(action(tasks, { results })), null, stage);
  }
});

test('requires a distinct, bounded, still-open group with one Google binding and every ETag', () => {
  const resolve = (entries: Entry[], request: RecentTaskGroupRequest = both) => recentTaskGroupTargets(request, action(entries), previousUser, now);
  assert.equal(resolve([task('one')]), null);
  assert.equal(resolve([task('one'), task('two'), task('three')]), null);
  assert.equal(resolve([task('one'), task('one')]), null);
  assert.equal(resolve([task('one'), task('two', { kind: 'meeting', id: 'gcal:grant:event' })]), null);
  assert.equal(resolve([task('one'), task('two', { id: 'legacy-task' })]), null);
  assert.equal(resolve([task('one'), task('two', { id: 'gtask:other:two' })]), null);
  assert.equal(resolve([task('one'), task('two', { status: 'done' })]), null);
  assert.equal(resolve([task('one'), task('two', { lastEditedAt: undefined })]), null);
  assert.equal(resolve(Array.from({ length: maxCompoundOperations + 1 }, (_, n) => task(String(n))), all), null);
  assert.equal(resolve(tasks, { kind: 'move', slots: 'all', scheduledAt: null }), null);
  assert.equal(recentTaskGroupTargets(both, action(tasks, { results: [] }), previousUser, now), null);
});
