import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { GoogleApiError, type GoogleTask, type GoogleWorkspace } from '../src/google-api.js';
import { googleTaskListCommand, recordGoogleTaskListRead } from '../src/google-commands.js';
import { recentTaskList, type TaskListContext } from '../src/google-task-context.js';

const task: GoogleTask = { id: 'task', listId: 'default', title: 'Draft the pitch', status: 'needsAction', due: '2026-11-20' };

const textEvent = (text: string, overrides?: Partial<ChannelEvent>): ChannelEvent => ({
  provider: 'telegram', accountId: 'pilot', eventId: '1', chatId: '123', senderId: '123',
  receivedAt: '2026-11-19T12:00:00+05:00', provenance: 'direct', input: { kind: 'text', text }, ...overrides,
});

function scopedWorkspace(read: GoogleWorkspace['listTasks']): GoogleWorkspace {
  return { binding: 'fixture-binding', listTaskLists: async () => [{ id: task.listId, title: 'Personal' }], listTasks: read } as GoogleWorkspace;
}

test('finds an open task by words in its notes and returns private version metadata', async () => {
  const workspace = scopedWorkspace(async () => [
    { ...task, title: 'Upload the attachment', notes: 'routing capstone deadline', etag: '"v1"' },
    { ...task, id: 'other', title: 'Plan a birthday', etag: '"v2"' },
  ]);
  const reply = await googleTaskListCommand(textEvent('find my task about routing capstone'), workspace);
  assert.match(reply?.text ?? '', /1\. Upload the attachment/u);
  assert.doesNotMatch(reply?.text ?? '', /birthday|deadline|fixture-binding/u);
  assert.deepEqual(reply?.taskList, [{ id: 'gtask:fixture-binding:default:task', etag: '"v1"' }]);
  for (const question of [
    'Есть ли у меня таск про routing capstone?',
    'Можешь найти задачу, где routing capstone?',
    'Какая у меня задача по routing capstone?',
    'Do I have a task about routing capstone?',
    'Which of my tasks are about routing capstone?',
  ]) {
    const result = await googleTaskListCommand(textEvent(question), workspace);
    assert.deepEqual(result?.taskList, reply?.taskList, question);
  }
});

test('an alternate search phrase can find an English title from a Russian query', async () => {
  const workspace = scopedWorkspace(async () => [
    { ...task, title: 'Review the sales quote', etag: '"other"' },
    { ...task, id: 'send', title: 'Email the sales quote', etag: '"send"' },
  ]);
  const reply = await googleTaskListCommand(textEvent('найди задачу про отправку коммерческого предложения'), workspace,
    async (reference) => {
      assert.equal(reference, 'отправку коммерческого предложения');
      return ['Email the sales quote', 'Отправить коммерческое предложение'];
    });
  assert.match(reply?.text ?? '', /1\. Email the sales quote/u);
  assert.doesNotMatch(reply?.text ?? '', /Review the sales quote/u);
  assert.deepEqual(reply?.taskList, [{ id: 'gtask:fixture-binding:default:send', etag: '"send"' }]);
  const literal = await googleTaskListCommand(textEvent('find my task about email the sales quote'), workspace, async () => {
    assert.fail('A grounded literal match does not need a model');
  });
  assert.deepEqual(literal?.taskList, reply?.taskList);
});

test('routes conversational requests by purpose and excludes tasks for a conflicting action', async () => {
  const workspace = scopedWorkspace(async () => [
    { ...task, id: 'report', title: 'Загрузить PDF', notes: 'Лабораторная работа по ОИБ: сдать отчёт кафедре', etag: '"report"' },
    { ...task, id: 'send', title: 'Передать документ', notes: 'Отправить коммерческое предложение', etag: '"send"' },
    { ...task, id: 'check', title: 'Проверить коммерческое предложение', notes: 'Материалы для отдела продаж.', etag: '"check"' },
  ]);
  for (const query of ['А что мне надо сдать по ОИБ?', 'Покажи мне задачу про ОИБ', 'Поищи задачку про ОИБ',
    'Где у меня задача с лабой по ОИБ?']) {
    assert.match((await googleTaskListCommand(textEvent(query), workspace))?.text ?? '', /1\. Загрузить PDF/u, query);
  }
  const direct = await googleTaskListCommand(textEvent('найди задачу отправить коммерческое предложение'), workspace,
    async () => assert.fail('The authored description matched the provider notes locally'));
  assert.match(direct?.text ?? '', /1\. Передать документ/u);
  assert.doesNotMatch(direct?.text ?? '', /Проверить/u);
});

