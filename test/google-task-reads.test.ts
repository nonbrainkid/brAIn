import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { GoogleApiError, type GoogleTask, type GoogleWorkspace } from '../src/google-api.js';
import { googleTaskListCommand, recordGoogleTaskListRead } from '../src/google-commands.js';

const task: GoogleTask = { id: 'task', listId: 'default', title: 'Draft the pitch', status: 'needsAction', due: '2026-11-20' };

const textEvent = (text: string, overrides?: Partial<ChannelEvent>): ChannelEvent => ({
  provider: 'telegram', accountId: 'pilot', eventId: '1', chatId: '123', senderId: '123',
  receivedAt: '2026-11-19T12:00:00+05:00', provenance: 'direct', input: { kind: 'text', text }, ...overrides,
});

function scopedWorkspace(read: GoogleWorkspace['listTasks']): GoogleWorkspace {
  return { listTasks: read } as GoogleWorkspace;
}

test('asks Google Tasks directly for the screenshot request and its correction', async () => {
  const workspace = scopedWorkspace(async (list, options) => {
    assert.equal(list, undefined);
    assert.deepEqual(options, { limit: 21 });
    return [task, { ...task, id: 'completed', title: 'Done already', status: 'completed' }];
  });
  for (const query of ['какие таски есть?', 'это расписание, я про таски из гугл таск']) {
    const reply = await googleTaskListCommand(textEvent(query), workspace);
    assert.match(reply?.text ?? '', /^Google Tasks · основной список\n• Draft the pitch · 2026-11-20$/u);
  }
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

test('leaves writes, mixed requests, date filters, and untrusted messages to their normal handlers', async () => {
  const workspace = scopedWorkspace(async () => assert.fail('Unmatched or untrusted input cannot list Google Tasks'));
  for (const query of [
    'убери таск про питч перед компанией в джео, вместо нее сделай задание про 10 холодных звонков',
    'покажи таски и перенеси тренировку на утро', 'какие задачи и встречи есть?', 'покажи задачи на завтра',
    'это расписание, я про таски из гугл таск, перенеси питч', 'перенеси задачи из гугл таск',
    'show my tasks and add dinner', 'show my overdue tasks', 'show my tasks due tomorrow',
    'what about events?', '«покажи задачи»', 'create a note titled "show my tasks"', '/tasks finish everything',
    'Тапсырмаларды көрсет те, кездесуді ауыстыр',
  ]) {
    assert.equal(await googleTaskListCommand(textEvent(query), workspace), null, query);
  }
  assert.equal(await googleTaskListCommand(textEvent('покажи задачи', { provenance: 'forwarded' }), workspace), null);
  assert.equal(await googleTaskListCommand(textEvent('покажи задачи', { chatId: 'group' }), workspace), null);
});

test('prompts unlinked users only when they specifically request Google Tasks', async () => {
  assert.equal(await googleTaskListCommand(textEvent('какие таски есть?')), null);
  for (const query of ['/tasks', '/tasks@sample_bot', '/tasks\n', 'покажи задачи из Google Tasks', 'show my tasks in Google Tasks',
    'Google Tasks-та қандай тапсырмаларым бар?']) {
    assert.match((await googleTaskListCommand(textEvent(query)))?.text ?? '', /\/google/u, query);
  }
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
