import { tap } from '../src/commands.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { GoogleApi, GoogleApiError } from '../src/google-api.js';
import type { TaskListContext } from '../src/google-task-context.js';
import type { TaskReminderSource } from '../src/one-off-reminders.js';
import { taskDeadlineReminderCommand, verifyTaskReminderSource } from '../src/task-deadline-reminder.js';

const now = new Date('2026-11-20T12:00:00Z');
const recordId = '62cce49f-ac58-4b83-a604-d63b633aa518';
const task = { id: 'shared', title: 'Routing and Switching', status: 'needsAction',
  due: '2026-11-25T00:00:00Z', etag: '"school-v1"' };
type FixtureTask = Omit<typeof task, 'due' | 'etag'> & { due?: string; etag?: string; notes?: string; webViewLink?: string };
const source: TaskReminderSource = { binding: 'fixture-binding', listId: 'school', taskId: task.id, dueDay: '2026-11-25' };

function event(text: string): ChannelEvent {
  return { provider: 'telegram', accountId: 'fixture-bot', receivedAt: now.toISOString(), eventId: '1001',
    provenance: 'direct', chatId: '100', senderId: '100', input: { kind: 'text', text } };
}

function provider(rows: Record<string, FixtureTask[]>) {
  const reads: string[] = [];
  const workspace = new GoogleApi({
    binding: source.binding,
    accessToken: async () => 'fixture-token',
    request: async (input, init) => {
      assert.equal(init?.method ?? 'GET', 'GET');
      const path = new URL(String(input)).pathname;
      reads.push(path);
      if (path === '/tasks/v1/users/@me/lists') {
        return Response.json({ items: Object.keys(rows).map((id) => ({ id, title: id })) });
      }
      const parsed = /^\/tasks\/v1\/lists\/([^/]+)\/tasks(?:\/([^/]+))?$/u.exec(path);
      assert.ok(parsed, path);
      const listId = decodeURIComponent(parsed[1]!);
      const list = rows[listId === '@default' ? 'school' : listId] ?? [];
      if (!parsed[2]) return Response.json({ items: list });
      const row = list.find(({ id }) => id === parsed[2]);
      return row ? Response.json(row) : new Response(null, { status: 404 });
    },
  });
  return { reads, workspace };
}

const seen: TaskListContext = [{ id: 'gtask:fixture-binding:school:shared', etag: '"school-v1"' }];
function options(google = provider({ school: [task] }).workspace): Parameters<typeof taskDeadlineReminderCommand>[1] {
  return { google, subject: 'pilot-owner', now, checkAccess: async () => {}, restoreDestination: async () => {},
    settings: async () => ({ timezone: 'Asia/Almaty' }), visibleTasks: async () => seen,
    store: {
      findForEvent: async () => null,
      schedule: async () => assert.fail('Unexpected reminder write'),
    } };
}

test('schedules the reviewed due day and local time from slash and direct RU, EN, and KK text', async () => {
  const { reads, workspace } = provider({ school: [task] });
  const config = options(workspace);
  let captures = 0;
  config.store.schedule = async (subject, request, at, payload, when) => {
    captures += 1;
    assert.equal(subject, 'pilot-owner');
    assert.equal(request.eventId, '1001');
    assert.equal(when, now);
    assert.equal(at.toISOString(), '2026-11-24T14:00:00.000Z');
    assert.deepEqual(payload.task, source);
    assert.match(payload.message, /Routing and Switching.+25.+Google Tasks/u);
    return { ...payload, id: recordId, scheduledAt: at, state: 'pending' };
  };
  const english = /^Okay, I’ll remind you on Tuesday 24 November at 19:00: “Routing and Switching” is due Wednesday 25 November in Google Tasks\.\n/u;
  const russian = /^Хорошо, напомню во вторник, 24 ноября, в 19:00: срок задачи «Routing and Switching» — среда, 25 ноября \(Google Tasks\)\.\n/u;
  const kazakh = /^Жарайды, еске саламын — 24 қараша, сейсенбі, сағат 19:00: «Routing and Switching» тапсырмасының мерзімі — 25 қараша, сәрсенбі \(Google Tasks\)\.\n/u;
  for (const [command, headline] of [
    ['/remind-task 1 19:00 #1', english],
    ['Напомни о ней за день до дедлайна в 19:00', russian],
    ['Напомни о задаче «Routing and Switching» за день до срока в 19:00', russian],
    ['Remind me about the task "Routing and Switching" one day before the due date at 19:00', english],
    ['«Routing and Switching» тапсырмасы туралы мерзімінен 1 күн бұрын сағат 19:00-де еске сал', kazakh],
    ['«Routing and Switching» тапсырмасы туралы мерзімінен бір күн бұрын сағат 19:00-де еске сал', kazakh],
  ] as const) {
    const reply = await taskDeadlineReminderCommand(event(command), config);
    assert.match(reply?.text ?? '', headline);
    assert.ok(reply?.text.includes(tap('remind_cancel', recordId)));
    assert.ok(reply?.text.includes('/reminders'));
  }
  assert.equal(captures, 6);
  assert.equal(reads.filter((path) => path.endsWith('/school/tasks/shared')).length, 6);
});