test('refines an accepted private task list using fresh evidence in the original Google account', async () => {
  const records = [
    { ...task, title: 'Загрузить PDF', notes: 'Лабораторная работа по ОИБ: сдать отчёт кафедре', etag: '"new"' },
    { ...task, id: 'other', title: 'Загрузить другой файл', notes: 'Сдать отчёт кафедре', etag: '"other"' },
  ];
  let reads = 0;
  const workspace = scopedWorkspace(async () => { reads++; return records; });
  const visible: TaskListContext = [{ id: 'gtask:fixture-binding:default:task', etag: '"old"' }];
  const receipt = '2026-11-19T07:00:00.000Z';
  const refine = (text: string, overrides?: Partial<ChannelEvent>, list = visible, shownAt = receipt) => {
    const event = textEvent(text, { receivedAt: '2026-11-19T07:01:00.000Z', ...overrides });
    return googleTaskListCommand(event, workspace, undefined, undefined, async () => recentTaskList([
      { role: 'assistant', text: '[Task list reply]', receivedAt: shownAt, taskList: list },
    ], event.receivedAt));
  };
  for (const phrase of ['Та, где нужно сдать отчёт кафедре', 'Нет, я про ту, где сдать отчёт кафедре',
    'I mean the one where I need to сдать отчёт кафедре']) {
    const match = await refine(phrase);
    assert.match(match?.text ?? '', /1\. Загрузить PDF/u, phrase);
    assert.doesNotMatch(match?.text ?? '', /другой файл/u);
    assert.deepEqual(match?.taskList, [{ id: visible[0]?.id, etag: '"new"' }]);
  }
  assert.match((await refine('А по ОИБ?'))?.text ?? '', /Загрузить PDF/u);
  const beforeInvalid = reads;
  assert.equal(await refine('А про ОИБ?', { provenance: 'forwarded' }), null);
  assert.equal(await refine('А про ОИБ?', { chatId: 'different' }), null);
  assert.equal(await refine('А про ОИБ?', undefined, [{ id: 'gtask:old-binding:default:task', etag: '"old"' }]), null);
  assert.equal(await refine('А про ОИБ?', { receivedAt: '2026-11-19T07:10:01.000Z' }), null);
  assert.equal(await refine('А по календарю?'), null);
  assert.equal(await refine('Та, где сдать отчёт и удали её'), null);
  assert.equal(await googleTaskListCommand(textEvent('А про ОИБ?'), workspace), null);
  assert.equal(reads, beforeInvalid);
});

test('a task lookup can find a completed match in its notes while an open-work question excludes it', async () => {
  const includeCompleted: boolean[] = [];
  const workspace = scopedWorkspace(async (_list, options) => {
    includeCompleted.push(Boolean(options?.showCompleted));
    return options?.showCompleted
      ? [{ ...task, title: 'Загрузить PDF', notes: 'Сдать лабораторную работу по ОИБ', status: 'completed', etag: '"done"' }]
      : [];
  });
  const reply = await googleTaskListCommand(textEvent('Поищи задачку про ОИБ'), workspace,
    async () => assert.fail('A literal match in completed notes does not require a model'));
  assert.match(reply?.text ?? '', /^Google Tasks · уже выполнено\n• Загрузить PDF/u);
  assert.equal(reply?.taskList, undefined);
  const outstanding = await googleTaskListCommand(textEvent('Что мне надо сдать по ОИБ?'), workspace);
  assert.match(outstanding?.text ?? '', /не нашёл подходящую открытую задачу/iu);
  assert.deepEqual(includeCompleted, [false, true, false]);
});

test('asks Google Tasks directly for the screenshot request and its correction', async () => {
  const workspace = scopedWorkspace(async (list, options) => {
    assert.equal(list, task.listId);
    assert.deepEqual(options, { limit: 21 });
    return [task, { ...task, id: 'completed', title: 'Done already', status: 'completed' }];
  });
  for (const query of ['какие таски есть?', 'это расписание, я про таски из гугл таск']) {
    const reply = await googleTaskListCommand(textEvent(query), workspace);
    assert.match(reply?.text ?? '', /^Google Tasks · открытые задачи\n• Draft the pitch · 2026-11-20$/u);
  }
});

