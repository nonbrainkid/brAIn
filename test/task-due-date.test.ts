import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractTaskDueDay } from '../src/task-due-date.js';

const reference = '2026-11-18T22:30:00Z';
const timezone = 'Asia/Almaty';
const exact = (day: string) => ({ kind: 'exact', day });
const extract = (text: string) => extractTaskDueDay(text, reference, timezone);

test('recovers the explicit due day from the live Google Tasks command even though its title contains digits', () => {
  const utterance = 'Add a task titled "brAIn Google QA Task 20261120 R7Q4" due November 20, 2026.';
  assert.deepEqual(extract(utterance), exact('2026-11-20'));
});

test('extracts ISO and named absolute task dates in English, Russian, Kazakh and mixed text', () => {
  const requests = [
    'Create task "Send invoice", due: 2026-11-20.',
    'Create the invoice task by Nov. 20th.',
    'Create a task for the invoice, due the 20th of November, 2026.',
    'Добавь задачу «Сверить смету» на 20 ноября 2026 года.',
    'Создай задачу «Позвонить в офис», срок до 20.11.2026.',
    '«Есепті жіберу» тапсырмасын қос, мерзімі: 20 қараша.',
    '«Есеп» task, дедлайн 2026 жылғы 20 қараша.',
    'Есепті 2026 жылғы 20 қарашаға дейін жіберу тапсырмасын қос.',
  ];
  for (const request of requests) assert.deepEqual(extract(request), exact('2026-11-20'), request);
});

test('relative deadline words use the local day at receipt, including transitions between years', () => {
  for (const request of ['Add a task due today', 'Срок сегодня', 'Тапсырма мерзімі бүгін']) {
    assert.deepEqual(extract(request), exact('2026-11-19'), request);
  }
  for (const request of ['Add a task due tomorrow', 'Добавь задачу на завтра', 'Ертеңге дейін есепті жіберу тапсырмасын қос']) {
    assert.deepEqual(extract(request), exact('2026-11-20'), request);
  }
  assert.deepEqual(extractTaskDueDay('Add task due tomorrow', '2026-12-31T18:59:00Z', timezone), exact('2027-01-01'));
  assert.deepEqual(extractTaskDueDay('Add task due tomorrow', reference, 'America/Los_Angeles'), exact('2026-11-19'));
});

test('quoted titles or bodies, labeled examples and bare dates supply no due day', () => {
  const withoutDate = [
    'Create a task titled "Invoice due November 20, 2026".',
    'Create a task titled \'Client\'s invoice due November 20, 2026\'.',
    'Создай задачу «Дедлайн 20 ноября 2026» без срока.',
    'Create the task, description: the previous version was due 2026-11-20.',
    'Create task with the name 2026-11-20.',
    'Create task called Tomorrow Report.',
    'Create a task. It is not due tomorrow.',
    'Add a task due "2026-11-20".',
  ];
  for (const request of withoutDate) assert.deepEqual(extract(request), { kind: 'none' }, request);
  const withDate = 'Create task. Title: "Due 2026-11-21." Due 2026-11-20. Description: previously due 2026-11-22.';
  assert.deepEqual(extract(withDate), exact('2026-11-20'));
});

test('distinct explicit dates and truncated day ranges require clarification while a repeated same day agrees', () => {
  const ambiguous = [
    'Add task due November 20 or November 21, 2026.',
    'Add task due November 20, 2026, or November 21, 2026.',
    'Add task due 2026-11-20, deadline 2026-11-21.',
    'Add task due November 20 and November 21.',
    'Сделай задачу на 20 ноября, дедлайн 21 ноября.',
    'Add a task due November 20–21.',
    'Add a task due tomorrow or next Tuesday.',
  ];
  for (const request of ambiguous) assert.deepEqual(extract(request), { kind: 'ambiguous' }, request);
  assert.deepEqual(extract('Add task due November 20, 2026 (2026-11-20).'), exact('2026-11-20'));
});

test('an unrelated date mentioned in another clause does not override an explicit due marker', () => {
  const utterance = 'Add the task due November 20, 2026. It concerns a workshop on November 22, 2026.';
  assert.deepEqual(extract(utterance), exact('2026-11-20'));
});

test('invalid and past yearless dates need clarification rather than rolling to another day or year', () => {
  for (const request of ['Add task due 2026-02-29.', 'Add task due Nov 31, 2026.', 'Add task due November 18.']) {
    assert.deepEqual(extract(request), { kind: 'ambiguous' }, request);
  }
  assert.deepEqual(extract('Add task due 2028-02-29.'), exact('2028-02-29'));
  assert.deepEqual(extract('Add task due November 18, 2026.'), exact('2026-11-18'));
});