test('context selects the exact ordinal even when two lists reuse a task ID', async () => {
  const { reads, workspace } = provider({ personal: [{ ...task, title: 'Personal task', etag: '"personal-v1"' }], school: [task] });
  const config = options(workspace);
  config.visibleTasks = async () => [{ id: 'gtask:fixture-binding:personal:shared', etag: '"personal-v1"' }, ...seen];
  config.store.schedule = async (_subject, _event, scheduledAt, payload) => {
    assert.deepEqual(payload.task, source);
    return { ...payload, id: recordId, scheduledAt, state: 'pending' };
  };
  assert.match((await taskDeadlineReminderCommand(event('Напомни о ней за день до дедлайна в 19:00'), config))?.text ?? '', /\/tasks/u);
  assert.equal(reads.length, 0);
  for (const command of ['Напомни о второй задаче за день до срока в 19:00', '/remind-task 1 19:00 №2']) {
    const reply = await taskDeadlineReminderCommand(event(command), config);
    assert.match(reply?.text ?? '', /Routing and Switching/u);
  }
  assert.deepEqual(reads, Array(2).fill('/tasks/v1/lists/school/tasks/shared'));
});

test('shows approximate or duplicate matches as numbered choices before a later explicit selection', async () => {
  const relatedNote = { ...task, title: 'Review packet', notes: 'Routing capstone', etag: '"other-v1"' };
  const { reads, workspace } = provider({ school: [task], personal: [relatedNote], work: [{ ...task, etag: '"work-v1"' }] });
  const config = options(workspace);
  config.expand = async () => assert.fail('Existing candidates are sufficient');
  const one = await taskDeadlineReminderCommand(event('/remind-task 1 19:00 routing capstone'), config);
  assert.match(one?.text ?? '', /\/remind_task 1 19:00 #1\n1\. Review packet/u);
  assert.doesNotMatch(one?.text ?? '', /Routing capstone|fixture-binding/u);
  assert.deepEqual(one?.taskList, [{ id: 'gtask:fixture-binding:personal:shared', etag: '"other-v1"' }]);
  const quotedApproximation = await taskDeadlineReminderCommand(event('/remind-task 1 19:00 "routing capstone"'), config);
  assert.match(quotedApproximation?.text ?? '', /could not find/u);
  const two = await taskDeadlineReminderCommand(event('/remind-task 1 19:00 "Routing and Switching"'), config);
  assert.match(two?.text ?? '', /1\. Routing and Switching · 2026-11-25 · school\n2\. Routing and Switching · 2026-11-25 · work/u);
  assert.equal(two?.taskList?.length, 2);
  assert.ok(!reads.some((path) => path.endsWith('/shared')));
  config.visibleTasks = async () => two?.taskList;
  config.store.schedule = async (_subject, _event, scheduledAt, payload) => {
    assert.deepEqual(payload.task, { ...source, listId: 'work' });
    return { ...payload, id: recordId, scheduledAt, state: 'pending' };
  };
  const next = await taskDeadlineReminderCommand(event('/remind-task 1 19:00 #2'), config);
  assert.match(next?.text ?? '', /^Okay, I’ll remind you/u);

  const titled = options(provider({ school: [{ ...task, title: 'Лабораторная №7' }] }).workspace);
  titled.store.schedule = async (_subject, _event, scheduledAt, payload) => {
    assert.deepEqual(payload.task, source);
    return { ...payload, id: recordId, scheduledAt, state: 'pending' };
  };
  const numberedTitle = await taskDeadlineReminderCommand(event('/remind-task 1 19:00 "Лабораторная №7"'), titled);
  assert.match(numberedTitle?.text ?? '', /Лабораторная №7/u);
});

test('can pin a concrete Google list to a recent default-list creation receipt', async () => {
  const { reads, workspace } = provider({ school: [task], personal: [{ ...task, etag: '"personal-v1"' }] });
  const config = options(workspace);
  config.visibleTasks = async () => [{ id: 'gtask:fixture-binding:shared', etag: '"school-v1"' }];
  config.store.schedule = async (_subject, _event, scheduledAt, payload) => {
    assert.deepEqual(payload.task, source);
    return { ...payload, id: recordId, scheduledAt, state: 'pending' };
  };
  const reply = await taskDeadlineReminderCommand(event('Remind me about it one day before the deadline at 19:00'), config);
  assert.match(reply?.text ?? '', /^Okay, I’ll remind you/u);
  assert.ok(reads.includes('/tasks/v1/lists/%40default/tasks/shared'));
  assert.equal(reads.at(-1), '/tasks/v1/lists/school/tasks/shared');

  const duplicate = options(provider({ school: [task], personal: [task] }).workspace);
  duplicate.visibleTasks = config.visibleTasks;
  const result = await taskDeadlineReminderCommand(event('Remind me about it one day before the deadline at 19:00'), duplicate);
  assert.match(result?.text ?? '', /no longer available/u);
});

test('rejects foreign and stale context, and needs a verified due day', async () => {
  const { reads, workspace } = provider({ school: [task] });
  const config = options(workspace);
  const request = event('/remind-task 1 19:00 #1');
  config.visibleTasks = async () => undefined;
  assert.match((await taskDeadlineReminderCommand(request, config))?.text ?? '', /Choose a task/u);
  config.visibleTasks = async () => [{ id: 'gtask:foreign:school:shared', etag: '"school-v1"' }];
  assert.match((await taskDeadlineReminderCommand(request, config))?.text ?? '', /no longer available/u);
  assert.equal(reads.length, 0);
  config.visibleTasks = async () => [{ id: 'gtask:fixture-binding:school:shared', etag: '"old"' }];
  assert.match((await taskDeadlineReminderCommand(request, config))?.text ?? '', /no longer available/u);
  assert.equal(reads.length, 1);
  const undated = options(provider({ school: [{ ...task, due: undefined }] }).workspace);
  assert.match((await taskDeadlineReminderCommand(request, undated))?.text ?? '', /Set a due date/u);
  const completed = options(provider({ school: [{ ...task, status: 'completed' }] }).workspace);
  assert.match((await taskDeadlineReminderCommand(request, completed))?.text ?? '', /no longer available/u);
  const unversioned = options(provider({ school: [{ ...task, etag: undefined }] }).workspace);
  assert.match((await taskDeadlineReminderCommand(event('/remind-task 1 19:00 "Routing and Switching"'), unversioned))?.text ?? '', /no longer available/u);
  assert.match((await taskDeadlineReminderCommand(request, { ...config, google: undefined }))?.text ?? '', /\/google/u);
});

test('object provenance and malformed, missing or DST-ambiguous times cannot schedule', async () => {
  const { reads, workspace } = provider({ school: [{ ...task, due: '2027-11-08T00:00:00Z' }] });
  const config = options(workspace);
  config.settings = async () => ({ timezone: 'America/New_York' });
  const request = event('/remind-task 1 19:00 #1');
  for (const invalid of [
    { ...request, provenance: 'forwarded' as const },
    { ...request, provider: 'whatsapp' as const },
    { ...request, chatId: '-100' },
    { ...request, chatId: 'username', senderId: 'username' },
    event('Here is a note: "Remind me about it one day before the deadline at 19:00"'),
    event('Remind me tomorrow at 19:00 to get the keys'),
    event('Напомни о встрече с Асель за день в 19:00'),
  ]) {
    assert.equal(await taskDeadlineReminderCommand(invalid, config), null);
  }
  for (const invalid of ['/remind-task 0 19:00 #1', '/remind-task 31 19:00 #1', '/remind-task 1 24:00 #1',
    '/remind-task 1 19:00 #1\nand the other task', 'Remind me about it one day before the deadline',
    'Напомни о ней за день до дедлайна вечером', 'Напомни о ней за 30 минут до дедлайна в 19:00']) {
    assert.match((await taskDeadlineReminderCommand(event(invalid), config))?.text ?? '', /\/remind_task 1 19:00 #1/u);
  }
  assert.equal(reads.length, 0);
  const overlap = await taskDeadlineReminderCommand(event('/remind-task 1 01:30 #1'), config);
  assert.match(overlap?.text ?? '', /unambiguous local time/u);
  const gap = options(provider({ school: [{ ...task, due: '2027-03-15T00:00:00Z' }] }).workspace);
  gap.settings = config.settings;
  assert.match((await taskDeadlineReminderCommand(event('/remind-task 1 02:30 #1'), gap))?.text ?? '', /unambiguous local time/u);
});

test('duplicate events return the original stored receipt before task or context lookup', async () => {
  const base = options();
  const config = { ...base, google: undefined, visibleTasks: async () => assert.fail('Unexpected context read') };
  config.store.findForEvent = async (subject, request) => {
    assert.equal(subject, 'pilot-owner');
    assert.equal(request.eventId, '1001');
    return { id: recordId, message: task.title, language: 'en', timezone: 'Asia/Almaty',
      scheduledAt: new Date('2026-11-24T14:00:00Z'), state: 'pending', task: source };
  };
  const reply = await taskDeadlineReminderCommand(event('/remind-task 1 19:00 #1'), config);
  assert.match(reply?.text ?? '', /^Okay, I’ll remind you on Tuesday 24 November at 19:00: /u);
  assert.ok(reply?.text.includes(tap('remind_cancel', recordId)));
});

test('delivery verification pins account, list, task and due day and distinguishes temporary failures', async () => {
  const url = 'https://tasks.google.com/task/shared?sa=6';
  const { reads, workspace } = provider({ school: [{ ...task, webViewLink: url }],
    personal: [{ ...task, due: '2026-11-26T00:00:00Z', webViewLink: url }] });
  assert.deepEqual(await verifyTaskReminderSource(source, workspace), { status: 'ready', url });
  assert.deepEqual(reads, ['/tasks/v1/lists/school/tasks/shared']);
  assert.deepEqual(await verifyTaskReminderSource({ ...source, binding: 'foreign' }, workspace), { status: 'stale' });
  assert.deepEqual(await verifyTaskReminderSource({ ...source, listId: '@default' }, workspace), { status: 'stale' });
  assert.equal(reads.length, 1);
  assert.deepEqual(await verifyTaskReminderSource({ ...source, listId: 'personal' }, workspace), { status: 'stale' });
  assert.deepEqual(await verifyTaskReminderSource({ ...source, taskId: 'missing' }, workspace), { status: 'stale' });
  assert.deepEqual(await verifyTaskReminderSource(source, provider({
    school: [{ ...task, status: 'completed', webViewLink: url }],
  }).workspace), { status: 'stale' });
  assert.deepEqual(await verifyTaskReminderSource(source, null), { status: 'stale' });
  for (const status of [0, 408, 429, 500, 503]) {
    const read = { binding: source.binding, getTask: async () => { throw new GoogleApiError(status); } };
    assert.deepEqual(await verifyTaskReminderSource(source, read), { status: 'retry' });
  }
  for (const status of [401, 403, 404, 410]) {
    const read = { binding: source.binding, getTask: async () => { throw new GoogleApiError(status); } };
    assert.deepEqual(await verifyTaskReminderSource(source, read), { status: 'stale' });
  }
  const leaseError = new Error('Job lease no longer active');
  const read = { binding: source.binding, getTask: async () => { throw leaseError; } };
  await assert.rejects(verifyTaskReminderSource(source, read), (error) => error === leaseError);
});

test('delivery verification keeps the valid task ready when its provider link is missing, unsafe, or oversized', async () => {
  for (const webViewLink of [undefined, 'http://tasks.google.com/task/shared', 'https://tasks.google.com.example/task/shared',
    'https://user@tasks.google.com/task/shared', 'https://tasks.google.com:444/task/shared',
    `https://tasks.google.com/task/shared?${'x'.repeat(2048)}`]) {
    const { reads, workspace } = provider({ school: [{ ...task, webViewLink }] });
    const result = await verifyTaskReminderSource(source, workspace);
    assert.equal(result.status, 'ready');
    if (result.status === 'ready') assert.equal(result.url, undefined);
    assert.deepEqual(reads, ['/tasks/v1/lists/school/tasks/shared']);
  }
});