test('the open task listing reads ordinary lists across the linked account and labels their entries', async () => {
  const extra = { id: 'extra', title: 'Projects\n\u202E' };
  const workspace = {
    listTaskLists: async (_limit, requireComplete) => {
      assert.equal(requireComplete, true);
      return [{ id: task.listId, title: 'Personal' }, extra];
    },
    listTasks: async (list) => list === extra.id ? [{ ...task, listId: extra.id, title: 'Second list task' }] : [task],
  } as GoogleWorkspace;
  const reply = await googleTaskListCommand(textEvent('/tasks'), workspace);
  assert.match(reply?.text ?? '', /Draft the pitch · 2026-11-20 · Personal/u);
  assert.match(reply?.text ?? '', /Second list task · 2026-11-20 · Projects/u);
  assert.doesNotMatch(reply?.text ?? '', /\u202E/u);
});

test('routes plain open-task list requests in Russian, English, and Kazakh', async () => {
  const workspace = scopedWorkspace(async () => [task]);
  for (const query of [
    'Какие у меня есть задачи?', 'покажи мои открытые таски', 'Список задач', 'а таски?', 'мои задачи?',
    'what tasks do I have?', 'show me my tasks in Google Tasks', 'my open tasks', 'list my tasks please', 'what about tasks?',
    'Қандай тапсырмаларым бар?', 'Тапсырмаларымды көрсетші', 'Тапсырмалар тізімін көрсет', 'Менің тапсырмаларым',
    'Google Tasks-та қандай тапсырмаларым бар?',
  ]) {
    assert.match((await googleTaskListCommand(textEvent(query), workspace))?.text ?? '', /Draft the pitch/u, query);
  }
});

test('queries dates and named lists independently of task titles', async () => {
  const workspace = {
    binding: 'fixture-binding',
    listTaskLists: async () => [{ id: 'default', title: 'Личное' }, { id: 'study', title: 'Учёба' }],
    listTasks: async (id, options) => {
      assert.equal(options?.requireComplete, true);
      return id === 'study' ? [
        { ...task, id: 'routing', listId: id, title: 'Загрузить файл', notes: 'Практика по ОИБ', due: '2026-11-20' },
        { ...task, id: 'none', listId: id, title: 'Нет срока', due: undefined },
      ] : [
        { ...task, id: 'earlier', title: 'Просроченная', due: '2026-11-19' },
        { ...task, id: 'later', title: 'Другое дело', due: '2026-11-21' },
        { ...task, id: 'completed', title: 'Уже готово', due: '2026-11-20', status: 'completed' },
      ];
    },
  } as GoogleWorkspace;
  const eventAt = (text: string) => textEvent(text, { receivedAt: '2026-11-19T20:15:00Z' }); // Nov 20 in Almaty.
  const almaty = await googleTaskListCommand(eventAt('Какие задачи на сегодня?'), workspace);
  assert.match(almaty?.text ?? '', /Загрузить файл/u);
  assert.doesNotMatch(almaty?.text ?? '', /Просроченная|Другое дело|Нет срока|Уже готово/u);
  const utc = await googleTaskListCommand(eventAt('Какие задачи на завтра?'), workspace, undefined, async () => 'UTC');
  assert.equal(utc?.text, almaty?.text);
  const week = await googleTaskListCommand(eventAt('What tasks are due this week?'), workspace);
  assert.match(week?.text ?? '', /Другое дело/u);
  assert.doesNotMatch(week?.text ?? '', /Нет срока|Уже готово/u);
  const overdue = await googleTaskListCommand(eventAt('show my overdue tasks'), workspace);
  assert.match(overdue?.text ?? '', /Просроченная/u);
  assert.doesNotMatch(overdue?.text ?? '', /Загрузить файл/u);
  const study = await googleTaskListCommand(eventAt('Покажи задачи из списка Учёба'), workspace);
  assert.match(study?.text ?? '', /Нет срока/u);
  assert.doesNotMatch(study?.text ?? '', /Просроченная/u);
  const topic = await googleTaskListCommand(eventAt('Что мне надо сдать по ОИБ?'), workspace);
  assert.match(topic?.text ?? '', /Загрузить файл/u);
  assert.doesNotMatch(topic?.text ?? '', /Практика|Нет срока/u);
});

