import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authoredGoogleTaskChange } from '../src/google-task-changes.js';

const now = '2026-11-19T18:30:00Z';
const almaty = 'Asia/Almaty';

test('extracts the spoken task reference and the exact destination day', () => {
  const examples = [
    ['Перенеси таск по оиб лабке на пятницу', 'по оиб лабке'],
    ['Пожалуйста, сдвинь задачу  отчёт ОИБ на завтра!', 'отчёт ОИБ'],
    ['Move my task lab OIB to tomorrow', 'lab OIB'],
    ['Reschedule the task inventory audit for November 20, 2026.', 'inventory audit'],
    ['ОИБ зертхана тапсырмасын жұмаға жылжыт', 'ОИБ зертхана'],
    ['ОИБ зертхана тапсырмасын 2026 жылғы 20 қарашаға ауыстыр', 'ОИБ зертхана'],
    ['Сдвинь дедлайн по лабораторной ОИБ на завтра', 'лабораторной ОИБ'],
    ['Можешь сдвинуть лабку по ОИБ на завтра', 'лабку по ОИБ'],
    ['Перенеси задачу по лабораторной ОИБ из списка Учёба на завтра', 'по лабораторной ОИБ из списка Учёба'],
    ['Could you move my task lab OIB from the list Coursework to tomorrow', 'lab OIB from the list Coursework'],
  ] as const;
  for (const [command, reference] of examples) {
    assert.deepEqual(authoredGoogleTaskChange(command, now, almaty), {
      reference,
      changes: { scheduledAt: '2026-11-20' },
    }, command);
  }
  assert.deepEqual(authoredGoogleTaskChange('Move my task lab OIB to tomorrow', '2026-11-19T19:04:00Z', almaty), {
    reference: 'lab OIB',
    changes: { scheduledAt: '2026-11-21' },
  });
});

test('recognizes only an unquoted rename target and preserves the exact quoted new title', () => {
  assert.deepEqual(authoredGoogleTaskChange('Переименуй задачу по оиб лабке в «ОИБ  · лабораторная»!', now, almaty), {
    reference: 'по оиб лабке',
    changes: { title: 'ОИБ  · лабораторная' },
  });
  assert.deepEqual(authoredGoogleTaskChange('Rename task lab OIB to "OIB: Lab #2 (revised)"', now, almaty), {
    reference: 'lab OIB',
    changes: { title: 'OIB: Lab #2 (revised)' },
  });
});

test('recognizes task descriptions around a separately authored date or quoted new title', () => {
  const examples = [
    ['Перенеси на завтра задачу, которую надо сдать преподавателю', 'сдать преподавателю'],
    ['Сдвинь задачу, где надо передать проект на защиту, на завтра', 'передать проект на защиту'],
    ['Сдвинь задачу, где надо передать проект на защиту на завтра', 'передать проект на защиту'],
    ['Move the task where I need to pick up the office keys to tomorrow', 'pick up the office keys'],
    ['Move to tomorrow the task where I need to send the invoice from the list Client work', 'send the invoice from the list Client work'],
    ['Клиентке ұсыныс жіберу керек тапсырманы ертеңге жылжыт', 'Клиентке ұсыныс жіберу'],
  ] as const;
  for (const [command, reference] of examples) {
    assert.deepEqual(authoredGoogleTaskChange(command, now, almaty), {
      reference, changes: { scheduledAt: '2026-11-20' }, descriptive: true,
    }, command);
  }
  assert.deepEqual(authoredGoogleTaskChange('Переименуй задачу, где надо отправить КП в «Клиентское предложение»', now, almaty), {
    reference: 'отправить КП', changes: { title: 'Клиентское предложение' }, descriptive: true,
  });
});

test('keeps compound, ungrounded, and ambiguous changes out of the local route', () => {
  for (const command of [
    'Перенеси её на пятницу',
    'Перенеси таск этот на пятницу',
    'Перенеси таск последний на пятницу',
    'Перенеси таск «сделать лабку по ОИБ» на пятницу',
    'Перенеси таск по ОИБ лабке на пятницу?',
    'Перенеси задачу по ОИБ и матану на пятницу',
    'Перенеси задачу ОИБ / матан на пятницу',
    'Перенеси таск по ОИБ и добавь встречу на пятницу',
    'Перенеси таск по ОИБ\nна пятницу',
    'Перенеси таск из списка Учеба по ОИБ на пятницу',
    'Перенеси лабораторную по ОИБ из списка Учёба из списка Дом на завтра',
    'Перенеси задачу по ОИБ из списка Notion на завтра',
    'Перенеси лабораторную по ОИБ на пятницу или понедельник',
    'Перенеси таск по ОИБ в Notion на пятницу',
    'Перенеси таск по ОИБ на завтра или пятницу',
    'Перенеси таск по ОИБ на четверг',
    'Перенеси таск по ОИБ с пятницы на понедельник',
    'Не переноси таск по ОИБ на пятницу',
    'Move task lab OIB from Friday to Monday',
    'Move both tasks to tomorrow',
    'Move task inventory audit to tomorrow at 10',
    'Move task inventory audit to tomorrow and invite Asan',
    'Move task inventory audit to February 30, 2027',
    'Rename task "lab OIB" to "OIB worksheet"',
    'Rename task lab OIB to OIB worksheet',
    'Rename task lab OIB to "OIB worksheet" and create a new task',
    'Перенеси на завтра или на пятницу задачу, где надо сдать проект',
    'Перенеси на завтра задачу, где надо сдать проект и отмени встречу',
    'Перенеси на завтра задачу, где надо «отправить КП»',
    'Перенеси на завтра задачу, где надо отправить КП в Notion',
    'Перенеси на завтра задачу исследовать рынок',
    'Сдвинь задачу, где надо отправить КП с пятницы на понедельник',
    'Не переноси на завтра задачу, где надо отправить КП',
    'Move the task that I need to send to Acme to tomorrow at 8',
    'Move the task that I need to send to Acme to February 30, 2027',
    'They said move to tomorrow the task that I need to send to Alice',
  ]) {
    assert.equal(authoredGoogleTaskChange(command, now, almaty), null, command);
  }
});