test('leaves writes, mixed requests, ambiguous dates, and untrusted messages to their normal handlers', async () => {
  const workspace = scopedWorkspace(async () => assert.fail('Unmatched or untrusted input cannot list Google Tasks'));
  for (const query of [
    'убери таск про питч перед компанией в джео, вместо нее сделай задание про 10 холодных звонков',
    'покажи таски и перенеси тренировку на утро', 'какие задачи и встречи есть?', 'покажи задачи на завтра или пятницу',
    'это расписание, я про таски из гугл таск, перенеси питч', 'перенеси задачи из гугл таск',
    'show my tasks and add dinner', 'show my tasks due tomorrow and move dinner',
    'где задача, чтобы забрать ключи и удали следующее', 'покажи задачи из списка учёба и создай встречу',
    'what about events?', '«покажи задачи»', 'create a note titled "show my tasks"', '/tasks finish everything',
    'Тапсырмаларды көрсет те, кездесуді ауыстыр',
  ]) {
    assert.equal(await googleTaskListCommand(textEvent(query), workspace), null, query);
  }
  assert.equal(await googleTaskListCommand(textEvent('покажи задачи', { provenance: 'forwarded' }), workspace), null);
  assert.equal(await googleTaskListCommand(textEvent('покажи задачи', { chatId: 'group' }), workspace), null);
});

test('a task list request without Google says so plainly and offers the connection button', async () => {
  // Transcript: «какие таски на седня» and «гугл таски чо есть» were answered with “В Notion нет подходящих записей”.
  for (const query of ['/tasks', '/tasks@sample_bot', '/tasks\n', 'покажи задачи из Google Tasks', 'show my tasks in Google Tasks',
    'Google Tasks-та қандай тапсырмаларым бар?', 'какие таски есть?', 'какие таски на седня', 'гугл таски чо есть',
    'Гугл таски', 'google tasks', 'what is on my task list?']) {
    const reply = await googleTaskListCommand(textEvent(query));
    assert.match(reply?.text ?? '', /\/google/u, query);
    assert.doesNotMatch(reply?.text ?? '', /Notion/u, query);
    assert.deepEqual(reply?.buttons?.map(({ data }) => data), ['g:connect'], query);
  }
  assert.equal((await googleTaskListCommand(textEvent('какие таски есть?', { provider: 'whatsapp' })))?.buttons, undefined);
});

test('everyday spelling reaches the same Google Tasks reads', async () => {
  const workspace = scopedWorkspace(async () => [{ ...task, due: '2026-11-19', etag: '"today"' }]);
  for (const query of ['какие таски на седня', 'какие таски на сёдня?', 'гугл таски чо есть', 'таски чё есть', 'Google tasks, what do I have?']) {
    const reply = await googleTaskListCommand(textEvent(query), workspace);
    assert.match(reply?.text ?? '', /Draft the pitch/u, query);
  }
  // Slang does not turn a combined command into a read.
  assert.equal(await googleTaskListCommand(textEvent('гугл таски чо есть и перенеси питч'), workspace), null);
});

test('keeps task replies bounded and handles provider failure without falling back to Calendar', async () => {
  const workspace = scopedWorkspace(async () => Array.from({ length: 21 }, (_, index) => ({
    ...task, id: String(index), title: `Title ${index}\n\u202Eextra`,
  })));
  const result = await googleTaskListCommand(textEvent('покажи мои таски'), workspace);
  assert.equal(result?.text.split('\n').filter((line) => line.startsWith('•')).length, 20);
  assert.doesNotMatch(result?.text ?? '', /\u202E|\nextra|Title 20/u);
  assert.match(result?.text ?? '', /Остальные задачи/u);
  const failing = scopedWorkspace(async () => { throw new GoogleApiError(429); });
  assert.match((await googleTaskListCommand(textEvent('какие таски есть?'), failing))?.text ?? '', /Google Tasks пока недоступен/u);
});

test('writes only a redacted task-list marker in the exact bound chat history', async () => {
  const telegram = textEvent('какие таски есть?');
  const captures: unknown[][] = [];
  const conversations = { save: async (...args: unknown[]) => { captures.push(args); } };
  await recordGoogleTaskListRead(conversations, telegram, 'subject', 'personal');
  const whatsapp = textEvent('show my open tasks', { provider: 'whatsapp', accountId: 'bound-pilot' });
  await recordGoogleTaskListRead(conversations, whatsapp, 'other-subject');
  assert.deepEqual(captures, [
    [{ ...telegram, accountId: JSON.stringify([telegram.accountId, 'personal']), subjectKey: 'subject' },
      '[Requested Google Tasks list]', '[Task list reply]'],
    [{ ...whatsapp, subjectKey: 'other-subject' }, '[Requested Google Tasks list]', '[Task list reply]'],
  ]);
});
